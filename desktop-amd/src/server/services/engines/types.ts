import type { EngineConfig, EngineId, EngineStatus } from '../../../shared/types.ts';

/**
 * 本地引擎启动器内部类型与常量（ComfyUI / Blender）。
 *
 * 对外 API 复用 `src/shared/types.ts` 的 EngineConfig / EngineStatus / EngineStartResult，
 * 本文件只做补充：运行态额外字段（owned）、错误类型、探测候选结构。
 * 注意：shared 类型不允许随意修改，外部实例归属用 running + logTail 中文说明，
 * 同时附带一个 `owned` 扩展字段方便前端做按钮禁用（旧前端忽略即可）。
 */

/** ComfyUI 默认端口（与共享类型/需求一致；正式版 ComfyUI 默认 8188，星巢 CPU 验证版习惯用 8190） */
export const DEFAULT_COMFY_PORT = 8190;

/** 端口合法区间（避免选到系统保留端口） */
export const COMFY_PORT_MIN = 1024;
export const COMFY_PORT_MAX = 65535;

/** 启动等待上限：需求规定最多 90 秒（到 /system_stats 可访问或端口释放） */
export const START_TIMEOUT_MS = 90_000;

/** 停止时等待进程退出 / 端口释放的上限 */
export const STOP_TIMEOUT_MS = 12_000;

/** 外部实例强制停止前，调用 POST /interrupt 的超时 */
export const INTERRUPT_TIMEOUT_MS = 3_000;

/** EngineStatus.logTail 固定保留的行数 */
export const STATUS_TAIL_LINES = 40;

/** 内存环形日志上限（启动阶段 ComfyUI 输出很密，留足上下文、防止无界增长） */
export const RECENT_LOG_LINES = 400;

/** 单行日志最大长度（防止超长行把响应撑爆） */
export const RECENT_LOG_LINE_MAX = 800;

/** 日志接口默认 / 最大行数 */
export const LOG_DEFAULT_LINES = 200;
export const LOG_MAX_LINES = 2000;

/** 每个引擎最多保留的日志文件数（超出后删除最旧的） */
export const MAX_LOG_FILES = 30;

/** Blender GUI 启动后观察窗口：超过这个时间进程还活着就认为启动成功 */
export const BLENDER_VISIBLE_GRACE_MS = 1_500;

/** 健康探测 / ComfyUI 接口默认超时 */
export const PROBE_TIMEOUT_MS = 1_500;

/** 检测结果缓存时间（避免状态轮询反复 where.exe / 扫目录） */
export const DETECT_CACHE_TTL_MS = 5_000;

/** 外部实例探测节流（状态轮询时最多每 10 秒探测一次端口） */
export const EXTERNAL_PROBE_THROTTLE_MS = 10_000;

/* ---------------------------------------------------------------- 本地大模型（qwen27b / swift15） */

/**
 * 本地模型控制台的默认位置（R9700 模型控制台，PowerShell 5.1 的 modelctl.cmd）。
 * 实际生效路径的优先级：环境变量 STARNEST_MODELCTL → engine.config.localModelCtl → 本默认值。
 */
export const DEFAULT_MODELCTL_PATH = 'C:\\DSH_prj\\R9700_model\\控制台\\tools\\modelctl.cmd';

/** 两个本地模型后端的默认 OpenAI 兼容地址（控制台 config\models.json 里分别是 :8000 / :8080） */
export const DEFAULT_QWEN_BASE_URL = 'http://127.0.0.1:8000/v1';
export const DEFAULT_SWIFT_BASE_URL = 'http://127.0.0.1:8080/v1';

/** 本地模型启动等待上限（需求：start 后异步轮询 /health 与 /v1/models，最多 180 秒） */
export const LOCAL_START_TIMEOUT_MS = 600_000;

/** modelctl 状态查询超时（PowerShell 5.1 冷启动 + 两个后端探测，约 2–5 秒） */
export const MODELCTL_STATUS_TIMEOUT_MS = 30_000;

/** modelctl start -NoWait / switch 命令超时（只发起，不等就绪） */
export const MODELCTL_ACTION_TIMEOUT_MS = 150_000;

/** modelctl stop 命令超时（控制台 stopWaitSec=45，再留足 PowerShell 启动与进程收尾时间） */
export const MODELCTL_STOP_TIMEOUT_MS = 120_000;

/** 本地模型 HTTP 探测结果缓存（GET /api/engines 会被前端每 3 秒轮询） */
export const LOCAL_PROBE_CACHE_TTL_MS = 3_000;

