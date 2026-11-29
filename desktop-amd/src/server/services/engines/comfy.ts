import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { errorMessage, now, sleep } from '../../utils.ts';
import { listProviders, upsertProvider } from '../../db.ts';
import { getEngineConfig, normalizeArgsInput, parseArgString, validateComfyPort } from './config.ts';
import {
  detectComfyCached,
  findVenvPythons,
  resolveComfyLaunchPaths,
} from './detect.ts';
import {
  chunkToText,
  closeOwnedProcessSync,
  findListeningPids,
  isFileSafe,
  isPortListening,
  isProcessAlive,
  killProcessTree,
  killProcessTreeSync,
  latestEngineLogFile,
  newEngineLogFile,
  probeComfyInterrupt,
  probeComfyStats,
  pushRecent,
  pruneEngineLogs,
  splitOutputLines,
  tailFileLines,
  waitUntil,
} from './proc.ts';
import {
  DEFAULT_COMFY_PORT,
  EXTERNAL_PROBE_THROTTLE_MS,
  INTERRUPT_TIMEOUT_MS,
  LOG_DEFAULT_LINES,
  LOG_MAX_LINES,
  PROBE_TIMEOUT_MS,
  RECENT_LOG_LINES,
  START_TIMEOUT_MS,
  STATUS_TAIL_LINES,
  STOP_TIMEOUT_MS,
  EngineError,
  EngineStartError,
  clampInt,
  type EngineLogResult,
  type EngineStartInput,
  type EngineStartPayload,
  type EngineStatusExtra,
  type EngineStopResult,
} from './types.ts';

/**
 * ComfyUI 本机进程管理（一键启动 / 停止 / 状态 / 日志）。
 *
 * 约定：
 * - 只在「星巢自己 spawn 的进程」上做停止操作；端口上已有的外部 ComfyUI 会被识别并复用
 *   （running=true / owned=false），默认不杀，必须显式 force:true 才走
 *   POST /interrupt → taskkill 的顺序。
 * - 启动命令固定为 `python main.py --listen 127.0.0.1 --port <port> [额外参数]`，
 *   日志写在 `data/engines/logs/comfyui-*.log`。
 * - 启动最多等 90 秒（轮询 /system_stats）；失败时把日志尾部 20 行放进 status.logTail 一起返回。
 * - 所有 start/stop 串行执行（幂等，不会重复 spawn）。
 */

/* ------------------------------------------------------------------ 运行态 */

interface ExternalComfy {
  port: number;
  version?: string;
  pythonVersion?: string;
  devices: string[];
  pid?: number;
  at: number;
}

interface ComfyRuntime {
  child: ChildProcess | null;
  pid?: number;
  owned: boolean;
  port?: number;
  version?: string;
  pythonVersion?: string;
  devices: string[];
  startedAt?: number;
  logFile?: string;
  logStream: fs.WriteStream | null;
  recent: string[];
  lastError?: string;
  exited: { code: number | null; signal: NodeJS.Signals | null; at: number } | null;
  spawnError?: string;
  /** 正在执行停止：退出回调不要把「已退出」写成 lastError（停止是预期行为） */
  stopping: boolean;
}

const state: ComfyRuntime = {
  child: null,
  owned: false,
  devices: [],
  logStream: null,
  recent: [],
  exited: null,
  stopping: false,
};

let external: ExternalComfy | null = null;
/** 子进程输出已直接写日志文件，用定时器把日志尾部同步进 state.recent */
let comfyTailTimer: NodeJS.Timeout | null = null;
let externalProbedAt = 0;
let externalNotePort: number | null = null;
let cleanupRegistered = false;

/** start / stop 串行锁：第二个请求会等第一个完成后再判断幂等 */
let comfyLock: Promise<unknown> = Promise.resolve();

function withComfyLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = comfyLock.then(() => fn(), () => fn());
  comfyLock = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/* ------------------------------------------------------------------ 小工具 */

function configuredComfyPort(): number {
  return getEngineConfig().comfyPort ?? DEFAULT_COMFY_PORT;
}

function runningPort(): number {
  const ownAlive = Boolean(state.child && state.pid && isProcessAlive(state.pid));
  return ownAlive && state.port ? state.port : configuredComfyPort();
}

function comfyBaseUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

function writeChildOutput(chunk: unknown): void {
  const text = chunkToText(chunk);
  if (!text) return;
  state.logStream?.write(text);
  pushRecent(state.recent, splitOutputLines(text), RECENT_LOG_LINES);
}

function appendSystem(text: string): void {
  const line = `[星巢] ${text}`;
  state.logStream?.write(`${line}\n`);
  pushRecent(state.recent, [line], RECENT_LOG_LINES);
}

function openComfyLog(header: string[]): void {
  pruneEngineLogs('comfyui', 29);
  const file = newEngineLogFile('comfyui', state.port);
  const stream = fs.createWriteStream(file, { flags: 'a', encoding: 'utf8' });
  stream.on('error', () => {
    if (state.logStream === stream) state.logStream = null;
  });
  state.logFile = file;
  state.logStream = stream;
  for (const line of header) stream.write(`${line}\n`);
}

function closeComfyLog(): void {
  const stream = state.logStream;
  state.logStream = null;
  if (!stream) return;
  try {
    stream.end();
  } catch {
    /* 已经关闭 */
  }
}

function clearDeadChild(): void {
  if (!state.child) return;
  const alive = Boolean(state.pid && isProcessAlive(state.pid));
  if (alive) return;
  state.child = null;
  state.owned = false;
  state.pid = undefined;
  state.startedAt = undefined;
  state.exited = null;
  state.spawnError = undefined;
}

/** 进程退出兜底清理：只清运行态，保留 recent 日志供前端查看 */
function onOwnedChildExit(code: number | null, signal: NodeJS.Signals | null): void {
  state.exited = { code, signal, at: now() };
  appendSystem(`ComfyUI 进程已退出（code=${code === null ? 'null' : String(code)}，signal=${signal ?? 'null'}）。`);
  if (!state.stopping) state.lastError = 'ComfyUI 进程已退出。';
  if (state.child) {
    state.child = null;
    state.owned = false;
    state.pid = undefined;
  }
}

/* ------------------------------------------------------------------ 外部实例探测 */

async function refreshExternal(port: number, force: boolean): Promise<void> {
  // 自己启动且还活着的进程优先，不去探测外部实例
  if (state.child && state.pid && isProcessAlive(state.pid)) return;
  if (
    !force &&
    external &&
    external.port === port &&
    now() - externalProbedAt < EXTERNAL_PROBE_THROTTLE_MS
  ) {
    return;
  }
  externalProbedAt = now();
  const probe = await probeComfyStats(comfyBaseUrl(port), PROBE_TIMEOUT_MS);
  if (!probe.ok) {
    external = null;
    externalNotePort = null;
    return;
  }
  const pids = await findListeningPids(port);
  external = {
    port,
    version: probe.version,
    pythonVersion: probe.pythonVersion,
    devices: probe.devices,
    pid: pids[0],
    at: now(),
  };
  if (externalNotePort !== port) {
    externalNotePort = port;
    appendSystem(
      `端口 ${port} 上检测到外部启动的 ComfyUI（版本 ${probe.version ?? '未知'}${pids[0] ? `，pid ${pids[0]}` : ''}），星巢未接管该进程。`,
    );
    appendSystem('外部实例停止默认会被拒绝；确认要停止时请调用 stop 并传 force=true。');
  }
}

/* ------------------------------------------------------------------ 状态 */

async function resolveDisplayPaths(): Promise<{ dir?: string; python?: string; installed: boolean }> {
  const config = getEngineConfig();
  const info = await detectComfyCached();
  const dir = config.comfyDir ?? info.recommended.dir;
  const python =
    config.comfyPython ?? (dir ? findVenvPythons(dir)[0] : undefined) ?? info.recommended.python;
  const installed = Boolean(dir && python && isFileSafe(path.join(dir, 'main.py')) && isFileSafe(python));
  return { dir, python, installed };
}

/**
 * 状态聚合：running/pid/port/baseUrl/version/path/pythonPath/logTail。
 * ?refresh=1 会强制重新探测 /system_stats（更新版本号、发现外部实例）。
 */
