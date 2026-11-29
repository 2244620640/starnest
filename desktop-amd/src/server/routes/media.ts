import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getProvider, getSettings, listProviders, logActivity } from '../db.ts';
import { PATHS } from '../env.ts';
import { clamp, errorMessage, now, resolveInside, uid } from '../utils.ts';
import { createJob, deleteJob, gallery, getJob, listJobs, updateJob } from '../services/mediaJobs.ts';
import { toModelImage } from '../services/assets.ts';
import { tagImageWithComfy } from '../services/comfyTag.ts';
import {
  COMFY_EXAMPLE_WORKFLOW,
  COMFY_EXAMPLES_DIR,
  COMFY_PLACEHOLDERS,
  COMFY_PROMPT_PRESETS,
  COMFY_SAFETY_NEGATIVE,
  COMFY_WORKFLOWS_DIR,
  COMFY_WORKFLOW_PATH,
  ComfyConfigError,
  DEFAULT_COMFY_BASE_URL,
  buildComfyRecommendation,
  clearComfyQueue,
  deleteComfyQueueItems,
  deleteComfyTemplate,
  fetchComfyModelsStatus,
  fetchComfyStatus,
  getComfyExample,
  getComfyTemplate,
  importComfyTemplate,
  interruptActiveComfyJob,
  listComfyExamples,
  listComfyTemplates,
  normalizeComfyBaseUrl,
  type ComfyGenerationOptions,
  type ComfyRequestMeta,
} from '../services/comfyui.ts';
import {
  MediaEngineError,
  generateImage,
  generateVideo,
  type AdapterOutput,
  type ProgressFn,
} from '../services/imageAdapters.ts';
import type {
  ImageGenRequest,
  JobStatus,
  MediaJob,
  MediaOutput,
  ProviderKind,
  VideoGenRequest,
} from '../../shared/types.ts';
/** 把素材包文件 URL（/api/agent/materials/<id>/file/<name>）转成 data URL，供 ComfyUI img2img 读取 */
function materialRefToDataUrl(ref: string): string | null {
  const m = /^\/api\/agent\/materials\/([\w-]+)\/file\/(.+)$/.exec(ref);
  if (!m) return null;
  const id = m[1];
  const file = decodeURIComponent(m[2]);
  if (!file || file.includes('..') || file.includes('/') || file.includes('\\')) return null;
  const root = path.join(PATHS.data, 'browser', 'materials');
  const stack: string[] = [root];
  let guard = 0;
  while (stack.length && guard < 800) {
    guard += 1;
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isDirectory()) { stack.push(path.join(dir, entry.name)); continue; }
      if (!entry.isFile() || entry.name !== 'manifest.json') continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as { id?: string };
        if (manifest?.id !== id) continue;
        const target = path.join(dir, file);
        if (!fs.existsSync(target)) return null;
        const lower = file.toLowerCase();
        const mime = lower.endsWith('.png') ? 'image/png' : lower.endsWith('.webp') ? 'image/webp' : lower.endsWith('.gif') ? 'image/gif' : 'image/jpeg';
        return `data:${mime};base64,${fs.readFileSync(target).toString('base64')}`;
      } catch { /* 跳过坏 manifest */ }
    }
  }
  return null;
}


const imageRequestSchema = z.object({
  providerId: z.string().optional(),
  model: z.string().optional(),
  prompt: z.string().min(1),
  negative: z.string().optional(),
  width: z.number().int().min(256).max(2048).optional(),
  height: z.number().int().min(256).max(2048).optional(),
  steps: z.number().int().min(1).max(150).optional(),
  cfg: z.number().min(0).max(30).optional(),
  seed: z.number().int().optional(),
  batch: z.number().int().min(1).max(4).optional(),
  refImages: z.array(z.string()).optional(),
  strength: z.number().min(0).max(1).optional(),
  /** ComfyUI 模板 id（也可写在 params.templateId 里） */
  templateId: z.string().min(1).max(120).optional(),
  /** ComfyUI 扩展参数：templateId / checkpoint / sampler / scheduler / denoise */
  params: z.record(z.string(), z.unknown()).optional(),
  /** true 时立即返回 queued/running 的 MediaJob，前端轮询进度（ComfyUI / SD 慢任务推荐） */
  async: z.boolean().optional(),
});

