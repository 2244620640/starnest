import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getSetting } from '../../db.ts';
import { now } from '../../utils.ts';
import { getEngineConfig, settingsBlenderPath } from './config.ts';
import {
  DETECT_CACHE_TTL_MS,
  DEFAULT_COMFY_PORT,
  EngineError,
  type BlenderDetectInfo,
  type ComfyDetectInfo,
  type EngineCandidate,
  type EngineCandidateSource,
} from './types.ts';
import { isDirectorySafe, isFileSafe } from './proc.ts';

const execFileAsync = promisify(execFile);
const WIN = process.platform === 'win32';

/**
 * 本地引擎自动探测：给「引擎工作台」的「自动探测」按钮提供候选与推荐值。
 *
 * 探测顺序（优先级从高到低）：
 * - ComfyUI 目录：已保存配置 → env COMFY_DIR / COMFYUI_DIR → 常见位置 G:\ComfyUI-CPU\ComfyUI、G:\ComfyUI
 * - ComfyUI Python：已保存配置 → env COMFY_PYTHON → 各目录旁边/内部的 venv（venv\Scripts\python.exe、venv/bin/python、
 *   python_embeded\python.exe）→ PATH 里的 python
 * - Blender：已保存配置 → 设置页 settings.blenderPath → env BLENDER_PATH → 常见安装位置
 *   （G:\Blender\blender-4.2.23-windows-x64\blender.exe 等）→ PATH → 扫描常见安装根目录
 *
 * 只读探测，不会修改任何配置；前端拿到推荐值后自行 PUT /api/engines/config 应用。
 */

/** 路径比较用的规范化（Windows 大小写不敏感） */
function pathKey(value: string): string {
  const resolved = path.resolve(value.trim()).replace(/[\\/]+$/, '');
  return WIN ? resolved.toLowerCase() : resolved;
}

/** 常见 ComfyUI 目录（按本机实际情况挑选；不存在也会出现在候选里并标记 exists:false） */
export function knownComfyDirs(): string[] {
  if (WIN) {
    return ['G:\\ComfyUI-CPU\\ComfyUI', 'G:\\ComfyUI', 'C:\\ComfyUI', 'D:\\ComfyUI'];
  }
  return ['/opt/ComfyUI', '/usr/local/ComfyUI', path.join(os.homedir(), 'ComfyUI')];
}

/** 已知的 Blender 位置（本机实测路径优先） */
export function knownBlenderPaths(): string[] {
  if (WIN) {
    return [
      'G:\\Blender\\blender-4.2.23-windows-x64\\blender.exe',
      'C:\\Program Files\\Blender Foundation\\Blender 4.2\\blender.exe',
      'C:\\Program Files\\Blender Foundation\\Blender 4.1\\blender.exe',
    ];
  }
  return ['/Applications/Blender.app/Contents/MacOS/Blender', '/usr/bin/blender', '/usr/local/bin/blender'];
}

/** Blender 常见安装根目录（根目录下可能有 blender.exe，或 <版本号>\blender.exe） */
const BLENDER_SCAN_ROOTS = WIN
  ? [
      'C:\\Program Files\\Blender Foundation',
      'C:\\Program Files (x86)\\Blender Foundation',
      'D:\\Blender',
      'D:\\Program Files\\Blender Foundation',
      'E:\\Blender',
      'G:\\Blender',
      'G:\\Program Files\\Blender Foundation',
    ]
  : ['/opt', '/usr/local'];

function makeDirCandidate(value: string, source: EngineCandidateSource): EngineCandidate {
  const absolute = path.resolve(value.trim());
  const exists = isDirectorySafe(absolute);
  const valid = exists && isFileSafe(path.join(absolute, 'main.py'));
  return {
    value: absolute,
    source,
    exists,
    valid,
    note: valid ? '包含 main.py，可直接启动' : exists ? '目录存在，但缺少 main.py（可能选错了层级）' : '路径不存在',
  };
}

function makePythonCandidate(value: string, source: EngineCandidateSource, extraNote?: string): EngineCandidate {
  const absolute = path.resolve(value.trim());
  const exists = isFileSafe(absolute);
  return {
    value: absolute,
    source,
    exists,
    valid: exists,
    note: exists ? extraNote ?? 'Python 解释器可用' : '路径不存在',
  };
}

