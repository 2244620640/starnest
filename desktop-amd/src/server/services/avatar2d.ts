import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../env.ts';
import { errorMessage, now } from '../utils.ts';

/**
 * 2D 皮套引擎（THA3/THA4 ONNX sidecar 管理）
 *
 * 链路：用户上传「动漫立绘（512×512 RGBA）」→ Python sidecar（ezvtuber-rt + ONNX）→ 逐帧 RGBA
 *
 * 为什么用 sidecar：ONNX 推理在 Python 里（ezvtuber-rt 是 Python 库），Node 侧只负责进程生命周期、
 * stdin/stdout JSONL 通信与帧转发。模型包 ~1.5GB 不随仓库分发；没装时给出明确中文原因与安装步骤。
 *
 * 目标机 RTX 5080 笔记本：把 venv 换成 onnxruntime-gpu + TensorRT 即可，同一套 ONNX 模型不用改。
 */

export interface Avatar2DStatus {
  available: boolean;
  running: boolean;
  /** 已加载的立绘文件名 */
  image: string | null;
  python: string | null;
  modelDir: string | null;
  ezrt: string | null;
  version: string;
  initMs: number | null;
  lastError: string | null;
  /** 不可用时的中文原因 + 修复建议 */
  reason?: string;
  hints?: string[];
  avgMs?: number | null;
}

interface Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const STATE = {
  child: null as ChildProcessWithoutNullStreams | null,
  buffer: '',
  queue: [] as Pending[],
  ready: false,
  loading: false,
  image: null as string | null,
  initMs: null as number | null,
  lastError: null as string | null,
  avgMs: null as number | null,
  lastUsedAt: 0,
  configError: null as string | null,
};

/** 找 Python：优先项目内 vtuber venv */
function resolvePython(): { python: string | null; hints: string[] } {
  const hints: string[] = [];
  const envPython = process.env.STARNEST_VTUBER_PYTHON?.trim();
  const candidates = [
    envPython,
    path.join(PATHS.data, 'vtuber-venv', 'Scripts', 'python.exe'),
    path.join(PATHS.data, 'vtuber-venv', 'bin', 'python'),
    'python',
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    if (candidate === 'python') {
      hints.push('未找到 data/vtuber-venv：请按 docs/modules/avatar.md §13.2 创建虚拟环境并安装 onnxruntime');
      continue;
    }
    if (fs.existsSync(candidate)) return { python: candidate, hints };
  }
  return { python: null, hints };
}

function resolveModelDir(): { dir: string | null; hints: string[] } {
  const hints: string[] = [];
  const envDir = process.env.STARNEST_THA_MODEL?.trim();
  const candidates = [
    envDir,
    path.join(PATHS.data, 'tha-models', '20241220'),
    path.join(PATHS.data, 'tha-models'),
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!fs.existsSync(candidate)) continue;
    // 接受「模型根」或「模型根/20241220」
    if (fs.existsSync(path.join(candidate, 'tha3')) || fs.existsSync(path.join(candidate, 'tha4'))) return { dir: candidate, hints };
    const nested = path.join(candidate, '20241220');
    if (fs.existsSync(path.join(nested, 'tha3'))) return { dir: nested, hints };
  }
  hints.push('未找到 THA ONNX 模型：下载 ezvtuber-rt release 0.0.1 的 20241220.zip（1.53GB）解压到 data/tha-models/20241220');
  return { dir: null, hints };
}

function resolveEzrt(): { dir: string | null; hints: string[] } {
  const envDir = process.env.STARNEST_EZRT?.trim();
  const candidates = [
    envDir,
    path.join(PATHS.data, 'tha-engine', 'ezvtuber-rt'),
    path.join(PATHS.data, 'ezvtuber-rt'),
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (fs.existsSync(path.join(candidate, 'ezvtb_rt', '__init__.py'))) return { dir: candidate, hints: [] };
  }
  return {
    dir: null,
    hints: ['未找到 ezvtuber-rt 源码：git clone https://github.com/zpeng11/ezvtuber-rt 到 data/tha-engine/ezvtuber-rt（或用 pip install 装进 venv）'],
  };
}

function sidecarScript(): string {
  return path.join(PATHS.root, 'scripts', 'tha-sidecar.py');
}

export function avatar2dStatus(): Avatar2DStatus {
  const { python, hints: pyHints } = resolvePython();
  const { dir: modelDir, hints: modelHints } = resolveModelDir();
  const { dir: ezrt, hints: ezrtHints } = resolveEzrt();
  const hints = [...pyHints, ...modelHints, ...ezrtHints];
  const scriptExists = fs.existsSync(sidecarScript());
  const available = Boolean(python && modelDir && scriptExists);
  let reason: string | undefined;
  if (!available) {
    if (!python) reason = '缺少 Python 虚拟环境（data/vtuber-venv）';
    else if (!modelDir) reason = '缺少 THA ONNX 模型包（约 1.5GB）';
    else if (!scriptExists) reason = '缺少 scripts/tha-sidecar.py';
  }
  return {
    available,
    running: Boolean(STATE.child),
    image: STATE.image,
    python,
    modelDir,
    ezrt,
    version: process.env.STARNEST_THA_VERSION ?? 'v3',
    initMs: STATE.initMs,
    lastError: STATE.lastError,
    reason,
    hints,
    avgMs: STATE.avgMs,
  };
}

