import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { db, getProvider, getSettings, listProviders, logActivity } from '../db.ts';
import { complete, streamChat, type GatewayMessage } from '../gateway.ts';
import { getAsset, saveAsset } from '../services/assets.ts';
import { chunkText, detectKind, extractText } from '../services/extract.ts';
import { tidyText } from '../services/office.ts';
import {
  errorMessage,
  estimateTokens,
  now,
  resolveInside,
  safeJson,
  safeName,
  uid,
} from '../utils.ts';
import { PATHS } from '../env.ts';
import type { DocRecord, ProviderConfig, TokenUsage } from '../../shared/types.ts';

/**
 * 文档工作室 API（owner: docs-code）
 *
 * 流程：上传 → data/uploads 落盘（assets 表）→ 抽取正文（services/extract.ts + office.ts）
 *      → documents 表 → 前端预览 / 动作（摘要、大纲、翻译、重写、抽取、问答）→ 导出 Markdown。
 *
 * 约定：解析失败不抛 500，落库 text='' 且 meta.warning 写明原因，前端提示「可粘贴正文」。
 */

interface DocRow {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: string;
  text: string;
  meta: string | null;
  created_at: number;
}

const rowToDoc = (row: DocRow): DocRecord => ({
  id: row.id,
  name: row.name,
  mime: row.mime,
  size: row.size,
  kind: row.kind as DocRecord['kind'],
  text: row.text,
  meta: safeJson<Record<string, unknown>>(row.meta, {}),
  createdAt: row.created_at,
});

const getRow = (id: string): DocRow | undefined =>
  db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as DocRow | undefined;

const ACTION_PROMPTS: Record<string, string> = {
  summarize:
    '请阅读下面的文档内容，用中文输出结构化摘要：先给 3-5 句核心结论，再列关键要点（要点用短句），最后给「值得追问的 3 个问题」。',
  outline:
    '请为下面的文档生成层级大纲（最多三级），保留原文关键术语，并用一句话说明每章的作用。',
  translate:
    '请把下面的文档翻译成目标语言，保持原有结构与术语一致，不要添加原文没有的内容，也不要省略。',
  rewrite:
    '请在不改变事实的前提下重写下面的文档，使其更清晰、更有条理，并在末尾用一小节标明你改动了哪些部分。',
  extract:
    '请从下面的文档中抽取结构化信息：实体、时间、数字、结论、待办事项。用 Markdown 表格或列表呈现。',
  ask: '请根据下面的文档回答用户的问题。如果文档里没有答案，明确说「文档中没有提到」，不要编造。',
};

const ACTION_LABELS: Record<string, string> = {
  summarize: '摘要',
  outline: '大纲',
  translate: '翻译',
  rewrite: '重写',
  extract: '抽取',
  ask: '问答',
};

const MAX_CHUNK_CHARS = 8000;
/** 超过该长度才走分块；短文档一次调用即可 */
const CHUNK_THRESHOLD = 24_000;
/** 最多处理多少块（防止一本书把接口拖到超时） */
const MAX_CHUNKS = 20;
/** 单文件超过该大小只登记不解析（避免卡住请求） */
const MAX_PARSE_BYTES = 50 * 1024 * 1024;

/* ------------------------------------------------------------------ 模型选择 */

interface DocTarget {
  provider: ProviderConfig;
  modelId: string;
  modelLabel: string;
  demo: boolean;
}

