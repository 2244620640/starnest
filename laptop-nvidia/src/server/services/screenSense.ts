import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PATHS, resolveResource } from '../env.ts';
import { readSettings } from './gameMode.ts';
import { errorMessage, now, uid } from '../utils.ts';

/**
 * 屏幕理解（笔记本端 P0 · 第 3 项的第一步）
 *
 * 链路：窗口截屏（PowerShell + BitBlt，不注入游戏）→ RapidOCR 常驻 sidecar（纯 CPU）→ 文本
 * 选型理由：RapidOCR 是 PaddleOCR 的 ONNX 版（Apache-2.0），离线、中文准、单帧 100–300ms、零显存；
 * 比自写 WinRT OCR 好集成，比 VLM 便宜两个数量级（游戏时 GPU 为 0）。
 *
 * 后续：文本 → 事件（死亡/胜利/剧情推进）→ 一句台词 → Kokoro 朗读 → 记忆入库。
 */

export interface CaptureInfo {
  png: string;
  w: number;
  h: number;
  proc: string;
  pid: number;
  title: string;
  ms: number;
  hash: string;
  bgHash: string;
}

export interface ObservationResult {
  ok: boolean;
  at: number;
  pid: number | null;
  capture: CaptureInfo | null;
  text: string;
  lines: string[];
  /** OCR 结构化行：文本 + 画面坐标（用于区分名字标签/对话框/UI） */
  items: Array<{ text: string; x: number; y: number; w: number; h: number; score: number | null }>;
  ocrMs: number;
  totalMs: number;
  error?: string;
  /** 画面指纹与上次相同，未跑 OCR */
  unchanged?: boolean;
}

interface Pending {
  resolve: (value: {
    ok: boolean;
    text?: string;
    lines?: string[];
    items?: Array<{ text?: string; rect?: { x?: number; y?: number; w?: number; h?: number } | null; score?: number | null }>;
    ms?: number;
    error?: string;
  }) => void;
  timer: NodeJS.Timeout;
}

let sidecar: ChildProcess | null = null;
let sidecarReady = false;
let sidecarError: string | null = null;
let readyWaiters: Array<() => void> = [];
const pending = new Map<string, Pending>();
let lastObservation: ObservationResult | null = null;

/** 找 OCR 解释器：env → data/ocr-venv → PATH */
function ocrPython(): string | null {
  const explicit = process.env.STARNEST_OCR_PYTHON?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  const candidates = [
    path.join(PATHS.data, 'ocr-venv', 'Scripts', 'python.exe'),
    path.join(PATHS.data, 'ocr-venv', 'bin', 'python'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function scriptPath(): string {
  return resolveResource('scripts', 'ocr-sidecar.py');
}

function captureScriptPath(): string {
  return resolveResource('scripts', 'capture-window.ps1');
}

function ensureSidecar(): void {
  if (sidecar && !sidecar.killed) return;
  const python = ocrPython();
  if (!python) {
    sidecarError = '找不到 OCR 解释器（先跑 scripts/setup-ocr-venv.ps1，或设置 STARNEST_OCR_PYTHON）';
    return;
  }
  const script = scriptPath();
  if (!fs.existsSync(script)) {
    sidecarError = `缺少 ${script}`;
    return;
  }
  try {
    sidecar = spawn(python, ['-u', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Windows 下 Python stdout 默认 cp936，必须强制 UTF-8，否则中文 OCR 结果乱码
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        // OCR 档位：0=调参版(71–168ms) 1=保险档(220ms)，来自 game.settings.ocrSafe
        STARNEST_OCR_SAFE: readSettings().ocrSafe ? '1' : '0',
      },
    });
  } catch (err) {
    sidecarError = errorMessage(err);
    return;
  }
  sidecarError = null;
  let buffer = '';
  sidecar.stdout?.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
      if (!line.startsWith('{')) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (msg.event === 'ready') {
        sidecarReady = true;
        readyWaiters.forEach((fn) => fn());
        readyWaiters = [];
        continue;
      }
      if (msg.event === 'error') {
        sidecarError = String(msg.error ?? '未知错误');
        continue;
      }
      const id = typeof msg.id === 'string' ? msg.id : '';
      const item = id ? pending.get(id) : undefined;
      if (!item) continue;
      pending.delete(id);
      clearTimeout(item.timer);
      item.resolve({
        ok: msg.ok === true,
        text: typeof msg.text === 'string' ? msg.text : '',
        lines: Array.isArray(msg.lines) ? (msg.lines as string[]) : [],
        items: Array.isArray(msg.items) ? (msg.items as Array<{ text?: string; rect?: { x?: number; y?: number; w?: number; h?: number } | null; score?: number | null }>) : [],
        ms: Number(msg.ms) || 0,
        error: typeof msg.error === 'string' ? msg.error : undefined,
      });
    }
    if (buffer.length > 65536) buffer = '';
  });
  sidecar.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8').trim();
    if (text) sidecarError = text.slice(0, 400);
  });
  sidecar.on('exit', () => {
    sidecar = null;
    sidecarReady = false;
    pending.forEach((item) => {
      clearTimeout(item.timer);
      item.resolve({ ok: false, error: 'OCR sidecar 退出' });
    });
    pending.clear();
  });
  sidecar.unref?.();
}