/** 控制台 status --json 结果缓存（避免同一个请求里两个模型各跑一次 PowerShell） */
export const MODELCTL_STATUS_CACHE_TTL_MS = 5_000;

/** WSL docker logs 读取超时（wsl.exe 冷启动可能较慢） */
export const DOCKER_LOGS_TIMEOUT_MS = 12_000;

/** 日志接口默认 / 最大行数复用 LOG_DEFAULT_LINES / LOG_MAX_LINES */

/** 运行态扩展字段：是否由星巢本进程启动（外部已有实例为 false） */
export interface EngineStatusExtra extends EngineStatus {
  owned?: boolean;
  /** 本地模型名义上下文（192K=196608 / 256K=262144）；其它引擎为空 */
  contextTokens?: number;
  /** 常驻显存估算（GB）；其它引擎为空 */
  vramGb?: number;
}

/** 本地大模型状态：EngineStatus + 控制台/网关扩展字段（对外 JSON 直接多出这些字段） */
export interface LocalModelStatusExtra extends EngineStatusExtra {
  /** 控制台注册表里的模型 id（models.json 的 id，例如 qwen38-27b-vllm） */
  consoleId?: string;
  /** OpenAI 兼容模型 id（/v1/models 里的 id） */
  modelId?: string;
  /** 后端驱动：vllm / strata */
  driver?: string;
  /** 运行时实测上下文（/v1/models 的 max_model_len 或 /health 的 max_context） */
  maxContext?: number;
  /** 后端 /v1/models 当前返回的模型 id 列表 */
  models?: string[];
  /** 是否正在占用显卡（running 的等价扩展，方便前端做互斥提示） */
  gpuResident?: boolean;
  /** 状态来源：modelctl+http / modelctl-table+http / http / unavailable */
  statusSource?: string;
  /** 本次后端会话里是否由星巢发起启动（控制台才是真正 owner，仅用于按钮提示） */
  startedByStarNest?: boolean;
  /** 最近一次由星巢发起启动的耗时（毫秒） */
  startElapsedMs?: number;
  /** 控制台存在且能解析出该模型条目 */
  consoleOk?: boolean;
}

/** 显卡占用方（GET /api/engines/conflicts） */
export interface EngineGpuOccupant {
  id: EngineId;
  title: string;
  running: boolean;
  port?: number;
  baseUrl?: string;
  vramGb?: number;
}

/** 互斥提示条目：哪个引擎与「准备启动的那个」冲突 */
export interface EngineConflictItem {
  id: EngineId;
  title: string;
  reason: string;
}

/** GET /api/engines/conflicts 返回体 */
export interface EngineConflicts {
  /** 当前占卡方（按 comfyui > qwen27b > swift15 优先取第一个；无占用为 null） */
  gpuOwner: EngineId | null;
  occupants: EngineGpuOccupant[];
  conflicts: EngineConflictItem[];
  hints: string[];
  /** 默认语义下能否直接启动：comfyui 在快模型运行时为 false（需 force），qwen/swift 恒 true（自动停 comfyui） */
  canStart: { comfyui: boolean; qwen27b: boolean; swift15: boolean };
  /** 物理内存快照（GB）：启动本地大模型前用于安全预检 */
  memory?: { totalGb: number; freeGb: number; requiredGb?: Record<string, number> };
  checkedAt: number;
  /** 本地模型控制台是否存在（不存在时只能给出 HTTP 探测结论） */
  modelctlInstalled?: boolean;
}

/** POST /…/start 成功体（ComfyUI 契约：{ok,status}；失败时 5xx + error + status.logTail） */
export interface EngineStartPayload {
  ok: boolean;
  status: EngineStatusExtra;
  /** 启动失败时的中文原因（成功时为 undefined） */
  error?: string;
  /** 为了启动本次引擎而先停止的引擎 id（本地模型 start/switch、ComfyUI force 启动会用到） */
  stopped?: string[];
  /** 本来就在运行（幂等命中） */
  already?: boolean;
  /** 实际耗时（毫秒；本地模型启动最多 180 秒） */
  elapsedMs?: number;
  /** 自动同步厂商的结果（本地模型启动成功后 upsert qwen-local / swift-local） */
  provider?: { id: string; created: boolean; updated: boolean };
  /** 补充提示（中文，前端可直接展示） */
  hint?: string;
}

