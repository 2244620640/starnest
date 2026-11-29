import fs from 'node:fs';
import { enhancePrompt, promptFromImage } from '../promptEnhance.ts';
import path from 'node:path';
import { PATHS } from '../../env.ts';
import { listProviders, logActivity } from '../../db.ts';
import { errorMessage, now, resolveInside, sleep, uid } from '../../utils.ts';
import { createJob, getJob, updateJob } from '../mediaJobs.ts';
import { generateImage } from '../imageAdapters.ts';
import { getComfyTemplate, interruptActiveComfyJob, normalizeComfyBaseUrl } from '../comfyui.ts';
import { writePlaceholderImage } from '../mockArt.ts';
import type {
  AgentConfig,
  AgentEvent,
  AgentIllustrationResult,
  AgentPromptPack,
  AgentSource,
  AgentStep,
  AgentStepId,
  ImageGenRequest,
  MediaOutput,
  ProviderConfig,
} from '../../../shared/types.ts';
import { browserAvailability, cleanupProfileDir, flushPendingProfileCleanups, BrowserSession } from './cdp.ts';
import { downloadReferenceImages, fetchHtmlPage, isMoegirlUrl, moegirlPage, moegirlPageUrlOf, moegirlSearch, type DownloadedRef } from './wiki.ts';
import { AgentSearchError, filterCharacterSources, searchSources } from './search.ts';
import {
  buildPromptPack,
  extractPromptExcerpt,
  findUnsafeTerm,
  parseInstruction,
  resolveTextEngine,
  suggestGenerationPlan,
  SAFE_REFUSAL_MESSAGE,
  type AgentPromptPlan,
  type ParsedInstruction,
  type TextEngine,
} from './prompt.ts';
import { loadAgentCache, makeAgentCacheKey, saveAgentCache, type AgentCacheEntry } from './cache.ts';
import {
  getMaterial,
  materialImageDataUrls,
  materialProfilePromptText,
  materialRefImages,
  type MaterialPack,
} from './materials.ts';
import { refUrlOf, resolveRefPath } from './config.ts';

/** 结果里附加的缓存信息（shared 类型之外的扩展字段，前端可忽略） */
export interface AgentCacheInfo {
  hit: boolean;
  key?: string;
  savedAt?: number;
}

export type AgentIllustrationResultEx = AgentIllustrationResult & {
  cache?: AgentCacheInfo;
  /** 使用角色素材包时的命中信息 */
  material?: { id: string; game: string; character: string; imageCount: number; profileChars: number };
  /** 提示词包同时带 width/height/templateId 建议（AgentPromptPlan） */
};

/**
 * 联网创作 Agent 流水线（7 步）：
 *
 *   parse → search → browse → extract → prompt → generate → verify
 *
 * 设计原则：
 * - 每一步都发 `step` 事件（running / done / error），另有 `log` 事件解释细节；
 * - 浏览器/CDP 只是「看得见」的证明与通用页面读取通道；CDP 起不来时降级纯 HTTP，
 *   moegirl 走 API（仍会真实打开浏览器 1.5 秒证明可见）；
 * - 图像引擎优先级：在线的 ComfyUI → 可用的 OpenAI 兼容 → 内置演示引擎（demo:true）；
 * - 总硬超时 120 秒；外部取消信号 → 关闭浏览器 + 中断 ComfyUI 任务；
 * - 所有异常都翻译成中文 AgentError（路由据此发 error 事件 / 4xx，不抛英文堆栈）。
 */

export const AGENT_TOTAL_TIMEOUT_MS = (() => {
    const env = Number(process.env.AGENT_TOTAL_TIMEOUT_MS ?? '');
    if (Number.isFinite(env) && env >= 30_000 && env <= 1_800_000) return env;
    return 120_000;
  })();

export const AGENT_STEP_TITLES: Record<AgentStepId, string> = {
  parse: '解析指令',
  search: '联网检索',
  browse: '打开浏览器',
  extract: '提取设定与参考图',
  prompt: '生成提示词',
  generate: '调用绘图引擎',
  verify: '校验产物',
};

const STEP_ORDER: AgentStepId[] = ['parse', 'search', 'browse', 'extract', 'prompt', 'generate', 'verify'];

export class AgentError extends Error {
  readonly step?: AgentStepId;
  constructor(message: string, step?: AgentStepId) {
    super(message);
    this.name = 'AgentError';
    this.step = step;
  }
}

export class AgentCanceledError extends Error {
  constructor(message = '已取消') {
    super(message);
    this.name = 'AgentCanceledError';
  }
}

export interface PipelineInput {
  /** 生成前用本地 Qwen/Swift 润色提示词（离线时规则兜底；失败不中断） */
  enhanceWithLocal?: boolean;
  /** 生成角色设定图/三视图：追加设定图提示词 + 横版尺寸 + 优先 charturn 模板 */
  sheetMode?: boolean;
  instruction: string;
  config: AgentConfig;
  emit: (event: AgentEvent) => void;
  /** 外部取消信号（SSE 客户端断开时触发） */
  signal?: AbortSignal;
  /** 站点地址（用于 verify 的 HEAD 校验；测试注入环境可省略） */
  origin?: string;
  /** 覆盖 ComfyUI 模板 id（优先级高于 config.templateId） */
  templateId?: string;
  /** 角色素材包 id：参考图/设定优先从素材包取 */
  materialId?: string;
}

/** 创建 7 个待执行步骤 */
export function createAgentSteps(): AgentStep[] {
  return STEP_ORDER.map((id) => ({ id, title: AGENT_STEP_TITLES[id], status: 'pending' as const }));
}