const videoRequestSchema = z.object({
  providerId: z.string().optional(),
  model: z.string().optional(),
  prompt: z.string().min(1),
  negative: z.string().optional(),
  duration: z.number().min(0.5).max(20).optional(),
  aspect: z.enum(['16:9', '9:16', '1:1']).optional(),
  imageUrl: z.string().optional(),
  fps: z.number().int().min(1).max(60).optional(),
  /** ComfyUI 模板 id（也可写在 params.templateId 里） */
  templateId: z.string().min(1).max(120).optional(),
  /** ComfyUI 扩展参数：templateId / checkpoint / sampler / scheduler / denoise */
  params: z.record(z.string(), z.unknown()).optional(),
  /** 同图像：true 时立即返回 MediaJob，前端靠队列轮询 */
  async: z.boolean().optional(),
});

/** 兼容两种写法：顶层 templateId，或 params.templateId / params.checkpoint 等 */
function comfyGenerationOptions(body: {
  templateId?: string;
  params?: Record<string, unknown>;
}): ComfyGenerationOptions {
  const bag = body.params ?? {};
  const str = (key: string): string | undefined => {
    const value = bag[key];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  };
  const num = (key: string): number | undefined => {
    const value = bag[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  };
  // CPU 真机出图很慢：params.timeoutSec（秒）或 params.timeoutMs（毫秒）可调大适配器轮询超时
  const timeoutSec = num('timeoutSec');
  const timeoutMsRaw = num('timeoutMs') ?? (timeoutSec !== undefined ? timeoutSec * 1000 : undefined);
  const timeoutMs =
    timeoutMsRaw !== undefined ? Math.min(3_600_000, Math.max(30_000, Math.trunc(timeoutMsRaw))) : undefined;
  return {
    templateId: body.templateId ?? str('templateId'),
    checkpoint: str('checkpoint'),
    lora: str('lora'),
    loraStrength: num('loraStrength'),
    mask: str('mask'),
    sampler: str('sampler'),
    scheduler: str('scheduler'),
    denoise: num('denoise'),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

/** POST /api/media/comfy/queue/delete 的请求体 */
const comfyQueueDeleteSchema = z.object({
  promptIds: z.array(z.string().min(1).max(120)).min(1).max(100),
});

/** PUT /api/media/comfy/templates/:id 的请求体（workflow 与 from 二选一） */
const comfyTemplateBodySchema = z.object({
  name: z.string().min(1).max(120).optional(),
  kind: z.enum(['image', 'video']).optional(),
  description: z.string().max(2000).optional(),
  /** 具体结构由 normalizeComfyWorkflow 校验，以便给出「是不是 API 格式」的中文提示 */
  workflow: z.unknown().optional(),
  /** 从示例库导入：example:<id> / examples/<id> / <id>.json / <id>（示例库 = 内置 + data/comfy-examples/） */
  from: z.string().min(1).max(200).optional(),
  tags: z.array(z.string().min(1).max(24)).max(8).optional(),
  recommended: z
    .object({
      vramGb: z.number().min(1).max(1024).optional(),
      params: z.record(z.string(), z.unknown()).optional(),
      note: z.string().max(300).optional(),
    })
    .optional(),
});

/** 图像 / 视频请求对象 + ComfyUI 运行时附加信息（不落库） */
type ImageRequestExt = ImageGenRequest & { comfy?: ComfyRequestMeta };
type VideoRequestExt = VideoGenRequest & { comfy?: ComfyRequestMeta };

/** 把适配器产出补上 id / createdAt */
function finalizeOutputs(outputs: AdapterOutput[]): MediaOutput[] {
  return outputs.map((output) => ({ ...output, id: uid('o'), createdAt: now() }));
}

/**
 * 删除任务产出的媒体文件（只允许删 data/media/{images,videos,renders} 下的单层文件）。
 * 传输出列表而不是 job，方便「任务已被删掉但适配器刚写完文件」的兜底清理。
 */
function purgeOutputFiles(outputs: Array<Pick<MediaOutput, 'url'>>): number {
  let removed = 0;
  for (const output of outputs) {
    const url = typeof output?.url === 'string' ? output.url : '';
    if (!url.startsWith('/media/')) continue;
    const target = resolveInside(PATHS.media, url.slice('/media/'.length));
    if (!target) continue;
    const relative = path.relative(PATHS.media, target);
    const segments = relative.split(path.sep).filter(Boolean);
    // 只处理 <images|videos|renders>/<file>，防止误删目录或其它文件
    if (segments.length !== 2) continue;
    if (!['images', 'videos', 'renders'].includes(segments[0])) continue;
    try {
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        fs.rmSync(target, { force: true });
        removed += 1;
      }
    } catch {
      /* 文件被占用等情况忽略，任务记录仍然删除 */
    }
  }
  return removed;
}

/** 任务是否已被用户取消 / 删除 */
function isJobGoneOrCanceled(id: string): boolean {
  const current = getJob(id);
  return !current || current.status === 'canceled';
}

/** 构造一个受控的进度上报器（任务不存在或已取消时不再写库） */
function progressReporter(jobId: string): ProgressFn {
  return (progress) => {
    if (isJobGoneOrCanceled(jobId)) return;
    updateJob(jobId, { progress: clamp(progress, 0, 0.99) });
  };
}

interface RunResult {
  job: MediaJob;
  engineError?: MediaEngineError;
}

/** 执行图像任务：running → succeeded / failed，失败写入 job.error 不抛出 */
async function runImageJob(job: MediaJob, req: ImageRequestExt): Promise<RunResult> {
  updateJob(job.id, { status: 'running', progress: 0.05, error: undefined });
  try {
    const provider = getProvider(req.providerId);
    if (!provider) throw new Error('图像厂商不存在');
    if (!provider.enabled) throw new Error(`厂商「${provider.name}」已停用，请在设置里启用后再生成。`);

    const outputs = await generateImage(req, provider, req.model, progressReporter(job.id));

    if (isJobGoneOrCanceled(job.id)) {
      // 用户取消 / 删除任务后适配器才跑完：丢掉结果并清掉刚下载的文件
      purgeOutputFiles(outputs);
      const current = getJob(job.id);
      return { job: current ?? job };
    }

    const full = finalizeOutputs(outputs);
    const done = updateJob(job.id, { status: 'succeeded', progress: 1, outputs: full, error: undefined });
    logActivity(
      'image',
      `生成 ${full.length} 张图（${provider.name}）：${req.prompt.slice(0, 40)}`,
      { jobId: job.id, providerId: provider.id, model: req.model },
    );
    return { job: done ?? { ...job, status: 'succeeded', progress: 1, outputs: full } };
  } catch (err) {
    const current = getJob(job.id);
    if (!current || current.status === 'canceled') return { job: current ?? job };
    const ended = updateJob(job.id, { status: 'failed', error: errorMessage(err) });
    logActivity('image', `图像任务失败：${errorMessage(err).slice(0, 80)}`, { jobId: job.id });
    return {
      job: ended ?? { ...job, status: 'failed', error: errorMessage(err) },
      engineError: err instanceof MediaEngineError ? err : undefined,
    };
  }
}

/** 执行视频任务：演示引擎 / ComfyUI 工作流 */
async function runVideoJob(job: MediaJob, req: VideoRequestExt): Promise<RunResult> {
  updateJob(job.id, { status: 'running', progress: 0.1, error: undefined });
  try {
    const provider = getProvider(req.providerId);
    if (!provider) throw new Error('视频厂商不存在');
    if (!provider.enabled) throw new Error(`厂商「${provider.name}」已停用，请在设置里启用后再生成。`);

    const outputs = await generateVideo(req, provider, req.model, progressReporter(job.id));

    if (isJobGoneOrCanceled(job.id)) {
      purgeOutputFiles(outputs);
      return { job: getJob(job.id) ?? job };
    }

    const full = finalizeOutputs(outputs);
    const done = updateJob(job.id, { status: 'succeeded', progress: 1, outputs: full, error: undefined });
    logActivity('video', `生成视频预览（${provider.name}）：${req.prompt.slice(0, 40)}`, {
      jobId: job.id,
      providerId: provider.id,
    });
    return { job: done ?? { ...job, status: 'succeeded', progress: 1, outputs: full } };
  } catch (err) {
    const current = getJob(job.id);
    if (!current || current.status === 'canceled') return { job: current ?? job };
    const ended = updateJob(job.id, { status: 'failed', error: errorMessage(err) });
    logActivity('video', `视频任务失败：${errorMessage(err).slice(0, 80)}`, { jobId: job.id });
    return {
      job: ended ?? { ...job, status: 'failed', error: errorMessage(err) },
      engineError: err instanceof MediaEngineError ? err : undefined,
    };
  }
}

/** 各引擎支持情况（前端提示 + 排查配置用） */
const ENGINE_INFO: Array<{ kind: ProviderKind; label: string; image: boolean; video: boolean; local: boolean; note: string }> = [
  {
    kind: 'mock',
    label: '内置演示引擎',
    image: true,
    video: true,
    local: true,
    note: '离线可用，产出 SVG 占位图 / 动画预览，仅用于验证链路，会标注「演示模式」。',
  },
  {
    kind: 'openai',
    label: 'OpenAI 兼容图像接口',
    image: true,
    video: false,
    local: false,
    note: 'POST {baseUrl}/images/generations，兼容 b64_json 与 url 两种返回。',
  },
  {
    kind: 'sdwebui',
    label: 'Stable Diffusion WebUI',
    image: true,
    video: false,
    local: true,
    note: 'A1111 / Forge 需以 --api 启动；有参考图时自动走 img2img。',
  },
  {
    kind: 'comfyui',
    label: 'ComfyUI 本地工作流',
    image: true,
    video: true,
    local: true,
    note:
      `多模板（内置 sdxl-t2i / sdxl-img2img / flux-t2i / wan-t2v），用户模板在 ${COMFY_WORKFLOWS_DIR}；` +
      `占位符 ${COMFY_PLACEHOLDERS.join(' ')}；支持参考图 / 实时进度 / 取消。`,
  },
  {
    kind: 'gemini',
    label: 'Google Gemini',
    image: false,
    video: false,
    local: false,
    note: '图像需 generateContent 原生接口，适配器未接入。',
  },
  {
    kind: 'anthropic',
    label: 'Anthropic Claude',
    image: false,
    video: false,
    local: false,
    note: '没有图像 / 视频生成接口。',
  },
  {
    kind: 'ollama',
    label: 'Ollama 本地模型',
    image: false,
    video: false,
    local: true,
    note: '仅文本生成。',
  },
  {
    kind: 'blender',
    label: 'Blender 无头渲染',
    image: false,
    video: false,
    local: true,
    note: '渲染请到「建模」工作室。',
  },
];

/* ---------------------------------------------------------------- 产出文件存在性校验 */

/**
 * 画廊 / 任务列表只返回真实存在的产出文件。
 * 用户手动清理 data/media、演示数据重置后，数据库里可能残留指向已删文件的输出，
 * 直接返回会让前端缩略图 404（QA-MEDIA-17）。
 */
function mediaFileExists(url: string): boolean {
  if (!url || !url.startsWith('/media/')) return true; // 外链等非本地产出不做检查
  const target = resolveInside(PATHS.media, url.slice('/media/'.length));
  return Boolean(target && fs.existsSync(target));
}

/** 过滤掉文件已不存在的产出；无变化时返回原对象，避免多余拷贝 */
function pruneMissingOutputs(job: MediaJob): MediaJob {
  if (!job.outputs.length) return job;
  const outputs = job.outputs.filter((output) => mediaFileExists(output.url));
  return outputs.length === job.outputs.length ? job : { ...job, outputs };
}

export default async function mediaRoutes(app: FastifyInstance) {
  app.get('/api/media/jobs', async (req) => {
    const { kind, limit } = req.query as { kind?: string; limit?: string };
    const allowed = ['image', 'video', 'mesh'];
    const parsedKind = allowed.includes(kind ?? '') ? (kind as 'image' | 'video' | 'mesh') : undefined;
    return listJobs(parsedKind, Math.min(200, Number(limit) || 60)).map(pruneMissingOutputs);
  });

  app.get('/api/media/jobs/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const job = getJob(id);
    if (!job) return reply.code(404).send({ error: '任务不存在' });
    return pruneMissingOutputs(job);
  });

  app.post('/api/media/jobs/:id/cancel', async (req) => {
    const { id } = req.params as { id: string };
    const job = getJob(id);
    if (!job) return { ok: false, job: null };
    if (job.status === 'queued' || job.status === 'running') {
      const updated = updateJob(id, { status: 'canceled' as JobStatus });
      // ComfyUI 正在跑这单时尽力 /interrupt（换其它引擎时这里是 no-op）
      void interruptActiveComfyJob(id);
      logActivity('system', `已取消${job.kind === 'video' ? '视频' : '图像'}任务 ${id.slice(0, 8)}`);
      return { ok: true, job: updated };
    }
    return { ok: true, job };
  });

  app.delete('/api/media/jobs/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const job = getJob(id);
    if (!job) return reply.code(404).send({ error: '任务不存在' });
    void interruptActiveComfyJob(id);
    const removed = purgeOutputFiles(job.outputs);
    deleteJob(id);
    logActivity('system', `删除${job.kind === 'video' ? '视频' : '图像'}任务 ${id.slice(0, 8)}（清理 ${removed} 个文件）`);
    return { ok: true, removed };
  });

  app.get('/api/media/gallery', async () => gallery().filter((output) => mediaFileExists(output.url)));

  /** 引擎能力与配置状态：前端提示「演示引擎 / 未配置工作流」等 */
  app.get('/api/media/engines', async () => {
    const providers = listProviders().map((provider) => ({
      id: provider.id,
      name: provider.name,
      kind: provider.kind,
      enabled: provider.enabled,
      imageModels: provider.models.filter((m) => m.capabilities.includes('image')).map((m) => m.id),
      videoModels: provider.models.filter((m) => m.capabilities.includes('video')).map((m) => m.id),
    }));
    let templates: ReturnType<typeof listComfyTemplates> = [];
    try {
      templates = listComfyTemplates();
    } catch {
      templates = [];
    }
    let examples: ReturnType<typeof listComfyExamples> = [];
    try {
      examples = listComfyExamples();
    } catch {
      examples = [];
    }
    const videoTemplates = templates.filter((template) => template.kind === 'video');
    return {
      engines: ENGINE_INFO,
      providers,
      comfyui: {
        workflowPath: COMFY_WORKFLOWS_DIR,
        configured: templates.length > 0,
        placeholders: COMFY_PLACEHOLDERS,
        example: COMFY_EXAMPLE_WORKFLOW,
        templateDir: COMFY_WORKFLOWS_DIR,
        examplesDir: COMFY_EXAMPLES_DIR,
        examples,
        exampleCount: examples.length,
        legacyWorkflowPath: COMFY_WORKFLOW_PATH,
        legacyConfigured: fs.existsSync(COMFY_WORKFLOW_PATH),
        templates,
        builtInCount: templates.filter((template) => template.builtIn).length,
        userCount: templates.filter((template) => !template.builtIn).length,
        defaultImageTemplateId: 'sdxl-t2i',
        defaultVideoTemplateId: 'wan-t2v',
      },
      comfyuiVideo: {
        workflowPath: COMFY_WORKFLOWS_DIR,
        configured: videoTemplates.length > 0,
        supported: true,
        templateCount: videoTemplates.length,
      },
    };
  });

  /* ---------------------------------------------------------------- ComfyUI 本地工作流（图像 + 视频） */

  /** 从配置里找 ComfyUI 厂商（优先启用的） */
  function resolveComfyProvider(providerId?: string) {
    const providers = listProviders();
    if (providerId) {
      const hit = providers.find((provider) => provider.id === providerId);
      if (hit) return hit;
    }
    return (
      providers.find((provider) => provider.kind === 'comfyui' && provider.enabled) ??
      providers.find((provider) => provider.kind === 'comfyui')
    );
  }

  /**
   * GET /api/media/comfy/status
   * 在线状态 + ComfyUI 版本 + 显卡名称/显存 + 可用 checkpoint + 模板数量。
   * /system_stats 或 /object_info 任一失败只降级字段，不抛 500。
   */
  /* ---------------------------------------------------------------- 图像提示词反推（WD14 Tagger） */

  app.post('/api/media/tag-image', async (req, reply) => {
    const parsed = z
      .object({ ref: z.string().min(1).max(4_000_000), model: z.string().max(120).optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要图片 ref（/api/assets、/media、/api/agent/materials 或 data URL）' });
    const rawRef = materialRefToDataUrl(parsed.data.ref) ?? toModelImage(parsed.data.ref);
    if (!rawRef) return reply.code(400).send({ error: '图片无法读取：只支持星巢上传的 /api/assets、/media、/api/agent/materials 或 data URL' });
    const base64 = rawRef.includes(',') ? rawRef.slice(rawRef.indexOf(',') + 1) : rawRef;
    const buffer = Buffer.from(base64, 'base64');
    if (!buffer.length) return reply.code(400).send({ error: '图片是空文件' });
    try {
      const result = await tagImageWithComfy(buffer, 'starnest-tag-input.png', { model: parsed.data.model });
      logActivity('media', `图像反推完成：${result.tags.length} 个标签`);
      return result;
    } catch (err) {
      return reply.code(503).send({ error: errorMessage(err) });
    }
  });

  app.get('/api/media/comfy/status', async (req) => {
    const query = (req.query ?? {}) as { baseUrl?: string; providerId?: string };
    const provider = resolveComfyProvider(query.providerId);
    const baseUrl = normalizeComfyBaseUrl(query.baseUrl || provider?.baseUrl || DEFAULT_COMFY_BASE_URL);
    try {
      return await fetchComfyStatus({
        baseUrl,
        apiKey: provider?.apiKey,
        headers: provider?.headers,
        requestTimeoutMs: 8000,
      });
    } catch (err) {
      let templateCount = 0;
      try {
        templateCount = listComfyTemplates().length;
      } catch {
        templateCount = 0;
      }
      return {
        online: false,
        baseUrl,
        checkedAt: now(),
        version: null,
        devices: [],
        checkpoints: [],
        models: { checkpoints: [], unets: [], loras: [], vae: [], clip: [], controlnets: [] },
        queue: { running: 0, pending: 0, total: 0, items: [] },
        recommended: buildComfyRecommendation([]),
        templateCount,
        error: `探测 ComfyUI 失败：${errorMessage(err)}`,
      };
    }
  });

  /** GET /api/media/comfy/models → 单独的模型清单接口（checkpoint/UNET/LoRA/VAE/CLIP/ControlNet 分组） */
  app.get('/api/media/comfy/models', async (req) => {
    const query = (req.query ?? {}) as { baseUrl?: string; providerId?: string };
    const provider = resolveComfyProvider(query.providerId);
    const baseUrl = normalizeComfyBaseUrl(query.baseUrl || provider?.baseUrl || DEFAULT_COMFY_BASE_URL);
    const result = await fetchComfyModelsStatus({
      baseUrl,
      apiKey: provider?.apiKey,
      headers: provider?.headers,
      requestTimeoutMs: 8000,
    });
    return {
      ...result,
      groups: [
        { key: 'checkpoints', label: 'Checkpoint', items: result.models.checkpoints },
        { key: 'unets', label: 'UNET / Diffusion Model', items: result.models.unets },
        { key: 'loras', label: 'LoRA', items: result.models.loras },
        { key: 'vae', label: 'VAE', items: result.models.vae },
        { key: 'clip', label: 'CLIP / Text Encoder', items: result.models.clip },
        { key: 'controlnets', label: 'ControlNet', items: result.models.controlnets },
      ],
    };
  });

  /** GET /api/media/comfy/prompt-presets → 角色插画 / 场景 / 立绘 / 三视图四套正负提示词模板 */
  app.get('/api/media/comfy/prompt-presets', async () => ({
    presets: COMFY_PROMPT_PRESETS,
    safety: {
      negative: COMFY_SAFETY_NEGATIVE,
      note:
        '安全底线：禁止生成色情/未成年/真人化内容；同人角色仅限本地个人创作，注意版权，禁止商用与二次分发。',
    },
  }));

  /** POST /api/media/comfy/queue/delete → 按 prompt_id 删除 ComfyUI 队列项（转调 /queue delete） */
  app.post('/api/media/comfy/queue/delete', async (req, reply) => {
    const parsed = comfyQueueDeleteSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '参数不合法：需要 { promptIds: string[] }（1–100 个）', detail: parsed.error.issues });
    }
    const provider = resolveComfyProvider();
    const options = {
      baseUrl: normalizeComfyBaseUrl(provider?.baseUrl || DEFAULT_COMFY_BASE_URL),
      apiKey: provider?.apiKey,
      headers: provider?.headers,
      requestTimeoutMs: 5000,
    };
    const result = await deleteComfyQueueItems(options, parsed.data.promptIds);
    if (!result.ok) {
      return reply.code(503).send({
        error: result.error ?? '无法连接到 ComfyUI：队列删除请求失败',
        hint: '请确认 ComfyUI 在线，且 Base URL 与启动端口一致。',
      });
    }
    return result;
  });

  /** POST /api/media/comfy/queue/clear → 清空 ComfyUI 队列（转调 /queue clear） */
  app.post('/api/media/comfy/queue/clear', async () => {
    const provider = resolveComfyProvider();
    const options = {
      baseUrl: normalizeComfyBaseUrl(provider?.baseUrl || DEFAULT_COMFY_BASE_URL),
      apiKey: provider?.apiKey,
      headers: provider?.headers,
      requestTimeoutMs: 5000,
    };
    const result = await clearComfyQueue(options);
    return result;
  });

  /** GET /api/media/comfy/templates → { templates: [...] } */
  app.get('/api/media/comfy/templates', async () => ({ templates: listComfyTemplates() }));

  /** GET /api/media/comfy/templates/:id → 模板详情（含 API 格式 workflow） */
  app.get('/api/media/comfy/templates/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const detail = getComfyTemplate(id);
      if (!detail) return reply.code(404).send({ error: `ComfyUI 模板「${id}」不存在` });
      return detail;
    } catch (err) {
      if (err instanceof ComfyConfigError) {
        return reply.code(err.httpStatus).send({ error: err.message, hint: err.hint });
      }
      throw err;
    }
  });

  /** GET /api/media/comfy/examples → 示例库（内置 + data/comfy-examples/） */
  app.get('/api/media/comfy/examples', async () => ({ examples: listComfyExamples() }));

  /** GET /api/media/comfy/examples/:id → 示例详情（含 API 格式 workflow） */
  app.get('/api/media/comfy/examples/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const detail = getComfyExample(id);
      if (!detail) return reply.code(404).send({ error: `示例模板「${id}」不存在` });
      return detail;
    } catch (err) {
      if (err instanceof ComfyConfigError) {
        return reply.code(err.httpStatus).send({ error: err.message, hint: err.hint });
      }
      throw err;
    }
  });

  /**
   * PUT /api/media/comfy/templates/:id → 导入 / 覆盖自定义模板（内置模板可用同名 id 覆盖）。
   * 请求体二选一：`workflow`（API 格式），或 `from`（从示例库导入：example:<id> / <id>.json / <id>）。
   */
  app.put('/api/media/comfy/templates/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = comfyTemplateBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '参数不合法：需要 workflow（API 格式）或 from（示例库 id）', detail: parsed.error.issues });
    }
    try {
      return importComfyTemplate(id, parsed.data);
    } catch (err) {
      if (err instanceof ComfyConfigError) {
        return reply.code(err.httpStatus).send({ error: err.message, hint: err.hint });
      }
      throw err;
    }
  });

  /** DELETE /api/media/comfy/templates/:id → 只允许删自定义（非内置）模板 */
  app.delete('/api/media/comfy/templates/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return deleteComfyTemplate(id);
    } catch (err) {
      if (err instanceof ComfyConfigError) {
        return reply.code(err.httpStatus).send({ error: err.message, hint: err.hint });
      }
      throw err;
    }
  });

  app.post('/api/media/image', async (req, reply) => {
    const parsed = imageRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法', detail: parsed.error.issues });
    const settings = getSettings();
    const body = parsed.data;
    const providerId = body.providerId ?? settings.defaultImageProviderId ?? 'mock';
    const provider = getProvider(providerId);
    if (!provider) return reply.code(404).send({ error: '图像厂商不存在' });
    const imageModel = provider.models.find((m) => m.capabilities.includes('image'));
    const modelId = body.model ?? imageModel?.id ?? provider.models[0]?.id ?? 'default';
    const comfyMeta = comfyGenerationOptions(body);
    // 素材包图片 /api/agent/materials/... → data URL，ComfyUI img2img 才能读取
    const resolvedRefs = (body.refImages ?? []).map((ref) => materialRefToDataUrl(ref) ?? ref);
    if (comfyMeta.mask) comfyMeta.mask = materialRefToDataUrl(comfyMeta.mask) ?? comfyMeta.mask;
    const request: ImageRequestExt = { ...body, providerId, model: modelId, refImages: resolvedRefs };
    const job = createJob({
      kind: 'image',
      providerId,
      model: modelId,
      prompt: body.prompt,
      negative: body.negative,
      params: {
        width: request.width ?? 1024,
        height: request.height ?? 1024,
        steps: request.steps,
        cfg: request.cfg,
        seed: request.seed,
        batch: request.batch ?? 1,
        strength: request.strength,
        ...(comfyMeta.templateId ? { templateId: comfyMeta.templateId } : {}),
      },
      refImages: resolvedRefs,
    });
    request.comfy = {
      ...comfyMeta,
      jobId: job.id,
      isCanceled: () => isJobGoneOrCanceled(job.id),
    };

    if (body.async) {
      // 立即返回任务 id，前端轮询 /api/media/jobs/:id 拿进度；失败原因写在 job.error
      void runImageJob(job, request).catch((err: unknown) => {
        updateJob(job.id, { status: 'failed', error: errorMessage(err) });
      });
      return getJob(job.id) ?? job;
    }

    const { job: finished, engineError } = await runImageJob(job, request);
    if (engineError && engineError.httpStatus >= 500) {
      return reply.code(engineError.httpStatus).send({
        error: engineError.message,
        hint: engineError.hint,
        example: engineError.example,
        job: finished,
      });
    }
    return finished;
  });

  app.post('/api/media/video', async (req, reply) => {
    const parsed = videoRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法', detail: parsed.error.issues });
    const settings = getSettings();
    const body = parsed.data;
    const providerId = body.providerId ?? settings.defaultVideoProviderId ?? 'mock';
    const provider = getProvider(providerId);
    if (!provider) return reply.code(404).send({ error: '视频厂商不存在' });
    const videoModel = provider.models.find((m) => m.capabilities.includes('video'));
    const modelId = body.model ?? videoModel?.id ?? provider.models[0]?.id ?? 'default';
    const comfyMeta = comfyGenerationOptions(body);
    const request: VideoRequestExt = { ...body, providerId, model: modelId };
    const job = createJob({
      kind: 'video',
      providerId,
      model: modelId,
      prompt: body.prompt,
      negative: body.negative,
      params: {
        duration: body.duration ?? 4,
        aspect: body.aspect ?? '16:9',
        fps: body.fps ?? 24,
        imageUrl: body.imageUrl,
        ...(comfyMeta.templateId ? { templateId: comfyMeta.templateId } : {}),
      },
      refImages: body.imageUrl ? [body.imageUrl] : [],
    });
    request.comfy = {
      ...comfyMeta,
      jobId: job.id,
      isCanceled: () => isJobGoneOrCanceled(job.id),
    };

    if (body.async) {
      void runVideoJob(job, request).catch((err: unknown) => {
        updateJob(job.id, { status: 'failed', error: errorMessage(err) });
      });
      return getJob(job.id) ?? job;
    }

    const { job: finished } = await runVideoJob(job, request);
    // 视频接口始终返回 MediaJob，失败原因见 job.error（保持前端任务队列模型简单）
    return finished;
  });
}
