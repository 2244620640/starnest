import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../env.ts';
import { clamp, errorMessage, uid } from '../utils.ts';
import { writePlaceholderImage } from './mockArt.ts';
import { toModelImage } from './assets.ts';
import {
  DEFAULT_COMFY_BASE_URL,
  ComfyCanceledError,
  ComfyConfigError,
  ComfyUnreachableError,
  ComfyWorkflowMissingError,
  readComfyRefImageSize,
  runComfyWorkflow,
  type ComfyClientOptions,
  type ComfyOutputFile,
  type ComfyRequestMeta,
  type ComfyRunResult,
} from './comfyui.ts';
import type { ImageGenRequest, MediaOutput, ProviderConfig, VideoGenRequest } from '../../shared/types.ts';

/**
 * 图像 / 视频引擎适配器。
 *
 * 统一签名：generateImage(req, provider, modelId, onProgress?) → 产出列表（未带 id/createdAt，由路由补）。
 * 所有错误都抛 Error；需要区分 HTTP 状态 / 附带提示时用 MediaEngineError。
 * 产出文件写到 PATHS.images（视频写 PATHS.videos），返回 /media/... URL。
 */

export type AdapterOutput = Omit<MediaOutput, 'id' | 'createdAt'>;
export type ProgressFn = (progress: number, note?: string) => void;

/** 可被路由翻译成 HTTP 状态 + 结构化提示的错误 */
export class MediaEngineError extends Error {
  readonly httpStatus: number;
  readonly hint?: string;
  readonly example?: unknown;
  constructor(message: string, httpStatus = 501, extra: { hint?: string; example?: unknown } = {}) {
    super(message);
    this.name = 'MediaEngineError';
    this.httpStatus = httpStatus;
    this.hint = extra.hint;
    this.example = extra.example;
  }
}

/* ------------------------------------------------------------------ 落盘工具 */

function saveOutput(buffer: Buffer, ext: string, sub: 'images' | 'videos'): { url: string; file: string } {
  const dir = sub === 'images' ? PATHS.images : PATHS.videos;
  fs.mkdirSync(dir, { recursive: true });
  const name = `${uid('out')}.${ext}`;
  const file = path.join(dir, name);
  fs.writeFileSync(file, buffer);
  return { url: `/media/${sub}/${name}`, file };
}

/** 用文件头判断图片格式，避免下游给的扩展名 / content-type 不可靠 */
function sniffImage(buffer: Buffer): { ext: string; mime: string } {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  if (buffer.length >= 4 && buffer.toString('ascii', 0, 4) === 'GIF8') {
    return { ext: 'gif', mime: 'image/gif' };
  }
  const head = buffer.toString('utf8', 0, Math.min(400, buffer.length)).trimStart().toLowerCase();
  if (head.startsWith('<?xml') || head.startsWith('<svg')) {
    return { ext: 'svg', mime: 'image/svg+xml' };
  }
  return { ext: 'png', mime: 'image/png' };
}

function stripDataUrl(raw: string): { base64: string; mime?: string } {
  const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(raw.trim());
  if (match) return { base64: match[2], mime: match[1] };
  return { base64: raw };
}

function savedImageOutput(buffer: Buffer, extra: Partial<AdapterOutput> = {}): AdapterOutput {
  const sniffed = sniffImage(buffer);
  const saved = saveOutput(buffer, sniffed.ext, 'images');
  return { kind: 'image', url: saved.url, mime: sniffed.mime, ...extra };
}

function normalizeBaseUrl(baseUrl: string | undefined, fallback: string): string {
  const base = (baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!base || base.startsWith('mock://') || base.startsWith('local://')) return fallback;
  return /^https?:\/\//i.test(base) ? base : `http://${base}`;
}

function isOfficialOpenAI(base: string): boolean {
  try {
    return /(^|\.)openai\.com$/i.test(new URL(base).hostname);
  } catch {
    return false;
  }
}

