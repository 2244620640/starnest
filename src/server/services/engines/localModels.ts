import os from 'node:os';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getProvider, upsertProvider } from '../../db.ts';
import { errorMessage, now, sleep } from '../../utils.ts';
import type { Capability, ModelDef } from '../../../shared/types.ts';
import { getEngineConfig, normalizeBaseUrl } from './config.ts';
import { getComfyStatus, startComfy, stopComfy } from './comfy.ts';
import {
  ENGINE_LOGS_DIR,
  ensureEngineDirs,
  findListeningPids,
  isFileSafe,
  isPortListening,
  pushRecent,
  tailFileLines,
} from './proc.ts';
import {
  DOCKER_LOGS_TIMEOUT_MS,
  DEFAULT_MODELCTL_PATH,
  EngineError,
  EngineStartError,
  LOCAL_PROBE_CACHE_TTL_MS,
  LOCAL_START_TIMEOUT_MS,
  LOG_DEFAULT_LINES,
  LOG_MAX_LINES,
  MODELCTL_ACTION_TIMEOUT_MS,
  MODELCTL_STATUS_CACHE_TTL_MS,
  MODELCTL_STATUS_TIMEOUT_MS,
  MODELCTL_STOP_TIMEOUT_MS,
  RECENT_LOG_LINES,
  STATUS_TAIL_LINES,
  clampInt,
  isRecord,
  type EngineConflicts,
  type EngineConflictItem,
  type EngineGpuOccupant,
  type EngineLogResult,
  type EngineLogSource,
  type EngineStartInput,
  type EngineStartPayload,
  type EngineStopResult,
  type LocalModelStatusExtra,
} from './types.ts';

/**
 * 本地大模型后端（Qwen3.8-27B / Swift-1.5）接入。
 *
 * 这两个模型由本机的「模型控制台」管理（PowerShell 5.1 的 tools\modelctl.cmd）：
 * - Qwen3.8-27B MXFP4：vLLM + radiance，WSL2 Docker，OpenAI 兼容 http://127.0.0.1:8000/v1，模型 id qwen3.8-27b，192K 上下文，约 28GB 显存。
 * - Swift-1.5 IQ3_XXS：Strata 原生 Windows 进程，OpenAI 兼容 http://127.0.0.1:8080/v1，模型 id swift-1.5-iq3_xxs，256K 上下文，带视觉，约 29GB 显存。
 *
 * 设计要点：
 * 1. 所有控制台命令都用 spawn 数组参数（Windows 下 .cmd 通过 cmd.exe /d /s /c 调用，参数逐项传递，不做字符串拼接），
 *    模型 id / 路径都来自本模块常量与配置，不接受用户输入的任意命令。
 * 2. 控制台是真正的进程 owner；星巢只负责调用它，并额外用 HTTP（/health、/v1/models）交叉验证，
 *    不尝试抢占或 taskkill 控制台启动的进程（停止一律走 modelctl stop）。
 * 3. 单卡互斥：32GB 显存同一时间只能常驻一个「本地模型」或 ComfyUI。
 *    - 启动 Qwen/Swift：若 ComfyUI 在跑，自动 stop comfyui force；控制台自身还会停掉另一个本地模型（singleResident）。
 *    - 启动 ComfyUI：若本地模型在跑，默认 409 拒绝；传 force=true 时先 modelctl stop 再启动 ComfyUI。
 * 4. 启动成功后自动 upsert openai 兼容厂商（qwen-local / swift-local），保留用户自定义字段（apiKey 等）。
 * 5. 控制台 v1.7.1 的 `status --json` 实际不会输出 JSON（modelctl.ps1 把管道输出收进了 $code），
 *    因此这里「先试 JSON、失败回退人读表格解析」，未来控制台修好后会自动走 JSON 分支。
 */

/* ------------------------------------------------------------------ 模型规格 */

export const LOCAL_MODEL_IDS = ['qwen27b', 'swift15'] as const;
export type LocalModelId = (typeof LOCAL_MODEL_IDS)[number];

interface LocalModelSpec {
  /** 星巢内部的引擎 id（与 shared/types.ts 的 EngineId 对齐） */
  id: LocalModelId;
  /** 控制台 config\models.json 里的 id（modelctl start/stop 的参数） */
  consoleId: string;
  /** 界面显示名 */
  title: string;
  /** OpenAI 兼容模型 id（/v1/models 返回的 id） */
  modelId: string;
  /** 自动接入的星巢厂商 id / 名称 */
  providerId: string;
  providerName: string;
  providerModelLabel: string;
  /** 厂商模型能力（swift 带 vision） */
  capabilities: Capability[];
  /** 厂商模型上下文（与 task 要求一致：qwen 192K=196608，swift 256K=262144） */
  contextWindow: number;
  /** 控制台 models.json 缺失时的兜底上下文 */
  defaultContextTokens: number;
  /** 控制台 models.json 缺失时的兜底显存占用（GB） */
  defaultVramGb: number;
  /** 默认端口（address 里不带端口时兜底） */
  defaultPort: number;
  /** 后端驱动：vllm / strata（控制台字段） */
  driver: string;
  /** 引擎配置里对应的地址字段 */
  configUrlKey: 'qwenBaseUrl' | 'swiftBaseUrl';
  /** 默认 OpenAI 兼容地址 */
  defaultBaseUrl: string;
  /** `/health` 路径（vLLM 与 Strata 都实现了 /health） */
  healthPath: string;
  /** WSL2 Docker 日志来源（仅 vLLM） */
  docker?: { distro: string; container: string };
}

const SPECS: Record<LocalModelId, LocalModelSpec> = {
  qwen27b: {
    id: 'qwen27b',
    consoleId: 'qwen38-27b-vllm',
    title: 'Qwen3.8-27B MXFP4',
    modelId: 'qwen3.8-27b',
    providerId: 'qwen-local',
    providerName: 'Qwen3.8-27B（本地 R9700 · vLLM）',
    providerModelLabel: 'Qwen3.8-27B MXFP4（本地 R9700）',
    capabilities: ['chat', 'code', 'reasoning'],
    contextWindow: 196608,
    defaultContextTokens: 196608,
    defaultVramGb: 28,
    defaultPort: 8000,
    driver: 'vllm',
    configUrlKey: 'qwenBaseUrl',
    defaultBaseUrl: 'http://127.0.0.1:8000/v1',
    healthPath: '/health',
    docker: { distro: 'QwenUbuntu', container: 'radiance' },
  },
  swift15: {
    id: 'swift15',
    consoleId: 'strata-swift-15',
    title: 'Swift-1.5 IQ3_XXS',
    modelId: 'swift-1.5-iq3_xxs',
    providerId: 'swift-local',
    providerName: 'Swift-1.5 IQ3_XXS（本地 R9700 · Strata）',
    providerModelLabel: 'Swift-1.5 IQ3_XXS（本地 R9700）',
    capabilities: ['chat', 'code', 'vision'],
    contextWindow: 262144,
    defaultContextTokens: 262144,
    defaultVramGb: 29,
    defaultPort: 8080,
    driver: 'strata',
    configUrlKey: 'swiftBaseUrl',
    defaultBaseUrl: 'http://127.0.0.1:8080/v1',
    healthPath: '/health',
  },
};

/** 引擎 id → 规格（非本地模型返回 null） */
/** 各本地模型启动建议的空闲物理内存（GB；32GB 机器上 Swift≈30GB、Qwen(WSL)≈14GB） */
const MEMORY_REQUIREMENT_GB: Record<LocalModelId, number> = {
  qwen27b: 20,
  swift15: 26,
};

function memorySnapshot(): { totalGb: number; freeGb: number } {
  const total = os.totalmem() / 1024 ** 3;
  const free = os.freemem() / 1024 ** 3;
  return { totalGb: Math.round(total * 10) / 10, freeGb: Math.round(free * 10) / 10 };
}

/** 启动本地模型前的内存预检：内存不足直接 409，避免 OOM 杀掉系统进程。 */
function assertMemoryForLocalModel(spec: LocalModelSpec, reclaimGb = 0): void {
  const snapshot = memorySnapshot();
  const need = MEMORY_REQUIREMENT_GB[spec.id];
  const projected = snapshot.freeGb + reclaimGb;
  if (projected >= need) return;
  throw new EngineError(
    `可用内存不足：当前空闲 ${snapshot.freeGb.toFixed(1)} GB${reclaimGb ? `（停掉 ComfyUI 预计可再回收 ~${reclaimGb} GB）` : ''}，启动 ${spec.title} 建议 ≥ ${need} GB。请先关闭游戏/其他模型或腾出内存后重试。`,
    409,
    '本机 30.8GB 内存下，Swift-1.5 与 Qwen3.8-27B 都属重负载，同一时间只保留一个重引擎；否则可能触发 Windows 内存耗尽（Event 2004）导致整机应用被 OOM 终止。',
  );
}

