import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getProvider, getSetting, getSettings, logActivity } from '../db.ts';
import { HOST, PORT, PATHS } from '../env.ts';
import { complete } from '../gateway.ts';
import {
  BLENDER_DOWNLOAD_URL,
  checkBlender,
  DEFAULT_TEMPLATE_ID,
  diagnoseBlenderFailure,
  getScriptTemplate,
  gpuHint,
  probeGpu,
  runBlenderScript,
  SCRIPT_TEMPLATES,
  type BlenderFailureHint,
  type GpuInfo,
} from '../services/blender.ts';
import { createJob, getJob, listJobs, updateJob } from '../services/mediaJobs.ts';
import { writePlaceholderImage } from '../services/mockArt.ts';
import { errorMessage, now, resolveInside, safeName, uid } from '../utils.ts';
import type { MediaJob, MediaOutput, Render3DResult } from '../../shared/types.ts';

/* ------------------------------------------------------------------ 常量 / 类型 */

const STATUS_TTL_MS = 30_000;
const DEFAULT_ENGINE = 'EEVEE' as const;
const DEFAULT_RESOLUTION: [number, number] = [1280, 1280];
const DEFAULT_SAMPLES = 64;
const MAX_SCRIPT_LENGTH = 200_000;

type Engine = 'EEVEE' | 'CYCLES';

export interface ThreeDefaultModel {
  providerId: string;
  providerName: string;
  modelId: string;
  modelLabel: string;
  kind: string;
  demo: boolean;
}

export interface ThreeStatus {
  installed: boolean;
  /** 检测状态：ready / not-installed / path-unrecognized / version-too-old / launch-failed */
  state: 'ready' | 'not-installed' | 'path-unrecognized' | 'version-too-old' | 'launch-failed';
  /** Blender 可执行文件来源：settings / path / scan */
  source?: 'settings' | 'path' | 'scan';
  /** 建议的最低版本（给前端引导文案用） */
  minSupportedVersion: string;
  /** 当前 Blender 能否导出 GLB（>=3.0 且可用） */
  canExportGlb: boolean;
  path?: string;
  version?: string;
  message: string;
  gpu: GpuInfo | null;
  gpuHint: string;
  defaultModel: ThreeDefaultModel | null;
  configuredPath: string | null;
  downloadUrl: string;
  checkedAt: number;
  cached: boolean;
  ageMs: number;
}

export interface Script3DResponse {
  /** 可直接执行的 bpy 脚本（不含 Markdown 围栏） */
  script: string;
  /** 脚本来源：模板 / 厂商 · 模型 */
  source: string;
  /** 给用户看的补充说明（演示模式、回落原因等） */
  note: string;
  /** 带 Markdown 代码围栏的完整回复，便于复制/展示 */
  raw: string;
  /** 内置演示引擎产出 */
  demo: boolean;
  /** 生成失败后回落到模板 */
  fallback?: boolean;
  providerId?: string;
  modelId?: string;
  style?: string;
  /** 本次使用的内置风格模板 id（product / clay / neon / lowpoly） */
  templateId?: string;
  error?: string;
}

export interface Render3DResponse extends Render3DResult {
  demo?: boolean;
  note?: string;
  tookMs?: number;
  engine?: Engine;
  resolution?: [number, number];
  samples?: number;
  paramsNote?: string;
  /** 本次渲染使用的内置模板 id（手改脚本时可能为空） */
  templateId?: string;
  /** 由历史任务「用此脚本重跑」时，记录来源任务 id */
  rerunOf?: string;
  /** 本次真实渲染同时导出的 GLB 模型 URL（无则省略） */
  glbUrl?: string;
  /** 失败时基于日志映射出的中文诊断（成功时不返回） */
  diagnosis?: BlenderFailureHint[];
}

interface RenderOptions {
  engine: Engine;
  resolution: [number, number];
  samples: number;
}

/* ------------------------------------------------------------------ 脚本生成提示词 */

const SCRIPT_SYSTEM = `你是 Blender 的 bpy 脚本专家。请根据用户的描述生成一份可直接用 \`blender -b --python script.py\` 执行的完整 Python 脚本。
硬性要求：
1. 只输出 Python 代码，放在一个 \`\`\`python 代码块里，不要解释。
2. 脚本第一行逻辑调用 bpy.ops.wm.read_factory_settings(use_empty=True)。
3. 必须设置场景相机、灯光、世界背景、渲染引擎、分辨率，并在最后渲染到 OUTPUT。
4. 输出路径必须使用占位符 "{{OUTPUT}}"，不要写死路径，也不要自己创建目录。
5. 渲染引擎读取服务端注入的变量：NEST_ENGINE（'EEVEE' 或 'CYCLES'）、NEST_RESOLUTION_X、NEST_RESOLUTION_Y、NEST_SAMPLES；用 globals().get(...) 给默认值，兼容单独运行。
6. 优先 'BLENDER_EEVEE_NEXT'，旧版本回落到 'BLENDER_EEVEE'；用 bpy.types.RenderSettings.bl_rna.properties['engine'].enum_items 判断可用引擎。
7. 材质使用 Principled BSDF，注意金属度/粗糙度/自发光搭配；相机构图居中，用 TRACK_TO 约束对准主体。
8. 风格：干净的产品级渲染，有氛围光，避免使用需要外部素材或联网的 API。`;

/* ------------------------------------------------------------------ 工具函数 */

function fallbackScript(note: string, extra: Partial<Script3DResponse> = {}): Script3DResponse {
  const template = getScriptTemplate(extra.templateId ?? DEFAULT_TEMPLATE_ID);
  return {
    script: template.script,
    source: 'template',
    note,
    raw: `\`\`\`python\n${template.script}\n\`\`\``,
    demo: false,
    templateId: template.id,
    ...extra,
  };
}

