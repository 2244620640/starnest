import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { PATHS } from '../../env.ts';
import { errorMessage, now, sleep } from '../../utils.ts';
import {
  INTERRUPT_TIMEOUT_MS,
  MAX_LOG_FILES,
  PROBE_TIMEOUT_MS,
  RECENT_LOG_LINE_MAX,
  isRecord,
} from './types.ts';

const execFileAsync = promisify(execFile);

/**
 * 引擎进程 / 端口 / 日志的底层工具（无业务状态）。
 * 所有路径都基于 PATHS.data，因此桌面安装版（STARNEST_ROOT 指向用户数据目录）也能用。
 */

/** 引擎运行数据目录：data/engines（日志在 data/engines/logs） */
export const ENGINES_DIR = path.join(PATHS.data, 'engines');
export const ENGINE_LOGS_DIR = path.join(ENGINES_DIR, 'logs');

export function ensureEngineDirs(): string {
  fs.mkdirSync(ENGINE_LOGS_DIR, { recursive: true });
  return ENGINE_LOGS_DIR;
}

export function isFileSafe(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function isDirectorySafe(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** 本地时间戳：20261124-130512（用于日志文件名） */
function localStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** 解析启动参数里 <端口> 位置：用于日志文件命名 */
export function newEngineLogFile(engine: 'comfyui' | 'blender', detail?: number | string): string {
  ensureEngineDirs();
  const suffix = detail === undefined ? '' : `-${String(detail).replace(/[^\w.-]+/g, '_')}`;
  const file = path.join(ENGINE_LOGS_DIR, `${engine}${suffix}-${localStamp()}-${Math.random().toString(36).slice(2, 6)}.log`);
  return file;
}

/** 该引擎的日志文件（按修改时间倒序） */
export function listEngineLogFiles(engine: 'comfyui' | 'blender'): string[] {
  try {
    return fs
      .readdirSync(ENGINE_LOGS_DIR)
      .filter((name) => name.startsWith(`${engine}`) && name.endsWith('.log'))
      .map((name) => path.join(ENGINE_LOGS_DIR, name))
      .sort((a, b) => {
        try {
          return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
        } catch {
          return 0;
        }
      });
  } catch {
    return [];
  }
}

/** 最近一份日志文件（后端重启后仍可查看上次启动日志） */
export function latestEngineLogFile(engine: 'comfyui' | 'blender'): string | null {
  return listEngineLogFiles(engine)[0] ?? null;
}

/** 只保留最近 N 份日志（启动时清理；失败忽略，不影响启动） */
export function pruneEngineLogs(engine: 'comfyui' | 'blender', keep = MAX_LOG_FILES): void {
  const files = listEngineLogFiles(engine);
  for (const file of files.slice(keep)) {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 文件可能被占用 / 已删除 */
    }
  }
}

/**
 * 读文件末尾 N 行（不整文件读入，日志再大也不会把内存打满）。
 * 从中间开始读时第一行可能是半行，直接丢弃。
 */
export function tailFileLines(file: string, count: number): string[] {
  if (!Number.isFinite(count) || count <= 0) return [];
  try {
    const stat = fs.statSync(file);
    const maxBytes = Math.min(stat.size, Math.max(64 * 1024, Math.trunc(count) * 800));
    if (maxBytes <= 0) return [];
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(maxBytes);
    try {
      fs.readSync(fd, buffer, 0, maxBytes, stat.size - maxBytes);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buffer
      .toString('utf8')
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
    if (stat.size > maxBytes && lines.length > 0) lines.shift();
    return lines.slice(-Math.trunc(count));
  } catch {
    return [];
  }
}

/** 输出去 ANSI 颜色 + 拆行；用于内存环形缓冲（日志文件里保留原始内容） */
export function splitOutputLines(text: string): string[] {
  return text
    .split(/\r\n|\n|\r/)
    .map((line) => line.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trimEnd())
    .filter((line) => line.length > 0);
}

/** 往内存环形缓冲 push 若干行（自动截断超长行 + 限制总行数） */
export function pushRecent(ring: string[], lines: string[], max: number): void {
  for (const raw of lines) {
    if (!raw) continue;
    ring.push(raw.length > RECENT_LOG_LINE_MAX ? `${raw.slice(0, RECENT_LOG_LINE_MAX)}…（已截断）` : raw);
  }
  const overflow = ring.length - max;
  if (overflow > 0) ring.splice(0, overflow);
}

/** 进程是否存活（Windows 下 process.kill(pid, 0) 同样可用；EPERM 视为存在） */
export function isProcessAlive(pid?: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 端口是否处于 LISTEN（只探测本机回环） */
export function isPortListening(port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(Math.max(200, timeoutMs), () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/**
 * 找到监听指定端口的进程 PID（Windows 用 netstat -ano，macOS/Linux 用 lsof）。
 * 外部实例没有记录 pid，强制停止时需要靠它定位。
 */
export async function findListeningPids(port: number): Promise<number[]> {
  if (!Number.isInteger(port) || port <= 0) return [];
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync('netstat', ['-ano'], {
        timeout: 8_000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      });
      const pids = new Set<number>();
      for (const line of stdout.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts[0] !== 'TCP' || parts.length < 5) continue;
        if (parts[3] !== 'LISTENING') continue;
        const local = parts[1];
        const colon = local.lastIndexOf(':');
        if (colon < 0) continue;
        if (Number(local.slice(colon + 1)) !== port) continue;
        const pid = Number(parts[4]);
        if (Number.isInteger(pid) && pid > 0) pids.add(pid);
      }
      return [...pids];
    } catch {
      return [];
    }
  }
  try {
    const { stdout } = await execFileAsync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { timeout: 5_000 });
    return [...new Set(stdout.split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  } catch {
    return [];
  }
}

/** 结束进程树（Windows: taskkill /PID /T /F；其它平台先尝试进程组） */
export async function killProcessTree(pid: number): Promise<{ ok: boolean; message: string }> {
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, message: 'PID 无效' };
  if (!isProcessAlive(pid)) return { ok: true, message: `进程 ${pid} 已不存在` };
  try {
    if (process.platform === 'win32') {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 15_000, windowsHide: true });
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        process.kill(pid, 'SIGKILL');
      }
    }
    return { ok: true, message: `已结束进程树（pid ${pid}）` };
  } catch (err) {
    if (!isProcessAlive(pid)) return { ok: true, message: `进程 ${pid} 已不存在` };
    const detail = errorMessage(err)
      .replace(/\uFFFD/g, '')
      .replace(/[\u0000-\u001f]/g, ' ')
      .trim()
      .slice(0, 200);
    return { ok: false, message: `结束进程 ${pid} 失败${detail ? `：${detail}` : '（可能需要管理员权限）'}` };
  }
}

