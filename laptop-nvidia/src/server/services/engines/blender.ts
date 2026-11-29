import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { errorMessage, now, sleep } from '../../utils.ts';
import { getEngineConfig } from './config.ts';
import { detectBlenderCached, probeBlenderVersion, resolveBlenderExecutable } from './detect.ts';
import {
  closeOwnedProcessSync,
  isFileSafe,
  isProcessAlive,
  killProcessTree,
  killProcessTreeSync,
  latestEngineLogFile,
  newEngineLogFile,
  pushRecent,
  pruneEngineLogs,
  splitOutputLines,
  tailFileLines,
  waitUntil,
} from './proc.ts';
import {
  BLENDER_VISIBLE_GRACE_MS,
  EngineError,
  EngineStartError,
  LOG_DEFAULT_LINES,
  LOG_MAX_LINES,
  RECENT_LOG_LINES,
  STATUS_TAIL_LINES,
  STOP_TIMEOUT_MS,
  clampInt,
  type BlenderStartInput,
  type EngineLogResult,
  type EngineStatusExtra,
  type EngineStopResult,
} from './types.ts';

/**
 * Blender 本机进程管理（一键启动 GUI / 停止 / 状态 / 日志）。
 *
 * 说明：
 * - `POST /api/engines/blender/start` 以正常可见的方式 spawn `blender.exe`（GUI），
 *   参数默认为空；用户可以传 args 覆盖（例如 `--background` 做无界面验证）。
 * - 停止只结束「星巢自己启动的」Blender 进程树；用户自己在桌面打开的 Blender 不会被动。
 * - 版本号来自 `blender.exe --version`，带缓存（第一次状态查询可能稍慢）。
 * - 日志文件：data/engines/logs/blender-*.log（记录启动/停止/版本探测信息；
 *   GUI 版 Blender 自身不往控制台输出，所以以星巢自己的事件日志为主）。
 */

interface BlenderRuntime {
  child: ChildProcess | null;
  pid?: number;
  owned: boolean;
  exe?: string;
  version?: string;
  startedAt?: number;
  logFile?: string;
  logStream: fs.WriteStream | null;
  recent: string[];
  lastError?: string;
  exited: { code: number | null; signal: NodeJS.Signals | null; at: number } | null;
  spawnError?: string;
  stopping: boolean;
}

const state: BlenderRuntime = {
  child: null,
  owned: false,
  logStream: null,
  recent: [],
  exited: null,
  stopping: false,
};

let blenderLock: Promise<unknown> = Promise.resolve();
let cleanupRegistered = false;

function withBlenderLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = blenderLock.then(() => fn(), () => fn());
  blenderLock = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/* ------------------------------------------------------------------ 日志 */

function appendSystem(text: string): void {
  const line = `[星巢] ${text}`;
  state.logStream?.write(`${line}\n`);
  pushRecent(state.recent, [line], RECENT_LOG_LINES);
}

function openBlenderLog(header: string[]): void {
  pruneEngineLogs('blender', 29);
  const file = newEngineLogFile('blender');
  const stream = fs.createWriteStream(file, { flags: 'a', encoding: 'utf8' });
  stream.on('error', () => {
    if (state.logStream === stream) state.logStream = null;
  });
  state.logFile = file;
  state.logStream = stream;
  for (const line of header) stream.write(`${line}\n`);
}

function closeBlenderLog(): void {
  const stream = state.logStream;
  state.logStream = null;
  if (!stream) return;
  try {
    stream.end();
  } catch {
    /* 已关闭 */
  }
}

function clearDeadChild(): void {
  if (!state.child) return;
  if (state.pid && isProcessAlive(state.pid)) return;
  state.child = null;
  state.owned = false;
  state.pid = undefined;
  state.startedAt = undefined;
  state.exited = null;
  state.spawnError = undefined;
}

/** 通过函数读取，避免 TS 把 `state.exited = null` 之后的属性访问窄化成 null */
function readExitedState(): BlenderRuntime['exited'] {
  return state.exited;
}

