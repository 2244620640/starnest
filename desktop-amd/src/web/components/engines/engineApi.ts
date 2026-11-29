/**
 * 引擎工作台 API 封装（owner: engine-ui）
 *
 * 后端契约（并行开发中，前端按此实现并在 404 时优雅降级）：
 *   GET  /api/engines                          → { config, engines: EngineStatus[] }
 *   GET  /api/engines/config                   → { config }
 *   PUT  /api/engines/config                   → 局部更新（comfyDir/comfyPython/comfyArgs/comfyPort/blenderPath）
 *   POST /api/engines/detect                   → { config, engines }（扫描常见安装目录）
 *   POST /api/engines/comfyui/start            → EngineStartResult（{dir?,python?,args?,port?}）
 *   POST /api/engines/comfyui/stop             → EngineStartResult（{force?}）
 *   GET  /api/engines/comfyui/status?refresh=1 → EngineStatus
 *   GET  /api/engines/comfyui/logs?lines=200   → { logs: string[] }（也兼容 {lines}/{log}/{text}）
 *   Blender 同构：start / stop / status / logs
 *
 * 模板 / 参数速查复用媒体模块已有接口：
 *   GET/PUT/DELETE /api/media/comfy/templates[/:id]、GET /api/media/comfy/examples、GET /api/media/comfy/status
 *
 * 本文件对响应做容错解析：后端字段尚未冻结时也能渲染；404/405 统一视为「接口未就绪」。
 */
import { ApiError, api, get, post } from '../../lib/api.ts';
import type { EngineConfig, EngineId, EngineStartResult, EngineStatus } from '../../../shared/types.ts';

/* ------------------------------------------------------------------ 基础工具 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value;
  return undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function asBool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

/** 后端中文字错误 / 网络错误 → 可直接展示的提示 */
export function describeEngineError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404) return '接口不存在（404）：后端引擎服务尚未就绪';
    return error.message || `请求失败（${error.status}）`;
  }
  if (error instanceof Error) {
    if (/failed to fetch|networkerror|fetch failed|load failed/i.test(error.message)) {
      return '无法连接本地服务（请确认 57301 后端已启动）';
    }
    return error.message || '未知错误';
  }
  return '未知错误';
}

/** 接口未就绪（后端还没交付 / 路由未注册） */
export function isEndpointMissing(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 404 || error.status === 405 || error.status === 501);
}

/* ------------------------------------------------------------------ 引擎状态 / 配置 */

/* ------------------------------------------------------------------ 本地大模型（Qwen3.8-27B / Swift-1.5） */

/** 与 ComfyUI / Blender 并列的本地大模型引擎 id */
export const LOCAL_ENGINE_IDS = ['qwen27b', 'swift15'] as const;
export type LocalEngineId = (typeof LOCAL_ENGINE_IDS)[number];

export interface LocalEngineDefaults {
  id: LocalEngineId;
  /** 卡片标题 */
  title: string;
  /** 简短模型名（toast / chip 用；完整名见 modelId） */
  shortName: string;
  /** OpenAI 兼容 Base URL（后端返回优先，这里兜底） */
  baseUrl: string;
  port: number;
  /** 上下文窗口（token） */
  contextTokens: number;
  /** 估测显存占用（GB） */
  vramGb: number;
  /** 启动所需的最小空闲物理内存（GB）；与后端本地模型内存守卫一致 */
  memoryGb: number;
  /** 默认模型 id（OpenAI 兼容请求里的 model 字段） */
  modelId: string;
  /** 启动成功后后端自动 upsert 的星巢厂商 id */
  providerId: string;
  /** 是否具备视觉能力 */
  vision: boolean;
  /** 推理后端（vLLM / Strata） */
  driver: string;
  /** 模型控制台 id（modelctl.cmd list 里的名字） */
  consoleId: string;
}

/**
 * 本地大模型兜底数据（后端未升级 / 引擎未启动时也能把卡片画完整）。
 * 实际值以 GET /api/engines 的 engines[] 与 GET /api/engines/config 为准。
 */
export const LOCAL_ENGINE_DEFAULTS: Record<LocalEngineId, LocalEngineDefaults> = {
  qwen27b: {
    id: 'qwen27b',
    title: 'Qwen3.8-27B',
    shortName: 'Qwen 27B',
    baseUrl: 'http://127.0.0.1:8000/v1',
    port: 8000,
    contextTokens: 196608,
    vramGb: 28,
    memoryGb: 20,
    modelId: 'qwen3.8-27b',
    providerId: 'qwen-local',
    vision: false,
    driver: 'vLLM',
    consoleId: 'qwen38-27b-vllm',
  },
  swift15: {
    id: 'swift15',
    title: 'Swift-1.5 IQ3_XXS',
    shortName: 'Swift-1.5',
    baseUrl: 'http://127.0.0.1:8080/v1',
    port: 8080,
    contextTokens: 262144,
    vramGb: 29,
    memoryGb: 26,
    modelId: 'swift-1.5-iq3_xxs',
    providerId: 'swift-local',
    vision: true,
    driver: 'Strata',
    consoleId: 'strata-swift-15',
  },
};