/** GET /api/3d/templates 的返回体（脚本全文给前端直接套用） */
function scriptTemplateList() {
  return SCRIPT_TEMPLATES.map((item) => ({
    id: item.id,
    name: item.name,
    description: item.description,
    script: item.script,
  }));
}

/** 从模型回复中提取 python 代码块 */
function extractBpyScript(text: string): { script: string; fenced: boolean } {
  const fenced = /```(?:python|py|bpy)[ \t]*\r?\n([\s\S]*?)```/i.exec(text);
  if (fenced) return { script: fenced[1].trim(), fenced: true };
  const bare = /```[ \t]*\r?\n([\s\S]*?)```/.exec(text);
  if (bare) return { script: bare[1].trim(), fenced: true };
  return { script: text.trim(), fenced: false };
}

/** 生成结果基础校验：没有占位符 / 没有渲染语句时回落到内置模板 */
function validateScript(script: string): string | null {
  if (!script || script.length < 40) return '模型返回的脚本太短';
  if (!/\bbpy\b/.test(script)) return '脚本中没有 bpy 调用';
  if (!script.includes('{{OUTPUT}}')) return '脚本缺少 {{OUTPUT}} 占位符';
  if (!/bpy\.ops\.render\.render|render\.filepath/.test(script)) return '脚本没有渲染输出语句';
  return null;
}

const ENGINE_EXPR_EEVEE = 'NEST_EEVEE_ENGINE';

function pythonLiteral(value: string): string {
  return JSON.stringify(value);
}

function buildParamHeader(opts: RenderOptions): string {
  return [
    '# ============================================================',
    '# 星巢 StarNest · 渲染参数（服务端自动注入，可直接修改后再渲染）',
    `NEST_ENGINE = ${pythonLiteral(opts.engine)}`,
    `NEST_RESOLUTION_X = ${opts.resolution[0]}`,
    `NEST_RESOLUTION_Y = ${opts.resolution[1]}`,
    `NEST_SAMPLES = ${opts.samples}`,
    'try:',
    '    import bpy as _nest_bpy',
    "    _NEST_ENGINE_IDS = [e.identifier for e in _nest_bpy.types.RenderSettings.bl_rna.properties['engine'].enum_items]",
    'except Exception:',
    '    _NEST_ENGINE_IDS = []',
    "NEST_EEVEE_ENGINE = 'BLENDER_EEVEE_NEXT' if 'BLENDER_EEVEE_NEXT' in _NEST_ENGINE_IDS else ('BLENDER_EEVEE' if 'BLENDER_EEVEE' in _NEST_ENGINE_IDS else 'BLENDER_EEVEE')",
    '# ============================================================',
    '',
  ].join('\n');
}

function buildFallbackTail(): string {
  return [
    '',
    '# ===== 星巢兜底渲染：应用参数并确保写出 {{OUTPUT}} =====',
    'try:',
    '    _nest_scene = bpy.context.scene',
    '    if NEST_ENGINE.upper() == "CYCLES" and "CYCLES" in _NEST_ENGINE_IDS:',
    '        _nest_scene.render.engine = "CYCLES"',
    '        try:',
    '            _nest_scene.cycles.samples = NEST_SAMPLES',
    '            _nest_scene.cycles.use_denoising = True',
    '        except Exception:',
    '            pass',
    '    else:',
    '        _nest_scene.render.engine = NEST_EEVEE_ENGINE',
    '        try:',
    '            _nest_scene.eevee.taa_render_samples = NEST_SAMPLES',
    '        except Exception:',
    '            pass',
    '    _nest_scene.render.resolution_x = NEST_RESOLUTION_X',
    '    _nest_scene.render.resolution_y = NEST_RESOLUTION_Y',
    '    _nest_scene.render.resolution_percentage = 100',
    '    _nest_scene.render.image_settings.file_format = "PNG"',
    '    if not _nest_scene.camera:',
    '        raise RuntimeError("场景中没有相机，无法渲染")',
    '    _nest_scene.render.filepath = "{{OUTPUT}}"',
    '    bpy.ops.render.render(write_still=True)',
    '    print("NEST_RENDER_DONE")',
    'except Exception as _nest_error:',
    '    print("NEST_RENDER_FAILED", _nest_error)',
    '    raise',
    '',
  ].join('\n');
}

/**
 * 外部 / AI 脚本没有 GLB 导出代码时追加的收尾：
 * 服务端通过 {{GLB_OUTPUT}} 哨兵注入路径；未开启时替换为空字符串，导出直接跳过。
 */
function buildGlbTail(): string {
  return [
    '',
    '# ===== 星巢 GLB 导出（服务端注入 {{GLB_OUTPUT}}；失败不影响渲染）=====',
    '_nest_glb_path = "{{GLB_OUTPUT}}"',
    'if _nest_glb_path:',
    '    try:',
    '        bpy.ops.export_scene.gltf(filepath=_nest_glb_path, export_format="GLB")',
    '        print("NEST_GLB_DONE", _nest_glb_path)',
    '    except Exception as _nest_glb_exc:',
    '        print("NEST_GLB_FAILED", _nest_glb_exc)',
    '',
  ].join('\n');
}

/**
 * 把引擎 / 分辨率 / 采样注入脚本：
 * 1) 文本头部注入 NEST_* 变量（内置模板与 AI 脚本都会读取）；
 * 2) 改写常见的写死参数（scene.render.resolution_x = 1024 之类）；
 * 3) 脚本没有 {{OUTPUT}} 或没有渲染语句时，追加兜底渲染收尾。
 */