/** POST /…/stop 返回体 */
export interface EngineStopResult {
  ok: boolean;
  status: EngineStatusExtra;
  forced?: boolean;
  /** 为停止本次引擎而先停止的其它引擎（本地模型 stop 目前为空，预留） */
  stopped?: string[];
  elapsedMs?: number;
  /** modelctl 输出的关键行（中文，排查用） */
  output?: string[];
}

/** 单条日志来源（控制台模型日志 / WSL docker 日志 / 星巢操作日志） */
export interface EngineLogSource {
  /** 中文名称，前端可直接作为标签页标题 */
  label: string;
  /** 文件或命令标识（文件为绝对路径；命令为 wsl:... 这类说明） */
  path?: string;
  lines: string[];
  note?: string;
}

/** GET /…/logs 返回体 */
export interface EngineLogResult {
  id: EngineId;
  /** 当前读取的日志文件绝对路径；尚未启动过时为 null */
  file: string | null;
  lines: string[];
  count: number;
  updatedAt: number;
  note?: string;
  /** 多来源明细（控制台日志 / WSL 容器日志 / 星巢操作日志）；lines 为主来源的尾部 */
  sources?: EngineLogSource[];
}

/** start 入参（路由层已做基本类型收敛，服务层再做存在性/范围校验） */
export interface EngineStartInput {
  /** 覆盖 ComfyUI 目录（不落库，仅本次启动） */
  dir?: string;
  /** 覆盖 Python 解释器（不落库） */
  python?: string;
  /** 额外启动参数：字符串（按 shell 习惯拆分）或已拆分数组 */
  args?: string | string[];
  /** 覆盖端口（不落库） */
  port?: number;
}

/** Blender start 入参 */
export interface BlenderStartInput {
  /** 覆盖 blender.exe（不落库；用于自动探测后一键启动） */
  path?: string;
  /** 额外启动参数（默认空 = 打开 GUI 主界面） */
  args?: string[];
}

/** 探测候选来源 */
export type EngineCandidateSource = 'config' | 'settings' | 'env' | 'known' | 'scan' | 'path' | 'venv';

/** 单个候选值（ComfyUI 目录 / Python / Blender 可执行文件） */
export interface EngineCandidate {
  /** 绝对路径 */
  value: string;
  source: EngineCandidateSource;
  /** 路径是否存在 */
  exists: boolean;
  /** 是否可用（ComfyUI 目录含 main.py / Python 是文件 / Blender 文件名匹配） */
  valid: boolean;
  /** 中文说明（前端可直接展示） */
  note?: string;
  /** Blender 候选的版本号（从 --version 探测，缓存） */
  version?: string;
}

/** ComfyUI 探测结果 */
export interface ComfyDetectInfo {
  dirs: EngineCandidate[];
  pythons: EngineCandidate[];
  recommended: {
    dir?: string;
    python?: string;
    port: number;
    args: string;
  };
  /** 中文问题提示（配置缺失 / 路径无效等，前端按条展示） */
  problems: string[];
}

/** Blender 探测结果 */
export interface BlenderDetectInfo {
  candidates: EngineCandidate[];
  recommended?: string;
  problems: string[];
}

/** POST /api/engines/detect 返回体（前端契约：{ config, engines } + 各候选明细） */
export interface EngineDetectResult {
  /** 推荐配置（由候选自动拼出，**不落库**；前端可回填表单后 PUT 保存） */
  config: EngineConfig;
  /** 探测时的两个引擎状态（与 GET /api/engines 的 engines 同构） */
  engines: EngineStatusExtra[];
  /** ComfyUI 各候选与推荐值 */
  comfyui: ComfyDetectInfo;
  /** Blender 各候选与推荐值（含版本） */
  blender: BlenderDetectInfo;
  detectedAt: number;
}

/** 带 HTTP 状态码的中文错误；路由层统一转成 { error } */
export class EngineError extends Error {
  readonly httpStatus: number;
  readonly hint?: string;

  constructor(message: string, httpStatus = 400, hint?: string) {
    super(message);
    this.name = 'EngineError';
    this.httpStatus = httpStatus;
    this.hint = hint;
  }
}

/**
 * 启动失败专用错误：除了中文原因，还带一份最新 EngineStatus（含 logTail[40]），
 * 路由把它序列化成 5xx { ok:false, error, status }。
 */
export class EngineStartError extends EngineError {
  readonly status: EngineStatusExtra;

  constructor(message: string, status: EngineStatusExtra) {
    super(message, 500);
    this.name = 'EngineStartError';
    this.status = status;
  }
}

/** 是否为普通 JSON 对象（非数组 / null） */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 把未知输入收敛成 1..max 的整数（用于日志行数等） */
export function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}
