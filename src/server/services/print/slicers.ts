import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../../env.ts';
import { errorMessage, now } from '../../utils.ts';

/**
 * 3D 打印：切片器适配层
 *
 * 设计（对应目标②）：
 *  - **不绑定单一软件**：检测表里放常见开源/免费切片器，任何同类软件只要能在命令行切片就能加一行；
 *  - **检测 → 计划（dry-run）→ 执行** 三段分离：没装切片器时也要能明确告诉用户「缺什么、去哪儿装」；
 *  - 执行失败时回显真实 stderr 尾部，不吞错误。
 *
 * 当前支持：OrcaSlicer / PrusaSlicer / CuraEngine / BambuStudio（CLI 受限，仅检测+提示）。
 */

export type SlicerId = 'orca' | 'prusa' | 'cura' | 'creality' | 'anycubic' | 'bambu';

export interface SlicerDef {
  id: SlicerId;
  name: string;
  /** 常见安装路径（Windows） */
  candidates: string[];
  /** PATH 里的可执行文件名（不含扩展名） */
  pathNames: string[];
  /** 自定义路径环境变量 */
  envKey: string;
  /** 取版本的参数（逐个尝试） */
  versionArgs: string[][];
  installUrl: string;
  license: string;
  /** 命令行能力是否完整（Bambu 多为 GUI） */
  cliOk: boolean;
  /** 是否需要额外 profile 文件（CuraEngine 必须） */
  needsProfile: boolean;
  /** 切片参数模板：支持 {input} {output} {outputDir} {layerHeight} {profile} */
  sliceArgs: string[];
}

export const SLICER_DEFS: SlicerDef[] = [
  {
    id: 'orca',
    name: 'OrcaSlicer',
    candidates: [
      'C:\\Program Files\\OrcaSlicer\\orca-slicer.exe',
      'C:\\Program Files\\OrcaSlicer\\orca_slicer_console.exe',
      'C:\\Program Files (x86)\\OrcaSlicer\\orca-slicer.exe',
    ],
    pathNames: ['orca-slicer', 'orca_slicer_console'],
    envKey: 'STARNEST_SLICER_ORCA',
    versionArgs: [['--help']],
    installUrl: 'https://github.com/SoftFever/OrcaSlicer/releases',
    license: 'AGPL-3.0',
    cliOk: true,
    needsProfile: false,
    sliceArgs: ['--slice', '{input}', '--outputdir', '{outputDir}', '--layer-height', '{layerHeight}'],
  },
  {
    id: 'prusa',
    name: 'PrusaSlicer',
    candidates: [
      'C:\\Program Files\\Prusa3D\\PrusaSlicer\\prusa-slicer.exe',
      'C:\\Program Files\\Prusa3D\\PrusaSlicer\\prusa-slicer-console.exe',
      'C:\\Program Files (x86)\\Prusa3D\\PrusaSlicer\\prusa-slicer.exe',
    ],
    pathNames: ['prusa-slicer', 'prusa-slicer-console'],
    envKey: 'STARNEST_SLICER_PRUSA',
    versionArgs: [['--help']],
    installUrl: 'https://www.prusa3d.com/page/prusaslicer_424/',
    license: 'AGPL-3.0',
    cliOk: true,
    needsProfile: false,
    sliceArgs: ['--export-gcode', '{input}', '--output', '{output}', '--layer-height', '{layerHeight}'],
  },
  {
    id: 'cura',
    name: 'CuraEngine',
    candidates: [
      'C:\\Program Files\\Ultimaker Cura 5.9.0\\CuraEngine.exe',
      'C:\\Program Files\\Ultimaker Cura 5.8.0\\CuraEngine.exe',
      'C:\\Program Files\\Ultimaker Cura\\CuraEngine.exe',
      'C:\\Program Files\\Ultimaker Cura 5.7.0\\CuraEngine.exe',
    ],
    pathNames: ['CuraEngine'],
    envKey: 'STARNEST_SLICER_CURA',
    versionArgs: [['help']],
    installUrl: 'https://github.com/Ultimaker/Cura/releases',
    license: 'AGPL-3.0',
    cliOk: true,
    needsProfile: true,
    sliceArgs: ['slice', '-j', '{profile}', '-l', '{input}', '-o', '{output}'],
  },
  {
    id: 'creality',
    name: '创想三维 Creality Print',
    candidates: [
      'C:\\Program Files\\Creality\\Creality Print\\CrealityPrint.exe',
      'C:\\Program Files\\Creality Print\\CrealityPrint.exe',
      'C:\\Program Files (x86)\\Creality\\Creality Print\\CrealityPrint.exe',
    ],
    pathNames: ['CrealityPrint'],
    envKey: 'STARNEST_SLICER_CREALITY',
    versionArgs: [['--help']],
    installUrl: 'https://www.creality.com/download',
    license: '免费（基于 OrcaSlicer 内核）',
    cliOk: true,
    needsProfile: false,
    // Creality Print 基于 Orca 内核，参数与 OrcaSlicer 基本一致
    sliceArgs: ['--slice', '{input}', '--outputdir', '{outputDir}', '--layer-height', '{layerHeight}'],
  },
  {
    id: 'anycubic',
    name: '纵维立方 AnycubicSlicer',
    candidates: [
      'C:\\Program Files\\AnycubicSlicer\\anycubic-slicer.exe',
      'C:\\Program Files\\Anycubic\\AnycubicSlicer\\anycubic-slicer.exe',
      'C:\\Program Files\\AnycubicSlicerNext\\anycubic-slicer-next.exe',
      'C:\\Program Files (x86)\\AnycubicSlicer\\anycubic-slicer.exe',
    ],
    pathNames: ['anycubic-slicer', 'anycubic-slicer-next'],
    envKey: 'STARNEST_SLICER_ANYCUBIC',
    versionArgs: [['--help']],
    installUrl: 'https://www.anycubic.com/pages/firmware-software',
    license: '免费（基于 OrcaSlicer 内核）',
    cliOk: true,
    needsProfile: false,
    sliceArgs: ['--slice', '{input}', '--outputdir', '{outputDir}', '--layer-height', '{layerHeight}'],
  },
  {
    id: 'bambu',
    name: '拓竹 Bambu Studio',
    candidates: ['C:\\Program Files\\Bambu Studio\\bambu-studio.exe', 'C:\\Program Files\\BambuStudio\\bambu-studio.exe'],
    pathNames: ['bambu-studio'],
    envKey: 'STARNEST_SLICER_BAMBU',
    versionArgs: [['--help']],
    installUrl: 'https://github.com/bambulab/BambuStudio/releases',
    license: 'AGPL-3.0',
    cliOk: false,
    needsProfile: false,
    sliceArgs: [],
  },
];

