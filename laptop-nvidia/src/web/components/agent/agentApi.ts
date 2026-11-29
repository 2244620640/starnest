import type {
  AgentConfig,
  AgentEvent,
  AgentIllustrationResult,
  AgentPromptPack,
  AgentSource,
  AgentStep,
} from '../../../shared/types.ts';

/* ==========================================================================
 * 联网创作 Agent 的 HTTP / SSE 客户端
 *
 * 后端契约（owner: browser-lab 子任务，可能尚未就绪）：
 *   GET/PUT /api/agent/config          AgentConfig
 *   POST    /api/agent/illustration    SSE（AgentEvent：step/log/sources/references/prompt/image/done/error）
 *   POST    /api/agent/illustration/run 非流式 AgentIllustrationResult（备用）
 *   POST    /api/agent/browser/test    { ok, title, url, chars, images }
 *   GET     /api/agent/runs            最近运行
 *
 * 这里刻意自实现 fetch + ReadableStream 的 SSE 解析（不改 lib/api.ts），
 * 以便控制：AbortController、心跳忽略、断线提示、非 JSON 行跳过、404 未就绪兜底。
 * ========================================================================== */

export class AgentApiError extends Error {
  status: number;
  /** true 表示后端接口还没实现/未挂载（404/405/501/503），前端应降级而不是报故障 */
  notReady: boolean;
  detail?: unknown;

  constructor(message: string, status: number, detail?: unknown) {
    super(message);
    this.name = 'AgentApiError';
    this.status = status;
    this.notReady = status === 404 || status === 405 || status === 501 || status === 503;
    this.detail = detail;
  }
}

export interface AgentRunRequest {
  instruction: string;
  providerId?: string;
  model?: string;
  templateId?: string;
  headless?: boolean;
  searchEngine?: AgentConfig['searchEngine'];
  maxRefs?: number;
}

export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  headless: false,
  searchEngine: 'bing',
  maxRefs: 4,
  maxPageChars: 8000,
};

const CONFIG_CACHE_KEY = 'starnest.agent.config';
const SEARCH_ENGINES: AgentConfig['searchEngine'][] = ['bing', 'baidu', 'moegirl', 'fixture'];

/* ------------------------------------------------------------------ 通用请求 */

async function readErrorText(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  if (text) {
    try {
      const data = JSON.parse(text) as unknown;
      if (data && typeof data === 'object' && 'error' in data) {
        const detail = (data as { error: unknown }).error;
        if (typeof detail === 'string' && detail.trim()) return detail.trim();
      }
    } catch {
      /* 非 JSON，直接截取文本 */
    }
    const trimmed = text.trim();
    if (trimmed) return trimmed.slice(0, 400);
  }
  return `${res.status} ${res.statusText || '请求失败'}`;
}

async function requestJson<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  const headers = new Headers(rest.headers);
  let body = rest.body;
  if (json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(json);
  }
  let res: Response;
  try {
    res = await fetch(path, { ...rest, headers, body });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new AgentApiError('无法连接本地服务，请确认星巢后端正在运行', 0, err);
  }
  if (!res.ok) throw new AgentApiError(await readErrorText(res), res.status);
  const text = await res.text();
  if (!text) return null as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new AgentApiError('后端返回了无法解析的 JSON', res.status, text.slice(0, 400));
  }
}

/* ------------------------------------------------------------------ 配置 */

