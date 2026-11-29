import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../env.ts';
import { now } from '../utils.ts';

/**
 * 独立输入（Independent Input）sidecar 客户端。
 *
 * 上游：dsh-independent-input（MIT，https://github.com/dongcaodeliyu/dsh-independent-input）。
 * 星巢只复用它的「输入」这一层：一个常驻 Windows PowerShell 5.1 STA 子进程，
 * 通过 UIA / 窗口消息操作目标窗口，**不移动主人真实光标、不抢键盘焦点**。
 *
 * 协议：按行 JSON。请求 `{ id, cmd, ...args }`，响应 `{ id, ok, result | error }`，
 * 启动后先发一行 `{ event: 'ready' }`。
 *
 * 安全边界：
 * - 所有输入动作必须带目标 hwnd；没有 hwnd 直接拒绝。
 * - physical 模式在星巢里恒定禁用（会动真实鼠标 / 抢焦点）。
 * - 总开关关闭时引擎不启动，任何动作都返回「已关闭」。
 */

const SIDECAR_SCRIPT = path.join(PATHS.appRoot, 'assets', 'independent-input', 'sidecar.ps1');
const SHOT_DIR = path.join(PATHS.data, 'independent-input', 'shots');

export const INPUT_ACTIONS = [
  'status',
  'windows',
  'capture',
  'click',
  'type',
  'key',
  'scroll',
  'drag',
  'move',
  'pause',
  'resume',
  'overlay',
] as const;

export type InputAction = (typeof INPUT_ACTIONS)[number];

export const CURSOR_STYLES = [
  'pointer',
  'work',
  'unavailiable',
  'link',
  'text',
  'cross',
  'busy',
  'move',
  'vert',
  'horz',
  'help',
  'handwriting',
  'dgn1',
  'dgn2',
  'alternate',
] as const;

export type CursorStyle = (typeof CURSOR_STYLES)[number];

export interface IndependentInputSettings {
  /** 总开关：关闭后引擎不启动、任何动作都不执行 */
  enabled: boolean;
  /** companion：AI 光标一直显示；clean：动作后自动收起 */
  cursorMode: 'companion' | 'clean';
  /** clean 模式收起前的停留毫秒 */
  cursorHoldMs: number;
  /** AI 光标边长（24–192） */
  cursorSize: number;
}

export const DEFAULT_INPUT_SETTINGS: IndependentInputSettings = {
  enabled: false,
  cursorMode: 'companion',
  cursorHoldMs: 2600,
  cursorSize: 64,
};

export function normalizeInputSettings(
  input: Partial<IndependentInputSettings> | null | undefined,
  fallback: IndependentInputSettings = DEFAULT_INPUT_SETTINGS,
): IndependentInputSettings {
  const merged = { ...fallback, ...(input ?? {}) };
  const mode = merged.cursorMode === 'clean' ? 'clean' : 'companion';
  const hold = Number(merged.cursorHoldMs);
  const size = Number(merged.cursorSize);
  return {
    enabled: typeof merged.enabled === 'boolean' ? merged.enabled : fallback.enabled,
    cursorMode: mode,
    cursorHoldMs: Number.isFinite(hold) ? Math.max(300, Math.min(10_000, Math.round(hold))) : fallback.cursorHoldMs,
    cursorSize: Number.isFinite(size) ? Math.max(24, Math.min(192, Math.round(size))) : fallback.cursorSize,
  };
}

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolvePowerShell(): string {
  const explicit = process.env.STARNEST_INPUT_POWERSHELL;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const system = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  return fs.existsSync(system) ? system : 'powershell.exe';
}

/** sidecar 是否可用（非 Windows 或脚本缺失时整体降级为「不可用」） */
export function independentInputAvailable(): { ok: boolean; reason?: string } {
  if (process.platform !== 'win32') return { ok: false, reason: '独立输入仅支持 Windows' };
  if (!fs.existsSync(SIDECAR_SCRIPT)) return { ok: false, reason: `找不到 sidecar 脚本：${SIDECAR_SCRIPT}` };
  return { ok: true };
}

export class IndependentInputEngine {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private ready = false;
  private starting: Promise<void> | null = null;
  private seq = 0;
  private pending = new Map<number, PendingRequest>();
  private buffer = '';
  private stderrTail = '';
  private settings: IndependentInputSettings;
  private lastError = '';

  constructor(settings: IndependentInputSettings) {
    this.settings = normalizeInputSettings(settings);
  }

  get current(): IndependentInputSettings {
    return { ...this.settings };
  }

  get running(): boolean {
    return this.ready && this.proc !== null && this.proc.exitCode === null;
  }

  get lastErrorMessage(): string {
    return this.lastError;
  }

  applySettings(next: IndependentInputSettings): void {
    this.settings = normalizeInputSettings(next);
    if (!this.settings.enabled) {
      this.stop();
      return;
    }
    // 引擎已在跑就热更新光标参数，不重启进程
    if (this.running) {
      void this.request('setCursorSize', { size: this.settings.cursorSize }, 8000).catch(() => undefined);
      void this.request(
        'setCursorMode',
        { mode: this.settings.cursorMode, holdMs: this.settings.cursorHoldMs },
        8000,
      ).catch(() => undefined);
    }
  }