export function localModelSpec(id: string): LocalModelSpec | null {
  return (LOCAL_MODEL_IDS as readonly string[]).includes(id) ? SPECS[id as LocalModelId] : null;
}

export function isLocalModelId(id: string): id is LocalModelId {
  return (LOCAL_MODEL_IDS as readonly string[]).includes(id);
}

/* ------------------------------------------------------------------ 通用小工具 */

/** 拆分命令输出为行（去掉空行） */
function splitLines(text: string): string[] {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trimEnd())
    .filter((line) => line.length > 0);
}

function toInt(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

function toFloat(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function toStringValue(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number') return String(value);
  return undefined;
}

function toBool(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === 'string') return /^(true|1|yes|on)$/i.test(value.trim());
  return false;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
}

function toNumberArray(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => toInt(item))
    .filter((item): item is number => Boolean(item && item > 0));
}

/** 按不区分大小写的方式从 JSON 对象里取字段（兼容 PowerShell 的 PascalCase） */
function pickField(record: Record<string, unknown>, names: string[]): unknown {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(record, name)) return record[name];
  }
  const keys = Object.keys(record);
  for (const name of names) {
    const hit = keys.find((key) => key.toLowerCase() === name.toLowerCase());
    if (hit) return record[hit];
  }
  return undefined;
}

/* ------------------------------------------------------------------ modelctl 调用 */

/** 控制台路径：环境变量 STARNEST_MODELCTL → engine.config.localModelCtl → 默认路径 */
export function resolveModelCtlPath(): string {
  const env = (process.env.STARNEST_MODELCTL ?? '').trim();
  const config = getEngineConfig();
  const configured = env || (config.localModelCtl ?? '').trim() || DEFAULT_MODELCTL_PATH;
  try {
    return path.resolve(configured);
  } catch {
    return DEFAULT_MODELCTL_PATH;
  }
}

export function isModelCtlInstalled(): boolean {
  return isFileSafe(resolveModelCtlPath());
}

function modelCtlMissingMessage(ctl: string): string {
  return `未找到本地模型控制台（modelctl.cmd）：${ctl}。请安装 R9700 模型控制台，或在引擎配置里设置 localModelCtl、或设置环境变量 STARNEST_MODELCTL 指向 tools\\modelctl.cmd。`;
}

/**
 * 没有控制台时的说明（笔记本 / 其它推理后端场景）。
 * 星巢只要求「OpenAI 兼容端点在线」，控制台只是桌面机上负责拉起进程的那层壳。
 */
const NO_CONSOLE_HINT =
  '如果你的机器没有 R9700 模型控制台（例如 RTX 5080 笔记本、或用 Ollama / LM Studio / KVMem 等其它后端）：先把端点跑起来，' +
  '再到「设置 → 引擎」把对应的 OpenAI 地址（默认 http://127.0.0.1:8000/v1）指给它，然后重新点启动 —— 星巢探测到端点在线会直接接管并自动接入厂商，不需要控制台。';

/** 控制台根目录：<控制台>\tools\modelctl.cmd → <控制台> */
function consoleRootOf(ctlPath: string): string {
  const toolsDir = path.dirname(ctlPath);
  const root = path.dirname(toolsDir);
  return root && root !== toolsDir ? root : toolsDir;
}

interface CaptureResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
  timedOut: boolean;
  spawnError?: string;
}

/**
 * 以「可执行文件 + 参数数组」执行命令并收集输出（不做 shell 字符串拼接）。
 * Windows 下 .cmd/.bat 必须经 cmd.exe 启动（Node 直接 spawn 会 EINVAL）；
 * 参数仍是数组逐项传入，控制台路径来自配置/环境变量，模型 id 来自本模块常量。
 */
async function runCapture(
  exe: string,
  args: string[],
  timeoutMs: number,
  opts: { cwd?: string } = {},
): Promise<CaptureResult> {
  const startedAt = now();
  const stdoutLimit = 1024 * 1024;
  return new Promise<CaptureResult>((resolve) => {
    let child;
    try {
      child = spawn(exe, args, {
        cwd: opts.cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      });
    } catch (err) {
      resolve({
        ok: false,
        code: null,
        stdout: '',
        stderr: '',
        ms: now() - startedAt,
        timedOut: false,
        spawnError: errorMessage(err),
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (code: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: !spawnError && !timedOut && code === 0,
        code,
        stdout,
        stderr,
        ms: now() - startedAt,
        timedOut,
        spawnError,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) void killTree(child.pid);
      else child.kill();
    }, Math.max(1_000, timeoutMs));

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < stdoutLimit) stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < stdoutLimit) stderr += chunk.toString();
    });
    child.on('error', (err) => finish(null, errorMessage(err)));
    child.on('close', (code) => finish(code));
  });
}

