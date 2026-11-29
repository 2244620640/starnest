import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { errorMessage, now, sleep } from '../../utils.ts';
import { ensureBrowserDirs, PROFILE_DIR, sweepStaleProfiles } from './config.ts';

/**
 * 极简 CDP（Chrome DevTools Protocol）驱动：真实启动 Edge / Chrome，用 WebSocket 直连页面目标。
 *
 * 设计取舍：
 * - 不引入 puppeteer / playwright（项目约定「不新增依赖」）；Node 24 自带全局 WebSocket，够用。
 * - 每个会话一个全新的临时 user-data-dir，避免污染用户日常浏览器配置；结束时整棵进程树
 *   taskkill /T /F 并删除 profile。
 * - 只用于「打开页面 → 等加载 → 读标题/文本/图片 → 截图」这类只读操作，不注入脚本、不改页面。
 * - 任何一步失败都抛 BrowserError，由上层 pipeline 决定是否降级成纯 HTTP 抓取。
 */

/** 浏览器启动 / CDP 交互错误 */
export class BrowserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserError';
  }
}

export interface BrowserImage {
  url: string;
  width: number;
  height: number;
  alt?: string;
}

/** 本机可用的 Chromium 内核浏览器候选（按优先级） */
const BROWSER_CANDIDATES = [
  process.env.STARNEST_BROWSER_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/microsoft-edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

/** 找本机浏览器可执行文件；找不到返回 null */
export function findBrowserExecutable(): string | null {
  for (const candidate of BROWSER_CANDIDATES) {
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* 无权限等忽略 */
    }
  }
  return null;
}

/** 浏览器是否可用（供 /api/agent/config 或文档排查用） */
export function browserAvailability(): { available: boolean; executable?: string } {
  const executable = findBrowserExecutable();
  return executable ? { available: true, executable } : { available: false };
}

/* ------------------------------------------------------------------ 小工具 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0 StarNestAgent/1.0';

export const BROWSER_UA = UA;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('无法分配调试端口'))));
    });
  });
}

function normalizeFileUrl(url: string): string {
  return url.startsWith('file:///') ? url : url;
}

/* ------------------------------------------------------------------ 临时 profile 清理 */

/** 关闭失败 / 文件句柄延迟时挂起的 profile 目录，下次启动兜底再清 */
const pendingProfileCleanups = new Set<string>();
let pendingFlushTimer: NodeJS.Timeout | null = null;
let pendingFlushStopAt = 0;

/** 有挂起目录时每 2.5s 重试一次（最长 3 分钟），清空后自动停止 */
function schedulePendingFlush(): void {
  if (pendingFlushTimer) return;
  pendingFlushStopAt = Date.now() + 3 * 60 * 1000;
  pendingFlushTimer = setInterval(() => {
    void flushPendingProfileCleanups();
    if (!pendingProfileCleanups.size) {
      if (pendingFlushTimer) clearInterval(pendingFlushTimer);
      pendingFlushTimer = null;
      return;
    }
    if (Date.now() > pendingFlushStopAt && pendingFlushTimer) {
      clearInterval(pendingFlushTimer);
      pendingFlushTimer = null;
    }
  }, 2500);
  pendingFlushTimer.unref?.();
}

/**
 * 删除一次运行产生的临时 profile（Windows 上 Edge 退出后文件句柄可能延迟释放）。
 * 返回 false 表示本次没删掉：会加入挂起队列，5 秒后与下次启动时再试，不会阻塞调用方。
 */
export async function cleanupProfileDir(profileDir: string, attempts = 25): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
      pendingProfileCleanups.delete(profileDir);
      return true;
    } catch {
      if (attempt === attempts - 1) break;
      await sleep(400);
    }
  }
  if (fs.existsSync(profileDir)) {
    pendingProfileCleanups.add(profileDir);
    schedulePendingFlush();
    return false;
  }
  return true;
}

/** 尝试清理挂起队列（浏览器每次启动 / 关闭后调用） */
export async function flushPendingProfileCleanups(): Promise<void> {
  for (const dir of [...pendingProfileCleanups]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      pendingProfileCleanups.delete(dir);
    } catch {
      /* 继续挂着 */
    }
  }
  if (!pendingProfileCleanups.size && pendingFlushTimer) {
    clearInterval(pendingFlushTimer);
    pendingFlushTimer = null;
  }
}