export interface AgentConfigSnapshot {
  config: AgentConfig;
  /** 后端接口是否可用；false 时使用本机缓存/默认值 */
  available: boolean;
  source: 'server' | 'cache' | 'default';
  /** 不可用时的原因（供设置页展示） */
  error?: string;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

/** 后端可能返回裸 AgentConfig 或 { config }，这里统一清洗成 AgentConfig */
export function normalizeAgentConfig(raw: unknown): AgentConfig {
  const record =
    raw && typeof raw === 'object' && !Array.isArray(raw) && 'config' in raw && (raw as { config: unknown }).config
      ? ((raw as { config: unknown }).config as Record<string, unknown>)
      : ((raw ?? {}) as Record<string, unknown>);
  const engine = typeof record.searchEngine === 'string' ? (record.searchEngine as AgentConfig['searchEngine']) : 'bing';
  return {
    headless: typeof record.headless === 'boolean' ? record.headless : false,
    searchEngine: SEARCH_ENGINES.includes(engine) ? engine : 'bing',
    maxRefs: clampInt(record.maxRefs, DEFAULT_AGENT_CONFIG.maxRefs, 1, 8),
    maxPageChars: clampInt(record.maxPageChars, DEFAULT_AGENT_CONFIG.maxPageChars, 1000, 20000),
    providerId: typeof record.providerId === 'string' && record.providerId.trim() ? record.providerId.trim() : undefined,
    model: typeof record.model === 'string' && record.model.trim() ? record.model.trim() : undefined,
    templateId:
      typeof record.templateId === 'string' && record.templateId.trim() ? record.templateId.trim() : undefined,
  };
}

export function loadCachedAgentConfig(): AgentConfig | null {
  try {
    const raw = localStorage.getItem(CONFIG_CACHE_KEY);
    if (!raw) return null;
    return normalizeAgentConfig(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function cacheAgentConfig(config: AgentConfig): void {
  try {
    localStorage.setItem(CONFIG_CACHE_KEY, JSON.stringify(config));
  } catch {
    /* 忽略配额错误 */
  }
}

export async function fetchAgentConfig(): Promise<AgentConfigSnapshot> {
  try {
    const raw = await requestJson<unknown>('/api/agent/config');
    const config = normalizeAgentConfig(raw);
    cacheAgentConfig(config);
    return { config, available: true, source: 'server' };
  } catch (err) {
    const cached = loadCachedAgentConfig();
    const message = err instanceof Error ? err.message : '联网创作后端不可用';
    return {
      config: cached ?? { ...DEFAULT_AGENT_CONFIG },
      available: false,
      source: cached ? 'cache' : 'default',
      error: message,
    };
  }
}

/**
 * 保存配置。后端未就绪（404/405/501/503）时不报错，落本机缓存并返回 available=false，
 * 待后端上线后用户再点保存即可同步。
 */
export async function saveAgentConfig(config: AgentConfig): Promise<AgentConfigSnapshot> {
  const normalized = normalizeAgentConfig(config);
  try {
    const raw = await requestJson<unknown>('/api/agent/config', { method: 'PUT', json: normalized });
    const next = normalizeAgentConfig(raw);
    cacheAgentConfig(next);
    return { config: next, available: true, source: 'server' };
  } catch (err) {
    if (err instanceof AgentApiError && err.notReady) {
      cacheAgentConfig(normalized);
      return { config: normalized, available: false, source: 'cache', error: err.message };
    }
    throw err;
  }
}

/* ------------------------------------------------------------------ 浏览器自检 */

export interface AgentBrowserTestResult {
  ok: boolean;
  title?: string;
  url?: string;
  chars?: number;
  images?: number;
  elapsedMs: number;
  error?: string;
  /** 真实后端 /api/agent/browser/test 额外返回的字段 */
  headless?: boolean;
  mode?: string;
  serverMs?: number;
  executable?: string;
  preview?: string;
}

export async function testAgentBrowser(
  url?: string,
  options?: { headless?: boolean },
): Promise<AgentBrowserTestResult> {
  const started = Date.now();
  try {
    const payload: Record<string, unknown> = {};
    if (url) payload.url = url;
    if (typeof options?.headless === 'boolean') payload.headless = options.headless;
    const raw = await requestJson<Record<string, unknown>>('/api/agent/browser/test', {
      method: 'POST',
      json: payload,
    });
    return {
      ok: raw?.ok === true,
      title: typeof raw?.title === 'string' ? raw.title : undefined,
      url: typeof raw?.url === 'string' ? raw.url : undefined,
      chars: typeof raw?.chars === 'number' ? raw.chars : Number(raw?.chars) || 0,
      images: typeof raw?.images === 'number' ? raw.images : Number(raw?.images) || 0,
      elapsedMs: Date.now() - started,
      error: typeof raw?.error === 'string' ? raw.error : undefined,
      headless: typeof raw?.headless === 'boolean' ? raw.headless : undefined,
      mode: typeof raw?.mode === 'string' ? raw.mode : undefined,
      serverMs: typeof raw?.ms === 'number' ? raw.ms : Number(raw?.ms) || undefined,
      executable: typeof raw?.executable === 'string' ? raw.executable : undefined,
      preview: typeof raw?.preview === 'string' ? raw.preview : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      elapsedMs: Date.now() - started,
      error: err instanceof Error ? err.message : '浏览器测试失败',
    };
  }
}

/* ------------------------------------------------------------------ 最近运行（预留，当前 UI 未使用） */

export interface AgentRunSummary {
  id: string;
  instruction?: string;
  startedAt?: number;
  endedAt?: number;
  error?: string;
  demo?: boolean;
  imageCount?: number;
}

export async function fetchAgentRuns(): Promise<AgentRunSummary[]> {
  const raw = await requestJson<unknown>('/api/agent/runs');
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { runs?: unknown }).runs)
      ? ((raw as { runs: unknown[] }).runs as unknown[])
      : [];
  return list
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => ({
      id: typeof item.id === 'string' ? item.id : `run-${Math.random().toString(36).slice(2, 8)}`,
      instruction: typeof item.instruction === 'string' ? item.instruction : undefined,
      startedAt: typeof item.startedAt === 'number' ? item.startedAt : undefined,
      endedAt: typeof item.endedAt === 'number' ? item.endedAt : undefined,
      error: typeof item.error === 'string' ? item.error : undefined,
      demo: item.demo === true,
      imageCount: Array.isArray(item.images) ? item.images.length : undefined,
    }));
}

/**
 * 运行历史（Round 11）：GET /api/agent/runs?limit&offset&status=
 * 后端持久化最近 50 条（data/agent/runs.jsonl），响应头 X-Total-Count 给总数。
 */
export async function fetchAgentRunHistory(
  limit = 10,
  offset = 0,
): Promise<{ items: AgentIllustrationResult[]; total: number }> {
  const res = await fetch(`/api/agent/runs?limit=${encodeURIComponent(String(limit))}&offset=${encodeURIComponent(String(offset))}`);
  if (!res.ok) throw new AgentApiError(await readErrorText(res), res.status);
  const totalHeader = Number(res.headers.get('X-Total-Count'));
  const data = (await res.json()) as unknown;
  return {
    items: Array.isArray(data) ? (data as AgentIllustrationResult[]) : [],
    total: Number.isFinite(totalHeader) ? totalHeader : 0,
  };
}

/** 运行结果状态（后端结果对象没有 status 字段，按 error/endedAt 推导） */
export function agentRunStatusOf(run: AgentIllustrationResult): 'succeeded' | 'failed' | 'running' {
  if (run.error) return 'failed';
  if (!run.endedAt) return 'running';
  return 'succeeded';
}

/* ------------------------------------------------------------------ 非流式备用 */

export async function runAgentIllustration(
  body: AgentRunRequest,
  signal?: AbortSignal,
): Promise<AgentIllustrationResult> {
  return requestJson<AgentIllustrationResult>('/api/agent/illustration/run', {
    method: 'POST',
    json: body,
    signal,
  });
}

/* ------------------------------------------------------------------ SSE 流式 */

export interface AgentStreamHandlers {
  onEvent?: (event: AgentEvent) => void;
  onStep?: (step: AgentStep) => void;
  onLog?: (text: string, at: number) => void;
  onSources?: (sources: AgentSource[]) => void;
  onReferences?: (references: string[]) => void;
  onPrompt?: (prompt: AgentPromptPack) => void;
  onImage?: (url: string, jobId?: string) => void;
  onDone?: (result: AgentIllustrationResult) => void;
  onError?: (message: string) => void;
  /** 收到心跳（注释行 / 非 JSON 行 / 15s 保活）*/
  onHeartbeat?: () => void;
  /** 连接静默过久（约 45s 没有任何数据），通常意味着网络中断 */
  onStall?: () => void;
  /** 流结束却没有收到 done/error，视为断线 */
  onDisconnect?: () => void;
}

const HEARTBEAT_GRACE_MS = 45_000;
const TERMINAL_EVENTS = new Set(['done', 'error']);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function normalizeSources(value: unknown): AgentSource[] | null {
  const list = Array.isArray(value) ? value : null;
  if (!list) return null;
  return list
    .map((item): AgentSource | null => {
      const record = asRecord(item);
      if (!record || typeof record.url !== 'string') return null;
      return {
        title: typeof record.title === 'string' && record.title.trim() ? record.title : record.url,
        url: record.url,
        site: typeof record.site === 'string' ? record.site : undefined,
      };
    })
    .filter((item): item is AgentSource => item !== null);
}

function dispatchAgentEvent(event: AgentEvent, handlers: AgentStreamHandlers): void {
  handlers.onEvent?.(event);
  switch (event.type) {
    case 'step':
      if (event.step && typeof event.step.id === 'string') handlers.onStep?.(event.step);
      break;
    case 'log':
      if (typeof event.text === 'string') handlers.onLog?.(event.text, typeof event.at === 'number' ? event.at : Date.now());
      break;
    case 'sources': {
      const sources = normalizeSources(event.sources);
      if (sources) handlers.onSources?.(sources);
      break;
    }
    case 'references':
      if (Array.isArray(event.references)) {
        handlers.onReferences?.(event.references.filter((item): item is string => typeof item === 'string'));
      }
      break;
    case 'prompt':
      if (event.prompt && typeof event.prompt.positive === 'string') handlers.onPrompt?.(event.prompt);
      break;
    case 'image':
      if (typeof event.url === 'string' && event.url) handlers.onImage?.(event.url, event.jobId);
      break;
    case 'done':
      if (event.result) handlers.onDone?.(event.result);
      break;
    case 'error':
      handlers.onError?.(typeof event.message === 'string' && event.message ? event.message : '联网创作失败');
      break;
    default:
      break;
  }
}

/**
 * 发起 SSE 请求并逐事件回调。
 * - 事件之间以空行分隔；多行 data: 会拼接
 * - `:` 注释行 / 非 JSON 的 data（心跳 ping）直接忽略，触发 onHeartbeat
 * - 结束时未收到 done/error → onDisconnect
 * - 用户 AbortController 中止 → 抛出 DOMException AbortError（调用方按「已停止」处理）
 */
export async function streamAgentIllustration(
  body: AgentRunRequest,
  handlers: AgentStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch('/api/agent/illustration', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new AgentApiError('无法连接联网创作接口，请确认星巢后端正在运行', 0, err);
  }

  if (!res.ok) throw new AgentApiError(await readErrorText(res), res.status);
  if (!res.body) throw new AgentApiError('浏览器不支持流式响应', 500);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;
  let stalled = false;
  let lastActivity = Date.now();

  const watchdog = window.setInterval(() => {
    if (stalled || finished) return;
    if (Date.now() - lastActivity > HEARTBEAT_GRACE_MS) {
      stalled = true;
      handlers.onStall?.();
    }
  }, 5000);

  const handleBlock = (block: string) => {
    if (!block || !block.trim()) return;
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue; // SSE 注释 / 心跳
      if (!line.startsWith('data:')) continue; // event/id/retry 等字段前端用不到
      dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (!dataLines.length) {
      handlers.onHeartbeat?.();
      return;
    }
    const payload = dataLines.join('\n');
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      handlers.onHeartbeat?.(); // 非 JSON 行（如 "ping"）按心跳忽略
      return;
    }
    const record = asRecord(parsed);
    if (!record || typeof record.type !== 'string') {
      handlers.onHeartbeat?.();
      return;
    }
    lastActivity = Date.now();
    if (TERMINAL_EVENTS.has(record.type)) finished = true;
    dispatchAgentEvent(parsed as AgentEvent, handlers);
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      lastActivity = Date.now();
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let index: number;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        handleBlock(block);
      }
    }
    // 流结束时可能还有最后一段没有空行结尾
    if (buffer.trim()) handleBlock(buffer);
    buffer = '';
  } finally {
    window.clearInterval(watchdog);
    try {
      reader.releaseLock();
    } catch {
      /* 已释放 */
    }
  }

  if (!finished && !signal?.aborted) {
    handlers.onDisconnect?.();
  }
}

