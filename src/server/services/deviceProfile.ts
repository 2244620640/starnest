import fs from 'node:fs';
import path from 'node:path';
import { resolveResource } from '../env.ts';

/**
 * 三个版本（主目录）：台式 A 卡端 / 笔记本 N 卡端 / 全平台整合版
 *
 *   versions/amd-desktop/profile.json      台式机 + AMD（ROCm + DirectML）
 *   versions/nvidia-laptop/profile.json    笔记本 + NVIDIA（cu128 + TensorRT）
 *   versions/universal/profile.json        整合版：一个包带两套档案，按显卡选
 *
 * 规则（用户要求：三个版本互不影响）：
 *  1. 由环境变量 `STARNEST_PLATFORM` 决定用哪个版本，默认 `amd-desktop`（本仓库是 A 卡台式机）；
 *  2. **单平台版本不做硬件判定**：amd-desktop 永远 AMD 档案，nvidia-laptop 永远 N 卡档案；
 *  3. **只有 universal 允许自动选**：按独显厂商（NVIDIA → nvidia-laptop，其它 → amd-desktop），
 *     也可用 `STARNEST_PROFILE=amd-desktop|nvidia-laptop` 强制；
 *  4. 读不到档案 → 用内置兜底并给出原因。
 */

export type VersionId = 'amd-desktop' | 'nvidia-laptop' | 'universal';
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

/** 环境变量里的版本（默认 amd-desktop） */
export function currentVersion(): VersionId {
  const raw = (process.env.STARNEST_PLATFORM ?? '').trim().toLowerCase();
  if (raw === 'nvidia-laptop' || raw === 'nvidia' || raw === 'laptop') return 'nvidia-laptop';
  if (raw === 'universal' || raw === 'all') return 'universal';
  return 'amd-desktop';
}

export function versionProfilePath(version: ProfileId): string {
  return resolveResource('versions', version, 'profile.json');
}

function loadProfileFile(version: ProfileId): { profile: DeviceProfile; source: 'file' | 'fallback'; reason: string } {
  const file = versionProfilePath(version);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<DeviceProfile>;
    const base = FALLBACK[version];
    return {
      profile: {
        id: version,
        label: parsed.label ?? base.label,
        description: parsed.description ?? base.description,
        budget: { ...base.budget, ...(parsed.budget ?? {}) },
        engines: { ...base.engines, ...(parsed.engines ?? {}) },
        ui: { ...base.ui, ...(parsed.ui ?? {}) },
        notes: Array.isArray(parsed.notes) && parsed.notes.length ? parsed.notes : base.notes,
      },
      source: 'file',
      reason: `版本 ${version}：读取 ${path.join('versions', version, 'profile.json')}`,
    };
  } catch (err) {
    return {
      profile: FALLBACK[version],
      source: 'fallback',
      reason: `版本 ${version}：档案读取失败（${(err as Error).message}），用内置默认值`,
    };
  }
}

/** 整合版：按独显厂商自动选档案（或 STARNEST_PROFILE 强制） */
async function resolveUniversal(): Promise<{ profile: DeviceProfile; source: 'file' | 'fallback' | 'auto'; reason: string; target: ProfileId }> {
  const override = (process.env.STARNEST_PROFILE ?? '').trim().toLowerCase();
  if (override === 'amd-desktop' || override === 'nvidia-laptop') {
    const loaded = loadProfileFile(override);
    return { ...loaded, target: override, reason: `${loaded.reason}（整合版，由 STARNEST_PROFILE 强制）` };
  }
  let vendor: string | null = null;
  try {
    const { probeSystemAndGpus } = await import('./hardwareProbe.ts');
    const probe = await probeSystemAndGpus();
    const main = probe.gpus[0];
    vendor = main?.vendor ?? null;
  } catch {
    vendor = null;
  }
  const target: ProfileId = vendor === 'nvidia' ? 'nvidia-laptop' : 'amd-desktop';
  const loaded = loadProfileFile(target);
  return {
    ...loaded,
    target,
    source: 'auto',
    reason: `整合版：检测到 ${vendor ?? '未知'} 显卡 → 采用「${FALLBACK[target].label}」档案（${loaded.reason}）`,
  };
}

interface Cache {
  version: VersionId;
  at: number;
  profile: DeviceProfile;
  source: 'file' | 'fallback' | 'auto';
  reason: string;
}

let cached: Cache | null = null;

export async function resolveDeviceProfile(force = false): Promise<{
  profile: DeviceProfile;
  version: VersionId;
  source: 'file' | 'fallback' | 'auto';
  reason: string;
}> {
  const version = currentVersion();
  if (!force && cached && cached.version === version && Date.now() - cached.at < 60_000) {
    return { profile: cached.profile, version, source: cached.source, reason: cached.reason };
  }
  let result: { profile: DeviceProfile; source: 'file' | 'fallback' | 'auto'; reason: string };
  if (version === 'universal') {
    const resolved = await resolveUniversal();
    result = { profile: resolved.profile, source: resolved.source, reason: resolved.reason };
  } else {
    result = loadProfileFile(version);
  }
  cached = { version, at: Date.now(), profile: result.profile, source: result.source, reason: result.reason };
  return { profile: result.profile, version, source: result.source, reason: result.reason };
}

/** 同步版（预算默认值用；未解析过时按环境变量给兜底） */
export function deviceProfileSync(): DeviceProfile {
  if (cached) return cached.profile;
  const version = currentVersion();
  if (version === 'nvidia-laptop') return loadProfileFile('nvidia-laptop').profile;
  return loadProfileFile('amd-desktop').profile;
}

export function clearDeviceProfileCache(): void {
  cached = null;
}