function pickDocTarget(
  bodyProviderId?: string,
  bodyModel?: string,
): { target?: DocTarget; error?: { status: number; message: string } } {
  const settings = getSettings();
  if (bodyProviderId && !getProvider(bodyProviderId)) {
    return { error: { status: 404, message: `指定的模型厂商不存在：${bodyProviderId}` } };
  }
  const candidates = [bodyProviderId, settings.defaultDocProviderId, settings.defaultChatProviderId].filter(
    (id): id is string => Boolean(id),
  );
  let provider: ProviderConfig | undefined;
  for (const id of new Set(candidates)) {
    const found = getProvider(id);
    if (found && found.enabled) {
      provider = found;
      break;
    }
  }
  if (!provider) {
    // 兜底：任意启用的聊天厂商；演示引擎（mock）永远可用
    provider =
      listProviders().find((p) => p.enabled && (p.kind === 'mock' || p.models.some((m) => m.capabilities.includes('chat')))) ??
      undefined;
  }
  if (!provider) {
    return {
      error: {
        status: 503,
        message: '还没有可用的模型厂商：请到「设置 → 模型与厂商」启用一个厂商（内置演示引擎也可以）',
      },
    };
  }
  const wanted = bodyModel ?? settings.defaultDocModel ?? settings.defaultChatModel ?? '';
  const model =
    provider.models.find((m) => m.id === wanted) ??
    provider.models.find((m) => m.capabilities.includes('chat')) ??
    provider.models[0];
  if (!model) {
    return { error: { status: 503, message: `厂商「${provider.name}」还没有配置可用模型` } };
  }
  return { target: { provider, modelId: model.id, modelLabel: model.label, demo: provider.kind === 'mock' } };
}

function addUsage(total: TokenUsage, usage?: TokenUsage): void {
  if (!usage) return;
  total.promptTokens = (total.promptTokens ?? 0) + (usage.promptTokens ?? 0);
  total.completionTokens = (total.completionTokens ?? 0) + (usage.completionTokens ?? 0);
  total.totalTokens = (total.totalTokens ?? 0) + (usage.totalTokens ?? 0);
}

function docPreview(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 240);
}

const fileNameStamp = (): string => {
  const iso = new Date().toISOString();
  return iso.slice(0, 10).replace(/-/g, '') + '-' + iso.slice(11, 19).replace(/:/g, '');
};

/** 动作请求体：非流式与 SSE 流式接口共用，避免两处校验漂移 */
const TRANSFORM_ACTIONS = ['summarize', 'translate', 'outline', 'rewrite', 'extract', 'ask'] as const;
type DocAction = (typeof TRANSFORM_ACTIONS)[number];

const transformBodySchema = z.object({
  action: z.enum(TRANSFORM_ACTIONS),
  instruction: z.string().max(4000).optional(),
  targetLang: z.string().max(40).optional(),
  providerId: z.string().max(80).optional(),
  model: z.string().max(120).optional(),
  docText: z.string().max(2_000_000).optional(),
});
type TransformBody = z.infer<typeof transformBodySchema>;

/** 导出请求体：md / txt / json；json 会带上来源、动作、模型与 usage 等结构化信息 */
const EXPORT_FORMATS = ['md', 'txt', 'json'] as const;
type ExportFormat = (typeof EXPORT_FORMATS)[number];

const exportBodySchema = z.object({
  format: z.enum(EXPORT_FORMATS).optional(),
  content: z.string().min(1, '没有可导出的内容').max(4_000_000),
  /** 是否附加原文对照（md/txt 追加原文区块；json 增加 sourceText 字段） */
  includeSource: z.boolean().optional(),
  name: z.string().max(160).optional(),
  action: z.string().max(40).optional(),
  instruction: z.string().max(4000).optional(),
  usage: z
    .object({
      promptTokens: z.number().optional(),
      completionTokens: z.number().optional(),
      totalTokens: z.number().optional(),
    })
    .optional(),
  provider: z
    .object({
      id: z.string().max(80).optional(),
      name: z.string().max(120).optional(),
      model: z.string().max(160).optional(),
      label: z.string().max(160).optional(),
      demo: z.boolean().optional(),
    })
    .optional(),
});