function waitReady(timeoutMs = 30_000): Promise<boolean> {
  if (sidecarReady) return Promise.resolve(true);
  ensureSidecar();
  if (sidecarReady) return Promise.resolve(true);
  if (!sidecar) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(sidecarReady), timeoutMs);
    readyWaiters.push(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function sendRequest(image: string, timeoutMs = 20_000): Promise<{ ok: boolean; text?: string; lines?: string[]; items?: Array<{ text?: string; rect?: { x?: number; y?: number; w?: number; h?: number } | null; score?: number | null }>; ms?: number; error?: string }> {
  const id = uid('ocr');
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, error: 'OCR 超时' });
    }, timeoutMs);
    pending.set(id, { resolve, timer });
    try {
      sidecar?.stdin?.write(`${JSON.stringify({ id, image })}\n`);
    } catch (err) {
      clearTimeout(timer);
      pending.delete(id);
      resolve({ ok: false, error: errorMessage(err) });
    }
  });
}

/* ------------------------------------------------------- 常驻截屏进程 */

let capDaemon: ChildProcess | null = null;
let capDaemonReady = false;
let capQueue: Array<{ spec: string; resolve: (line: string | null) => void; timer: NodeJS.Timeout }> = [];
let capCurrent: ((line: string | null) => void) | null = null;

function ensureCaptureDaemon(): void {
  if (capDaemon && !capDaemon.killed) return;
  const script = resolveResource('scripts', 'capture-daemon.ps1');
  if (!fs.existsSync(script)) return;
  try {
    capDaemon = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch {
    capDaemon = null;
    return;
  }
  capDaemonReady = true;
  let buffer = '';
  capDaemon.stdout?.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let idx = buffer.indexOf('\n');
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf('\n');
      if (!line.startsWith('{')) continue;
      const resolve = capCurrent;
      capCurrent = null;
      if (resolve) resolve(line);
    }
    if (buffer.length > 65536) buffer = '';
  });
  capDaemon.on('exit', () => {
    capDaemon = null;
    capDaemonReady = false;
    const resolve = capCurrent;
    capCurrent = null;
    if (resolve) resolve(null);
  });
  capDaemon.unref?.();
}

/** 通过常驻进程截一帧；失败返回 null（调用方回落一次性脚本） */
function captureViaDaemon(pid: number, out: string): Promise<string | null> {
  ensureCaptureDaemon();
  if (!capDaemon || !capDaemonReady) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (capCurrent === finish) capCurrent = null;
      resolve(null);
    }, 8000);
    const finish = (line: string | null) => {
      clearTimeout(timer);
      resolve(line);
    };
    capQueue.push({ spec: `${pid}|${out}`, resolve: finish, timer });
    const next = capQueue.shift();
    if (next && !capCurrent) {
      capCurrent = next.resolve;
      try {
        capDaemon?.stdin?.write(next.spec + '\n');
      } catch {
        capCurrent = null;
        clearTimeout(next.timer);
        next.resolve(null);
      }
    }
  });
}