function makeBlenderCandidate(value: string, source: EngineCandidateSource): EngineCandidate {
  const absolute = path.resolve(value.trim());
  const exists = isFileSafe(absolute);
  const nameOk = /^blender(\.exe)?$/i.test(path.basename(absolute));
  // 显式配置/已探测到的文件只要存在就视为可用；文件名不是 blender.exe 只作为提示
  return {
    value: absolute,
    source,
    exists,
    valid: exists,
    note: exists
      ? nameOk
        ? 'Blender 可执行文件已就绪'
        : '文件存在（文件名不是 blender.exe，仍按配置使用）'
      : '路径不存在',
  };
}

/** 往候选列表 push（按规范化路径去重，先出现的来源优先） */
function pushCandidate(
  list: EngineCandidate[],
  seen: Set<string>,
  candidate: EngineCandidate,
): void {
  const key = pathKey(candidate.value);
  if (seen.has(key)) return;
  seen.add(key);
  list.push(candidate);
}

/** 某个 ComfyUI 目录旁边 / 内部的 venv python（只返回实际存在的） */
export function findVenvPythons(dir: string): string[] {
  const bases = [dir, path.dirname(dir)];
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    if (!isFileSafe(value)) return;
    const key = pathKey(value);
    if (seen.has(key)) return;
    seen.add(key);
    found.push(path.resolve(value));
  };
  for (const base of bases) {
    add(path.join(base, 'venv', 'Scripts', 'python.exe'));
    add(path.join(base, 'venv', 'bin', 'python'));
    add(path.join(base, '.venv', 'Scripts', 'python.exe'));
    add(path.join(base, '.venv', 'bin', 'python'));
    add(path.join(base, 'python_embeded', 'python.exe'));
  }
  return found;
}

/** 通过 where / which 找命令的绝对路径 */
async function commandPaths(command: string): Promise<string[]> {
  const finder = WIN ? 'where.exe' : 'which';
  try {
    const { stdout } = await execFileAsync(finder, [command], { timeout: 5_000, windowsHide: true });
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

/** 收集 ComfyUI 目录候选 */
export function collectComfyDirCandidates(): EngineCandidate[] {
  const config = getEngineConfig();
  const list: EngineCandidate[] = [];
  const seen = new Set<string>();
  if (config.comfyDir) pushCandidate(list, seen, makeDirCandidate(config.comfyDir, 'config'));
  for (const envKey of ['COMFY_DIR', 'COMFYUI_DIR'] as const) {
    const value = process.env[envKey]?.trim();
    if (value) pushCandidate(list, seen, makeDirCandidate(value, 'env'));
  }
  for (const dir of knownComfyDirs()) pushCandidate(list, seen, makeDirCandidate(dir, 'known'));
  return list;
}

/** 收集 ComfyUI Python 候选（配置 / env / 与目录配套的 venv / PATH） */
async function collectComfyPythonCandidates(dirs: EngineCandidate[]): Promise<EngineCandidate[]> {
  const config = getEngineConfig();
  const list: EngineCandidate[] = [];
  const seen = new Set<string>();

  if (config.comfyPython) pushCandidate(list, seen, makePythonCandidate(config.comfyPython, 'config'));
  const envPython = process.env.COMFY_PYTHON?.trim();
  if (envPython) pushCandidate(list, seen, makePythonCandidate(envPython, 'env', '来自环境变量 COMFY_PYTHON'));

  for (const dir of dirs) {
    for (const python of findVenvPythons(dir.value)) {
      pushCandidate(list, seen, makePythonCandidate(python, 'venv', `与 ${dir.value} 配套的 venv 解释器`));
    }
  }

  for (const command of ['python', 'python3']) {
    for (const python of await commandPaths(command)) {
      if (!isFileSafe(python)) continue;
      pushCandidate(list, seen, makePythonCandidate(python, 'path', '系统 PATH 中的 Python（需已安装 ComfyUI 依赖）'));
    }
  }
  return list;
}

/* ------------------------------------------------------------------ Blender 版本探测缓存 */

const blenderVersionCache = new Map<string, { version?: string; at: number }>();

/** 读取 blender.exe --version（缓存 10 分钟；force=true 强制刷新） */
export async function probeBlenderVersion(exe: string, force = false): Promise<string | undefined> {
  const key = pathKey(exe);
  const cached = blenderVersionCache.get(key);
  if (!force && cached && now() - cached.at < 10 * 60_000) return cached.version;
  let version: string | undefined;
  if (isFileSafe(exe)) {
    try {
      const { stdout, stderr } = await execFileAsync(exe, ['--version'], {
        timeout: 12_000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      });
      const text = `${stdout ?? ''}\n${stderr ?? ''}`;
      version = /Blender\s+([0-9][0-9.]*)/i.exec(text)?.[1];
    } catch {
      version = undefined;
    }
  }
  blenderVersionCache.set(key, { version, at: now() });
  return version;
}

/** 扫描常见安装根目录下的 blender.exe（新版本优先） */
function scanBlenderPaths(): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    if (!isFileSafe(value)) return;
    const key = pathKey(value);
    if (seen.has(key)) return;
    seen.add(key);
    found.push(path.resolve(value));
  };
  for (const root of BLENDER_SCAN_ROOTS) {
    add(path.join(root, 'blender.exe'));
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      add(path.join(root, entry.name, 'blender.exe'));
    }
  }
  // 版本号大的排前面（4.2 > 3.6）
  const weight = (file: string) => {
    const match = /(\d+)\.(\d+)/.exec(file);
    return match ? Number(match[1]) * 1000 + Number(match[2]) : 0;
  };
  return found.sort((a, b) => weight(b) - weight(a) || a.localeCompare(b));
}