/**
 * 错误 → 中文建议 + 重试策略。
 * 覆盖任务要求的错误矩阵：400（安全拒绝/参数不合法）/ 404（后端未就绪）/ 409（并发冲突）/ 超时（>120s），
 * 其余按 ComfyUI / 浏览器 / 模型 / 通用分类兜底。status 可来自 AgentApiError（SSE 事件里没有 HTTP 状态时只按文案匹配）。
 */
export function agentErrorAdvice(message: string, status?: number): { hint: string; retry: string } {
  const text = message ?? '';
  if (status === 409 || /(\b409\b|并发|正在运行|已有.{0,6}运行|服务繁忙|busy)/i.test(text)) {
    return {
      hint: '已有联网创作在运行或服务繁忙（409 并发冲突）。',
      retry: '等当前任务结束后再点「重试」，避免重复提交；本页同一时间只允许一条流水线。',
    };
  }
  if (status === 400 || /(安全|违规|不安全|敏感|被拒绝|参数不合法|invalid\s*(request|param))/i.test(text)) {
    return {
      hint: '请求被拒绝（400：安全拦截或参数不合法）。',
      retry: '先修改指令里可能敏感的表述 / 作品名，再点「重试」；若只是描述需求，可切回普通对话。',
    };
  }
  if (/(\b120\b|超时|timeout|timed\s*out|长时间无响应)/i.test(text)) {
    return {
      hint: '联网创作超时（超过 120s 没有完成）。',
      retry: '先确认浏览器 / ComfyUI 是否卡住，可在设置里切换无头模式或调低 maxRefs 后重试；也可先用 fixture 搜索源验证链路。',
    };
  }
  if (isAgentNotReadyMessage(text)) {
    return {
      hint: '联网创作后端尚未就绪（接口未实现或未挂载）。',
      retry: '稍后重试，或先切回普通对话；若刚更新过后端，确认 57301 已重启加载新路由。',
    };
  }
  if (/comfy|出图|工作流|checkpoint|图像|图片|显存|workflow/i.test(text)) {
    return {
      hint: 'ComfyUI 未启动或工作流不可用。',
      retry: '到「设置 → 创作引擎」检查 ComfyUI 地址与模板（或先用演示引擎），再点「重试」。',
    };
  }
  if (/browser|浏览器|chrome|edge|cdp|playwright|puppeteer|搜索/i.test(text)) {
    return {
      hint: '浏览器自动化不可用。',
      retry: '确认本机 Edge/Chrome 能启动，或在设置里打开「无头模式」后重试。',
    };
  }
  if (/模型|provider|api\s*key|密钥|鉴权|401|403|429/i.test(text)) {
    return {
      hint: '模型调用失败。',
      retry: '检查「设置 → 模型与厂商」里的默认模型与密钥是否可用，再点「重试」。',
    };
  }
  return {
    hint: '联网创作失败。',
    retry: '可以先点「重试」；如果持续失败，请检查后端服务与「设置 → 创作引擎」。',
  };
}

/** 兼容旧调用：只要一句建议（不含重试策略） */
export function agentErrorHint(message: string, status?: number): string {
  return agentErrorAdvice(message, status).hint;
}

/** 后端接口未实现/未挂载的常见提示（不同版本措辞不同，都归为「未就绪」） */
export function isAgentNotReadyMessage(message: string | undefined): boolean {
  if (!message) return false;
  return /(\b404\b|\b405\b|\b501\b|\b503\b|未就绪|未实现|未挂载|未找到|不存在|not\s*found|not\s*implemented)/i.test(message);
}

/** 毫秒 → 12.3s / 1m 05s */
export function formatAgentDuration(ms?: number): string {
  if (!ms || ms < 0) return '';
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds >= 10 ? 0 : 1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m ${String(rest).padStart(2, '0')}s`;
}
