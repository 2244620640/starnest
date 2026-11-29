import { spawn } from 'node:child_process';
import { probeSystemAndGpus, vramFromProbe } from './hardwareProbe.ts';

/**
 * 游戏陪伴内核 · 游戏模式
 *
 * 目标：打游戏时用最小资源提供「能聊 / 能说 / 能看见并记住」。
 *  - 自动识别前台全屏游戏，区分「竞技」与「单机」
 *  - 输出资源策略：TTS 固定低占用引擎（Kokoro）、视觉模型按需加载、并发引擎=1、壁纸关闭
 *  - 手动开关：POST /api/game/mode { mode: 'auto' | 'on' | 'off' }
 */

export type GameKind = 'competitive' | 'single' | 'none';
export type GameOverride = 'auto' | 'on' | 'off';

export interface GamePolicy {
  /** 游戏时强制使用低延迟低显存 TTS（Kokoro）；IndexTTS 不加载 */
  ttsEngine: 'kokoro';
  /** 视觉模型：按需加载，用完即卸 */
  vision: 'on-demand';
  /** 同时只允许 1 个重引擎 */
  maxConcurrentEngines: 1;
  /** 游戏时不开小屋壁纸窗口 */
  wallpaper: boolean;
  /** 桌宠收成小角标，避免遮住画面 */
  pet: 'mini';
}

export interface GameStatus {
  active: boolean;
  kind: GameKind;
  /** 前台进程（小写，含 .exe） */
  exe: string | null;
  title: string | null;
  /** 是否全屏（窗口覆盖主屏 ≥ 88%） */
  fullscreen: boolean;
  source: 'auto' | 'manual';
  override: GameOverride;
  since: number | null;
  policy: GamePolicy | null;
  resources: {
    freeRamGb: number | null;
    freeVramGb: number | null;
    vramTotalGb: number | null;
    gpu: string | null;
  };
  /** 识图建议间隔（毫秒）：竞技 60s / 单机 20s */
  visionIntervalMs: number;
  hint: string;
}

/** 竞技类：吃帧率 → 识图/主动发言都要更克制 */
const COMPETITIVE = new Set([
  'cs2.exe',
  'csgo.exe',
  'valorant.exe',
  'valorant-win64-shipping.exe',
  'leagueclient.exe',
  'league of legends.exe',
  'dota2.exe',
  'r5apex.exe',
  'apex_legends.exe',
  'pubg.exe',
  'tslgame.exe',
  'overwatch.exe',
  'rainbow six.exe',
  'rocketleague.exe',
  'fortniteclient-win64-shipping.exe',
  'narakabladepoint.exe',
  'calabiyau-win64-shipping.exe',
]);

/** 明显不是游戏的进程：避免把浏览器/编辑器误判成游戏 */
const NON_GAMES = new Set([
  'explorer.exe',
  'chrome.exe',
  'msedge.exe',
  'firefox.exe',
  'brave.exe',
  'code.exe',
  'code - insiders.exe',
  'devenv.exe',
  'powershell.exe',
  'pwsh.exe',
  'windowsterminal.exe',
  'cmd.exe',
  'conhost.exe',
  'notepad.exe',
  'electron.exe',
  'starnest.exe',
  '启动星巢.exe',
  'discord.exe',
  'spotify.exe',
  'telegram.exe',
  'wechat.exe',
  'qq.exe',
  'excel.exe',
  'winword.exe',
  'powerpnt.exe',
]);

const PROBE_CACHE_MS = 5000;

interface ForegroundInfo {
  exe: string;
  title: string;
  fullscreen: boolean;
  width: number;
  height: number;
}