/** 收集 Blender 候选（含版本探测） */
async function collectBlenderCandidates(): Promise<EngineCandidate[]> {
  const config = getEngineConfig();
  const list: EngineCandidate[] = [];
  const seen = new Set<string>();

  if (config.blenderPath) pushCandidate(list, seen, makeBlenderCandidate(config.blenderPath, 'config'));
  const settingsPath = settingsBlenderPath();
  if (settingsPath) pushCandidate(list, seen, makeBlenderCandidate(settingsPath, 'settings'));
  const envPath = process.env.BLENDER_PATH?.trim() || process.env.BLENDER_EXE?.trim();
  if (envPath) pushCandidate(list, seen, makeBlenderCandidate(envPath, 'env'));
  for (const known of knownBlenderPaths()) pushCandidate(list, seen, makeBlenderCandidate(known, 'known'));
  for (const found of await commandPaths('blender')) pushCandidate(list, seen, makeBlenderCandidate(found, 'path'));
  for (const found of scanBlenderPaths()) pushCandidate(list, seen, makeBlenderCandidate(found, 'scan'));

  // 只对存在的候选探测版本（最多 8 个，一次并行）
  const existing = list.filter((item) => item.exists).slice(0, 8);
  await Promise.all(
    existing.map(async (item) => {
      item.version = await probeBlenderVersion(item.value);
    }),
  );
  return list;
}

/* ------------------------------------------------------------------ 公开探测接口 */

/** 探测 ComfyUI（目录 / Python / 推荐值） */
export async function detectComfy(): Promise<ComfyDetectInfo> {
  const config = getEngineConfig();
  const dirs = collectComfyDirCandidates();
  const pythons = await collectComfyPythonCandidates(dirs);

  const dirValid = (value?: string) => Boolean(value) && dirs.some((item) => pathKey(item.value) === pathKey(value!) && item.valid);
  let recommendedDir = config.comfyDir && dirValid(config.comfyDir) ? config.comfyDir : undefined;
  recommendedDir ??= dirs.find((item) => item.valid)?.value;
  recommendedDir ??= dirs.find((item) => item.exists)?.value;

  const pythonValid = (value?: string) => Boolean(value) && pythons.some((item) => pathKey(item.value) === pathKey(value!) && item.valid);
  let recommendedPython = config.comfyPython && pythonValid(config.comfyPython) ? config.comfyPython : undefined;
  recommendedPython ??= pythons.find((item) => item.source === 'venv' && item.valid)?.value;
  recommendedPython ??= pythons.find((item) => item.valid)?.value;

  const problems: string[] = [];
  if (!recommendedDir) {
    problems.push(
      '未找到 ComfyUI 目录：请在设置里填写 ComfyUI 根目录（包含 main.py），或把 ComfyUI 放在 G:\\ComfyUI-CPU\\ComfyUI、G:\\ComfyUI，或设置环境变量 COMFY_DIR。',
    );
  } else if (!dirValid(recommendedDir)) {
    problems.push(`ComfyUI 目录不可用（缺少 main.py）：${recommendedDir}`);
  }
  if (!recommendedPython) {
    problems.push(
      '未找到可用的 Python 解释器：请填写 ComfyUI 的 venv python（Windows 通常是 venv\\Scripts\\python.exe），或设置环境变量 COMFY_PYTHON。',
    );
  }
  if (config.comfyDir && !dirValid(config.comfyDir)) {
    problems.push(`已保存的 ComfyUI 目录当前不可用：${config.comfyDir}`);
  }
  if (config.comfyPython && !pythonValid(config.comfyPython)) {
    problems.push(`已保存的 Python 解释器当前不可用：${config.comfyPython}`);
  }

  return {
    dirs,
    pythons,
    recommended: {
      dir: recommendedDir,
      python: recommendedPython,
      port: config.comfyPort ?? DEFAULT_COMFY_PORT,
      args: config.comfyArgs ?? '',
    },
    problems,
  };
}

