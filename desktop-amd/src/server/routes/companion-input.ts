import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { db, getSettings, listProviders } from '../db.ts';
import { errorMessage, now } from '../utils.ts';
import {
  DEFAULT_INPUT_SETTINGS,
  INPUT_ACTIONS,
  INPUT_SHOT_DIR,
  IndependentInputEngine,
  describeInputResult,
  independentInputAvailable,
  normalizeInputSettings,
  type IndependentInputSettings,
} from '../services/independentInput.ts';
import { AsrUnavailableError, asrAvailability, transcribeAudio } from '../services/asr.ts';
import { workspaceBrief } from '../services/workspaceBrief.ts';
import { addMemory } from '../services/memory.ts';

/**
 * 智能陪伴：把「独立输入」的读屏 + 操作能力，接成星巢的陪伴式助手。
 *
 * - 读屏：只读取前台窗口截图，不碰主人的鼠标键盘；
 * - 建议：截图 + 窗口标题交给当前对话模型，产出「他正在做什么 + 一句建议」；
 * - 代操作：所有点击/输入都必须指定目标 hwnd，physical 恒定禁用。
 *
 * 隐私：截图只写本机 data/independent-input/shots，不上传任何第三方；
 * 只有用户主动点「生成建议」时，图片才会随请求发给他自己配置的模型厂商。
 */

const KV_KEY = 'companion.input';

function loadSettings(): IndependentInputSettings {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(KV_KEY) as { value: string } | undefined;
  if (!row) return { ...DEFAULT_INPUT_SETTINGS };
  try {
    return normalizeInputSettings(JSON.parse(row.value) as Partial<IndependentInputSettings>);
  } catch {
    return { ...DEFAULT_INPUT_SETTINGS };
  }
}

function saveSettings(next: IndependentInputSettings): IndependentInputSettings {
  db.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(KV_KEY, JSON.stringify(next), now());
  return next;
}

/** 全局单例：一个 sidecar 进程服务所有请求 */
const engine = new IndependentInputEngine(DEFAULT_INPUT_SETTINGS);
let engineSynced = false;

function syncEngine(): IndependentInputSettings {
  if (!engineSynced) {
    const loaded = loadSettings();
    engine.applySettings(loaded);
    engineSynced = true;
    return loaded;
  }
  return engine.current;
}

function shotPath(): string {
  fs.mkdirSync(INPUT_SHOT_DIR, { recursive: true });
  return path.join(INPUT_SHOT_DIR, `shot-${Date.now()}.png`);
}

/** 把落盘截图读成 data URL，供网关的视觉通道使用；读不到返回空串 */
function readShotAsDataUrl(shotUrl: string): string {
  try {
    const name = path.basename(shotUrl);
    if (!/^shot-\d{6,}\.png$/.test(name)) return '';
    const abs = path.join(INPUT_SHOT_DIR, name);
    const buf = fs.readFileSync(abs);
    if (!buf.length || buf.length > 12 * 1024 * 1024) return '';
    return `data:image/png;base64,${buf.toString('base64')}`;
  } catch {
    return '';
  }
}

interface CompanionAdvice {
  ok: boolean;
  /** 前台窗口标题 */
  window?: string;
  /** 截图在本机的相对 URL（/api/companion/shots/<file>） */
  shot?: string;
  /** 模型给出的「他在做什么」 */
  observation?: string;
  /** 一句可执行建议 */
  advice?: string;
  /** 说话人：住客/模型显示名 */
  speaker?: string;
  model?: string;
  /** 本条观察是否真的看了截图（false=仅凭窗口标题） */
  vision?: boolean;
  error?: string;
  costMs?: number;
}