async function killTree(pid: number): Promise<void> {
  try {
    if (process.platform === 'win32') {
      await new Promise<void>((resolve) => {
        const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.on('close', () => resolve());
        killer.on('error', () => resolve());
      });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    /* 超时清理尽力而为 */
  }
}

/** 把「控制台路径 + 参数」翻译成可 spawn 的形式（.cmd → cmd.exe，.ps1 → powershell.exe） */
function modelctlTarget(ctlPath: string, args: string[]): { exe: string; argv: string[] } {
  const lower = ctlPath.toLowerCase();
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  if (process.platform === 'win32') {
    if (lower.endsWith('.ps1')) {
      const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      return {
        exe: fs.existsSync(powershell) ? powershell : 'powershell.exe',
        argv: ['-NoProfile', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', ctlPath, ...args],
      };
    }
    if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
      const comspec = process.env.ComSpec ?? path.join(systemRoot, 'System32', 'cmd.exe');
      return { exe: comspec, argv: ['/d', '/s', '/c', ctlPath, ...args] };
    }
  }
  return { exe: ctlPath, argv: args };
}

interface ModelctlRun extends CaptureResult {
  argv: string[];
}

async function runModelctl(args: string[], timeoutMs: number): Promise<ModelctlRun> {
  const ctlPath = resolveModelCtlPath();
  if (!isFileSafe(ctlPath)) {
    return {
      ok: false,
      code: null,
      stdout: '',
      stderr: '',
      ms: 0,
      timedOut: false,
      spawnError: modelCtlMissingMessage(ctlPath),
      argv: [],
    };
  }
  const target = modelctlTarget(ctlPath, args);
  const result = await runCapture(target.exe, target.argv, timeoutMs);
  return { ...result, argv: target.argv };
}

/** 从命令输出提炼一句中文原因（优先错误关键字行） */
function describeRun(run: CaptureResult): string {
  if (run.spawnError) return run.spawnError;
  const lines = [...splitLines(run.stderr), ...splitLines(run.stdout)];
  const keyed = lines.filter((line) => /失败|错误|无法|不存在|超时|占用|另一个操作|error/i.test(line));
  const picked = (keyed.length ? keyed : lines).slice(-4).join(' | ');
  const text = picked || (run.timedOut ? '命令超时未返回' : `退出码 ${run.code === null ? '未知' : String(run.code)}`);
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

/* ------------------------------------------------------------------ 运行态与日志 */

interface LocalRuntimeState {
  /** 本次星巢后端会话里是否由星巢发起过启动（控制台仍是真正 owner） */
  owned: boolean;
  startedAt?: number;
  startElapsedMs?: number;
  /** 启动成功时记录的监听 PID（控制台 status 表格不含 pid 时兜底） */
  pid?: number;
  lastError?: string;
  /** 最近操作日志（status.logTail 用） */
  recent: string[];
}

const runtimes: Record<LocalModelId, LocalRuntimeState> = {
  qwen27b: { owned: false, recent: [] },
  swift15: { owned: false, recent: [] },
};

function runtimeOf(id: LocalModelId): LocalRuntimeState {
  return runtimes[id];
}

/** 星巢自己的操作日志文件（data/engines/logs/local-<id>.log） */
function localLogFile(spec: LocalModelSpec): string {
  ensureEngineDirs();
  return path.join(ENGINE_LOGS_DIR, `local-${spec.id}.log`);
}

/** 追加操作日志：内存环形缓冲 + 落盘（单文件超过 2MB 时轮转为 .1） */
function appendRawLog(spec: LocalModelSpec, lines: string[]): void {
  if (!lines.length) return;
  const rt = runtimeOf(spec.id);
  pushRecent(rt.recent, lines, RECENT_LOG_LINES);
  try {
    ensureEngineDirs();
    const file = localLogFile(spec);
    try {
      if (fs.statSync(file).size > 2 * 1024 * 1024) {
        try {
          fs.unlinkSync(`${file}.1`);
        } catch {
          /* 旧轮转文件不存在 */
        }
        fs.renameSync(file, `${file}.1`);
      }
    } catch {
      /* 文件还不存在 */
    }
    fs.appendFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  } catch {
    /* 日志写失败不影响主流程 */
  }
}

function appendSystemLog(spec: LocalModelSpec, text: string): void {
  appendRawLog(spec, [`[星巢] ${text}`]);
}

function appendRunOutput(spec: LocalModelSpec, run: CaptureResult, label: string): void {
  appendSystemLog(spec, `${label} → 退出码 ${run.code === null ? '未知' : String(run.code)}，耗时 ${run.ms}ms${run.timedOut ? '（超时）' : ''}。`);
  const lines = [...splitLines(run.stdout), ...splitLines(run.stderr)];
  if (lines.length) appendRawLog(spec, lines.slice(-40));
  else if (run.spawnError) appendSystemLog(spec, `命令无法执行：${run.spawnError}`);
}

/* ------------------------------------------------------------------ 控制台注册表（models.json） */

interface ConsoleModelEntry {
  id: string;
  label?: string;
  sub?: string;
  driver?: string;
  host?: string;
  port?: number;
  modelId?: string;
  contextTokens?: number;
  residentVramGb?: number;
  projectRoot?: string;
  enabled?: boolean;
  driverConfig?: Record<string, unknown>;
}

const consoleModelsCache = new Map<string, { at: number; models: ConsoleModelEntry[] }>();

function readConsoleModels(ctlPath: string): ConsoleModelEntry[] {
  const root = consoleRootOf(ctlPath);
  const cached = consoleModelsCache.get(root);
  if (cached && now() - cached.at < 30_000) return cached.models;
  const models: ConsoleModelEntry[] = [];
  try {
    const file = path.join(root, 'config', 'models.json');
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text) as unknown;
    const list = isRecord(parsed) && Array.isArray(parsed.models) ? parsed.models : Array.isArray(parsed) ? parsed : [];
    for (const item of list) {
      if (!isRecord(item)) continue;
      const id = toStringValue(item.id);
      if (!id) continue;
      models.push({
        id,
        label: toStringValue(item.label),
        sub: toStringValue(item.sub),
        driver: toStringValue(item.driver),
        host: toStringValue(item.host),
        port: toInt(item.port),
        modelId: toStringValue(item.modelId),
        contextTokens: toInt(item.contextTokens),
        residentVramGb: toFloat(item.residentVramGb),
        projectRoot: toStringValue(item.projectRoot),
        enabled: item.enabled === undefined ? true : toBool(item.enabled),
        driverConfig: isRecord(item.driverConfig) ? item.driverConfig : undefined,
      });
    }
  } catch {
    /* 控制台不在 / models.json 不可读：使用内置兜底值 */
  }
  consoleModelsCache.set(root, { at: now(), models });
  return models;
}

function consoleModelOf(spec: LocalModelSpec, ctlPath: string): ConsoleModelEntry | undefined {
  return readConsoleModels(ctlPath).find((model) => model.id === spec.consoleId);
}

/** 展开 %ENV% 形式的路径（控制台配置里常见） */
function expandEnvPath(raw: string): string {
  return String(raw ?? '').replace(/%([^%]+)%/g, (whole, name: string) => {
    const value = process.env[name] ?? process.env[name.toUpperCase()] ?? process.env[name.toLowerCase()];
    return value ?? whole;
  });
}

/* ------------------------------------------------------------------ 控制台 status 解析 */

interface ConsoleModelState {
  id: string;
  label?: string;
  port?: number;
  baseUrl?: string;
  up: boolean;
  portOpen: boolean;
  loaded: boolean;
  modelIds: string[];
  pids: number[];
  mainPid?: number;
  maxContext?: number;
  context?: number;
  rssBytes?: number;
  uptimeSec?: number;
  vramGb?: number;
  error?: string;
}

interface ConsoleStatusResult {
  ok: boolean;
  source: 'json' | 'table' | 'none';
  models: ConsoleModelState[];
  error?: string;
  note?: string;
  rawTail: string[];
}

function normalizeConsoleState(raw: unknown): ConsoleModelState | null {
  if (!isRecord(raw)) return null;
  const id = toStringValue(pickField(raw, ['Id', 'id']));
  if (!id) return null;
  const pids = toNumberArray(pickField(raw, ['Pids', 'pids']));
  const mainPid = toInt(pickField(raw, ['MainPid', 'mainPid'])) ?? pids[0];
  return {
    id,
    label: toStringValue(pickField(raw, ['Label', 'label'])),
    port: toInt(pickField(raw, ['Port', 'port'])),
    baseUrl: toStringValue(pickField(raw, ['BaseUrl', 'baseUrl'])),
    up: toBool(pickField(raw, ['Up', 'up'])),
    portOpen: toBool(pickField(raw, ['PortOpen', 'portOpen'])),
    loaded: toBool(pickField(raw, ['Loaded', 'loaded'])),
    modelIds: toStringArray(pickField(raw, ['ModelIds', 'modelIds'])),
    pids,
    mainPid,
    maxContext: toInt(pickField(raw, ['MaxContext', 'maxContext'])),
    context: toInt(pickField(raw, ['Context', 'context'])),
    rssBytes: toInt(pickField(raw, ['RssBytes', 'rssBytes'])),
    uptimeSec: toInt(pickField(raw, ['UptimeSec', 'uptimeSec'])),
    vramGb: toFloat(pickField(raw, ['VramGb', 'vramGb'])),
    error: toStringValue(pickField(raw, ['Error', 'error'])),
  };
}

/** 解析 `status -Json` 的 JSON（单个对象或数组都兼容；前后有杂讯也能抠出来） */
function parseStatusJson(text: string): ConsoleModelState[] | null {
  const trimmed = String(text ?? '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) return null;
  const start = trimmed.search(/[[{]/);
  if (start < 0) return null;
  const body = trimmed.slice(start);
  const end = Math.max(body.lastIndexOf(']'), body.lastIndexOf('}'));
  if (end < 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(0, end + 1));
  } catch {
    return null;
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const states = list.map(normalizeConsoleState).filter((item): item is ConsoleModelState => Boolean(item));
  return states.length ? states : null;
}

/**
 * 解析人读 status 表格（控制台 v1.7.1 的实际输出）：
 *   `  ○ qwen38-27b-vllm    Qwen3.8-27B MXFP4          :8000  ctx 192K    —`
 *   `  ● strata-swift-15    Swift-1.5 IQ3_XXS          :8080  ctx 256K    swift-1.5-iq3_xxs`
 * 只提取 id / 端口 / 是否 Up / 模型 id 列表；pid 由 netstat 兜底。
 */
function parseStatusTable(text: string): ConsoleModelState[] {
  const states: ConsoleModelState[] = [];
  const linePattern = /^\s*([●○])\s+(\S+)\s+.*?:(\d+)\s+ctx\s+(\S+)(?:\s{2,}(.+?))?\s*$/;
  for (const line of splitLines(text)) {
    const match = line.match(linePattern);
    if (!match) continue;
    const up = match[1] === '●';
    const port = Number(match[3]);
    const tail = (match[5] ?? '').trim();
    const modelIds = !tail || /^[—–-]+$/.test(tail) ? [] : tail.split(/[,，]\s*/).map((item) => item.trim()).filter(Boolean);
    states.push({
      id: match[2],
      port: Number.isInteger(port) && port > 0 ? port : undefined,
      up,
      portOpen: up,
      loaded: up,
      modelIds,
      pids: [],
    });
  }
  return states;
}

let consoleStatusCache: { at: number; result: ConsoleStatusResult } | null = null;

async function runConsoleStatus(): Promise<ConsoleStatusResult> {
  const ctlPath = resolveModelCtlPath();
  if (!isFileSafe(ctlPath)) {
    return { ok: false, source: 'none', models: [], error: modelCtlMissingMessage(ctlPath), rawTail: [] };
  }
  // 1) 首选需求约定的 `status --json`。控制台 v1.7.1 会忽略 --json 并输出人读表格，
  //    此时同一份输出可以直接解析（省掉一次 PowerShell 冷启动）。
  const first = await runModelctl(['status', '--json'], MODELCTL_STATUS_TIMEOUT_MS);
  const jsonFromFirst = parseStatusJson(first.stdout);
  if (jsonFromFirst) {
    return { ok: true, source: 'json', models: jsonFromFirst, rawTail: splitLines(first.stdout).slice(-20) };
  }
  const tableFromFirst = parseStatusTable(first.stdout);
  if (tableFromFirst.length) {
    return {
      ok: true,
      source: 'table',
      models: tableFromFirst,
      rawTail: splitLines(first.stdout).slice(-20),
      note: '控制台 v1.7.1 的 status --json 实际输出人读表格（入口脚本把 JSON 管道输出收进了返回值），已自动回退解析表格。',
    };
  }
  // 2) 控制台内部实际支持的 `-Json`（未来版本可能修好入口脚本）
  const second = await runModelctl(['status', '-Json'], MODELCTL_STATUS_TIMEOUT_MS);
  const jsonFromSecond = parseStatusJson(second.stdout);
  if (jsonFromSecond) {
    return { ok: true, source: 'json', models: jsonFromSecond, rawTail: splitLines(second.stdout).slice(-20) };
  }
  // 3) 纯 status（再兜底一次表格解析）
  const third = await runModelctl(['status'], MODELCTL_STATUS_TIMEOUT_MS);
  const tableFromThird = parseStatusTable(third.stdout);
  if (tableFromThird.length) {
    return { ok: true, source: 'table', models: tableFromThird, rawTail: splitLines(third.stdout).slice(-20) };
  }
  const jsonFromThird = parseStatusJson(third.stdout);
  if (jsonFromThird) {
    return { ok: true, source: 'json', models: jsonFromThird, rawTail: splitLines(third.stdout).slice(-20) };
  }
  return {
    ok: false,
    source: 'none',
    models: [],
    error: `读取控制台状态失败：${describeRun(first.ok ? second : first)}`,
    rawTail: splitLines(third.stdout || second.stdout || first.stdout).slice(-20),
  };
}

async function readConsoleStatus(opts: { force?: boolean } = {}): Promise<ConsoleStatusResult> {
  if (!opts.force && consoleStatusCache && now() - consoleStatusCache.at < MODELCTL_STATUS_CACHE_TTL_MS) {
    return consoleStatusCache.result;
  }
  const result = await runConsoleStatus();
  consoleStatusCache = { at: now(), result };
  return result;
}

function cachedConsoleStatus(): ConsoleStatusResult | null {
  if (!consoleStatusCache) return null;
  return now() - consoleStatusCache.at < MODELCTL_STATUS_CACHE_TTL_MS ? consoleStatusCache.result : null;
}

/* ------------------------------------------------------------------ HTTP 探测（/health + /v1/models） */

/** 引擎配置里的地址 → 生效的 OpenAI 兼容地址（默认 http://127.0.0.1:8000/v1 等） */
export function resolveLocalBaseUrl(id: LocalModelId): string {
  const spec = SPECS[id];
  const config = getEngineConfig();
  const raw = spec.configUrlKey === 'qwenBaseUrl' ? config.qwenBaseUrl : config.swiftBaseUrl;
  const normalized = raw ? normalizeBaseUrl(raw) : undefined;
  return normalized ?? spec.defaultBaseUrl;
}

function portOfBaseUrl(baseUrl: string, fallback: number): number {
  try {
    const url = new URL(baseUrl);
    const port = Number(url.port);
    if (Number.isInteger(port) && port > 0) return port;
    return url.protocol === 'https:' ? 443 : 80;
  } catch {
    return fallback;
  }
}

function originOfBaseUrl(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    return `${url.protocol}//${url.host}`;
  } catch {
    return baseUrl.replace(/\/v1\/?$/i, '');
  }
}

interface LocalProbe {
  port: number;
  portOpen: boolean;
  /** /v1/models 或 /health 至少有一个正常响应 */
  httpOk: boolean;
  healthOk: boolean;
  models: string[];
  maxContext?: number;
  detail?: string;
  ms: number;
}

async function fetchJsonSafe(
  url: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status?: number; json?: unknown; error?: string }> {
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(Math.max(300, timeoutMs)),
    });
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    const json = await res.json().catch(() => undefined);
    return { ok: true, status: res.status, json };
  } catch (err) {
    return { ok: false, error: errorMessage(err).slice(0, 200) };
  }
}