export async function getComfyStatus(opts: { refresh?: boolean } = {}): Promise<EngineStatusExtra> {
  const refresh = Boolean(opts.refresh);
  if (state.child && !state.exited && state.pid && !isProcessAlive(state.pid)) {
    onOwnedChildExit(null, null);
  }
  clearDeadChild();
  const { dir, python, installed } = await resolveDisplayPaths();

  const ownAlive = Boolean(state.child && state.pid && isProcessAlive(state.pid));
  let running = false;
  let pid: number | undefined;
  let port = ownAlive && state.port ? state.port : configuredComfyPort();
  let version: string | undefined;
  let devices: string[] = [];
  let startedAt: number | undefined;
  let owned = false;

  if (ownAlive) {
    running = true;
    owned = true;
    pid = state.pid;
    port = state.port ?? port;
    version = state.version;
    devices = state.devices;
    startedAt = state.startedAt;
    if (refresh) {
      const probe = await probeComfyStats(comfyBaseUrl(port), PROBE_TIMEOUT_MS);
      if (probe.ok) {
        state.version = probe.version;
        state.pythonVersion = probe.pythonVersion;
        state.devices = probe.devices;
        version = probe.version;
        devices = probe.devices;
        state.lastError = undefined;
      } else {
        state.lastError = `ComfyUI 进程在运行（pid ${pid}），但 /system_stats 无响应${probe.detail ? `：${probe.detail}` : ''}。`;
      }
    }
  } else {
    await refreshExternal(port, refresh);
    if (external && external.port === port) {
      running = true;
      owned = false;
      pid = external.pid;
      version = external.version;
      devices = external.devices;
    }
  }

  const tail = state.recent.slice(-STATUS_TAIL_LINES);
  if (running && !owned) {
    tail.push(
      `[星巢] 运行中的 ComfyUI 是外部实例（pid ${pid ?? '未知'}），星巢未接管它；停止操作默认拒绝，确认要停止请传 force=true。`,
    );
  }
  if (!running) tail.push('[星巢] 当前没有运行中的 ComfyUI。');

  const status: EngineStatusExtra = {
    id: 'comfyui',
    title: 'ComfyUI',
    installed,
    running,
    pid,
    port,
    baseUrl: comfyBaseUrl(port),
    version,
    path: dir,
    pythonPath: python,
    startedAt,
    lastError: state.lastError,
    logTail: tail.slice(-STATUS_TAIL_LINES),
    owned,
  };
  return status;
}

/** 把「创作引擎」里 ComfyUI 厂商的 Base URL 同步到实际启动端口，避免引擎跑在 8195/8190 而图像页还连 8188。 */
function syncComfyProviderPort(port: number): void {
  try {
    const target = listProviders().find((p) => p.presetId === 'comfyui' || p.id === 'comfyui' || p.kind === 'comfyui');
    if (!target) return;
    const baseUrl = comfyBaseUrl(port);
    if (target.baseUrl === baseUrl && target.enabled) return;
    upsertProvider({ ...target, baseUrl, enabled: true });
    appendSystem(`已同步「${target.name}」的 Base URL → ${baseUrl}（图像/视频页可直接使用）。`);
  } catch (err) {
    appendSystem(`同步 ComfyUI 厂商地址失败：${errorMessage(err)}`);
  }
}

/**
 * ComfyUI 新版默认把约 1/3 物理内存锁成 pinned memory（32GB 机器 ≈12.8GB），
 * 出图期间空闲内存会被压到 12GB 底线以下（2026-11-29 RTX 5080 笔记本实测中位 9.4GB / 最低 7.4GB）。
 * 这里在「内存不宽裕」时自动加 `--disable-pinned-memory`：
 * - 物理内存 < 40GB 才管（大内存机器保留性能）；
 * - 用户显式配了 `--disable-pinned-memory` / `--fast-disk` / `--disable-fast-disk` 就不插手；
 * - 设 `STARNEST_COMFY_ALLOW_PINNED=1` 可整体关掉这条自动保护；
 * - 老版本 ComfyUI 不认这个参数，用源码里有没有 `comfy/pinned_memory.py` 判断是否支持。
 */
