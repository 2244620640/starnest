import fs from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { mimeOf, now, uid } from '../utils.ts';
import { resolveRefPath, readAgentConfig, writeAgentConfig, normalizeAgentConfig } from '../services/browser/config.ts';
import { BrowserSession, browserAvailability } from '../services/browser/cdp.ts';
import { AgentError, createAgentSteps, runAgentPipeline } from '../services/browser/pipeline.ts';
import { appendRunRecord, loadRunRecords } from '../services/browser/store.ts';
import {
  MaterialError,
  collectMaterial,
  deleteMaterial,
  getMaterial,
  listMaterials,
  resolveMaterialFile,
  type MaterialEvent,
} from '../services/browser/materials.ts';
import { ResearchError, generateResearchReport } from '../services/browser/research.ts';
import {
  AGENT_BATCH_MAX_ITEMS,
  AGENT_BATCH_TIMEOUT_MS,
  createBatch,
  emitBatchEvent,
  finishBatch,
  finishBatchItemFailure,
  finishBatchItemSuccess,
  getBatch,
  isBatchCanceled,
  listBatches,
  requestBatchCancel,
  startBatchItem,
  subscribeBatch,
  updateBatchItemStep,
  type AgentBatchConfigSummary,
  type AgentBatchEvent,
  type AgentBatchSnapshot,
} from '../services/browser/batch.ts';
import type { AgentConfig, AgentEvent, AgentIllustrationResult } from '../../shared/types.ts';

/**
 * 联网创作 Agent API（owner: browser-lab）
 *
 * 前端契约（不要改字段名）：
 * - GET  /api/agent/config                  → AgentConfig
 * - PUT  /api/agent/config                  → 部分更新并返回完整 AgentConfig
 * - POST /api/agent/illustration            → SSE（AgentEvent：step/log/sources/references/prompt/image/done/error）
 * - POST /api/agent/illustration/run        → JSON AgentIllustrationResult（测试 / 无流场景）
 * - POST /api/agent/illustration/batch      → 批量：默认返回 AgentBatchSnapshot 快照；`Accept: text/event-stream` 时走 SSE
 * - GET  /api/agent/batches                 → 最近 20 个批次快照
 * - GET  /api/agent/batches/:id             → 批次快照（轮询子任务状态/结果/进度）
 * - GET  /api/agent/batches/:id/events      → 订阅已有批次的 SSE 事件
 * - POST /api/agent/materials/collect       → 角色素材包采集（JSON / SSE 双模式）
 * - GET  /api/agent/materials               → 素材包列表
 * - GET  /api/agent/materials/:id           → 素材包 manifest（含 profile/images/sourceStats）
 * - GET  /api/agent/materials/:id/file/:name→ 素材图片 / profile.md（安全路径）
 * - DELETE /api/agent/materials/:id         → 删除素材包
 * - POST /api/agent/research                → 开源方案检索汇报（GitHub/HF/Bing + 模型总结，落盘 docs/research）
 * - GET  /api/agent/runs                    → 最近运行结果（分页/状态过滤，JSONL 持久化）
 * - GET  /api/agent/runs/:id                → 单次运行结果
 * - GET  /api/agent/refs/:file              → 参考图（仅 data/browser/refs/ 下的 png/jpg/webp）
 * - POST /api/agent/browser/test            → { ok, title, url, chars, images } 真浏览器自检
 */

const searchEngineSchema = z.enum(['bing', 'baidu', 'moegirl', 'fixture']);

const illustrationBodySchema = z.object({
  /** 生成角色设定图/三视图（追加设定图提示词 + 横版 1216×832 + charturn 模板优先） */
  sheet: z.boolean().optional(),
  /** 生成前用本地 Qwen/Swift 润色提示词 */
  enhance: z.boolean().optional(),
  instruction: z.string().trim().min(1, '请填写绘图指令').max(2000, '指令太长（最多 2000 字）'),
  providerId: z.string().trim().max(120).optional(),
  model: z.string().trim().max(160).optional(),
  templateId: z.string().trim().max(120).optional(),
  materialId: z.string().trim().max(80).optional(),
  headless: z.boolean().optional(),
  searchEngine: searchEngineSchema.optional(),
  maxRefs: z.number().int().min(1).max(8).optional(),
  maxPageChars: z.number().int().min(1000).max(20000).optional(),
});

