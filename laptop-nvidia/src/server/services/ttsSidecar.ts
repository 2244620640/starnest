import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT, RESOURCES_DIR } from '../env.ts';
import { errorMessage, now } from '../utils.ts';

/**
 * TTS 常驻 sidecar 客户端（Kokoro / IndexTTS-2 共用同一套协议）
 *
 * 为什么常驻：一次性进程每句都要重新 import torch/onnxruntime + 加载模型
 * （Kokoro 0.3–0.6s，IndexTTS-2 十几秒）。常驻后模型只加载一次。
 *
 * 协议：stdin/stdout 按行 JSON（见 scripts/kokoro-sidecar.py、scripts/indextts-sidecar.py）。
 * 生命周期：首次请求懒启动 → 空闲 `idleMs` 自动 shutdown → 崩溃后下次请求自动重启。
 */

const REQUEST_TIMEOUT_MS = 180_000;

export interface SidecarConfig {
  /** 稳定标识，日志与状态里用 */
  id: 'kokoro' | 'indextts';
  /** python 脚本绝对路径 */
  script: string;
  /** 启动超时（IndexTTS-2 要十几秒） */
  startTimeoutMs: number;
  /** 空闲多久自动关闭（毫秒） */
  idleMs: number;
  /** 额外环境变量 */
  env: (ctx: { python: string }) => Record<string, string>;
}

export interface SidecarSynthRequest {
  id: string;
  text: string;
  out: string;
  voice?: string;
  speed?: number;
  lang?: string;
  emotion?: string | null;
  emotionAlpha?: number;
}

export interface SidecarSynthResult {
  out: string;
  voice: string;
  lang?: string;
  sampleRate?: number;
  durationMs: number;
  elapsedMs: number;
  bytes: number;
}

interface Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class PyTtsSidecar {
  private readonly config: SidecarConfig;
  private child: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private pending = new Map<string, Pending>();
  private buffer = '';
  private stderrTail: string[] = [];
  private idleTimer: NodeJS.Timeout | null = null;
  private ready = false;
  private lastStatus = '';
  private voices: string[] = [];
  private device = '';
  private vramGb = 0;

  constructor(config: SidecarConfig) {
    this.config = config;
  }