function onOwnedChildExit(code: number | null, signal: NodeJS.Signals | null): void {
  state.exited = { code, signal, at: now() };
  appendSystem(`Blender 进程已退出（code=${code === null ? 'null' : String(code)}，signal=${signal ?? 'null'}）。`);
  if (!state.stopping) {
    state.lastError =
      code === 0 || code === null
        ? 'Blender 进程已退出（正常关闭或用户关闭了窗口）。'
        : `Blender 进程异常退出（退出码 ${code}）。请检查日志与安装完整性。`;
  }
  if (state.child) {
    state.child = null;
    state.owned = false;
    state.pid = undefined;
  }
}

/* ------------------------------------------------------------------ 状态 */

/** GET /api/engines/blender/status：running/pid/path/version/logTail（refresh=1 重新探测版本） */
export async function getBlenderStatus(opts: { refresh?: boolean } = {}): Promise<EngineStatusExtra> {
  const refresh = Boolean(opts.refresh);
  if (state.child && !state.exited && state.pid && !isProcessAlive(state.pid)) {
    onOwnedChildExit(null, null);
  }
  clearDeadChild();

  const config = getEngineConfig();
  const info = await detectBlenderCached();
  let exe: string | undefined = config.blenderPath ?? info.recommended;
  const ownAlive = Boolean(state.child && state.pid && isProcessAlive(state.pid));
  if (ownAlive && state.exe) exe = state.exe;
  const installed = Boolean(exe && isFileSafe(exe));

  let version = ownAlive ? state.version : undefined;
  if (installed && exe) {
    const probed = await probeBlenderVersion(exe, refresh);
    if (probed) {
      version = probed;
      if (ownAlive) state.version = probed;
    }
  }

  const tail = state.recent.slice(-STATUS_TAIL_LINES);
  if (!ownAlive) tail.push('[星巢] 当前没有由星巢启动的 Blender 在运行。');

  return {
    id: 'blender',
    title: 'Blender',
    installed,
    running: ownAlive,
    pid: ownAlive ? state.pid : undefined,
    version,
    path: exe,
    startedAt: ownAlive ? state.startedAt : undefined,
    lastError: state.lastError,
    logTail: tail.slice(-STATUS_TAIL_LINES),
    owned: ownAlive,
  };
}

/* ------------------------------------------------------------------ 启动 */