/** 探测 Blender（候选 + 推荐 + 版本） */
export async function detectBlender(): Promise<BlenderDetectInfo> {
  const config = getEngineConfig();
  const candidates = await collectBlenderCandidates();
  const configured = config.blenderPath || settingsBlenderPath();
  const valid = candidates.find((item) => item.valid);
  const recommended = valid?.value;

  const problems: string[] = [];
  if (!recommended) {
    problems.push(
      '未找到 Blender：请安装 Blender 4.2 LTS+ 后在设置里填写 blender.exe 路径，或把 Blender 安装到 G:\\Blender，或设置环境变量 BLENDER_PATH。',
    );
  }
  if (configured && !candidates.some((item) => pathKey(item.value) === pathKey(configured) && item.valid)) {
    problems.push(`已配置的 Blender 路径当前不可用：${configured}`);
  }
  return { candidates, recommended, problems };
}

/** POST /api/engines/detect 的候选明细（config/engines 由 index.ts 门面补齐，避免循环依赖） */
export async function detectEngineDetails(): Promise<{ comfyui: ComfyDetectInfo; blender: BlenderDetectInfo }> {
  const [comfyui, blender] = await Promise.all([detectComfy(), detectBlender()]);
  return { comfyui, blender };
}

/* ------------------------------------------------------------------ 短时缓存（状态轮询用） */

let comfyCache: { key: string; at: number; promise: Promise<ComfyDetectInfo> } | null = null;
let blenderCache: { key: string; at: number; promise: Promise<BlenderDetectInfo> } | null = null;

function comfyKey(): string {
  const config = getEngineConfig();
  return JSON.stringify([
    config.comfyDir ?? '',
    config.comfyPython ?? '',
    process.env.COMFY_DIR ?? '',
    process.env.COMFYUI_DIR ?? '',
    process.env.COMFY_PYTHON ?? '',
  ]);
}

function blenderKey(): string {
  const config = getEngineConfig();
  return JSON.stringify([config.blenderPath ?? '', getSetting('blenderPath') ?? '', process.env.BLENDER_PATH ?? '']);
}

/** 5 秒内复用探测结果（配置/环境变量变化会立即失效） */
export function detectComfyCached(force = false): Promise<ComfyDetectInfo> {
  const key = comfyKey();
  if (!force && comfyCache && comfyCache.key === key && now() - comfyCache.at < DETECT_CACHE_TTL_MS) {
    return comfyCache.promise;
  }
  const promise = detectComfy();
  comfyCache = { key, at: now(), promise };
  promise.catch(() => {
    if (comfyCache?.promise === promise) comfyCache = null;
  });
  return promise;
}

/** 5 秒内复用探测结果 */
export function detectBlenderCached(force = false): Promise<BlenderDetectInfo> {
  const key = blenderKey();
  if (!force && blenderCache && blenderCache.key === key && now() - blenderCache.at < DETECT_CACHE_TTL_MS) {
    return blenderCache.promise;
  }
  const promise = detectBlender();
  blenderCache = { key, at: now(), promise };
  promise.catch(() => {
    if (blenderCache?.promise === promise) blenderCache = null;
  });
  return promise;
}