const probeCache = new Map<string, { at: number; probe: LocalProbe }>();

/** 启动/停止后让该模型的 HTTP 探测缓存与控制台状态缓存失效（否则状态会短暂显示旧值） */
function invalidateLocalProbe(spec: LocalModelSpec): void {
  try {
    probeCache.delete(`${spec.id}|${resolveLocalBaseUrl(spec.id)}`);
  } catch {
    /* 地址解析失败时忽略 */
  }
}

async function probeLocalBackend(spec: LocalModelSpec, baseUrl: string, force = false): Promise<LocalProbe> {
  const key = `${spec.id}|${baseUrl}`;
  const cached = probeCache.get(key);
  if (!force && cached && now() - cached.at < LOCAL_PROBE_CACHE_TTL_MS) return cached.probe;

  const startedAt = now();
  const port = portOfBaseUrl(baseUrl, spec.defaultPort);
  const portOpen = await isPortListening(port, 800);
  if (!portOpen) {
    const probe: LocalProbe = { port, portOpen: false, httpOk: false, healthOk: false, models: [], ms: now() - startedAt };
    probeCache.set(key, { at: now(), probe });
    return probe;
  }

  const origin = originOfBaseUrl(baseUrl);
  const [health, models] = await Promise.all([
    fetchJsonSafe(`${origin}${spec.healthPath}`, 2_500),
    fetchJsonSafe(`${baseUrl.replace(/\/+$/, '')}/models`, 2_500),
  ]);

  let modelIds: string[] = [];
  let maxContext: number | undefined;
  if (models.ok && isRecord(models.json)) {
    const data = Array.isArray(models.json.data) ? models.json.data : [];
    modelIds = data
      .map((item) => (isRecord(item) ? toStringValue(item.id) : undefined))
      .filter((item): item is string => Boolean(item));
    for (const item of data) {
      if (!isRecord(item)) continue;
      const len = toInt(item.max_model_len ?? item.max_context);
      if (len && len > (maxContext ?? 0)) maxContext = len;
    }
  }
  if (health.ok && isRecord(health.json)) {
    const ctx = toInt(health.json.max_context ?? health.json.max_model_len);
    if (ctx && ctx > (maxContext ?? 0)) maxContext = ctx;
  }
  const httpOk = models.ok || health.ok;
  const detail = httpOk
    ? undefined
    : `端口 ${port} 已监听，但 /v1/models 与 /health 均未正常响应（可能仍在加载权重）`;
  const probe: LocalProbe = {
    port,
    portOpen,
    httpOk,
    healthOk: health.ok,
    models: modelIds,
    maxContext,
    detail,
    ms: now() - startedAt,
  };
  probeCache.set(key, { at: now(), probe });
  return probe;
}

/* ------------------------------------------------------------------ 厂商自动接入 */

interface ProviderSyncInfo {
  id: string;
  created: boolean;
  updated: boolean;
}

/**
 * 启动成功后自动 upsert openai 兼容厂商（qwen-local / swift-local）：
 * - 不存在则创建（enabled=true、baseUrl、模型与上下文）；
 * - 已存在则只同步 kind/baseUrl/enabled 与目标模型的能力/上下文，
 *   保留用户自定义内容（apiKey、headers、name、note、其它模型等）。
 */
function syncLocalProvider(spec: LocalModelSpec, baseUrl: string): ProviderSyncInfo {
  const modelDef: ModelDef = {
    id: spec.modelId,
    label: spec.providerModelLabel,
    capabilities: [...spec.capabilities],
    contextWindow: spec.contextWindow,
  };
  try {
    const existing = getProvider(spec.providerId);
    if (!existing) {
      upsertProvider({
        id: spec.providerId,
        name: spec.providerName,
        kind: 'openai',
        baseUrl,
        enabled: true,
        models: [modelDef],
        note: '本地模型启动后由星巢引擎工作台自动接入（OpenAI 兼容，无需 API Key）。',
      });
      return { id: spec.providerId, created: true, updated: false };
    }
    const models: ModelDef[] = Array.isArray(existing.models) ? existing.models.map((item) => ({ ...item })) : [];
    const index = models.findIndex((item) => item.id === modelDef.id);
    let modelsChanged = false;
    if (index >= 0) {
      const current = models[index];
      const capabilities = [...new Set([...(current.capabilities ?? []), ...modelDef.capabilities])];
      const merged: ModelDef = { ...modelDef, ...current, capabilities, contextWindow: modelDef.contextWindow };
      if (JSON.stringify(merged) !== JSON.stringify(current)) {
        models[index] = merged;
        modelsChanged = true;
      }
    } else {
      models.push(modelDef);
      modelsChanged = true;
    }
    const providerChanged =
      existing.kind !== 'openai' || existing.baseUrl !== baseUrl || !existing.enabled || modelsChanged;
    if (!providerChanged) return { id: spec.providerId, created: false, updated: false };
    upsertProvider({ ...existing, kind: 'openai', baseUrl, enabled: true, models });
    return { id: spec.providerId, created: false, updated: true };
  } catch (err) {
    appendSystemLog(spec, `自动接入厂商 ${spec.providerId} 失败：${errorMessage(err)}（不影响模型运行，可在设置中心手动添加）。`);
    return { id: spec.providerId, created: false, updated: false };
  }
}