const configPatchSchema = z.object({
  headless: z.boolean().optional(),
  searchEngine: searchEngineSchema.optional(),
  maxRefs: z.number().int().min(1).max(8).optional(),
  maxPageChars: z.number().int().min(1000).max(20000).optional(),
  providerId: z.string().max(120).optional(),
  model: z.string().max(160).optional(),
  templateId: z.string().max(120).optional(),
});

const batchBodySchema = z.object({
  /** 生成角色设定图/三视图 */
  sheet: z.boolean().optional(),
  /** 生成前用本地 Qwen/Swift 润色提示词 */
  enhance: z.boolean().optional(),
  instructions: z
    .array(z.string().trim().min(1, '指令不能为空').max(2000, '单条指令最多 2000 字'))
    .min(1, '至少 1 条指令')
    .max(AGENT_BATCH_MAX_ITEMS, `一次最多 ${AGENT_BATCH_MAX_ITEMS} 条指令`),
  providerId: z.string().trim().max(120).optional(),
  model: z.string().trim().max(160).optional(),
  templateId: z.string().trim().max(120).optional(),
  materialId: z.string().trim().max(80).optional(),
  headless: z.boolean().optional(),
  searchEngine: searchEngineSchema.optional(),
  maxRefs: z.number().int().min(1).max(8).optional(),
  maxPageChars: z.number().int().min(1000).max(20000).optional(),
});

const materialCollectSchema = z.object({
  game: z.string().trim().min(1, 'game 必填').max(80),
  character: z.string().trim().min(1, 'character 必填').max(80),
  maxImages: z.number().int().min(1).max(60).optional(),
  includeSettings: z.boolean().optional(),
  sources: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
});

const researchBodySchema = z.object({
  topic: z.string().trim().min(1, 'topic 必填').max(200),
  maxResults: z.number().int().min(3).max(20).optional(),
  providerId: z.string().trim().max(120).optional(),
  model: z.string().trim().max(160).optional(),
});

const browserTestSchema = z.object({
  url: z.string().trim().max(2000).optional(),
  headless: z.boolean().optional(),
});

type IllustrationBody = z.infer<typeof illustrationBodySchema>;
type BatchBody = z.infer<typeof batchBodySchema>;

/** 单次/批量运行共用的配置覆盖项（不写库） */
interface RunOverrides {
  providerId?: string;
  model?: string;
  templateId?: string;
  headless?: boolean;
  searchEngine?: AgentConfig['searchEngine'];
  maxRefs?: number;
  maxPageChars?: number;
}

/** 最近运行结果：内存 + data/agent/runs.jsonl（启动加载 50 条，追加写） */
const MAX_RUNS = 50;
let recentRuns: AgentIllustrationResult[] = [];
let runsRestored = false;

function ensureRunsRestored(): void {
  if (runsRestored) return;
  runsRestored = true;
  try {
    recentRuns = loadRunRecords(MAX_RUNS).filter(
      (record): record is Record<string, unknown> =>
        Boolean(record) && typeof record === 'object' && typeof record.id === 'string',
    ) as unknown as AgentIllustrationResult[];
  } catch {
    recentRuns = [];
  }
}

function rememberRun(result: AgentIllustrationResult): void {
  ensureRunsRestored();
  const index = recentRuns.findIndex((item) => item.id === result.id);
  if (index >= 0) recentRuns.splice(index, 1);
  recentRuns.unshift(result);
  if (recentRuns.length > MAX_RUNS) recentRuns.length = MAX_RUNS;
  try {
    appendRunRecord(result);
  } catch {
    /* 持久化失败不影响接口 */
  }
}

/** 运行状态：有 error → failed；无 endedAt → running；否则 succeeded */
function runStatusOf(result: AgentIllustrationResult): 'succeeded' | 'failed' | 'running' {
  if (result.error) return 'failed';
  if (!result.endedAt) return 'running';
  return 'succeeded';
}

const runsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  status: z.enum(['succeeded', 'failed', 'running']).optional(),
});

/** 用配置 + 本次请求覆盖项解析出实际生效配置（不写库） */
function resolveRunConfig(body: RunOverrides): AgentConfig {
  const base = readAgentConfig();
  return normalizeAgentConfig({
    headless: body.headless ?? base.headless,
    searchEngine: body.searchEngine ?? base.searchEngine,
    maxRefs: body.maxRefs ?? base.maxRefs,
    maxPageChars: body.maxPageChars ?? base.maxPageChars,
    providerId: body.providerId ?? base.providerId,
    model: body.model ?? base.model,
    templateId: body.templateId ?? base.templateId,
  });
}