const PS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -Namespace W -Name U -MemberDefinition '
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
'
$h = [W.U]::GetForegroundWindow()
if ($h -eq [IntPtr]::Zero) { 'null'; exit }
$r = New-Object W.U+RECT
[W.U]::GetWindowRect($h, [ref]$r) | Out-Null
$pid2 = 0
[W.U]::GetWindowThreadProcessId($h, [ref]$pid2) | Out-Null
$p = Get-Process -Id $pid2 -ErrorAction SilentlyContinue
$screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$w = $r.Right - $r.Left
$hh = $r.Bottom - $r.Top
$full = ($w -ge $screen.Width * 0.88) -and ($hh -ge $screen.Height * 0.88)
@{ exe = $(if ($p) { $p.ProcessName + '.exe' } else { '' }); title = $(if ($p) { $p.MainWindowTitle } else { '' }); fullscreen = $full; width = $w; height = $hh } | ConvertTo-Json -Compress
`;

let fgCache: { at: number; info: ForegroundInfo | null } = { at: 0, info: null };

async function readForeground(): Promise<ForegroundInfo | null> {
  if (Date.now() - fgCache.at < PROBE_CACHE_MS) return fgCache.info;
  const info = await new Promise<ForegroundInfo | null>((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-Command', `Add-Type -AssemblyName System.Windows.Forms; ${PS_SCRIPT}`],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
      );
    } catch {
      resolve(null);
      return;
    }
    child.stdout?.on('data', (c) => {
      out += String(c);
    });
    const timer = setTimeout(() => {
      try {
        child?.kill();
      } catch {
        /* ignore */
      }
      resolve(null);
    }, 4000);
    child.once('close', () => {
      clearTimeout(timer);
      const raw = out.trim();
      if (!raw || raw === 'null') return resolve(null);
      try {
        const parsed = JSON.parse(raw) as { exe?: string; title?: string; fullscreen?: boolean; width?: number; height?: number };
        const exe = (parsed.exe ?? '').toLowerCase();
        if (!exe) return resolve(null);
        resolve({
          exe,
          title: parsed.title ?? '',
          fullscreen: Boolean(parsed.fullscreen),
          width: parsed.width ?? 0,
          height: parsed.height ?? 0,
        });
      } catch {
        resolve(null);
      }
    });
    child.once('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
  fgCache = { at: Date.now(), info };
  return info;
}

let override: GameOverride = 'auto';
let activeSince: number | null = null;
let overrideSince: number | null = null;

export function gameOverride(): GameOverride {
  return override;
}

export function setGameOverride(mode: GameOverride): { ok: boolean; mode: GameOverride } {
  override = mode;
  overrideSince = mode === 'auto' ? null : Date.now();
  if (mode === 'off') activeSince = null;
  return { ok: true, mode };
}

function classify(info: ForegroundInfo | null): { active: boolean; kind: GameKind; source: 'auto' | 'manual' } {
  if (override === 'on') return { active: true, kind: 'single', source: 'manual' };
  if (override === 'off') return { active: false, kind: 'none', source: 'manual' };
  if (!info) return { active: false, kind: 'none', source: 'auto' };
  if (NON_GAMES.has(info.exe)) return { active: false, kind: 'none', source: 'auto' };
  const competitive = COMPETITIVE.has(info.exe);
  // 全屏 + 非黑名单 → 当游戏；竞技名单即使窗口化也算
  const active = competitive || info.fullscreen;
  if (!active) return { active: false, kind: 'none', source: 'auto' };
  return { active: true, kind: competitive ? 'competitive' : 'single', source: 'auto' };
}

export async function gameStatus(): Promise<GameStatus> {
  const info = await readForeground();
  const { active, kind, source } = classify(info);

  if (active && activeSince === null) activeSince = Date.now();
  if (!active) activeSince = null;

  let resources: GameStatus['resources'] = { freeRamGb: null, freeVramGb: null, vramTotalGb: null, gpu: null };
  try {
    const probe = await probeSystemAndGpus();
    const vram = vramFromProbe(probe);
    const gpu = probe.gpus?.[0];
    resources = {
      freeRamGb: Number.isFinite(probe.system.ramFreeGb) ? Number(probe.system.ramFreeGb.toFixed(1)) : null,
      freeVramGb: typeof vram.freeGb === 'number' ? Number(vram.freeGb.toFixed(1)) : null,
      vramTotalGb: typeof vram.totalGb === 'number' ? Number(vram.totalGb.toFixed(1)) : typeof gpu?.vramGb === 'number' ? gpu.vramGb : null,
      gpu: gpu ? `${gpu.vendor}:${gpu.name}` : null,
    };
  } catch {
    /* 探测失败不影响游戏模式判断 */
  }

  const policy: GamePolicy | null = active
    ? { ttsEngine: 'kokoro', vision: 'on-demand', maxConcurrentEngines: 1, wallpaper: false, pet: 'mini' }
    : null;

  return {
    active,
    kind,
    exe: info?.exe ?? null,
    title: info?.title ?? null,
    fullscreen: Boolean(info?.fullscreen),
    source,
    override,
    since: active ? activeSince : null,
    policy,
    resources,
    visionIntervalMs: kind === 'competitive' ? 60_000 : kind === 'single' ? 20_000 : 30_000,
    hint: active
      ? kind === 'competitive'
        ? '竞技模式：识图 60 秒一次，主动发言克制，语音用 Kokoro'
        : '单机模式：识图 20 秒一次，可主动点评/朗读剧情，语音用 Kokoro'
      : '未检测到游戏；空闲时按正常配置运行',
  };
}

/** 供 TTS 等服务同步判断（缓存 5 秒内的前台信息） */
export async function isGameModeActive(): Promise<boolean> {
  if (override === 'on') return true;
  if (override === 'off') return false;
  const info = await readForeground();
  return classify(info).active;
}
