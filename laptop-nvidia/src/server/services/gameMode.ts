import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS, resolveResource } from '../env.ts';
import { db } from '../db.ts';
import { now } from '../utils.ts';

/**
 * 游戏模式（笔记本端 P0 · 第 1 项）
 *
 * 为什么需要：2530/5080 这类 16GB 笔记本打游戏时 GPU 被吃满，AI 必须切到「CPU 零显存」档，
 * 同时降低截屏频率、关掉视觉模型。判断依据不能只看「全屏」——galgame / 模拟经营这类
 * 窗口化游戏很常见（本机实测《夏末盛开的花》就是 SDL 窗口 497×371），所以三条路任一命中即算游戏：
 *
 *   manual     用户手动开关（托盘/快捷键/API），最可靠
 *   whitelist  进程名或窗口标题匹配（一键「把当前窗口加为游戏」）
 *   fullscreen 前台窗口铺满显示器且无标题栏（3A 独占全屏最常见）
 *
 * 实现：常驻一个 PowerShell 监听进程（每 1.5s 输出一行前台窗口 JSON），
 * 这里只做解析 + 判定，不截图、不占显存（实测监听进程 CPU <1%）。
 */

const KV_WHITELIST = 'game.whitelist';
const KV_MANUAL = 'game.manual';
const KV_SETTINGS = 'game.settings';

/** 非游戏进程（防止把自己/浏览器/终端误判成游戏） */
const NOT_GAMES = new Set([
  'starnest',
  'electron',
  'node',
  'powershell',
  'pwsh',
  'cmd',
  'windowsterminal',
  'explorer',
  'chrome',
  'msedge',
  'firefox',
  'code',
  'devenv',
  'deepseek harness',
  'textinputhost',
  'applicationframehost',
  'systemsettings',
  'searchhost',
  'steamwebhelper',
  'taskmgr',
]);

export interface ForegroundInfo {
  pid: number;
  proc: string;
  title: string;
  cls: string;
  x: number;
  y: number;
  w: number;
  h: number;
  caption: boolean;
  fullscreen: boolean;
  ts: number;
}

export interface GameWhitelistEntry {
  kind: 'proc' | 'title';
  match: string;
  label?: string;
  createdAt: number;
}

export interface GameSettings {
  /** 游戏模式下建议的 Ollama num_gpu（0 = 纯 CPU） */
  numGpu: number;
  /** 游戏模式下截屏间隔（毫秒） */
  screenshotIntervalMs: number;
  /** 游戏模式下是否启用视觉模型（VLM 很吃 CPU，默认关） */
  visionEnabled: boolean;
  /** 台词模型（空 = 用环境变量/内置默认），如 qwen3:0.6b / qwen2.5:1.5b */
  chatModel: string;
  /** OCR 保险档（只调线程，不关 cls/不放大） */
  ocrSafe: boolean;
  /** 陪玩是否朗读（默认关：先只做文字，语音后续再开） */
  speakEnabled: boolean;
}

export interface GameState {
  mode: 'normal' | 'game';
  reason: 'manual' | 'whitelist' | 'fullscreen' | null;
  foreground: (ForegroundInfo & { isGame: boolean; matchedBy: string | null }) | null;
  /** 白名单里正在运行（窗口可见未最小化）的游戏窗口 */
  gameWindows: Array<{ proc: string; pid: number; hwnd: number; w: number; h: number }>;
  manual: boolean;
  whitelist: GameWhitelistEntry[];
  settings: GameSettings;
  watcher: { alive: boolean; lastSeenMs: number | null; error: string | null };
  updatedAt: number;
}

const DEFAULT_SETTINGS: GameSettings = {
  numGpu: 0,
  screenshotIntervalMs: 20_000,
  visionEnabled: false,
  chatModel: '',
  ocrSafe: false,
  speakEnabled: false,
};

/** 白名单落盘给监听器用（监听器每 1.5s 读一次，支持运行时新增/删除） */
function whitelistFilePath(): string {
  return path.join(PATHS.data, 'game-whitelist.json');
}

function writeWhitelistFile(list: GameWhitelistEntry[]): void {
  try {
    fs.mkdirSync(PATHS.data, { recursive: true });
    fs.writeFileSync(whitelistFilePath(), JSON.stringify(list), 'utf8');
  } catch {
    /* 落盘失败不阻塞 */
  }
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row?.value) return fallback;
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  db.prepare('INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)').run(
    key,
    JSON.stringify(value),
    now(),
  );
}

export function readWhitelist(): GameWhitelistEntry[] {
  const list = readJson<GameWhitelistEntry[]>(KV_WHITELIST, []);
  return Array.isArray(list) ? list.filter((e) => e && (e.kind === 'proc' || e.kind === 'title') && e.match) : [];
}