export function isLocalEngineId(id: EngineId | undefined | null): id is LocalEngineId {
  return id === 'qwen27b' || id === 'swift15';
}

/** 上下文 token → 「192K」这种紧凑文案 */
export function formatContextTokens(tokens?: number): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return '—';
  if (tokens >= 1024) {
    const k = tokens / 1024;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}K`;
  }
  return String(Math.trunc(tokens));
}

/** 读后端返回的本地模型扩展字段（解析时已写入，缺省回退默认值） */
export function localEngineInfo(
  id: LocalEngineId,
  engine?: EngineStatusRich,
): LocalEngineDefaults & { maxContext?: number; models?: string[]; gpuResident?: boolean; statusSource?: string } {
  const base = LOCAL_ENGINE_DEFAULTS[id];
  return {
    ...base,
    title: engine?.title?.trim() || base.title,
    baseUrl: engine?.baseUrl?.trim() || base.baseUrl,
    port: engine?.port ?? base.port,
    contextTokens: engine?.contextTokens ?? base.contextTokens,
    vramGb: engine?.vramGb ?? base.vramGb,
    modelId: engine?.modelId ?? base.modelId,
    consoleId: engine?.consoleId ?? base.consoleId,
    driver: engine?.driver ?? base.driver,
    providerId: base.providerId,
    maxContext: engine?.maxContext,
    models: engine?.models,
    gpuResident: engine?.gpuResident,
    statusSource: engine?.statusSource,
  };
}

/** 引擎中文标题（任意 EngineId 安全） */
export function engineDisplayTitle(id: EngineId | undefined | null): string {
  if (!id) return '—';
  return ENGINE_TITLES[id] ?? id;
}

const ENGINE_TITLES: Record<EngineId, string> = {
  comfyui: 'ComfyUI',
  blender: 'Blender',
  qwen27b: 'Qwen3.8-27B',
  swift15: 'Swift-1.5 IQ3_XXS',
};

/** 四个引擎的固定展示顺序（后端 GET /api/engines 按此顺序返回） */
export const ENGINE_ORDER: EngineId[] = ['qwen27b', 'swift15', 'comfyui', 'blender'];

export type EngineBackendState = 'loading' | 'ready' | 'missing' | 'error';

/** 兼容 string[] / {logs:string[]} / {lines} / {log} / {text} / 多行字符串 */
export function normalizeLogLines(raw: unknown): string[] {
  if (raw === null || raw === undefined) return [];
  if (typeof raw === 'string') {
    return raw
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+$/, ''))
      .filter((line) => line.length > 0);
  }
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item === 'string') out.push(item);
      else if (isRecord(item)) {
        const text = asString(item.text) ?? asString(item.line) ?? asString(item.message);
        if (text) out.push(text);
      }
    }
    return out;
  }
  if (isRecord(raw)) {
    for (const key of ['logs', 'lines', 'logTail', 'log', 'text', 'output']) {
      const value = raw[key];
      if (value === undefined || value === null) continue;
      const lines = normalizeLogLines(value);
      if (lines.length) return lines;
    }
  }
  return [];
}

export function normalizeConfig(raw: unknown): EngineConfig {
  const record = isRecord(raw) ? raw : {};
  const config: EngineConfig = {};
  const comfyDir = asString(record.comfyDir);
  if (comfyDir) config.comfyDir = comfyDir;
  const comfyPython = asString(record.comfyPython);
  if (comfyPython) config.comfyPython = comfyPython;
  const comfyArgs = asString(record.comfyArgs);
  if (comfyArgs) config.comfyArgs = comfyArgs;
  const comfyPort = asNumber(record.comfyPort);
  if (comfyPort && comfyPort >= 1 && comfyPort <= 65535) config.comfyPort = Math.trunc(comfyPort);
  const blenderPath = asString(record.blenderPath);
  if (blenderPath) config.blenderPath = blenderPath;
  const localModelCtl = asString(record.localModelCtl);
  if (localModelCtl) config.localModelCtl = localModelCtl;
  const qwenBaseUrl = asString(record.qwenBaseUrl);
  if (qwenBaseUrl) config.qwenBaseUrl = qwenBaseUrl;
  const swiftBaseUrl = asString(record.swiftBaseUrl);
  if (swiftBaseUrl) config.swiftBaseUrl = swiftBaseUrl;
  return config;
}

function looksLikeConfig(record: Record<string, unknown>): boolean {
  return ['comfyDir', 'comfyPython', 'comfyArgs', 'comfyPort', 'blenderPath', 'localModelCtl', 'qwenBaseUrl', 'swiftBaseUrl'].some(
    (key) => key in record,
  );
}

export function normalizeEngineStatus(raw: unknown): EngineStatusRich | null {
  if (!isRecord(raw)) return null;
  const idRaw = asString(raw.id);
  if (idRaw !== 'comfyui' && idRaw !== 'blender' && idRaw !== 'qwen27b' && idRaw !== 'swift15') return null;
  const id: EngineId = idRaw;
  const status: EngineStatusRich = {
    id,
    title: asString(raw.title) ?? ENGINE_TITLES[id],
    installed: asBool(raw.installed) ?? false,
    running: asBool(raw.running) ?? false,
  };
  // 后端运行态扩展字段（约定见 docs/modules/engines-ui.md）：owned=false 表示外部实例，stop 默认被拒
  const owned = asBool(raw.owned);
  if (owned !== undefined) status.owned = owned;
  const pid = asNumber(raw.pid);
  if (pid) status.pid = Math.trunc(pid);
  const port = asNumber(raw.port);
  if (port) status.port = Math.trunc(port);
  const baseUrl = asString(raw.baseUrl);
  if (baseUrl) status.baseUrl = baseUrl;
  const version = asString(raw.version);
  if (version) status.version = version;
  const enginePath = asString(raw.path);
  if (enginePath) status.path = enginePath;
  const pythonPath = asString(raw.pythonPath);
  if (pythonPath) status.pythonPath = pythonPath;
  const startedAt = asNumber(raw.startedAt);
  if (startedAt) status.startedAt = startedAt;
  const lastError = asString(raw.lastError);
  if (lastError) status.lastError = lastError;
  const logTail = normalizeLogLines(raw.logTail);
  if (logTail.length) status.logTail = logTail;

  /* 本地大模型扩展字段（qwen27b / swift15，后端约定见 qwen-engine 契约） */
  const contextTokens = asNumber(raw.contextTokens);
  if (contextTokens) status.contextTokens = Math.trunc(contextTokens);
  const vramGb = asNumber(raw.vramGb);
  if (vramGb) status.vramGb = vramGb;
  const modelId = asString(raw.modelId);
  if (modelId) status.modelId = modelId;
  const driver = asString(raw.driver);
  if (driver) status.driver = driver;
  const consoleId = asString(raw.consoleId);
  if (consoleId) status.consoleId = consoleId;
  const maxContext = asNumber(raw.maxContext);
  if (maxContext) status.maxContext = Math.trunc(maxContext);
  if (Array.isArray(raw.models)) {
    status.models = raw.models.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()));
  }
  const gpuResident = asBool(raw.gpuResident);
  if (gpuResident !== undefined) status.gpuResident = gpuResident;
  const statusSource = asString(raw.statusSource);
  if (statusSource) status.statusSource = statusSource;
  return status;
}

/** 后端扩展运行态：owned=true 是星巢本次启动的进程，false 表示外部实例（默认拒绝停止） */
export type EngineStatusWithOwned = EngineStatus & EngineStatusExtras;

/** 本地大模型引擎的扩展字段（与 ComfyUI / Blender 共用的基础字段见 EngineStatus） */
export interface EngineStatusExtras {
  /** true=星巢本次启动；false=外部实例 */
  owned?: boolean;
  /** 上下文窗口（token） */
  contextTokens?: number;
  /** 估测显存占用（GB） */
  vramGb?: number;
  /** OpenAI 兼容模型 id */
  modelId?: string;
  /** 推理后端（vllm / strata） */
  driver?: string;
  /** 模型控制台 id */
  consoleId?: string;
  /** 运行时探测到的实际上下文（可选） */
  maxContext?: number;
  /** /v1/models 返回的模型 id 列表（可选） */
  models?: string[];
  /** 是否已驻留显存（后端探测） */
  gpuResident?: boolean;
  /** 状态来源：modelctl+http / http / unavailable */
  statusSource?: string;
}

export type EngineStatusRich = EngineStatus & EngineStatusExtras;

/** 读取 owned（旧后端没有该字段时返回 undefined） */
export function engineOwned(engine?: EngineStatus): boolean | undefined {
  if (!engine) return undefined;
  return (engine as EngineStatusWithOwned).owned;
}

export interface EnginesPayload {
  config: EngineConfig;
  engines: EngineStatusRich[];
  checkedAt?: number;
}

/** 按固定顺序（qwen27b / swift15 / comfyui / blender）排序，缺的引擎由页面补占位 */
export function sortEngines(list: EngineStatusRich[]): EngineStatusRich[] {
  return [...list].sort((a, b) => ENGINE_ORDER.indexOf(a.id) - ENGINE_ORDER.indexOf(b.id));
}

export function normalizeEnginesPayload(raw: unknown): EnginesPayload {
  const record = isRecord(raw) ? raw : {};
  const listRaw = Array.isArray(record.engines)
    ? record.engines
    : Array.isArray(raw)
      ? raw
      : record.status !== undefined
        ? [record.status]
        : [];
  const engines = sortEngines(
    listRaw.map((item) => normalizeEngineStatus(item)).filter((item): item is EngineStatusRich => item !== null),
  );
  const config = isRecord(record.config) ? normalizeConfig(record.config) : looksLikeConfig(record) ? normalizeConfig(record) : {};
  const checkedAt = asNumber(record.checkedAt);
  return checkedAt ? { config, engines, checkedAt } : { config, engines };
}

/** GET /api/engines（页面 3 秒轮询入口；含 comfyui / blender / qwen27b / swift15） */
export async function fetchEngineList(): Promise<EnginesPayload> {
  const data = await get<unknown>('/api/engines');
  return normalizeEnginesPayload(data);
}

/** 兼容旧调用名（等价于 fetchEngineList） */
export async function fetchEngines(): Promise<EnginesPayload> {
  return fetchEngineList();
}

/** GET /api/engines/:id/status?refresh=1 */
export async function fetchEngineStatus(id: EngineId, refresh = false): Promise<EngineStatusRich | null> {
  const data = await get<unknown>(`/api/engines/${id}/status${refresh ? '?refresh=1' : ''}`);
  const record = isRecord(data) ? data : {};
  if (Array.isArray(record.engines)) {
    const hit = record.engines.find((item) => isRecord(item) && item.id === id);
    const status = normalizeEngineStatus(hit);
    if (status) return status;
  }
  const direct = normalizeEngineStatus(record.status) ?? normalizeEngineStatus(record);
  return direct;
}

/** GET /api/engines/config */
export async function fetchEngineConfig(): Promise<EngineConfig> {
  const data = await get<unknown>('/api/engines/config');
  const record = isRecord(data) ? data : {};
  if (isRecord(record.config)) return normalizeConfig(record.config);
  return looksLikeConfig(record) ? normalizeConfig(record) : {};
}

export interface ConfigSaveResult {
  config: EngineConfig;
  engines: EngineStatusRich[];
}

/** PUT /api/engines/config（局部更新） */
export async function saveEngineConfig(patch: Partial<EngineConfig>): Promise<ConfigSaveResult> {
  const data = await api<unknown>('/api/engines/config', { method: 'PUT', json: patch });
  const record = isRecord(data) ? data : {};
  const normalized = normalizeEnginesPayload(data);
  const config = isRecord(record.config)
    ? normalizeConfig(record.config)
    : looksLikeConfig(record)
      ? normalizeConfig(record)
      : normalized.config;
  return { config, engines: normalized.engines };
}

/** POST /api/engines/detect */
export async function detectEngines(): Promise<EnginesPayload> {
  const data = await post<unknown>('/api/engines/detect', {});
  return normalizeEnginesPayload(data);
}

/** start / stop 结果（status 带本地模型扩展字段；后端可能额外带中文 hint） */
export type EngineActionResult = Omit<EngineStartResult, 'status'> & { status: EngineStatusRich; hint?: string };

function normalizeStartResult(id: EngineId, raw: unknown): EngineActionResult {
  const record = isRecord(raw) ? raw : {};
  const direct = normalizeEngineStatus(record.status) ?? normalizeEngineStatus(record);
  const ok = asBool(record.ok) ?? direct?.running ?? true;
  const status: EngineStatusRich =
    direct ?? {
      id,
      title: ENGINE_TITLES[id],
      installed: asBool(record.installed) ?? true,
      running: asBool(record.running) ?? ok,
    };
  const error = asString(record.error) ?? asString(record.message);
  const hint = asString(record.hint);
  const result: EngineActionResult = { ok, status };
  if (error || hint) result.error = error ?? hint;
  if (hint) result.hint = hint;
  return result;
}

/** POST /api/engines/:id/start（本地模型可带 { force }，ComfyUI 在模型占卡时默认 409） */
export async function startEngine(id: EngineId, body: Record<string, unknown> = {}): Promise<EngineActionResult> {
  const data = await post<unknown>(`/api/engines/${id}/start`, body);
  return normalizeStartResult(id, data);
}

/** POST /api/engines/:id/stop */
/** 重启 ComfyUI（强制停止 + 启动），用于修复 Errno 22 / 显存异常 */
export async function restartComfyEngine(body: Record<string, unknown> = {}): Promise<EngineActionResult & { restarted?: boolean }> {
  const data = await post<unknown>('/api/engines/comfyui/restart', body);
  return normalizeStartResult('comfyui', data);
}

export async function stopEngine(id: EngineId, force = false): Promise<EngineActionResult> {
  const data = await post<unknown>(`/api/engines/${id}/stop`, force ? { force: true } : {});
  return normalizeStartResult(id, data);
}

/** GET /api/engines/:id/logs?lines=200 */
export async function fetchEngineLogs(id: EngineId, lines = 200): Promise<string[]> {
  const safeLines = Math.min(2000, Math.max(10, Math.trunc(lines)));
  const data = await get<unknown>(`/api/engines/${id}/logs?lines=${safeLines}`);
  return normalizeLogLines(data);
}

/* ------------------------------------------------------------------ GPU 互斥 / 切换 */

export interface EngineOccupant {
  id: EngineId;
  title: string;
  running: boolean;
  port?: number;
  baseUrl?: string;
  vramGb?: number;
}

export interface EngineConflictItem {
  id: EngineId;
  title: string;
  /** 后端中文原因（可直接展示） */
  reason: string;
}

export interface EngineConflictsPayload {
  /** 当前占卡方（comfyui > qwen27b > swift15 优先级），无占用为 null */
  gpuOwner: EngineId | null;
  occupants: EngineOccupant[];
  conflicts: EngineConflictItem[];
  hints: string[];
  /** canStart.comfyui=false 表示默认会 409（需 force） */
  canStart: Partial<Record<EngineId, boolean>>;
  checkedAt?: number;
}

function normalizeEngineId(raw: unknown): EngineId | null {
  return raw === 'comfyui' || raw === 'blender' || raw === 'qwen27b' || raw === 'swift15' ? raw : null;
}

/** 容错解析 GET /api/engines/conflicts（后端未升级时可能带 engines 数组，这里忽略） */
export function normalizeConflicts(raw: unknown): EngineConflictsPayload {
  const record = isRecord(raw) ? raw : {};
  const owner = normalizeEngineId(record.gpuOwner);
  const occupantsRaw = Array.isArray(record.occupants)
    ? record.occupants
    : Array.isArray(record.engines)
      ? record.engines.filter((item) => isRecord(item) && asBool(item.running) === true)
      : [];
  const occupants: EngineOccupant[] = occupantsRaw
    .map((item): EngineOccupant | null => {
      if (!isRecord(item) && typeof item !== 'string') return null;
      const id = normalizeEngineId(isRecord(item) ? item.id : item);
      if (!id) return null;
      const rec = isRecord(item) ? item : {};
      return {
        id,
        title: asString(rec.title) ?? ENGINE_TITLES[id],
        running: asBool(rec.running) ?? true,
        port: asNumber(rec.port),
        baseUrl: asString(rec.baseUrl),
        vramGb: asNumber(rec.vramGb),
      };
    })
    .filter((item): item is EngineOccupant => item !== null);
  const conflicts = (Array.isArray(record.conflicts) ? record.conflicts : [])
    .map((item): EngineConflictItem | null => {
      if (!isRecord(item)) return null;
      const id = normalizeEngineId(item.id);
      if (!id) return null;
      return { id, title: asString(item.title) ?? ENGINE_TITLES[id], reason: asString(item.reason) ?? `${ENGINE_TITLES[id]} 正在占用 GPU` };
    })
    .filter((item): item is EngineConflictItem => item !== null);
  const canStart: Partial<Record<EngineId, boolean>> = {};
  if (isRecord(record.canStart)) {
    for (const id of ['comfyui', 'blender', 'qwen27b', 'swift15'] as EngineId[]) {
      const flag = asBool(record.canStart[id]);
      if (flag !== undefined) canStart[id] = flag;
    }
  }
  const hints = Array.isArray(record.hints)
    ? record.hints.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
    : [];
  const checkedAt = asNumber(record.checkedAt);
  return checkedAt ? { gpuOwner: owner, occupants, conflicts, hints, canStart, checkedAt } : { gpuOwner: owner, occupants, conflicts, hints, canStart };
}

/** GET /api/engines/conflicts（独立接口，避免 3s 轮询时反复探测 GPU） */
export async function fetchConflicts(): Promise<EngineConflictsPayload> {
  const data = await get<unknown>('/api/engines/conflicts');
  return normalizeConflicts(data);
}

export interface EngineSwitchResult extends EngineActionResult {
  /** 被停止的引擎 id（如 ['comfyui']） */
  stopped?: string[];
  elapsedMs?: number;
}

/**
 * POST /api/engines/:id/switch：GPU 互斥切换。
 * 后端会先停 ComfyUI（force）与另一个本地模型，再启动目标引擎；前端仍保留自己的确认弹窗。
 */
export async function switchEngine(id: LocalEngineId): Promise<EngineSwitchResult> {
  const data = await post<unknown>(`/api/engines/${id}/switch`, {});
  const record = isRecord(data) ? data : {};
  const base = normalizeStartResult(id, data);
  const stopped = Array.isArray(record.stopped)
    ? record.stopped.map((item) => asString(item)).filter((item): item is string => Boolean(item))
    : [];
  const elapsedMs = asNumber(record.elapsedMs);
  const hint = asString(record.hint);
  return {
    ...base,
    ...(stopped.length ? { stopped } : {}),
    ...(elapsedMs ? { elapsedMs } : {}),
    ...(hint ? { hint } : {}),
  };
}

/* ------------------------------------------------------------------ 提示词增强（Qwen 润色） */

export type PromptEnhanceMode = 'anime' | 'scene' | 'sheet' | 'general';

/** 图像页模型选择：自动 / Qwen / Swift（别名由 prompt-lab 接受） */
export type PromptEnhanceProviderChoice = 'auto' | LocalEngineId;

export interface PromptEnhanceOptions {
  mode?: PromptEnhanceMode;
  /** 'qwen27b' / 'swift15' 是本地别名；也接受星巢厂商 id */
  providerId?: string;
  model?: string;
  style?: string;
  language?: 'en' | 'zh';
}

export interface PromptEnhanceResult {
  prompt: string;
  negative?: string;
  model: string;
  elapsedMs: number;
  providerId: string;
  mode?: string;
  /** model=本地模型润色；rule=规则兜底；cache=命中缓存 */
  source?: 'model' | 'rule' | 'cache';
  cached?: boolean;
  tags?: string[];
  note?: string;
}

function normalizePromptEnhance(raw: unknown): PromptEnhanceResult | null {
  if (!isRecord(raw)) return null;
  const prompt = asString(raw.prompt);
  if (!prompt) return null;
  const sourceRaw = asString(raw.source);
  const source = sourceRaw === 'model' || sourceRaw === 'rule' || sourceRaw === 'cache' ? sourceRaw : undefined;
  const tags = Array.isArray(raw.tags) ? raw.tags.filter((item): item is string => typeof item === 'string').slice(0, 40) : undefined;
  return {
    prompt,
    negative: asString(raw.negative),
    model: asString(raw.model) ?? '未知模型',
    elapsedMs: asNumber(raw.elapsedMs) ?? 0,
    providerId: asString(raw.providerId) ?? '',
    mode: asString(raw.mode),
    source,
    cached: asBool(raw.cached),
    tags: tags?.length ? tags : undefined,
    note: asString(raw.note),
  };
}

/**
 * POST /api/ai/prompt-enhance：用本地 Qwen / Swift 润色图像提示词。
 * 后端约定：本地模型离线也返回 200 + source:'rule'（规则兜底），只有参数错（400）才报错。
 */
export async function fetchPromptEnhance(prompt: string, opts: PromptEnhanceOptions = {}): Promise<PromptEnhanceResult> {
  const body: Record<string, unknown> = { prompt };
  if (opts.mode) body.mode = opts.mode;
  if (opts.providerId && opts.providerId !== 'auto') body.providerId = opts.providerId;
  if (opts.model) body.model = opts.model;
  if (opts.style) body.style = opts.style;
  if (opts.language) body.language = opts.language;
  const data = await post<unknown>('/api/ai/prompt-enhance', body);
  const result = normalizePromptEnhance(data);
  if (!result) throw new Error('润色接口返回格式无法识别（缺少 prompt 字段）');
  return result;
}

/** 润色失败的中文提示（404=接口未就绪；其它=后端中文 error） */
export function describePromptEnhanceError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404) return '润色接口尚未就绪（404）：后端 /api/ai 未注册';
    if (error.status === 400) return error.message || '提示词参数不合法（1–4000 字）';
    return error.message || `润色请求失败（${error.status}）`;
  }
  if (error instanceof Error) {
    if (/failed to fetch|networkerror|fetch failed|load failed/i.test(error.message)) {
      return '无法连接本地服务（请确认 57301 后端已启动）';
    }
    return error.message || '未知错误';
  }
  return '未知错误';
}

export interface PromptEnhanceLocalStatus {
  online: boolean;
  baseUrl?: string;
  model?: string;
}

export interface PromptEnhanceStatus {
  local: { qwen27b?: PromptEnhanceLocalStatus; swift15?: PromptEnhanceLocalStatus };
  ollama?: { online: boolean; models?: string[] };
  defaultChat?: { providerId?: string; model?: string };
}

/** GET /api/ai/status：润色按钮的离线提示用；接口未就绪时返回 null（不抛错） */
export async function fetchPromptEnhanceStatus(): Promise<PromptEnhanceStatus | null> {
  try {
    const data = await get<unknown>('/api/ai/status');
    const record = isRecord(data) ? data : {};
    const readLocal = (value: unknown): PromptEnhanceLocalStatus | undefined => {
      if (!isRecord(value)) return undefined;
      return {
        online: asBool(value.online) ?? false,
        baseUrl: asString(value.baseUrl),
        model: asString(value.model),
      };
    };
    const local = isRecord(record.local) ? record.local : {};
    const ollamaRecord = isRecord(record.ollama) ? record.ollama : undefined;
    const defaultChat = isRecord(record.defaultChat) ? record.defaultChat : undefined;
    return {
      local: { qwen27b: readLocal(local.qwen27b), swift15: readLocal(local.swift15) },
      ollama: ollamaRecord
        ? {
            online: asBool(ollamaRecord.online) ?? false,
            models: Array.isArray(ollamaRecord.models)
              ? ollamaRecord.models.filter((item): item is string => typeof item === 'string')
              : undefined,
          }
        : undefined,
      defaultChat: defaultChat
        ? { providerId: asString(defaultChat.providerId), model: asString(defaultChat.model) }
        : undefined,
    };
  } catch {
    return null;
  }
}

/** 本地大模型当前是否在线（status 接口缺失时返回 undefined） */
export function isLocalEngineOnline(status: PromptEnhanceStatus | null, id: LocalEngineId): boolean | undefined {
  if (!status) return undefined;
  const entry = status.local[id];
  if (!entry) return undefined;
  return entry.online;
}

/* ------------------------------------------------------------------ ComfyUI 原生界面地址 */

/** 规整 baseUrl：补 http://、去尾斜杠；非法值返回空串 */
export function normalizeComfyBaseUrl(raw?: string): string {
  const text = (raw ?? '').trim();
  if (!text) return '';
  const withScheme = /^https?:\/\//i.test(text) ? text : `http://${text}`;
  try {
    const url = new URL(withScheme);
    return `${url.protocol}//${url.host}`;
  } catch {
    return '';
  }
}