/** 等待子进程退出（超时返回 false，不抛错） */
async function waitForProcessExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null) return true;
  return Promise.race([
    new Promise<boolean>((resolve) => proc.once('exit', () => resolve(true))),
    sleep(timeoutMs).then(() => false),
  ]);
}

/* ------------------------------------------------------------------ CDP 连接 */

interface CdpEventMessage {
  method?: string;
  params?: Record<string, unknown>;
  id?: number;
  result?: unknown;
  error?: { message?: string; code?: number };
}

class CdpConnection {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  private closed = false;
  onUnexpectedClose?: (reason: string) => void;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event: MessageEvent) => this.handleMessage(event));
    ws.addEventListener('close', () => this.handleClose('CDP 连接已关闭'));
    ws.addEventListener('error', () => this.handleClose('CDP 连接出错'));
  }

  static async connect(wsUrl: string, timeoutMs = 15_000): Promise<CdpConnection> {
    const ws = new WebSocket(wsUrl);
    const connection = new CdpConnection(ws);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new BrowserError(`连接 CDP WebSocket 超时（${wsUrl}）`)), timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onClose);
      };
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new BrowserError('连接 CDP WebSocket 失败（浏览器可能已退出）'));
      };
      const onClose = () => {
        cleanup();
        reject(new BrowserError('CDP WebSocket 在握手阶段被关闭'));
      };
      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    });
    return connection;
  }

  private handleMessage(event: MessageEvent): void {
    let message: CdpEventMessage;
    try {
      message = typeof event.data === 'string' ? (JSON.parse(event.data) as CdpEventMessage) : {};
    } catch {
      return;
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(new BrowserError(`CDP ${message.error.message ?? '调用失败'}（code=${message.error.code ?? '?'}）`));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (message.method) {
      const set = this.listeners.get(message.method);
      if (set) {
        for (const listener of [...set]) {
          try {
            listener(message.params ?? {});
          } catch {
            /* 监听器异常不影响协议 */
          }
        }
      }
    }
  }

  private handleClose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new BrowserError(reason));
    }
    this.pending.clear();
    this.onUnexpectedClose?.(reason);
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    if (this.closed) return Promise.reject(new BrowserError('CDP 连接已关闭'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BrowserError(`CDP 调用 ${method} 超时（${Math.round(timeoutMs / 1000)} 秒）`));
      }, Math.max(1000, timeoutMs));
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new BrowserError(`CDP 发送失败：${errorMessage(err)}`));
      }
    });
  }

  on(method: string, listener: (params: Record<string, unknown>) => void): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(listener);
    return () => set?.delete(listener);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

/* ------------------------------------------------------------------ 浏览器会话 */

export interface LaunchBrowserOptions {
  /** true=--headless=new；false=真实窗口（默认） */
  headless?: boolean;
  /** 启动后打开的初始地址，默认 about:blank */
  url?: string;
  /** 等待 CDP 就绪的上限，默认 20 秒 */
  timeoutMs?: number;
  /** 无头模式窗口大小（用于整页截图），默认 1280,900 */
  windowSize?: string;
}

export class BrowserSession {
  readonly mode: 'headed' | 'headless';
  readonly executable: string;
  readonly profileDir: string;
  readonly debugPort: number;
  private proc: ChildProcess;
  private connection: CdpConnection | null = null;
  private closing = false;
  private closed = false;
  private targetUrl = 'about:blank';

  private constructor(options: {
    mode: 'headed' | 'headless';
    executable: string;
    profileDir: string;
    debugPort: number;
    proc: ChildProcess;
  }) {
    this.mode = options.mode;
    this.executable = options.executable;
    this.profileDir = options.profileDir;
    this.debugPort = options.debugPort;
    this.proc = options.proc;
  }