export default async function companionInputRoutes(app: FastifyInstance) {
  const availability = independentInputAvailable();

  app.get('/api/companion/input', async () => {
    const settings = syncEngine();
    return {
      available: availability.ok,
      reason: availability.reason ?? '',
      running: engine.running,
      lastError: engine.lastErrorMessage,
      settings,
      actions: INPUT_ACTIONS,
      hotkey: 'Ctrl+Alt+Q',
      shotDir: INPUT_SHOT_DIR,
    };
  });

  app.patch('/api/companion/input', async (req) => {
    const body = (req.body ?? {}) as Partial<IndependentInputSettings>;
    const next = normalizeInputSettings(body, loadSettings());
    saveSettings(next);
    engineSynced = true;
    engine.applySettings(next);
    return {
      ok: true,
      available: availability.ok,
      reason: availability.reason ?? '',
      running: engine.running,
      lastError: engine.lastErrorMessage,
      settings: engine.current,
    };
  });

  app.post('/api/companion/input/action', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const action = String(body.action ?? 'status').toLowerCase();
    if (!(INPUT_ACTIONS as readonly string[]).includes(action)) {
      return reply.code(400).send({ error: `不支持的 action：${action}` });
    }
    const settings = syncEngine();
    if (!settings.enabled) {
      return reply.code(409).send({ error: '独立输入总开关已关闭，请先在陪伴面板打开' });
    }
    if (String(body.mode ?? '').toLowerCase() === 'physical') {
      return reply.code(400).send({ error: '星巢禁用 physical：会移动真实鼠标、抢输入焦点' });
    }
    const needsHwnd = ['click', 'type', 'key', 'scroll', 'drag'];
    if (needsHwnd.includes(action) && !Number(body.hwnd)) {
      return reply.code(400).send({ error: `${action} 必须带目标窗口 hwnd（先调 windows 获取）` });
    }

    try {
      if (action === 'capture') {
        const target = String(body.path ?? shotPath());
        const rect = String(body.rect ?? '');
        const result = await engine.request('capture', { path: target, rect }, 30_000);
        const saved = String(result.path ?? target);
        return {
          ok: true,
          action,
          text: describeInputResult('capture', result),
          raw: result,
          shot: toShotUrl(saved),
        };
      }
      const args: Record<string, unknown> = {};
      for (const key of ['x', 'y', 'toX', 'toY', 'hwnd', 'count', 'delta', 'durationMs']) {
        if (Number.isFinite(Number(body[key])) && body[key] !== undefined && body[key] !== null) {
          args[key] = Number(body[key]);
        }
      }
      for (const key of ['text', 'keys', 'button', 'mode', 'show', 'cursorMode', 'replace']) {
        if (body[key] !== undefined && body[key] !== null) args[key] = body[key];
      }
      if (Number.isFinite(Number(body.cursorSize))) args.cursorSize = Number(body.cursorSize);
      if (args.mode === undefined) args.mode = 'auto';

      const timeouts: Record<string, number> = { type: 60_000, drag: 90_000 };
      const result = await engine.request(action, args, timeouts[action] ?? 30_000);
      return { ok: true, action, text: describeInputResult(action, result), raw: result };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(500).send({ error: `独立输入执行失败：${message}` });
    }
  });

  /** 列出可操作的窗口（供用户挑选目标 hwnd） */
  app.get('/api/companion/input/windows', async (_req, reply) => {
    const settings = syncEngine();
    if (!settings.enabled) return reply.code(409).send({ error: '独立输入总开关已关闭' });
    try {
      const result = await engine.request('windows', {}, 15_000);
      return { ok: true, windows: result.windows ?? [] };
    } catch (error) {
      return reply.code(500).send({ error: `读取窗口失败：${error instanceof Error ? error.message : String(error)}` });
    }
  });

  /** 截图静态目录：只暴露本机陪伴截图 */
  app.get('/api/companion/shots/:file', async (req, reply) => {
    const file = String((req.params as { file?: string }).file ?? '');
    if (!/^shot-\d{6,}\.png$/.test(file)) return reply.code(400).send({ error: '文件名不合法' });
    const full = path.join(INPUT_SHOT_DIR, file);
    if (!fs.existsSync(full)) return reply.code(404).send({ error: '截图不存在' });
    const data = fs.readFileSync(full);
    reply.header('Content-Type', 'image/png').header('Cache-Control', 'no-store');
    return reply.send(data);
  });

  /** 把「现在屏幕在做什么」变成一句陪伴建议 */
  app.post('/api/companion/observe', async (req, reply) => {
    const body = (req.body ?? {}) as { useModel?: boolean; speaker?: string };
    const settings = syncEngine();
    const startedAt = now();
    const appSettings = getSettings();

    // 1) 只读拿前台窗口信息（不需要总开关也能读，避免「想看一眼」被拦）
    let foreground: Record<string, unknown> | undefined;
    let windows: unknown[] = [];
    if (availability.ok) {
      try {
        if (settings.enabled) {
          const status = await engine.request('status', {}, 10_000);
          foreground = status.foreground as Record<string, unknown> | undefined;
          const list = await engine.request('windows', {}, 15_000);
          windows = (list.windows as unknown[]) ?? [];
        }
      } catch (error) {
        app.log.warn({ err: error }, 'companion observe: 读取窗口失败');
      }
    }

    const windowTitle = String(foreground?.title ?? '').trim();
    const advice: CompanionAdvice = {
      ok: true,
      window: windowTitle,
      speaker: body.speaker ?? appSettings.userName,
    };

    // 2) 截图（需要总开关，因为要走 sidecar）
    let shotUrl = '';
    if (settings.enabled && availability.ok) {
      try {
        const target = shotPath();
        const result = await engine.request('capture', { path: target, rect: '' }, 30_000);
        const saved = String(result.path ?? target);
        shotUrl = toShotUrl(saved);
        advice.shot = shotUrl;
      } catch (error) {
        app.log.warn({ err: error }, 'companion observe: 截图失败');
      }
    }

    // 3) 交给模型写「观察 + 建议」；有截图时优先走视觉模型真看图，没图/没视觉能力才退回标题
    if (body.useModel !== false) {
      try {
        const models = listChatModels();
        const shotData = shotUrl ? readShotAsDataUrl(shotUrl) : '';
        const defaultPick = models.find(
          (m) => m.providerId === appSettings.defaultChatProviderId && m.modelId === appSettings.defaultChatModel,
        );
        // 有截图时：默认模型若支持视觉就用它，否则挑一个视觉模型；都没有则退回默认文本模型
        const visionPick = shotData ? models.find((m) => m.vision && m.local) ?? models.find((m) => m.vision) : undefined;
        const picked = visionPick ?? defaultPick ?? models[0];
        if (picked) {
          const { complete } = await import('../gateway.ts');
          const provider = listProviders().find((p) => p.id === picked.providerId);
          if (provider) {
            const seesImage = Boolean(shotData && picked.vision);
            const prompt = [
              seesImage
                ? '下面是用户当前电脑屏幕的截图。仔细看画面内容（打开的窗口、正在编辑的文字/代码、游戏、网页等）。'
                : `用户正在使用 Windows 电脑，当前前台窗口标题是：「${windowTitle || '未知'}」。`,
              !seesImage && windows.length
                ? `可见窗口还有：${windows
                    .slice(0, 8)
                    .map((w) => String((w as { title?: string }).title ?? ''))
                    .filter(Boolean)
                    .join('、')}。`
                : '',
              '请用一句话说他现在大概在做什么（基于画面，不要编造看不清的细节），再用一句话给一条克制、具体的建议；',
              '如果看不出就直说看不出来，不要猜。总字数不超过 80 字，不要用列表、不要复述窗口标题。',
            ]
              .filter(Boolean)
              .join('\n');
            const result = await complete(
              provider,
              picked.modelId,
              [
                { role: 'system', content: '你是星巢的桌面陪伴助手，说话简短、体贴、不打扰。' },
                { role: 'user', content: prompt, ...(seesImage ? { images: [shotData] } : {}) },
              ],
              { maxTokens: 220 },
            );
            const line = (result.text || '').trim();
            if (line) {
              advice.observation = line;
              advice.speaker = picked.label || picked.modelId;
              advice.model = picked.modelId;
              advice.vision = seesImage;
            }
          }
        }
      } catch (error) {
        advice.error = `模型建议失败：${error instanceof Error ? error.message : String(error)}`;
      }
    }

    if (!advice.observation) {
      advice.observation = windowTitle
        ? `你正在用「${windowTitle}」。`
        : '暂时看不清你在做什么，需要我帮你看一眼吗？';
    }
    // 把「真看见」的观察沉淀为一条轻记忆（标题猜测不入，避免污染）；同摘要去重由 addMemory 负责
    if (advice.vision && advice.observation && !advice.error) {
      addMemory({
        kind: 'observation',
        summary: `屏幕观察：${advice.observation.slice(0, 50)}`,
        body: advice.observation,
        importance: 2,
      });
    }
    advice.costMs = now() - startedAt;
    return advice;
  });
  /* ==========================================================================
   *  语音输入（桌宠 / 智能陪伴共用）
   *  渲染层录音（MediaRecorder）→ base64 → 这里识别，避免 Electron 里 Web Speech 不可用。
   *  ========================================================================== */

  app.get('/api/companion/asr', async () => {
    const availability = asrAvailability();
    return {
      ...availability,
      note: availability.available
        ? '语音识别可用：录音后会走下方 engine'
        : availability.hint,
    };
  });

  app.post('/api/companion/asr', async (req, reply) => {
    const parsed = z
      .object({
        /** data URL 或纯 base64 */
        audio: z.string().min(1).max(40_000_000),
        mime: z.string().max(80).optional(),
        lang: z.string().max(16).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '参数不合法：需要 audio（base64 或 data URL）' });
    }
    const raw = parsed.data.audio;
    const base64 = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw;
    let buffer: Buffer;
    try {
      buffer = Buffer.from(base64, 'base64');
    } catch {
      return reply.code(400).send({ error: '音频解码失败：不是合法 base64' });
    }
    if (!buffer.length) return reply.code(400).send({ error: '音频是空文件' });
    try {
      const result = await transcribeAudio(buffer, { mime: parsed.data.mime, lang: parsed.data.lang });
      return result;
    } catch (err) {
      if (err instanceof AsrUnavailableError) {
        return reply.code(501).send({ error: err.message, hint: err.hint, availability: asrAvailability() });
      }
      return reply.code(503).send({ error: errorMessage(err) });
    }
  });

  /* ==========================================================================
   *  工程目录摘要（桌宠里选一个工程，对话时带上它的结构）
   *  ========================================================================== */

  app.post('/api/companion/workspace', async (req, reply) => {
    const parsed = z.object({ path: z.string().min(1).max(500) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 path' });
    const brief = workspaceBrief(parsed.data.path);
    if (!brief) {
      return reply.code(404).send({ error: '目录不存在或不是文件夹（也可能路径过长/无权限）' });
    }
    return brief;
  });
}

function toShotUrl(fullPath: string): string {
  const name = path.basename(fullPath);
  return `/api/companion/shots/${name}`;
}



function listChatModels(): Array<{
  providerId: string;
  providerName?: string;
  modelId: string;
  label: string;
  local?: boolean;
  vision?: boolean;
}> {
  const out: Array<{
    providerId: string;
    providerName?: string;
    modelId: string;
    label: string;
    local?: boolean;
    vision?: boolean;
  }> = [];
  for (const provider of listProviders()) {
    if (!provider.enabled) continue;
    for (const model of provider.models ?? []) {
      // 只取能做对话的模型（capabilities 含 chat）
      if (!model.capabilities?.includes('chat')) continue;
      out.push({
        providerId: provider.id,
        providerName: provider.name,
        modelId: model.id,
        label: model.label || model.id,
        local: provider.kind === 'ollama',
        vision: model.capabilities?.includes('vision') ?? false,
      });
    }
  }
  return out;
}