/** 优先用后端返回的 baseUrl，其次端口，最后配置里的 comfyPort */
export function resolveComfyBaseUrl(engine?: EngineStatus, config?: EngineConfig): string {
  const fromEngine = normalizeComfyBaseUrl(engine?.baseUrl);
  if (fromEngine) return fromEngine;
  const port = engine?.port ?? config?.comfyPort;
  return port ? `http://127.0.0.1:${port}` : '';
}

/* ------------------------------------------------------------------ 模板 / 示例 / 参数速查 */

export interface ComfyTemplateSummary {
  id: string;
  name: string;
  kind: 'image' | 'video';
  description?: string;
  builtIn: boolean;
  placeholders: string[];
  hasImageInput: boolean;
  nodeCount: number;
  tags: string[];
}

export interface ComfyTemplateDetail extends ComfyTemplateSummary {
  workflow: Record<string, unknown>;
}

export interface ComfyExampleSummary {
  id: string;
  name: string;
  kind: 'image' | 'video';
  description?: string;
  tags: string[];
  placeholders: string[];
  nodeCount: number;
  source?: string;
}

export interface ComfyTemplateSaveBody {
  name?: string;
  kind?: 'image' | 'video';
  description?: string;
  workflow?: Record<string, unknown>;
  from?: string;
  tags?: string[];
}

