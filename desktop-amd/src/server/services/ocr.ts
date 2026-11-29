import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { APP_ROOT, PATHS } from '../env.ts';

/**
 * 本地 OCR（RapidOCR / ONNXRuntime，开源件，不造轮子）
 *
 * 参考实现：Shinsekai、VoxSub 都用「本地 OCR 看屏幕字幕」；
 * 这里复用同一思路：Python sidecar（scripts/ocr-sidecar.py）+ JSONL 通信。
 * 用途：游戏字幕 / 剧情文本 / HUD 数字读取，CPU 即可，约 1–2 秒一帧。
 */

export interface OcrText {
  text: string;
  score: number;
  box: Array<[number, number]>;
}

export interface OcrResult {
  ok: boolean;
  texts: OcrText[];
  ms: number;
  error?: string;
}

const SIDECAR = path.join(APP_ROOT, 'scripts', 'ocr-sidecar.py');
const IDLE_MS = 10 * 60_000;

function pythonPath(): string {
  const candidate = path.join(PATHS.data, 'vtuber-venv', 'Scripts', 'python.exe');
  return process.env.STARNEST_OCR_PYTHON || candidate;
}

interface Pending {
  resolve: (value: OcrResult) => void;
  timer: NodeJS.Timeout;
}

let child: ChildProcessWithoutNullStreams | null = null;
let seq = 0;
let lastUsed = 0;
let idleTimer: NodeJS.Timeout | null = null;
const pending = new Map<number, Pending>();
let buf = '';

function ensureSidecar(): ChildProcessWithoutNullStreams {
  if (child && !child.killed) {
    lastUsed = Date.now();
    return child;
  }
  const py = pythonPath();
  child = spawn(py, [SIDECAR], { cwd: APP_ROOT, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  buf = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as { id?: number; ok?: boolean; texts?: OcrText[]; ms?: number; error?: string };
        const id = Number(msg.id);
        const p = pending.get(id);
        if (!p) continue;
        pending.delete(id);
        clearTimeout(p.timer);
        p.resolve({ ok: Boolean(msg.ok), texts: msg.texts ?? [], ms: Number(msg.ms ?? 0), error: msg.error });
      } catch {
        /* 忽略坏行 */
      }
    }
  });
  child.stderr.on('data', () => undefined);
  child.once('exit', () => {
    child = null;
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, texts: [], ms: 0, error: 'OCR sidecar 已退出' });
    }
    pending.clear();
  });
  return child;
}

function scheduleIdleStop(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (Date.now() - lastUsed >= IDLE_MS && child) {
      try {
        child.stdin.write(JSON.stringify({ id: ++seq, cmd: 'exit' }) + '\n');
      } catch {
        /* ignore */
      }
      child = null;
    }
  }, IDLE_MS + 1000);
}

export function ocrAvailable(): { ok: boolean; python: string; sidecar: string } {
  const py = pythonPath();
  return { ok: Boolean(py) && true, python: py, sidecar: SIDECAR };
}

export async function ocrImage(imageDataUrl: string, region?: [number, number, number, number]): Promise<OcrResult> {
  const started = Date.now();
  if (!imageDataUrl.startsWith('data:image/')) return { ok: false, texts: [], ms: 0, error: '图片格式必须是 data:image/...' };
  const base64 = imageDataUrl.slice(imageDataUrl.indexOf(',') + 1);
  const proc = ensureSidecar();
  const id = ++seq;
  return new Promise<OcrResult>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, texts: [], ms: Date.now() - started, error: 'OCR 超时（15s）' });
    }, 15_000);
    pending.set(id, { resolve, timer });
    try {
      proc.stdin.write(JSON.stringify({ id, cmd: 'ocr', image: base64, region }) + '\n');
      scheduleIdleStop();
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      resolve({ ok: false, texts: [], ms: Date.now() - started, error: String(error).slice(0, 200) });
    }
  });
}

/** 只取文字行，按阅读顺序拼成一段（字幕朗读用） */
export function ocrTextOf(result: OcrResult): string {
  return result.texts
    .map((t) => t.text.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}