/** 收敛用：把任意错误转成中文 AgentError（已是的原样返回） */
function toAgentError(err: unknown, step: AgentStepId, timedOut: boolean): AgentError {
  if (timedOut) {
    return new AgentError(
      `整体流程超过 ${Math.round(AGENT_TOTAL_TIMEOUT_MS / 1000)} 秒，已中止。可以换更快的搜索源，或稍后重试。`,
      step,
    );
  }
  if (err instanceof AgentError) return err;
  if (err instanceof AgentCanceledError) {
    return new AgentError('任务已取消（浏览器与生成任务已停止）。', step);
  }
  return new AgentError(errorMessage(err) || '未知错误', step);
}

/* ------------------------------------------------------------------ 图像引擎选择 */

interface ImageEngineChoice {
  mode: 'engine' | 'mock-direct';
  provider?: ProviderConfig;
  modelId?: string;
  label: string;
  demo: boolean;
}

function isLocalEndpoint(baseUrl: string): boolean {
  const raw = (baseUrl || '').trim();
  if (!raw) return false;
  if (/^(mock|local):\/\//i.test(raw)) return true;
  try {
    const host = new URL(raw.includes('://') ? raw : `http://${raw}`).hostname.toLowerCase();
    return ['127.0.0.1', 'localhost', '0.0.0.0', '::1', '[::1]'].includes(host);
  } catch {
    return /^(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])/i.test(raw);
  }
}