function normalizeComfyTemplate(raw: unknown): ComfyTemplateSummary | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  if (!id) return null;
  const placeholders = Array.isArray(raw.placeholders)
    ? raw.placeholders.filter((item): item is string => typeof item === 'string').slice(0, 24)
    : [];
  const tags = Array.isArray(raw.tags) ? raw.tags.filter((item): item is string => typeof item === 'string').slice(0, 8) : [];
  return {
    id,
    name: asString(raw.name) ?? id,
    kind: raw.kind === 'video' ? 'video' : 'image',
    description: asString(raw.description),
    builtIn: asBool(raw.builtIn) ?? false,
    placeholders,
    hasImageInput: asBool(raw.hasImageInput) ?? false,
    nodeCount: asNumber(raw.nodeCount) ?? 0,
    tags,
  };
}

function normalizeComfyExamples(raw: unknown): ComfyExampleSummary[] {
  const record = isRecord(raw) ? raw : {};
  const list = Array.isArray(record.examples) ? record.examples : Array.isArray(raw) ? raw : [];
  return list
    .map((item): ComfyExampleSummary | null => {
      if (!isRecord(item)) return null;
      const id = asString(item.id);
      if (!id) return null;
      return {
        id,
        name: asString(item.name) ?? id,
        kind: item.kind === 'video' ? 'video' : 'image',
        description: asString(item.description),
        tags: Array.isArray(item.tags) ? item.tags.filter((tag): tag is string => typeof tag === 'string').slice(0, 8) : [],
        placeholders: Array.isArray(item.placeholders)
          ? item.placeholders.filter((tag): tag is string => typeof tag === 'string').slice(0, 24)
          : [],
        nodeCount: asNumber(item.nodeCount) ?? 0,
        source: asString(item.source),
      };
    })
    .filter((item): item is ComfyExampleSummary => item !== null);
}