/** 同步版结束进程树：只能在 process 'exit' 事件里用（那时已不能 await） */
export function killProcessTreeSync(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 8_000, windowsHide: true });
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        process.kill(pid, 'SIGKILL');
      }
    }
  } catch {
    /* 退出阶段尽力而为 */
  }
}

/** 轮询等待条件成立；返回 true=在超时前成立 */
export async function waitUntil(
  probe: () => boolean | Promise<boolean>,
  timeoutMs: number,
  intervalMs = 250,
): Promise<boolean> {
  const started = now();
  while (now() - started < timeoutMs) {
    try {
      if (await probe()) return true;
    } catch {
      /* 探测失败按未满足处理，继续重试 */
    }
    await sleep(intervalMs);
  }
  try {
    return await probe();
  } catch {
    return false;
  }
}

/** ComfyUI /system_stats 探测结果 */
export interface ComfyStatsProbe {
  ok: boolean;
  status?: number;
  version?: string;
  pythonVersion?: string;
  devices: string[];
  detail?: string;
}

/** 探测 ComfyUI HTTP 身份（/system_stats）：既用于启动就绪判断，也用于识别外部实例 */
export async function probeComfyStats(baseUrl: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<ComfyStatsProbe> {
  const url = `${baseUrl.replace(/\/+$/, '')}/system_stats`;
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(Math.max(400, timeoutMs)),
    });
    if (!res.ok) return { ok: false, status: res.status, devices: [], detail: `HTTP ${res.status}` };
    const data = (await res.json().catch(() => null)) as unknown;
    if (!isRecord(data)) return { ok: false, status: res.status, devices: [], detail: '返回内容不是 JSON 对象' };
    const system = isRecord(data.system) ? data.system : {};
    const devices = Array.isArray(data.devices)
      ? data.devices
          .map((item) => (isRecord(item) ? String(item.name ?? '').trim() : ''))
          .filter((name) => name.length > 0)
      : [];
    const version = typeof system.comfyui_version === 'string' ? system.comfyui_version : undefined;
    const pythonVersion = typeof system.python_version === 'string' ? system.python_version : undefined;
    // 必须带 ComfyUI 特征字段，避免把普通 HTTP 服务误判成 ComfyUI
    if (!version && devices.length === 0) {
      return { ok: false, status: res.status, devices, detail: '缺少 ComfyUI 标识字段（system.comfyui_version / devices）' };
    }
    return { ok: true, status: res.status, version, pythonVersion, devices };
  } catch (err) {
    const detail = errorMessage(err).slice(0, 200);
    return { ok: false, devices: [], detail };
  }
}

/** 调 ComfyUI POST /interrupt（外部实例强制停止前先尝试中断当前任务） */
export async function probeComfyInterrupt(baseUrl: string, timeoutMs = INTERRUPT_TIMEOUT_MS): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/interrupt`, {
      method: 'POST',
      signal: AbortSignal.timeout(Math.max(400, timeoutMs)),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * 退出清理注册表：各引擎在第一次启动时注册「结束自己启动的进程」回调，
 * 后端进程退出（exit 事件）时同步执行，绝不动外部实例。
 */
const exitKillers = new Set<() => void>();
let exitHookRegistered = false;

export const closeOwnedProcessSync = {
  register(killer: () => void): void {
    exitKillers.add(killer);
    if (exitHookRegistered) return;
    exitHookRegistered = true;
    process.once('exit', () => {
      for (const kill of exitKillers) {
        try {
          kill();
        } catch {
          /* 退出阶段尽力而为 */
        }
      }
    });
  },
};

/** 把 Node 子进程的 stdout/stderr 分片转成可写入的内存行（保留原文本用于日志文件） */
export function chunkToText(chunk: unknown): string {
  if (Buffer.isBuffer(chunk)) return chunk.toString('utf8');
  if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString('utf8');
  return String(chunk ?? '');
}