function prepareScript(raw: string, opts: RenderOptions): { script: string; note?: string } {
  let script = (raw || '').trim() || getScriptTemplate(DEFAULT_TEMPLATE_ID).script;
  const notes: string[] = [];
  let patched = 0;

  // 内置模板已经读取 NEST_* 变量，不能再改写它自己的分支（例如 CYCLES 分支里的引擎赋值）
  const usesInjectedVars = /\bNEST_ENGINE\b/.test(script) && /\bNEST_RESOLUTION_X\b/.test(script);

  const replaceNumbers = (pattern: RegExp, value: string) => {
    script = script.replace(pattern, (_match: string, prefix: string) => {
      patched += 1;
      return `${prefix}${value}`;
    });
  };

  if (!usesInjectedVars) {
    replaceNumbers(/(\brender\.resolution_x\s*=\s*)\d+/g, String(opts.resolution[0]));
    replaceNumbers(/(\brender\.resolution_y\s*=\s*)\d+/g, String(opts.resolution[1]));
    replaceNumbers(/(\beevee\.taa_render_samples\s*=\s*)\d+/g, String(opts.samples));
    replaceNumbers(/(\beevee\.taa_samples\s*=\s*)\d+/g, String(opts.samples));
    replaceNumbers(/(\bcycles\.samples\s*=\s*)\d+/g, String(opts.samples));

    // 引擎：把写死的引擎字面量替换成服务端注入的引擎
    const engineValue = opts.engine === 'CYCLES' ? "'CYCLES'" : ENGINE_EXPR_EEVEE;
    script = script.replace(
      /(\brender\.engine\s*=\s*)(['"])(?:BLENDER_EEVEE_NEXT|BLENDER_EEVEE|CYCLES)\2/g,
      (_match, prefix: string) => {
        patched += 1;
        return `${prefix}${engineValue}`;
      },
    );
  }

  const hasOutput = script.includes('{{OUTPUT}}');
  const hasRender = /bpy\.ops\.render\.render/.test(script);

  script = `${buildParamHeader(opts)}${script}`;

  if (!hasOutput || !hasRender) {
    script = `${script}${buildFallbackTail()}`;
    if (!hasOutput) notes.push('脚本未包含 {{OUTPUT}} 占位，已自动补上输出路径与兜底渲染。');
    if (!hasRender) notes.push('脚本里没有渲染语句，已追加兜底渲染。');
  }
  if (patched > 0) notes.push(`已改写 ${patched} 处写死的渲染参数。`);

  if (!script.includes('{{GLB_OUTPUT}}')) {
    script = `${script}${buildGlbTail()}`;
    notes.push('已追加 GLB 导出收尾（Blender 可用时）。');
  }

  return { script, note: notes.length ? notes.join(' ') : undefined };
}

function truncateLog(log: string, max = 5000): string {
  if (!log) return '';
  return log.length > max ? log.slice(-max) : log;
}

/** 演示模式 / 渲染成功时顺手推进宿舍「渲染一次 3D」日常（自请求，失败忽略） */
function notifyDormProgress(): void {
  if (process.env.STARNEST_DISABLE_DORM_NOTIFY === '1') return;
  const host = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
  void fetch(`http://${host}:${PORT}/api/dorm/progress`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'mesh', amount: 1 }),
    signal: AbortSignal.timeout(4000),
  }).catch(() => {
    /* 宿舍进度是锦上添花，失败不影响渲染结果 */
  });
}

function statusGpuHint(gpu: GpuInfo | null): string {
  return gpuHint(gpu);
}

/* ------------------------------------------------------------------ 批量渲染队列 */

const MAX_BATCH_ITEMS = 8;
/** 被取消的批次 id（进程内；任务本身会落库为 canceled） */
const canceledBatches = new Set<string>();
/** 最近批次历史（内存保留 10 批，服务重启后清空） */
interface BatchHistoryRecord {
  batchId: string;
  demo: boolean;
  createdAt: number;
  jobIds: string[];
  canceled: boolean;
}
const batchHistory: BatchHistoryRecord[] = [];
const MAX_BATCH_HISTORY = 10;
/** 批次历史 TTL：2 小时；过期记录在写入/读取时清理，避免空批次堆积 */
const BATCH_HISTORY_TTL_MS = 2 * 60 * 60 * 1000;

function purgeBatchHistory(): void {
  const cutoff = now() - BATCH_HISTORY_TTL_MS;
  for (let index = batchHistory.length - 1; index >= 0; index -= 1) {
    if (batchHistory[index].createdAt < cutoff) batchHistory.splice(index, 1);
  }
}

function rememberBatch(record: BatchHistoryRecord): void {
  purgeBatchHistory();
  const existing = batchHistory.findIndex((item) => item.batchId === record.batchId);
  if (existing >= 0) batchHistory.splice(existing, 1);
  batchHistory.unshift(record);
  if (batchHistory.length > MAX_BATCH_HISTORY) batchHistory.splice(MAX_BATCH_HISTORY);
}

export interface BatchHistoryJob {
  jobId: string;
  prompt: string;
  status: MediaJob['status'];
  outputUrl?: string;
  error?: string;
}

export interface BatchHistoryEntry {
  batchId: string;
  demo: boolean;
  createdAt: number;
  canceled: boolean;
  jobs: BatchHistoryJob[];
}

/** 串行执行所有批次，避免多个 Blender 进程同时抢 CPU */
let batchChain: Promise<void> = Promise.resolve();

export interface BatchItemResult {
  jobId: string;
  prompt: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';
  outputUrl?: string;
  error?: string;
  demo?: boolean;
}

export interface Batch3DResponse {
  batchId: string;
  demo: boolean;
  jobs: BatchItemResult[];
  note: string;
}

