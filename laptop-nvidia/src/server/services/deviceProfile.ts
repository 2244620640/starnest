import fs from 'node:fs';
import path from 'node:path';
import { resolveResource } from '../env.ts';

/**
 * 版本档案（每份代码各自读自己根目录的 version.json）
 *
 * 仓库布局（三个版本完全独立，代码各一份）：
 *   desktop-amd/version.json     台式 A 卡端（单档案）
 *   laptop-nvidia/version.json   笔记本 N 卡端（单档案）
 *   universal/version.json       全平台整合版（两套档案 + 按显卡自动选）
 *
 * 规则：
 *  1. 单平台版本**只读自己那份**，不做硬件判定、不在 UI 切换 —— 三个版本互不影响；
 *  2. 只有 universal 允许按独显厂商自动选档案（`STARNEST_PROFILE` 可强制）；
 *  3. 读不到 version.json 时用内置兜底，并把原因写进 reason。
 */

export type VersionKind = 'desktop-amd' | 'laptop-nvidia' | 'universal';
export type ProfileId = 'amd-desktop' | 'nvidia-laptop';

export interface DeviceProfile {
  id: ProfileId;
  label: string;
  description?: string;
  budget: { vramGb: number; ramGb: number; concurrentEngines: number };
  engines: { comfyPort: number; preferGpu: boolean; comfyBackend?: 'rocm' | 'cuda' | 'cpu' };
  ui: { petDefault: boolean; wallpaperDefault: boolean; defaultTtsEngine: 'indextts' | 'kokoro' | 'sapi' };
  notes: string[];
}

const FALLBACK: Record<ProfileId, DeviceProfile> = {
  'amd-desktop': {
    id: 'amd-desktop',
    label: '台式 A 卡端',
    description: '台式机 + AMD 显卡',
    budget: { vramGb: 24, ramGb: 24, concurrentEngines: 2 },
    engines: { comfyPort: 8192, preferGpu: true, comfyBackend: 'rocm' },
    ui: { petDefault: true, wallpaperDefault: true, defaultTtsEngine: 'indextts' },
    notes: ['台式 A 卡默认：24G/24G、双引擎、壁纸开、IndexTTS-2。'],
  },
  'nvidia-laptop': {
    id: 'nvidia-laptop',
    label: '笔记本 N 卡端',
    description: '笔记本 + NVIDIA 显卡（RTX 5080）',
    budget: { vramGb: 12, ramGb: 16, concurrentEngines: 1 },
    engines: { comfyPort: 8188, preferGpu: true, comfyBackend: 'cuda' },
    ui: { petDefault: true, wallpaperDefault: false, defaultTtsEngine: 'kokoro' },
    notes: ['笔记本 N 卡默认：12G/16G、单引擎、壁纸关、Kokoro。'],
  },
};

interface VersionFile {
  id?: string;
  label?: string;
  description?: string;
  budget?: Partial<DeviceProfile['budget']>;
  engines?: Partial<DeviceProfile['engines']>;
  ui?: Partial<DeviceProfile['ui']>;
  notes?: string[];
  profiles?: Record<string, Partial<DeviceProfile>>;
  selection?: { default?: string; autoRule?: string; overrideEnv?: string };
}

function versionFilePath(): string {
  return resolveResource('version.json');
}

function readVersionFile(): { data: VersionFile; ok: boolean; error?: string } {
  const file = versionFilePath();
  try {
    return { data: JSON.parse(fs.readFileSync(file, 'utf8')) as VersionFile, ok: true };
  } catch (err) {
    return { data: {}, ok: false, error: `${(err as Error).message}（${file}）` };
  }
}

/** 当前版本：优先环境变量，否则 version.json 的 id，最后按目录名兜底 */
export function currentVersion(): VersionKind {
  const env = (process.env.STARNEST_PLATFORM ?? '').trim().toLowerCase();
  if (env === 'desktop-amd' || env === 'amd' || env === 'desktop') return 'desktop-amd';
  if (env === 'laptop-nvidia' || env === 'nvidia' || env === 'laptop') return 'laptop-nvidia';
  if (env === 'universal' || env === 'all') return 'universal';
  const file = readVersionFile();
  const id = String(file.data.id ?? '').toLowerCase();
  if (id === 'amd-desktop') return 'desktop-amd';
  if (id === 'nvidia-laptop') return 'laptop-nvidia';
  if (id === 'universal') return 'universal';
  // 用代码所在目录名兜底（三个目录名就是版本名）
  try {
    const dir = path.basename(path.resolve(resolveResource('.')).replace(/[\\/]+$/, ''));
    if (dir === 'laptop-nvidia') return 'laptop-nvidia';
    if (dir === 'universal') return 'universal';
  } catch {
    /* ignore */
  }
  return 'desktop-amd';
}