/** 截一张窗口图（pid=0 则截前台窗口） */
export async function captureWindow(pid = 0): Promise<{ ok: boolean; capture?: CaptureInfo; error?: string }> {
  const script = captureScriptPath();
  if (!fs.existsSync(script)) return { ok: false, error: `缺少 ${script}` };
  const dir = path.join(PATHS.data, 'screens');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* ignore */
  }
  const png = path.join(dir, `shot-${Date.now()}.png`);
  return new Promise(async (resolve) => {
    const daemonLine = await captureViaDaemon(pid, png);
    if (daemonLine) {
      try {
        const parsed = JSON.parse(daemonLine) as Record<string, unknown>;
        if (parsed.ok === false) {
          resolve({ ok: false, error: String(parsed.error ?? '截屏失败') });
          return;
        }
        resolve({
          ok: true,
          capture: {
            png: String(parsed.png ?? png),
            w: Number(parsed.w) || 0,
            h: Number(parsed.h) || 0,
            proc: String(parsed.proc ?? ''),
            pid: Number(parsed.pid) || 0,
            title: String(parsed.title ?? ''),
            ms: Number(parsed.ms) || 0,
            hash: String(parsed.hash ?? ''),
            bgHash: String((parsed as { bgHash?: string }).bgHash ?? ''),
          },
        });
        return;
      } catch {
        /* 解析失败则回落一次性脚本 */
      }
    }
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
      windowsHide: true,
      env: { ...process.env, STARNEST_CAP_PID: String(pid || 0), STARNEST_CAP_OUT: png, STARNEST_CAP_MAXW: process.env.STARNEST_CAP_MAXW || '800' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      resolve({ ok: false, error: '截屏超时' });
    }, 15_000);
    child.on('exit', () => {
      clearTimeout(timer);
      const line = out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).pop();
      if (!line) {
        resolve({ ok: false, error: (err || '截屏失败').slice(0, 300) });
        return;
      }
      try {
        const parsed = JSON.parse(line) as {
          ok?: boolean;
          png?: string;
          w?: number;
          h?: number;
          proc?: string;
          pid?: number;
          title?: string;
          ms?: number;
          hash?: string;
          bgHash?: string;
          error?: string;
        };
        if (!parsed.ok) {
          resolve({ ok: false, error: parsed.error ?? '截屏失败' });
          return;
        }
        resolve({
          ok: true,
          capture: {
            png: parsed.png ?? png,
            w: Number(parsed.w) || 0,
            h: Number(parsed.h) || 0,
            proc: String(parsed.proc ?? ''),
            pid: Number(parsed.pid) || 0,
            title: String(parsed.title ?? ''),
            ms: Number(parsed.ms) || 0,
            hash: String(parsed.hash ?? ''),
            bgHash: String(parsed.bgHash ?? ''),
          },
        });
      } catch (e) {
        resolve({ ok: false, error: `解析截屏结果失败：${errorMessage(e)}` });
      }
    });
  });
}

/** 截屏 + OCR，一步拿到画面文本 */
/** 上一次成功观察的画面指纹（按 pid） */
const lastHashByPid = new Map<number, string>();