/** GET /api/media/comfy/templates */
export async function fetchComfyTemplates(): Promise<ComfyTemplateSummary[]> {
  const data = await get<unknown>('/api/media/comfy/templates');
  const record = isRecord(data) ? data : {};
  const list = Array.isArray(record.templates) ? record.templates : Array.isArray(data) ? data : [];
  return list
    .map((item) => normalizeComfyTemplate(item))
    .filter((item): item is ComfyTemplateSummary => item !== null);
}

/** GET /api/media/comfy/templates/:id（含 API 格式 workflow） */
export async function fetchComfyTemplate(id: string): Promise<ComfyTemplateDetail> {
  const data = await get<unknown>(`/api/media/comfy/templates/${encodeURIComponent(id)}`);
  const summary = normalizeComfyTemplate(data);
  if (!summary) throw new Error('模板详情响应格式无法识别');
  const record = isRecord(data) ? data : {};
  const workflow = isRecord(record.workflow) ? record.workflow : {};
  if (!Object.keys(workflow).length) throw new Error('模板详情缺少 workflow（需要 ComfyUI 的 API Format JSON）');
  return { ...summary, workflow };
}

/** PUT /api/media/comfy/templates/:id（保存 / 覆盖 / 从示例导入 from） */
export async function saveComfyTemplate(id: string, body: ComfyTemplateSaveBody): Promise<void> {
  await api<unknown>(`/api/media/comfy/templates/${encodeURIComponent(id)}`, { method: 'PUT', json: body });
}