/* ------------------------------------------------------------------ 状态 */

function buildLogTail(spec: LocalModelSpec, extra: string[]): string[] {
  const rt = runtimeOf(spec.id);
  const merged = [...rt.recent.slice(-(STATUS_TAIL_LINES - extra.length)), ...extra];
  return merged.slice(-STATUS_TAIL_LINES);
}

/**
 * GET /api/engines/{qwen27b|swift15}/status
 * - 优先 `modelctl status --json`（解析 running/端口/进程），并用 /health、/v1/models 交叉验证；
 * - refresh=false（GET /api/engines 快照用）只做轻量 HTTP 探测，不启动 PowerShell。
 */
export async function getLocalModelStatus(
  engineId: LocalModelId,
  opts: { refresh?: boolean } = {},
): Promise<LocalModelStatusExtra> {
  const spec = SPECS[engineId];
  const rt = runtimeOf(engineId);
  const refresh = Boolean(opts.refresh);
  const ctlPath = resolveModelCtlPath();
  const ctlExists = isFileSafe(ctlPath);
  const consoleModel = ctlExists ? consoleModelOf(spec, ctlPath) : undefined;
  const baseUrl = resolveLocalBaseUrl(engineId);
  const port = portOfBaseUrl(baseUrl, consoleModel?.port ?? spec.defaultPort);
  const contextTokens = consoleModel?.contextTokens ?? spec.defaultContextTokens;
  const vramGb = consoleModel?.residentVramGb ?? spec.defaultVramGb;

  const consoleStatus = ctlExists ? (refresh ? await readConsoleStatus({ force: true }) : cachedConsoleStatus()) : null;
  const consoleState =
    consoleStatus && consoleStatus.ok ? consoleStatus.models.find((item) => item.id === spec.consoleId) : undefined;
  const probe = await probeLocalBackend(spec, baseUrl, refresh);

  let running = probe.httpOk || Boolean(consoleState?.up);
  let lastError = rt.lastError;
  const notes: string[] = [];

  if (!ctlExists) lastError = modelCtlMissingMessage(ctlPath);
  else if (consoleStatus && !consoleStatus.ok) notes.push(`控制台状态不可用：${consoleStatus.error ?? '未知原因'}`);
  else if (refresh && consoleStatus?.ok && !consoleModel) {
    lastError = `控制台 config\\models.json 里没有模型 ${spec.consoleId}（可能被删除或改名），无法启停。`;
  }
  if (refresh && consoleStatus?.source === 'table' && consoleStatus.note) notes.push(consoleStatus.note);
  if (running && consoleState && !consoleState.up && probe.httpOk) {
    notes.push(`HTTP 探测到后端在响应（${baseUrl}），但控制台 status 显示未运行（可能是外部/残留进程）。`);
  }
  if (running && consoleState?.up && !probe.httpOk) {
    notes.push(`控制台报告运行中，但 ${baseUrl} 的 /v1/models 与 /health 均未正常响应（可能仍在加载）。`);
  }
  if (probe.portOpen && !probe.httpOk && probe.detail) notes.push(probe.detail);
  if (probe.httpOk && probe.models.length && !probe.models.includes(spec.modelId)) {
    notes.push(`/v1/models 返回的模型是 ${probe.models.join(', ')}，与注册表 ${spec.modelId} 不一致。`);
  }
  if (consoleState?.up && !consoleState.modelIds.length && probe.httpOk && probe.models.length) {
    notes.push('控制台状态未列出模型 id，已采用 /v1/models 的结果。');
  }
  if (!running) notes.push(`当前没有运行中的 ${spec.title}（控制台命令：modelctl start ${spec.consoleId}）。`);

  let pid = consoleState?.mainPid ?? consoleState?.pids[0];
  if (!pid && running) pid = rt.owned ? rt.pid : undefined;
  if (!pid && running && refresh) {
    pid = (await findListeningPids(port))[0];
  }

  const installed = ctlExists && (consoleStatus?.ok ? Boolean(consoleState) : true);
  const sourceParts: string[] = [];
  if (consoleStatus?.ok) sourceParts.push(consoleStatus.source === 'json' ? 'modelctl' : 'modelctl-table');
  if (probe.portOpen || probe.httpOk) sourceParts.push('http');
  const statusSource = sourceParts.length ? sourceParts.join('+') : installed ? 'http' : 'unavailable';

  const status: LocalModelStatusExtra = {
    id: spec.id,
    title: spec.title,
    installed,
    running,
    pid,
    port,
    baseUrl,
    path: consoleModel?.projectRoot ?? (ctlExists ? consoleRootOf(ctlPath) : undefined),
    startedAt: rt.owned && running ? rt.startedAt : undefined,
    lastError,
    logTail: buildLogTail(spec, notes),
    owned: Boolean(rt.owned && running),
    contextTokens,
    vramGb,
    consoleId: spec.consoleId,
    modelId: consoleModel?.modelId ?? spec.modelId,
    driver: consoleModel?.driver ?? spec.driver,
    maxContext: probe.maxContext ?? consoleState?.maxContext,
    models: probe.models.length ? probe.models : (consoleState?.modelIds ?? []),
    gpuResident: running,
    statusSource,
    startedByStarNest: Boolean(rt.owned && running),
    startElapsedMs: rt.startElapsedMs,
    consoleOk: Boolean(consoleStatus?.ok && consoleState),
  };
  return status;
}

/* ------------------------------------------------------------------ 单卡互斥 */

let gpuLock: Promise<unknown> = Promise.resolve();

function withGpuLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = gpuLock.then(() => fn(), () => fn());
  gpuLock = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function otherSpec(spec: LocalModelSpec): LocalModelSpec {
  return spec.id === 'qwen27b' ? SPECS.swift15 : SPECS.qwen27b;
}

async function waitPortReleased(port: number, timeoutMs: number): Promise<boolean> {
  const startedAt = now();
  while (now() - startedAt < timeoutMs) {
    if (!(await isPortListening(port, 600))) return true;
    await sleep(500);
  }
  return !(await isPortListening(port, 600));
}

/* ------------------------------------------------------------------ 启动 */

/**
 * POST /api/engines/{qwen27b|swift15}/start
 * 流程：检查控制台 → 若 ComfyUI 在跑先 force stop → 若另一个本地模型在跑先停 → modelctl start -NoWait
 *      → 最多 180 秒轮询 /health 与 /v1/models → 成功后自动同步厂商。
 */
export async function startLocalModel(
  engineId: LocalModelId,
  opts: { waitMs?: number } = {},
): Promise<EngineStartPayload> {
  const spec = SPECS[engineId];
  const ctlPath = resolveModelCtlPath();
  if (!isFileSafe(ctlPath)) {
    // 笔记本 / 无控制台场景：端点已经在线就直接接管，只有端点也不在线才报缺控制台
    return adoptExternalEndpoint(spec, resolveLocalBaseUrl(spec.id), ctlPath);
  }
  return withGpuLock(() => startLocalModelUnlocked(spec, opts));
}

/**
 * 控制台缺失时的接管路径（笔记本 / Ollama / LM Studio / KVMem 等外部后端）：
 * - 端点 `/v1/models` 或 `/health` 在线 → 认为模型已在运行，同步 OpenAI 厂商后幂等返回（不拉起、不拥有进程）；
 * - 端点也不在线 → 抛 409 中文原因 + 无控制台的操作指引。
 */