export async function observeScreen(pid = 0): Promise<ObservationResult> {
  const started = now();
  const shot = await captureWindow(pid);
  // 空白帧（被单色窗口遮住/渲染未就绪）：当作没变化，不跑 OCR、不算错误
  if (!shot.ok && shot.error === 'blank') {
    const blank: ObservationResult = {
      ok: true,
      at: started,
      pid: pid || null,
      capture: null,
      text: '',
      lines: [],
      items: [],
      ocrMs: 0,
      totalMs: now() - started,
      unchanged: true,
    };
    lastObservation = blank;
    return blank;
  }
  if (!shot.ok || !shot.capture) {
    const failure: ObservationResult = {
      ok: false,
      at: started,
      pid: pid || null,
      capture: null,
      text: '',
      lines: [],
      items: [],
      ocrMs: 0,
      totalMs: now() - started,
      error: shot.error ?? '截屏失败',
    };
    lastObservation = failure;
    return failure;
  }
  // 廉价变化检测：画面指纹没变（0.5s 帧率下大多数帧）→ 直接跳过 OCR，只花截屏+指纹的几十毫秒
  const key = shot.capture.pid || pid;
  const hash = shot.capture.hash;
  if (hash) {
    const prev = lastHashByPid.get(key);
    if (prev === hash) {
      const unchanged: ObservationResult = {
        ok: true,
        at: started,
        pid: shot.capture.pid,
        capture: shot.capture,
        text: '',
        lines: [],
        items: [],
        ocrMs: 0,
        totalMs: now() - started,
        unchanged: true,
      };
      lastObservation = unchanged;
      return unchanged;
    }
    lastHashByPid.set(key, hash);
  }

  const ready = await waitReady();
  if (!ready) {
    const failure: ObservationResult = {
      ok: false,
      at: started,
      pid: shot.capture.pid,
      capture: shot.capture,
      text: '',
      lines: [],
      items: [],
      ocrMs: 0,
      totalMs: now() - started,
      error: sidecarError ?? 'OCR 环境未就绪',
    };
    lastObservation = failure;
    return failure;
  }
  let ocr = await sendRequest(shot.capture.png);
  // sidecar 刚重启/崩溃时首帧会失败：重建一次再试，避免把"正在重启"当成"OCR 不可用"
  if (!ocr.ok && /退出|超时|未就绪/.test(ocr.error ?? '')) {
    restartOcrSidecar();
    const retryReady = await waitReady(15_000);
    if (retryReady) ocr = await sendRequest(shot.capture.png);
  }
  // 过滤噪声行：标题栏文字、纯 UI 菜单词（否则模型会对着"社区中心/点数商店"尬聊）
  const title = (shot.capture.title || '').trim();
  const cleanLines = (ocr.lines ?? []).filter((line) => {
    const s = line.trim();
    if (!s) return false;
    if (title && (s === title || title.includes(s))) return false;
    if (/^(运行日期|游戏时间|社区中心|点数商店|讨论区|是|吗？|AUTO|自动|SKIP|读档|存档)$/.test(s)) return false;
    // 星巢自己的窗口压上来时会截到这些文字，过滤掉（正常游玩时游戏在最上层，不会出现）
    if (/星巢|StarNest|DeepSeek|最近：|启动于/.test(s)) return false;
    if (/^\d{4}\/\d{1,2}\/\d{1,2}/.test(s) || /^\d{1,2}:\d{2}:\d{2}$/.test(s)) return false;
    return true;
  });
  const result: ObservationResult = {
    ok: ocr.ok,
    at: started,
    pid: shot.capture.pid,
    capture: shot.capture,
    text: cleanLines.join(' '),
    lines: cleanLines,
    items: normalizeItems(ocr.items ?? []),
    ocrMs: ocr.ms ?? 0,
    totalMs: now() - started,
    ...(ocr.ok ? {} : { error: ocr.error ?? 'OCR 失败' }),
  };
  lastObservation = result;
  // 只保留最近 20 张截图，避免盘占用
  try {
    const files = fs
      .readdirSync(path.join(PATHS.data, 'screens'))
      .filter((name) => name.startsWith('shot-') && name.endsWith('.png'))
      .sort();
    while (files.length > 20) {
      const drop = files.shift();
      if (drop) fs.unlinkSync(path.join(PATHS.data, 'screens', drop));
    }
  } catch {
    /* ignore */
  }
  return result;
}

/** 把 sidecar 的 {text, rect:{x,y,w,h}, score} 拍平成 {text,x,y,w,h,score} */
function normalizeItems(
  raw: Array<{ text?: string; rect?: { x?: number; y?: number; w?: number; h?: number } | null; score?: number | null }>,
): Array<{ text: string; x: number; y: number; w: number; h: number; score: number | null }> {
  return raw
    .filter((it) => it && typeof it.text === 'string' && it.text.trim())
    .map((it) => ({
      text: String(it.text).trim(),
      x: Number(it.rect?.x) || 0,
      y: Number(it.rect?.y) || 0,
      w: Number(it.rect?.w) || 0,
      h: Number(it.rect?.h) || 0,
      score: typeof it.score === 'number' ? it.score : null,
    }));
}

export function getLastObservation(): ObservationResult | null {
  return lastObservation;
}

/** 设置变更后重启 OCR sidecar（档位/线程变化需要重新建 session） */
export function restartOcrSidecar(): { restarted: boolean } {
  if (sidecar && !sidecar.killed) {
    try {
      sidecar.kill();
    } catch {
      /* ignore */
    }
    sidecar = null;
    sidecarReady = false;
  }
  ensureSidecar();
  return { restarted: Boolean(sidecar) };
}

export function ocrStatus(): { python: string | null; ready: boolean; error: string | null } {
  return { python: ocrPython(), ready: sidecarReady, error: sidecarError };
}

export function tmpDirHint(): string {
  return path.join(os.tmpdir(), 'starnest');
}