  /** 启动浏览器并连上第一个页面 target */
  static async launch(options: LaunchBrowserOptions = {}): Promise<BrowserSession> {
    ensureBrowserDirs();
    void flushPendingProfileCleanups();
    try {
      sweepStaleProfiles();
    } catch {
      /* 扫描失败不影响本次启动 */
    }
    const executable = findBrowserExecutable();
    if (!executable) {
      throw new BrowserError(
        '未找到 Edge / Chrome 浏览器（可设环境变量 STARNEST_BROWSER_PATH 指向 msedge.exe / chrome.exe）',
      );
    }
    const headless = options.headless === true;
    const mode: 'headed' | 'headless' = headless ? 'headless' : 'headed';
    const debugPort = await freePort();
    const profileDir = path.join(
      PROFILE_DIR,
      `run-${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    );
    fs.mkdirSync(profileDir, { recursive: true });

    const args = [
      `--remote-debugging-port=${debugPort}`,
      `--remote-allow-origins=*`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-breakpad',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
      '--disable-features=msEdgeSidebarV2,msEdgeCollections,msEdgeWorkspaces,msEdgeGuidedSwitcher',
      '--disable-popup-blocking',
      ...(headless
        ? ['--headless=new', `--window-size=${options.windowSize ?? '1280,900'}`, '--hide-scrollbars', '--mute-audio']
        : ['--start-maximized', '--window-position=80,60']),
      options.url ?? 'about:blank',
    ];

    let proc: ChildProcess;
    try {
      proc = spawn(executable, args, {
        stdio: 'ignore',
        windowsHide: true,
        detached: false,
      });
      proc.unref();
    } catch (err) {
      await cleanupProfileDir(profileDir);
      throw new BrowserError(`启动浏览器失败：${errorMessage(err)}`);
    }

    const exitPromise = new Promise<string>((resolve) => {
      proc.once('exit', (code) => resolve(`浏览器进程提前退出（code=${code ?? '?'}）`));
      proc.once('error', (err) => resolve(`浏览器进程错误：${errorMessage(err)}`));
    });

    const session = new BrowserSession({ mode, executable, profileDir, debugPort, proc });
    try {
      const target = await session.waitForDevtoolsEndpoint(options.timeoutMs ?? 20_000, exitPromise);
      session.connection = await CdpConnection.connect(target.webSocketDebuggerUrl, 10_000);
      session.targetUrl = target.url;
      session.connection.onUnexpectedClose = (reason) => {
        if (!session.closing) session.lastError = reason;
      };
      await session.connection.send('Page.enable', {}, 10_000);
      await session.connection.send('Runtime.enable', {}, 10_000);
      return session;
    } catch (err) {
      await session.close();
      throw err instanceof BrowserError ? err : new BrowserError(`连接浏览器失败：${errorMessage(err)}`);
    }
  }

  lastError?: string;
  /** close() 后临时 profile 是否已删除（false 表示已加入后台重试队列） */
  profileCleaned = true;
  profileCleanupWarning?: string;

  /** 浏览器是否仍存活 */
  get alive(): boolean {
    return !this.closed && this.proc.exitCode === null;
  }

  private async waitForDevtoolsEndpoint(
    timeoutMs: number,
    exitPromise: Promise<string>,
  ): Promise<{ webSocketDebuggerUrl: string; url: string }> {
    const start = Date.now();
    const base = `http://127.0.0.1:${this.debugPort}`;
    let lastDetail = '';
    while (Date.now() - start < timeoutMs) {
      if (this.proc.exitCode !== null) {
        const detail = await Promise.race([exitPromise, Promise.resolve('进程已退出')]);
        throw new BrowserError(`浏览器启动失败：${detail}`);
      }
      try {
        const versionRes = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(2000) });
        if (!versionRes.ok) throw new Error(`HTTP ${versionRes.status}`);
        const targetsRes = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(2000) });
        if (targetsRes.ok) {
          const list = (await targetsRes.json()) as Array<{
            type?: string;
            url?: string;
            webSocketDebuggerUrl?: string;
          }>;
          const page = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
          if (page?.webSocketDebuggerUrl) {
            return { webSocketDebuggerUrl: page.webSocketDebuggerUrl, url: page.url ?? 'about:blank' };
          }
        }
        // 没有页面时尝试主动开一个
        try {
          const created = await fetch(`${base}/json/new?about:blank`, {
            method: 'PUT',
            signal: AbortSignal.timeout(3000),
          });
          if (created.ok) {
            const page = (await created.json()) as { webSocketDebuggerUrl?: string; url?: string };
            if (page.webSocketDebuggerUrl) {
              return { webSocketDebuggerUrl: page.webSocketDebuggerUrl, url: page.url ?? 'about:blank' };
            }
          }
        } catch {
          /* Edge 旧版本不支持 PUT /json/new，继续轮询 /json/list */
        }
      } catch (err) {
        lastDetail = errorMessage(err);
      }
      await sleep(250);
    }
    throw new BrowserError(
      `等待浏览器 CDP 就绪超时（${Math.round(timeoutMs / 1000)} 秒）${lastDetail ? `：${lastDetail}` : ''}`,
    );
  }

  private requireConnection(): CdpConnection {
    if (this.closed || !this.connection) {
      throw new BrowserError(this.lastError ?? '浏览器会话已关闭');
    }
    return this.connection;
  }

  /** 打开地址并等待加载完成 */
  async navigate(url: string, timeoutMs = 25_000): Promise<void> {
    if (!/^https?:\/\//i.test(url) && !url.startsWith('about:blank') && !url.startsWith('file://')) {
      throw new BrowserError(`不支持的地址：${url.slice(0, 120)}（只允许 http/https）`);
    }
    const connection = this.requireConnection();
    const result = await connection.send<{ frameId?: string; errorText?: string }>(
      'Page.navigate',
      { url: normalizeFileUrl(url) },
      timeoutMs,
    );
    if (result?.errorText) throw new BrowserError(`打开页面失败：${result.errorText}`);
    this.targetUrl = url;
    await this.waitForLoad(timeoutMs);
  }

  /** 轮询 document.readyState，直到 complete（或 interactive 且正文已渲染）或超时 */
  async waitForLoad(timeoutMs = 20_000): Promise<void> {
    const start = Date.now();
    let lastState = '';
    while (Date.now() - start < timeoutMs) {
      try {
        const info = await this.evaluate<{ state?: string; chars?: number }>(
          `(() => ({ state: document.readyState, chars: (document.body ? (document.body.innerText || '') : '').length }))()`,
          5000,
        );
        lastState = typeof info?.state === 'string' ? info.state : '';
        const chars = Number(info?.chars) || 0;
        // 不少 wiki 页面会被统计/字体/广告请求拖住 readyState 一直是 interactive，
        // 只要正文已经渲染出来（>200 字）就给一点 settle 时间直接进入提取，避免 25s 超时。
        if (lastState === 'complete' || (lastState === 'interactive' && chars > 200 && Date.now() - start > 1200)) {
          await sleep(350);
          return;
        }
      } catch {
        /* 页面跳转中执行上下文会被销毁，重试即可 */
      }
      await sleep(120);
    }
    throw new BrowserError(`等待页面加载超时（${Math.round(timeoutMs / 1000)} 秒，lastState=${lastState || '?'}）`);
  }

  /** 在页面上下文求值（返回 JSON 可序列化的值） */
  async evaluate<T = unknown>(expression: string, timeoutMs = 15_000): Promise<T> {
    const connection = this.requireConnection();
    const result = await connection.send<{
      result?: { value?: unknown; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true, userGesture: false },
      timeoutMs,
    );
    if (result?.exceptionDetails) {
      throw new BrowserError(
        `页面脚本执行失败：${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? '未知错误'}`,
      );
    }
    return result?.result?.value as T;
  }

  /** 当前页面标题 */
  async getTitle(): Promise<string> {
    try {
      const title = await this.evaluate<string>('document.title || ""');
      return typeof title === 'string' ? title.trim().slice(0, 300) : '';
    } catch {
      return '';
    }
  }

  /** 当前页面地址 */
  async getUrl(): Promise<string> {
    try {
      const url = await this.evaluate<string>('location.href');
      return typeof url === 'string' ? url : this.targetUrl;
    } catch {
      return this.targetUrl;
    }
  }

  /** 正文纯文本（已做基础清洗；调用方负责按 maxPageChars 截断） */
  async getText(): Promise<string> {
    const raw = await this.evaluate<string>(
      `(() => {
        const body = document.body || document.documentElement;
        if (!body) return '';
        const text = typeof body.innerText === 'string' ? body.innerText : body.textContent || '';
        return text.slice(0, 200000);
      })()`,
    );
    return cleanPageText(typeof raw === 'string' ? raw : '');
  }

  /** 页面图片候选（过滤 data:/svg/logo/icon 与已知小图） */
  async getImages(): Promise<BrowserImage[]> {
    const list = await this.evaluate<Array<{ url?: string; width?: number; height?: number; alt?: string }>>(
      `(() => {
        const out = [];
        const seen = new Set();
        const push = (src, width, height, alt) => {
          if (typeof src !== 'string' || !src) return;
          if (!/^https?:/i.test(src) && !/^file:/i.test(src)) return;
          if (/\\.svg(\\?|$)/i.test(src)) return;
          if (/(^|[/_.-])(logo|icon|avatar|sprite|favicon)([/_.-]|$)/i.test(src)) return;
          if (seen.has(src)) return;
          const w = Number(width) || 0;
          const h = Number(height) || 0;
          if (w > 0 && h > 0 && (w < 200 || h < 200)) return;
          seen.add(src);
          out.push({ url: src, width: w, height: h, alt: typeof alt === 'string' ? alt.slice(0, 120) : '' });
        };
        for (const img of document.querySelectorAll('img')) {
          push(img.currentSrc || img.src, img.naturalWidth || img.width, img.naturalHeight || img.height, img.alt);
        }
        for (const source of document.querySelectorAll('picture source')) {
          const srcset = source.getAttribute('srcset') || '';
          const first = srcset.split(',')[0]?.trim().split(/\\s+/)[0];
          if (first) { try { push(new URL(first, location.href).href, 0, 0, ''); } catch {} }
        }
        const og = document.querySelector('meta[property="og:image"], meta[name="og:image"]');
        if (og) {
          const content = og.getAttribute('content') || '';
          if (content) { try { push(new URL(content, location.href).href, 0, 0, 'og:image'); } catch {} }
        }
        return out;
      })()`,
    );
    if (!Array.isArray(list)) return [];
    const out: BrowserImage[] = [];
    for (const item of list) {
      if (!item || typeof item.url !== 'string') continue;
      out.push({
        url: item.url,
        width: Number(item.width) || 0,
        height: Number(item.height) || 0,
        alt: typeof item.alt === 'string' && item.alt ? item.alt : undefined,
      });
    }
    return out;
  }

  /** 页面截图（调试 / 自检用） */
  async screenshot(file: string): Promise<{ file: string; bytes: number }> {
    const connection = this.requireConnection();
    const result = await connection.send<{ data?: string }>('Page.captureScreenshot', { format: 'png' }, 20_000);
    const data = result?.data;
    if (!data) throw new BrowserError('截图失败：浏览器没有返回图片数据');
    const buffer = Buffer.from(data, 'base64');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buffer);
    return { file, bytes: buffer.length };
  }

  /** 关闭页面连接 + 杀掉整棵进程树 + 删除临时 profile（幂等） */
  async close(): Promise<void> {
    if (this.closed || this.closing) return;
    this.closing = true;
    try {
      this.connection?.close();
    } catch {
      /* ignore */
    }
    this.connection = null;
    const pid = this.proc.pid;
    if (pid && this.proc.exitCode === null) {
      if (process.platform === 'win32') {
        try {
          spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
            timeout: 8000,
          });
        } catch {
          /* ignore */
        }
      }
      try {
        if (this.proc.exitCode === null) this.proc.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      let exited = await waitForProcessExit(this.proc, 8000);
      if (!exited) {
        // 安全软件 / 系统繁忙时 taskkill 可能延迟生效：再杀一次并继续等
        if (process.platform === 'win32') {
          try {
            spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore',
              timeout: 5000,
            });
          } catch {
            /* ignore */
          }
        }
        try {
          this.proc.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        exited = await waitForProcessExit(this.proc, 4000);
      }
    }
    this.closed = true;
    // 运行结束统一删除本次 profile；删不掉时加入挂起队列（5 秒后 + 下次启动再清）
    this.profileCleaned = await cleanupProfileDir(this.profileDir);
    if (!this.profileCleaned) {
      this.profileCleanupWarning = `临时 profile 暂未删除（${this.profileDir}），已加入后台清理队列`;
      void flushPendingProfileCleanups();
    }
  }
}

/* ------------------------------------------------------------------ 正文清洗 */
export function cleanPageText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b-\u200f\u2028\u2029\ufeff]/g, '')
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 便于诊断：把地址截短 */
export function shortUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`.slice(0, 120);
  } catch {
    return url.slice(0, 120);
  }
}