/** 探测 ComfyUI 是否在线（/system_stats，4 秒超时） */
async function probeComfyOnline(provider: ProviderConfig, signal: AbortSignal): Promise<boolean> {
  const base = normalizeComfyBaseUrl(provider.baseUrl);
  try {
    const res = await fetch(`${base}/system_stats`, {
      headers: provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {},
      signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * 选择图像引擎：
 * 1. 启用的 ComfyUI 厂商且在线 → 用 ComfyUI（模板 templateId 或默认；参考图走 img2img 模板）；
 * 2. 有密钥 / 本地地址的 openai kind 厂商且有 image 模型 → OpenAI 兼容接口；
 * 3. 内置演示引擎（mock 厂商，或直接 writePlaceholderImage）→ demo:true。
 */
async function chooseImageEngine(
  config: AgentConfig,
  overrideTemplateId: string | undefined,
  signal: AbortSignal,
  log: (text: string) => void,
): Promise<ImageEngineChoice> {
  const providers = listProviders().filter((provider) => provider.enabled);
  for (const provider of providers.filter((item) => item.kind === 'comfyui')) {
    const online = await probeComfyOnline(provider, signal);
    if (!online) {
      log(`ComfyUI 厂商「${provider.name}」未在线（${normalizeComfyBaseUrl(provider.baseUrl)}），已跳过`);
      continue;
    }
    const modelId = provider.models.find((model) => model.capabilities.includes('image'))?.id ?? provider.models[0]?.id ?? 'sdxl';
    return {
      mode: 'engine',
      provider,
      modelId,
      label: `ComfyUI（${provider.name} · ${overrideTemplateId ?? config.templateId ?? '默认模板'}）`,
      demo: false,
    };
  }

  const openaiProvider = providers.find(
    (provider) =>
      provider.kind === 'openai' &&
      provider.models.some((model) => model.capabilities.includes('image')) &&
      (Boolean(provider.apiKey) || isLocalEndpoint(provider.baseUrl)),
  );
  if (openaiProvider) {
    const modelId = openaiProvider.models.find((model) => model.capabilities.includes('image'))!.id;
    return {
      mode: 'engine',
      provider: openaiProvider,
      modelId,
      label: `OpenAI 兼容图像接口（${openaiProvider.name}）`,
      demo: false,
    };
  }

  const mockProvider = providers.find((provider) => provider.kind === 'mock');
  if (mockProvider) {
    const modelId = mockProvider.models.find((model) => model.capabilities.includes('image'))?.id ?? 'nest-pixel';
    return { mode: 'engine', provider: mockProvider, modelId, label: '内置演示引擎（mock）', demo: true };
  }
  return { mode: 'mock-direct', label: '内置演示引擎（无厂商配置）', demo: true };
}

/** ComfyUI 模板解析：显式指定 > sdxl-anime（新版默认动漫模板）> 角色 img2img > 通用 img2img > t2i */
function pickComfyTemplateId(
  explicitTemplateId: string | undefined,
  plan: AgentPromptPlan | null,
  refCount: number,
): string | undefined {
  if (explicitTemplateId) return explicitTemplateId;
  const exists = (id: string): boolean => {
    try {
      return Boolean(getComfyTemplate(id));
    } catch {
      return false;
    }
  };
  // prompt 阶段已给出建议（在线 ComfyUI 默认 sdxl-anime），优先落实
  if (plan?.templateId && exists(plan.templateId)) return plan.templateId;
  if (exists('sdxl-anime')) return 'sdxl-anime';
  if (refCount > 0 && exists('sdxl-char-img2img')) return 'sdxl-char-img2img';
  if (refCount > 0 && exists('sdxl-img2img')) return 'sdxl-img2img';
  return refCount > 0 ? 'sdxl-img2img' : 'sdxl-t2i';
}

/* ------------------------------------------------------------------ 产物工具 */

/** 删除 /media/... 对应的生成物文件（取消任务后清理刚写出的文件） */
function purgeOutputUrls(urls: string[]): void {
  for (const url of urls) {
    if (!url.startsWith('/media/')) continue;
    const file = resolveInside(PATHS.media, url.slice('/media/'.length));
    if (!file) continue;
    const relative = path.relative(PATHS.media, file);
    const segments = relative.split(path.sep).filter(Boolean);
    if (segments.length !== 2) continue;
    if (!['images', 'videos', 'renders'].includes(segments[0])) continue;
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* 忽略：任务记录已标记取消 */
    }
  }
}

/** 缓存里的参考图 URL → DownloadedRef（生成时再用 refsToDataUrls 读文件） */
function refsFromCachedUrls(urls: string[]): DownloadedRef[] {
  const out: DownloadedRef[] = [];
  for (const url of urls) {
    const encoded = url.split('/').pop() ?? '';
    let file = encoded;
    try {
      file = decodeURIComponent(encoded);
    } catch {
      /* 保留原样 */
    }
    const ext = file.split('.').pop()?.toLowerCase() ?? 'png';
    const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    out.push({ file, bytes: 0, mime, sourceUrl: url });
  }
  return out;
}

/** 参考图绝对路径 → data URL（喂给 ComfyUI / SD img2img） */
function refsToDataUrls(refs: DownloadedRef[]): string[] {
  const out: string[] = [];
  for (const ref of refs) {
    const file = resolveRefPath(ref.file);
    if (!file) continue;
    try {
      const buffer = fs.readFileSync(file);
      out.push(`data:${ref.mime};base64,${buffer.toString('base64')}`);
    } catch {
      /* 忽略读取失败的参考图 */
    }
  }
  return out;
}

/** 与取消信号竞速：取消后立即 reject，底层适配器靠 isCanceled 自己尽快退出 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(new AgentCanceledError());
      return;
    }
    const onAbort = (): void => reject(new AgentCanceledError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/** 校验图片 URL 是否可访问：本地文件存在 + 可选 HEAD 200 */async function verifyOutputUrl(url: string, origin: string | undefined): Promise<string | null> {
  if (!url.startsWith('/media/')) return `产物 URL 不是本机媒体地址：${url}`;
  const file = resolveInside(PATHS.media, url.slice('/media/'.length));
  if (!file) return `产物路径越界：${url}`;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size <= 0) return `产物文件为空：${url}`;
  } catch {
    return `产物文件不存在：${url}`;
  }
  if (!origin) return null;
  try {
    const res = await fetch(`${origin.replace(/\/+$/, '')}${url}`, {
      method: 'HEAD',
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return `产物 URL 无法访问（HTTP ${res.status}）：${url}`;
    return null;
  } catch (err) {
    return `产物 URL 无法访问：${url}（${errorMessage(err).slice(0, 120)}）`;
  }
}

/* ------------------------------------------------------------------ 主流程 */

export async function runAgentPipeline(input: PipelineInput): Promise<AgentIllustrationResult> {
  const startedAt = now();
  const steps = createAgentSteps();
  const result: AgentIllustrationResultEx = {
    id: uid('run'),
    instruction: input.instruction,
    parsed: null,
    sources: [],
    references: [],
    prompt: null,
    images: [],
    demo: false,
    steps,
    startedAt,
    cache: { hit: false },
  };

  const emit = input.emit;
  let browser: BrowserSession | null = null;
  let jobId: string | undefined;
  let timedOut = false;
  let materialPack: MaterialPack | null = null;
  let materialRefDataUrls: string[] = [];

  /** 关闭浏览器会话（finally / 失败重试共用；显式宽化类型避免 TS 在 finally 里窄化成 never） */
  const closeBrowserSession = async (): Promise<void> => {
    const current: BrowserSession | null = browser;
    browser = null;
    if (!current) return;
    await current.close().catch(() => {});
    if (!current.profileCleaned || fs.existsSync(current.profileDir)) {
      const cleaned = await cleanupProfileDir(current.profileDir).catch(() => false);
      if (!cleaned) {
        emit({
          type: 'log',
          text: `警告：临时浏览器 profile 暂未删除（${current.profileDir}），已加入后台清理队列，下次启动会自动清理`,
          at: now(),
        });
        void flushPendingProfileCleanups();
      }
    }
  };

  const internal = new AbortController();
  const onExternalAbort = () => internal.abort();
  input.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    internal.abort();
  }, AGENT_TOTAL_TIMEOUT_MS);
  const signal = internal.signal;

  const log = (text: string): void => {
    emit({ type: 'log', text, at: now() });
  };

  const setStep = (id: AgentStepId, status: AgentStep['status'], detail?: string): void => {
    const step = steps.find((item) => item.id === id);
    if (!step) return;
    step.status = status;
    if (detail !== undefined) step.detail = detail.slice(0, 500);
    if (status === 'running') step.startedAt = step.startedAt ?? now();
    if (status === 'done' || status === 'error') step.endedAt = now();
    emit({ type: 'step', step: { ...step } });
  };

  const checkAbort = (step: AgentStepId): void => {
    if (timedOut) {
      throw new AgentError(
        `整体流程超过 ${Math.round(AGENT_TOTAL_TIMEOUT_MS / 1000)} 秒，已中止。可以换更快的搜索源，或稍后重试。`,
        step,
      );
    }
    if (signal.aborted) throw new AgentCanceledError('用户已取消');
  };

  /** 执行一步：自动发 running / done / error，并把异常收敛成中文 AgentError */
  const withStep = async (id: AgentStepId, run: () => Promise<string | void> | string | void): Promise<void> => {
    checkAbort(id);
    setStep(id, 'running');
    try {
      const detail = await run();
      checkAbort(id);
      setStep(id, 'done', detail ?? '');
    } catch (err) {
      const agentError = toAgentError(err, id, timedOut);
      setStep(id, 'error', agentError.message);
      throw agentError;
    }
  };

  try {
    /* ---------------- 1. parse ---------------- */
    let parsed: ParsedInstruction | null = null;
    let engine: TextEngine | null = null;
    await withStep('parse', async () => {
      const unsafeTerm = findUnsafeTerm(input.instruction);
      if (unsafeTerm) {
        throw new AgentError(SAFE_REFUSAL_MESSAGE, 'parse');
      }
      try {
        engine = resolveTextEngine(input.config);
      } catch (err) {
        throw new AgentError(errorMessage(err), 'parse');
      }
      const parsedResult = await parseInstruction(input.instruction, engine, { signal });
      parsed = parsedResult.parsed;
      result.parsed = parsedResult.parsed;
      if (parsedResult.note) log(parsedResult.note);
      if (!parsed.game && !parsed.character) {
        log('没有解析出明确的游戏 / 角色，将用整句指令作为检索词');
      }
      return `游戏「${parsed.game ?? '未识别'}」· 角色「${parsed.character ?? '未识别'}」${
        parsed.extra ? ` · 要求「${parsed.extra}」` : ''
      }`;
    });
    const parsedInstruction = parsed!;
    const textEngine = engine!;

    /* ---------------- 素材包命中检测（materialId） ---------------- */
    if (input.materialId) {
      materialPack = getMaterial(input.materialId);
      if (!materialPack) throw new AgentError('素材包不存在或已删除，请重新采集', 'parse');
      result.material = {
        id: materialPack.id,
        game: materialPack.game,
        character: materialPack.character,
        imageCount: materialPack.images.length,
        profileChars: materialPack.profile.textChars,
      };
      log(`素材包命中：${materialPack.game} / ${materialPack.character} · ${materialPack.images.length} 张图 · 设定 ${materialPack.profile.textChars} 字`);
    }

    /* ---------------- 缓存命中检测（相同游戏+角色 24h 内复用 sources/references） ---------------- */
    let cachedEntry: AgentCacheEntry | null = null;
    let cacheHit = false;
    const cacheKey = makeAgentCacheKey(parsedInstruction);
    if (!materialPack && cacheKey) {
      cachedEntry = loadAgentCache(parsedInstruction);
      if (cachedEntry) {
        cacheHit = true;
        result.cache = { hit: true, key: cacheKey, savedAt: cachedEntry.at };
        log(
          `缓存命中（24h）：复用「${parsedInstruction.game ?? '?'} / ${parsedInstruction.character ?? '?'}」的 ` +
            `${cachedEntry.sources.length} 个来源与 ${cachedEntry.references.length} 张参考图，跳过搜索/浏览器`,
        );
      }
    }

    /* ---------------- 2. search ---------------- */
    let sources: AgentSource[] = [];
    await withStep('search', async () => {
      if (materialPack) {
        sources = materialPack.sources.slice(0, 8);
        result.sources = sources;
        emit({ type: 'sources', sources });
        return `素材包命中 · 复用 ${sources.length} 个来源（${materialPack.sourceStats.filter((stat) => stat.status === 'hit').length} 个来源命中）`;
      }
      if (cachedEntry) {
        sources = cachedEntry.sources.slice(0, 6);
        result.sources = sources;
        emit({ type: 'sources', sources });
        return `缓存命中 · 复用 ${sources.length} 个来源（24h 内同角色）`;
      }
      const queryBase =
        [parsedInstruction.game, parsedInstruction.character].filter(Boolean).join(' ').trim() ||
        input.instruction.slice(0, 80);
      const terms = [parsedInstruction.game, parsedInstruction.character, parsedInstruction.extra].filter(
        (item): item is string => Boolean(item),
      );
      let rawSources: AgentSource[];
      try {
        rawSources = await searchSources({
          engine: input.config.searchEngine,
          query: queryBase,
          terms,
          maxSources: 8,
          signal,
        });
      } catch (err) {
        if (err instanceof AgentSearchError) throw new AgentError(err.message, 'search');
        throw err;
      }
      // 来源质量：优先 wiki/百科/官网/萌娘/GFwiki 的角色页，过滤时间线/首页/活动等
      const filtered = filterCharacterSources(rawSources, {
        game: parsedInstruction.game,
        character: parsedInstruction.character,
        max: 6,
      });
      sources = filtered.sources;
      result.sources = sources;
      emit({ type: 'sources', sources });
      if (filtered.dropped.length) {
        log(`来源过滤：剔除 ${filtered.dropped.length} 条非角色页（${filtered.dropped.slice(0, 3).map((item) => item.title.slice(0, 20)).join('、')}）`);
      }
      const firstSite = sources[0]?.site ?? (() => {
        try {
          return new URL(sources[0].url).hostname;
        } catch {
          return '未知站点';
        }
      })();
      return `搜索源 ${input.config.searchEngine} · ${sources.length} 条角色页 · 首选 ${firstSite}${filtered.dropped.length ? ` · 过滤 ${filtered.dropped.length} 条` : ''}`;
    });
    const bestSource = sources[0];

    /* ---------------- 3. browse ---------------- */
    let browserFallbackReason = '';
    const moegirlMode = !materialPack && !cachedEntry && input.config.searchEngine === 'moegirl' && isMoegirlUrl(bestSource.url);
    await withStep('browse', async () => {
      if (materialPack) {
        return `素材包命中 · 跳过浏览器（使用素材包来源与参考图）`;
      }
      if (cachedEntry) {
        return `缓存命中 · 跳过浏览器（复用 ${cachedEntry.sources.length} 个来源）`;
      }
      const { available, executable } = browserAvailability();
      if (!available) {
        browserFallbackReason = '本机没有找到 Edge / Chrome';
        log(`未找到浏览器可执行文件，降级为纯 HTTP 抓取`);
        return '浏览器降级：未找到 Edge / Chrome，改用纯 HTTP 抓取';
      }
      log(`浏览器：${executable}`);
      let lastError: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        checkAbort('browse');
        let session: BrowserSession | null = null;
        try {
          session = await BrowserSession.launch({ headless: input.config.headless });
          await session.navigate(bestSource.url, 25_000);
          browser = session;
          const title = await session.getTitle();
          const modeText = input.config.headless ? '无头模式' : '真实窗口';
          log(`已打开 ${bestSource.url}${title ? `（${title}）` : ''}`);
          if (moegirlMode) {
            await sleep(1500);
            await session.close();
            browser = null;
            return `已打开 ${bestSource.url}（${modeText}，1.5 秒后关闭；正文改用萌娘百科 API）`;
          }
          return `已打开 ${bestSource.url}（${modeText}${title ? ` · ${title}` : ''}）`;
        } catch (err) {
          lastError = err;
          // 关键：navigate 失败时 session 还没赋给 browser，必须在这里关掉，否则会漏浏览器/profile
          try {
            if (session) await session.close();
          } catch {
            /* ignore */
          }
          if (browser) {
            await browser.close().catch(() => {});
            browser = null;
          }
          if (attempt === 0) {
            log(`浏览器启动 / 打开失败，重试一次：${errorMessage(err).slice(0, 200)}`);
            await sleep(400);
          }
        }
      }
      browserFallbackReason = errorMessage(lastError).slice(0, 300);
      log(`真实浏览器不可用，已降级为纯 HTTP 抓取：${browserFallbackReason}`);
      return `浏览器启动失败，已降级为纯 HTTP 抓取：${browserFallbackReason}`;
    });

    /* ---------------- 4. extract ---------------- */
    let pageText = '';
    let refs: DownloadedRef[] = [];
    let refCacheHits = 0;
    await withStep('extract', async () => {
      let candidates: string[] = [];
      if (materialPack) {
        const materialRefs = materialRefImages(materialPack, Math.min(6, Math.max(1, input.config.maxRefs)));
        refs = materialRefs.map((ref) => ({ file: ref.file, bytes: 0, mime: ref.mime, sourceUrl: ref.url }));
        materialRefDataUrls = materialImageDataUrls(materialPack, materialRefs.length);
        result.references = materialRefs.map((ref) => ref.url);
        if (result.references.length) emit({ type: 'references', references: result.references });
        pageText = materialProfilePromptText(materialPack.profile);
        log(`素材包命中 · 参考图 ${materialRefs.length} 张 · 设定 ${pageText.length} 字`);
        return `素材包命中 · 参考图 ${materialRefs.length} 张 · 设定 ${pageText.length} 字`;
      }
      if (cachedEntry) {
        pageText = (cachedEntry.excerpt ?? '').slice(0, input.config.maxPageChars);
        refs = refsFromCachedUrls(cachedEntry.references).slice(0, input.config.maxRefs);
        result.references = refs.map((ref) => refUrlOf(ref.file));
        if (result.references.length) emit({ type: 'references', references: result.references });
        log(`缓存命中 · 复用正文摘录 ${pageText.length} 字 + ${refs.length} 张参考图`);
        return `缓存命中 · 正文摘录 ${pageText.length} 字 · 参考图 ${refs.length} 张`;
      }
      if (browser) {
        try {
          pageText = await browser.getText();
          const images = await browser.getImages();
          candidates = images.map((image) => image.url);
          log(`页面正文 ${pageText.length} 字 · 图片候选 ${candidates.length} 张`);
        } catch (err) {
          log(`从浏览器读取页面失败：${errorMessage(err).slice(0, 160)}`);
        }
        await browser.close();
        browser = null;
      }

      if (!pageText.trim() && !candidates.length) {
        if (moegirlMode) {
          try {
            const page = await moegirlPage(bestSource.title || '未知页面', bestSource.url, {
              signal,
              maxChars: input.config.maxPageChars * 2,
            });
            pageText = page.text;
            candidates = page.images;
            log(`萌娘百科 API：正文 ${pageText.length} 字 · 图片候选 ${candidates.length} 张`);
          } catch (err) {
            log(`萌娘百科 API 失败，降级 HTML 抓取：${errorMessage(err).slice(0, 160)}`);
          }
        }
        if (!pageText.trim() && !candidates.length) {
          try {
            const page = await fetchHtmlPage(bestSource.url, {
              signal,
              maxChars: Math.max(20_000, input.config.maxPageChars * 2),
            });
            pageText = page.text;
            candidates = page.images;
            log(`HTTP 抓取：正文 ${pageText.length} 字 · 图片候选 ${candidates.length} 张`);
          } catch (err) {
            log(`HTTP 抓取失败：${errorMessage(err).slice(0, 160)}`);
          }
        }
      }

      // 首选来源正文太少 / 没有图片时，尝试后续来源补足（最多 2 个，控制总时长）
      if ((pageText.trim().length < 80 || !candidates.length) && sources.length > 1) {
        for (const source of sources.slice(1, 3)) {
          checkAbort('extract');
          if (pageText.trim().length >= 80 && candidates.length) break;
          try {
            const page = await fetchHtmlPage(source.url, { signal, maxChars: Math.max(20_000, input.config.maxPageChars) });
            if (pageText.trim().length < 80) pageText = page.text;
            candidates = Array.from(new Set([...candidates, ...page.images]));
            log(`补充来源 ${source.site ?? source.url}：图片候选累计 ${candidates.length} 张`);
          } catch {
            /* 单个来源失败不影响主流程 */
          }
        }
      }

      pageText = pageText.slice(0, input.config.maxPageChars);
      const download = await downloadReferenceImages(candidates, {
        maxRefs: input.config.maxRefs,
        referer: bestSource.url,
        signal,
      });
      refs = download.refs;
      refCacheHits += download.cacheHits;
      if (download.cacheHits > 0) {
        log(`参考图 URL 缓存命中 ${download.cacheHits} 张（24h，复用 data/browser/refs 已下载文件）`);
      }
      // 真实网络下补一轮萌娘百科角色页：补「角色立绘」参考图，并把萌娘百科加为来源。
      // 即使主来源已经有图，也优先用角色页立绘（更贴角色），再用主来源的图补足。
      if (
        input.config.searchEngine !== 'fixture' &&
        !moegirlMode &&
        (parsedInstruction.character || parsedInstruction.game)
      ) {
        try {
          const query = [parsedInstruction.game, parsedInstruction.character].filter(Boolean).join(' ');
          const wikiSources = await moegirlSearch(query, { signal, limit: 4 });
          const characterName = parsedInstruction.character;
          const wikiSource =
            (characterName ? wikiSources.find((source) => source.title.includes(characterName)) : undefined) ??
            wikiSources[0];
          if (wikiSource) {
            const page = await moegirlPage(wikiSource.title || '角色页', wikiSource.url, {
              signal,
              maxChars: input.config.maxPageChars * 2,
            });
            const isCharacterPage = Boolean(characterName && wikiSource.title.includes(characterName));
            if (isCharacterPage || !pageText.trim()) {
              pageText = page.text.slice(0, input.config.maxPageChars);
              log(`已用萌娘百科角色页正文更新设定摘要（${pageText.length} 字）`);
            }
            const extra = await downloadReferenceImages(page.images, {
              maxRefs: input.config.maxRefs,
              referer: wikiSource.url,
              signal,
            });
            if (extra.refs.length) {
              const merged: DownloadedRef[] = [];
              const seen = new Set<string>();
              for (const ref of [...extra.refs, ...refs]) {
                if (seen.has(ref.file)) continue;
                seen.add(ref.file);
                merged.push(ref);
              }
              refs = merged.slice(0, input.config.maxRefs);
              refCacheHits += extra.cacheHits;
              if (extra.cacheHits > 0) {
                log(`萌娘百科参考图 URL 缓存命中 ${extra.cacheHits} 张（24h）`);
              }
              log(`已从萌娘百科「${wikiSource.title}」补充 ${extra.refs.length} 张角色参考图`);
            }
            if (!result.sources.some((source) => source.url === wikiSource.url)) {
              result.sources = [wikiSource, ...result.sources].slice(0, 8);
              sources = result.sources;
              emit({ type: 'sources', sources: result.sources });
            }
          }
        } catch (err) {
          log(`萌娘百科补充参考图失败：${errorMessage(err).slice(0, 160)}`);
        }
      }
      // 参考图三路兜底：① 萌娘百科搜索失败时直接猜角色页标题；② 用其它来源页的图片；③ 仍无则仅文本
      if (!refs.length && (parsedInstruction.character || parsedInstruction.game)) {
        const directTitles: string[] = [];
        if (parsedInstruction.game && parsedInstruction.character) {
          directTitles.push(`${parsedInstruction.game}:${parsedInstruction.character}`);
        }
        if (parsedInstruction.character) directTitles.push(parsedInstruction.character);
        for (const title of directTitles) {
          checkAbort('extract');
          try {
            const page = await moegirlPage(title, moegirlPageUrlOf(title), {
              signal,
              maxChars: input.config.maxPageChars * 2,
            });
            const extra = await downloadReferenceImages(page.images, {
              maxRefs: input.config.maxRefs,
              referer: moegirlPageUrlOf(title),
              signal,
            });
            if (extra.refs.length) {
              refs = extra.refs.slice(0, input.config.maxRefs);
              refCacheHits += extra.cacheHits;
              if (extra.cacheHits > 0) log(`萌娘百科直连页参考图 URL 缓存命中 ${extra.cacheHits} 张（24h）`);
              log(`萌娘百科直连角色页「${title}」补充 ${refs.length} 张参考图`);
              break;
            }
            if (pageText.trim().length < 80 && page.text.trim()) {
              pageText = page.text.slice(0, input.config.maxPageChars);
            }
          } catch {
            /* 页面不存在时继续下一个标题 */
          }
        }
      }
      if (!refs.length && sources.length > 1) {
        for (const source of sources.slice(1, 4)) {
          checkAbort('extract');
          try {
            const page = await fetchHtmlPage(source.url, {
              signal,
              maxChars: Math.max(20_000, input.config.maxPageChars),
            });
            const extra = await downloadReferenceImages(page.images, {
              maxRefs: input.config.maxRefs,
              referer: source.url,
              signal,
            });
            if (extra.refs.length) {
              refs = extra.refs.slice(0, input.config.maxRefs);
              refCacheHits += extra.cacheHits;
              if (extra.cacheHits > 0) log(`其它来源参考图 URL 缓存命中 ${extra.cacheHits} 张（24h）`);
              log(`从其它来源 ${source.site ?? source.url} 补充 ${refs.length} 张参考图`);
              break;
            }
            if (pageText.trim().length < 80 && page.text.trim()) {
              pageText = page.text.slice(0, input.config.maxPageChars);
            }
          } catch {
            /* 单个来源失败继续 */
          }
        }
      }
      result.references = refs.map((ref) => refUrlOf(ref.file));
      if (refs.length) emit({ type: 'references', references: result.references });
      if (download.failures.length) {
        log(`部分图片未采用：${download.failures.slice(0, 3).join('；')}`);
      }
      if (!refs.length) log('没有下载到可用参考图（只接受 png/jpg/webp 且 >8KB），将仅用文本生成');
      // 写入 24h 缓存：相同游戏+角色下次直接复用来源/参考图（参考图文件仍在 data/browser/refs）
      if (cacheKey) {
        const saved = saveAgentCache(parsedInstruction, {
          sources: result.sources,
          references: result.references,
          excerpt: pageText.slice(0, 4000),
        });
        if (saved) {
          result.cache = { hit: false, key: cacheKey, savedAt: saved.at };
          log(`已写入 24h 缓存（${cacheKey} · ${saved.sources.length} 来源 / ${saved.references.length} 参考图）`);
        }
      }
      return `正文 ${pageText.length} 字 · 参考图 ${refs.length} 张${refCacheHits > 0 ? `（URL 缓存命中 ${refCacheHits}）` : ''}`;
    });

    /* ---------------- 5. prompt ---------------- */
    let promptPack: AgentPromptPack | null = null;
    let promptPlan: AgentPromptPlan | null = null;
    await withStep('prompt', async () => {
      // 只把「立绘/设定/形象/服装」相关段落（≤2500 字）喂给提示词模型
      const excerpt = extractPromptExcerpt(pageText, 2500);
      const promptResult = await buildPromptPack(
        {
          instruction: input.instruction,
          parsed: parsedInstruction ?? {},
          pageText,
          excerpt,
          sources,
          refCount: refs.length,
        },
        textEngine,
        { signal },
      );
      if (promptResult.note) log(promptResult.note);
      promptPack = promptResult.pack;
      let materialPromptUsed = false;
      if (input.enhanceWithLocal && materialPack) {
        try {
          const best = materialRefImages(materialPack, 1)[0];
          if (best) {
            const fromImage = await promptFromImage({ ref: best.url, mode: 'anime' });
            if (fromImage?.prompt) {
              const merged = [...new Set([
                ...fromImage.prompt.split(','),
                ...promptPack.positive.split(','),
              ].map((tag) => tag.trim()).filter(Boolean))].slice(0, 90).join(', ');
              promptPack = { ...promptPack, positive: merged, tags: fromImage.tags ?? promptPack.tags };
              materialPromptUsed = true;
              log(
                `素材包参考图反推提示词：${fromImage.tags.length} tags · ${fromImage.tagModel ?? ''} · ${Math.round(fromImage.elapsedMs / 100) / 10}s`
              );
            }
          }
        } catch (err) {
          log(`素材包反推提示词失败，沿用原提示词：${(err as Error).message}`);
        }
      }
      if (input.enhanceWithLocal && !materialPromptUsed) {
        try {
          const enhanced = await enhancePrompt({ prompt: promptPack.positive, mode: 'anime' });
          if (enhanced?.prompt) {
            promptPack = {
              ...promptPack,
              positive: enhanced.prompt,
              tags: enhanced.prompt.split(',').map((tag: string) => tag.trim()).filter(Boolean),
            };
            log(`本地模型润色提示词：${enhanced.source === 'model' ? enhanced.model : '规则兜底'} · ${Math.round(enhanced.elapsedMs / 100) / 10}s`);
          }
        } catch (err) {
          log(`本地润色失败，使用原提示词：${(err as Error).message}`);
        }
      }
      // 生成参数建议：ComfyUI 在线时默认 sdxl-anime（媒体模块内置动漫模板）+ 竖版 832×1216
      const suggestion = suggestGenerationPlan({
        parsed: parsedInstruction,
        instruction: input.instruction,
        refsCount: refs.length,
        explicitTemplateId: input.templateId ?? input.config.templateId,
      });
      promptPlan = {
        ...promptPack,
        width: suggestion.width,
        height: suggestion.height,
        templateId: suggestion.templateId,
        suggestion: suggestion.suggestion,
      };
      if (input.sheetMode) {
        const sheetTags = [
          'character design sheet',
          'turnaround',
          'multiple views',
          'front view',
          'side view',
          'back view',
          'full body',
          'white background',
          'clean lines',
        ];
        const merged = [...new Set([
          ...promptPack.positive.split(',').map((tag) => tag.trim()).filter(Boolean),
          ...sheetTags,
        ])].slice(0, 100).join(', ');
        promptPack = { ...promptPack, positive: merged, tags: [...new Set([...promptPack.tags, ...sheetTags])] };
        promptPlan.width = 1216;
        promptPlan.height = 832;
        promptPlan.positive = promptPack.positive;
        promptPlan.tags = promptPack.tags;
        const charturn = getComfyTemplate('sdxl-char-sheet-charturn');
        if (charturn) {
          promptPlan.templateId = 'sdxl-char-sheet-charturn';
          log('角色设定图模式：已切换 charturn 四视图模板（1216×832）');
        } else {
          log('角色设定图模式：charturn 模板未安装，保留默认模板（提示词仍追加设定图结构词）');
        }
      }
      result.prompt = promptPlan;
      emit({ type: 'prompt', prompt: promptPlan });
      log(`生成参数建议：${suggestion.suggestion}（${refs.length ? '有参考图' : '无参考图'}）`);
      const tagCount = promptPack.positive.split(',').filter((tag) => tag.trim()).length;
      return `正向 ${tagCount} 个标签 · 负向含 nsfw/explicit · 正文摘录 ${excerpt.length} 字 · ${suggestion.suggestion}${materialPack ? ' · 素材包设定' : ''}`;
    });
    const pack = promptPack!;
    const plan = promptPlan!;

    /* ---------------- 6. generate ---------------- */
    let outputs: MediaOutput[] = [];
    await withStep('generate', async () => {
      const explicitTemplateId = input.templateId ?? input.config.templateId;
      const choice = await chooseImageEngine(input.config, explicitTemplateId, signal, log);
      log(`图像引擎：${choice.label}`);
      const prompt = pack.positive;
      const negative = pack.negative;
      const seed = Math.floor(Math.random() * 1_000_000_000);
      const batch = 1;
      const width = plan.width;
      const height = plan.height;
      // 仅在真正走 ComfyUI 时落实模板建议（mock/OpenAI 引擎忽略模板）
      const templateId =
        choice.provider?.kind === 'comfyui'
          ? pickComfyTemplateId(explicitTemplateId, plan, refs.length)
          : explicitTemplateId;
      if (templateId) log(`ComfyUI 模板：${templateId} · 尺寸 ${width}×${height}`);

      const job = createJob({
        kind: 'image',
        providerId: choice.provider?.id ?? 'mock',
        model: choice.modelId ?? 'nest-pixel',
        prompt,
        negative,
        params: {
          width,
          height,
          seed,
          batch,
          ...(templateId ? { templateId } : {}),
          agent: true,
          refs: result.references.length,
          ...(materialPack ? { materialId: materialPack.id } : {}),
          ...(cacheHit ? { cacheHit: true } : {}),
        },
        refImages: result.references,
      });
      jobId = job.id;
      result.jobId = job.id;
      updateJob(job.id, { status: 'running', progress: 0.03 });

      const progress = (value: number, note?: string): void => {
        const current = getJob(job.id);
        if (current && (current.status === 'running' || current.status === 'queued')) {
          updateJob(job.id, { status: 'running', progress: Math.min(0.99, Math.max(0.03, value)) });
        }
        if (note) log(note);
      };

      let raw: MediaOutput[] = [];
      if (choice.mode === 'mock-direct') {
        progress(0.4, '演示引擎绘制占位作品');
        const art = writePlaceholderImage(prompt, width, height, seed, 'image');
        raw = [
          {
            id: uid('o'),
            createdAt: now(),
            kind: 'image',
            url: art.url,
            mime: art.mime,
            width: art.width,
            height: art.height,
            meta: { demo: true, engine: 'mock' },
          },
        ];
      } else {
        const refDataUrls = materialPack
          ? materialRefDataUrls.length
            ? materialRefDataUrls
            : materialImageDataUrls(materialPack, Math.min(6, Math.max(1, input.config.maxRefs)))
          : refsToDataUrls(refs);
        const request = {
          providerId: choice.provider!.id,
          model: choice.modelId!,
          prompt,
          negative,
          width,
          height,
          seed,
          batch,
          ...(refDataUrls.length ? { refImages: refDataUrls } : {}),
          ...(templateId ? { templateId } : {}),
          comfy: {
            templateId,
            jobId: job.id,
            isCanceled: () => {
              const current = getJob(job.id);
              return !current || current.status === 'canceled' || signal.aborted;
            },
          },
        } as ImageGenRequest & {
          templateId?: string;
          comfy?: { templateId?: string; jobId?: string; isCanceled?: () => boolean };
        };
        const generation = generateImage(request, choice.provider!, choice.modelId!, progress);
        // 取消 / 超时后不再等待适配器自然结束，但后台产出要清理掉
        generation
          .then((finished) => {
            if (signal.aborted) purgeOutputUrls(finished.map((output) => output.url));
          })
          .catch(() => {});
        const generated = await raceAbort(generation, signal);
        checkAbort('generate');
        raw = generated.map((output) => ({ ...output, id: uid('o'), createdAt: now() }));
      }

      outputs = raw;
      updateJob(job.id, { status: 'succeeded', progress: 1, outputs });
      result.images = outputs.map((output) => output.url);
      result.demo = choice.demo || outputs.every((output) => output.meta?.demo === true);
      for (const output of outputs) emit({ type: 'image', url: output.url, jobId: job.id });
      if (!outputs.length) throw new AgentError('绘图引擎没有返回任何图片。', 'generate');
      return `${outputs.length} 张 · ${choice.label}${templateId ? ` · 模板 ${templateId}` : ''}${result.demo ? '（演示模式）' : ''}`;
    });

    /* ---------------- 7. verify ---------------- */
    await withStep('verify', async () => {
      const problems: string[] = [];
      if (!pack.positive) problems.push('正向提示词为空');
      if (!result.sources.length) problems.push('没有获取到任何来源');
      if (!result.images.length) problems.push('没有生成任何图片');
      const checked = await Promise.all(result.images.map((url) => verifyOutputUrl(url, input.origin)));
      for (const problem of checked) {
        if (problem) problems.push(problem);
      }
      if (problems.length) throw new AgentError(`产物校验失败：${problems.join('；')}`, 'verify');
      result.endedAt = now();
      logActivity(
        'agent',
        `联网创作完成：${parsedInstruction.character ?? parsedInstruction.game ?? input.instruction.slice(0, 20)} → ${result.images.length} 张${result.demo ? '（演示）' : ''}`,
        {
          runId: result.id,
          jobId,
          sources: result.sources.length,
          references: result.references.length,
          engine: result.demo ? 'mock' : 'image',
          cacheHit: result.cache?.hit === true,
          ...(materialPack ? { materialId: materialPack.id, materialImages: materialPack.images.length } : {}),
          templateId: plan.templateId,
          width: plan.width,
          height: plan.height,
        },
      );
      return `产物可访问 · ${result.images.length} 张图片 · 来源 ${result.sources.length} 个 · 参考图 ${result.references.length} 张`;
    });

    result.steps = steps;
    if (!result.endedAt) result.endedAt = now();
    return result;
  } catch (err) {
    const agentError = toAgentError(err, 'verify', timedOut);
    result.error = agentError.message;
    result.endedAt = result.endedAt ?? now();
    result.steps = steps;
    if (jobId) {
      const current = getJob(jobId);
      if (current && (current.status === 'queued' || current.status === 'running')) {
        updateJob(jobId, {
          status: signal.aborted ? 'canceled' : 'failed',
          error: agentError.message.slice(0, 500),
        });
        void interruptActiveComfyJob(jobId);
      }
    }
    if (!signal.aborted) {
      logActivity('agent', `联网创作失败：${agentError.message.slice(0, 120)}`, {
        runId: result.id,
        step: agentError.step,
      });
    }
    throw agentError;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onExternalAbort);
    await closeBrowserSession();
  }
}