function shouldDisablePinnedMemory(args: string[], dir?: string | null): boolean {
  if (process.env.STARNEST_COMFY_ALLOW_PINNED === '1') return false;
  if (args.some((arg) => arg === '--disable-pinned-memory' || arg === '--fast-disk' || arg === '--disable-fast-disk')) {
    return false;
  }
  if (os.totalmem() / 1024 ** 3 >= 40) return false;
  try {
    const root = String(dir ?? '').trim();
    if (!root) return false;
    return fs.existsSync(path.join(root, 'comfy', 'pinned_memory.py'));
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ 启动 */
/**
 * POST /api/engines/comfyui/start
 * 幂等：已在运行（自己启动或外部实例）时直接返回当前状态，不会重复 spawn。
 */
export async function startComfy(input: EngineStartInput = {}): Promise<EngineStartPayload> {
  return withComfyLock(async () => {
    if (!cleanupRegistered) {
      cleanupRegistered = true;
      closeOwnedProcessSync.register(killOwnedComfySync);
    }
    const config = getEngineConfig();
    const freeRamGb = os.freemem() / 1024 ** 3;
    if (freeRamGb < 6) {
      appendSystem(
        `[星巢] 警告：启动 ComfyUI 前空闲物理内存仅 ${freeRamGb.toFixed(1)} GB（建议 ≥6 GB）；` +
          'SDXL 载入还会占用内存，若同时运行本地大模型/游戏可能触发 Windows 内存耗尽（Event 2004）。',
      );
    }
    const port = validateComfyPort(input.port ?? config.comfyPort ?? DEFAULT_COMFY_PORT);
    const extraArgs =
      input.args !== undefined
        ? normalizeArgsInput(input.args, '启动参数')
        : normalizeArgsInput(parseArgString(config.comfyArgs ?? ''), '配置里的额外启动参数');

    const { dir, python } = await resolveComfyLaunchPaths({ dir: input.dir, python: input.python });

    // CPU 版 ComfyUI（目录名含 CPU）没有 CUDA，必须显式 --cpu，否则 torch 启动即崩溃。
    // 内存不宽裕的机器再加 --disable-pinned-memory（见 shouldDisablePinnedMemory 说明）。
    const launchArgs = (() => {
      const list = [...extraArgs];
      const dirHint = String(dir ?? getEngineConfig().comfyDir ?? '').toUpperCase();
      const already = list.some((arg) => arg === '--cpu' || arg === '--cuda-device' || arg === '--gpu-only');
      if (!already && dirHint.includes('CPU')) list.unshift('--cpu');
      if (shouldDisablePinnedMemory(list, dir ?? getEngineConfig().comfyDir ?? '')) {
        list.push('--disable-pinned-memory');
        appendSystem(
          `[星巢] 本机物理内存 ${Math.round(os.totalmem() / 1024 ** 3)} GB（<40GB）：自动加 --disable-pinned-memory，` +
            '避免 pinned memory 把空闲内存压到 12GB 底线以下（性能优先可设 STARNEST_COMFY_ALLOW_PINNED=1 关闭）。',
        );
      }
      return list;
    })();


    // 幂等：已经有一个自己启动的实例在跑
    if (state.child && state.pid && isProcessAlive(state.pid)) {
      appendSystem(`ComfyUI 已在运行（pid ${state.pid}，端口 ${state.port ?? port}），本次启动请求已忽略。`);
      return { ok: true, status: await getComfyStatus({ refresh: true }) };
    }
    clearDeadChild();

    // 端口上已有 ComfyUI → 视为外部实例，直接复用（ok=true / running=true / owned=false）
    const existing = await probeComfyStats(comfyBaseUrl(port), PROBE_TIMEOUT_MS * 2);
    if (existing.ok) {
      const pids = await findListeningPids(port);
      external = {
        port,
        version: existing.version,
        pythonVersion: existing.pythonVersion,
        devices: existing.devices,
        pid: pids[0],
        at: now(),
      };
      externalProbedAt = now();
      externalNotePort = port;
      appendSystem(
        `端口 ${port} 上已经有 ComfyUI 在运行（版本 ${existing.version ?? '未知'}${pids[0] ? `，pid ${pids[0]}` : ''}），星巢复用该实例、不重复启动，也不接管它。`,
      );
      appendSystem('该实例属于外部启动（owned=false）；停止操作默认会被拒绝，确认要停止请传 force=true。');
      syncComfyProviderPort(port);
      state.lastError = undefined;
      return { ok: true, status: await getComfyStatus({ refresh: false }) };
    }

    // 端口被其它程序占用：明确报 409（中文原因），不盲目 spawn
    if (await isPortListening(port)) {
      const message = `端口 ${port} 已被其它程序占用（该端口没有响应 ComfyUI 的 /system_stats）。请先关闭占用程序，或在启动请求里换一个 port。`;
      appendSystem(message);
      throw new EngineError(message, 409);
    }

    // 真正启动
    const baseUrl = comfyBaseUrl(port);
    external = null;
    externalProbedAt = 0;
    externalNotePort = null;
    state.port = port;
    state.version = undefined;
    state.pythonVersion = undefined;
    state.devices = [];
    state.lastError = undefined;
    state.exited = null;
    state.spawnError = undefined;
    state.startedAt = now();
    state.owned = true;
    state.pid = undefined;
    state.child = null;
    const commandLine = `${python} main.py --listen 127.0.0.1 --port ${port}${launchArgs.length ? ` ${launchArgs.join(' ')}` : ''}`;
    openComfyLog([
      '# 星巢 StarNest · ComfyUI 启动日志',
      `# 时间：${new Date().toLocaleString('zh-CN')}`,
      `# 目录：${dir}`,
      `# Python：${python}`,
      `# 命令：${commandLine}`,
      '',
    ]);
    appendSystem(`正在启动 ComfyUI：端口 ${port}，目录 ${dir}`);

    let child: ChildProcess;
    try {
      // 子进程输出直接落到日志文件：避免「后端重启 → pipe 读端关闭 → ComfyUI 写 stderr
      // flush 报 Errno 22」导致所有任务失败（历史遗留问题的真正根因）。
      let outFd: number | undefined;
      try {
        if (state.logFile) outFd = fs.openSync(state.logFile, 'a');
      } catch {
        outFd = undefined;
      }
      child = spawn(python, ['main.py', '--listen', '127.0.0.1', '--port', String(port), ...launchArgs], {
        cwd: dir,
        windowsHide: true,
        // 不设 detached：Windows 上与 CREATE_NO_WINDOW 冲突会弹出终端窗口
        detached: false,
        stdio: outFd === undefined ? ['ignore', 'ignore', 'ignore'] : ['ignore', outFd, outFd],
        env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
      });
      if (outFd !== undefined) {
        try {
          fs.closeSync(outFd);
        } catch {
          /* 子进程已复制句柄，父进程关掉自己的副本 */
        }
      }
    } catch (err) {
      const message = `无法启动 ComfyUI（Python：${python}）：${errorMessage(err).slice(0, 300)}`;
      appendSystem(message);
      state.lastError = message;
      state.owned = false;
      closeComfyLog();
      throw new EngineStartError(message, await getComfyStatus({ refresh: false }));
    }

    state.child = child;
    state.pid = child.pid;
    // 输出已直接写进日志文件：定时把日志尾同步进 state.recent（供状态/日志接口使用）
    if (comfyTailTimer) clearInterval(comfyTailTimer);
    comfyTailTimer = setInterval(() => {
      if (!state.logFile) return;
      try {
        const lines = tailFileLines(state.logFile, RECENT_LOG_LINES);
        if (lines.length) state.recent = lines.slice(-RECENT_LOG_LINES);
      } catch {
        /* 日志暂时读不到时忽略 */
      }
    }, 2_000);
    comfyTailTimer.unref?.();
    child.on('error', (err) => {
      state.spawnError = `ComfyUI 子进程错误：${errorMessage(err)}`;
      appendSystem(state.spawnError);
      if (state.child === child) {
        state.child = null;
        state.owned = false;
      }
    });
    child.on('exit', (code, signal) => {
      if (state.child !== child) return;
      onOwnedChildExit(code, signal);
    });

    // 轮询 /system_stats 直到就绪（最多 90 秒）
    const startedAt = now();
    let ready = null as Awaited<ReturnType<typeof probeComfyStats>> | null;
    let lastDetail = '';
    while (now() - startedAt < START_TIMEOUT_MS) {
      if (state.exited || state.spawnError) break;
      const probe = await probeComfyStats(baseUrl, PROBE_TIMEOUT_MS);
      if (probe.ok) {
        ready = probe;
        break;
      }
      lastDetail = probe.detail ?? lastDetail;
      if (state.exited || state.spawnError) break;
      await sleep(600);
    }

    if (ready) {
      state.version = ready.version;
      state.pythonVersion = ready.pythonVersion;
      state.devices = ready.devices;
      state.lastError = undefined;
      const tookSec = Math.max(1, Math.round((now() - startedAt) / 1000));
      appendSystem(`ComfyUI 已就绪：版本 ${ready.version ?? '未知'}，端口 ${port}，启动耗时约 ${tookSec} 秒。`);
      syncComfyProviderPort(port);
      return { ok: true, status: await getComfyStatus({ refresh: false }) };
    }

    // 失败：结束本次 spawn 的进程树（只杀自己启动的），把原因 + 日志尾部带回
    const childPid = child.pid;
    if (childPid && isProcessAlive(childPid)) await killProcessTree(childPid);
    if (childPid) await waitUntil(() => !isProcessAlive(childPid), 5_000, 200);
    await waitUntil(async () => !(await isPortListening(port)), 4_000, 200);
    const exited =
      state.exited ?? (childPid && !isProcessAlive(childPid) ? { code: null, signal: null, at: now() } : null);
    let reason: string;
    if (state.spawnError) {
      reason = `ComfyUI 启动失败：${state.spawnError}。请确认 Python 路径与虚拟环境是否完整。`;
    } else if (exited) {
      const codeText = exited.code === null || exited.code === undefined ? '未知' : String(exited.code);
      reason = `ComfyUI 启动后立即退出（退出码 ${codeText}）。常见原因：venv 缺依赖（torch / aiohttp 等）或启动参数不被当前版本支持；请查看日志尾部 20 行。`;
    } else {
      reason = `ComfyUI 启动超时：${Math.round((now() - startedAt) / 1000)} 秒内 /system_stats 仍不可访问（端口 ${port}）。${lastDetail ? `最后一次探测：${lastDetail}。` : ''}CPU 机器请确认启动参数含 --cpu，或查看日志尾部排查。`;
    }
    appendSystem(reason);
    state.lastError = reason;
    state.owned = false;
    state.child = null;
    state.pid = undefined;
    state.exited = null;
    closeComfyLog();
    const status = await getComfyStatus({ refresh: false });
    throw new EngineStartError(reason, status);
  });
}

/* ------------------------------------------------------------------ 停止 */

/**
 * POST /api/engines/comfyui/stop
 * - 自己启动的进程：taskkill /PID /T /F 并等待端口释放（幂等，未运行也返回成功状态）。
 * - 外部实例：默认 409 拒绝；force=true 时先 POST /interrupt，再定位监听 PID 强制结束。
 */
export async function stopComfy(opts: { force?: boolean } = {}): Promise<EngineStopResult> {
  const force = Boolean(opts.force);
  return withComfyLock(async () => {
    const ownAlive = Boolean(state.child && state.pid && isProcessAlive(state.pid));
    if (ownAlive && state.pid) {
      const pid = state.pid;
      const port = state.port;
      appendSystem(`正在停止星巢启动的 ComfyUI（pid ${pid}${port ? `，端口 ${port}` : ''}）…`);
      state.stopping = true;
      const killed = await killProcessTree(pid);
      const gone = await waitUntil(() => !isProcessAlive(pid), STOP_TIMEOUT_MS, 250);
      state.stopping = false;
      if (!gone) {
        const message = `停止 ComfyUI 失败：进程 ${pid} 在 ${Math.round(STOP_TIMEOUT_MS / 1000)} 秒内没有退出。${killed.ok ? '' : killed.message}可能需要管理员权限，或请手动结束该进程。`;
        appendSystem(message);
        state.lastError = message;
        throw new EngineError(message, 500);
      }
      state.child = null;
      state.owned = false;
      state.pid = undefined;
      state.startedAt = undefined;
      state.exited = null;
      state.spawnError = undefined;
      state.lastError = undefined;
      closeComfyLog();
      appendSystem(`已停止 ComfyUI（原 pid ${pid}${port ? `，端口 ${port}` : ''}）。`);
      if (port) {
        const released = await waitUntil(async () => !(await isPortListening(port)), 8_000, 250);
        appendSystem(
          released
            ? `端口 ${port} 已释放。`
            : `端口 ${port} 仍处于监听状态，可能有子进程还没退出；请稍后刷新状态或手动检查。`,
        );
      }
      external = null;
      externalProbedAt = 0;
      externalNotePort = null;
      return { ok: true, status: await getComfyStatus({ refresh: false }) };
    }

    // 没有自己启动的进程：检查是否有外部实例
    clearDeadChild();
    const port = configuredComfyPort();
    await refreshExternal(port, true);
    if (!external) {
      appendSystem('当前没有运行中的 ComfyUI，无需停止。');
      return { ok: true, status: await getComfyStatus({ refresh: false }) };
    }
    if (!force) {
      const message = `端口 ${port} 上的 ComfyUI 不是星巢启动的（外部实例）。为避免误杀其它程序，默认不会停止它；如果确认要停止，请调用 stop 并传 force=true。`;
      appendSystem(message);
      throw new EngineError(message, 409);
    }

    const pid = external.pid ?? (await findListeningPids(port))[0];
    appendSystem(`正在强制停止外部 ComfyUI（端口 ${port}${pid ? `，pid ${pid}` : ''}）…`);
    const interrupted = await probeComfyInterrupt(comfyBaseUrl(port), INTERRUPT_TIMEOUT_MS);
    appendSystem(interrupted ? '已向外部 ComfyUI 发送 POST /interrupt。' : '外部 ComfyUI 的 /interrupt 没有响应，继续尝试结束进程。');
    if (!pid) {
      const message = `未能定位占用端口 ${port} 的进程（可能权限不足）。已尝试发送 /interrupt，请手动结束该进程后重试。`;
      appendSystem(message);
      throw new EngineError(message, 500);
    }
    const killed = await killProcessTree(pid);
    const gone = await waitUntil(async () => !(await isPortListening(port)), STOP_TIMEOUT_MS, 250);
    if (!gone) {
      const message = `强制停止外部 ComfyUI 失败：端口 ${port} 仍在监听（pid ${pid}）。${killed.ok ? '' : killed.message}可能需要管理员权限。`;
      appendSystem(message);
      throw new EngineError(message, 500);
    }
    external = null;
    externalProbedAt = 0;
    externalNotePort = null;
    appendSystem(`已强制停止外部 ComfyUI（pid ${pid}，端口 ${port}）。`);
    return { ok: true, status: await getComfyStatus({ refresh: false }), forced: true };
  });
}

/* ------------------------------------------------------------------ 日志 */

/** GET /api/engines/comfyui/logs?lines=200 */
export async function getComfyLogs(lineCount: number = LOG_DEFAULT_LINES): Promise<EngineLogResult> {
  const requested = clampInt(lineCount, LOG_DEFAULT_LINES, 1, LOG_MAX_LINES);
  const candidates = [state.logFile, latestEngineLogFile('comfyui')].filter(
    (file): file is string => Boolean(file && fs.existsSync(file)),
  );
  const file = candidates[0] ?? null;
  let lines = file ? tailFileLines(file, requested) : [];
  if (!lines.length) lines = state.recent.slice(-requested);
  let updatedAt = now();
  if (file) {
    try {
      updatedAt = fs.statSync(file).mtimeMs;
    } catch {
      updatedAt = now();
    }
  }
  return {
    id: 'comfyui',
    file,
    lines,
    count: lines.length,
    updatedAt,
    ...(file
      ? {}
      : { note: '还没有 ComfyUI 启动日志；启动一次后日志会写入 data/engines/logs/comfyui-*.log。' }),
  };
}

/* ------------------------------------------------------------------ 退出清理 */

/** 后端进程退出时只结束「本次会话里自己启动的」ComfyUI（外部实例绝不动） */
export function killOwnedComfySync(): void {
  const pid = state.pid;
  if (!state.child || !pid || !isProcessAlive(pid)) return;
  try {
    killProcessTreeSync(pid);
  } catch {
    /* 退出阶段尽力而为 */
  }
  try {
    state.logStream?.end();
  } catch {
    /* 忽略 */
  }
}