/** Markdown → 纯文本（导出 .txt 时用；只做轻量清理，不追求完整 AST） */
function markdownToPlainText(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n([\s\S]*?)```/g, (_match, code: string) => code.replace(/\s+$/, ''))
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '· ')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 动作提示词 + 用户补充要求 / 目标语言 / 问题行（两条 transform 路径共用） */
function promptParts(action: DocAction, instruction?: string, targetLang?: string) {
  const base = ACTION_PROMPTS[action] ?? ACTION_PROMPTS.ask;
  const extra = instruction?.trim() ? `\n\n用户补充要求：${instruction.trim()}` : '';
  const askLine = action === 'ask' ? `\n\n用户问题：${instruction?.trim()}` : '';
  const lang = action === 'translate' ? `\n目标语言：${targetLang?.trim() || '英文（English）'}` : '';
  return { base, extra, askLine, lang };
}

/** 解析请求并取出文档正文 + 分块计划；错误直接返回 Fastify reply */function planTransform(row: DocRow, body: TransformBody):
  | { ok: true; text: string; chunks: string[]; truncated: boolean }
  | { ok: false; status: number; error: string; hint?: string; meta?: unknown } {
  const text = tidyText(body.docText?.trim() ? body.docText : row.text);
  if (!text.trim()) {
    return {
      ok: false,
      status: 422,
      error: '这份文档还没有抽取到正文',
      hint: '可以粘贴正文后重试（前端「粘贴正文」按钮），或换用可解析的格式重新上传',
      meta: safeJson(row.meta, {}),
    };
  }
  if (body.action === 'ask' && !body.instruction?.trim()) {
    return { ok: false, status: 400, error: '问答动作需要先输入问题' };
  }
  const allChunks = text.length > CHUNK_THRESHOLD ? chunkText(text, MAX_CHUNK_CHARS) : [text];
  const chunks = allChunks.slice(0, MAX_CHUNKS);
  return { ok: true, text, chunks, truncated: allChunks.length > chunks.length };
}

/* ------------------------------------------------------------------ 路由 */

export default async function docsRoutes(app: FastifyInstance) {
  /** 列表：只返回摘要信息，正文走详情接口 */
  app.get('/api/docs', async () => {
    const rows = db.prepare('SELECT * FROM documents ORDER BY created_at DESC').all() as unknown as DocRow[];
    return rows.map((row) => {
      const meta = safeJson<Record<string, unknown>>(row.meta, {});
      const warning = typeof meta.warning === 'string' ? meta.warning : '';
      const hasText = Boolean(row.text.trim());
      return {
        id: row.id,
        name: row.name,
        mime: row.mime,
        size: row.size,
        kind: row.kind,
        createdAt: row.created_at,
        chars: row.text.length,
        hasText,
        warning: hasText ? warning || undefined : warning || '没有抽取到正文，可粘贴正文后使用',
        preview: hasText ? docPreview(row.text) : '',
        meta,
      };
    });
  });

  /** 详情：完整正文 + meta */
  app.get('/api/docs/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = getRow(id);
    if (!row) return reply.code(404).send({ error: '文档不存在或已被删除' });
    return rowToDoc(row);
  });

  /** 上传（支持一次多个文件）：落盘 → 解析正文 → 入库 */
  app.post('/api/docs', async (req, reply) => {
    if (!req.isMultipart()) return reply.code(400).send({ error: '请使用 multipart/form-data 上传文件' });
    const created: DocRecord[] = [];
    const failed: Array<{ name: string; error: string }> = [];
    for await (const part of req.parts()) {
      if (part.type !== 'file') continue;
      const filename = (part.filename || '未命名文件').trim() || '未命名文件';
      let buffer: Buffer;
      try {
        buffer = await part.toBuffer();
      } catch (err) {
        failed.push({ name: filename, error: `读取上传内容失败：${errorMessage(err)}` });
        continue;
      }
      if (!buffer.length) {
        failed.push({ name: filename, error: '文件是空的' });
        continue;
      }
      try {
        const asset = saveAsset(buffer, filename, part.mimetype);
        const kind = detectKind(filename, part.mimetype || asset.mime);
        let extracted: Awaited<ReturnType<typeof extractText>>;
        if (buffer.length > MAX_PARSE_BYTES) {
          extracted = {
            kind,
            text: '',
            meta: { bytes: buffer.length },
            warning: `文件超过 ${Math.round(MAX_PARSE_BYTES / 1024 / 1024)}MB，只登记了文件、未解析正文；可粘贴正文后使用。`,
          };
        } else {
          extracted = await extractText(asset.path, filename, asset.mime, kind);
        }
        const record: DocRecord = {
          id: uid('d'),
          name: filename,
          mime: asset.mime,
          size: buffer.length,
          kind,
          text: extracted.text,
          meta: {
            ...extracted.meta,
            assetId: asset.id,
            source: 'upload',
            ...(extracted.warning ? { warning: extracted.warning } : {}),
          },
          createdAt: now(),
        };
        db.prepare(
          'INSERT INTO documents (id, name, mime, size, kind, text, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          record.id,
          record.name,
          record.mime,
          record.size,
          record.kind,
          record.text,
          JSON.stringify(record.meta),
          record.createdAt,
        );
        logActivity(
          'doc',
          `上传并解析文档「${filename}」${extracted.text ? `（${extracted.text.length} 字）` : '（未抽取到正文）'}`,
          { docId: record.id, kind },
        );
        created.push(record);
      } catch (err) {
        failed.push({ name: filename, error: errorMessage(err) });
      }
    }
    if (!created.length) {
      return reply.code(400).send({
        error: failed.length ? `没有文件上传成功：${failed[0].error}` : '没有收到文件',
        failed,
      });
    }
    return { documents: created, failed };
  });

  /** 直接粘贴正文建档（解析失败 / 网页复制场景） */
  app.post('/api/docs/paste', async (req, reply) => {
    const parsed = z
      .object({
        name: z.string().trim().max(200).optional(),
        text: z.string().min(1, '正文不能为空').max(2_000_000, '正文不能超过 200 万字'),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '参数不合法' });
    }
    const text = tidyText(parsed.data.text);
    if (!text) return reply.code(400).send({ error: '正文是空的' });
    const fallbackName = `粘贴正文-${new Date().toLocaleString('zh-CN', { hour12: false })}.txt`;
    const name = safeName(parsed.data.name?.trim() || fallbackName);
    const kind = detectKind(name, 'text/plain');
    const record: DocRecord = {
      id: uid('d'),
      name,
      mime: 'text/plain',
      size: Buffer.byteLength(text, 'utf8'),
      kind: kind === 'unknown' ? 'txt' : kind,
      text,
      meta: { source: 'paste', chars: text.length, lines: text.split('\n').length },
      createdAt: now(),
    };
    db.prepare(
      'INSERT INTO documents (id, name, mime, size, kind, text, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(record.id, record.name, record.mime, record.size, record.kind, record.text, JSON.stringify(record.meta), record.createdAt);
    logActivity('doc', `粘贴新建文档「${name}」（${text.length} 字）`, { docId: record.id });
    return record;
  });

  /** 修改正文 / 重命名（解析失败时手工补正文） */
  app.patch('/api/docs/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = z
      .object({
        text: z.string().max(2_000_000, '正文不能超过 200 万字').optional(),
        name: z.string().trim().min(1).max(200).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '参数不合法' });
    if (parsed.data.text === undefined && parsed.data.name === undefined) {
      return reply.code(400).send({ error: '没有需要更新的内容' });
    }
    const row = getRow(id);
    if (!row) return reply.code(404).send({ error: '文档不存在或已被删除' });

    const meta = safeJson<Record<string, unknown>>(row.meta, {});
    let text = row.text;
    if (parsed.data.text !== undefined) {
      text = tidyText(parsed.data.text);
      meta.chars = text.length;
      meta.lines = text.split('\n').length;
      if (text) {
        delete meta.warning;
        meta.editedAt = now();
      }
    }
    const name = parsed.data.name ? safeName(parsed.data.name) : row.name;
    db.prepare('UPDATE documents SET name = ?, text = ?, meta = ? WHERE id = ?').run(
      name,
      text,
      JSON.stringify(meta),
      id,
    );
    logActivity('doc', `更新文档「${name}」正文`, { docId: id, chars: text.length });
    return rowToDoc({ ...row, name, text, meta: JSON.stringify(meta) });
  });

  /** 删除文档：同时清理上传原文件（如果还在） */
  app.delete('/api/docs/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = getRow(id);
    if (!row) return reply.code(404).send({ error: '文档不存在或已被删除' });
    db.prepare('DELETE FROM documents WHERE id = ?').run(id);
    const meta = safeJson<Record<string, unknown>>(row.meta, {});
    const assetId = typeof meta.assetId === 'string' ? meta.assetId : '';
    if (assetId) {
      const asset = getAsset(assetId);
      if (asset) {
        const uploadsRoot = path.resolve(PATHS.uploads);
        const inside = resolveInside(uploadsRoot, path.relative(uploadsRoot, path.resolve(asset.path)));
        try {
          if (inside && fs.existsSync(inside)) fs.unlinkSync(inside);
        } catch {
          /* 文件可能已被清理，忽略 */
        }
        db.prepare('DELETE FROM assets WHERE id = ?').run(assetId);
      }
    }
    logActivity('doc', `删除文档「${row.name}」`, { docId: id });
    return { ok: true, id };
  });

  /** 动作：摘要 / 大纲 / 翻译 / 重写 / 抽取 / 问答（长文档自动分块 + 汇总） */
  app.post('/api/docs/:id/transform', async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = getRow(id);
    if (!row) return reply.code(404).send({ error: '文档不存在或已被删除' });

    const parsed = transformBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法', issues: parsed.error.issues });
    const body = parsed.data;

    const plan = planTransform(row, body);
    if (!plan.ok) {
      return reply.code(plan.status).send({ error: plan.error, hint: plan.hint, meta: plan.meta });
    }
    const { text, chunks, truncated } = plan;

    const picked = pickDocTarget(body.providerId, body.model);
    if (picked.error) return reply.code(picked.error.status).send({ error: picked.error.message });
    const { provider, modelId, modelLabel, demo } = picked.target!;

    const { base: instruction, extra, askLine, lang } = promptParts(body.action, body.instruction, body.targetLang);
    const usage: TokenUsage = {};
    let usedModel = modelId;

    try {
      if (chunks.length === 1) {
        const result = await complete(
          provider,
          modelId,
          [
            { role: 'system', content: '你是星巢工作台的文档处理引擎，输出必须是干净的 Markdown，不要空话，不要重复原文。' },
            {
              role: 'user',
              content: `${instruction}${lang}${extra}${askLine}${truncated ? `\n\n（注：文档过长，只处理了前 ${chunks.length} 块）` : ''}\n\n===== 文档开始 =====\n${chunks[0]}\n===== 文档结束 =====`,
            },
          ],
          { temperature: 0.3, maxTokens: 4000 },
        );
        addUsage(usage, result.usage);
        logActivity('doc', `文档「${row.name}」完成 ${ACTION_LABELS[body.action] ?? body.action}`, {
          docId: id,
          chars: text.length,
          model: `${provider.name} / ${modelLabel}`,
        });
        return {
          text: result.text,
          chunks: 1,
          usage,
          provider: { id: provider.id, name: provider.name, model: modelId, label: modelLabel, demo },
          truncated: false,
        };
      }

      const partials: string[] = [];
      for (let index = 0; index < chunks.length; index += 1) {
        const result = await complete(
          provider,
          modelId,
          [
            {
              role: 'system',
              content:
                '你在处理一份长文档的第 N 块，请只针对这一块输出简洁要点/译文，不要引用其他分块，供后续汇总。',
            },
            {
              role: 'user',
              content: `这是第 ${index + 1}/${chunks.length} 块。\n${instruction}${lang}${askLine}\n\n${chunks[index]}`,
            },
          ],
          { temperature: 0.3, maxTokens: 1600 },
        );
        addUsage(usage, result.usage);
        partials.push(`### 分块 ${index + 1}\n${result.text}`);
      }

      let mergedText: string;
      let mergedModel = modelId;
      try {
        const merged = await complete(
          provider,
          modelId,
          [
            {
              role: 'system',
              content:
                '你是文档总编，负责把各分块结论整合成一份连贯、不重复的最终稿；保留分块里的关键信息与术语。',
            },
            {
              role: 'user',
              content: `${instruction}${lang}${extra}${askLine}\n\n以下是各分块结果：\n\n${partials.join('\n\n')}`,
            },
          ],
          { temperature: 0.25, maxTokens: 4000 },
        );
        addUsage(usage, merged.usage);
        mergedText = merged.text;
        mergedModel = modelId;
      } catch (mergeErr) {
        // 汇总失败时退化为分块拼接，至少让用户拿到结果
        mergedText = `${partials.join('\n\n')}\n\n---\n> 汇总调用失败（${errorMessage(mergeErr)}），以上是各分块结果原文。`;
      }
      usedModel = mergedModel;
      logActivity(
        'doc',
        `文档「${row.name}」分 ${chunks.length} 块完成 ${ACTION_LABELS[body.action] ?? body.action}${truncated ? '（超长已截断）' : ''}`,
        { docId: id, chars: text.length, model: `${provider.name} / ${modelLabel}` },
      );
      return {
        text: mergedText,
        chunks: chunks.length,
        usage,
        truncated,
        partials,
        provider: { id: provider.id, name: provider.name, model: usedModel, label: modelLabel, demo },
      };
    } catch (err) {
      return reply.code(502).send({
        error: `文档处理失败：${errorMessage(err)}`,
        hint: demo ? '内置演示引擎异常，可到设置里切换厂商' : '检查厂商密钥与网络，或换一个模型重试',
      });
    }
  });

  /**
   * 流式版本（SSE）：事件 meta / progress / delta / done / error。
   * 参数与 /transform 完全一致；前端在流不可用时（老后端 404 / 代理不支持）自动回退到非流式接口。
   * 客户端断开连接即视为取消：中止上游模型请求并停止继续写入。
   */
  app.post('/api/docs/:id/transform/stream', async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = getRow(id);
    if (!row) return reply.code(404).send({ error: '文档不存在或已被删除' });

    const parsed = transformBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法', issues: parsed.error.issues });
    const body = parsed.data;

    const plan = planTransform(row, body);
    if (!plan.ok) {
      return reply.code(plan.status).send({ error: plan.error, hint: plan.hint, meta: plan.meta });
    }
    const { text, chunks, truncated } = plan;

    const picked = pickDocTarget(body.providerId, body.model);
    if (picked.error) return reply.code(picked.error.status).send({ error: picked.error.message });
    const { provider, modelId, modelLabel, demo } = picked.target!;
    const providerInfo = { id: provider.id, name: provider.name, model: modelId, label: modelLabel, demo };
    const { base: instruction, extra, askLine, lang } = promptParts(body.action, body.instruction, body.targetLang);

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let closed = false;
    const controller = new AbortController();
    const heartbeat = setInterval(() => {
      if (closed) return;
      try {
        raw.write(': ping\n\n');
      } catch {
        closed = true;
      }
    }, 15_000);
    const shutdown = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      controller.abort();
    };
    raw.on('close', shutdown);
    raw.on('error', shutdown);

    const send = (event: string, data: unknown): boolean => {
      if (closed) return false;
      try {
        raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        return true;
      } catch {
        shutdown();
        return false;
      }
    };

    const usage: TokenUsage = {};
    const streamOnce = async (
      messages: GatewayMessage[],
      options: { temperature: number; maxTokens: number },
      onDelta?: (piece: string) => void,
    ): Promise<string> => {
      let out = '';
      for await (const chunk of streamChat(provider, modelId, messages, { ...options, signal: controller.signal })) {
        if (closed) break;
        if (chunk.type === 'delta') {
          out += chunk.text;
          onDelta?.(chunk.text);
        } else if (chunk.type === 'usage') {
          addUsage(usage, chunk.usage);
        }
      }
      return out;
    };

    send('meta', {
      docId: id,
      action: body.action,
      chunks: chunks.length,
      truncated,
      provider: providerInfo,
      chars: text.length,
    });

    try {
      if (chunks.length === 1) {
        const finalText = await streamOnce(
          [
            { role: 'system', content: '你是星巢工作台的文档处理引擎，输出必须是干净的 Markdown，不要空话，不要重复原文。' },
            {
              role: 'user',
              content: `${instruction}${lang}${extra}${askLine}\n\n===== 文档开始 =====\n${chunks[0]}\n===== 文档结束 =====`,
            },
          ],
          { temperature: 0.3, maxTokens: 4000 },
          (piece) => {
            send('delta', { text: piece });
          },
        );
        if (closed) return;
        logActivity('doc', `文档「${row.name}」流式完成 ${ACTION_LABELS[body.action] ?? body.action}`, {
          docId: id,
          chars: text.length,
          model: `${provider.name} / ${modelLabel}`,
        });
        send('done', { text: finalText, chunks: 1, usage, truncated, provider: providerInfo });
        return;
      }

      const partials: string[] = [];
      for (let index = 0; index < chunks.length; index += 1) {
        if (closed) return;
        send('progress', { phase: 'chunk', index: index + 1, total: chunks.length });
        const part = await streamOnce(
          [
            {
              role: 'system',
              content:
                '你在处理一份长文档的第 N 块，请只针对这一块输出简洁要点/译文，不要引用其他分块，供后续汇总。',
            },
            {
              role: 'user',
              content: `这是第 ${index + 1}/${chunks.length} 块。\n${instruction}${lang}${askLine}\n\n${chunks[index]}`,
            },
          ],
          { temperature: 0.3, maxTokens: 1600 },
        );
        if (closed) return;
        partials.push(`### 分块 ${index + 1}\n${part}`);
      }

      if (closed) return;
      send('progress', { phase: 'merge', index: chunks.length, total: chunks.length });
      let finalText: string;
      try {
        finalText = await streamOnce(
          [
            {
              role: 'system',
              content: '你是文档总编，负责把各分块结论整合成一份连贯、不重复的最终稿；保留分块里的关键信息与术语。',
            },
            {
              role: 'user',
              content: `${instruction}${lang}${extra}${askLine}\n\n以下是各分块结果：\n\n${partials.join('\n\n')}`,
            },
          ],
          { temperature: 0.25, maxTokens: 4000 },
          (piece) => {
            send('delta', { text: piece });
          },
        );
      } catch (mergeErr) {
        if (closed) return;
        finalText = `${partials.join('\n\n')}\n\n---\n> 汇总调用失败（${errorMessage(mergeErr)}），以上是各分块结果原文。`;
        send('delta', { text: finalText });
      }
      if (closed) return;
      logActivity(
        'doc',
        `文档「${row.name}」流式分 ${chunks.length} 块完成 ${ACTION_LABELS[body.action] ?? body.action}${truncated ? '（超长已截断）' : ''}`,
        { docId: id, chars: text.length, model: `${provider.name} / ${modelLabel}` },
      );
      send('done', { text: finalText, chunks: chunks.length, usage, truncated, provider: providerInfo });
    } catch (err) {
      if (!closed) {
        send('error', {
          message: `文档处理失败：${errorMessage(err)}`,
          hint: demo ? '内置演示引擎异常，可到设置里切换厂商' : '检查厂商密钥与网络，或换一个模型重试',
        });
      }
    } finally {
      clearInterval(heartbeat);
      try {
        raw.end();
      } catch {
        /* 客户端已断开 */
      }
    }
  });

  /**
   * 把生成结果导出为文件（落到 data/exports，前端用 /api/exports/<文件名> 下载）。
   * format: md（默认，保留 Markdown）/ txt（去掉 Markdown 语法）/ json（结构化：来源 + 动作 + 模型 + usage + 正文）。
   */
  app.post('/api/docs/:id/export', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = exportBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '参数不合法' });
    const body = parsed.data;
    const row = getRow(id);
    if (!row) return reply.code(404).send({ error: '文档不存在或已被删除' });

    const format = body.format ?? 'md';
    const includeSource = Boolean(body.includeSource);
    const SOURCE_EXPORT_LIMIT = 20_000;
    const sourceText = includeSource
      ? row.text.length > SOURCE_EXPORT_LIMIT
        ? `${row.text.slice(0, SOURCE_EXPORT_LIMIT)}\n\n…（原文过长，仅附前 ${SOURCE_EXPORT_LIMIT} 字，完整原文见文档预览）`
        : row.text
      : '';
    const docMeta = safeJson<Record<string, unknown>>(row.meta, {});
    const exportedAt = now();
    const source = {
      docId: row.id,
      name: row.name,
      kind: row.kind,
      mime: row.mime,
      size: row.size,
      chars: row.text.length,
      createdAt: row.created_at,
      meta: {
        pages: docMeta.pages,
        sheetCount: docMeta.sheetCount,
        sheets: docMeta.sheets,
        totalRows: docMeta.totalRows,
        totalCols: docMeta.totalCols,
        slides: docMeta.slides,
        needsOcr: docMeta.needsOcr,
        warning: docMeta.warning,
      },
    };

    let output = body.content;
    let extension = 'md';
    if (format === 'txt') {
      output = markdownToPlainText(body.content);
      if (includeSource) output += `\n\n--- 原文对照 ---\n\n${markdownToPlainText(sourceText)}`;
      extension = 'txt';
    } else if (format === 'json') {
      output = JSON.stringify(
        {
          exportedAt: new Date(exportedAt).toISOString(),
          app: 'StarNest',
          format: 'json',
          action: body.action ?? null,
          instruction: body.instruction ?? null,
          provider: body.provider ?? null,
          usage: body.usage ?? null,
          includedSource: includeSource,
          ...(includeSource ? { sourceText, sourceTextChars: sourceText.length } : {}),
          source,
          content: body.content,
        },
        null,
        2,
      );
      extension = 'json';
    } else if (includeSource) {
      output = `${body.content}\n\n---\n\n## 原文对照\n\n${
        sourceText.trim() ? sourceText : '（这份文档没有抽取到正文，无原文可对照）'
      }`;
    }

    const rawBase = (body.name?.trim() || row.name).replace(/\.[^.\\/]+$/, '');
    const base = safeName(rawBase || '文档');
    const fileName = `${base}-${fileNameStamp()}.${extension}`;
    fs.mkdirSync(PATHS.exports, { recursive: true });
    const absolute = path.join(PATHS.exports, fileName);
    fs.writeFileSync(absolute, output, 'utf8');
    const bytes = Buffer.byteLength(output, 'utf8');
    logActivity('doc', `导出文档「${row.name}」为 ${format.toUpperCase()}（${fileName}）`, {
      docId: id,
      bytes,
      format,
      action: body.action ?? null,
    });
    return {
      url: `/api/exports/${encodeURIComponent(fileName)}`,
      name: fileName,
      format,
      bytes,
      chars: output.length,
      includedSource: includeSource,
    };
  });

  /** 小工具：前端显示「按字数估算 token」 */
  app.post('/api/docs/estimate', async (req, reply) => {
    const parsed = z.object({ text: z.string().max(2_000_000) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法' });
    const tokens = estimateTokens(parsed.data.text);
    return { chars: parsed.data.text.length, tokens, chunks: Math.max(1, Math.ceil(parsed.data.text.length / MAX_CHUNK_CHARS)) };
  });
}