export interface PrintProfile {
  id: 'fast' | 'standard' | 'fine';
  name: string;
  layerHeight: number;
  description: string;
}

export const PRINT_PROFILES: PrintProfile[] = [
  { id: 'fast', name: '快速草稿', layerHeight: 0.28, description: '0.28mm 层高，最快出样，适合看形状' },
  { id: 'standard', name: '标准', layerHeight: 0.2, description: '0.2mm 层高，速度与质量平衡（默认）' },
  { id: 'fine', name: '精细', layerHeight: 0.12, description: '0.12mm 层高，细节好但慢一倍以上' },
];

export interface SlicerInfo {
  id: SlicerId;
  name: string;
  available: boolean;
  exe?: string;
  version?: string;
  installUrl: string;
  license: string;
  cliOk: boolean;
  needsProfile: boolean;
  /** 不可用时的中文原因 */
  note?: string;
}

interface SlicerCache {
  at: number;
  slicers: SlicerInfo[];
}

let cache: SlicerCache | null = null;
const CACHE_MS = 60_000;

function firstExisting(candidates: string[]): string | null {
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function findInPath(names: string[]): string | null {
  const PATH_ENV = process.env.PATH ?? '';
  const dirs = PATH_ENV.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, `${name}.exe`);
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

function runBrief(exe: string, args: string[], timeoutMs = 8000): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve({ ok, output: out });
    };
    let child;
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      out = errorMessage(err);
      finish(false);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      finish(out.length > 0);
    }, timeoutMs);
    const collect = (chunk: unknown) => {
      out += String(chunk);
      if (out.length > 20_000) out = out.slice(0, 20_000);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.once('error', (err) => {
      clearTimeout(timer);
      out += `\n${errorMessage(err)}`;
      finish(false);
    });
    child.once('close', () => {
      clearTimeout(timer);
      finish(out.length > 0);
    });
  });
}

function parseVersion(output: string): string | undefined {
  // 形如 "OrcaSlicer-2.1.1" / "PrusaSlicer-2.7.4" / "version 5.9.0"
  const match = output.match(/\b(\d+\.\d+(?:\.\d+)?)\b/);
  return match?.[1];
}