/** 参考图（/api/assets/:id、/media/...、data URL）→ Buffer */
function refToBuffer(ref: string): { buffer: Buffer; filename: string } | null {
  const dataUrl = toModelImage(ref);
  if (!dataUrl) return null;
  const { base64, mime } = stripDataUrl(dataUrl);
  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length) return null;
  const ext = mime?.includes('jpeg')
    ? 'jpg'
    : mime?.includes('webp')
      ? 'webp'
      : mime?.includes('svg')
        ? 'svg'
        : mime?.includes('gif')
          ? 'gif'
          : 'png';
  return { buffer, filename: `starnest-ref-${uid('img')}.${ext}` };
}

/* ------------------------------------------------------------------ 图像适配器 */

/** 内置演示引擎：离线 SVG 占位作品，支持 batch */
async function mockImage(req: ImageGenRequest, onProgress?: ProgressFn): Promise<AdapterOutput[]> {
  const batch = clamp(Math.trunc(req.batch ?? 1), 1, 4);
  const width = req.width ?? 1024;
  const height = req.height ?? 1024;
  const baseSeed = req.seed ?? Math.floor(Math.random() * 1_000_000);
  onProgress?.(0.5, `演示引擎绘制 ${batch} 张 SVG`);
  const outputs: AdapterOutput[] = [];
  for (let i = 0; i < batch; i += 1) {
    const seed = baseSeed + i;
    const art = writePlaceholderImage(req.prompt, width, height, seed, 'image');
    outputs.push({
      kind: 'image',
      url: art.url,
      mime: art.mime,
      width: art.width,
      height: art.height,
      meta: { demo: true, engine: 'mock', seed, prompt: req.prompt.slice(0, 120) },
    });
  }
  return outputs;
}

interface OpenAIImageItem {
  b64_json?: string;
  url?: string;
  revised_prompt?: string;
}