  private async ensure(): Promise<void> {
    if (this.running) return;
    if (this.starting) return this.starting;
    this.starting = this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async start(): Promise<void> {
    const available = independentInputAvailable();
    if (!available.ok) throw new Error(available.reason ?? '独立输入不可用');
    this.stopProcess();
    this.ready = false;
    this.buffer = '';
    this.stderrTail = '';
    fs.mkdirSync(SHOT_DIR, { recursive: true });

    const proc = spawn(resolvePowerShell(), [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-STA',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      SIDECAR_SCRIPT,
    ], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        DSH_INPUT_CURSOR_MODE: this.settings.cursorMode,
        DSH_INPUT_CURSOR_HOLD_MS: String(this.settings.cursorHoldMs),
        DSH_INPUT_CURSOR_SIZE: String(this.settings.cursorSize),
        DSH_INPUT_CURSOR_STYLE: 'pointer',
      },
    });

    this.proc = proc;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => this.onData(chunk));
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-4000);
    });
    proc.on('error', (error) => this.failAll(new Error(`独立输入进程启动失败：${error.message}`)));
    proc.on('exit', (code, signal) => {
      this.ready = false;
      this.proc = null;
      const detail = this.stderrTail ? `：${this.stderrTail.slice(-600)}` : '';
      this.failAll(new Error(`独立输入进程退出（code=${code} signal=${signal}）${detail}`));
    });

    const startedAt = now();
    while (!this.ready) {
      if (!this.proc || this.proc.exitCode !== null) {
        throw new Error(`独立输入没起来：${this.stderrTail.slice(-800) || '进程已退出'}`);
      }
      if (now() - startedAt > 30_000) {
        this.stopProcess();
        throw new Error(`独立输入启动超时（首次要编译 C#，约 2–5 秒）：${this.stderrTail.slice(-800) || '没收到 ready'}`);
      }
      await sleep(80);
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf('\n');
      if (!line) continue;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (message.event === 'ready') {
        this.ready = true;
        continue;
      }
      const id = Number(message.id);
      const pending = this.pending.get(id);
      if (!pending) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (message.ok) {
        pending.resolve((message.result ?? {}) as Record<string, unknown>);
      } else {
        pending.reject(new Error(String(message.error ?? '独立输入返回错误')));
      }
    }
  }

  private failAll(error: Error): void {
    this.lastError = error.message;
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  async request(
    cmd: string,
    args: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<Record<string, unknown>> {
    if (!this.settings.enabled) throw new Error('独立输入总开关已关闭');
    await this.ensure();
    const id = ++this.seq;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`独立输入超时：${cmd}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc?.stdin.write(`${JSON.stringify({ id, cmd, ...args })}\n`);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private stopProcess(): void {
    const proc = this.proc;
    this.proc = null;
    this.ready = false;
    if (!proc) return;
    try {
      proc.stdin.end();
    } catch {
      /* 忽略 */
    }
    try {
      proc.kill();
    } catch {
      /* 忽略 */
    }
  }

  stop(): void {
    this.stopProcess();
    this.buffer = '';
  }
}

/* ------------------------------------------------------------------ 结果文案 */

/** 把 sidecar 原始结果翻译成一句中文，供对话气泡 / 界面展示 */
export function describeInputResult(action: string, result: Record<string, unknown>): string {
  if (result.paused) {
    return '主人已暂停接管输入，这次动作没有执行。等主人说「继续」再恢复。';
  }
  if (result.ok === false) {
    const reason = String(result.reason ?? '未知原因');
    const note = result.note ? `（${String(result.note)}）` : '';
    return `没完成：${reason}${note}`;
  }
  if (action === 'capture') return `截图已保存：${String(result.path ?? '')}`;
  if (action === 'move' || action === 'overlay') {
    if (result.visible === false) return 'AI 光标已隐藏，主人真实光标没动。';
    const modeText = result.cursorMode === 'clean' ? '整洁模式（动作后自动收起）' : '陪伴模式（一直显示）';
    return `AI 光标在 (${String(result.x ?? '?')}, ${String(result.y ?? '?')})，${modeText}，主人真实光标没动。`;
  }
  if (action === 'type') {
    const via = String(result.via ?? '');
    if (via === 'wm_settext') return '已直接写入目标控件并回读确认，没有抢焦点。';
    return '已把文字投递给目标窗口，没有抢焦点。';
  }
  if (action === 'click') {
    const via = String(result.via ?? '');
    if (via === 'bm_click') return '已让按钮响应点击，没有移动鼠标、没有抢焦点。';
    if (via === 'uia' || via === 'uia-hwnd') return `已通过界面自动化点击：${String(result.name ?? '目标元素')}`;
    return `已向目标窗口投递点击${result.verified ? '（已确认）' : '（建议截图确认）'}，没有动真实鼠标。`;
  }
  if (action === 'key') return '已向目标窗口投递按键，没有抢焦点。';
  if (action === 'scroll') return '已向目标窗口投递滚轮，没有动真实鼠标。';
  if (action === 'drag') return '已向目标窗口投递拖拽，没有动真实鼠标。';
  return `已执行 ${action}。`;
}

/** 截图落盘目录（供路由写入 / 前端展示） */
export const INPUT_SHOT_DIR = SHOT_DIR;