/** 检测本机切片器（结果缓存 60s；force 强制刷新） */
export async function detectSlicers(force = false): Promise<SlicerInfo[]> {
  if (!force && cache && now() - cache.at < CACHE_MS) return cache.slicers;
  const result: SlicerInfo[] = [];
  for (const def of SLICER_DEFS) {
    const override = process.env[def.envKey]?.trim();
    const exe = (override && fs.existsSync(override) ? override : null) ?? firstExisting(def.candidates) ?? findInPath(def.pathNames);
    if (!exe) {
      result.push({
        id: def.id,
        name: def.name,
        available: false,
        installUrl: def.installUrl,
        license: def.license,
        cliOk: def.cliOk,
        needsProfile: def.needsProfile,
        note: `未检测到 ${def.name}：可从 ${def.installUrl} 安装，或在设置里指定 ${def.name} 的可执行文件路径`,
      });
      continue;
    }
    let version: string | undefined;
    for (const args of def.versionArgs) {
      const probe = await runBrief(exe, args, 6000);
      version = parseVersion(probe.output);
      if (version) break;
    }
    result.push({
      id: def.id,
      name: def.name,
      available: true,
      exe,
      version,
      installUrl: def.installUrl,
      license: def.license,
      cliOk: def.cliOk,
      needsProfile: def.needsProfile,
      note: def.cliOk ? undefined : '该软件命令行切片能力有限，建议在软件界面里切片；星巢只做检测与提示',
    });
  }
  cache = { at: now(), slicers: result };
  return result;
}

export interface SlicePlan {
  ok: boolean;
  slicerId: SlicerId;
  /** 将要执行的完整命令行（便于用户核对/复制） */
  display: string;
  args: string[];
  /** 不 ok 时的中文原因 */
  reason?: string;
  installUrl?: string;
  outputFile: string;
  profileId: PrintProfile['id'];
}