export function addWhitelist(entry: { kind: 'proc' | 'title'; match: string; label?: string }): GameWhitelistEntry[] {
  const kind = entry.kind === 'title' ? 'title' : 'proc';
  const match = String(entry.match ?? '').trim();
  if (!match) throw new Error('白名单匹配内容不能为空');
  const key = kind === 'proc' ? match.toLowerCase() : match.toLowerCase();
  const list = readWhitelist().filter((e) => !(e.kind === kind && e.match.toLowerCase() === key));
  list.push({ kind, match, label: entry.label?.trim() || match, createdAt: now() });
  writeJson(KV_WHITELIST, list);
  writeWhitelistFile(list);
  return list;
}

export function removeWhitelist(kind: 'proc' | 'title', match: string): GameWhitelistEntry[] {
  const key = String(match ?? '').trim().toLowerCase();
  const list = readWhitelist().filter((e) => !(e.kind === kind && e.match.toLowerCase() === key));
  writeJson(KV_WHITELIST, list);
  writeWhitelistFile(list);
  return list;
}

export function readManual(): boolean {
  return readJson<boolean>(KV_MANUAL, false) === true;
}

export function setManual(on: boolean): boolean {
  writeJson(KV_MANUAL, Boolean(on));
  return Boolean(on);
}

export function readSettings(): GameSettings {
  const raw = readJson<Partial<GameSettings>>(KV_SETTINGS, {});
  return {
    numGpu: Number.isInteger(raw.numGpu) ? Math.max(0, Math.min(999, Number(raw.numGpu))) : DEFAULT_SETTINGS.numGpu,
    screenshotIntervalMs:
      Number(raw.screenshotIntervalMs) >= 2000
        ? Math.min(120_000, Math.round(Number(raw.screenshotIntervalMs)))
        : DEFAULT_SETTINGS.screenshotIntervalMs,
    visionEnabled: raw.visionEnabled === undefined ? DEFAULT_SETTINGS.visionEnabled : Boolean(raw.visionEnabled),
    chatModel: typeof raw.chatModel === 'string' ? raw.chatModel.trim().slice(0, 80) : DEFAULT_SETTINGS.chatModel,
    ocrSafe: raw.ocrSafe === undefined ? DEFAULT_SETTINGS.ocrSafe : Boolean(raw.ocrSafe),
    speakEnabled: raw.speakEnabled === undefined ? DEFAULT_SETTINGS.speakEnabled : Boolean(raw.speakEnabled),
  };
}

/** 合并写入游戏设置（只覆盖传入字段） */
export function writeSettings(patch: Partial<GameSettings>): GameSettings {
  const current = readSettings();
  const next: GameSettings = {
    numGpu: Number.isInteger(patch.numGpu) ? Math.max(0, Math.min(999, Number(patch.numGpu))) : current.numGpu,
    screenshotIntervalMs:
      patch.screenshotIntervalMs && Number(patch.screenshotIntervalMs) >= 2000
        ? Math.min(120_000, Math.round(Number(patch.screenshotIntervalMs)))
        : current.screenshotIntervalMs,
    visionEnabled: patch.visionEnabled === undefined ? current.visionEnabled : Boolean(patch.visionEnabled),
    chatModel: patch.chatModel === undefined ? current.chatModel : String(patch.chatModel).trim().slice(0, 80),
    ocrSafe: patch.ocrSafe === undefined ? current.ocrSafe : Boolean(patch.ocrSafe),
    speakEnabled: patch.speakEnabled === undefined ? current.speakEnabled : Boolean(patch.speakEnabled),
  };
  writeJson(KV_SETTINGS, next);
  return next;
}

/* ------------------------------------------------------------------ 前台窗口监听 */

let watcher: ChildProcess | null = null;
let latest: ForegroundInfo | null = null;
let latestGameWindows: Array<{ proc: string; pid: number; hwnd: number; w: number; h: number }> = [];
let lastSeenMs: number | null = null;
let watcherError: string | null = null;
let restartTimer: NodeJS.Timeout | null = null;