/** 执行批次里的单个任务（演示模式直接出 SVG；有 Blender 时真实渲染） */
async function processBatchJob(jobId: string, batchId: string): Promise<void> {
  const job = getJob(jobId);
  if (!job) return;
  if (canceledBatches.has(batchId) || job.status === 'canceled') {
    if (job.status === 'queued') updateJob(jobId, { status: 'canceled' });
    return;
  }
  const options: RenderOptions = {
    engine: (job.params.engine as Engine) ?? DEFAULT_ENGINE,
    resolution: (job.params.resolution as [number, number]) ?? DEFAULT_RESOLUTION,
    samples: Number(job.params.samples) || DEFAULT_SAMPLES,
  };
  const script = String(job.params.script ?? getScriptTemplate(DEFAULT_TEMPLATE_ID).script);
  updateJob(jobId, { status: 'running', progress: 0.2 });
  const blender = await checkBlender();
  if (!blender.installed) {
    // 再检查一次取消，避免演示任务被取消后仍写出预览图
    if (canceledBatches.has(batchId)) {
      updateJob(jobId, { status: 'canceled' });
      return;
    }
    const art = writePlaceholderImage(
      `3D 预览 · ${job.prompt}`,
      options.resolution[0],
      options.resolution[1],
      Math.floor(Math.random() * 1e9),
      'mesh',
    );
    const output: MediaOutput = {
      id: uid('o'),
      kind: 'render',
      url: art.url,
      mime: art.mime,
      width: art.width,
      height: art.height,
      createdAt: now(),
      meta: { demo: true, engine: options.engine, samples: options.samples, batchId },
    };
    updateJob(jobId, {
      status: 'succeeded',
      progress: 1,
      outputs: [output],
      params: {
        ...job.params,
        demo: true,
        log: `批量演示模式：未检测到 Blender，已生成 SVG 预览图（${options.resolution[0]}×${options.resolution[1]}）。`,
      },
    });
    return;
  }

  const run = await runBlenderScript(script, `${jobId}.png`, options.engine === 'CYCLES' ? 600_000 : 300_000, `${jobId}.glb`);
  const log = truncateLog(run.log);
  if (!run.ok) {
    const error = run.error ?? 'Blender 渲染失败';
    const diagnosis = diagnoseBlenderFailure(log, { error, timedOut: run.timedOut });
    updateJob(jobId, {
      status: 'failed',
      error,
      params: { ...job.params, demo: false, log, diagnosis },
    });
    return;
  }
  const output: MediaOutput = {
    id: uid('o'),
    kind: 'render',
    url: run.outputUrl!,
    mime: 'image/png',
    width: options.resolution[0],
    height: options.resolution[1],
    createdAt: now(),
    meta: { demo: false, engine: options.engine, samples: options.samples, tookMs: run.tookMs, batchId },
  };
  const outputs: MediaOutput[] = [output];
  if (run.glbOutputUrl) {
    outputs.push({
      id: uid('o'),
      kind: 'mesh',
      url: run.glbOutputUrl,
      mime: 'model/gltf-binary',
      createdAt: now(),
      meta: { format: 'glb', fileType: 'model', demo: false, batchId },
      type: 'model',
    } as MediaOutput & { type: 'model' });
  }
  updateJob(jobId, {
    status: 'succeeded',
    progress: 1,
    outputs,
    params: { ...job.params, demo: false, log, tookMs: run.tookMs, ...(run.glbOutputUrl ? { glbUrl: run.glbOutputUrl } : {}) },
  });
}

/** 顺序执行一个批次；取消后剩余 queued 任务标记为 canceled */
async function runBatch(batchId: string, ids: string[]): Promise<void> {
  let succeeded = 0;
  let failed = 0;
  for (const id of ids) {
    if (canceledBatches.has(batchId)) {
      const job = getJob(id);
      if (job && (job.status === 'queued' || job.status === 'running')) updateJob(id, { status: 'canceled' });
      continue;
    }
    await processBatchJob(id, batchId);
    const status = getJob(id)?.status;
    if (status === 'succeeded') succeeded += 1;
    else if (status === 'failed') failed += 1;
  }
  logActivity('mesh', `批量渲染完成：成功 ${succeeded}/${ids.length}${failed ? `，失败 ${failed}` : ''}（${batchId}）`);
  if (succeeded > 0) notifyDormProgress();
  canceledBatches.delete(batchId);
}

/** 列表里去掉体积较大的 script/log 字段，回看时再按 id 拉详情 */
function slimJob(job: MediaJob) {
  const params = { ...job.params };
  const hasScript = typeof params.script === 'string';
  const hasLog = typeof params.log === 'string';
  const demo = params.demo === true;
  delete params.script;
  delete params.log;
  return { ...job, params, hasScript, hasLog, demo };
}

function uniqueScriptName(base: string): string {
  fs.mkdirSync(PATHS.scripts, { recursive: true });
  const stem = safeName(base).replace(/\.py$/i, '').slice(0, 80) || 'script';
  let name = `${stem}.py`;
  let index = 1;
  while (fs.existsSync(path.join(PATHS.scripts, name))) {
    name = `${stem}_${index}.py`;
    index += 1;
    if (index > 500) {
      name = `${stem}_${uid('').slice(0, 6)}.py`;
      break;
    }
  }
  return name;
}

function listSavedScripts(): Array<{ name: string; size: number; updatedAt: number }> {
  if (!fs.existsSync(PATHS.scripts)) return [];
  const entries: Array<{ name: string; size: number; updatedAt: number }> = [];
  for (const entry of fs.readdirSync(PATHS.scripts, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.py')) continue;
    const file = path.join(PATHS.scripts, entry.name);
    try {
      const stat = fs.statSync(file);
      entries.push({ name: entry.name, size: stat.size, updatedAt: stat.mtimeMs });
    } catch {
      /* 忽略读取失败的条目 */
    }
  }
  return entries.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 50);
}