async function adoptExternalEndpoint(
  spec: LocalModelSpec,
  baseUrl: string,
  ctlPath: string,
): Promise<EngineStartPayload> {
  const startedAt = now();
  const rt = runtimeOf(spec.id);
  const probe = await probeLocalBackend(spec, baseUrl, true);
  if (!probe.httpOk) throw new EngineError(modelCtlMissingMessage(ctlPath), 409, NO_CONSOLE_HINT);
  const provider = syncLocalProvider(spec, baseUrl);
  rt.owned = false;
  rt.lastError = undefined;
  appendSystemLog(
    spec,
    `未找到本地模型控制台，但检测到外部 OpenAI 兼容端点在线：${baseUrl}（未使用控制台，进程由外部管理）。已接管并同步厂商 ${provider.id}。`,
  );
  const status = await getLocalModelStatus(spec.id, { refresh: false });
  return {
    ok: true,
    status,
    already: true,
    stopped: [],
    elapsedMs: now() - startedAt,
    provider: { id: provider.id, created: provider.created, updated: provider.updated },
    hint: `已接入外部端点：${spec.title}（${baseUrl}）${probe.models.length ? ` · ${probe.models.join(', ')}` : ''}。该进程不由星巢启动/停止。`,
  };
}

async function startLocalModelUnlocked(
  spec: LocalModelSpec,
  opts: { waitMs?: number } = {},
): Promise<EngineStartPayload> {
  const startedAt = now();
  const rt = runtimeOf(spec.id);
  const baseUrl = resolveLocalBaseUrl(spec.id);
  const stopped: string[] = [];
  rt.lastError = undefined;
  appendSystemLog(spec, `收到启动请求：控制台模型 ${spec.consoleId}，OpenAI 端点 ${baseUrl}。`);

  const before = await probeLocalBackend(spec, baseUrl, true);
  if (before.httpOk) {
    appendSystemLog(spec, '后端已在运行，本次启动按幂等处理（不会重复拉起进程）。');
    const provider = syncLocalProvider(spec, baseUrl);
    const status = await getLocalModelStatus(spec.id, { refresh: false });
    return {
      ok: true,
      status,
      already: true,
      stopped: [],
      elapsedMs: now() - startedAt,
      provider: { id: provider.id, created: provider.created, updated: provider.updated },
      hint: `已在运行：${spec.title}（${before.models.length ? before.models.join(', ') : spec.modelId}）`,
    };
  }

  // 1) ComfyUI 占用显卡 → 自动 force 停止
  let comfyRunning = false;
  try {
    comfyRunning = (await getComfyStatus({ refresh: true })).running;
  } catch {
    comfyRunning = false;
  }
  assertMemoryForLocalModel(spec, 0);
  if (comfyRunning) {
    appendSystemLog(spec, '检测到 ComfyUI 正在运行并占用显卡，先执行 stop comfyui（force）让出显存。');
    try {
      await stopComfy({ force: true });
      stopped.push('comfyui');
      appendSystemLog(spec, '已停止 ComfyUI，显存开始回收。');
      // 等 ComfyUI 端口真正释放 + 显卡驱动回收显存（Windows 显存计数器会残留，不能只看计数）
      const released = await waitPortReleased(Number(process.env.STARNEST_COMFY_PROBE_PORT ?? 8191), 15_000);
      const gpuCooldownMs = Math.min(60_000, Math.max(4_000, Number(process.env.STARNEST_GPU_COOLDOWN_MS ?? 8_000)));
      appendSystemLog(spec, '已等 ComfyUI 端口释放并冷却 ' + gpuCooldownMs + ' ms，再启动本地模型。');
      await sleep(gpuCooldownMs);
    } catch (err) {
      const message = `启动前停止 ComfyUI 失败：${errorMessage(err)}。请先在引擎工作台手动停止 ComfyUI 后重试。`;
      rt.lastError = message;
      appendSystemLog(spec, message);
      throw new EngineError(message, 409);
    }
  }

  // 2) 另一个本地模型（控制台 singleResident 也会停，但这里显式停一次，日志/返回更明确）
  const other = otherSpec(spec);
  const otherBaseUrl = resolveLocalBaseUrl(other.id);
  const otherProbe = await probeLocalBackend(other, otherBaseUrl, true);
  if (otherProbe.httpOk || otherProbe.portOpen) {
    appendSystemLog(spec, `检测到 ${other.title} 占用显卡（${otherBaseUrl}），先通过控制台停止它。`);
    const stopRun = await runModelctl(['stop', other.consoleId], MODELCTL_STOP_TIMEOUT_MS);
    appendRunOutput(spec, stopRun, `modelctl stop ${other.consoleId}`);
    if (stopRun.ok) {
      stopped.push(other.id);
      invalidateLocalProbe(other);
      consoleStatusCache = null;
      appendSystemLog(spec, `已停止 ${other.title}。`);
    } else {
      appendSystemLog(spec, `停止 ${other.title} 未成功（${describeRun(stopRun)}），继续尝试启动，控制台会做单卡互斥。`);
    }
    await sleep(1_500);
  }

  // 3) 发起启动（-NoWait：只拉起，就绪由下面轮询判断）
  appendSystemLog(spec, `执行 modelctl start ${spec.consoleId} -NoWait …`);
  const startRun = await runModelctl(['start', spec.consoleId, '-NoWait'], MODELCTL_ACTION_TIMEOUT_MS);
  appendRunOutput(spec, startRun, `modelctl start ${spec.consoleId}`);
  if (!startRun.ok) {
    const reason = `启动命令失败（modelctl 退出码 ${startRun.code === null ? '未知' : String(startRun.code)}${startRun.timedOut ? '，命令超时' : ''}）：${describeRun(startRun)}`;
    rt.lastError = reason;
    rt.owned = false;
    rt.pid = undefined;
    appendSystemLog(spec, reason);
    const status = await getLocalModelStatus(spec.id, { refresh: true });
    throw new EngineStartError(reason, status);
  }

  // 4) 异步轮询 /health + /v1/models（最多 180 秒）
  const waitMs = clampInt(opts.waitMs, LOCAL_START_TIMEOUT_MS, 5_000, LOCAL_START_TIMEOUT_MS);
  const pollStartedAt = now();
  let probe = before;
  let lastDetail = '';
  while (now() - pollStartedAt < waitMs) {
    probe = await probeLocalBackend(spec, baseUrl, true);
    if (probe.httpOk) break;
    if (probe.detail) lastDetail = probe.detail;
    await sleep(1_500);
  }
  const elapsedMs = now() - startedAt;
  if (!probe.httpOk) {
    const consoleStatus = await readConsoleStatus({ force: true });
    const consoleState = consoleStatus.ok ? consoleStatus.models.find((item) => item.id === spec.consoleId) : undefined;
    const stillLoading = Boolean(consoleState?.up || consoleState?.portOpen || probe.portOpen);
    const reason = stillLoading
      ? `启动超时：${Math.round(waitMs / 1000)} 秒内 ${baseUrl} 的 /v1/models 仍未就绪，但后端进程/端口仍在（可能仍在加载权重）。可稍后用 GET /api/engines/${spec.id}/status?refresh=1 查看。`
      : `启动失败：${Math.round(waitMs / 1000)} 秒内未检测到后端就绪${lastDetail ? `（最后探测：${lastDetail}）` : ''}。请用 GET /api/engines/${spec.id}/logs 查看控制台与容器日志。`;
    rt.lastError = reason;
    rt.owned = false;
    rt.pid = undefined;
    appendSystemLog(spec, reason);
    const status = await getLocalModelStatus(spec.id, { refresh: true });
    throw new EngineStartError(reason, status);
  }

  rt.owned = true;
  rt.startedAt = startedAt;
  rt.startElapsedMs = elapsedMs;
  rt.lastError = undefined;
  const port = portOfBaseUrl(baseUrl, spec.defaultPort);
  rt.pid = (await findListeningPids(port))[0];
  appendSystemLog(
    spec,
    `后端已就绪：${spec.modelId} @ ${baseUrl}，用时 ${(elapsedMs / 1000).toFixed(1)} 秒${rt.pid ? `（pid ${rt.pid}）` : ''}${probe.models.length ? `（/v1/models: ${probe.models.join(', ')}）` : ''}。`,
  );
  const provider = syncLocalProvider(spec, baseUrl);
  appendSystemLog(
    spec,
    provider.created
      ? `已自动接入厂商 ${provider.id}（openai 兼容，enabled=true）。`
      : provider.updated
        ? `已同步厂商 ${provider.id}（baseUrl / enabled / 模型能力）。`
        : `厂商 ${provider.id} 已是最新，无需改动。`,
  );
  const status = await getLocalModelStatus(spec.id, { refresh: false });
  return {
    ok: true,
    status,
    stopped,
    elapsedMs,
    provider: { id: provider.id, created: provider.created, updated: provider.updated },
    hint: `启动耗时 ${(elapsedMs / 1000).toFixed(1)} 秒${stopped.length ? `，已先停止 ${stopped.join('、')}` : ''}`,
  };
}

/* ------------------------------------------------------------------ 停止 */