function parseLine(line: string): void {
  const text = line.trim();
  if (!text.startsWith('{')) return;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return;
  }
  if (typeof raw.error === 'string') {
    watcherError = raw.error;
    return;
  }
  const pid = Number(raw.pid);
  const proc = String(raw.proc ?? '');
  if (!Number.isFinite(pid) || !proc) return;
  latest = {
    pid,
    proc,
    title: String(raw.title ?? ''),
    cls: String(raw.cls ?? ''),
    x: Number(raw.x) || 0,
    y: Number(raw.y) || 0,
    w: Number(raw.w) || 0,
    h: Number(raw.h) || 0,
    caption: Boolean(raw.caption),
    fullscreen: Boolean(raw.fullscreen),
    ts: Number(raw.ts) || now(),
  };
  const games = Array.isArray(raw.gameWindows) ? (raw.gameWindows as Array<Record<string, unknown>>) : [];
  latestGameWindows = games
    .map((g) => ({
      proc: String(g.proc ?? ''),
      pid: Number(g.pid) || 0,
      hwnd: Number(g.hwnd) || 0,
      w: Number(g.w) || 0,
      h: Number(g.h) || 0,
    }))
    .filter((g) => g.proc && g.pid > 0);
  lastSeenMs = now();
  watcherError = null;
}

function ensureWatcher(): void {
  if (watcher && !watcher.killed) return;
  const script = resolveResource('scripts', 'foreground-watch.ps1');
  try {
    watcher = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, STARNEST_WL_FILE: whitelistFilePath() },
      },
    );
    let buffer = '';
    watcher.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        parseLine(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
      }
      if (buffer.length > 8192) buffer = '';
    });
    watcher.stderr?.on('data', (chunk: Buffer) => {
      const msg = chunk.toString('utf8').trim();
      if (msg) watcherError = msg.slice(0, 300);
    });
    watcher.on('error', (err) => {
      watcherError = err.message;
    });
    watcher.on('exit', () => {
      watcher = null;
      // 监听器退出：3 秒后重启（游戏期间也不能断）
      if (!restartTimer) {
        restartTimer = setTimeout(() => {
          restartTimer = null;
          ensureWatcher();
        }, 3000);
        restartTimer.unref?.();
      }
    });
    watcher.unref?.();
  } catch (err) {
    watcherError = err instanceof Error ? err.message : String(err);
  }
}

/** 判定当前前台窗口是否「游戏」：返回命中的原因 */
function matchForeground(fg: ForegroundInfo | null, whitelist: GameWhitelistEntry[]): string | null {
  if (!fg) return null;
  const proc = fg.proc.toLowerCase();
  if (NOT_GAMES.has(proc)) return null;
  for (const entry of whitelist) {
    if (entry.kind === 'proc' && entry.match.toLowerCase() === proc) return `白名单进程 ${entry.match}`;
    if (entry.kind === 'title' && fg.title.toLowerCase().includes(entry.match.toLowerCase())) {
      return `白名单标题「${entry.match}」`;
    }
  }
  if (fg.fullscreen) return `全屏 ${fg.w}x${fg.h}`;
  return null;
}

export function getGameState(): GameState {
  ensureWatcher();
  const manual = readManual();
  const whitelist = readWhitelist();
  const settings = readSettings();
  const matchedBy = matchForeground(latest, whitelist);
  const runningGame = latestGameWindows[0] ?? null;
  const isGame = manual || Boolean(matchedBy) || Boolean(runningGame);
  const reason: GameState['reason'] = manual
    ? 'manual'
    : matchedBy
      ? matchedBy.startsWith('白名单')
        ? 'whitelist'
        : 'fullscreen'
      : runningGame
        ? 'whitelist'
        : null;
  return {
    mode: isGame ? 'game' : 'normal',
    reason,
    foreground: latest
      ? { ...latest, isGame: Boolean(matchedBy) || Boolean(runningGame) || manual, matchedBy: matchedBy ?? (runningGame ? "白名单窗口 " + runningGame.proc : null) }
      : null,
    gameWindows: latestGameWindows,
    manual,
    whitelist,
    settings,
    watcher: { alive: Boolean(watcher && !watcher.killed), lastSeenMs, error: watcherError },
    updatedAt: now(),
  };
}

/** 给对话/截屏链路用：现在是不是游戏模式 */
export function isGameMode(): boolean {
  try {
    return getGameState().mode === 'game';
  } catch {
    return false;
  }
}

/** 把「当前前台窗口」一键加进白名单（窗口化游戏的快捷入口） */
export function adoptForeground(): GameWhitelistEntry[] {
  ensureWatcher();
  if (!latest) throw new Error('还没拿到前台窗口信息，稍后再试');
  if (NOT_GAMES.has(latest.proc.toLowerCase())) {
    throw new Error(`前台是 ${latest.proc}（非游戏进程），请切到游戏窗口后再点`);
  }
  return addWhitelist({
    kind: 'proc',
    match: latest.proc,
    label: latest.title ? `${latest.title} (${latest.proc})` : latest.proc,
  });
}

export function fileHint(): string {
  return path.basename(resolveResource('scripts', 'foreground-watch.ps1'));
}