/** 保证打印产物目录存在 */
export function ensurePrintDir(): string {
  const dir = path.join(PATHS.data, 'prints');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 生成切片计划（dry-run，不执行） */
export async function buildSlicePlan(
  inputFile: string,
  slicerId: SlicerId,
  profileId: PrintProfile['id'] = 'standard',
): Promise<SlicePlan> {
  const def = SLICER_DEFS.find((item) => item.id === slicerId);
  const profile = PRINT_PROFILES.find((item) => item.id === profileId) ?? PRINT_PROFILES[1];
  const outDir = ensurePrintDir();
  const base = path.basename(inputFile).replace(/\.[^.]+$/, '');
  const outputFile = path.join(outDir, `${base}-${profile.id}.gcode`);
  const empty = (reason: string, extra: Partial<SlicePlan> = {}): SlicePlan => ({
    ok: false,
    slicerId,
    display: '',
    args: [],
    reason,
    outputFile,
    profileId: profile.id,
    ...extra,
  });

  if (!def) return empty('未知切片器');
  if (!def.cliOk) {
    return empty(`${def.name} 的命令行切片不可靠：请在软件界面里切片，或用 OrcaSlicer / PrusaSlicer`, {
      installUrl: def.installUrl,
    });
  }
  if (!fs.existsSync(inputFile)) return empty(`找不到模型文件：${inputFile}`);
  const slicers = await detectSlicers();
  const info = slicers.find((item) => item.id === slicerId);
  if (!info?.available || !info.exe) {
    return empty(info?.note ?? `未检测到 ${def.name}`, { installUrl: def.installUrl });
  }
  if (def.needsProfile) {
    const profileFile = path.join(PATHS.data, 'prints', `cura-${profile.id}.json`);
    if (!fs.existsSync(profileFile)) {
      return empty(
        `CuraEngine 需要打印参数文件（profile json）。请把 Cura 导出的 ${profile.layerHeight}mm 配置保存为 ${profileFile} 后再试，或改用 OrcaSlicer / PrusaSlicer`,
        { installUrl: def.installUrl },
      );
    }
  }

  const args = def.sliceArgs.map((token) =>
    token
      .replace('{input}', inputFile)
      .replace('{outputDir}', outDir)
      .replace('{output}', outputFile)
      .replace('{layerHeight}', String(profile.layerHeight))
      .replace('{profile}', path.join(PATHS.data, 'prints', `cura-${profile.id}.json`)),
  );
  return {
    ok: true,
    slicerId,
    display: `"${info.exe}" ${args.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`,
    args,
    outputFile,
    profileId: profile.id,
  };
}

export interface SliceResult {
  ok: boolean;
  plan: SlicePlan;
  outputFile?: string;
  outputUrl?: string;
  sizeBytes?: number;
  tookMs: number;
  /** 从 gcode 头部注释解析出的估算值 */
  estimate?: { filamentMeters?: number; filamentGrams?: number; timeText?: string; layers?: number };
  logTail?: string;
  error?: string;
}

/** 解析 gcode 头部注释里的用量/时长估算（Prusa / Orca / Cura 写法不同，逐条尝试） */
export function parseGcodeStats(gcode: string): SliceResult['estimate'] {
  const head = gcode.slice(0, 20_000);
  const estimate: NonNullable<SliceResult['estimate']> = {};
  const filamentM = head.match(/;\s*Filament used:\s*([\d.]+)\s*m/i) ?? head.match(/;\s*filament used \[mm\]\s*=\s*([\d.]+)/i);
  if (filamentM) {
    const value = Number(filamentM[1]);
    // 第二种单位是 mm
    estimate.filamentMeters = filamentM[0].toLowerCase().includes('mm') ? Math.round((value / 1000) * 100) / 100 : value;
  }
  const grams = head.match(/;\s*total filament used \[g\]\s*=\s*([\d.]+)/i) ?? head.match(/;\s*filament used \[g\]\s*=\s*([\d.]+)/i);
  if (grams) estimate.filamentGrams = Number(grams[1]);
  const timeText =
    head.match(/;\s*estimated printing time \(normal mode\)\s*=\s*([^\r\n]+)/i)?.[1]?.trim() ??
    head.match(/;\s*TIME:([\d.]+)/i)?.[1]?.trim();
  if (timeText) estimate.timeText = timeText;
  const layers = head.match(/;\s*total layers(?: count)?\s*[:=]\s*(\d+)/i) ?? head.match(/;\s*layer_count\s*=\s*(\d+)/i);
  if (layers) estimate.layers = Number(layers[1]);
  return Object.keys(estimate).length ? estimate : undefined;
}

/** 真正执行切片（CLI，带超时；失败回显 stderr 尾部） */
export async function runSlice(plan: SlicePlan, timeoutMs = 300_000): Promise<SliceResult> {
  const started = now();
  if (!plan.ok) return { ok: false, plan, tookMs: 0, error: plan.reason };
  const def = SLICER_DEFS.find((item) => item.id === plan.slicerId);
  const info = (await detectSlicers()).find((item) => item.id === plan.slicerId);
  if (!def || !info?.exe) return { ok: false, plan, tookMs: now() - started, error: info?.note ?? '切片器不可用' };

  return new Promise((resolve) => {
    let log = '';
    let settled = false;
    const finish = (result: SliceResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn(info.exe!, plan.args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      finish({ ok: false, plan, tookMs: now() - started, error: errorMessage(err) });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      finish({ ok: false, plan, tookMs: now() - started, error: `切片超时（>${Math.round(timeoutMs / 1000)}s）`, logTail: log.slice(-2000) });
    }, timeoutMs);
    const collect = (chunk: unknown) => {
      log += String(chunk);
      if (log.length > 40_000) log = log.slice(-40_000);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.once('error', (err) => {
      clearTimeout(timer);
      finish({ ok: false, plan, tookMs: now() - started, error: errorMessage(err), logTail: log.slice(-2000) });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      const tookMs = now() - started;
      // 切片器有些版本即使成功也返回非 0，这里以「产物是否生成」为准
      const produced = fs.existsSync(plan.outputFile) && fs.statSync(plan.outputFile).size > 0;
      if (!produced) {
        finish({
          ok: false,
          plan,
          tookMs,
          error: `切片失败（退出码 ${code}）：${log.trim().split(/\r?\n/).slice(-6).join(' | ') || '无输出'}`,
          logTail: log.slice(-2000),
        });
        return;
      }
      let estimate: SliceResult['estimate'];
      try {
        estimate = parseGcodeStats(fs.readFileSync(plan.outputFile, 'utf8'));
      } catch {
        estimate = undefined;
      }
      finish({
        ok: true,
        plan,
        outputFile: plan.outputFile,
        outputUrl: `/api/print/gcode/${path.basename(plan.outputFile)}`,
        sizeBytes: fs.statSync(plan.outputFile).size,
        tookMs,
        estimate,
        logTail: log.slice(-1000),
      });
    });
  });
}

/** gcode 文件定位（给下载接口用，防路径穿越） */
export function gcodeFilePath(name: string): string | null {
  if (!/^[\w.-]{1,160}\.gcode$/i.test(name)) return null;
  const file = path.join(PATHS.data, 'prints', name);
  return fs.existsSync(file) ? file : null;
}