/** POST /api/engines/{qwen27b|swift15}/stop（幂等；通过 modelctl stop，不 taskkill 控制台进程） */
export async function stopLocalModel(engineId: LocalModelId): Promise<EngineStopResult> {
  const spec = SPECS[engineId];
  const ctlPath = resolveModelCtlPath();
  if (!isFileSafe(ctlPath)) {
    const startedAt = now();
    const baseUrl = resolveLocalBaseUrl(spec.id);
    const probe = await probeLocalBackend(spec, baseUrl, true);
    const rt = runtimeOf(spec.id);
    if (!probe.portOpen) {
      // 没有控制台 + 端口没起 = 本来就没在跑，幂等成功（笔记本首次使用时的常态）
      rt.owned = false;
      rt.startedAt = undefined;
      rt.pid = undefined;
      rt.startElapsedMs = undefined;
      rt.lastError = undefined;
      invalidateLocalProbe(spec);
      appendSystemLog(spec, '未检测到本地模型控制台，且端点端口未监听，本次停止按幂等处理。');
      const status = await getLocalModelStatus(spec.id, { refresh: false });
      return {
        ok: true,
        status,
        elapsedMs: now() - startedAt,
        stopped: [],
        output: ['没有本地模型控制台；端点端口未监听，无需停止。'],
      };
    }
    throw new EngineError(
      `本地模型端点仍在监听（${baseUrl}），但本机没有星巢本地模型控制台，星巢无法代你停止该进程。请在启动它的地方（Ollama 托盘 / 终端 / KVMem 控制台）手动停止。`,
      409,
      NO_CONSOLE_HINT,
    );
  }
  return withGpuLock(() => stopLocalModelUnlocked(spec));
}

async function stopLocalModelUnlocked(spec: LocalModelSpec): Promise<EngineStopResult> {
  const startedAt = now();
  const rt = runtimeOf(spec.id);
  const baseUrl = resolveLocalBaseUrl(spec.id);
  const probe = await probeLocalBackend(spec, baseUrl, true);
  if (!probe.portOpen) {
    rt.owned = false;
    rt.startedAt = undefined;
    rt.pid = undefined;
    rt.lastError = undefined;
    appendSystemLog(spec, '端口未监听，本次停止按幂等处理（无需调用控制台）。');
    const status = await getLocalModelStatus(spec.id, { refresh: false });
    return { ok: true, status, elapsedMs: now() - startedAt, stopped: [] };
  }

  appendSystemLog(spec, `执行 modelctl stop ${spec.consoleId} …（控制台最多等 45 秒释放）`);
  const run = await runModelctl(['stop', spec.consoleId], MODELCTL_STOP_TIMEOUT_MS);
  appendRunOutput(spec, run, `modelctl stop ${spec.consoleId}`);
  const keyLines = [...splitLines(run.stdout), ...splitLines(run.stderr)].filter(Boolean).slice(-8);

  if (!run.ok) {
    const after = await probeLocalBackend(spec, baseUrl, true);
    if (after.portOpen) {
      const reason = `停止 ${spec.title} 失败（modelctl 退出码 ${run.code === null ? '未知' : String(run.code)}）：${describeRun(run)}`;
      rt.lastError = reason;
      appendSystemLog(spec, reason);
      throw new EngineError(reason, 500);
    }
    appendSystemLog(spec, `modelctl 返回非零，但端口已释放，按停止成功处理：${describeRun(run)}`);
  }

  const port = portOfBaseUrl(baseUrl, spec.defaultPort);
  const released = await waitPortReleased(port, 20_000);
  // 停止后清掉探测/控制台缓存，避免紧接着的 status 仍显示「运行中」
  invalidateLocalProbe(spec);
  consoleStatusCache = null;
  rt.owned = false;
  rt.startedAt = undefined;
  rt.pid = undefined;
  rt.startElapsedMs = undefined;
  rt.lastError = undefined;
  appendSystemLog(
    spec,
    released
      ? `已停止 ${spec.title}（端口 ${port} 已释放）。`
      : `已执行停止命令，但端口 ${port} 仍在监听（可能还在释放，请稍后刷新状态）。`,
  );
  const status = await getLocalModelStatus(spec.id, { refresh: false });
  return {
    ok: true,
    status,
    elapsedMs: now() - startedAt,
    ...(keyLines.length ? { output: keyLines } : {}),
  };
}

/* ------------------------------------------------------------------ 切换 */

/** POST /api/engines/{qwen27b|swift15}/switch：先停 ComfyUI（force）与另一个本地模型，再启动目标 */
export async function switchLocalModel(
  engineId: LocalModelId,
  opts: { waitMs?: number } = {},
): Promise<EngineStartPayload> {
  const spec = SPECS[engineId];
  const ctlPath = resolveModelCtlPath();
  if (!isFileSafe(ctlPath)) {
    // 无控制台时没有「切换」可言：能接管就接管，接管不了由 startLocalModel 给出中文原因
    return startLocalModel(engineId, opts);
  }
  return withGpuLock(async () => {
    const stopped: string[] = [];
    appendSystemLog(spec, '收到切换请求：先让出显卡（ComfyUI / 另一个本地模型），再启动目标模型。');

    let comfyRunning = false;
    try {
      comfyRunning = (await getComfyStatus({ refresh: true })).running;
    } catch {
      comfyRunning = false;
    }
    if (comfyRunning) {
      try {
        await stopComfy({ force: true });
        stopped.push('comfyui');
        appendSystemLog(spec, '已停止 ComfyUI（force），显存开始回收。');
        await sleep(1_200);
      } catch (err) {
        throw new EngineError(`切换失败：停止 ComfyUI 时出错：${errorMessage(err)}`, 409);
      }
    }

    const other = otherSpec(spec);
    const otherBaseUrl = resolveLocalBaseUrl(other.id);
    const otherProbe = await probeLocalBackend(other, otherBaseUrl, true);
    if (otherProbe.httpOk || otherProbe.portOpen) {
      appendSystemLog(spec, `切换前先停止 ${other.title}（${otherBaseUrl}）。`);
      const run = await runModelctl(['stop', other.consoleId], MODELCTL_STOP_TIMEOUT_MS);
      appendRunOutput(spec, run, `modelctl stop ${other.consoleId}`);
      if (run.ok) {
        stopped.push(other.id);
        invalidateLocalProbe(other);
        consoleStatusCache = null;
        await sleep(1_200);
      } else {
        appendSystemLog(spec, `停止 ${other.title} 未成功（${describeRun(run)}），继续启动，控制台 start 会做单卡互斥。`);
      }
    }

    const payload = await startLocalModelUnlocked(spec, opts);
    const merged = [...new Set([...stopped, ...(payload.stopped ?? [])])];
    return { ...payload, stopped: merged };
  });
}

/* ------------------------------------------------------------------ ComfyUI 冲突守卫 */

/**
 * POST /api/engines/comfyui/start 的互斥守卫：
 * - 本地模型在跑时默认 409（提示先 stop 模型），force=true 时先 modelctl stop 再启动 ComfyUI。
 */
export async function startComfyWithConflict(
  input: EngineStartInput,
  opts: { force?: boolean } = {},
): Promise<EngineStartPayload> {
  return withGpuLock(async () => {
    const running: LocalModelId[] = [];
    for (const id of LOCAL_MODEL_IDS) {
      const spec = SPECS[id];
      const probe = await probeLocalBackend(spec, resolveLocalBaseUrl(id), true);
      if (probe.httpOk || probe.portOpen) running.push(id);
    }
    if (!running.length) return startComfy(input);

    const titles = running.map((id) => SPECS[id].title).join('、');
    if (!opts.force) {
      throw new EngineError(
        `本地大模型 ${titles} 正在运行并占用显卡，ComfyUI 启动会因显存不足失败。请先调用 POST /api/engines/${running[0]}/stop 停止该模型，或在本请求里传 force=true 由星巢先停止模型再启动 ComfyUI。`,
        409,
        '32GB 显存无法同时容纳本地大模型与 ComfyUI（SDXL 约需 7–10GB）。',
      );
    }

    const stopped: string[] = [];
    for (const id of running) {
      const result = await stopLocalModelUnlocked(SPECS[id]);
      if (result.ok) stopped.push(id);
    }
    await sleep(1_500);
    const payload = await startComfy(input);
    return { ...payload, stopped: [...(payload.stopped ?? []), ...stopped] };
  });
}

/* ------------------------------------------------------------------ 冲突快照 */

