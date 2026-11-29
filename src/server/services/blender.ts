import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { getSetting } from '../db.ts';
import { PATHS } from '../env.ts';
import { errorMessage, now, safeName, uid } from '../utils.ts';
import type { BlenderStatus } from '../../shared/types.ts';

const execFileAsync = promisify(execFile);

/** Blender 官方下载页（前端引导卡片使用） */
export const BLENDER_DOWNLOAD_URL = 'https://www.blender.org/download/';

/** 常见安装根目录（每个根目录下既支持 blender.exe 也支持 <版本号>/blender.exe） */
const CANDIDATES = [
  'C:\\Program Files\\Blender Foundation',
  'C:\\Program Files (x86)\\Blender Foundation',
  'D:\\Blender',
  'D:\\Program Files\\Blender Foundation',
  'E:\\Blender',
  'G:\\Blender',
  'G:\\Program Files\\Blender Foundation',
];

/** 非 Windows 平台的常见可执行文件位置（保持跨平台可用） */
const DIRECT_CANDIDATES = ['/Applications/Blender.app/Contents/MacOS/Blender', '/usr/bin/blender', '/usr/local/bin/blender', '/snap/bin/blender', '/opt/blender/blender'];

function readdirSafe(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function isFileSafe(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function versionWeight(target: string): number {
  const match = /(\d+)\.(\d+)/.exec(target);
  if (!match) return 0;
  return Number(match[1]) * 1000 + Number(match[2]);
}

/** 扫描常见安装目录，返回所有找到的 Blender 可执行文件（新版本优先） */
function scanCandidates(): string[] {
  const found: string[] = [];
  for (const direct of DIRECT_CANDIDATES) {
    if (isFileSafe(direct)) found.push(direct);
  }
  for (const root of CANDIDATES) {
    if (!fs.existsSync(root)) continue;
    const direct = path.join(root, 'blender.exe');
    if (isFileSafe(direct)) found.push(direct);
    for (const entry of readdirSafe(root)) {
      if (!entry.isDirectory()) continue;
      const exe = path.join(root, entry.name, 'blender.exe');
      if (isFileSafe(exe)) found.push(exe);
    }
  }
  return found.sort((a, b) => versionWeight(b) - versionWeight(a) || a.localeCompare(b));
}

/** 检测结果状态：前端按此展示不同引导文案 */
export type BlenderState = 'ready' | 'not-installed' | 'path-unrecognized' | 'version-too-old' | 'launch-failed';

/** 建议的最低 Blender 版本（内置模板兼容 3.x，4.2 LTS+ 最佳） */
export const MIN_SUPPORTED_BLENDER = '3.0';

export type BlenderSource = 'settings' | 'path' | 'scan';

export interface BlenderResolution {
  exe: string | null;
  source: BlenderSource | null;
  /** 设置里填写的路径（即使不存在也带出来，便于前端提示） */
  configuredPath: string | null;
  /** 设置了路径但文件不存在 / 不是文件 */
  configuredInvalid: boolean;
}

export interface BlenderCheckResult extends BlenderStatus {
  state: BlenderState;
  configuredPath: string | null;
  source?: BlenderSource;
  minSupportedVersion: string;
  /** 版本比较权重：主版本 * 1000 + 次版本（如 4.2 → 4002） */
  versionWeight?: number;
}

function versionWeightOf(version?: string): number {
  if (!version) return 0;
  const match = /^(\d+)(?:\.(\d+))?/.exec(version.trim());
  if (!match) return 0;
  return Number(match[1]) * 1000 + Number(match[2] ?? 0);
}

/** 只保留可读的错误片段，避免 Windows 本地编码的 stderr 变成乱码写进用户提示 */
function readableErrorText(err: unknown, max = 140): string {
  const raw = errorMessage(err);
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? '';
  const clean = firstLine.replace(/\uFFFD/g, '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
  if (!clean) return '';
  // 出现非 ASCII / 中文 / 常见标点之外的字符（典型是乱码）就整段丢弃
  if (/[^\x20-\x7e\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(clean)) return '';
  return clean.slice(0, max);
}

/** 版本比较：低于 MIN_SUPPORTED_BLENDER 判定版本过低；解析不出返回 unknown */
export function classifyBlenderVersion(version?: string): 'ready' | 'version-too-old' | 'unknown' {
  if (!version) return 'unknown';
  return versionWeightOf(version) >= versionWeightOf(MIN_SUPPORTED_BLENDER) ? 'ready' : 'version-too-old';
}

/**
 * 解析 Blender 可执行文件：设置 > PATH > 常见安装目录。
 * 与旧版 `resolveBlender` 的区别：会把「设置里填了但文件不存在」单独标记出来，
 * 同时仍会继续尝试 PATH / 自动扫描，避免错误路径挡住可用的安装。
 */
export async function resolveBlenderDetailed(): Promise<BlenderResolution> {
  const configuredRaw = getSetting('blenderPath');
  const configuredPath = typeof configuredRaw === 'string' && configuredRaw.trim() ? configuredRaw.trim() : null;
  const configuredInvalid = Boolean(configuredPath) && !isFileSafe(configuredPath!);
  if (configuredPath && !configuredInvalid) {
    return { exe: configuredPath, source: 'settings', configuredPath, configuredInvalid: false };
  }
  try {
    const { stdout } = await execFileAsync('where.exe', ['blender'], { timeout: 5000, windowsHide: true });
    const first = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((line) => line && fs.existsSync(line));
    if (first) return { exe: first, source: 'path', configuredPath, configuredInvalid };
  } catch {
    /* 不在 PATH 中 */
  }
  const scanned = scanCandidates();
  return { exe: scanned[0] ?? null, source: scanned[0] ? 'scan' : null, configuredPath, configuredInvalid };
}

/** 解析 Blender 可执行文件路径：设置 > PATH > 常见安装目录 */
export async function resolveBlender(): Promise<string | null> {
  return (await resolveBlenderDetailed()).exe;
}

/** 读取 Blender 版本号，并把「未安装 / 路径错误 / 启动失败 / 版本过低」区分为不同状态 */
export async function checkBlender(): Promise<BlenderCheckResult> {
  const resolution = await resolveBlenderDetailed();
  const common = {
    installed: false,
    path: resolution.exe ?? undefined,
    configuredPath: resolution.configuredPath,
    source: resolution.source ?? undefined,
    minSupportedVersion: MIN_SUPPORTED_BLENDER,
  } satisfies Omit<BlenderCheckResult, 'message' | 'state'>;

  if (!resolution.exe) {
    if (resolution.configuredInvalid) {
      return {
        ...common,
        state: 'path-unrecognized',
        message: `已填写的 Blender 路径「${resolution.configuredPath}」不存在或不可读，自动扫描也没找到可用的 blender.exe。请到「设置 → 创作引擎」修正路径，或清空路径让星巢自动扫描常见安装目录。`,
      };
    }
    return {
      ...common,
      state: 'not-installed',
      message: '未检测到 Blender。安装后可在「设置 → 创作引擎」里指定 blender.exe 路径；未安装时仍可用演示模式跑通整条流程。',
    };
  }

  try {
    const { stdout } = await execFileAsync(resolution.exe, ['--version'], { timeout: 15000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
    const version = /Blender\s+([\d.]+)/.exec(stdout)?.[1];
    const versionWeight = versionWeightOf(version);
    if (classifyBlenderVersion(version) === 'version-too-old') {
      return {
        ...common,
        // 版本过低视为「不能用于真实渲染」：继续走演示模式，避免用户点渲染就报错
        installed: false,
        version,
        versionWeight,
        state: 'version-too-old',
        message: `检测到 Blender ${version}，低于建议的最低版本 ${MIN_SUPPORTED_BLENDER}（推荐 4.2 LTS+）。旧版 bpy API 与内置模板可能不兼容，升级前会继续使用演示模式。`,
      };
    }
    return {
      ...common,
      installed: true,
      version,
      versionWeight,
      state: 'ready',
      message: `Blender ${version ?? ''} 已就绪`.trim(),
    };
  } catch (err) {
    const detail = readableErrorText(err);
    return {
      ...common,
      installed: false,
      state: 'launch-failed',
      message: `检测到 Blender（${resolution.exe}），但执行 --version 失败${detail ? `：${detail}` : '（可能是安装不完整、权限不足或被安全软件拦截）'}。请确认安装完整后重新检测，或重新选择 blender.exe。`,
    };
  }
}

export interface GpuInfo {
  name: string;
  memoryMb?: number;
  driver?: string;
}

let gpuCache: { at: number; value: GpuInfo | null } | null = null;

/**
 * 探测 NVIDIA 显卡（nvidia-smi 可选依赖，失败/不存在时静默返回 null）。
 * 结果缓存 60s，避免状态轮询反复拉起子进程。
 */
export async function probeGpu(force = false): Promise<GpuInfo | null> {
  if (!force && gpuCache && now() - gpuCache.at < 60_000) return gpuCache.value;
  let value: GpuInfo | null = null;
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader,nounits'],
      { timeout: 4000, windowsHide: true },
    );
    const first = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (first) {
      const [name, memory, driver] = first.split(',').map((part) => part.trim());
      if (name) {
        const memoryMb = Number.parseInt(memory ?? '', 10);
        value = { name, memoryMb: Number.isFinite(memoryMb) ? memoryMb : undefined, driver: driver || undefined };
      }
    }
  } catch {
    value = null;
  }
  gpuCache = { at: now(), value };
  return value;
}

export function gpuHint(gpu: GpuInfo | null): string {
  if (gpu) {
    const memory = gpu.memoryMb ? ` · ${Math.round(gpu.memoryMb / 1024)}GB 显存` : '';
    return `已检测到 ${gpu.name}${memory}。EEVEE 出图更快；CYCLES 可在 Blender 偏好里开启 GPU 计算加速。`;
  }
  return '未检测到 NVIDIA GPU（nvidia-smi 不可用）。EEVEE 可能仍可无头出图（本机 Blender 4.2.23 实测 1280²/32 采样约 4–15 秒）；若日志报 OpenGL/EGL 错误，请改用 CYCLES（CPU）并降低分辨率与采样。';
}

export interface BlenderRunResult {
  ok: boolean;
  log: string;
  outputUrl?: string;
  outputFile?: string;
  /** 可选的 GLB 模型产物（脚本含 {{GLB_OUTPUT}} 哨兵且导出成功时才有） */
  glbOutputUrl?: string;
  glbOutputFile?: string;
  error?: string;
  tookMs: number;
  timedOut?: boolean;
}

/** 执行 bpy 脚本并渲染 PNG（无头模式）；可选同时导出 GLB */
export async function runBlenderScript(
  script: string,
  outputName = `${uid('render')}.png`,
  timeoutMs = 300_000,
  glbOutputName?: string,
): Promise<BlenderRunResult> {
  const started = now();
  const exe = await resolveBlender();
  if (!exe) {
    return { ok: false, log: '', error: '未找到 Blender 可执行文件，请先在设置里填写 blender.exe 路径', tookMs: 0 };
  }

  // 临时脚本放在 data/scripts/_run 子目录，执行完立即删除，脚本库只保留用户主动保存的文件
  const runDir = path.join(PATHS.scripts, '_run');
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(PATHS.renders, { recursive: true });
  // 顺手清理 24 小时前的残留临时脚本（进程被杀时可能留下）
  try {
    for (const entry of fs.readdirSync(runDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.py')) continue;
      const file = path.join(runDir, entry.name);
      if (now() - fs.statSync(file).mtimeMs > 24 * 3600 * 1000) fs.unlinkSync(file);
    }
  } catch {
    /* 忽略清理失败 */
  }

  const scriptPath = path.join(runDir, `${uid('bpy')}.py`);
  const outPath = path.join(PATHS.renders, safeName(outputName));
  const glbPath = glbOutputName ? path.join(PATHS.renders, safeName(glbOutputName)) : null;
  const finalScript = script
    .replaceAll('{{OUTPUT}}', outPath.replaceAll('\\', '\\\\'))
    .replaceAll('{{OUTPUT_DIR}}', PATHS.renders.replaceAll('\\', '\\\\'))
    .replaceAll('{{GLB_OUTPUT}}', glbPath ? glbPath.replaceAll('\\', '\\\\') : '');
  fs.writeFileSync(scriptPath, finalScript, 'utf8');

  try {
    const { stdout, stderr } = await execFileAsync(
      exe,
      // --python-exit-code 让 Python 异常以非 0 退出，便于区分「脚本报错」和「没写文件」
      ['-b', '--python-exit-code', '1', '--python', scriptPath],
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
    );
    const log = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
    if (!fs.existsSync(outPath)) {
      return { ok: false, log: log.slice(-8000), error: '脚本执行结束但没有生成渲染文件，请检查 OUTPUT 写入与相机设置', tookMs: now() - started };
    }
    const size = fs.statSync(outPath).size;
    if (size <= 0) {
      return { ok: false, log: log.slice(-8000), error: '渲染文件为空，渲染可能被中断', tookMs: now() - started };
    }
    const glbExists = Boolean(glbPath && fs.existsSync(glbPath) && fs.statSync(glbPath).size > 0);
    return {
      ok: true,
      log: log.slice(-8000),
      outputUrl: `/media/renders/${path.basename(outPath)}`,
      outputFile: outPath,
      ...(glbExists && glbPath
        ? { glbOutputUrl: `/media/renders/${path.basename(glbPath)}`, glbOutputFile: glbPath }
        : {}),
      tookMs: now() - started,
    };
  } catch (err) {
    const detail = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean; signal?: string };
    const log = `${detail.stdout ?? ''}\n${detail.stderr ?? ''}`.trim();
    const timedOut = detail.killed === true || detail.signal === 'SIGTERM' || /timed out/i.test(detail.message ?? '');
    return {
      ok: false,
      log: log.slice(-8000),
      error: timedOut
        ? `渲染超时（${Math.round(timeoutMs / 1000)} 秒）：请降低分辨率/采样，或改用 EEVEE；也可在任务日志里确认卡在哪一步。`
        : `Blender 渲染失败：${errorMessage(err).slice(0, 800)}`,
      timedOut,
      tookMs: now() - started,
    };
  } finally {
    try {
      fs.unlinkSync(scriptPath);
    } catch {
      /* 临时脚本可能已被手动删除 */
    }
  }
}

export interface BlenderFailureHint {
  code: string;
  title: string;
  advice: string;
}

/** 常见 Blender / 环境错误 → 中文建议（顺序即优先级，最多返回 4 条） */
const FAILURE_HINT_RULES: Array<{ code: string; test: RegExp; title: string; advice: string }> = [
  {
    code: 'blender-missing',
    test: /未找到 Blender 可执行文件|cannot find|no such file|ENOENT|找不到.*blender/i,
    title: '找不到 Blender 可执行文件',
    advice: '到「设置 → 创作引擎」填写真实的 blender.exe 路径，或把 Blender 加入系统 PATH 后点「重新检测」。',
  },
  {
    code: 'permission',
    test: /EACCES|EPERM|Permission denied|Access is denied|拒绝访问/i,
    title: '没有执行权限',
    advice: '确认 blender.exe 没有被安全软件拦截、当前用户可读取并执行；必要时换一个安装目录重装。',
  },
  {
    code: 'gpu-environment',
    test: /EGL|OpenGL|GLX|Vulkan|GPU backend|Unable to open a display|Failed to create .*(context|device)|Cannot initialize .*(GPU|OpenGL)/i,
    title: '图形 / 显卡环境不可用',
    advice: '无头环境通常没有可用 OpenGL：改用 CYCLES（CPU）并降低分辨率，或在带显卡驱动的桌面会话中运行。',
  },
  {
    code: 'python-module',
    test: /ModuleNotFoundError|ImportError|No module named/i,
    title: 'Python 模块缺失',
    advice: '脚本引用了 Blender 自带环境没有的库。删掉相关 import，改用 bpy / mathutils 等内置模块实现。',
  },
  {
    code: 'python-traceback',
    test: /Traceback \(most recent call last\)|Python script failed|Error: Python/i,
    title: '脚本执行报错',
    advice: '看日志最后一行 Python 异常；常见是 API 名称/参数与 Blender 版本不匹配，先对照版本调整脚本。',
  },
  {
    code: 'engine-unavailable',
    test: /(engine|renderer).*(not (available|found|supported)|unknown)|invalid engine|enum[^\n]*engine/i,
    title: '渲染引擎不可用',
    advice: '旧版 Blender 没有 BLENDER_EEVEE_NEXT：改用 CYCLES，或升级到 4.2 LTS+。',
  },
  {
    code: 'output-missing',
    test: /没有生成渲染文件|Cannot open file|Cannot write|No such file[^\n]*(png|jpg|render)/i,
    title: '没有写出渲染文件',
    advice: '检查脚本是否设置了相机、render.filepath 是否指向 OUTPUT；输出目录无写入权限也会失败。',
  },
  {
    code: 'output-empty',
    test: /渲染文件为空/i,
    title: '渲染文件为空',
    advice: '渲染进程被中断或磁盘已满；降低分辨率/采样后重试，并确认磁盘剩余空间。',
  },
];

/**
 * 从渲染失败的错误与日志里提取可读诊断。
 * 未命中任何规则时返回空数组，调用方回落到通用排查建议。
 */
export function diagnoseBlenderFailure(log: string, opts: { error?: string; timedOut?: boolean } = {}): BlenderFailureHint[] {
  const hints: BlenderFailureHint[] = [];
  if (opts.timedOut) {
    hints.push({
      code: 'timeout',
      title: '渲染超时',
      advice: '降低分辨率/采样或改用 EEVEE；也可以先用低分辨率跑一遍确认脚本本身能出图。',
    });
  }
  const text = `${opts.error ?? ''}\n${log ?? ''}`;
  for (const rule of FAILURE_HINT_RULES) {
    if (hints.length >= 4) break;
    if (!rule.test.test(text)) continue;
    if (hints.some((hint) => hint.code === rule.code)) continue;
    hints.push({ code: rule.code, title: rule.title, advice: rule.advice });
  }
  return hints.slice(0, 4);
}


/* ------------------------------------------------------------------ 内置风格模板库 */

export type ScriptTemplateId = 'product' | 'clay' | 'neon' | 'lowpoly';

export interface ScriptTemplate {
  id: ScriptTemplateId;
  /** 中文名，与前端风格预设一一对应 */
  name: string;
  /** 一句话风格说明（前端展示） */
  description: string;
  /** 完整 bpy 脚本（含 {{OUTPUT}} 与 NEST_* 读取） */
  script: string;
}

/**
 * 模板基底：所有可变部分都写成 __NEST_TPL_*__ 哨兵，
 * 由 fillTemplateSentinels() 用 Python 字面量安全替换（split/join，避免 replace 的 $ 语义）。
 * 这样 4 套模板共享同一套经过验证的 bpy 逻辑，只在配色/材质/灯光/面数上有差异。
 */
const SCRIPT_TEMPLATE_BASE = `# 星巢 StarNest · Blender bpy 风格模板：__NEST_TPL_STYLE_NAME__
# 模板 id：__NEST_TPL_STYLE_ID__ · __NEST_TPL_STYLE_BLURB__
# 服务端会把 {{OUTPUT}} 替换成最终 PNG 路径，并在文件头注入 NEST_* 渲染参数。
import bpy
import math

OUTPUT = "{{OUTPUT}}"

# ---- 渲染参数：服务端注入 NEST_* 变量；单独运行脚本时使用默认值 ----
_engine = str(globals().get("NEST_ENGINE", "EEVEE")).upper()
_res_x = int(globals().get("NEST_RESOLUTION_X", 1280))
_res_y = int(globals().get("NEST_RESOLUTION_Y", 1280))
_samples = int(globals().get("NEST_SAMPLES", 64))

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene


def principled(name, color, metallic=0.0, roughness=0.5, emission=None, emission_strength=0.0):
    """创建 Principled BSDF 材质，兼容 3.x / 4.x 的发光输入名。"""
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    if bsdf is None:
        return mat
    bsdf.inputs["Base Color"].default_value = color
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness
    if emission is not None:
        emission_socket = bsdf.inputs.get("Emission Color")
        if emission_socket is None:
            emission_socket = bsdf.inputs.get("Emission")
        if emission_socket is not None:
            emission_socket.default_value = emission
        strength_socket = bsdf.inputs.get("Emission Strength")
        if strength_socket is not None:
            strength_socket.default_value = emission_strength
    return mat


# ---- 主体：星环（面数由模板决定，低多边形风格会更少） ----
bpy.ops.mesh.primitive_torus_add(
    major_radius=1.15,
    minor_radius=0.34,
    major_segments=__NEST_TPL_TORUS_MAJOR__,
    minor_segments=__NEST_TPL_TORUS_MINOR__,
    location=(0, 0, 1.05),
)
core = bpy.context.active_object
core.name = "StarCore"
core.data.materials.append(
    principled(
        "CoreMaterial",
        __NEST_TPL_CORE_COLOR__,
        metallic=__NEST_TPL_CORE_METALLIC__,
        roughness=__NEST_TPL_CORE_ROUGHNESS__,
    )
)

# ---- 环境：地面 + 环绕星点 ----
bpy.ops.mesh.primitive_plane_add(size=24, location=(0, 0, 0))
floor = bpy.context.active_object
floor.name = "Ground"
floor.data.materials.append(
    principled(
        "GroundMaterial",
        __NEST_TPL_GROUND_COLOR__,
        metallic=__NEST_TPL_GROUND_METALLIC__,
        roughness=__NEST_TPL_GROUND_ROUGHNESS__,
    )
)

for i in range(__NEST_TPL_SAT_COUNT__):
    angle = i * math.pi * 2 / __NEST_TPL_SAT_COUNT__
    bpy.ops.mesh.primitive_uv_sphere_add(
        radius=__NEST_TPL_SAT_RADIUS__,
        location=(math.cos(angle) * 2.15, math.sin(angle) * 2.15, 1.05 + math.sin(angle * 2.0) * 0.32),
    )
    ball = bpy.context.active_object
    ball.name = "Satellite_%d" % i
    hue = __NEST_TPL_SAT_HUE__
    ball.data.materials.append(
        principled(
            "SatelliteMat_%d" % i,
            hue,
            metallic=__NEST_TPL_SAT_METALLIC__,
            roughness=__NEST_TPL_SAT_ROUGHNESS__,
            emission=hue,
            emission_strength=__NEST_TPL_SAT_EMISSION__,
        )
    )

# ---- 相机：始终对准星环 ----
bpy.ops.object.empty_add(type="PLAIN_AXES", location=(0, 0, 1.05))
target = bpy.context.active_object
target.name = "CameraTarget"

bpy.ops.object.camera_add(location=(4.4, -5.0, 3.6))
cam = bpy.context.active_object
cam.data.lens = __NEST_TPL_CAMERA_LENS__
constraint = cam.constraints.new(type="TRACK_TO")
constraint.target = target
constraint.track_axis = "TRACK_NEGATIVE_Z"
constraint.up_axis = "UP_Y"
scene.camera = cam

# ---- 三点布光 ----
bpy.ops.object.light_add(type="AREA", location=(3.4, -3.8, 6.2))
key = bpy.context.active_object
key.data.energy = __NEST_TPL_KEY_ENERGY__
key.data.size = 6

bpy.ops.object.light_add(type="AREA", location=(-4.5, 2.8, 3.4))
fill = bpy.context.active_object
fill.data.energy = __NEST_TPL_FILL_ENERGY__
fill.data.color = __NEST_TPL_FILL_COLOR__
fill.data.size = 9

bpy.ops.object.light_add(type="AREA", location=(0.5, 4.6, 2.4))
rim = bpy.context.active_object
rim.data.energy = __NEST_TPL_RIM_ENERGY__
rim.data.color = __NEST_TPL_RIM_COLOR__
rim.data.size = 5

# ---- 世界背景 ----
world = bpy.data.worlds.new("StarNestWorld")
world.use_nodes = True
background = world.node_tree.nodes.get("Background")
if background is not None:
    background.inputs[0].default_value = __NEST_TPL_WORLD_COLOR__
    background.inputs[1].default_value = __NEST_TPL_WORLD_STRENGTH__
scene.world = world

# ---- 渲染设置：优先使用服务端注入的引擎 / 分辨率 / 采样 ----
engine_ids = [item.identifier for item in bpy.types.RenderSettings.bl_rna.properties["engine"].enum_items]
if _engine == "CYCLES" and "CYCLES" in engine_ids:
    scene.render.engine = "CYCLES"
    try:
        scene.cycles.samples = _samples
        scene.cycles.use_denoising = True
        scene.cycles.device = "CPU"
    except Exception as exc:
        print("NEST_WARN cycles:", exc)
else:
    for candidate in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
        if candidate in engine_ids:
            scene.render.engine = candidate
            break
    try:
        scene.eevee.taa_render_samples = _samples
    except Exception as exc:
        print("NEST_WARN eevee:", exc)

scene.render.resolution_x = _res_x
scene.render.resolution_y = _res_y
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = "PNG"
scene.render.film_transparent = False
scene.render.filepath = OUTPUT

print("NEST_TEMPLATE", "__NEST_TPL_STYLE_ID__")
print("NEST_RENDER_START", scene.render.engine, _res_x, _res_y, _samples)
bpy.ops.render.render(write_still=True)
print("NEST_RENDER_DONE", OUTPUT)

# ---- 导出 GLB（服务端开启时注入 {{GLB_OUTPUT}}；失败不影响 PNG 渲染）----
_glb_path = "{{GLB_OUTPUT}}"
if _glb_path:
    try:
        bpy.ops.export_scene.gltf(filepath=_glb_path, export_format="GLB")
        print("NEST_GLB_DONE", _glb_path)
    except Exception as exc:
        print("NEST_GLB_FAILED", exc)
`;

const TEMPLATE_SENTINEL_RE = /__NEST_TPL_[A-Z0-9_]+__/g;

/**
 * 安全哨兵替换：只替换已知哨兵；任何未替换的哨兵都会抛错，避免把半成品模板交给 Blender。
 * 使用 split/join 而不是 String.replace，避免替换值里的 `$&` / `$1` 被当成特殊模式。
 */
function fillTemplateSentinels(base: string, values: Record<string, string>, templateId: string): string {
  let result = base;
  for (const [key, value] of Object.entries(values)) {
    const token = `__NEST_TPL_${key}__`;
    if (!base.includes(token)) throw new Error(`内置模板 ${templateId} 缺少哨兵 ${token}`);
    if (!value) throw new Error(`内置模板 ${templateId} 的哨兵 ${token} 没有值`);
    result = result.split(token).join(value);
  }
  const leftovers = result.match(TEMPLATE_SENTINEL_RE);
  if (leftovers?.length) {
    throw new Error(`内置模板 ${templateId} 存在未替换哨兵：${Array.from(new Set(leftovers)).join(', ')}`);
  }
  return result;
}

interface TemplateSpec {
  id: ScriptTemplateId;
  name: string;
  description: string;
  values: Record<string, string>;
}

const TEMPLATE_SPECS: TemplateSpec[] = [
  {
    id: 'product',
    name: '产品渲染',
    description: '冷调金属 + 青色高光 + 深色棚拍，适合产品主视觉',
    values: {
      TORUS_MAJOR: '128',
      TORUS_MINOR: '32',
      CORE_COLOR: '(0.28, 0.68, 1.0, 1.0)',
      CORE_METALLIC: '0.95',
      CORE_ROUGHNESS: '0.16',
      GROUND_COLOR: '(0.02, 0.03, 0.05, 1.0)',
      GROUND_METALLIC: '0.2',
      GROUND_ROUGHNESS: '0.35',
      SAT_COUNT: '7',
      SAT_RADIUS: '0.13',
      SAT_HUE: '(0.85, 0.45 + i * 0.05, 1.0 - i * 0.03, 1.0)',
      SAT_METALLIC: '0.35',
      SAT_ROUGHNESS: '0.28',
      SAT_EMISSION: '0.6',
      CAMERA_LENS: '55',
      KEY_ENERGY: '1500',
      FILL_ENERGY: '550',
      FILL_COLOR: '(0.45, 0.68, 1.0)',
      RIM_ENERGY: '900',
      RIM_COLOR: '(1.0, 0.55, 0.75)',
      WORLD_COLOR: '(0.015, 0.022, 0.045, 1.0)',
      WORLD_STRENGTH: '0.35',
    },
  },
  {
    id: 'clay',
    name: '黏土风格',
    description: '粉彩黏土 + 柔光棚拍，哑光圆润、低对比',
    values: {
      TORUS_MAJOR: '72',
      TORUS_MINOR: '20',
      CORE_COLOR: '(0.96, 0.73, 0.64, 1.0)',
      CORE_METALLIC: '0.0',
      CORE_ROUGHNESS: '0.82',
      GROUND_COLOR: '(0.93, 0.86, 0.78, 1.0)',
      GROUND_METALLIC: '0.0',
      GROUND_ROUGHNESS: '0.78',
      SAT_COUNT: '6',
      SAT_RADIUS: '0.17',
      SAT_HUE: '(0.98, 0.84 - i * 0.025, 0.74, 1.0)',
      SAT_METALLIC: '0.0',
      SAT_ROUGHNESS: '0.9',
      SAT_EMISSION: '0.0',
      CAMERA_LENS: '60',
      KEY_ENERGY: '700',
      FILL_ENERGY: '340',
      FILL_COLOR: '(1.0, 0.93, 0.86)',
      RIM_ENERGY: '360',
      RIM_COLOR: '(0.95, 0.8, 0.92)',
      WORLD_COLOR: '(0.9, 0.84, 0.76, 1.0)',
      WORLD_STRENGTH: '0.9',
    },
  },
  {
    id: 'neon',
    name: '霓虹夜景',
    description: '青紫霓虹 + 湿润地面反射，暗背景高对比',
    values: {
      TORUS_MAJOR: '128',
      TORUS_MINOR: '32',
      CORE_COLOR: '(0.05, 0.9, 0.95, 1.0)',
      CORE_METALLIC: '0.55',
      CORE_ROUGHNESS: '0.18',
      GROUND_COLOR: '(0.01, 0.012, 0.035, 1.0)',
      GROUND_METALLIC: '0.6',
      GROUND_ROUGHNESS: '0.1',
      SAT_COUNT: '9',
      SAT_RADIUS: '0.1',
      SAT_HUE: '(0.15 + i * 0.06, 0.35, 1.0, 1.0)',
      SAT_METALLIC: '0.2',
      SAT_ROUGHNESS: '0.2',
      SAT_EMISSION: '3.2',
      CAMERA_LENS: '45',
      KEY_ENERGY: '260',
      FILL_ENERGY: '240',
      FILL_COLOR: '(0.2, 0.55, 1.0)',
      RIM_ENERGY: '800',
      RIM_COLOR: '(1.0, 0.2, 0.75)',
      WORLD_COLOR: '(0.012, 0.01, 0.04, 1.0)',
      WORLD_STRENGTH: '0.2',
    },
  },
  {
    id: 'lowpoly',
    name: '低多边形',
    description: '低面数几何 + 扁平色块，等距视角、沙色背景',
    values: {
      TORUS_MAJOR: '18',
      TORUS_MINOR: '6',
      CORE_COLOR: '(0.44, 0.7, 0.5, 1.0)',
      CORE_METALLIC: '0.15',
      CORE_ROUGHNESS: '0.55',
      GROUND_COLOR: '(0.72, 0.68, 0.54, 1.0)',
      GROUND_METALLIC: '0.0',
      GROUND_ROUGHNESS: '0.9',
      SAT_COUNT: '6',
      SAT_RADIUS: '0.2',
      SAT_HUE: '(0.9, 0.62 + i * 0.02, 0.3, 1.0)',
      SAT_METALLIC: '0.1',
      SAT_ROUGHNESS: '0.6',
      SAT_EMISSION: '0.0',
      CAMERA_LENS: '70',
      KEY_ENERGY: '900',
      FILL_ENERGY: '420',
      FILL_COLOR: '(0.82, 0.9, 1.0)',
      RIM_ENERGY: '300',
      RIM_COLOR: '(1.0, 0.86, 0.6)',
      WORLD_COLOR: '(0.62, 0.72, 0.78, 1.0)',
      WORLD_STRENGTH: '0.85',
    },
  },
];

function buildScriptTemplate(spec: TemplateSpec): ScriptTemplate {
  const values: Record<string, string> = {
    STYLE_ID: spec.id,
    STYLE_NAME: spec.name,
    STYLE_BLURB: spec.description,
    ...spec.values,
  };
  const script = fillTemplateSentinels(SCRIPT_TEMPLATE_BASE, values, spec.id);
  if (!script.includes('{{OUTPUT}}')) throw new Error(`内置模板 ${spec.id} 缺少 {{OUTPUT}} 占位`);
  if (!script.includes('NEST_ENGINE')) throw new Error(`内置模板 ${spec.id} 缺少 NEST_* 参数读取`);
  return { id: spec.id, name: spec.name, description: spec.description, script };
}

/** 4 套内置风格模板（默认第一套为产品渲染） */
export const SCRIPT_TEMPLATES: ScriptTemplate[] = TEMPLATE_SPECS.map(buildScriptTemplate);

export const DEFAULT_TEMPLATE_ID: ScriptTemplateId = 'product';

/**
 * 按 id / 中文名 / 关键词解析模板；未知值回落到产品渲染模板。
 * 前端旧版本可能只传 style 中文名（“黏土风格”），这里一并兼容。
 */
export function getScriptTemplate(idOrName?: string | null): ScriptTemplate {
  const needle = (idOrName ?? '').trim().toLowerCase();
  if (!needle) return SCRIPT_TEMPLATES[0];
  const byId = SCRIPT_TEMPLATES.find((item) => item.id === needle);
  if (byId) return byId;
  const byName = SCRIPT_TEMPLATES.find((item) => item.name.toLowerCase() === needle);
  if (byName) return byName;
  const byKeyword = SCRIPT_TEMPLATES.find(
    (item) => needle.includes(item.id) || needle.includes(item.name.toLowerCase()) || item.name.toLowerCase().includes(needle),
  );
  return byKeyword ?? SCRIPT_TEMPLATES[0];
}