/**
 * 新建模板：契约要求 POST，但媒体模块已有实现是幂等 PUT。
 * 先 POST /templates/:id；后端未实现 POST（404/405）时自动退化为 PUT。
 */
export async function createComfyTemplate(id: string, body: ComfyTemplateSaveBody): Promise<'post' | 'put'> {
  try {
    await post<unknown>(`/api/media/comfy/templates/${encodeURIComponent(id)}`, body);
    return 'post';
  } catch (error) {
    if (!isEndpointMissing(error)) throw error;
    await saveComfyTemplate(id, body);
    return 'put';
  }
}

/** DELETE /api/media/comfy/templates/:id（内置模板后端会拒绝） */
export async function deleteComfyTemplate(id: string): Promise<void> {
  await api<unknown>(`/api/media/comfy/templates/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** GET /api/media/comfy/examples */
export async function fetchComfyExamples(): Promise<ComfyExampleSummary[]> {
  const data = await get<unknown>('/api/media/comfy/examples');
  return normalizeComfyExamples(data);
}

export interface ComfyRecommendedProfile {
  vramGb: number;
  label: string;
  note?: string;
  image?: Record<string, unknown>;
  anime?: Record<string, unknown>;
  flux?: Record<string, unknown>;
  video?: Record<string, unknown>;
}

export interface ComfyRecommendedInfo {
  detectedVramGb: number | null;
  tier: number;
  profile: ComfyRecommendedProfile | null;
  tiers: ComfyRecommendedProfile[];
}

export interface ComfyStatusSummary {
  online: boolean;
  baseUrl?: string;
  version?: string;
  deviceName?: string;
  recommended?: ComfyRecommendedInfo;
  templateCount?: number;
  error?: string;
  checkedAt?: number;
}

function normalizeRecommendedProfile(raw: unknown): ComfyRecommendedProfile | null {
  if (!isRecord(raw)) return null;
  const vramGb = asNumber(raw.vramGb);
  if (!vramGb) return null;
  const asParams = (value: unknown) => (isRecord(value) ? value : undefined);
  return {
    vramGb: Math.trunc(vramGb),
    label: asString(raw.label) ?? `${Math.trunc(vramGb)}GB`,
    note: asString(raw.note),
    image: asParams(raw.image),
    anime: asParams(raw.anime),
    flux: asParams(raw.flux),
    video: asParams(raw.video),
  };
}

function normalizeRecommendedInfo(raw: unknown): ComfyRecommendedInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const tiers = Array.isArray(raw.tiers)
    ? raw.tiers
        .map((item) => normalizeRecommendedProfile(item))
        .filter((item): item is ComfyRecommendedProfile => item !== null)
    : [];
  const profile = normalizeRecommendedProfile(raw.profile);
  const tier = asNumber(raw.tier) ?? profile?.vramGb ?? tiers[0]?.vramGb ?? 8;
  const detectedRaw = raw.detectedVramGb;
  const detectedVramGb = typeof detectedRaw === 'number' && Number.isFinite(detectedRaw) ? Math.round(detectedRaw) : null;
  return {
    detectedVramGb,
    tier: Math.trunc(tier),
    profile: profile ?? tiers.find((item) => item.vramGb === Math.trunc(tier)) ?? tiers[0] ?? null,
    tiers,
  };
}

/** GET /api/media/comfy/status（推荐参数按显存分档） */
export async function fetchComfyStatus(): Promise<ComfyStatusSummary> {
  const data = await get<unknown>('/api/media/comfy/status');
  const record = isRecord(data) ? data : {};
  const devices = Array.isArray(record.devices) ? record.devices : [];
  const firstDevice = devices.find((item) => isRecord(item));
  const deviceName = isRecord(firstDevice) ? asString(firstDevice.name) : undefined;
  return {
    online: asBool(record.online) ?? false,
    baseUrl: asString(record.baseUrl),
    version: asString(record.version) ?? undefined,
    deviceName,
    recommended: normalizeRecommendedInfo(record.recommended),
    templateCount: asNumber(record.templateCount),
    error: asString(record.error),
    checkedAt: asNumber(record.checkedAt),
  };
}