  async ensure(python: string, extraEnv: Record<string, string>): Promise<void> {
    if (this.ready && this.child) return;
    if (this.starting) return this.starting;
    this.starting = new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        this.teardown();
        reject(new Error(message));
      };
      const child = spawn(python, [this.config.script], {
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
          ...this.config.env({ python }),
          ...extraEnv,
        },
      });
      this.child = child;
      this.ready = false;
      this.buffer = '';

      const timer = setTimeout(
        () => fail(`${this.config.id} sidecar 启动超时（>${Math.round(this.config.startTimeoutMs / 1000)}s）`),
        this.config.startTimeoutMs,
      );

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        this.buffer += chunk;
        let index = this.buffer.indexOf('\n');
        while (index >= 0) {
          const line = this.buffer.slice(0, index).trim();
          this.buffer = this.buffer.slice(index + 1);
          index = this.buffer.indexOf('\n');
          if (line) this.handleLine(line, () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          }, fail);
        }
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        for (const line of String(chunk).split(/\r?\n/)) {
          if (!line.trim()) continue;
          this.stderrTail.push(line.trim());
          if (this.stderrTail.length > 30) this.stderrTail.shift();
        }
      });
      child.once('error', (err) => fail(`${this.config.id} sidecar 启动失败：${errorMessage(err)}`));
      child.once('exit', (code) => {
        const tail = this.stderrTail.slice(-3).join(' | ');
        this.teardown();
        for (const [, item] of this.pending) {
          clearTimeout(item.timer);
          item.reject(new Error(`${this.config.id} sidecar 退出（code=${code}）${tail ? `：${tail}` : ''}`));
        }
        this.pending.clear();
        if (!settled) fail(`${this.config.id} sidecar 启动即退出（code=${code}）${tail ? `：${tail}` : ''}`);
      });
    }).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private handleLine(line: string, onReady: () => void, fail: (message: string) => void): void {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (data.event === 'ready') {
      this.ready = true;
      this.voices = Array.isArray(data.voices) ? (data.voices as string[]) : [];
      this.device = String(data.device ?? '');
      this.vramGb = Number(data.vramGb ?? 0);
      this.lastStatus = 'ready';
      onReady();
      return;
    }
    if (data.event === 'status') {
      this.lastStatus = String(data.message ?? '');
      return;
    }
    if (data.event === 'error') {
      fail(String(data.error ?? `${this.config.id} sidecar 报错`));
      return;
    }
    const id = typeof data.id === 'string' ? data.id : '';
    if (!id) return;
    const item = this.pending.get(id);
    if (!item) return;
    this.pending.delete(id);
    clearTimeout(item.timer);
    item.resolve(data);
  }

  private teardown(): void {
    this.ready = false;
    this.child = null;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleShutdown(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop(), this.config.idleMs);
    this.idleTimer.unref?.();
  }

  async synth(request: SidecarSynthRequest): Promise<SidecarSynthResult> {
    const child = this.child;
    if (!child || !this.ready) throw new Error(`${this.config.id} sidecar 未就绪`);
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(request.id);
        reject(new Error(`${this.config.id} 合成超时（>${REQUEST_TIMEOUT_MS / 1000}s）`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(request.id, { resolve, reject, timer });
      try {
        child.stdin?.write(`${JSON.stringify({ cmd: 'synth', ...request })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(request.id);
        reject(new Error(`写入 sidecar 失败：${errorMessage(err)}`));
      }
    });
    this.scheduleIdleShutdown();
    if (response.ok !== true) throw new Error(String(response.error ?? `${this.config.id} 合成失败`));
    return {
      out: String(response.out ?? request.out),
      voice: String(response.voice ?? request.voice ?? ''),
      lang: response.lang ? String(response.lang) : request.lang,
      sampleRate: Number(response.sampleRate ?? 0) || undefined,
      durationMs: Number(response.durationMs ?? 0),
      elapsedMs: Number(response.elapsedMs ?? 0),
      bytes: Number(response.bytes ?? 0),
    };
  }

  stop(): void {
    const child = this.child;
    this.teardown();
    if (!child) return;
    try {
      child.stdin?.write('{"cmd":"shutdown"}\n');
    } catch {
      /* ignore */
    }
    setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, 800).unref?.();
  }

  isReady(): boolean {
    return this.ready && Boolean(this.child);
  }

  state(): { ready: boolean; voices: string[]; device: string; vramGb: number; status: string } {
    return { ready: this.isReady(), voices: this.voices, device: this.device, vramGb: this.vramGb, status: this.lastStatus };
  }
}

/* ------------------------------------------------------------------ 实例 */

// 打包后 sidecar 脚本在 resources/scripts（APP_ROOT 会指到解压根目录，那里没有 scripts）
const SCRIPTS = path.join(RESOURCES_DIR || APP_ROOT, 'scripts');

export const kokoroSidecar = new PyTtsSidecar({
  id: 'kokoro',
  script: path.join(SCRIPTS, 'kokoro-sidecar.py'),
  startTimeoutMs: 30_000,
  idleMs: Number(process.env.STARNEST_TTS_IDLE_MS) > 0 ? Number(process.env.STARNEST_TTS_IDLE_MS) : 5 * 60_000,
  env: ({ python }) => ({
    STARNEST_KOKORO_MODEL: process.env.STARNEST_KOKORO_MODEL ?? '',
    STARNEST_KOKORO_VOICES: process.env.STARNEST_KOKORO_VOICES ?? '',
    STARNEST_PYTHON: python,
    PYTHONPATH: [path.join(SCRIPTS, 'tts-shims'), process.env.PYTHONPATH ?? ''].filter(Boolean).join(path.delimiter),
  }),
});

export const indexttsSidecar = new PyTtsSidecar({
  id: 'indextts',
  script: path.join(SCRIPTS, 'indextts-sidecar.py'),
  startTimeoutMs: 240_000,
  idleMs: Number(process.env.STARNEST_INDEXTTS_IDLE_MS) > 0 ? Number(process.env.STARNEST_INDEXTTS_IDLE_MS) : 10 * 60_000,
  env: ({ python }) => ({
    STARNEST_INDEXTTS_ROOT: process.env.STARNEST_INDEXTTS_ROOT ?? '',
    STARNEST_INDEXTTS_MODEL: process.env.STARNEST_INDEXTTS_MODEL ?? '',
    STARNEST_TTS_VOICES_DIR: process.env.STARNEST_TTS_VOICES_DIR ?? '',
    STARNEST_INDEXTTS_FP16: process.env.STARNEST_INDEXTTS_FP16 ?? '1',
    STARNEST_PYTHON: python,
    // 辅助权重（w2v-bert / BigVGAN / CAMPPlus / MaskGCT）要在首启时自动下，必须确保 HF 联网打开：
    // 宿主若从带 HF_HUB_OFFLINE=1 的终端启动（DSH / CI 常见），huggingface_hub 会直接报 LocalEntryNotFoundError。
    HF_HUB_OFFLINE: process.env.STARNEST_INDEXTTS_OFFLINE === '1' ? '1' : '0',
    HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://hf-mirror.com',
    // Xet 仓库会被 hf-mirror 重定向到 cas-bridge.xethub.hf.co，国内常读超时 → 强制走普通 HTTP
    HF_HUB_DISABLE_XET: '1',
    PYTHONPATH: [path.join(SCRIPTS, 'tts-shims'), process.env.PYTHONPATH ?? ''].filter(Boolean).join(path.delimiter),
  }),
});

export function sidecarState(): { kokoro: boolean; indextts: boolean } {
  return { kokoro: kokoroSidecar.isReady(), indextts: indexttsSidecar.isReady() };
}

/** 声音时长（毫秒），从 WAV 头推算；sidecar 已给时优先用它的 */
export function wavDurationMs(file: string): number {
  try {
    const buf = fs.readFileSync(file);
    if (buf.length <= 44) return 0;
    const byteRate = buf.readUInt32LE(28);
    if (!byteRate) return 0;
    return Math.round(((buf.length - 44) / byteRate) * 1000);
  } catch {
    return 0;
  }
}

export function nowMs(): number {
  return now();
}