/** GET /api/engines/conflicts：当前显卡占用方 + 互斥提示（轻量探测，可被前端轮询） */
export async function getEngineConflicts(): Promise<EngineConflicts> {
  const [comfyStatus, qwenStatus, swiftStatus] = await Promise.all([
    getComfyStatus({ refresh: false }).catch(() => null),
    getLocalModelStatus('qwen27b'),
    getLocalModelStatus('swift15'),
  ]);
  const occupants: EngineGpuOccupant[] = [];
  if (comfyStatus?.running) {
    occupants.push({
      id: 'comfyui',
      title: comfyStatus.title || 'ComfyUI',
      running: true,
      port: comfyStatus.port,
      baseUrl: comfyStatus.baseUrl,
    });
  }
  if (qwenStatus.running) {
    occupants.push({
      id: 'qwen27b',
      title: qwenStatus.title,
      running: true,
      port: qwenStatus.port,
      baseUrl: qwenStatus.baseUrl,
      vramGb: qwenStatus.vramGb,
    });
  }
  if (swiftStatus.running) {
    occupants.push({
      id: 'swift15',
      title: swiftStatus.title,
      running: true,
      port: swiftStatus.port,
      baseUrl: swiftStatus.baseUrl,
      vramGb: swiftStatus.vramGb,
    });
  }

  const conflicts: EngineConflictItem[] = [];
  const seen = new Set<string>();
  for (const occupant of occupants) {
    const others = occupants.filter((item) => item.id !== occupant.id);
    if (!others.length) continue;
    if (seen.has(occupant.id)) continue;
    seen.add(occupant.id);
    conflicts.push({
      id: occupant.id,
      title: occupant.title,
      reason: `${occupant.title} 与 ${others.map((item) => item.title).join('、')} 互斥：32GB 显存无法同时常驻，启动另一个前需要先停止当前引擎。`,
    });
  }

  const hints: string[] = [];
  const memSnapshot = memorySnapshot();
  hints.push(`内存：当前空闲 ${memSnapshot.freeGb.toFixed(1)} GB / 共 ${memSnapshot.totalGb.toFixed(1)} GB；启动 Qwen3.8-27B 需 ≥20 GB 空闲，Swift-1.5 需 ≥26 GB（不足会直接拒绝，避免整机 OOM）。`);
  const localRunning = occupants.filter((item) => item.id !== 'comfyui');
  if (!occupants.length) {
    hints.push('显卡空闲：可以直接启动 ComfyUI / Qwen3.8-27B / Swift-1.5 中的任意一个。');
  } else {
    hints.push(`当前占用显卡：${occupants.map((item) => item.title).join('、')}。`);
    if (localRunning.length && !occupants.some((item) => item.id === 'comfyui')) {
      hints.push('启动 ComfyUI 默认会被拒绝（409）：请先调用对应模型的 stop，或传 force=true 让星巢先停止本地模型。');
    }
    if (occupants.some((item) => item.id === 'comfyui') && !localRunning.length) {
      hints.push('启动 Qwen3.8-27B / Swift-1.5 会自动先停止 ComfyUI（force）以回收显存。');
    }
    if (occupants.length > 1) {
      hints.push('检测到多个 GPU 占用方：可能已显存不足或控制台状态不一致，建议先停止不使用的引擎。');
    }
  }
  hints.push('Qwen3.8-27B 与 Swift-1.5 互斥：控制台 start 会先停另一个，两者不会同时常驻。');

  const comfyBusyByLocal = localRunning.length > 0;
  return {
    memory: memSnapshot,
    gpuOwner: occupants.length ? occupants[0].id : null,
    occupants,
    conflicts,
    hints,
    canStart: {
      comfyui: !comfyBusyByLocal,
      qwen27b: true,
      swift15: true,
    },
    checkedAt: now(),
    modelctlInstalled: isFileSafe(resolveModelCtlPath()),
  };
}

/* ------------------------------------------------------------------ 日志 */

/** 只有「真实控制台路径」才尝试 WSL docker / Strata profile 日志（冒烟用的假控制台跳过） */
function looksLikeRealConsole(ctlPath: string): boolean {
  return /R9700_model|控制台/i.test(ctlPath);
}

function wslExePath(): string | undefined {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const candidate = path.join(systemRoot, 'System32', 'wsl.exe');
  return isFileSafe(candidate) ? candidate : undefined;
}

/** Strata 引擎自己的日志路径（控制台 profile 的 log 字段） */
function resolveStrataLogPath(spec: LocalModelSpec, ctlPath: string): string | undefined {
  const consoleModel = consoleModelOf(spec, ctlPath);
  const raw = consoleModel?.driverConfig?.profilePath;
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const profilePath = expandEnvPath(raw.trim());
  try {
    if (!fs.existsSync(profilePath)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(profilePath, 'utf8').replace(/^\uFEFF/, '')) as unknown;
    if (!isRecord(parsed)) return undefined;
    const log = parsed.log;
    if (typeof log === 'string' && log.trim()) return expandEnvPath(log.trim());
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * GET /api/engines/{qwen27b|swift15}/logs?lines=200
 * 汇总：星巢操作日志 + 控制台模型日志 + 控制台总日志 +（Qwen）WSL docker 容器日志 /（Swift）Strata 引擎日志。
 */
export async function getLocalModelLogs(
  engineId: LocalModelId,
  lineCount: number = LOG_DEFAULT_LINES,
): Promise<EngineLogResult> {
  const spec = SPECS[engineId];
  const requested = clampInt(lineCount, LOG_DEFAULT_LINES, 1, LOG_MAX_LINES);
  const ctlPath = resolveModelCtlPath();
  const consoleRoot = consoleRootOf(ctlPath);
  const sources: EngineLogSource[] = [];
  let note: string | undefined;

  const ownFile = localLogFile(spec);
  if (isFileSafe(ownFile)) {
    sources.push({ label: '星巢操作日志', path: ownFile, lines: tailFileLines(ownFile, requested) });
  }

  const modelLog = path.join(consoleRoot, 'logs', `model-${spec.consoleId}.log`);
  if (isFileSafe(modelLog)) {
    sources.push({ label: '控制台模型日志', path: modelLog, lines: tailFileLines(modelLog, requested) });
  }

  if (spec.docker && looksLikeRealConsole(ctlPath)) {
    const wsl = wslExePath();
    const label = `vLLM 容器日志（WSL ${spec.docker.distro} · docker ${spec.docker.container}）`;
    if (!wsl) {
      sources.push({ label, lines: [], note: '未找到 wsl.exe，无法读取容器日志。' });
    } else {
      const run = await runCapture(
        wsl,
        ['-d', spec.docker.distro, '-e', 'docker', 'logs', '--tail', String(requested), spec.docker.container],
        DOCKER_LOGS_TIMEOUT_MS,
      );
      if (run.ok) {
        const lines = splitLines(`${run.stdout}\n${run.stderr}`).slice(-requested);
        sources.push({
          label,
          path: `wsl -d ${spec.docker.distro} -e docker logs --tail ${requested} ${spec.docker.container}`,
          lines,
          ...(lines.length ? {} : { note: '容器当前没有输出。' }),
        });
      } else {
        sources.push({ label, lines: [], note: `无法读取容器日志：${describeRun(run)}` });
      }
    }
  }

  if (spec.id === 'swift15' && looksLikeRealConsole(ctlPath)) {
    const strataLog = resolveStrataLogPath(spec, ctlPath);
    if (strataLog && isFileSafe(strataLog)) {
      sources.push({ label: 'Strata 引擎日志', path: strataLog, lines: tailFileLines(strataLog, requested) });
    }
  }

  // 控制台总日志放最后：模型专属日志（控制台模型日志 / 容器 / Strata）优先作为主来源
  const consoleLog = path.join(consoleRoot, 'logs', 'console.log');
  if (isFileSafe(consoleLog)) {
    sources.push({ label: '控制台总日志', path: consoleLog, lines: tailFileLines(consoleLog, requested) });
  }

  const primary = sources.find((source) => source.lines.length > 0) ?? sources[0];
  const lines = primary?.lines ?? [];
  if (!lines.length && !note) {
    note = `还没有日志：先通过 POST /api/engines/${spec.id}/start 启动一次，控制台与后端日志会写入这里。`;
  }
  let updatedAt = now();
  for (const source of sources) {
    if (!source.path || source.path.includes(' ')) continue;
    try {
      const stat = fs.statSync(source.path);
      if (stat.mtimeMs > updatedAt) updatedAt = stat.mtimeMs;
    } catch {
      /* 命令型来源没有文件 */
    }
  }
  return {
    id: spec.id,
    file: primary?.path ?? null,
    lines,
    count: lines.length,
    updatedAt,
    ...(note ? { note } : {}),
    sources,
  };
}