/** OpenAI 兼容 /images/generations（OpenAI、SiliconFlow、火山方舟、部分网关） */
async function openaiImage(
  req: ImageGenRequest,
  provider: ProviderConfig,
  modelId: string,
  onProgress?: ProgressFn,
): Promise<AdapterOutput[]> {
  const base = normalizeBaseUrl(provider.baseUrl, 'https://api.openai.com/v1');
  const width = req.width ?? 1024;
  const height = req.height ?? 1024;
  const body: Record<string, unknown> = {
    model: modelId,
    prompt: req.prompt,
    n: clamp(Math.trunc(req.batch ?? 1), 1, 4),
    size: `${width}x${height}`,
  };
  // OpenAI 官方接口不接受未知字段，负向提示词只发给兼容网关
  if (req.negative && !isOfficialOpenAI(base)) body.negative_prompt = req.negative;
  onProgress?.(0.2, '请求绘图接口');

  let res: Response;
  try {
    res = await fetch(`${base}/images/generations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}),
        ...(provider.headers ?? {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(180000),
    });
  } catch (err) {
    throw new Error(
      `无法连接绘图接口 ${base}：${errorMessage(err)}。请检查「设置 → 模型与厂商」里的 Base URL、网络代理与密钥。`,
    );
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`绘图接口返回 ${res.status}：${(text || '无返回').slice(0, 300)}`);
  }
  let data: { data?: OpenAIImageItem[]; images?: OpenAIImageItem[]; error?: { message?: string } } = {};
  try {
    data = JSON.parse(text) as typeof data;
  } catch {
    throw new Error(`绘图接口返回的不是 JSON：${text.slice(0, 160)}`);
  }
  if (data.error?.message) throw new Error(`绘图接口报错：${data.error.message}`);
  const items = [...(data.data ?? []), ...(data.images ?? [])];
  if (!items.length) throw new Error('绘图接口没有返回图片（data / images 都是空的）');

  onProgress?.(0.55, `接口返回 ${items.length} 张，正在下载`);
  const outputs: AdapterOutput[] = [];
  for (const item of items) {
    if (item.b64_json) {
      const { base64 } = stripDataUrl(item.b64_json);
      const buffer = Buffer.from(base64, 'base64');
      if (!buffer.length) continue;
      outputs.push(
        savedImageOutput(buffer, {
          width,
          height,
          meta: { engine: 'openai', revisedPrompt: item.revised_prompt },
        }),
      );
    } else if (item.url) {
      try {
        const imgRes = await fetch(item.url, { signal: AbortSignal.timeout(60000) });
        if (!imgRes.ok) throw new Error(`HTTP ${imgRes.status}`);
        const buffer = Buffer.from(await imgRes.arrayBuffer());
        if (!buffer.length) throw new Error('空文件');
        const contentType = imgRes.headers.get('content-type') ?? '';
        const output = savedImageOutput(buffer, {
          meta: {
            engine: 'openai',
            upstreamUrl: item.url,
            ...(contentType && !contentType.startsWith('image/') ? { contentType } : {}),
          },
        });
        outputs.push(output);
      } catch (err) {
        throw new Error(`下游图片下载失败（${item.url.slice(0, 120)}）：${errorMessage(err)}`);
      }
    }
  }
  if (!outputs.length) throw new Error('绘图接口返回的图片都无法解析（b64_json / url 均为空）');
  onProgress?.(0.9, '图片已保存到本地');
  return outputs;
}

interface SdTxt2ImgResponse {
  images?: string[];
  info?: string;
  detail?: string | Array<{ msg?: string }>;
  error?: string;
}

/** Stable Diffusion WebUI (A1111 / Forge) 的 /sdapi/v1/txt2img 与 img2img */
async function sdWebuiImage(
  req: ImageGenRequest,
  provider: ProviderConfig,
  onProgress?: ProgressFn,
): Promise<AdapterOutput[]> {
  const base = normalizeBaseUrl(provider.baseUrl, 'http://127.0.0.1:7860');
  const width = req.width ?? 1024;
  const height = req.height ?? 1024;
  const batch = clamp(Math.trunc(req.batch ?? 1), 1, 4);
  const img2img = Boolean(req.refImages?.length);

  const body: Record<string, unknown> = {
    prompt: req.prompt,
    negative_prompt: req.negative ?? '',
    width,
    height,
    steps: Math.trunc(req.steps ?? 28),
    cfg_scale: req.cfg ?? 7,
    seed: req.seed !== undefined ? Math.trunc(req.seed) : -1,
    batch_size: batch,
    n_iter: 1,
    save_images: false,
  };

  if (img2img) {
    const ref = req.refImages?.[0];
    const converted = ref ? refToBuffer(ref) : null;
    if (!converted) throw new MediaEngineError('参考图无法读取：只支持星巢上传的 /api/assets 或 /media 路径。', 400);
    body.init_images = [converted.buffer.toString('base64')];
    body.denoising_strength = req.strength ?? 0.6;
  }

  const path = img2img ? '/sdapi/v1/img2img' : '/sdapi/v1/txt2img';
  onProgress?.(0.2, img2img ? '提交图生图任务到 SD WebUI' : '提交文生图任务到 SD WebUI');
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(provider.headers ?? {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(300000),
    });
  } catch (err) {
    throw new Error(
      `无法连接 SD WebUI（${base}）：${errorMessage(err)}。请在 A1111 / Forge 启动参数里加 --api 后再试。`,
    );
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(
      `SD WebUI 返回 ${res.status}：${(text || '无返回').slice(0, 300)}。请确认 WebUI 已用 --api 启动，地址与端口为 ${base}。`,
    );
  }
  let data: SdTxt2ImgResponse = {};
  try {
    data = JSON.parse(text) as SdTxt2ImgResponse;
  } catch {
    throw new Error(`SD WebUI 返回的不是 JSON：${text.slice(0, 160)}`);
  }
  if (data.error) throw new Error(`SD WebUI 报错：${data.error}`);
  if (!data.images?.length) {
    const detail = typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail ?? {}).slice(0, 200);
    throw new Error(`SD WebUI 没有返回图片${detail ? `：${detail}` : ''}。请确认模型已加载。`);
  }

  onProgress?.(0.7, 'SD WebUI 已出图，正在保存');
  const outputs: AdapterOutput[] = [];
  for (const raw of data.images) {
    const { base64 } = stripDataUrl(raw);
    const buffer = Buffer.from(base64, 'base64');
    if (!buffer.length) continue;
    outputs.push(
      savedImageOutput(buffer, {
        width,
        height,
        meta: { engine: 'sdwebui', mode: img2img ? 'img2img' : 'txt2img' },
      }),
    );
  }
  if (!outputs.length) throw new Error('SD WebUI 返回的图片无法解析（base64 为空）。');
  onProgress?.(0.9, '图片已保存到本地');
  return outputs;
}

/** ComfyUI 连接参数：baseUrl 为空时回落到默认 127.0.0.1:8188 */
function comfyOptionsOf(provider: ProviderConfig): ComfyClientOptions {
  return {
    baseUrl: (provider.baseUrl || '').trim() || DEFAULT_COMFY_BASE_URL,
    apiKey: provider.apiKey,
    headers: provider.headers,
  };
}

/** 路由把 templateId / checkpoint / isCanceled 挂在请求对象的 comfy 字段上 */
function comfyMetaOf(req: ImageGenRequest | VideoGenRequest): ComfyRequestMeta {
  const raw = req as unknown as { comfy?: ComfyRequestMeta; templateId?: string };
  const meta = raw?.comfy ?? {};
  return { ...meta, templateId: meta.templateId ?? raw?.templateId };
}

/** ComfyUI 客户端错误 → 带 HTTP 状态与中文提示的 MediaEngineError */
function comfyErrorToMediaEngine(err: unknown): Error {
  if (err instanceof ComfyCanceledError) return err;
  if (err instanceof ComfyWorkflowMissingError) {
    return new MediaEngineError(err.message, 501, { hint: err.hint, example: err.example });
  }
  if (err instanceof ComfyUnreachableError) {
    if (err.isTimeout) {
      return new MediaEngineError(`ComfyUI 响应超时：${err.detail}。显卡可能在加载模型或排队，请稍后重试。`, 504, {
        hint: `连接地址：${err.baseUrl}。首次加载 FLUX / Wan 大模型可能要 1~3 分钟。`,
      });
    }
    return new MediaEngineError('ComfyUI 未启动：请先运行 ComfyUI（默认 8188 端口）', 503, {
      hint:
        `当前连接地址：${err.baseUrl}。请确认 ComfyUI 已启动，且「设置 → 模型与厂商 → ComfyUI」的 Base URL ` +
        '与启动参数 --port 一致（启动示例：python main.py --listen 127.0.0.1 --port 8188）。',
    });
  }
  if (err instanceof ComfyConfigError) {
    return new MediaEngineError(err.message, err.httpStatus, { hint: err.hint });
  }
  return err instanceof Error ? err : new Error(errorMessage(err));
}

/** ComfyUI 产出 → 星巢本地文件（图片写 images，mp4/webm/gif 写 videos），返回 /media/... URL */
function saveComfyOutput(
  file: ComfyOutputFile,
  run: Pick<ComfyRunResult, 'template' | 'promptId'>,
  size: { width?: number; height?: number },
): AdapterOutput {
  const meta: Record<string, unknown> = {
    engine: 'comfyui',
    templateId: run.template.id,
    templateName: run.template.name,
    promptId: run.promptId,
    filename: file.filename,
  };
  if (file.subfolder) meta.subfolder = file.subfolder;
  if (file.kind === 'video') {
    const saved = saveOutput(file.buffer, file.ext, 'videos');
    return {
      kind: 'video',
      url: saved.url,
      mime: file.mime,
      width: size.width,
      height: size.height,
      meta,
    };
  }
  const sniffed = sniffImage(file.buffer);
  const saved = saveOutput(file.buffer, sniffed.ext, 'images');
  // 实际出图尺寸以产出文件为准：img2img 模板（如 sdxl-char-sheet）按参考图比例缩放出图，
  // 和请求里的 width/height 可能不同，回显请求宽高会误导前端/画廊。
  const actual = readComfyRefImageSize(file.buffer);
  return {
    kind: 'image',
    url: saved.url,
    mime: sniffed.mime,
    width: actual?.width ?? size.width,
    height: actual?.height ?? size.height,
    meta,
  };
}

/** ComfyUI 图像：多模板 + 占位符 / 自动注入 + WebSocket/轮询进度 + 下载 */
async function comfyuiImage(
  req: ImageGenRequest,
  provider: ProviderConfig,
  onProgress?: ProgressFn,
): Promise<AdapterOutput[]> {
  const meta = comfyMetaOf(req);
  const width = req.width ?? 1024;
  const height = req.height ?? 1024;

  let converted: { buffer: Buffer; filename: string } | null = null;
  if (req.refImages?.length) {
    const ref = req.refImages[0];
    converted = ref ? refToBuffer(ref) : null;
    if (!converted) throw new MediaEngineError('参考图无法读取：只支持星巢上传的 /api/assets 或 /media 路径。', 400);
  }
  let maskConverted: { buffer: Buffer; filename: string } | null = null;
  if (meta.mask) {
    maskConverted = refToBuffer(meta.mask);
    if (!maskConverted) throw new MediaEngineError('inpaint 蒙版无法读取：只支持 /api/assets 或 /media 路径。', 400);
  }

  try {
    const run = await runComfyWorkflow({
      kind: 'image',
      options: comfyOptionsOf(provider),
      templateId: meta.templateId,
      prompt: req.prompt,
      negative: req.negative,
      seed: req.seed ?? Math.floor(Math.random() * 1_000_000_000),
      width,
      height,
      steps: req.steps,
      cfg: req.cfg,
      batch: req.batch ?? 1,
      checkpoint: meta.checkpoint,
      lora: meta.lora,
      loraStrength: meta.loraStrength,
      sampler: meta.sampler,
      scheduler: meta.scheduler,
      denoise: meta.denoise ?? req.strength,
      refImage: converted ?? undefined,
      maskImage: maskConverted ?? undefined,
      jobId: meta.jobId,
      isCanceled: meta.isCanceled,
      onProgress,
      timeoutMs: meta.timeoutMs ?? 180000,
    });
    if (!run.files.length) throw new Error('ComfyUI 工作流没有产出图片。');
    return run.files.map((file) => saveComfyOutput(file, run, { width, height }));
  } catch (err) {
    throw comfyErrorToMediaEngine(err);
  }
}

function unsupportedImageMessage(provider: ProviderConfig): MediaEngineError {
  const name = provider.name || provider.kind;
  switch (provider.kind) {
    case 'gemini':
      return new MediaEngineError(
        `${name} 暂未接入本地轮询式出图：Gemini 的图像生成走 generateContent 原生接口，不是 /images/generations。请改用 OpenAI 兼容接口，或等待 Gemini 适配器。`,
        501,
        { hint: '参考：https://ai.google.dev/gemini-api/docs/image-generation' },
      );
    case 'anthropic':
      return new MediaEngineError(
        `${name}（Anthropic）没有图像生成接口，请改用 OpenAI 兼容厂商、SD WebUI 或 ComfyUI 出图。`,
        501,
      );
    case 'ollama':
      return new MediaEngineError(
        `${name}（Ollama）只提供文本生成，不能出图。请把默认图像厂商改成 SD WebUI / ComfyUI / OpenAI 兼容接口。`,
        501,
      );
    case 'blender':
      return new MediaEngineError(
        `${name} 是 3D 渲染引擎，出图请到「建模」工作室；图像工作室需要 SD WebUI / ComfyUI / OpenAI 兼容接口。`,
        501,
      );
    default:
      return new MediaEngineError(
        `该厂商暂不支持本地轮询式出图，请改用 OpenAI 兼容接口（/images/generations），或配置本地 SD WebUI / ComfyUI。`,
        501,
        { hint: `当前厂商 kind = ${provider.kind}。可在「设置 → 模型与厂商」里新增一个 OpenAI 兼容厂商，或参考 docs/modules/media.md。` },
      );
  }
}

/** 图像生成统一入口：按 provider.kind 分派 */
export async function generateImage(
  req: ImageGenRequest,
  provider: ProviderConfig,
  modelId: string,
  onProgress?: ProgressFn,
): Promise<AdapterOutput[]> {
  switch (provider.kind) {
    case 'mock':
      return mockImage(req, onProgress);
    case 'openai':
      return openaiImage(req, provider, modelId, onProgress);
    case 'sdwebui':
      return sdWebuiImage(req, provider, onProgress);
    case 'comfyui':
      return comfyuiImage(req, provider, onProgress);
    default:
      throw unsupportedImageMessage(provider);
  }
}

/* ------------------------------------------------------------------ 视频适配器 */

function videoUnsupportedMessage(provider: ProviderConfig): MediaEngineError {
  const name = provider.name || provider.kind;
  if (provider.kind === 'openai') {
    return new MediaEngineError(
      `${name} 的视频生成需要厂商自己的异步任务 API（提交任务 → 轮询任务 → 下载成品），还没有接入。可以先选「星巢演示引擎」体验完整队列。`,
      501,
      {
        hint:
          '接入建议：通义万相文生视频 https://help.aliyun.com/zh/model-studio/text-to-video-api-reference · ' +
          '火山方舟 Seedance https://www.volcengine.com/docs/82379/1520757 · ' +
          '也可改用 ComfyUI 视频工作流。详见 docs/modules/media.md。',
      },
    );
  }
  return new MediaEngineError(
    `${name} 暂未接入视频生成：视频一般需要厂商异步任务 API 或 ComfyUI 视频工作流。请先使用「星巢演示引擎」体验队列与画廊流程。`,
    501,
    { hint: '接入建议见 docs/modules/media.md（厂商异步 API 与 ComfyUI 视频工作流两条路线）。' },
  );
}

/** ComfyUI 视频：Wan / SVD / LTXV / AnimateDiff 等用户模板（API 格式），产出 mp4/webm/gif */
async function comfyuiVideo(
  req: VideoGenRequest,
  provider: ProviderConfig,
  onProgress?: ProgressFn,
): Promise<AdapterOutput[]> {
  const meta = comfyMetaOf(req);
  const aspect = req.aspect ?? '16:9';
  const [width, height] = aspect === '9:16' ? [720, 1280] : aspect === '1:1' ? [960, 960] : [1280, 720];

  let converted: { buffer: Buffer; filename: string } | null = null;
  if (req.imageUrl) {
    converted = refToBuffer(req.imageUrl);
    if (!converted) throw new MediaEngineError('参考图无法读取：只支持星巢上传的 /api/assets 或 /media 路径。', 400);
  }

  try {
    const run = await runComfyWorkflow({
      kind: 'video',
      options: comfyOptionsOf(provider),
      templateId: meta.templateId,
      prompt: req.prompt,
      negative: req.negative,
      seed: Math.floor(Math.random() * 1_000_000_000),
      width,
      height,
      duration: req.duration ?? 4,
      fps: req.fps,
      checkpoint: meta.checkpoint,
      lora: meta.lora,
      loraStrength: meta.loraStrength,
      sampler: meta.sampler,
      scheduler: meta.scheduler,
      denoise: meta.denoise,
      refImage: converted ?? undefined,
      jobId: meta.jobId,
      isCanceled: meta.isCanceled,
      onProgress,
      timeoutMs: meta.timeoutMs ?? 900000,
    });
    if (!run.files.length) throw new Error('ComfyUI 视频工作流没有产出文件（需要 SaveVideo / VHS_VideoCombine / SaveAnimatedWEBP 等输出节点）。');
    return run.files.map((file) => saveComfyOutput(file, run, { width, height }));
  } catch (err) {
    throw comfyErrorToMediaEngine(err);
  }
}

/** 视频生成统一入口：演示引擎（动画 SVG）+ ComfyUI 视频工作流 */
export async function generateVideo(
  req: VideoGenRequest,
  provider: ProviderConfig,
  _modelId: string,
  onProgress?: ProgressFn,
): Promise<AdapterOutput[]> {
  if (provider.kind === 'comfyui') return comfyuiVideo(req, provider, onProgress);
  if (provider.kind !== 'mock') throw videoUnsupportedMessage(provider);

  const aspect = req.aspect ?? '16:9';
  const [width, height] = aspect === '9:16' ? [720, 1280] : aspect === '1:1' ? [960, 960] : [1280, 720];
  const seed = Math.floor(Math.random() * 1_000_000);
  onProgress?.(0.45, '演示引擎渲染动画 SVG');
  const art = writePlaceholderImage(req.prompt, width, height, seed, 'video');
  onProgress?.(0.9, '动画预览已生成');
  return [
    {
      kind: 'video',
      url: art.url,
      mime: art.mime,
      width: art.width,
      height: art.height,
      meta: {
        demo: true,
        engine: 'mock',
        animated: true,
        aspect,
        duration: req.duration ?? 4,
        fps: req.fps ?? 24,
        note: '演示模式：SVG 动画预览，不是真实视频文件',
        seed,
      },
    },
  ];
}