/** ComfyUI 启动前解析「用哪个目录 / 哪个 Python」：显式覆盖 > 已保存配置 > 自动探测推荐 */
export async function resolveComfyLaunchPaths(input: { dir?: string; python?: string } = {}): Promise<{
  dir: string;
  python: string;
  dirSource: 'override' | 'config' | 'detect';
  pythonSource: 'override' | 'config' | 'venv' | 'detect';
}> {
  const config = getEngineConfig();
  const info = await detectComfyCached();

  let dir: string | undefined;
  let dirSource: 'override' | 'config' | 'detect' = 'detect';
  if (input.dir) {
    dir = path.resolve(input.dir.trim());
    dirSource = 'override';
    if (!isDirectorySafe(dir)) throw new EngineError(`ComfyUI 目录不存在：${dir}`, 400);
    if (!isFileSafe(path.join(dir, 'main.py'))) {
      throw new EngineError(`ComfyUI 目录里没有 main.py：${dir}`, 400, '请选择 ComfyUI 的根目录（不要选上级目录或 venv 目录）。');
    }
  } else if (config.comfyDir) {
    dir = config.comfyDir;
    dirSource = 'config';
    if (!isDirectorySafe(dir)) {
      throw new EngineError(
        `配置的 ComfyUI 目录不存在：${dir}`,
        400,
        '请到「引擎工作台」重新自动探测或修改配置后再启动。',
      );
    }
    if (!isFileSafe(path.join(dir, 'main.py'))) {
      throw new EngineError(`配置的 ComfyUI 目录里没有 main.py：${dir}`, 400, '请重新选择 ComfyUI 根目录。');
    }
  } else {
    dir = info.recommended.dir;
    if (!dir || !isFileSafe(path.join(dir, 'main.py'))) {
      throw new EngineError(
        '未找到 ComfyUI 目录：请先点「自动探测」并应用推荐值，或手动填写包含 main.py 的 ComfyUI 根目录。',
        400,
      );
    }
  }

  let python: string | undefined;
  let pythonSource: 'override' | 'config' | 'venv' | 'detect' = 'detect';
  if (input.python) {
    python = path.resolve(input.python.trim());
    pythonSource = 'override';
    if (!isFileSafe(python)) throw new EngineError(`Python 解释器不存在：${python}`, 400);
  } else if (config.comfyPython) {
    python = config.comfyPython;
    pythonSource = 'config';
    if (!isFileSafe(python)) {
      throw new EngineError(
        `配置的 Python 解释器不存在：${python}`,
        400,
        '请填写 ComfyUI venv 里的 python.exe（Windows 通常是 venv\\Scripts\\python.exe）。',
      );
    }
  } else {
    python = findVenvPythons(dir)[0];
    if (python) pythonSource = 'venv';
    else {
      python = info.recommended.python;
      pythonSource = 'detect';
    }
    if (!python || !isFileSafe(python)) {
      throw new EngineError(
        '未找到 ComfyUI 的 Python 解释器：请填写 venv 里的 python.exe，或重新自动探测。',
        400,
      );
    }
  }

  return { dir, python, dirSource, pythonSource };
}

/** Blender 启动前解析可执行文件：显式覆盖 > 已保存配置 > 自动探测推荐 */
export async function resolveBlenderExecutable(inputPath?: string): Promise<{
  exe: string;
  source: 'override' | 'config' | 'detect';
}> {
  const config = getEngineConfig();
  if (inputPath) {
    const absolute = path.resolve(inputPath.trim());
    if (!isFileSafe(absolute)) throw new EngineError(`Blender 可执行文件不存在：${absolute}`, 400);
    return { exe: absolute, source: 'override' };
  }
  if (config.blenderPath) {
    if (!isFileSafe(config.blenderPath)) {
      throw new EngineError(
        `配置的 Blender 路径不可用：${config.blenderPath}`,
        400,
        '请到「引擎工作台」重新自动探测或修正 blenderPath。',
      );
    }
    return { exe: config.blenderPath, source: 'config' };
  }
  const info = await detectBlenderCached();
  if (!info.recommended) {
    throw new EngineError(
      '未找到 Blender：请安装 Blender 4.2 LTS+ 并填写 blender.exe 路径，或点「自动探测」应用推荐值。',
      400,
    );
  }
  return { exe: info.recommended, source: 'detect' };
}