/* ------------------------------------------------------------------ 路由 */

let statusCache: { at: number; configuredPath: string; data: ThreeStatus } | null = null;

export default async function threeRoutes(app: FastifyInstance) {
  /* ---------------------------------------------------------- 状态 */

  async function buildStatus(forceGpu: boolean): Promise<ThreeStatus> {
    const settings = getSettings();
    const configuredPath = settings.blenderPath?.trim() || null;
    const [blender, gpu] = await Promise.all([checkBlender(), probeGpu(forceGpu)]);
    const providerId = settings.defaultDocProviderId ?? settings.defaultChatProviderId ?? 'mock';
    const modelId = settings.defaultDocModel ?? settings.defaultChatModel ?? 'nest-pro';
    const provider = getProvider(providerId);
    const model = provider?.models.find((item) => item.id === modelId) ?? provider?.models[0];
    const defaultModel: ThreeDefaultModel | null =
      provider && model
        ? {
            providerId: provider.id,
            providerName: provider.name,
            modelId: model.id,
            modelLabel: model.label,
            kind: provider.kind,
            demo: provider.kind === 'mock',
          }
        : null;
    return {
      installed: blender.installed,
      state: blender.state,
      source: blender.source,
      minSupportedVersion: blender.minSupportedVersion,
      canExportGlb: blender.state === 'ready' && (blender.versionWeight ?? 0) >= 3000,
      path: blender.path,
      version: blender.version,
      message: blender.message,
      gpu,
      gpuHint: statusGpuHint(gpu),
      defaultModel,
      configuredPath,
      downloadUrl: BLENDER_DOWNLOAD_URL,
      checkedAt: now(),
      cached: false,
      ageMs: 0,
    };
  }

  app.get('/api/3d/status', async (req) => {
    const query = (req.query ?? {}) as { refresh?: string };
    const force = query.refresh === '1' || query.refresh === 'true';
    const configuredPath = getSetting('blenderPath') ?? '';
    if (!force && statusCache && statusCache.configuredPath === configuredPath && now() - statusCache.at < STATUS_TTL_MS) {
      return { ...statusCache.data, cached: true, ageMs: now() - statusCache.at };
    }
    const data = await buildStatus(force);
    statusCache = { at: now(), configuredPath, data };
    return data;
  });

  app.get('/api/3d/template', async (req) => {
    const query = (req.query ?? {}) as { style?: string; styleId?: string };
    const template = getScriptTemplate(query.styleId ?? query.style);
    return { template: template.script, id: template.id, name: template.name };
  });

  /** 内置风格模板库（4 套；前端在脚本未手改时自动套用当前风格） */
  app.get('/api/3d/templates', async () => ({
    templates: scriptTemplateList(),
    defaultId: DEFAULT_TEMPLATE_ID,
  }));

  /** 渲染目录里可预览的模型文件（.glb / .gltf / .obj） */
  app.get('/api/3d/models', async () => {
    const exts = new Set(['.glb', '.gltf', '.obj']);
    const models: Array<{ name: string; url: string; ext: string; size: number; updatedAt: number }> = [];
    if (fs.existsSync(PATHS.renders)) {
      for (const entry of fs.readdirSync(PATHS.renders, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!exts.has(ext)) continue;
        try {
          const stat = fs.statSync(path.join(PATHS.renders, entry.name));
          models.push({
            name: entry.name,
            url: `/media/renders/${entry.name}`,
            ext: ext.slice(1),
            size: stat.size,
            updatedAt: stat.mtimeMs,
          });
        } catch {
          /* 忽略读取失败的条目 */
        }
      }
    }
    return { models: models.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 20) };
  });

  /* ---------------------------------------------------------- 脚本生成 */

  app.post('/api/3d/script', async (req, reply) => {
    const parsed = z
      .object({
        prompt: z.string().min(1).max(6000),
        style: z.string().max(120).optional(),
        styleId: z.string().max(40).optional(),
        providerId: z.string().max(80).optional(),
        model: z.string().max(120).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：请填写场景描述', detail: parsed.error.issues });
    const body = parsed.data;
    const settings = getSettings();
    const providerId = body.providerId ?? settings.defaultDocProviderId ?? settings.defaultChatProviderId ?? 'mock';
    const provider = getProvider(providerId);
    if (!provider || !provider.enabled) return reply.code(404).send({ error: '所选厂商不存在或已被禁用，请到设置里检查' });
    const model =
      provider.models.find((item) => item.id === body.model) ??
      provider.models.find((item) => item.id === (body.model ?? settings.defaultDocModel)) ??
      provider.models[0];
    if (!model) return reply.code(400).send({ error: '所选厂商没有可用模型' });
    const style = body.style?.trim() || undefined;
    const styleTemplate = getScriptTemplate(body.styleId ?? body.style);
    const notePrefix = style ? `风格预设：${style}。` : '';

    // 演示引擎：直接返回对应风格的内置模板（离线可跑通全流程）
    if (provider.kind === 'mock') {
      return {
        script: styleTemplate.script,
        source: `内置模板 · ${styleTemplate.name}`,
        note: `${notePrefix}演示模式：返回内置模板「${styleTemplate.name}」脚本，接入真实模型后会按你的描述生成专属 bpy 脚本。`,
        raw: `\`\`\`python\n${styleTemplate.script}\n\`\`\``,
        demo: true,
        providerId: provider.id,
        modelId: model.id,
        style,
        templateId: styleTemplate.id,
      } satisfies Script3DResponse;
    }

    // 非文本厂商（blender / comfyui / sdwebui）无法生成脚本，直接回落模板
    if (!['openai', 'anthropic', 'gemini', 'ollama'].includes(provider.kind)) {
      return fallbackScript(`${notePrefix}所选厂商「${provider.name}」不支持文本生成，已回落到内置模板「${styleTemplate.name}」。请换一个对话模型，或直接编辑模板脚本。`, {
        providerId: provider.id,
        modelId: model.id,
        style,
        templateId: styleTemplate.id,
        fallback: true,
      }) satisfies Script3DResponse;
    }

    try {
      const result = await complete(
        provider,
        model.id,
        [
          { role: 'system', content: SCRIPT_SYSTEM },
          {
            role: 'user',
            content: [body.prompt, style ? `风格预设：${style}` : ''].filter(Boolean).join('\n'),
          },
        ],
        { temperature: 0.4, maxTokens: 3000 },
      );
      const extracted = extractBpyScript(result.text);
      const invalid = validateScript(extracted.script);
      if (invalid) {
        return fallbackScript(`${notePrefix}模型生成的脚本不可用（${invalid}），已回落到内置模板「${styleTemplate.name}」；可以在右侧手动修改后渲染。`, {
          providerId: provider.id,
          modelId: model.id,
          style,
          templateId: styleTemplate.id,
          fallback: true,
          error: invalid,
        }) satisfies Script3DResponse;
      }
      return {
        script: extracted.script,
        source: `${provider.name} · ${model.label}`,
        note: `${notePrefix}AI 脚本不保证一次成功，建议先检查后渲染；脚本会以 {{OUTPUT}} 作为输出路径，服务端会注入渲染参数。`,
        raw: result.text?.trim() || `\`\`\`python\n${extracted.script}\n\`\`\``,
        demo: false,
        providerId: provider.id,
        modelId: model.id,
        style,
      } satisfies Script3DResponse;
    } catch (err) {
      const message = errorMessage(err);
      return fallbackScript(`${notePrefix}模型调用失败（${message.slice(0, 160)}），已回落到内置模板「${styleTemplate.name}」，可稍后重试或直接编辑模板渲染。`, {
        providerId: provider.id,
        modelId: model.id,
        style,
        templateId: styleTemplate.id,
        fallback: true,
        error: message,
      }) satisfies Script3DResponse;
    }
  });

  /* ---------------------------------------------------------- 渲染 */

  app.post('/api/3d/render', async (req, reply) => {
    const parsed = z
      .object({
        prompt: z.string().min(1).max(4000),
        script: z.string().max(MAX_SCRIPT_LENGTH).optional(),
        engine: z.enum(['EEVEE', 'CYCLES']).optional(),
        resolution: z.array(z.number().int().min(64).max(4096)).length(2).optional(),
        samples: z.number().int().min(8).max(512).optional(),
        providerId: z.string().max(80).optional(),
        model: z.string().max(120).optional(),
        /** 使用的内置模板 id（历史重跑时沿用） */
        templateId: z.string().max(40).optional(),
        /** 由哪条历史任务重跑而来 */
        rerunOf: z.string().max(80).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '渲染参数不合法', detail: parsed.error.issues });
    }
    const body = parsed.data;
    const options: RenderOptions = {
      engine: body.engine ?? DEFAULT_ENGINE,
      resolution: body.resolution ? [body.resolution[0], body.resolution[1]] : DEFAULT_RESOLUTION,
      samples: body.samples ?? DEFAULT_SAMPLES,
    };
    const template = getScriptTemplate(body.templateId);
    const rerunOf = body.rerunOf?.trim() || undefined;
    const prepared = prepareScript(body.script ?? template.script, options);
    const blender = await checkBlender();
    const demo = !blender.installed;
    const providerId = body.providerId || (demo ? 'mock' : 'blender');
    const model = body.model || (demo ? 'nest-mesh' : 'bpy');

    const job = createJob({
      kind: 'mesh',
      providerId,
      model,
      prompt: body.prompt,
      params: {
        engine: options.engine,
        resolution: options.resolution,
        samples: options.samples,
        demo,
        templateId: template.id,
        ...(rerunOf ? { rerunOf } : {}),
        script: prepared.script,
      },
    });
    updateJob(job.id, { status: 'running', progress: 0.15 });

    const baseNote = prepared.note;
    const finishDemo = (reason: string) => {
      const art = writePlaceholderImage(
        `3D 预览 · ${body.prompt}`,
        options.resolution[0],
        options.resolution[1],
        Math.floor(Math.random() * 1e9),
        'mesh',
      );
      const output: MediaOutput = {
        id: uid('o'),
        kind: 'render',
        url: art.url,
        mime: art.mime,
        width: art.width,
        height: art.height,
        createdAt: now(),
        meta: { demo: true, engine: options.engine, samples: options.samples },
      };
      const done = updateJob(job.id, {
        status: 'succeeded',
        progress: 1,
        outputs: [output],
        params: { ...job.params, script: prepared.script, log: reason, demo: true },
      });
      logActivity('mesh', `演示渲染完成：${body.prompt.slice(0, 40)}`);
      notifyDormProgress();
      return {
        jobId: job.id,
        status: done?.status ?? 'succeeded',
        script: prepared.script,
        log: reason,
        outputUrl: art.url,
        demo: true,
        note: `演示模式：未检测到 Blender，已生成 SVG 预览图（${options.resolution[0]}×${options.resolution[1]}）。安装 Blender 并在设置里填写 blender.exe 路径后，这里会输出真实 PNG 渲染。`,
        engine: options.engine,
        resolution: options.resolution,
        samples: options.samples,
        paramsNote: baseNote,
        templateId: template.id,
        rerunOf,
        tookMs: 0,
      } satisfies Render3DResponse;
    };

    if (demo) {
      return finishDemo(`未检测到 Blender，已用「${blender.message}」生成演示预览图。`);
    }

    const outputName = `${job.id}.png`;
    const glbOutputName = `${job.id}.glb`;
    const timeoutMs = options.engine === 'CYCLES' ? 600_000 : 300_000;
    const run = await runBlenderScript(prepared.script, outputName, timeoutMs, glbOutputName);
    const log = truncateLog(run.log);

    if (!run.ok) {
      const error = run.error ?? 'Blender 渲染失败';
      const diagnosis = diagnoseBlenderFailure(log, { error, timedOut: run.timedOut });
      const failed = updateJob(job.id, {
        status: 'failed',
        error,
        params: { ...job.params, script: prepared.script, log, demo: false },
      });
      logActivity('mesh', `渲染失败：${body.prompt.slice(0, 40)}：${error.slice(0, 80)}`);
      return reply.code(502).send({
        error,
        log,
        job: failed,
        jobId: job.id,
        status: 'failed',
        script: prepared.script,
        demo: false,
        note: diagnosis.length
          ? '已根据运行日志列出常见原因与处理建议；完整报错可展开运行日志查看。'
          : '看下方运行日志末尾的 Python Traceback；常见原因是脚本 API 与 Blender 版本不匹配。',
        diagnosis,
        paramsNote: baseNote,
        templateId: template.id,
        rerunOf,
        tookMs: run.tookMs,
      });
    }

    const output: MediaOutput = {
      id: uid('o'),
      kind: 'render',
      url: run.outputUrl!,
      mime: 'image/png',
      width: options.resolution[0],
      height: options.resolution[1],
      createdAt: now(),
      meta: { demo: false, engine: options.engine, samples: options.samples, tookMs: run.tookMs },
    };
    // GLB 作为额外产物（MediaOutput 没有 'model' kind，用 kind:'mesh' + meta.format='glb'，并保留 type 标记）
    const outputs: MediaOutput[] = [output];
    if (run.glbOutputUrl) {
      outputs.push({
        id: uid('o'),
        kind: 'mesh',
        url: run.glbOutputUrl,
        mime: 'model/gltf-binary',
        createdAt: now(),
        meta: { format: 'glb', fileType: 'model', demo: false },
        type: 'model',
      } as MediaOutput & { type: 'model' });
    }
    const done = updateJob(job.id, {
      status: 'succeeded',
      progress: 1,
      outputs,
      params: { ...job.params, script: prepared.script, log, demo: false, tookMs: run.tookMs, ...(run.glbOutputUrl ? { glbUrl: run.glbOutputUrl } : {}) },
    });
    logActivity('mesh', `Blender 渲染完成（${Math.round(run.tookMs / 1000)}s${run.glbOutputUrl ? ' + GLB' : ''}）：${body.prompt.slice(0, 40)}`);
    notifyDormProgress();
    return {
      jobId: job.id,
      status: done?.status ?? 'succeeded',
      script: prepared.script,
      log: run.log,
      outputUrl: run.outputUrl,
      demo: false,
      note: `真实渲染完成，用时 ${(run.tookMs / 1000).toFixed(1)} 秒，文件在 data/media/renders。`,
      engine: options.engine,
      resolution: options.resolution,
      samples: options.samples,
      paramsNote: baseNote,
      templateId: template.id,
      rerunOf,
      ...(run.glbOutputUrl ? { glbUrl: run.glbOutputUrl } : {}),
      tookMs: run.tookMs,
    } satisfies Render3DResponse;
  });

  /* ---------------------------------------------------------- 批量渲染 */

  app.post('/api/3d/render/batch', async (req, reply) => {
    const parsed = z
      .object({
        items: z
          .array(
            z.object({
              prompt: z.string().min(1).max(4000),
              script: z.string().max(MAX_SCRIPT_LENGTH).optional(),
              engine: z.enum(['EEVEE', 'CYCLES']).optional(),
              resolution: z.array(z.number().int().min(64).max(4096)).length(2).optional(),
              samples: z.number().int().min(8).max(512).optional(),
              templateId: z.string().max(40).optional(),
              providerId: z.string().max(80).optional(),
              model: z.string().max(120).optional(),
            }),
          )
          .min(1)
          .max(MAX_BATCH_ITEMS),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: `批量参数不合法：items 需 1–${MAX_BATCH_ITEMS} 条`, detail: parsed.error.issues });
    }
    const blender = await checkBlender();
    const demo = !blender.installed;
    const batchId = uid('batch');
    const jobs: BatchItemResult[] = [];
    for (const item of parsed.data.items) {
      const template = getScriptTemplate(item.templateId);
      const options: RenderOptions = {
        engine: item.engine ?? DEFAULT_ENGINE,
        resolution: item.resolution ? [item.resolution[0], item.resolution[1]] : DEFAULT_RESOLUTION,
        samples: item.samples ?? DEFAULT_SAMPLES,
      };
      const prepared = prepareScript(item.script ?? template.script, options);
      const job = createJob({
        kind: 'mesh',
        providerId: item.providerId || (demo ? 'mock' : 'blender'),
        model: item.model || (demo ? 'nest-mesh' : 'bpy'),
        prompt: item.prompt,
        params: {
          engine: options.engine,
          resolution: options.resolution,
          samples: options.samples,
          demo,
          templateId: template.id,
          batchId,
          script: prepared.script,
          ...(prepared.note ? { paramsNote: prepared.note } : {}),
        },
      });
      updateJob(job.id, { status: 'queued', progress: 0 });
      jobs.push({ jobId: job.id, prompt: item.prompt, status: 'queued', demo });
    }
    const ids = jobs.map((item) => item.jobId);
    rememberBatch({ batchId, demo, createdAt: now(), jobIds: ids, canceled: false });
    batchChain = batchChain
      .then(() => runBatch(batchId, ids))
      .catch((err: unknown) => {
        logActivity('mesh', `批量渲染异常：${errorMessage(err).slice(0, 80)}（${batchId}）`);
      });
    logActivity('mesh', `批量渲染已提交：${ids.length} 个任务（${batchId}）`);
    return {
      batchId,
      demo,
      jobs,
      note: demo
        ? '未检测到 Blender：按顺序生成演示预览图，用 GET /api/3d/jobs?ids=... 轮询进度。'
        : '已入队：按顺序调用 Blender 真实渲染，用 GET /api/3d/jobs?ids=... 轮询进度。',
    } satisfies Batch3DResponse;
  });

  app.post('/api/3d/render/batch/:batchId/cancel', async (req, reply) => {
    const { batchId } = req.params as { batchId: string };
    if (!/^batch_[A-Za-z0-9]+$/.test(batchId ?? '')) return reply.code(400).send({ error: '批次 id 不合法' });
    canceledBatches.add(batchId);
    const record = batchHistory.find((item) => item.batchId === batchId);
    if (record) record.canceled = true;
    let canceled = 0;
    for (const job of listJobs('mesh', 300)) {
      if (job.params.batchId !== batchId) continue;
      if (job.status === 'queued') {
        updateJob(job.id, { status: 'canceled' });
        canceled += 1;
      }
    }
    logActivity('mesh', `批量渲染已取消剩余 ${canceled} 个任务（${batchId}）`);
    return { ok: true, batchId, canceled };
  });

  /** 最近批次历史（内存保留 10 批、TTL 2h；状态实时从任务表读取） */
  app.get('/api/3d/batches', async () => {
    purgeBatchHistory();
    return {
      batches: batchHistory.map((record) => ({
        batchId: record.batchId,
        demo: record.demo,
        createdAt: record.createdAt,
        canceled: record.canceled,
        jobs: record.jobIds
          .map((id) => getJob(id))
          .filter((job): job is MediaJob => Boolean(job))
          .map((job) => ({
            jobId: job.id,
            prompt: job.prompt,
            status: job.status,
            outputUrl: job.outputs[0]?.url,
            error: job.error,
          })),
      })),
    };
  });

  /** 手动删除一条批次历史记录（任务本身保留在 media_jobs） */
  app.delete('/api/3d/batches/:batchId', async (req, reply) => {
    const { batchId } = req.params as { batchId: string };
    if (!/^batch_[A-Za-z0-9]+$/.test(batchId ?? '')) return reply.code(400).send({ error: '批次 id 不合法' });
    const index = batchHistory.findIndex((item) => item.batchId === batchId);
    if (index < 0) return reply.code(404).send({ error: '批次历史不存在或已过期' });
    batchHistory.splice(index, 1);
    return { ok: true, batchId, removed: 1 };
  });

  /* ---------------------------------------------------------- 任务历史 */

  app.get('/api/3d/jobs', async (req) => {
    const query = (req.query ?? {}) as { limit?: string; ids?: string };
    // 批量轮询：按 ids 顺序返回，忽略不存在的 id（避免前端反复拉全量）
    if (query.ids) {
      const ids = query.ids
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
        .slice(0, 40);
      return ids
        .map((id) => getJob(id))
        .filter((job): job is MediaJob => Boolean(job && job.kind === 'mesh'))
        .map(slimJob);
    }
    const parsedLimit = Number(query.limit ?? 24);
    const limit = Number.isFinite(parsedLimit) ? Math.min(60, Math.max(1, Math.trunc(parsedLimit))) : 24;
    return listJobs('mesh', limit).map(slimJob);
  });

  app.get('/api/3d/jobs/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const job = getJob(id);
    if (!job) return reply.code(404).send({ error: '任务不存在' });
    if (job.kind !== 'mesh') return reply.code(404).send({ error: '该任务不是 3D 渲染任务' });
    return job;
  });

  /* ---------------------------------------------------------- 脚本库 */

  app.post('/api/3d/script/save', async (req, reply) => {
    const parsed = z
      .object({
        name: z.string().max(120).optional(),
        script: z.string().min(20).max(MAX_SCRIPT_LENGTH),
        prompt: z.string().max(600).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '脚本内容不合法（至少 20 个字符）', detail: parsed.error.issues });
    const body = parsed.data;
    const base = body.name?.trim() || body.prompt?.trim() || `script_${new Date().toISOString().slice(0, 10)}`;
    const name = uniqueScriptName(base);
    const file = path.join(PATHS.scripts, name);
    try {
      fs.writeFileSync(file, body.script, 'utf8');
    } catch (err) {
      return reply.code(500).send({ error: `脚本保存失败：${errorMessage(err)}` });
    }
    return {
      ok: true,
      name,
      size: Buffer.byteLength(body.script, 'utf8'),
      updatedAt: now(),
      hasOutputPlaceholder: body.script.includes('{{OUTPUT}}'),
      hint: '脚本已保存到 data/scripts/，可在「脚本库」里重新载入。',
    };
  });

  app.get('/api/3d/scripts', async () => listSavedScripts());

  app.get('/api/3d/scripts/:name', async (req, reply) => {
    const { name } = req.params as { name: string };
    const safe = safeName(name ?? '');
    if (!safe.toLowerCase().endsWith('.py')) return reply.code(404).send({ error: '脚本不存在' });
    const file = resolveInside(PATHS.scripts, safe);
    if (!file || !fs.existsSync(file)) return reply.code(404).send({ error: '脚本不存在' });
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > MAX_SCRIPT_LENGTH) return reply.code(400).send({ error: '脚本文件不可读取' });
      return { name: safe, script: fs.readFileSync(file, 'utf8'), size: stat.size, updatedAt: stat.mtimeMs };
    } catch (err) {
      return reply.code(500).send({ error: `脚本读取失败：${errorMessage(err)}` });
    }
  });
}