function buildProfile(id: ProfileId, source?: Partial<DeviceProfile>): DeviceProfile {
  const base = FALLBACK[id];
  return {
    id,
    label: source?.label ?? base.label,
    description: source?.description ?? base.description,
    budget: { ...base.budget, ...(source?.budget ?? {}) },
    engines: { ...base.engines, ...(source?.engines ?? {}) },
    ui: { ...base.ui, ...(source?.ui ?? {}) },
    notes: Array.isArray(source?.notes) && source.notes.length ? source.notes : base.notes,
  };
}

interface Cache {
  version: VersionKind;
  at: number;
  profile: DeviceProfile;
  source: 'file' | 'fallback' | 'auto';
  reason: string;
}

let cached: Cache | null = null;

async function resolveUniversal(data: VersionFile): Promise<{ profile: DeviceProfile; source: 'file' | 'fallback' | 'auto'; reason: string }> {
  const override = (process.env.STARNEST_PROFILE ?? '').trim().toLowerCase();
  const pick = (id: ProfileId): { profile: DeviceProfile; source: 'file' | 'fallback' | 'auto'; reason: string } => {
    const fromFile = data.profiles?.[id];
    const profile = buildProfile(id, fromFile as Partial<DeviceProfile> | undefined);
    return {
      profile,
      source: fromFile ? 'file' : 'fallback',
      reason: fromFile ? `整合版：使用 version.json 中的 ${id} 档案` : `整合版：version.json 缺少 ${id}，用内置兜底`,
    };
  };
  if (override === 'amd-desktop' || override === 'nvidia-laptop') {
    const result = pick(override);
    return { ...result, reason: `${result.reason}（由 STARNEST_PROFILE 强制）` };
  }
  let vendor: string | null = null;
  try {
    const { probeSystemAndGpus } = await import('./hardwareProbe.ts');
    const probe = await probeSystemAndGpus();
    vendor = probe.gpus[0]?.vendor ?? null;
  } catch {
    vendor = null;
  }
  const target: ProfileId = vendor === 'nvidia' ? 'nvidia-laptop' : 'amd-desktop';
  const result = pick(target);
  return { ...result, source: 'auto', reason: `整合版：检测到 ${vendor ?? '未知'} 显卡 → 采用「${result.profile.label}」档案（${result.reason}）` };
}

export async function resolveDeviceProfile(force = false): Promise<{
  profile: DeviceProfile;
  version: VersionKind;
  source: 'file' | 'fallback' | 'auto';
  reason: string;
}> {
  const version = currentVersion();
  if (!force && cached && cached.version === version && Date.now() - cached.at < 60_000) {
    return { profile: cached.profile, version, source: cached.source, reason: cached.reason };
  }
  const file = readVersionFile();
  let result: { profile: DeviceProfile; source: 'file' | 'fallback' | 'auto'; reason: string };
  if (version === 'universal') {
    result = await resolveUniversal(file.data);
  } else {
    const id: ProfileId = version === 'laptop-nvidia' ? 'nvidia-laptop' : 'amd-desktop';
    const insideUniversalShape = Boolean(file.data.profiles?.[id]);
    const single = insideUniversalShape ? file.data.profiles?.[id] : file.data;
    const profile = buildProfile(id, single as Partial<DeviceProfile> | undefined);
    result = {
      profile,
      source: file.ok ? 'file' : 'fallback',
      reason: file.ok
        ? `版本 ${version}：读取 ${path.join('version.json')}`
        : `版本 ${version}：version.json 读取失败（${file.error}），用内置默认值`,
    };
  }
  cached = { version, at: Date.now(), profile: result.profile, source: result.source, reason: result.reason };
  return { profile: result.profile, version, source: result.source, reason: result.reason };
}

/** 同步版（预算默认值用；未解析过时按环境/目录给兜底） */
export function deviceProfileSync(): DeviceProfile {
  if (cached) return cached.profile;
  const version = currentVersion();
  return FALLBACK[version === 'laptop-nvidia' ? 'nvidia-laptop' : 'amd-desktop'];
}

export function clearDeviceProfileCache(): void {
  cached = null;
}