function sendRaw(payload: Record<string, unknown>, timeoutMs = 120_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    if (!STATE.child) {
      reject(new Error('2D 皮套引擎未启动'));
      return;
    }
    const timer = setTimeout(() => reject(new Error(`引擎响应超时（${timeoutMs}ms）`)), timeoutMs);
    STATE.queue.push({ resolve, reject, timer });
    STATE.child.stdin.write(`${JSON.stringify(payload)}\n`);
  });
}

function onLine(line: string): void {
  const pending = STATE.queue.shift();
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }
  if (payload.event === 'ready') {
    STATE.ready = true;
    STATE.initMs = Number(payload.initMs ?? 0) || null;
    STATE.lastError = null;
    return;
  }
  if (payload.event === 'init-failed') {
    STATE.lastError = String(payload.error ?? '引擎初始化失败');
    STATE.ready = false;
    return;
  }
  if (pending) {
    clearTimeout(pending.timer);
    if (payload.ok === false) pending.reject(new Error(String(payload.error ?? '引擎返回失败')));
    else pending.resolve(payload);
  }
}

export async function startAvatar2D(): Promise<Avatar2DStatus> {
  if (STATE.child) return avatar2dStatus();
  const { python } = resolvePython();
  const { dir: modelDir } = resolveModelDir();
  const { dir: ezrt } = resolveEzrt();
  if (!python || !modelDir) {
    STATE.lastError = avatar2dStatus().reason ?? '环境不完整';
    return avatar2dStatus();
  }
  if (STATE.loading) return avatar2dStatus();
  STATE.loading = true;
  try {
    const child = spawn(python, [sidecarScript()], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        STARNEST_EZRT: ezrt ?? '',
        STARNEST_THA_MODEL: modelDir,
        STARNEST_THA_VERSION: process.env.STARNEST_THA_VERSION ?? 'v3',
        STARNEST_THA_FP16: process.env.STARNEST_THA_FP16 ?? '1',
        PYTHONIOENCODING: 'utf-8',
      },
    });
    STATE.child = child;
    STATE.buffer = '';
    STATE.ready = false;
    STATE.image = null;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      STATE.buffer += chunk;
      let index = STATE.buffer.indexOf('\n');
      while (index >= 0) {
        const line = STATE.buffer.slice(0, index).trim();
        STATE.buffer = STATE.buffer.slice(index + 1);
        if (line) onLine(line);
        index = STATE.buffer.indexOf('\n');
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      // sidecar 的日志走 stderr，保留最后一条错误便于排查
      const text = String(chunk).trim();
      if (text) STATE.lastError = text.slice(-300);
    });
    child.once('error', (err) => {
      STATE.lastError = `启动失败：${errorMessage(err)}`;
      STATE.child = null;
      STATE.ready = false;
    });
    child.once('exit', (code) => {
      STATE.child = null;
      STATE.ready = false;
      const pending = [...STATE.queue];
      STATE.queue = [];
      for (const item of pending) {
        clearTimeout(item.timer);
        item.reject(new Error(`引擎已退出（code=${code}）`));
      }
    });
    // 等就绪（模型加载一般 0.5–3 秒）
    const deadline = now() + 120_000;
    while (!STATE.ready && now() < deadline && STATE.child) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (!STATE.ready) STATE.lastError = STATE.lastError ?? '引擎启动超时';
    return avatar2dStatus();
  } finally {
    STATE.loading = false;
  }
}

export async function loadAvatar2DImage(imagePath: string): Promise<{ image: string; alphaPercent: number }> {
  if (!STATE.child) await startAvatar2D();
  if (!STATE.child) throw new Error(avatar2dStatus().reason ?? '2D 皮套引擎不可用');
  if (!fs.existsSync(imagePath)) throw new Error(`立绘不存在：${imagePath}`);
  const res = await sendRaw({ cmd: 'load', image: imagePath }, 60_000);
  STATE.image = String(res.image ?? path.basename(imagePath));
  STATE.lastUsedAt = now();
  return { image: STATE.image, alphaPercent: Number(res.alphaPercent ?? 0) };
}

export async function poseAvatar2D(vec: number[]): Promise<{ png: Buffer; ms: number }> {
  if (!STATE.child) throw new Error('2D 皮套引擎未启动');
  if (!STATE.image) throw new Error('还没加载立绘');
  if (!Array.isArray(vec) || vec.length !== 45) throw new Error('姿态必须是 45 个数字');
  const res = await sendRaw({ cmd: 'pose', vec }, 30_000);
  const pngBase64 = String(res.png ?? '');
  if (!pngBase64) throw new Error('引擎没有返回帧');
  const ms = Number(res.ms ?? 0);
  STATE.avgMs = STATE.avgMs ? Math.round((STATE.avgMs * 0.8 + ms * 0.2) * 10) / 10 : ms;
  STATE.lastUsedAt = now();
  return { png: Buffer.from(pngBase64, 'base64'), ms };
}

export async function stopAvatar2D(): Promise<void> {
  if (!STATE.child) return;
  try {
    STATE.child.stdin.write(`${JSON.stringify({ cmd: 'exit' })}\n`);
  } catch {
    /* ignore */
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  try {
    STATE.child?.kill();
  } catch {
    /* ignore */
  }
  STATE.child = null;
  STATE.ready = false;
  STATE.image = null;
}

/** 空闲 10 分钟自动退出，释放显存 */
export function tickAvatar2DIdle(): void {
  if (!STATE.child) return;
  if (now() - (STATE.lastUsedAt || now()) > 10 * 60_000) {
    void stopAvatar2D();
  }
}

export function avatar2dDir(): string {
  const dir = path.join(PATHS.data, 'avatars2d');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