/** 批次快照里只暴露关键配置，避免把完整配置/密钥带出去 */
function batchConfigSummary(config: AgentConfig): AgentBatchConfigSummary {
  return {
    providerId: config.providerId,
    model: config.model,
    templateId: config.templateId,
    headless: config.headless,
    searchEngine: config.searchEngine,
    maxRefs: config.maxRefs,
    maxPageChars: config.maxPageChars,
  };
}

/**
 * 顺序执行一个批次：每个子任务复用单次流水线，失败继续下一个。
 * 批次总超时 10 分钟：超时后中止当前子任务，剩余子任务标记失败。
 */
async function runBatchInBackground(params: {
  batchId: string;
  instructions: string[];
  config: AgentConfig;
  origin?: string;
  templateId?: string;
  materialId?: string;
  enhance?: boolean;
  sheet?: boolean;
}): Promise<void> {
  const { batchId, instructions, config, origin, templateId, materialId, enhance, sheet } = params;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, AGENT_BATCH_TIMEOUT_MS);
  timer.unref?.();

  try {
    for (let index = 0; index < instructions.length; index += 1) {
      // 用户取消：不再开始新的子任务；正在跑的允许完成，剩余 pending 已在 cancel 接口标记 canceled
      if (isBatchCanceled(batchId)) break;
      if (timedOut) {
        finishBatchItemFailure(batchId, index, '批量任务超过 10 分钟总超时，未执行');
        continue;
      }
      startBatchItem(batchId, index);
      const emit = (event: AgentEvent): void => {
        if (event.type === 'step') {
          updateBatchItemStep(batchId, index, event.step);
        } else if (event.type === 'log') {
          emitBatchEvent(batchId, { type: 'log', index, text: event.text, at: event.at });
        } else {
          emitBatchEvent(batchId, { type: 'agent', index, event });
        }
      };
      try {
        const result = await runAgentPipeline({
          instruction: instructions[index],
          config,
          emit,
          signal: controller.signal,
          origin,
          templateId,
          materialId,
          enhanceWithLocal: enhance,
        sheetMode: sheet,
        });
        rememberRun(result);
        finishBatchItemSuccess(batchId, index, result);
      } catch (err) {
        const message = timedOut
          ? '批量任务超过 10 分钟总超时，已中止'
          : err instanceof AgentError
            ? err.message
            : err instanceof Error
              ? err.message
              : '子任务失败';
        finishBatchItemFailure(batchId, index, message);
      }
    }
  } finally {
    clearTimeout(timer);
    finishBatch(batchId, timedOut ? '批量任务超过 10 分钟总超时' : undefined);
  }
}

/** 只有真实监听时才能用 HEAD 校验产物 URL；app.inject() 测试下跳过 */
function originOf(app: FastifyInstance, req: FastifyRequest): string | undefined {
  try {
    if (!app.server.listening) return undefined;
    const address = app.server.address();
    if (address && typeof address === 'object' && address.port) {
      return `http://127.0.0.1:${address.port}`;
    }
    const protocol = req.protocol || 'http';
    return `${protocol}://${req.headers.host || req.hostname}`;
  } catch {
    return undefined;
  }
}

function sseSend(reply: FastifyReply, event: AgentEvent): void {
  try {
    reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
  } catch {
    /* 连接已关闭 */
  }
}