/** POST /api/engines/blender/start：spawn Blender GUI（可见窗口），幂等 */
export async function startBlender(input: BlenderStartInput = {}): Promise<EngineStatusExtra> {
  return withBlenderLock(async () => {
    if (!cleanupRegistered) {
      cleanupRegistered = true;
      closeOwnedProcessSync.register(killOwnedBlenderSync);
    }
    const { exe } = await resolveBlenderExecutable(input.path);
    const args = Array.isArray(input.args)
      ? input.args.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, 60)
      : [];
    if (args.some((arg) => arg.includes('\u0000'))) throw new EngineError('Blender 启动参数包含非法字符', 400);

    // 幂等：已经有一个自己启动的 Blender 在运行
    if (state.child && state.pid && isProcessAlive(state.pid)) {
      appendSystem(`Blender 已在运行（pid ${state.pid}），本次启动请求已忽略。`);
      return getBlenderStatus({ refresh: false });
    }
    clearDeadChild();

    state.exe = exe;
    state.startedAt = now();
    state.owned = true;
    state.version = undefined;
    state.lastError = undefined;
    state.exited = null;
    state.spawnError = undefined;
    state.pid = undefined;
    state.child = null;
    openBlenderLog([
      '# 星巢 StarNest · Blender 启动日志',
      `# 时间：${new Date().toLocaleString('zh-CN')}`,
      `# 可执行文件：${exe}`,
      `# 参数：${args.length ? args.join(' ') : '（空，打开 GUI 主界面）'}`,
      '',
    ]);
    appendSystem(`正在启动 Blender GUI：${exe}`);

    let child: ChildProcess;
    try {
      child = spawn(exe, args, {
        cwd: path.dirname(exe),
        // 不设 detached：Windows 上与 CREATE_NO_WINDOW 冲突会弹出终端窗口
        detached: false,
        windowsHide: false,
        stdio: 'ignore',
      });
    } catch (err) {
      const message = `无法启动 Blender（${exe}）：${errorMessage(err).slice(0, 300)}`;
      appendSystem(message);
      state.lastError = message;
      state.owned = false;
      closeBlenderLog();
      throw new EngineStartError(message, await getBlenderStatus({ refresh: false }));
    }

    state.child = child;
    state.pid = child.pid;
    child.on('error', (err) => {
      state.spawnError = `Blender 子进程错误：${errorMessage(err)}`;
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

    // 观察窗口：GUI 程序启动后通常不会立即退出；立即退出视为启动失败
    await sleep(BLENDER_VISIBLE_GRACE_MS);
    const pid = child.pid;
    const alive = Boolean(pid && isProcessAlive(pid) && !state.exited);
    if (!alive) {
      if (pid && isProcessAlive(pid)) await killProcessTree(pid);
      if (pid) await waitUntil(() => !isProcessAlive(pid), 4_000, 200);
      const exited = readExitedState();
      let reason: string;
      if (state.spawnError) {
        reason = `Blender 启动失败：${state.spawnError}。请确认 blender.exe 路径与权限。`;
      } else if (exited) {
        const codeText = exited.code === null || exited.code === undefined ? '未知' : String(exited.code);
        reason = `Blender 启动后立即退出（退出码 ${codeText}）。常见原因：没有可用的桌面会话（无头/远程会话）、显卡驱动异常或安装不完整；可改用 --background --version 验证路径是否可用。`;
      } else {
        reason = 'Blender 启动后进程未存活（无法确认 GUI 是否起来）。请检查桌面会话与日志。';
      }
      appendSystem(reason);
      state.lastError = reason;
      state.owned = false;
      state.child = null;
      state.pid = undefined;
      state.exited = null;
      closeBlenderLog();
      throw new EngineStartError(reason, await getBlenderStatus({ refresh: false }));
    }

    // 版本探测（走缓存，不阻塞太久）
    const version = await probeBlenderVersion(exe);
    if (version) state.version = version;
    appendSystem(`Blender GUI 已启动（pid ${pid}${version ? `，版本 ${version}` : ''}）。`);
    return getBlenderStatus({ refresh: false });
  });
}

/* ------------------------------------------------------------------ 停止 */

/** POST /api/engines/blender/stop：只停止星巢自己启动的 Blender（幂等） */
export async function stopBlender(): Promise<EngineStopResult> {
  return withBlenderLock(async () => {
    const ownAlive = Boolean(state.child && state.pid && isProcessAlive(state.pid));
    if (!ownAlive || !state.pid) {
      appendSystem('当前没有由星巢启动的 Blender 在运行，无需停止。');
      return { ok: true, status: await getBlenderStatus({ refresh: false }) };
    }
    const pid = state.pid;
    appendSystem(`正在停止星巢启动的 Blender（pid ${pid}）…`);
    state.stopping = true;
    const killed = await killProcessTree(pid);
    const gone = await waitUntil(() => !isProcessAlive(pid), STOP_TIMEOUT_MS, 250);
    state.stopping = false;
    if (!gone) {
      const message = `停止 Blender 失败：进程 ${pid} 在 ${Math.round(STOP_TIMEOUT_MS / 1000)} 秒内没有退出。${killed.ok ? '' : killed.message}可能需要管理员权限。`;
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
    closeBlenderLog();
    appendSystem(`已停止 Blender（原 pid ${pid}）。`);
    return { ok: true, status: await getBlenderStatus({ refresh: false }) };
  });
}

/* ------------------------------------------------------------------ 日志 */

/** GET /api/engines/blender/logs?lines=200 */
export async function getBlenderLogs(lineCount: number = LOG_DEFAULT_LINES): Promise<EngineLogResult> {
  const requested = clampInt(lineCount, LOG_DEFAULT_LINES, 1, LOG_MAX_LINES);
  const candidates = [state.logFile, latestEngineLogFile('blender')].filter(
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
    id: 'blender',
    file,
    lines,
    count: lines.length,
    updatedAt,
    ...(file
      ? {}
      : { note: '还没有 Blender 启动日志；启动一次后日志会写入 data/engines/logs/blender-*.log。' }),
  };
}

/* ------------------------------------------------------------------ 退出清理 */

/** 后端进程退出时只结束「本次会话里自己启动的」Blender */
export function killOwnedBlenderSync(): void {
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