export default async function agentRoutes(app: FastifyInstance) {
  /* ---------------------------------------------------------------- 配置 */

  app.get('/api/agent/config', async () => readAgentConfig());

  app.put('/api/agent/config', async (req, reply) => {
    const parsed = configPatchSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '参数不合法', detail: parsed.error.issues });
    }
    return writeAgentConfig(parsed.data);
  });

  /* ---------------------------------------------------------------- 非流式运行（测试用） */

  app.post('/api/agent/illustration/run', async (req, reply) => {
    const parsed = illustrationBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '参数不合法', detail: parsed.error.issues });
    }
    const body = parsed.data;
    const config = resolveRunConfig(body);
    try {
      const result = await runAgentPipeline({
        instruction: body.instruction,
        config,
        emit: () => {},
        origin: originOf(app, req),
        templateId: body.templateId,
        materialId: body.materialId,
        enhanceWithLocal: body.enhance,
        sheetMode: body.sheet,
      });
      rememberRun(result);
      return result;
    } catch (err) {
      const message = err instanceof AgentError ? err.message : '联网创作失败，请稍后重试';
      if (err instanceof AgentError) {
        // 失败也进运行历史（status=failed），便于持久化/分页/状态过滤
        rememberRun({
          id: uid('run'),
          instruction: body.instruction,
          parsed: null,
          sources: [],
          references: [],
          prompt: null,
          images: [],
          demo: false,
          steps: [],
          error: message,
          startedAt: now(),
          endedAt: now(),
        } as AgentIllustrationResult);
        return reply.code(400).send({ error: message, step: err.step });
      }
      return reply.code(500).send({ error: message });
    }
  });

  /* ---------------------------------------------------------------- 批量运行（顺序队列 + 轮询/SSE） */

  app.post('/api/agent/illustration/batch', async (req, reply) => {
    const parsed = batchBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '参数不合法', detail: parsed.error.issues });
    }
    const body = parsed.data as BatchBody;
    const config = resolveRunConfig(body);
    const snapshot = createBatch(body.instructions, batchConfigSummary(config));
    const origin = originOf(app, req);
    const wantsSse =
      String(req.headers.accept ?? '').includes('text/event-stream') ||
      (req.query as { stream?: string } | undefined)?.stream === '1';

    // 默认：立即返回批次快照，后台顺序执行，前端轮询 GET /api/agent/batches/:id
    if (!wantsSse) {
      void runBatchInBackground({
        batchId: snapshot.id,
        instructions: body.instructions,
        config,
        origin,
        templateId: body.templateId,
        materialId: body.materialId,
        enhance: body.enhance,
        sheet: body.sheet,
      });
      return snapshot;
    }

    // SSE：逐条推送 batch/item/step/log/agent/done 事件（客户端断开不中止批次，仍可轮询）
    const res = reply.raw;
    reply.hijack();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const writeEvent = (event: AgentBatchEvent): void => {
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        /* 连接已关闭：批次继续跑，可轮询 */
      }
    };
    writeEvent({ type: 'batch', batch: snapshot });
    const unsubscribe = subscribeBatch(snapshot.id, writeEvent);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* ignore */
      }
    }, 15_000);
    heartbeat.unref?.();
    try {
      await runBatchInBackground({
        batchId: snapshot.id,
        instructions: body.instructions,
        config,
        origin,
        templateId: body.templateId,
        materialId: body.materialId,
        enhance: body.enhance,
        sheet: body.sheet,
      });
    } finally {
      clearInterval(heartbeat);
      unsubscribe();
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    return reply;
  });

  app.get('/api/agent/batches', async () => listBatches(20));

  /** 取消批次：pending 立即 canceled，正在跑的子任务允许完成；返回统计 */
  app.post('/api/agent/batches/:id/cancel', async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = requestBatchCancel(id);
    if (!result) return reply.code(404).send({ error: '批次不存在（只保留本进程内最近 20 个批次）' });
    return result;
  });

  app.get('/api/agent/batches/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const snapshot: AgentBatchSnapshot | undefined = getBatch(id);
    if (!snapshot) return reply.code(404).send({ error: '批次不存在（只保留本进程内最近 20 个批次）' });
    return snapshot;
  });

  /** 订阅已有批次的 SSE（适合「先 POST 拿 batchId，再开 EventSource」的客户端） */
  app.get('/api/agent/batches/:id/events', async (req, reply) => {
    const { id } = req.params as { id: string };
    const snapshot = getBatch(id);
    if (!snapshot) return reply.code(404).send({ error: '批次不存在' });
    const res = reply.raw;
    reply.hijack();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const writeEvent = (event: AgentBatchEvent): void => {
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        /* ignore */
      }
    };
    writeEvent({ type: 'batch', batch: snapshot });
    if (snapshot.status === 'done') {
      writeEvent({ type: 'done', batch: snapshot });
      try {
        res.end();
      } catch {
        /* ignore */
      }
      return reply;
    }
    let closed = false;
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* ignore */
      }
    }, 15_000);
    heartbeat.unref?.();
    let unsubscribe: (() => void) | undefined;
    unsubscribe = subscribeBatch(id, (event) => {
      writeEvent(event);
      if (event.type === 'done') {
        clearInterval(heartbeat);
        unsubscribe?.();
        try {
          res.end();
        } catch {
          /* ignore */
        }
      }
    });
    // 订阅后再查一次：批次可能在 snapshot 与 subscribe 之间刚好完成
    const latest = getBatch(id);
    if (latest?.status === 'done') {
      writeEvent({ type: 'batch', batch: latest });
      writeEvent({ type: 'done', batch: latest });
      clearInterval(heartbeat);
      unsubscribe?.();
      try {
        res.end();
      } catch {
        /* ignore */
      }
      return reply;
    }
    res.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      unsubscribe?.();
    });
    void closed;
    return reply;
  });

  /* ---------------------------------------------------------------- SSE 运行 */

  app.post('/api/agent/illustration', async (req, reply) => {
    const parsed = illustrationBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '参数不合法', detail: parsed.error.issues });
    }
    const body = parsed.data;
    const config = resolveRunConfig(body);

    const controller = new AbortController();
    const res = reply.raw;
    reply.hijack();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: AgentEvent): void => sseSend(reply, event);

    // 先发一条 meta（含 7 个 pending 步骤），前端可立刻渲染进度条
    send({ type: 'log', text: `收到指令：${body.instruction.slice(0, 60)}`, at: now() });
    for (const step of createAgentSteps()) {
      send({ type: 'step', step });
    }

    // 15 秒心跳（SSE 注释，不影响 data 解析）
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* 连接已关闭 */
      }
    }, 15_000);
    heartbeat.unref?.();

    let closed = false;
    res.on('close', () => {
      closed = true;
      controller.abort();
    });

    try {
      const result = await runAgentPipeline({
        instruction: body.instruction,
        config,
        emit: send,
        signal: controller.signal,
        origin: originOf(app, req),
        templateId: body.templateId,
        materialId: body.materialId,
        enhanceWithLocal: body.enhance,
        sheetMode: body.sheet,
      });
      rememberRun(result);
      if (!closed) send({ type: 'done', result });
    } catch (err) {
      const message = err instanceof AgentError ? err.message : '联网创作失败，请稍后重试';
      if (!closed) {
        send({ type: 'error', message });
      }
      if (!(err instanceof AgentError)) {
        req.log.error({ err }, 'agent pipeline failed');
      }
    } finally {
      clearInterval(heartbeat);
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    return reply;
  });

  /* ---------------------------------------------------------------- 运行历史 */

  app.get('/api/agent/runs', async (req, reply) => {
    const parsed = runsQuerySchema.safeParse(req.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '参数不合法：limit 1–100、offset ≥0、status=succeeded|failed|running', detail: parsed.error.issues });
    }
    ensureRunsRestored();
    const { limit = 20, offset = 0, status } = parsed.data;
    const filtered = status ? recentRuns.filter((item) => runStatusOf(item) === status) : recentRuns;
    reply.header('X-Total-Count', String(filtered.length));
    return filtered.slice(offset, offset + limit);
  });

  app.get('/api/agent/runs/:id', async (req, reply) => {
    ensureRunsRestored();
    const { id } = req.params as { id: string };
    const found = recentRuns.find((item) => item.id === id);
    if (!found) return reply.code(404).send({ error: '运行记录不存在（只保留最近 50 次，持久化在 data/agent/runs.jsonl）' });
    return found;
  });

  /* ---------------------------------------------------------------- 参考图 */

  app.get('/api/agent/refs/:file', async (req, reply) => {
    const { file } = req.params as { file: string };
    const target = resolveRefPath(file);
    if (!target) return reply.code(400).send({ error: '非法的参考图文件名' });
    let stat: fs.Stats;
    try {
      stat = fs.statSync(target);
    } catch {
      return reply.code(404).send({ error: '参考图不存在或已被清理' });
    }
    if (!stat.isFile()) return reply.code(404).send({ error: '参考图不存在或已被清理' });
    reply.header('Content-Type', mimeOf(target));
    reply.header('Content-Length', String(stat.size));
    reply.header('Cache-Control', 'public, max-age=3600');
    reply.header('X-Content-Type-Options', 'nosniff');
    return reply.send(fs.createReadStream(target));
  });

  /* ---------------------------------------------------------------- 浏览器自检 */

  app.post('/api/agent/browser/test', async (req, reply) => {
    const parsed = browserTestSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法', detail: parsed.error.issues });
    const config = readAgentConfig();
    const headless = parsed.data.headless ?? config.headless;
    const url = (parsed.data.url || 'https://www.bing.com/').trim();
    if (!/^https?:\/\//i.test(url)) {
      return reply.code(400).send({ error: '只支持 http/https 地址' });
    }
    const started = now();
    const info = browserAvailability();
    if (!info.available) {
      return {
        ok: false,
        title: '',
        url,
        chars: 0,
        images: 0,
        headless,
        ms: 0,
        error: '本机没有找到 Edge / Chrome：可设置环境变量 STARNEST_BROWSER_PATH 指向 msedge.exe / chrome.exe',
      };
    }
    let session: BrowserSession | null = null;
    try {
      session = await BrowserSession.launch({ headless });
      await session.navigate(url, 25_000);
      const title = await session.getTitle();
      const text = await session.getText();
      const images = await session.getImages();
      return {
        ok: true,
        title,
        url,
        chars: text.length,
        images: images.length,
        headless,
        mode: session.mode,
        executable: info.executable,
        preview: text.slice(0, 300),
        ms: now() - started,
      };
    } catch (err) {
      return {
        ok: false,
        title: '',
        url,
        chars: 0,
        images: 0,
        headless,
        mode: headless ? 'headless' : 'headed',
        ms: now() - started,
        error: `浏览器测试失败：${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      if (session) await session.close().catch(() => {});
    }
  });

  /* ---------------------------------------------------------------- 角色素材包（Material Pack） */

  app.post('/api/agent/materials/collect', async (req, reply) => {
    const parsed = materialCollectSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '参数不合法', detail: parsed.error.issues });
    }
    const body = parsed.data;
    const wantsSse =
      String(req.headers.accept ?? '').includes('text/event-stream') ||
      (req.query as { stream?: string } | undefined)?.stream === '1';

    if (!wantsSse) {
      try {
        return await collectMaterial(body);
      } catch (err) {
        const status = err instanceof MaterialError ? err.httpStatus : 500;
        return reply.code(status).send({ error: err instanceof Error ? err.message : '素材包采集失败' });
      }
    }

    const res = reply.raw;
    reply.hijack();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const writeEvent = (event: MaterialEvent): void => {
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        /* 连接已关闭：采集继续（结果仍会落盘） */
      }
    };
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* ignore */
      }
    }, 15_000);
    heartbeat.unref?.();
    try {
      await collectMaterial(body, writeEvent);
    } catch {
      /* collectMaterial 已经发过 error 事件 */
    } finally {
      clearInterval(heartbeat);
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    return reply;
  });

  app.get('/api/agent/materials', async (req) => {
    const query = (req.query ?? {}) as { limit?: string };
    return { materials: listMaterials(Number(query.limit) || 30) };
  });

  app.get('/api/agent/materials/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const pack = getMaterial(id);
    if (!pack) return reply.code(404).send({ error: '素材包不存在或已删除' });
    return pack;
  });

  app.get('/api/agent/materials/:id/file/:name', async (req, reply) => {
    const { id, name } = req.params as { id: string; name: string };
    const file = resolveMaterialFile(id, name);
    if (!file) return reply.code(404).send({ error: '素材文件不存在或文件名不合法' });
    reply.header('Content-Type', mimeOf(file));
    reply.header('Cache-Control', 'public, max-age=3600');
    reply.header('X-Content-Type-Options', 'nosniff');
    return reply.send(fs.createReadStream(file));
  });

  app.delete('/api/agent/materials/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!deleteMaterial(id)) return reply.code(404).send({ error: '素材包不存在或已删除' });
    return { ok: true, id };
  });

  /* ---------------------------------------------------------------- 开源方案检索汇报 */

  app.post('/api/agent/research', async (req, reply) => {
    const parsed = researchBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法', detail: parsed.error.issues });
    try {
      return await generateResearchReport(parsed.data);
    } catch (err) {
      if (err instanceof ResearchError) return reply.code(err.httpStatus).send({ error: err.message });
      return reply.code(500).send({ error: `调研失败：${err instanceof Error ? err.message : String(err)}` });
    }
  });

  /* ---------------------------------------------------------------- 兼容旧占位 / 健康检查 */

  app.get('/api/agent/ping', async () => {
    ensureRunsRestored();
    return {
      ok: true,
      module: 'agent',
      implemented: true,
      browser: browserAvailability(),
      runs: recentRuns.length,
      batches: listBatches(20).length,
    };
  });
}
