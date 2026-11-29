import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../env.ts';
import { errorMessage, extOf, mimeOf, now, safeName, sleep, uid } from '../utils.ts';

/**
 * ComfyUI 本地工作流客户端（图像 + 视频）。
 *
 * 设计说明：
 * - 星巢不内置 ComfyUI 节点图（内置模板只是「兜底示例」），真正的工作流由用户在 ComfyUI 里
 *   「Save (API Format)」导出后导入。模板存放在 `data/comfy-workflows/<id>.json`，
 *   内置模板（sdxl-t2i / sdxl-img2img / flux-t2i / wan-t2v）写在本文件里，用户可用同名 id 覆盖。
 * - 本文件只负责「和 ComfyUI 说话」：模板管理、状态探测、占位符替换与自动注入、提交、
 *   WebSocket/轮询进度、取消（/interrupt）、产出下载、参考图上传、错误分类。
 *   「下载文件写到哪个目录、返回什么 URL」由 imageAdapters.ts 决定。
 * - 兼容旧版：`data/comfy-workflow.json`（单模板）仍会被识别为 id = `custom` 的自定义模板。
 */
/* ------------------------------------------------------------------ 常量与路径 */

/** 默认 ComfyUI 地址（和 ComfyUI 默认启动端口一致） */
export const DEFAULT_COMFY_BASE_URL = 'http://127.0.0.1:8188';

/** 用户模板目录：data/comfy-workflows/<id>.json */
export const COMFY_WORKFLOWS_DIR = path.join(PATHS.data, 'comfy-workflows');

/** 示例库目录：用户可把导出的 API JSON 丢进 data/comfy-examples/，PUT 时用 from 导入 */
export const COMFY_EXAMPLES_DIR = path.join(PATHS.data, 'comfy-examples');

/** 旧版单模板路径（只读兼容；新代码请用 data/comfy-workflows/） */
export const COMFY_WORKFLOW_PATH = path.join(PATHS.data, 'comfy-workflow.json');

/** 内置模板里使用的旧版模板 id（data/comfy-workflow.json） */
export const LEGACY_TEMPLATE_ID = 'custom';

/** 图像 / 视频任务在 ComfyUI 侧的默认超时 */
export const COMFY_IMAGE_TIMEOUT_MS = 180_000;
export const COMFY_VIDEO_TIMEOUT_MS = 900_000;

/** 参考图上传大小上限（ComfyUI input/ 目录；超过直接拒绝，避免把网络/磁盘打满） */
export const COMFY_MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** 模板节点数上限（防御异常/恶意 JSON 导致 ComfyUI 卡死） */
export const COMFY_MAX_WORKFLOW_NODES = 500;

/** 轮询间隔（ComfyUI 官方前端也是 1s 左右） */
const DEFAULT_POLL_MS = 1000;

/** 模板里支持的占位符（与接口 / 文档保持一致） */
export const COMFY_PLACEHOLDERS = [
  '{{PROMPT}}',
  '{{NEGATIVE}}',
  '{{SEED}}',
  '{{WIDTH}}',
  '{{HEIGHT}}',
  '{{STEPS}}',
  '{{CFG}}',
  '{{BATCH}}',
  '{{IMAGE}}',
  '{{VIDEO}}',
  '{{DURATION}}',
  '{{FPS}}',
  '{{CHECKPOINT}}',
  '{{LORA}}',
  '{{DENOISE}}',
  '{{SAMPLER}}',
  '{{SCHEDULER}}',
] as const;

/**
 * 额外占位符：
 * - `{{FRAMES}}` / `{{STEPS_HALF}}`：视频帧数 / 双采样器分界；
 * - `{{LORA_STRENGTH}}`：LoRA 权重；
 * - `{{MASK}}`：inpaint 蒙版文件名（通过 params.mask 上传；白=要重绘，黑=保留）；
 * - `{{SCALE_WIDTH}}` / `{{SCALE_HEIGHT}}`：参考图「保持比例、最长边 1216」缩放后的宽高
 *   （由 runComfyWorkflow 按上传的参考图真实尺寸算出，配合 ImageScale 使用，见角色设定图模板）。
 */
export const COMFY_EXTRA_PLACEHOLDERS = [
  '{{FRAMES}}',
  '{{STEPS_HALF}}',
  '{{LORA_STRENGTH}}',
  '{{MASK}}',
  '{{SCALE_WIDTH}}',
  '{{SCALE_HEIGHT}}',
] as const;

/** 角色设定图模板缩放参考图时的最长边（CPU / SDXL 上 1MP 左右最稳，也贴近 SDXL 训练分辨率） */
export const COMFY_CHAR_SHEET_LONG_EDGE = 1216;

export const COMFY_ALL_PLACEHOLDERS: readonly string[] = [...COMFY_PLACEHOLDERS, ...COMFY_EXTRA_PLACEHOLDERS];

/** 模板类型 */
export type ComfyKind = 'image' | 'video';

/** 模板推荐参数（前端可展示「32G 推荐」并一键填入生成表单） */
export interface ComfyTemplateRecommendation {
  /** 推荐显存（GB） */
  vramGb?: number;
  /** 推荐生成参数（字段名与 POST /api/media/image|video 一致） */
  params?: Record<string, unknown>;
  /** 一句话说明（中文） */
  note?: string;
}

/** 模板标签（前端用于筛选 / 分组） */
export function normalizeComfyTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const tag = item.trim().slice(0, 24);
    if (tag && !out.includes(tag)) out.push(tag);
    if (out.length >= 8) break;
  }
  return out;
}

/** 规整 recommended 对象（容忍脏数据，返回 null 表示没有） */
export function normalizeComfyRecommendation(raw: unknown): ComfyTemplateRecommendation | null {
  if (!isPlainObject(raw)) return null;
  const record = raw as Record<string, unknown>;
  const out: ComfyTemplateRecommendation = {};
  const vramGb = typeof record.vramGb === 'number' && Number.isFinite(record.vramGb) ? Math.round(record.vramGb) : undefined;
  if (vramGb && vramGb > 0) out.vramGb = vramGb;
  if (isPlainObject(record.params)) out.params = cloneJson(record.params as Record<string, unknown>);
  if (typeof record.note === 'string' && record.note.trim()) out.note = record.note.trim().slice(0, 300);
  return Object.keys(out).length ? out : null;
}

/* ------------------------------------------------------------------ 内置模板 */

interface BuiltinTemplate {
  id: string;
  name: string;
  kind: ComfyKind;
  description: string;
  workflow: Record<string, unknown>;
  tags: string[];
  recommended: ComfyTemplateRecommendation;
}

/**
 * SDXL 文生图（最常用的兜底模板）。
 * ckpt_name 用 {{CHECKPOINT}}：生成时自动取 ComfyUI `/object_info` 里第一个可用 checkpoint。
 */
const SDXL_T2I_WORKFLOW: Record<string, unknown> = {
  3: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: '{{STEPS}}',
      cfg: '{{CFG}}',
      sampler_name: '{{SAMPLER}}',
      scheduler: '{{SCHEDULER}}',
      denoise: '{{DENOISE}}',
      model: ['4', 0],
      positive: ['6', 0],
      negative: ['7', 0],
      latent_image: ['5', 0],
    },
  },
  4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{CHECKPOINT}}' } },
  5: {
    class_type: 'EmptyLatentImage',
    inputs: { width: '{{WIDTH}}', height: '{{HEIGHT}}', batch_size: '{{BATCH}}' },
  },
  6: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}', clip: ['4', 1] } },
  7: { class_type: 'CLIPTextEncode', inputs: { text: '{{NEGATIVE}}', clip: ['4', 1] } },
  8: { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
  9: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-sdxl', images: ['8', 0] } },
};

/** SDXL 图生图（有参考图时的默认模板）：LoadImage → ImageScale → VAEEncode → KSampler(denoise) */
const SDXL_IMG2IMG_WORKFLOW: Record<string, unknown> = {
  3: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: '{{STEPS}}',
      cfg: '{{CFG}}',
      sampler_name: '{{SAMPLER}}',
      scheduler: '{{SCHEDULER}}',
      denoise: '{{DENOISE}}',
      model: ['4', 0],
      positive: ['6', 0],
      negative: ['7', 0],
      latent_image: ['12', 0],
    },
  },
  4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{CHECKPOINT}}' } },
  6: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}', clip: ['4', 1] } },
  7: { class_type: 'CLIPTextEncode', inputs: { text: '{{NEGATIVE}}', clip: ['4', 1] } },
  10: { class_type: 'LoadImage', inputs: { image: '{{IMAGE}}' } },
  11: {
    class_type: 'ImageScale',
    inputs: {
      image: ['10', 0],
      upscale_method: 'lanczos',
      width: '{{WIDTH}}',
      height: '{{HEIGHT}}',
      crop: 'disabled',
    },
  },
  12: { class_type: 'VAEEncode', inputs: { pixels: ['11', 0], vae: ['4', 2] } },
  8: { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
  9: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-img2img', images: ['8', 0] } },
};

/** FLUX.1 dev 文生图：UNETLoader + DualCLIPLoader + CLIPTextEncodeFlux + EmptySD3LatentImage。FLUX 不需要负面提示词。 */
const FLUX_T2I_WORKFLOW: Record<string, unknown> = {
  1: {
    class_type: 'UNETLoader',
    inputs: { unet_name: 'flux1-dev-fp8.safetensors', weight_dtype: 'default' },
  },
  2: {
    class_type: 'DualCLIPLoader',
    inputs: {
      clip_name1: 't5xxl_fp8_e4m3fn.safetensors',
      clip_name2: 'clip_l.safetensors',
      type: 'flux',
    },
  },
  3: { class_type: 'VAELoader', inputs: { vae_name: 'ae.safetensors' } },
  4: {
    class_type: 'CLIPTextEncodeFlux',
    inputs: { clip: ['2', 0], clip_l: '{{PROMPT}}', t5xxl: '{{PROMPT}}', guidance: 3.5 },
  },
  5: {
    class_type: 'EmptySD3LatentImage',
    inputs: { width: '{{WIDTH}}', height: '{{HEIGHT}}', batch_size: '{{BATCH}}' },
  },
  6: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: '{{STEPS}}',
      cfg: 1,
      sampler_name: 'euler',
      scheduler: 'simple',
      denoise: 1,
      model: ['1', 0],
      positive: ['4', 0],
      negative: ['4', 0],
      latent_image: ['5', 0],
    },
  },
  7: { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['3', 0] } },
  8: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-flux', images: ['7', 0] } },
};

/**
 * Wan2.2 14B 文生视频（内置示例，接近 ComfyUI 官方 Wan2.2 T2V API 结构）：
 * 高噪声 UNET + 低噪声 UNET 两段 KSamplerAdvanced；帧数用 {{FRAMES}}（4n+1），
 * 两段步数分界用 {{STEPS_HALF}}。
 * 注意：节点名 / 模型文件名 / sampler 参数需要按本机 ComfyUI 版本与实际模型替换（见 docs/modules/comfyui.md）。
 */
const WAN22_T2V_WORKFLOW: Record<string, unknown> = {
  1: {
    class_type: 'UNETLoader',
    inputs: { unet_name: 'wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors', weight_dtype: 'default' },
  },
  2: {
    class_type: 'UNETLoader',
    inputs: { unet_name: 'wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors', weight_dtype: 'default' },
  },
  3: { class_type: 'ModelSamplingSD3', inputs: { model: ['1', 0], shift: 8 } },
  4: { class_type: 'ModelSamplingSD3', inputs: { model: ['2', 0], shift: 8 } },
  5: {
    class_type: 'CLIPLoader',
    inputs: { clip_name: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', type: 'wan' },
  },
  6: { class_type: 'VAELoader', inputs: { vae_name: 'wan_2.1_vae.safetensors' } },
  7: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}', clip: ['5', 0] } },
  8: { class_type: 'CLIPTextEncode', inputs: { text: '{{NEGATIVE}}', clip: ['5', 0] } },
  9: {
    class_type: 'EmptyHunyuanLatentVideo',
    inputs: { width: '{{WIDTH}}', height: '{{HEIGHT}}', length: '{{FRAMES}}', batch_size: 1 },
  },
  10: {
    class_type: 'KSamplerAdvanced',
    inputs: {
      add_noise: 'enable',
      noise_seed: '{{SEED}}',
      steps: '{{STEPS}}',
      cfg: '{{CFG}}',
      sampler_name: '{{SAMPLER}}',
      scheduler: '{{SCHEDULER}}',
      start_at_step: 0,
      end_at_step: '{{STEPS_HALF}}',
      return_with_leftover_noise: 'enable',
      model: ['3', 0],
      positive: ['7', 0],
      negative: ['8', 0],
      latent_image: ['9', 0],
    },
  },
  11: {
    class_type: 'KSamplerAdvanced',
    inputs: {
      add_noise: 'disable',
      noise_seed: '{{SEED}}',
      steps: '{{STEPS}}',
      cfg: '{{CFG}}',
      sampler_name: '{{SAMPLER}}',
      scheduler: '{{SCHEDULER}}',
      start_at_step: '{{STEPS_HALF}}',
      end_at_step: '{{STEPS}}',
      return_with_leftover_noise: 'disable',
      model: ['4', 0],
      positive: ['7', 0],
      negative: ['8', 0],
      latent_image: ['10', 0],
    },
  },
  12: { class_type: 'VAEDecode', inputs: { samples: ['11', 0], vae: ['6', 0] } },
  13: { class_type: 'CreateVideo', inputs: { images: ['12', 0], fps: '{{FPS}}' } },
  14: {
    class_type: 'SaveVideo',
    inputs: { video: ['13', 0], filename_prefix: 'starnest-wan22', format: 'mp4', codec: 'h264' },
  },
};

/** Wan2.1 单模型文生视频（老结构，放进「示例库」供旧机器/整合包使用） */
const WAN21_T2V_WORKFLOW: Record<string, unknown> = {
  1: {
    class_type: 'UNETLoader',
    inputs: { unet_name: 'wan2.1_t2v_14B_fp8_e4m3fn.safetensors', weight_dtype: 'default' },
  },
  2: {
    class_type: 'CLIPLoader',
    inputs: { clip_name: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', type: 'wan' },
  },
  3: { class_type: 'VAELoader', inputs: { vae_name: 'wan_2.1_vae.safetensors' } },
  4: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}', clip: ['2', 0] } },
  5: { class_type: 'CLIPTextEncode', inputs: { text: '{{NEGATIVE}}', clip: ['2', 0] } },
  6: { class_type: 'ModelSamplingSD3', inputs: { model: ['1', 0], shift: 8 } },
  7: {
    class_type: 'EmptyHunyuanLatentVideo',
    inputs: { width: '{{WIDTH}}', height: '{{HEIGHT}}', length: '{{FRAMES}}', batch_size: 1 },
  },
  8: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: '{{STEPS}}',
      cfg: '{{CFG}}',
      sampler_name: '{{SAMPLER}}',
      scheduler: '{{SCHEDULER}}',
      denoise: 1,
      model: ['6', 0],
      positive: ['4', 0],
      negative: ['5', 0],
      latent_image: ['7', 0],
    },
  },
  9: { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
  10: { class_type: 'CreateVideo', inputs: { images: ['9', 0], fps: '{{FPS}}' } },
  11: {
    class_type: 'SaveVideo',
    inputs: { video: ['10', 0], filename_prefix: 'starnest-wan21', format: 'mp4', codec: 'h264' },
  },
};

/** 动漫插画通用负面提示词（质量 + 结构 + 安全词；可被用户 negative 追加） */
const ANIME_NEGATIVE_DEFAULT =
  'worst quality, low quality, lowres, bad anatomy, bad hands, extra digits, fewer digits, extra limbs, ' +
  'watermark, signature, username, jpeg artifacts, blurry, nsfw, nude, explicit';

/**
 * SDXL 动漫插画文生图（内置）：CFG 6.5 / 28 步 / euler_ancestral / 动漫常用负面质量词。
 * 默认竖版 832×1216；不需要精确复现时可直接用，想做 HiresFix 用示例库的 sdxl-anime-hires。
 */
const SDXL_ANIME_WORKFLOW: Record<string, unknown> = {
  3: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: 28,
      cfg: 6.5,
      sampler_name: 'euler_ancestral',
      scheduler: 'normal',
      denoise: 1,
      model: ['4', 0],
      positive: ['6', 0],
      negative: ['7', 0],
      latent_image: ['5', 0],
    },
  },
  4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{CHECKPOINT}}' } },
  5: {
    class_type: 'EmptyLatentImage',
    inputs: { width: '{{WIDTH}}', height: '{{HEIGHT}}', batch_size: '{{BATCH}}' },
  },
  6: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}', clip: ['4', 1] } },
  7: {
    class_type: 'CLIPTextEncode',
    inputs: { text: `${ANIME_NEGATIVE_DEFAULT}, {{NEGATIVE}}`, clip: ['4', 1] },
  },
  8: { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
  9: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-anime', images: ['8', 0] } },
};

/**
 * SDXL 动漫插画 + 角色 LoRA（内置）：Checkpoint → LoraLoader(0.8) → CLIPTextEncode×2 → EmptyLatentImage →
 * KSampler → VAEDecode → SaveImage。用于「少女前线 95 式」等角色一致性增强；
 * 触发词写在 prompt 里（如 GF2 SDXL LoRA 用 `QBZ95`），LoRA 文件名用 {{LORA}} 注入。
 */
const SDXL_ANIME_LORA_WORKFLOW: Record<string, unknown> = {
  1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{CHECKPOINT}}' } },
  2: {
    class_type: 'LoraLoader',
    inputs: {
      lora_name: '{{LORA}}',
      strength_model: '{{LORA_STRENGTH}}',
      strength_clip: '{{LORA_STRENGTH}}',
      model: ['1', 0],
      clip: ['1', 1],
    },
  },
  3: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}', clip: ['2', 1] } },
  4: {
    class_type: 'CLIPTextEncode',
    inputs: { text: `${ANIME_NEGATIVE_DEFAULT}, {{NEGATIVE}}`, clip: ['2', 1] },
  },
  5: {
    class_type: 'EmptyLatentImage',
    inputs: { width: '{{WIDTH}}', height: '{{HEIGHT}}', batch_size: '{{BATCH}}' },
  },
  6: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: '{{STEPS}}',
      cfg: '{{CFG}}',
      sampler_name: '{{SAMPLER}}',
      scheduler: '{{SCHEDULER}}',
      denoise: 1,
      model: ['2', 0],
      positive: ['3', 0],
      negative: ['4', 0],
      latent_image: ['5', 0],
    },
  },
  7: { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['1', 2] } },
  8: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-anime-lora', images: ['7', 0] } },
};

/**
 * 角色表情差分设定图（内置，社区 A 类轻量路线）：复用 LoRA 文生图同款链路，
 * 但固定 batch 4、横版 1216×832，一次出 4 格表情（同一角色、不同表情/角度）。
 * 无需额外模型：animagine + 角色 LoRA（0.6–0.7）即可；提示词里写表情网格词。
 */
const SDXL_CHAR_EXPRESSION_WORKFLOW: Record<string, unknown> = {
  ...SDXL_ANIME_LORA_WORKFLOW,
  5: {
    class_type: 'EmptyLatentImage',
    inputs: { width: '{{WIDTH}}', height: '{{HEIGHT}}', batch_size: 4 },
  },
  8: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-char-expression', images: ['7', 0] } },
};

/**
 * SDXL 动漫插画 + HiresFix 可选项（示例库）：先 28 步出 832×1216，再 LatentUpscaleBy ×1.5、
 * 第二段 KSampler denoise 0.45 细化。显存占用约为普通文生图的 1.6–2 倍。
 */
const SDXL_ANIME_HIRES_WORKFLOW: Record<string, unknown> = {
  3: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: 28,
      cfg: 6.5,
      sampler_name: 'euler_ancestral',
      scheduler: 'normal',
      denoise: 1,
      model: ['4', 0],
      positive: ['6', 0],
      negative: ['7', 0],
      latent_image: ['5', 0],
    },
  },
  4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{CHECKPOINT}}' } },
  5: {
    class_type: 'EmptyLatentImage',
    inputs: { width: '{{WIDTH}}', height: '{{HEIGHT}}', batch_size: '{{BATCH}}' },
  },
  6: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}', clip: ['4', 1] } },
  7: {
    class_type: 'CLIPTextEncode',
    inputs: { text: `${ANIME_NEGATIVE_DEFAULT}, {{NEGATIVE}}`, clip: ['4', 1] },
  },
  8: { class_type: 'LatentUpscaleBy', inputs: { samples: ['3', 0], upscale_method: 'nearest-exact', scale_by: 1.5 } },
  9: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: 20,
      cfg: 6.5,
      sampler_name: 'euler_ancestral',
      scheduler: 'normal',
      denoise: 0.45,
      model: ['4', 0],
      positive: ['6', 0],
      negative: ['7', 0],
      latent_image: ['8', 0],
    },
  },
  10: { class_type: 'VAEDecode', inputs: { samples: ['9', 0], vae: ['4', 2] } },
  11: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-anime-hires', images: ['10', 0] } },
};

/**
 * SDXL 角色立绘 img2img（内置）：参考图 → 缩放到目标尺寸 → VAEEncode → KSampler(denoise 0.55)，
 * 适合「少女前线 95 式」这类已有立绘/草图的重绘、换风格、补细节。
 */
const SDXL_CHAR_IMG2IMG_WORKFLOW: Record<string, unknown> = {
  3: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: 28,
      cfg: 6.5,
      sampler_name: 'euler_ancestral',
      scheduler: 'normal',
      denoise: 0.55,
      model: ['4', 0],
      positive: ['6', 0],
      negative: ['7', 0],
      latent_image: ['12', 0],
    },
  },
  4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{CHECKPOINT}}' } },
  6: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}', clip: ['4', 1] } },
  7: {
    class_type: 'CLIPTextEncode',
    inputs: { text: `${ANIME_NEGATIVE_DEFAULT}, {{NEGATIVE}}`, clip: ['4', 1] },
  },
  10: { class_type: 'LoadImage', inputs: { image: '{{IMAGE}}' } },
  11: {
    class_type: 'ImageScale',
    inputs: {
      image: ['10', 0],
      upscale_method: 'lanczos',
      width: '{{WIDTH}}',
      height: '{{HEIGHT}}',
      crop: 'disabled',
    },
  },
  12: { class_type: 'VAEEncode', inputs: { pixels: ['11', 0], vae: ['4', 2] } },
  8: { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
  9: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-char', images: ['8', 0] } },
};

/**
 * 角色设定图 / 三视图的规范提示词（导出给提示词模板 / 文档 / 外部脚本复用）。
 * 三视图的关键是「sheet + turnaround + 明确的 front/side/back + full body + 白底」，
 * 否则 SDXL 只会按参考图重画一张单幅插画。
 */
export const COMFY_CHAR_SHEET_PROMPT =
  'character design sheet, turnaround, multiple views, front view, side view, back view, full body, ' +
  'standing, white background, official art style, detailed, clean lines, ' +
  // 社区方案补充（comfy.org Character Turnaround Sheet Generator / B 站·circler 教程）：
  // 明确「正交 / 四视图 / 均匀排列 / 同 outfit 同比例」，比只说 multiple views 更容易排出设定稿
  'orthographic, left side view, right side view, neutral pose, evenly spaced in one row, ' +
  'matching proportions and heights, same outfit in every view, preserving identical appearance across all views, ' +
  'no text, no labels';

/** 角色设定图推荐负面词（拒绝把三视图画成「同一姿势重复」或拼贴脏字） */
export const COMFY_CHAR_SHEET_NEGATIVE =
  'duplicate, multiple identical poses, cropped, out of frame, cut off feet, extra limbs, fused limbs, ' +
  'bad perspective, cluttered background, gradient background, scenery, text, logo, watermark, signature, ' +
  'sketchy, messy lines, jpeg artifacts, nsfw, nude, explicit';

/**
 * SDXL 角色设定图 / 三视图（内置，img2img）：
 * LoadImage({{IMAGE}}) → ImageScale(**保持比例**，最长边 {@link COMFY_CHAR_SHEET_LONG_EDGE}) →
 * VAEEncode → KSampler(denoise {{DENOISE}}，推荐 0.45–0.6) → VAEDecode → SaveImage。
 *
 * 与 sdxl-char-img2img 的区别：
 * - 宽高不再用请求的 {{WIDTH}}/{{HEIGHT}} 硬拉伸，而是 {{SCALE_WIDTH}}/{{SCALE_HEIGHT}}（按参考图真实比例算，最长边 1216）；
 * - denoise 走占位符，方便按 0.45 / 0.55 / 0.65 做对比迭代；
 * - 提示词要用 COMFY_CHAR_SHEET_PROMPT（见提示词模板 character-sheet-3view），否则只会重绘单幅插画。
 * 注意：KSampler 的 latent 来自参考图，batch 恒为 1；要一次出 4 张用 sdxl-char-sheet-batch。
 */
const SDXL_CHAR_SHEET_WORKFLOW: Record<string, unknown> = {
  1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{CHECKPOINT}}' } },
  2: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}', clip: ['1', 1] } },
  3: {
    class_type: 'CLIPTextEncode',
    inputs: { text: `${ANIME_NEGATIVE_DEFAULT}, {{NEGATIVE}}`, clip: ['1', 1] },
  },
  4: { class_type: 'LoadImage', inputs: { image: '{{IMAGE}}' } },
  5: {
    class_type: 'ImageScale',
    inputs: {
      image: ['4', 0],
      upscale_method: 'lanczos',
      width: '{{SCALE_WIDTH}}',
      height: '{{SCALE_HEIGHT}}',
      crop: 'disabled',
    },
  },
  6: { class_type: 'VAEEncode', inputs: { pixels: ['5', 0], vae: ['1', 2] } },
  7: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: '{{STEPS}}',
      cfg: '{{CFG}}',
      sampler_name: '{{SAMPLER}}',
      scheduler: '{{SCHEDULER}}',
      denoise: '{{DENOISE}}',
      model: ['1', 0],
      positive: ['2', 0],
      negative: ['3', 0],
      latent_image: ['6', 0],
    },
  },
  8: { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['1', 2] } },
  9: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-char-sheet', images: ['8', 0] } },
};

/**
 * SDXL 角色设定图 · 一次出 4 张（内置，img2img + 角色 LoRA）：
 * 在 sdxl-char-sheet 的基础上加 LoraLoader({{LORA}} / {{LORA_STRENGTH}})，并用
 * RepeatLatentBatch(amount 4) 把参考图 latent 复制 4 份 —— img2img 的 batch 只能这样放大，
 * 4 份 latent 各自加噪，出 4 张可挑的候选取向。
 *
 * LoRA 是「可选增强」：请求带 params.lora 就用指定的，不带则自动取 ComfyUI 第一个可用 LoRA
 * （取值逻辑见 runComfyWorkflow）；本机没有 LoRA 时请改用不带 LoRA 的 sdxl-char-sheet。
 */
const SDXL_CHAR_SHEET_BATCH_WORKFLOW: Record<string, unknown> = {
  1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{CHECKPOINT}}' } },
  2: {
    class_type: 'LoraLoader',
    inputs: {
      lora_name: '{{LORA}}',
      strength_model: '{{LORA_STRENGTH}}',
      strength_clip: '{{LORA_STRENGTH}}',
      model: ['1', 0],
      clip: ['1', 1],
    },
  },
  3: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}', clip: ['2', 1] } },
  4: {
    class_type: 'CLIPTextEncode',
    inputs: { text: `${ANIME_NEGATIVE_DEFAULT}, {{NEGATIVE}}`, clip: ['2', 1] },
  },
  5: { class_type: 'LoadImage', inputs: { image: '{{IMAGE}}' } },
  6: {
    class_type: 'ImageScale',
    inputs: {
      image: ['5', 0],
      upscale_method: 'lanczos',
      width: '{{SCALE_WIDTH}}',
      height: '{{SCALE_HEIGHT}}',
      crop: 'disabled',
    },
  },
  7: { class_type: 'VAEEncode', inputs: { pixels: ['6', 0], vae: ['1', 2] } },
  8: { class_type: 'RepeatLatentBatch', inputs: { samples: ['7', 0], amount: 4 } },
  9: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: '{{STEPS}}',
      cfg: '{{CFG}}',
      sampler_name: '{{SAMPLER}}',
      scheduler: '{{SCHEDULER}}',
      denoise: '{{DENOISE}}',
      model: ['2', 0],
      positive: ['3', 0],
      negative: ['4', 0],
      latent_image: ['8', 0],
    },
  },
  10: { class_type: 'VAEDecode', inputs: { samples: ['9', 0], vae: ['1', 2] } },
  11: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-char-sheet-batch', images: ['10', 0] } },
};

/**
 * 角色复刻（内置，img2img）：官方立绘 → 保持比例缩放到最长边 1216 → VAEEncode →
 * KSampler denoise 0.50 / 26 步 / euler_ancestral / CFG 6.5 → VAEDecode → SaveImage。
 * 用途：以参考图为主、只做轻微重绘，高保真复刻官方立绘（denoise 0.45–0.55）。
 */
const SDXL_CHAR_REPRO_WORKFLOW: Record<string, unknown> = {
  1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{CHECKPOINT}}' } },
  2: { class_type: 'LoadImage', inputs: { image: '{{IMAGE}}' } },
  3: {
    class_type: 'ImageScale',
    inputs: {
      image: ['2', 0],
      upscale_method: 'lanczos',
      width: '{{SCALE_WIDTH}}',
      height: '{{SCALE_HEIGHT}}',
      crop: 'disabled',
    },
  },
  4: { class_type: 'VAEEncode', inputs: { pixels: ['3', 0], vae: ['1', 2] } },
  5: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}', clip: ['1', 1] } },
  6: {
    class_type: 'CLIPTextEncode',
    inputs: { text: `${ANIME_NEGATIVE_DEFAULT}, {{NEGATIVE}}`, clip: ['1', 1] },
  },
  7: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: 26,
      cfg: 6.5,
      sampler_name: 'euler_ancestral',
      scheduler: 'normal',
      denoise: 0.5,
      model: ['1', 0],
      positive: ['5', 0],
      negative: ['6', 0],
      latent_image: ['4', 0],
    },
  },
  8: { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['1', 2] } },
  9: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-char-repro', images: ['8', 0] } },
};

/**
 * 保留角色换场景（内置，img2img）：同复刻链路，denoise 0.62 让模型重排背景/光照但保留角色特征。
 * >0.70 角色服装/面部逐渐失真；<0.55 背景几乎不变。
 */
const SDXL_CHAR_SCENE_WORKFLOW: Record<string, unknown> = {
  ...SDXL_CHAR_REPRO_WORKFLOW,
  7: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: 26,
      cfg: 6.5,
      sampler_name: 'euler_ancestral',
      scheduler: 'normal',
      denoise: 0.62,
      model: ['1', 0],
      positive: ['5', 0],
      negative: ['6', 0],
      latent_image: ['4', 0],
    },
  },
  9: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-char-scene', images: ['8', 0] } },
};

/**
 * 背景重绘（内置，inpaint）：角色图 + 背景 mask → VAEEncodeForInpaint(grow_mask_by 6) →
 * KSampler denoise 1.0 / 26 步 / CFG 6.5 → VAEDecode → SaveImage。
 * mask 白 = 要重绘的区域（背景），黑 = 保留角色；可用 scripts/make-bg-mask.mjs 从黑底角色图生成。
 */
const SDXL_BG_INPAINT_WORKFLOW: Record<string, unknown> = {
  1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{CHECKPOINT}}' } },
  2: { class_type: 'LoadImage', inputs: { image: '{{IMAGE}}' } },
  3: { class_type: 'LoadImageMask', inputs: { image: '{{MASK}}', channel: 'red' } },
  4: {
    class_type: 'VAEEncodeForInpaint',
    inputs: { pixels: ['2', 0], vae: ['1', 2], mask: ['3', 0], grow_mask_by: 6 },
  },
  5: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}', clip: ['1', 1] } },
  6: {
    class_type: 'CLIPTextEncode',
    inputs: { text: `${ANIME_NEGATIVE_DEFAULT}, {{NEGATIVE}}`, clip: ['1', 1] },
  },
  7: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: 26,
      cfg: 6.5,
      sampler_name: 'euler_ancestral',
      scheduler: 'normal',
      denoise: 1,
      model: ['1', 0],
      positive: ['5', 0],
      negative: ['6', 0],
      latent_image: ['4', 0],
    },
  },
  8: { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['1', 2] } },
  9: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-bg-inpaint', images: ['8', 0] } },
};

/** 社区「多视图 / 设定图」LoRA 的默认文件名（下载后放到 ComfyUI/models/loras 并改成这个名字） */
export const COMFY_CHAR_SHEET_CHARTURN_LORA = 'il-xl-charturn-multiview.safetensors';

/**
 * SDXL 角色设定图 · 社区四视图 LoRA（示例，t2i）：
 * 参考社区工作流（comfy.org「Character Turnaround Sheet Generator」+ HF 多视图 LoRA + B 站/circler 教程）：
 * 用「多视图/设定图 LoRA」把一次生成引导成「一张图里 4 个视图（含背面）」，
 * 比「一张插画 img2img 硬拉三视图」稳得多（本机 CPU 实测能出背面视图）。
 * charturn 权重 0.85–0.95；角色 LoRA {{LORA}} 0.5–0.7 负责身份一致。
 */
const SDXL_CHAR_SHEET_CHARTURN_WORKFLOW: Record<string, unknown> = {
  1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{CHECKPOINT}}' } },
  2: {
    class_type: 'LoraLoader',
    inputs: {
      lora_name: COMFY_CHAR_SHEET_CHARTURN_LORA,
      strength_model: 0.9,
      strength_clip: 0.9,
      model: ['1', 0],
      clip: ['1', 1],
    },
  },
  3: {
    class_type: 'LoraLoader',
    inputs: {
      lora_name: '{{LORA}}',
      strength_model: '{{LORA_STRENGTH}}',
      strength_clip: '{{LORA_STRENGTH}}',
      model: ['2', 0],
      clip: ['2', 1],
    },
  },
  4: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}', clip: ['3', 1] } },
  5: {
    class_type: 'CLIPTextEncode',
    inputs: { text: `${ANIME_NEGATIVE_DEFAULT}, {{NEGATIVE}}`, clip: ['3', 1] },
  },
  6: {
    class_type: 'EmptyLatentImage',
    inputs: { width: '{{WIDTH}}', height: '{{HEIGHT}}', batch_size: 1 },
  },
  7: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: '{{STEPS}}',
      cfg: '{{CFG}}',
      sampler_name: '{{SAMPLER}}',
      scheduler: '{{SCHEDULER}}',
      denoise: 1,
      model: ['3', 0],
      positive: ['4', 0],
      negative: ['5', 0],
      latent_image: ['6', 0],
    },
  },
  8: { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['1', 2] } },
  9: {
    class_type: 'SaveImage',
    inputs: { filename_prefix: 'starnest-char-sheet-charturn', images: ['8', 0] },
  },
};

/**
 * SDXL 扩图（内置，outpaint）：社区常用「ImagePadForOutpaint + VAEEncodeForInpaint」核心节点方案。
 * 参考图左右各扩 256（832×1216 → 1344×1216），denoise 0.85 让模型补出新区域；
 * 解码用 VAEDecodeTiled 降低大图显存峰值。
 */
const SDXL_OUTPAINT_WORKFLOW: Record<string, unknown> = {
  1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{CHECKPOINT}}' } },
  2: { class_type: 'LoadImage', inputs: { image: '{{IMAGE}}' } },
  3: {
    class_type: 'ImagePadForOutpaint',
    inputs: { image: ['2', 0], left: 256, top: 0, right: 256, bottom: 0, feathering: 40 },
  },
  4: {
    class_type: 'VAEEncodeForInpaint',
    inputs: { pixels: ['3', 0], vae: ['1', 2], mask: ['3', 1], grow_mask_by: 24 },
  },
  5: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}', clip: ['1', 1] } },
  6: {
    class_type: 'CLIPTextEncode',
    inputs: { text: `${ANIME_NEGATIVE_DEFAULT}, {{NEGATIVE}}`, clip: ['1', 1] },
  },
  7: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: 30,
      cfg: 6.5,
      sampler_name: 'euler_ancestral',
      scheduler: 'normal',
      denoise: 0.85,
      model: ['1', 0],
      positive: ['5', 0],
      negative: ['6', 0],
      latent_image: ['4', 0],
    },
  },
  8: {
    class_type: 'VAEDecodeTiled',
    inputs: { samples: ['7', 0], vae: ['1', 2], tile_size: 512, overlap: 64, temporal_size: 8, temporal_overlap: 4 },
  },
  9: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-outpaint', images: ['8', 0] } },
};

/**
 * Wan2.2 TI2V-5B 文生视频（内置）：R9700 32G 已下载全部权重，显存占用约 12–16GB。
 * UNETLoader(wan2.2_ti2v_5B_fp16) + CLIPLoader(umt5，type=wan) + VAELoader(wan2.2_vae)
 * → ModelSamplingSD3(shift 8) → CLIPTextEncode×2 → Wan22ImageToVideoLatent → KSampler → VAEDecode → CreateVideo → SaveVideo
 */
const WAN22_5B_T2V_WORKFLOW: Record<string, unknown> = {
  1: {
    class_type: 'UNETLoader',
    inputs: { unet_name: 'wan2.2_ti2v_5B_fp16.safetensors', weight_dtype: 'default' },
  },
  2: {
    class_type: 'CLIPLoader',
    inputs: { clip_name: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', type: 'wan', device: 'default' },
  },
  3: { class_type: 'VAELoader', inputs: { vae_name: 'wan2.2_vae.safetensors' } },
  4: { class_type: 'ModelSamplingSD3', inputs: { model: ['1', 0], shift: 8 } },
  5: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}', clip: ['2', 0] } },
  6: {
    class_type: 'CLIPTextEncode',
    inputs: { text: '{{NEGATIVE}}', clip: ['2', 0] },
  },
  7: {
    class_type: 'Wan22ImageToVideoLatent',
    inputs: { vae: ['3', 0], width: '{{WIDTH}}', height: '{{HEIGHT}}', length: '{{FRAMES}}', batch_size: 1 },
  },
  8: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: '{{STEPS}}',
      cfg: '{{CFG}}',
      sampler_name: '{{SAMPLER}}',
      scheduler: '{{SCHEDULER}}',
      denoise: 1,
      model: ['4', 0],
      positive: ['5', 0],
      negative: ['6', 0],
      latent_image: ['7', 0],
    },
  },
  9: { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
  10: { class_type: 'CreateVideo', inputs: { images: ['9', 0], fps: '{{FPS}}' } },
  11: {
    class_type: 'SaveVideo',
    inputs: { video: ['10', 0], filename_prefix: 'starnest-wan22-t2v', format: 'mp4', codec: 'h264' },
  },
};

/**
 * Wan2.2 TI2V-5B 图生视频（内置）：同一套权重 + start_image；
 * 官方推荐 1280×704 起（5B 对 720p 优化），本机显存 32G 可用 832×480 更快。
 */
const WAN22_5B_I2V_WORKFLOW: Record<string, unknown> = {
  ...WAN22_5B_T2V_WORKFLOW,
  0: { class_type: 'LoadImage', inputs: { image: '{{IMAGE}}' } },
  12: {
    class_type: 'ImageScale',
    inputs: {
      image: ['0', 0],
      upscale_method: 'lanczos',
      width: 832,
      height: 480,
      crop: 'center',
    },
  },
  7: {
    class_type: 'Wan22ImageToVideoLatent',
    inputs: {
      vae: ['3', 0],
      width: 832,
      height: 480,
      length: '{{FRAMES}}',
      batch_size: 1,
      start_image: ['12', 0],
    },
  },
  9: {
    class_type: 'VAEDecodeTiled',
    inputs: { samples: ['8', 0], vae: ['3', 0], tile_size: 512, overlap: 64, temporal_size: 8, temporal_overlap: 4 },
  },
  11: {
    class_type: 'SaveVideo',
    inputs: { video: ['10', 0], filename_prefix: 'starnest-wan22-i2v', format: 'mp4', codec: 'h264' },
  },
};

/**
 * SDXL 超分放大（内置，ESRGAN）：4x-UltraSharp 先 4 倍分块放大，再缩到 2 倍输出。
 * 社区标准做法：UpscaleModelLoader → ImageUpscaleWithModel → ImageScaleBy(0.5) → SaveImage，
 * 既保留放大纹理又避免 4 倍尺寸带来的超大图（3328×4864 → 1664×2432）。
 */
const SDXL_UPSCALE_WORKFLOW: Record<string, unknown> = {
  1: { class_type: 'LoadImage', inputs: { image: '{{IMAGE}}' } },
  2: {
    class_type: 'UpscaleModelLoader',
    inputs: { model_name: '4x-UltraSharp.safetensors' },
  },
  3: {
    class_type: 'ImageUpscaleWithModel',
    inputs: { upscale_model: ['2', 0], image: ['1', 0] },
  },
  4: {
    class_type: 'ImageScaleBy',
    inputs: { image: ['3', 0], upscale_method: 'lanczos', scale_by: 0.5 },
  },
  5: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-upscale', images: ['4', 0] } },
};

/**
 * SDXL ControlNet Union（内置）：用一张控制图（姿态骨架 / 深度 / Canny / 线稿）约束构图。
 * ControlNetLoader(controlnet-union-sdxl-1.0) → ControlNetApplyAdvanced(strength 0.8) → KSampler。
 * 用途：同一角色保持固定姿势/构图、参考图转线稿上色、三视图按骨架生成。
 */
const SDXL_CONTROLNET_WORKFLOW: Record<string, unknown> = {
  1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{CHECKPOINT}}' } },
  2: { class_type: 'LoadImage', inputs: { image: '{{IMAGE}}' } },
  3: {
    class_type: 'ControlNetLoader',
    inputs: { control_net_name: 'controlnet-union-sdxl-1.0.safetensors' },
  },
  3.5: {
    class_type: 'SetUnionControlNetType',
    inputs: { control_net: ['3', 0], type: 'auto' },
  },
  4: { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}', clip: ['1', 1] } },
  5: {
    class_type: 'CLIPTextEncode',
    inputs: { text: `${ANIME_NEGATIVE_DEFAULT}, {{NEGATIVE}}`, clip: ['1', 1] },
  },
  6: {
    class_type: 'ControlNetApplyAdvanced',
    inputs: {
      positive: ['4', 0],
      negative: ['5', 0],
      control_net: ['3.5', 0],
      image: ['2', 0],
      strength: 0.8,
      start_percent: 0,
      end_percent: 1,
    },
  },
  7: {
    class_type: 'EmptyLatentImage',
    inputs: { width: '{{WIDTH}}', height: '{{HEIGHT}}', batch_size: '{{BATCH}}' },
  },
  8: {
    class_type: 'KSampler',
    inputs: {
      seed: '{{SEED}}',
      steps: '{{STEPS}}',
      cfg: '{{CFG}}',
      sampler_name: '{{SAMPLER}}',
      scheduler: '{{SCHEDULER}}',
      denoise: 1,
      model: ['1', 0],
      positive: ['6', 0],
      negative: ['6', 1],
      latent_image: ['7', 0],
    },
  },
  9: { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['1', 2] } },
  10: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-controlnet', images: ['9', 0] } },
};

/** 线稿/边缘上色：与 union 同结构，但 type 固定为 canny/lineart 系列，strength 提到 0.85。 */
const SDXL_CONTROLNET_LINEART_WORKFLOW: Record<string, unknown> = {
  ...SDXL_CONTROLNET_WORKFLOW,
  3.5: {
    class_type: 'SetUnionControlNetType',
    inputs: { control_net: ['3', 0], type: 'canny/lineart/anime_lineart/mlsd' },
  },
  6: {
    class_type: 'ControlNetApplyAdvanced',
    inputs: {
      positive: ['4', 0],
      negative: ['5', 0],
      control_net: ['3.5', 0],
      image: ['2', 0],
      strength: 0.85,
      start_percent: 0,
      end_percent: 1,
    },
  },
  10: { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-controlnet-lineart', images: ['9', 0] } },
};

/** 内置模板表：顺序即 /api/media/comfy/templates 的展示顺序 */
const BUILTIN_TEMPLATES: BuiltinTemplate[] = [
  {
    id: 'sdxl-t2i',
    name: 'SDXL 文生图（内置）',
    kind: 'image',
    description:
      'CheckpointLoaderSimple → CLIPTextEncode×2 → EmptyLatentImage → KSampler → VAEDecode → SaveImage。' +
      '默认 checkpoint 取 ComfyUI 检测到的第一个；所有图像占位符齐全，适合作为改模板的起点。',
    workflow: SDXL_T2I_WORKFLOW,
    tags: ['sdxl', '文生图', '通用', '入门'],
    recommended: {
      vramGb: 8,
      params: { width: 1024, height: 1024, steps: 28, cfg: 7, batch: 2 },
      note: 'SDXL 1024² 约 8GB 显存；32G 显存可把 batch 提到 4（显存富余时更划算）。',
    },
  },
  {
    id: 'sdxl-img2img',
    name: 'SDXL 图生图 / 参考图重绘（内置）',
    kind: 'image',
    description:
      '与 sdxl-t2i 相同，但 latent 来自参考图：LoadImage → ImageScale(缩放到目标宽高) → VAEEncode，' +
      'KSampler.denoise 由请求里的参考图强度（strength，默认 0.6）控制。',
    workflow: SDXL_IMG2IMG_WORKFLOW,
    tags: ['sdxl', '图生图', '参考图'],
    recommended: {
      vramGb: 10,
      params: { width: 1024, height: 1024, steps: 28, cfg: 7, strength: 0.6 },
      note: 'strength 0.4–0.7：越大越偏离原图；32G 显存同样可 batch 2–4。',
    },
  },
  {
    id: 'flux-t2i',
    name: 'FLUX.1 dev 文生图（内置示例）',
    kind: 'image',
    description:
      'UNETLoader + DualCLIPLoader + CLIPTextEncodeFlux + EmptySD3LatentImage + KSampler → VAEDecode → SaveImage。' +
      'FLUX 不需要负面提示词；模型文件名需按本机放置的 FLUX 文件修改（unet_name / clip_name / vae_name）。',
    workflow: FLUX_T2I_WORKFLOW,
    tags: ['flux', '文生图', '高质量'],
    recommended: {
      vramGb: 22,
      params: { width: 1024, height: 1024, steps: 20, cfg: 1, batch: 1 },
      note: 'fp8 权重约 20–22GB；guidance 固定 3.5、cfg=1；32G 显存 1024² 可跑，batch 保持 1。',
    },
  },
  {
    id: 'wan-t2v',
    name: 'Wan2.2 文生视频（内置示例）',
    kind: 'video',
    description:
      'Wan2.2 14B t2v 双模型示例：高噪声/低噪声 UNETLoader + ModelSamplingSD3 + EmptyHunyuanLatentVideo → ' +
      'KSamplerAdvanced×2（{{STEPS_HALF}} 分界）→ VAEDecode → CreateVideo → SaveVideo(mp4)。' +
      '节点名 / 模型文件名 / sampler 需按本机 ComfyUI 与模型替换；Wan2.1 单模型结构见示例库 wan21-t2v。',
    workflow: WAN22_T2V_WORKFLOW,
    tags: ['wan', 'wan2.2', '视频', 't2v'],
    recommended: {
      vramGb: 32,
      params: { width: 832, height: 480, duration: 5, fps: 16, steps: 20, cfg: 5 },
      note: 'Wan2.2 14B fp8 双模型约 28–30GB；480p / 81 帧起步，720p 需加大 Windows 页面文件。',
    },
  },
  {
    id: 'sdxl-anime',
    name: 'SDXL 动漫插画（内置）',
    kind: 'image',
    description:
      '面向二次元插画的 SDXL 文生图：CFG 6.5 / 28 步 / euler_ancestral，负面提示词内置质量词与安全词' +
      '（worst quality、bad anatomy、nsfw 等，用户 negative 会追加）。默认竖版 832×1216，适合角色插画与立绘。',
    workflow: SDXL_ANIME_WORKFLOW,
    tags: ['sdxl', '动漫', '插画', '二次元', '推荐'],
    recommended: {
      vramGb: 8,
      params: { width: 832, height: 1216, steps: 28, cfg: 6.5, batch: 2 },
      note: '动漫插画推荐：832×1216 / 28 步 / CFG 6.5 / euler_ancestral；32G 显存可 batch 4。',
    },
  },
  {
    id: 'sdxl-char-img2img',
    name: 'SDXL 角色立绘 img2img（内置）',
    kind: 'image',
    description:
      '角色立绘重绘：参考图 → ImageScale 到目标尺寸 → VAEEncode → KSampler denoise 0.55 / CFG 6.5 / 28 步 / ' +
      'euler_ancestral，带动漫负面质量词。适合已有立绘/草图的重绘、换风格、补细节（如「少女前线 95 式」同人立绘）。',
    workflow: SDXL_CHAR_IMG2IMG_WORKFLOW,
    tags: ['sdxl', '图生图', '角色立绘', '动漫'],
    recommended: {
      vramGb: 10,
      params: { width: 832, height: 1216, steps: 28, cfg: 6.5, denoise: 0.55 },
      note: 'denoise 0.55：保留参考图特征又重绘细节；参考图长边建议 ≤2048。',
    },
  },
  {
    id: 'sdxl-char-sheet',
    name: 'SDXL 角色设定图 / 三视图（内置）',
    kind: 'image',
    description:
      '从一张角色插画出发出「角色设定图（character sheet / turnaround）」：LoadImage({{IMAGE}}) → ' +
      'ImageScale（保持比例，最长边 1216，宽高由 {{SCALE_WIDTH}}/{{SCALE_HEIGHT}} 按参考图真实尺寸算）→ VAEEncode → ' +
      'KSampler(denoise {{DENOISE}}，推荐 0.45–0.6) → VAEDecode → SaveImage。' +
      `提示词必须带上设定图关键词：${COMFY_CHAR_SHEET_PROMPT}（用提示词模板 character-sheet-3view 一键套）。` +
      '不要用 {{WIDTH}}/{{HEIGHT}} 硬拉：参考图比例被改变后三视图会变形。',
    workflow: SDXL_CHAR_SHEET_WORKFLOW,
    tags: ['sdxl', '图生图', '角色设定图', '三视图', 'character sheet'],
    recommended: {
      vramGb: 10,
      params: {
        width: 832,
        height: 1216,
        steps: 12,
        cfg: 6.5,
        sampler: 'euler_ancestral',
        denoise: 0.55,
        batch: 1,
        timeoutSec: 900,
      },
      note:
        'CPU 出图：1216 长边 / 12 步 / euler_ancestral / denoise 0.55（0.45 保形、0.65 更敢重排但易丢特征）；' +
        '输出尺寸跟随参考图比例（最长边 1216），width/height 只在没有参考图时兜底。',
    },
  },
  {
    id: 'sdxl-char-sheet-batch',
    name: 'SDXL 角色设定图 · 一次 4 张（内置，带角色 LoRA）',
    kind: 'image',
    description:
      '与 sdxl-char-sheet 同一条链，额外加 LoraLoader({{LORA}} / {{LORA_STRENGTH}}，权重建议 0.6–0.8) 提升角色一致性，' +
      '并用 RepeatLatentBatch(amount 4) 把参考图 latent 复制 4 份，一次提交产出 4 张可挑选的设定图（img2img 的 batch 只能这样放大）。' +
      '不带 params.lora 时自动取 ComfyUI 第一个可用 LoRA；本机没有 LoRA 请改用 sdxl-char-sheet。',
    workflow: SDXL_CHAR_SHEET_BATCH_WORKFLOW,
    tags: ['sdxl', '图生图', '角色设定图', '三视图', 'LoRA', '批量'],
    recommended: {
      vramGb: 12,
      params: {
        width: 832,
        height: 1216,
        steps: 12,
        cfg: 6.5,
        sampler: 'euler_ancestral',
        denoise: 0.55,
        loraStrength: 0.7,
        timeoutSec: 1800,
      },
      note:
        'CPU 出图 4 张 ≈ 单张耗时 ×4（1216 长边 / 12 步约 5–10 分钟/张），务必把 timeoutSec 调到 1800 以上；' +
        'LoRA 权重 0.6–0.8，太高会把参考图特征「拉回」训练集姿势、三视图更难排。',
    },
  },
  {
    id: 'sdxl-anime-lora',
    name: 'SDXL 动漫 + 角色 LoRA（内置）',
    kind: 'image',
    description:
      'CheckpointLoaderSimple → LoraLoader({{LORA}}，strength {{LORA_STRENGTH}}，默认 0.8) → CLIPTextEncode×2 → ' +
      'EmptyLatentImage → KSampler → VAEDecode → SaveImage。用于「少女前线 95 式」等角色一致性增强；' +
      '触发词写在 prompt 里（GF2 SDXL LoRA 为 `QBZ95`），LoRA 文件名用 params.lora 或 {{LORA}} 注入。' +
      '**有官方立绘/参考图时优先改用 img2img（sdxl-char-img2img / sdxl-char-sheet），denoise 0.50–0.60 可高保真还原角色。**',
    workflow: SDXL_ANIME_LORA_WORKFLOW,
    tags: ['sdxl', '动漫', 'LoRA', '角色一致性', '少女前线'],
    recommended: {
      vramGb: 16,
      params: { width: 832, height: 1216, steps: 12, cfg: 7, batch: 1 },
      note:
        'LoRA 角色一致性：832×1216 / 12 步 / CFG 7；权重默认 0.8（0.6/0.8/1.0 实测 0.6 最稳）；' +
        '有参考图时优先 img2img，denoise 0.50–0.60 可高保真还原官方立绘（金瞳/头花/发箍/白裙蓝结）。',
    },
  },
  {
    id: 'sdxl-char-expression',
    name: 'SDXL 角色表情差分（内置，一次 4 格）',
    kind: 'image',
    description:
      '社区 A 类轻量路线：CheckpointLoaderSimple → LoraLoader(角色 LoRA 0.6–0.7) → CLIPTextEncode×2 → ' +
      'EmptyLatentImage(横版 1216×832，**batch 固定 4**) → KSampler → VAEDecode → SaveImage。' +
      '一次出 4 张同一角色的不同表情/角度，适合做表情差分表、立绘表情素材；不需要额外模型（animagine + 现有角色 LoRA）。',
    workflow: SDXL_CHAR_EXPRESSION_WORKFLOW,
    tags: ['sdxl', '角色', '表情差分', 'LoRA', '设定图'],
    recommended: {
      vramGb: 14,
      params: { width: 1216, height: 832, steps: 12, cfg: 7, batch: 4, sampler: 'euler_ancestral', timeoutSec: 900 },
      note:
        '横版 1216×832 / 12 步 / CFG 7 / 一次 4 张；提示词写表情网格（smile / blush / angry / surprised …）；' +
        'LoRA 权重 0.6–0.7 最稳，>0.8 会压制表情多样性。',
    },
  },
  {
    id: 'sdxl-char-repro',
    name: 'SDXL 角色复刻 · 官方立绘高保真（内置，img2img）',
    kind: 'image',
    description:
      '角色复刻 img2img：LoadImage({{IMAGE}}) → ImageScale（保持比例，最长边 1216）→ VAEEncode → ' +
      'KSampler(**denoise 0.50 / 26 步 / euler_ancestral / CFG 6.5**) → VAEDecode → SaveImage。' +
      '把官方立绘作为参考图，denoise 0.45–0.55 只做轻微重绘，保留服装/瞳色/发饰/姿势；' +
      '适合「少女前线 95 式」等需要高保真复刻的角色。',
    workflow: SDXL_CHAR_REPRO_WORKFLOW,
    tags: ['sdxl', '图生图', '角色复刻', '官方立绘', '高保真'],
    recommended: {
      vramGb: 12,
      params: {
        width: 832,
        height: 1216,
        steps: 26,
        cfg: 6.5,
        sampler: 'euler_ancestral',
        denoise: 0.5,
        timeoutSec: 900,
      },
      note: '参考图放官方立绘；denoise 0.45–0.55（0.50 最稳），>0.60 细节开始漂移；输出尺寸跟随参考图比例（最长边 1216）。',
    },
  },
  {
    id: 'sdxl-char-scene',
    name: 'SDXL 保留角色换场景（内置，img2img）',
    kind: 'image',
    description:
      '保留角色换场景：与 sdxl-char-repro 同结构，KSampler **denoise 0.62 / 26 步 / euler_ancestral / CFG 6.5**。' +
      '用角色参考图 + 场景提示词（如雪夜街道、樱花庭院）重排背景与光照，同时尽量保留角色面部/服装特征；' +
      '>0.70 角色逐渐失真。',
    workflow: SDXL_CHAR_SCENE_WORKFLOW,
    tags: ['sdxl', '图生图', '换场景', '角色一致性'],
    recommended: {
      vramGb: 12,
      params: {
        width: 832,
        height: 1216,
        steps: 26,
        cfg: 6.5,
        sampler: 'euler_ancestral',
        denoise: 0.62,
        timeoutSec: 900,
      },
      note: 'denoise 0.60–0.65 换场景；0.55 背景变化小，>0.70 角色服装/面部会失真。',
    },
  },
  {
    id: 'sdxl-bg-inpaint',
    name: 'SDXL 背景重绘（内置，inpaint）',
    kind: 'image',
    description:
      '先出角色再换背景：LoadImage(角色图) → LoadImageMask(背景 mask) → VAEEncodeForInpaint(grow_mask_by 6) → ' +
      'KSampler(**denoise 1.0 / 26 步 / euler_ancestral / CFG 6.5**) → VAEDecode → SaveImage。' +
      'mask 白色 = 要重绘的背景，黑色 = 保留的角色；可用 scripts/make-bg-mask.mjs 从黑底角色图一键生成 mask。',
    workflow: SDXL_BG_INPAINT_WORKFLOW,
    tags: ['sdxl', 'inpaint', '背景重绘', '换背景'],
    recommended: {
      vramGb: 10,
      params: { width: 832, height: 1216, steps: 26, cfg: 6.5, sampler: 'euler_ancestral', timeoutSec: 900 },
      note: 'mask 白=重绘背景、黑=保留角色；grow_mask_by 6 避免边缘漏色；prompt 只写新背景（不要重复角色外观）。',
    },
  },
  {
    id: 'wan22-5b-t2v',
    name: 'Wan2.2 TI2V-5B 文生视频（内置，本机已装权重）',
    kind: 'video',
    description:
      '本地视频生成：UNETLoader(wan2.2_ti2v_5B_fp16) + CLIPLoader(umt5) + VAELoader(wan2.2_vae) → ModelSamplingSD3(shift 8) → ' +
      'Wan22ImageToVideoLatent → KSampler → VAEDecode → CreateVideo(16fps) → SaveVideo(mp4)。' +
      'R9700 32G 实测可用；480p 起步最快，1280×704 画质更好但更慢。',
    workflow: WAN22_5B_T2V_WORKFLOW,
    tags: ['wan2.2', '视频', '文生视频', '5B', '本地视频'],
    recommended: {
      vramGb: 16,
      params: { width: 832, height: 480, duration: 3, fps: 16, steps: 20, cfg: 5, timeoutSec: 1800 },
      note: '5B fp16 约 10GB 权重；480p/3 秒起步（约 49 帧），显存约 12–16GB。',
    },
  },
  {
    id: 'wan22-5b-i2v',
    name: 'Wan2.2 TI2V-5B 图生视频（内置）',
    kind: 'video',
    description:
      '图生视频：参考图 → ImageScale(832×480, center crop) → Wan22ImageToVideoLatent(start_image) → KSampler → VAEDecodeTiled → CreateVideo → SaveVideo。' +
      '默认用 832×480 + 分块解码（本机实测稳定的安全档）；素材包立绘/上一张出图都可以直接動起来。' +
      '⚠️ 官方 1280×704 画质更好，但显存/内存峰值高，本机曾在 ROCm 下崩溃——跑之前请停掉其它引擎、确认空闲内存充足。',
    workflow: WAN22_5B_I2V_WORKFLOW,
    tags: ['wan2.2', '视频', '图生视频', '5B', 'i2v'],
    recommended: {
      vramGb: 16,
      params: { width: 832, height: 480, duration: 3, fps: 16, steps: 20, cfg: 5, timeoutSec: 1800 },
      note: '安全档：832×480/3 秒 + VAEDecodeTiled（约 12–16GB 显存）。1280×704 需手动调 width/height，且必须先停其它引擎、保证空闲内存 ≥12GB，否则可能崩溃并影响远程控制。',
    },
  },
  {
    id: 'sdxl-upscale',
    name: 'SDXL 超分放大（内置，4x-UltraSharp）',
    kind: 'image',
    description:
      '社区标准超分链路：LoadImage → UpscaleModelLoader(4x-UltraSharp) → ImageUpscaleWithModel（内部分块）→ ImageScaleBy ×0.5 → SaveImage。' +
      '输入 832×1216 输出约 1664×2432；也可直接放大已有出图/截图。模型 64MB（CC BY-NC-SA 4.0，仅个人非商用）。',
    workflow: SDXL_UPSCALE_WORKFLOW,
    tags: ['sdxl', '超分', '放大', 'ESRGAN', '4x-UltraSharp'],
    recommended: {
      vramGb: 6,
      params: { width: 832, height: 1216, steps: 1, cfg: 1, timeoutSec: 600 },
      note: '只需参考图；4 倍分块推理，再 ×0.5 输出 2 倍尺寸；显存约 4–6GB。',
    },
  },
  {
    id: 'sdxl-controlnet-union',
    name: 'SDXL ControlNet Union 姿态/深度控制（内置）',
    kind: 'image',
    description:
      '用一张控制图约束构图：LoadImage（骨架/深度/Canny/线稿）→ ControlNetLoader(controlnet-union-sdxl-1.0) → ' +
      'ControlNetApplyAdvanced(strength 0.8) → KSampler → VAEDecode。适合同一角色固定姿势、参考线稿上色、按骨架出三视图。' +
      '模型 2.4GB（Apache-2.0）。',
    workflow: SDXL_CONTROLNET_WORKFLOW,
    tags: ['sdxl', 'ControlNet', '姿态', '深度', '线稿', 'union'],
    recommended: {
      vramGb: 12,
      params: { width: 832, height: 1216, steps: 28, cfg: 6.5, sampler: 'euler_ancestral', timeoutSec: 900 },
      note: '控制图放「参考图」位置；strength 0.6–0.9（0.8 默认）；控制图与目标尺寸比例一致效果最好。',
    },
  },
  {
    id: 'sdxl-controlnet-lineart',
    name: 'SDXL ControlNet 线稿/边缘上色（内置）',
    kind: 'image',
    description:
      '把参考图当线稿/边缘控制（canny/lineart/anime_lineart/mlsd 类型，strength 0.85）：官方立绘 → 同构图同姿势的新插画/换风格/换服装。' +
      '用 ControlNet Union 的 lineart 模式，控制力强于普通 img2img，且不依赖 denoise 保留细节。',
    workflow: SDXL_CONTROLNET_LINEART_WORKFLOW,
    tags: ['sdxl', 'ControlNet', '线稿', '边缘', '上色', '角色一致性'],
    recommended: {
      vramGb: 12,
      params: { width: 832, height: 1216, steps: 28, cfg: 6.5, sampler: 'euler_ancestral', timeoutSec: 900 },
      note: '控制图（线稿/边缘图）放参考图位置；strength 0.75–0.95；适合同一角色换风格/换服装。',
    },
  },
  {
    id: 'sdxl-outpaint',
    name: 'SDXL 扩图 / 横竖幅补全（内置，outpaint）',
    kind: 'image',
    description:
      '社区常用核心节点扩图方案：LoadImage → ImagePadForOutpaint（左右各 256、feathering 40）→ VAEEncodeForInpaint（grow_mask_by 24）→ ' +
      'KSampler denoise 0.85 → VAEDecodeTiled。适合把半身/竖图补成横图、扩背景；提示词写「扩展后的画面内容」，不要重复角色外观。',
    workflow: SDXL_OUTPAINT_WORKFLOW,
    tags: ['sdxl', '扩图', 'outpaint', '背景扩展'],
    recommended: {
      vramGb: 14,
      params: { width: 832, height: 1216, steps: 30, cfg: 6.5, sampler: 'euler_ancestral', timeoutSec: 600 },
      note: '扩图：左右各 +256，denoise 0.85；feathering 40 / grow_mask_by 24；大图解码用 VAEDecodeTiled。',
    },
  },
  {
    id: 'sdxl-anime-hires',
    name: 'SDXL 动漫插画 + HiresFix（内置，两段式高清）',
    kind: 'image',
    description:
      '社区常用的两段式高清出图：首段 28 步出 832×1216 → LatentUpscaleBy ×1.5 → 第二段 KSampler（20 步 / denoise 0.45）细化。' +
      '比普通文生图多 1.6–2 倍显存与时间，适合最终成图；8–16G 显存建议降低首段分辨率。',
    workflow: SDXL_ANIME_HIRES_WORKFLOW,
    tags: ['sdxl', '动漫', 'HiresFix', '高清', '两段式'],
    recommended: {
      vramGb: 16,
      params: { width: 832, height: 1216, steps: 28, cfg: 6.5, batch: 1, timeoutSec: 600 },
      note: 'HiresFix：首段 832×1216/28 步 + 1.5 倍 latent 放大 + denoise 0.45 二段细化；GPU 约 20–40s。',
    },
  },
];

/** 内置示例库（PUT 模板时可 `from: "example:<id>"` 导入；用户文件放 data/comfy-examples/） */
interface ComfyExampleTemplate {
  id: string;
  name: string;
  kind: ComfyKind;
  description: string;
  tags: string[];
  recommended: ComfyTemplateRecommendation;
  workflow: Record<string, unknown>;
}

const BUILTIN_EXAMPLES: ComfyExampleTemplate[] = [
  {
    id: 'wan21-t2v',
    name: 'Wan2.1 单模型文生视频（示例）',
    kind: 'video',
    description:
      'Wan2.1 14B 单模型 t2v：UNETLoader + CLIPLoader + VAELoader + ModelSamplingSD3 + EmptyHunyuanLatentVideo → ' +
      'KSampler → VAEDecode → CreateVideo → SaveVideo(mp4)。ZLUDA / 显存紧张时比 Wan2.2 双模型更容易跑。',
    tags: ['wan', 'wan2.1', '视频', '单模型'],
    recommended: {
      vramGb: 24,
      params: { width: 832, height: 480, duration: 5, fps: 16, steps: 20, cfg: 5 },
      note: '14B fp8 单模型约 18–22GB；480p 起步，模型文件名按本机实际文件改。',
    },
    workflow: WAN21_T2V_WORKFLOW,
  },
  {
    id: 'sdxl-t2i-1024',
    name: 'SDXL 1024² 文生图（32G 推荐参数）',
    kind: 'image',
    description: '与内置 sdxl-t2i 相同的结构，按 32GB 显存给出 1024²、batch 4、28 步的推荐参数，导入后即可直接用。',
    tags: ['sdxl', '文生图', '32G推荐'],
    recommended: {
      vramGb: 8,
      params: { width: 1024, height: 1024, steps: 28, cfg: 7, batch: 4 },
      note: '32G 显存推荐参数：1024² / 28 步 / CFG 7 / batch 4。',
    },
    workflow: SDXL_T2I_WORKFLOW,
  },
  {
    id: 'flux-dev-fp8',
    name: 'FLUX.1 dev fp8 文生图（示例）',
    kind: 'image',
    description: 'FLUX.1 dev fp8 结构（UNETLoader + DualCLIPLoader + CLIPTextEncodeFlux），32G 显存可 1024² 出图。',
    tags: ['flux', '文生图', 'fp8', '32G推荐'],
    recommended: {
      vramGb: 22,
      params: { width: 1024, height: 1024, steps: 20, cfg: 1, batch: 1 },
      note: 'fp8 UNET + fp8 T5 约 20–22GB；guidance 3.5，batch 建议 1。',
    },
    workflow: FLUX_T2I_WORKFLOW,
  },
  {
    id: 'sdxl-anime',
    name: 'SDXL 动漫插画（示例）',
    kind: 'image',
    description: '与内置 sdxl-anime 相同：CFG 6.5 / 28 步 / euler_ancestral，竖版 832×1216，内置动漫负面质量词。',
    tags: ['sdxl', '动漫', '插画', '二次元'],
    recommended: {
      vramGb: 8,
      params: { width: 832, height: 1216, steps: 28, cfg: 6.5, batch: 2 },
      note: '动漫插画推荐：832×1216 / 28 步 / CFG 6.5。',
    },
    workflow: SDXL_ANIME_WORKFLOW,
  },
  {
    id: 'sdxl-anime-hires',
    name: 'SDXL 动漫插画 + HiresFix（可选示例）',
    kind: 'image',
    description:
      '两段式动漫插画：28 步出 832×1216 → LatentUpscaleBy ×1.5 → 第二段 KSampler(denoise 0.45) 细化。' +
      '显存大约是普通文生图的 1.6–2 倍；32G 可开，8–16G 建议关掉或降低首段分辨率。',
    tags: ['sdxl', '动漫', 'HiresFix', '高质量'],
    recommended: {
      vramGb: 16,
      params: { width: 832, height: 1216, steps: 28, cfg: 6.5, batch: 1 },
      note: 'HiresFix：首段 832×1216 + 1.5 倍 latent 放大 + denoise 0.45 二段细化。',
    },
    workflow: SDXL_ANIME_HIRES_WORKFLOW,
  },
  {
    id: 'sdxl-char-img2img',
    name: 'SDXL 角色立绘 img2img（示例）',
    kind: 'image',
    description: '与内置 sdxl-char-img2img 相同：参考图 → VAEDenoise 0.55 / CFG 6.5 / 28 步 / euler_ancestral。',
    tags: ['sdxl', '图生图', '角色立绘', '动漫'],
    recommended: {
      vramGb: 10,
      params: { width: 832, height: 1216, steps: 28, cfg: 6.5, denoise: 0.55 },
      note: '角色立绘重绘：denoise 0.55，参考图长边 ≤2048。',
    },
    workflow: SDXL_CHAR_IMG2IMG_WORKFLOW,
  },
  {
    id: 'sdxl-char-sheet-charturn',
    name: 'SDXL 角色设定图 · 社区四视图 LoRA（示例，需先下载 charturn LoRA）',
    kind: 'image',
    description:
      '【社区方案实测可用】用 SDXL 多视图/设定图 LoRA 直接出「四视图设定稿」（正面/侧面/背面，含背面）：' +
      'CheckpointLoaderSimple → LoraLoader(charturn 多视图 LoRA 0.9) → LoraLoader(角色 LoRA {{LORA}} 0.6) → ' +
      'CLIPTextEncode×2 → EmptyLatentImage({{WIDTH}}×{{HEIGHT}}，建议横版 1216×832) → KSampler → VAEDecode → SaveImage。' +
      '依赖外部 LoRA：`il-xl-charturn-merged-multi-view-turnaround-model-sheet-character-design`（HF 镜像，435MB，' +
      '触发词 charturn，放到 ComfyUI/models/loras 并命名为 il-xl-charturn-multiview.safetensors）；' +
      '本机 CPU 实测：1216×832 / 12 步 / CFG 6.5 / charturn 0.95 + 角色 LoRA 0.6 → 507s，出一张含「正面 + 侧面 + 背面」的四视图设定稿。' +
      '提示词见 character-sheet-3view 预设（含 orthographic / evenly spaced in one row / same outfit in every view）。',
    tags: ['sdxl', '角色设定图', '三视图', '多视图LoRA', '社区方案', '示例'],
    recommended: {
      vramGb: 12,
      params: {
        width: 1216,
        height: 832,
        steps: 12,
        cfg: 6.5,
        sampler: 'euler_ancestral',
        loraStrength: 0.6,
        timeoutSec: 1200,
      },
      note:
        '横版 1216×832 一次排 4 个视图；charturn 0.85–0.95 + 角色 LoRA 0.5–0.7；CPU 约 8–9 分钟/张。' +
        '没装 charturn LoRA 时请用内置 sdxl-char-sheet（多图参考拼图路线）。',
    },
    workflow: SDXL_CHAR_SHEET_CHARTURN_WORKFLOW,
  },
];

/** 旧版导出名：默认 SDXL 文生图示例（/api/media/engines 里回显给前端） */
export const COMFY_EXAMPLE_WORKFLOW: Record<string, unknown> = cloneJson(SDXL_T2I_WORKFLOW);

/** 旧版导出名：图生图需要额外加的节点（文档用） */
export const COMFY_IMG2IMG_EXAMPLE: Record<string, unknown> = {
  '10': { class_type: 'LoadImage', inputs: { image: '{{IMAGE}}' } },
  '11': { class_type: 'VAEEncode', inputs: { pixels: ['10', 0], vae: ['4', 2] } },
};

/* ------------------------------------------------------------------ 错误类型 */

/** 模板缺失 / 旧版模板文件坏了：由适配器转成 501 + 中文提示 + 示例 */
export class ComfyWorkflowMissingError extends Error {
  readonly hint: string;
  readonly example: Record<string, unknown>;
  readonly workflowPath: string;
  constructor(message: string) {
    super(message);
    this.name = 'ComfyWorkflowMissingError';
    this.workflowPath = COMFY_WORKFLOWS_DIR;
    this.example = COMFY_EXAMPLE_WORKFLOW;
    this.hint =
      '在 ComfyUI 里调好工作流 → 用「Save (API Format)」（旧版界面是「导出 (API)」）导出 JSON → ' +
      `保存到 ${COMFY_WORKFLOWS_DIR}/<id>.json，或调用 PUT /api/media/comfy/templates/<id> 导入。` +
      '内置模板（sdxl-t2i / sdxl-anime / sdxl-char-img2img / flux-t2i / wan-t2v）可以直接用，不需要先导入。';
  }
}

/** 模板不合法 / 参数类错误：httpStatus 会被路由映射成 HTTP 状态 */
export class ComfyConfigError extends Error {
  readonly httpStatus: number;
  readonly hint?: string;
  constructor(message: string, httpStatus = 400, extra: { hint?: string } = {}) {
    super(message);
    this.name = 'ComfyConfigError';
    this.httpStatus = httpStatus;
    this.hint = extra.hint;
  }
}

/** 工作流不是 API 格式（UI 格式 / 结构损坏） */
export class ComfyWorkflowFormatError extends ComfyConfigError {
  constructor(message: string, hint?: string) {
    super(message, 400, {
      hint:
        hint ??
        '请在 ComfyUI 里用「Save (API Format)」导出（设置 → 开启 Dev mode options 后菜单里才会出现该按钮），' +
          '不要用工作流菜单里的「导出」/「Save」保存的界面格式（那种带 nodes / links 数组）。',
    });
    this.name = 'ComfyWorkflowFormatError';
  }
}

/** 连不上 ComfyUI（连接被拒 / DNS / 超时） */
export class ComfyUnreachableError extends Error {
  readonly baseUrl: string;
  readonly detail: string;
  readonly isTimeout: boolean;
  constructor(baseUrl: string, detail: string, isTimeout = false) {
    super(
      isTimeout
        ? `连接 ComfyUI 超时（${baseUrl}）：${detail}`
        : `无法连接 ComfyUI（${baseUrl}）：${detail}`,
    );
    this.name = 'ComfyUnreachableError';
    this.baseUrl = baseUrl;
    this.detail = detail;
    this.isTimeout = isTimeout;
  }
}

/** 用户取消（路由检测到任务 canceled / 已删除时抛出） */
export class ComfyCanceledError extends Error {
  constructor(message = 'ComfyUI 任务已取消') {
    super(message);
    this.name = 'ComfyCanceledError';
  }
}

/* ------------------------------------------------------------------ 通用小工具 */

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isApiNode(value: unknown): value is { class_type: string; inputs?: Record<string, unknown> } {
  return isPlainObject(value) && typeof value.class_type === 'string' && value.class_type.length > 0;
}

/** 统一 baseUrl：允许 127.0.0.1:8188 / mock:// 这类写法 */
export function normalizeComfyBaseUrl(baseUrl: string | undefined): string {
  const base = (baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!base || base.startsWith('mock://') || base.startsWith('local://')) return DEFAULT_COMFY_BASE_URL;
  return /^https?:\/\//i.test(base) ? base : `http://${base}`;
}

export interface ComfyClientOptions {
  /** 例如 http://127.0.0.1:8188 */
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  /** 单次 HTTP 请求超时，默认 30s（轮询总超时单独传） */
  requestTimeoutMs?: number;
}

export type ComfyProgress = (progress: number, note?: string) => void;

/** 传给适配器的每次生成附加参数（由 routes/media.ts 从请求 params 里整理） */
export interface ComfyGenerationOptions {
  /** 模板 id；省略时按 kind 选默认模板 */
  templateId?: string;
  /** 覆盖模板里的 {{CHECKPOINT}}（默认取 ComfyUI 第一个可用 checkpoint） */
  checkpoint?: string;
  /** 覆盖 {{LORA}}（默认取 ComfyUI 第一个可用 LoRA，仅当模板用到 {{LORA}}） */
  lora?: string;
  /** 覆盖 {{LORA_STRENGTH}}（默认 0.8） */
  loraStrength?: number;
  /** inpaint 蒙版图片（/api/assets 或 /media 路径）；仅含 {{MASK}} 的模板使用 */
  mask?: string;
  /** 覆盖 {{SAMPLER}} */
  sampler?: string;
  /** 覆盖 {{SCHEDULER}} */
  scheduler?: string;
  /** 覆盖 {{DENOISE}}（图像参考图默认 0.6，其余 1） */
  denoise?: number;
  /** 单次生成的 ComfyUI 轮询超时（毫秒）；CPU 真机出图可调大（默认图像 180s / 视频 900s） */
  timeoutMs?: number;
}

/** 路由在请求对象上挂的运行时信息（不落库、不序列化） */
export interface ComfyRequestMeta extends ComfyGenerationOptions {
  /** 任务 id：取消时用它在 ComfyUI 侧 /interrupt */
  jobId?: string;
  /** 路由提供的取消探测（任务被取消 / 删除时返回 true） */
  isCanceled?: () => boolean;
}

function headersOf(options: ComfyClientOptions): Record<string, string> {
  return {
    ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
    ...(options.headers ?? {}),
  };
}

/** fetch 包装：把连接层错误统一成 ComfyUnreachableError（HTTP 错误交给调用方处理） */
async function comfyFetch(
  options: ComfyClientOptions,
  pathname: string,
  init: RequestInit = {},
  timeoutMs = 30000,
): Promise<Response> {
  const base = normalizeComfyBaseUrl(options.baseUrl);
  const headers: Record<string, string> = {
    ...headersOf(options),
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  };
  const ms = Math.max(1000, timeoutMs);
  try {
    return await fetch(`${base}${pathname}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(ms),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new ComfyUnreachableError(base, `请求超时（${Math.round(ms / 1000)} 秒）`, true);
    }
    throw new ComfyUnreachableError(base, errorMessage(err));
  }
}

async function readJsonLoose(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ 工作流解析与校验 */

const WORKFLOW_META_KEYS = new Set([
  'extra_data',
  'extra',
  'client_id',
  'prompt',
  'workflow',
  'version',
  'last_node_id',
  'last_link_id',
  'nodes',
  'links',
  'groups',
  'config',
  'definitions',
]);

function looksLikeUiWorkflow(record: Record<string, unknown>): boolean {
  if (Array.isArray(record.nodes) || Array.isArray(record.links)) return true;
  const values = Object.values(record);
  if (Array.isArray(values[0])) return true;
  return values.some(
    (value) =>
      isPlainObject(value) &&
      typeof (value as Record<string, unknown>).type === 'string' &&
      ('pos' in (value as Record<string, unknown>) || 'widgets_values' in (value as Record<string, unknown>)),
  );
}

/**
 * 把「随便一个 JSON」规整成 ComfyUI API 格式（节点 id → { class_type, inputs }）。
 * 兼容旧版把整个 /prompt 请求体存下来的 `{ prompt: {...} }` 写法。
 * UI 格式（带 nodes/links）会抛可读中文错误，提示用 Save (API Format) 导出。
 */
export function normalizeComfyWorkflow(raw: unknown): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    throw new ComfyWorkflowFormatError(
      Array.isArray(raw)
        ? '工作流必须是「节点 id → 节点」的 JSON 对象（API 格式），不能是数组。请在 ComfyUI 里用「Save (API Format)」重新导出。'
        : '工作流必须是 JSON 对象（API 格式）。请在 ComfyUI 里用「Save (API Format)」导出后重试。',
    );
  }
  const record = raw as Record<string, unknown>;
  if (looksLikeUiWorkflow(record)) {
    throw new ComfyWorkflowFormatError(
      '这是 ComfyUI 的「界面工作流」格式（包含 nodes / links 等字段），不是 API 格式，无法直接提交。',
      '请在 ComfyUI 顶部菜单开启「Workflow → Export (API)」或旧版的「Save (API Format)」导出，再导入导出的 JSON。',
    );
  }

  // 兼容 { prompt: { ... } } 包裹
  let candidate: Record<string, unknown> = record;
  if (isPlainObject(record.prompt) && !Object.values(record).some(isApiNode)) {
    candidate = record.prompt as Record<string, unknown>;
  }

  const nodes: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(candidate)) {
    if (WORKFLOW_META_KEYS.has(id)) continue;
    if (isApiNode(value)) {
      nodes[id] = value;
      continue;
    }
    if (isPlainObject(value)) {
      throw new ComfyWorkflowFormatError(
        `工作流节点「${id}」缺少 class_type 字段，看起来不是 ComfyUI 的 API 格式。请用「Save (API Format)」重新导出。`,
      );
    }
  }
  if (!Object.keys(nodes).length) {
    throw new ComfyWorkflowFormatError(
      '工作流里没有找到任何节点（需要形如 {"3": {"class_type": "KSampler", "inputs": {...}}} 的结构）。' +
        '请确认导出的是 API 格式，而不是界面工作流。',
    );
  }
  const nodeCount = Object.keys(nodes).length;
  if (nodeCount > COMFY_MAX_WORKFLOW_NODES) {
    throw new ComfyWorkflowFormatError(
      `工作流节点太多（${nodeCount} 个，上限 ${COMFY_MAX_WORKFLOW_NODES} 个）。请删掉不需要的分支，或拆成多个模板再导入。`,
    );
  }
  return nodes;
}

/** 校验节点连线引用：指向不存在的数字节点 id 时给出明确中文提示（最常见的导入错误） */
export function validateComfyWorkflowReferences(workflow: Record<string, unknown>): void {
  for (const [id, node] of Object.entries(workflow)) {
    if (!isApiNode(node)) continue;
    const inputs = node.inputs ?? {};
    for (const [key, value] of Object.entries(inputs)) {
      if (!Array.isArray(value) || value.length !== 2) continue;
      const [refId, slot] = value as [unknown, unknown];
      if (typeof refId !== 'string' || typeof slot !== 'number') continue;
      if (!/^\d+$/.test(refId)) continue; // 非数字 id（少见）不强制校验，避免误报
      if (!(refId in workflow)) {
        throw new ComfyConfigError(
          `工作流节点「${id}」（${(node as { class_type: string }).class_type}）的 inputs.${key} 引用了不存在的节点 id「${refId}」。` +
            '请重新导出 API 工作流，或把模板里的节点引用改正确。',
          400,
          { hint: '常见原因：手工删除了节点没重连连线；或导入的是 UI 格式被解析后丢了节点。' },
        );
      }
    }
  }
}

/** 检测模板是否接受参考图（{{IMAGE}} 或 LoadImage 类节点） */
export function workflowAcceptsImage(workflow: Record<string, unknown>): boolean {
  if (JSON.stringify(workflow).includes('{{IMAGE}}')) return true;
  return Object.values(workflow).some(
    (node) => isApiNode(node) && /^LoadImage/.test(node.class_type),
  );
}

/** 旧导出名（兼容）：模板是否使用 {{IMAGE}} */
export function workflowUsesImage(template: Record<string, unknown>): boolean {
  return workflowAcceptsImage(template);
}

/* ------------------------------------------------------------------ 模板仓库 */

export interface ComfyTemplateSummary {
  id: string;
  name: string;
  kind: ComfyKind;
  description: string;
  builtIn: boolean;
  /** 模板实际用到的占位符，如 ["{{PROMPT}}", "{{SEED}}"] */
  placeholders: string[];
  hasImageInput: boolean;
  nodeCount: number;
  /** 标签（前端筛选 / 分组用） */
  tags: string[];
  /** 推荐参数（前端可标注「32G 推荐」并一键填入） */
  recommended: ComfyTemplateRecommendation | null;
}

export interface ComfyTemplateDetail extends ComfyTemplateSummary {
  workflow: Record<string, unknown>;
}

interface TemplateStoreEntry {
  id: string;
  name: string;
  kind: ComfyKind;
  description: string;
  builtIn: boolean;
  workflow: Record<string, unknown>;
  tags: string[];
  recommended: ComfyTemplateRecommendation | null;
  source: 'builtin' | 'user' | 'legacy';
  updatedAt?: number;
}

function scanPlaceholders(workflow: Record<string, unknown>): string[] {
  const text = JSON.stringify(workflow);
  const found = new Set<string>();
  for (const match of text.matchAll(/\{\{([A-Z0-9_]+)\}\}/g)) found.add(match[1]);
  const ordered: string[] = [];
  for (const placeholder of COMFY_ALL_PLACEHOLDERS) {
    const key = placeholder.slice(2, -2);
    if (found.delete(key)) ordered.push(placeholder);
  }
  for (const key of [...found].sort()) ordered.push(`{{${key}}}`);
  return ordered;
}

function summarizeWorkflow(workflow: Record<string, unknown>) {
  return {
    placeholders: scanPlaceholders(workflow),
    hasImageInput: workflowAcceptsImage(workflow),
    nodeCount: Object.keys(workflow).length,
  };
}

function toSummary(entry: TemplateStoreEntry): ComfyTemplateSummary {
  const summary = summarizeWorkflow(entry.workflow);
  return {
    id: entry.id,
    name: entry.name,
    kind: entry.kind,
    description: entry.description,
    builtIn: entry.builtIn,
    placeholders: summary.placeholders,
    hasImageInput: summary.hasImageInput,
    nodeCount: summary.nodeCount,
    tags: [...entry.tags],
    recommended: entry.recommended ? cloneJson(entry.recommended) : null,
  };
}

function toDetail(entry: TemplateStoreEntry): ComfyTemplateDetail {
  return { ...toSummary(entry), workflow: cloneJson(entry.workflow) };
}

function builtinEntry(builtin: BuiltinTemplate): TemplateStoreEntry {
  return {
    id: builtin.id,
    name: builtin.name,
    kind: builtin.kind,
    description: builtin.description,
    builtIn: true,
    workflow: cloneJson(builtin.workflow),
    tags: [...builtin.tags],
    recommended: cloneJson(builtin.recommended),
    source: 'builtin',
  };
}

function findBuiltin(id: string): BuiltinTemplate | undefined {
  return BUILTIN_TEMPLATES.find((template) => template.id === id);
}

/** 根据工作流内容猜类型（只用于旧版 data/comfy-workflow.json） */
function detectWorkflowKind(workflow: Record<string, unknown>): ComfyKind {
  const text = JSON.stringify(workflow);
  const videoMarkers =
    /("SaveVideo"|"CreateVideo"|"VHS_VideoCombine"|"SaveAnimatedWEBP"|"SaveAnimatedPNG"|"WanImageToVideo"|"EmptyHunyuanLatentVideo"|"SVD"|"LTXV"|"AnimateDiff")/;
  return videoMarkers.test(text) ? 'video' : 'image';
}

/** 模板 id 合法性（用 safeName 校验；防路径穿越） */
export function assertComfyTemplateId(rawId: string): string {
  const id = (rawId ?? '').trim();
  if (!id) throw new ComfyConfigError('模板 id 不能为空。', 400);
  if (id.length > 120) throw new ComfyConfigError('模板 id 太长（最多 120 个字符）。', 400);
  if (id !== safeName(id)) {
    throw new ComfyConfigError(
      `模板 id「${id}」不合法：不能包含路径分隔符、冒号、星号等特殊字符，也不能以点开头。`,
      400,
      { hint: '建议用英文小写 + 短横线，例如 my-sdxl-workflow。' },
    );
  }
  return id;
}

function userTemplatePath(id: string): string {
  return path.join(COMFY_WORKFLOWS_DIR, `${id}.json`);
}

interface StoredTemplateFile {
  id: string;
  name: string;
  kind: ComfyKind;
  description: string;
  workflow: Record<string, unknown>;
  tags: string[];
  recommended: ComfyTemplateRecommendation | null;
  savedAt: number;
}

function parseStoredTemplate(id: string, file: string): StoredTemplateFile {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new ComfyConfigError(`模板文件无法读取（${file}）：${errorMessage(err)}`, 500);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ComfyConfigError(
      `模板「${id}」不是合法 JSON（${file}）：${errorMessage(err)}。请重新导出或删除该文件。`,
      400,
    );
  }
  const record = isPlainObject(parsed) ? (parsed as Record<string, unknown>) : {};
  // 允许两种存法：{ name, kind, description, workflow } 或直接一段 workflow
  const workflow = normalizeComfyWorkflow(record.workflow ?? parsed);
  validateComfyWorkflowReferences(workflow);
  const kind =
    record.kind === 'video' ? 'video' : record.kind === 'image' ? 'image' : detectWorkflowKind(workflow);
  return {
    id,
    name: typeof record.name === 'string' && record.name.trim() ? record.name.trim() : id,
    kind,
    description: typeof record.description === 'string' ? record.description : '',
    workflow,
    tags: normalizeComfyTags(record.tags),
    recommended: normalizeComfyRecommendation(record.recommended),
    savedAt:
      typeof record.savedAt === 'number'
        ? record.savedAt
        : typeof record.updatedAt === 'number'
          ? record.updatedAt
          : fs.statSync(file).mtimeMs,
  };
}

function readUserTemplate(id: string): TemplateStoreEntry | null {
  const file = userTemplatePath(id);
  if (!fs.existsSync(file)) return null;
  const parsed = parseStoredTemplate(id, file);
  return {
    id,
    name: parsed.name,
    kind: parsed.kind,
    description: parsed.description,
    builtIn: false,
    workflow: parsed.workflow,
    tags: parsed.tags,
    recommended: parsed.recommended,
    source: 'user',
    updatedAt: parsed.savedAt,
  };
}

function readLegacyTemplate(): TemplateStoreEntry | null {
  if (!fs.existsSync(COMFY_WORKFLOW_PATH)) return null;
  const parsed = parseStoredTemplate(LEGACY_TEMPLATE_ID, COMFY_WORKFLOW_PATH);
  return {
    id: LEGACY_TEMPLATE_ID,
    name: '旧版自定义模板（data/comfy-workflow.json）',
    kind: parsed.workflow ? detectWorkflowKind(parsed.workflow) : 'image',
    description:
      '从旧版单模板路径 data/comfy-workflow.json 读取；建议用 PUT /api/media/comfy/templates/<id> 迁移到 data/comfy-workflows/。',
    builtIn: false,
    workflow: parsed.workflow,
    tags: parsed.tags,
    recommended: parsed.recommended,
    source: 'legacy',
    updatedAt: parsed.savedAt,
  };
}

function listUserTemplateIds(): string[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(COMFY_WORKFLOWS_DIR);
  } catch {
    return [];
  }
  return files
    .filter((file) => file.toLowerCase().endsWith('.json'))
    .map((file) => file.slice(0, -'.json'.length))
    .filter((id) => id && id === safeName(id))
    .sort((a, b) => a.localeCompare(b));
}

/** 列出全部模板（内置 + 旧版 + 用户；同名 id 用户文件优先，列表里 builtIn=false） */
export function listComfyTemplates(): ComfyTemplateSummary[] {
  const orderedIds: string[] = [];
  const entries = new Map<string, TemplateStoreEntry>();
  for (const builtin of BUILTIN_TEMPLATES) {
    entries.set(builtin.id, builtinEntry(builtin));
    orderedIds.push(builtin.id);
  }
  const legacy = (() => {
    try {
      return readLegacyTemplate();
    } catch {
      // 旧版文件损坏不影响其它模板列表；详情接口会给出具体错误
      return null;
    }
  })();
  if (legacy) {
    if (!entries.has(legacy.id)) orderedIds.push(legacy.id);
    entries.set(legacy.id, legacy);
  }
  for (const id of listUserTemplateIds()) {
    try {
      const entry = readUserTemplate(id);
      if (!entry) continue;
      if (!entries.has(id)) orderedIds.push(id);
      entries.set(id, entry); // 用户文件覆盖内置 / 旧版
    } catch {
      /* 单个模板文件损坏不影响列表；详情接口会给出具体错误 */
    }
  }
  const out: ComfyTemplateSummary[] = [];
  for (const id of orderedIds) {
    const entry = entries.get(id);
    if (entry) out.push(toSummary(entry));
  }
  return out;
}

/** 取单个模板详情（用户文件 > 旧版 > 内置）；不存在返回 null */
export function getComfyTemplate(rawId: string): ComfyTemplateDetail | null {
  const id = assertComfyTemplateId(rawId);
  const user = readUserTemplate(id);
  if (user) return toDetail(user);
  if (id === LEGACY_TEMPLATE_ID) {
    // 只有请求 custom 时才读旧版文件，避免旧文件损坏影响其它模板
    const legacy = readLegacyTemplate();
    if (legacy) return toDetail(legacy);
  }
  const builtin = findBuiltin(id);
  if (builtin) return toDetail(builtinEntry(builtin));
  return null;
}

/** 保存（新建 / 覆盖）自定义模板到 data/comfy-workflows/<id>.json */
export function saveComfyTemplate(
  rawId: string,
  input: {
    name: string;
    kind: ComfyKind;
    description?: string;
    tags?: string[];
    recommended?: ComfyTemplateRecommendation | null;
    workflow: unknown;
  },
): ComfyTemplateDetail {
  const id = assertComfyTemplateId(rawId);
  const workflow = normalizeComfyWorkflow(input.workflow);
  validateComfyWorkflowReferences(workflow);
  const name = (input.name ?? '').trim() || id;
  const description = (input.description ?? '').trim();
  const tags = normalizeComfyTags(input.tags);
  const recommended = normalizeComfyRecommendation(input.recommended);
  const payload: StoredTemplateFile = {
    id,
    name,
    kind: input.kind === 'video' ? 'video' : 'image',
    description,
    workflow,
    tags,
    recommended,
    savedAt: now(),
  };
  try {
    fs.mkdirSync(COMFY_WORKFLOWS_DIR, { recursive: true });
    fs.writeFileSync(userTemplatePath(id), JSON.stringify(payload, null, 2), 'utf8');
  } catch (err) {
    throw new ComfyConfigError(`保存模板失败（${COMFY_WORKFLOWS_DIR}）：${errorMessage(err)}`, 500);
  }
  return toDetail({
    id,
    name,
    kind: payload.kind,
    description,
    builtIn: false,
    workflow,
    tags,
    recommended,
    source: 'user',
    updatedAt: payload.savedAt,
  });
}

/* ------------------------------------------------------------------ 示例库 / 导入 / 安全提示 */

export interface ComfyExampleSummary {
  id: string;
  name: string;
  kind: ComfyKind;
  description: string;
  tags: string[];
  recommended: ComfyTemplateRecommendation | null;
  placeholders: string[];
  hasImageInput: boolean;
  nodeCount: number;
  source: 'builtin' | 'file';
}

export interface ComfyExampleDetail extends ComfyExampleSummary {
  workflow: Record<string, unknown>;
}

interface ExampleStoreEntry {
  id: string;
  name: string;
  kind: ComfyKind;
  description: string;
  tags: string[];
  recommended: ComfyTemplateRecommendation | null;
  workflow: Record<string, unknown>;
  source: 'builtin' | 'file';
}

function builtinExampleEntry(example: ComfyExampleTemplate): ExampleStoreEntry {
  return {
    id: example.id,
    name: example.name,
    kind: example.kind,
    description: example.description,
    tags: [...example.tags],
    recommended: cloneJson(example.recommended),
    workflow: cloneJson(example.workflow),
    source: 'builtin',
  };
}

function exampleSummary(entry: ExampleStoreEntry): ComfyExampleSummary {
  const summary = summarizeWorkflow(entry.workflow);
  return {
    id: entry.id,
    name: entry.name,
    kind: entry.kind,
    description: entry.description,
    tags: [...entry.tags],
    recommended: entry.recommended ? cloneJson(entry.recommended) : null,
    placeholders: summary.placeholders,
    hasImageInput: summary.hasImageInput,
    nodeCount: summary.nodeCount,
    source: entry.source,
  };
}

/** data/comfy-examples/ 下的 JSON 文件名（id） */
function listExampleFileIds(): string[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(COMFY_EXAMPLES_DIR);
  } catch {
    return [];
  }
  return files
    .filter((file) => file.toLowerCase().endsWith('.json'))
    .map((file) => file.slice(0, -'.json'.length))
    .filter((id) => id && id === safeName(id))
    .sort((a, b) => a.localeCompare(b));
}

/** 读 data/comfy-examples/<id>.json（允许 { name, kind, workflow } 或直接一段 workflow） */
function readExampleFile(id: string): ExampleStoreEntry | null {
  const file = path.join(COMFY_EXAMPLES_DIR, `${id}.json`);
  if (!fs.existsSync(file)) return null;
  const parsed = parseStoredTemplate(id, file);
  return {
    id,
    name: parsed.name,
    kind: parsed.kind,
    description: parsed.description,
    tags: parsed.tags,
    recommended: parsed.recommended,
    workflow: parsed.workflow,
    source: 'file',
  };
}

/** 列出示例库（内置示例 + data/comfy-examples/ 用户文件；同名文件优先） */
export function listComfyExamples(): ComfyExampleSummary[] {
  const orderedIds: string[] = [];
  const entries = new Map<string, ExampleStoreEntry>();
  for (const example of BUILTIN_EXAMPLES) {
    entries.set(example.id, builtinExampleEntry(example));
    orderedIds.push(example.id);
  }
  for (const id of listExampleFileIds()) {
    try {
      const entry = readExampleFile(id);
      if (!entry) continue;
      if (!entries.has(id)) orderedIds.push(id);
      entries.set(id, entry);
    } catch {
      /* 单个示例文件损坏不影响列表；导入时会报具体错误 */
    }
  }
  const out: ComfyExampleSummary[] = [];
  for (const id of orderedIds) {
    const entry = entries.get(id);
    if (entry) out.push(exampleSummary(entry));
  }
  return out;
}

/** 取单个示例详情（内置 + 文件）；不存在返回 null */
export function getComfyExample(rawId: string): ComfyExampleDetail | null {
  const id = assertComfyTemplateId(rawId);
  const file = readExampleFile(id);
  if (file) return { ...exampleSummary(file), workflow: cloneJson(file.workflow) };
  const builtin = BUILTIN_EXAMPLES.find((example) => example.id === id);
  if (builtin) {
    const entry = builtinExampleEntry(builtin);
    return { ...exampleSummary(entry), workflow: cloneJson(entry.workflow) };
  }
  return null;
}

/** 规整 `from` 参数：支持 "example:sdxl-t2i" / "examples/sdxl-t2i" / "sdxl-t2i.json" / "sdxl-t2i" */
function normalizeExampleRef(raw: string): string {
  let ref = (raw ?? '').trim().replace(/\\/g, '/');
  ref = ref.replace(/^examples?\//i, '').replace(/^example:/i, '');
  ref = ref.replace(/\.json$/i, '');
  return ref;
}

/** 从示例库解析导入源（不存在时给出可用示例列表） */
export function resolveComfyExampleSource(from: string): ComfyExampleDetail {
  const ref = normalizeExampleRef(from);
  const found = ref ? getComfyExample(ref) : null;
  if (!found) {
    const ids = listComfyExamples().map((example) => example.id);
    throw new ComfyConfigError(
      `未找到示例模板「${from}」。可用示例：${ids.join('、') || '（无）'}。` +
        `也可以把导出的 API JSON 放到 ${COMFY_EXAMPLES_DIR}/ 下，再用 from: "<文件名>" 导入。`,
      404,
      { hint: 'GET /api/media/comfy/examples 查看示例列表；GET /api/media/comfy/examples/:id 查看详情。' },
    );
  }
  return found;
}

/** 扫描工作流里的外网 URL（仅提示，不阻止导入；防止用户不知情让 ComfyUI 联网下载） */
export function collectComfyWorkflowWarnings(workflow: Record<string, unknown>): string[] {
  const external = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      if (/^https?:\/\//i.test(value.trim())) external.add(value.trim().slice(0, 120));
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (isPlainObject(value)) {
      for (const item of Object.values(value)) walk(item);
    }
  };
  walk(workflow);
  const warnings: string[] = [];
  if (external.size) {
    warnings.push(
      `模板里有 ${external.size} 个外网 URL（例如 ${[...external].slice(0, 2).join('、')}）：` +
        'ComfyUI 执行时可能联网下载（模型 / 图片 / 自定义节点），请确认来源可信。',
    );
  }
  const nodeCount = Object.keys(workflow).length;
  if (nodeCount > 200) {
    warnings.push(`模板节点较多（${nodeCount} 个），确认没有多余节点导致加载缓慢或误用模型。`);
  }
  return warnings;
}

export interface ComfyTemplateImportInput {
  /** 示例 id / 文件名：example:xxx、examples/xxx、xxx.json、xxx */
  from?: string;
  name?: string;
  kind?: ComfyKind;
  description?: string;
  tags?: string[];
  recommended?: ComfyTemplateRecommendation | null;
  workflow?: unknown;
}

export interface ComfyTemplateImportResult extends ComfyTemplateDetail {
  /** 安全 / 结构提示（外网 URL、节点过多等），不阻止保存 */
  warnings: string[];
  /** 是否从示例库导入 */
  importedFrom?: string;
}

/**
 * PUT /api/media/comfy/templates/:id 的实现：
 * - 有 workflow → 直接保存（tags / recommended 可选）；
 * - 没有 workflow 但有 from → 从示例库 / data/comfy-examples/ 导入（name/kind 等缺省字段用示例的）。
 */
export function importComfyTemplate(rawId: string, input: ComfyTemplateImportInput): ComfyTemplateImportResult {
  const id = assertComfyTemplateId(rawId);
  let example: ComfyExampleDetail | null = null;
  let workflowInput = input.workflow;
  if (workflowInput === undefined) {
    const from = (input.from ?? '').trim();
    if (!from) {
      throw new ComfyConfigError(
        '缺少 workflow：请提供 API 格式的 workflow，或用 from 从示例库导入（先 GET /api/media/comfy/examples 查看可用示例）。',
        400,
      );
    }
    example = resolveComfyExampleSource(from);
    workflowInput = example.workflow;
  }
  const detail = saveComfyTemplate(id, {
    name: input.name ?? example?.name ?? id,
    kind: input.kind ?? example?.kind ?? 'image',
    description: input.description ?? example?.description,
    tags: input.tags ?? example?.tags,
    recommended: input.recommended ?? example?.recommended ?? null,
    workflow: workflowInput,
  });
  return {
    ...detail,
    warnings: collectComfyWorkflowWarnings(detail.workflow),
    ...(example ? { importedFrom: example.id } : {}),
  };
}

/** 删除自定义模板；内置模板（或旧版文件）返回明确错误 */
export function deleteComfyTemplate(rawId: string): { ok: true; id: string; restoredBuiltin: boolean } {
  const id = assertComfyTemplateId(rawId);
  const file = userTemplatePath(id);
  if (fs.existsSync(file)) {
    try {
      fs.rmSync(file, { force: true });
    } catch (err) {
      throw new ComfyConfigError(`删除模板失败：${errorMessage(err)}`, 500);
    }
    return { ok: true, id, restoredBuiltin: Boolean(findBuiltin(id)) };
  }
  if (id === LEGACY_TEMPLATE_ID && fs.existsSync(COMFY_WORKFLOW_PATH)) {
    throw new ComfyConfigError(
      'custom 模板来自旧版 data/comfy-workflow.json，接口不会删除它；请手动删除该文件，或先 PUT 一个同名自定义模板覆盖。',
      400,
    );
  }
  if (findBuiltin(id)) {
    throw new ComfyConfigError(
      `「${id}」是内置模板，不能删除。可以 PUT 同名 id 覆盖它，或新建一个自定义 id 的模板。`,
      400,
      { hint: '删除自定义模板：DELETE /api/media/comfy/templates/<id>。' },
    );
  }
  throw new ComfyConfigError(`模板「${id}」不存在。`, 404);
}

/**
 * 为一次生成挑模板：
 * - 显式 templateId → 必须存在；
 * - 图像：有参考图时优先 sdxl-img2img，否则 sdxl-t2i；
 * - 视频：wan-t2v；
 * - 默认模板缺失时取该 kind 的第一个模板。
 */
export function resolveComfyTemplate(
  kind: ComfyKind,
  templateId?: string,
  extra: { hasRefImage?: boolean } = {},
): ComfyTemplateDetail {
  if (templateId) {
    const found = getComfyTemplate(templateId);
    if (!found) {
      const ids = listComfyTemplates()
        .filter((template) => template.kind === kind)
        .map((template) => template.id);
      throw new ComfyConfigError(
        `未找到 ComfyUI 模板「${templateId}」。当前可用的${kind === 'video' ? '视频' : '图像'}模板：${ids.join('、') || '（无）'}。`,
        404,
        { hint: '先用 GET /api/media/comfy/templates 查看模板列表，或在 PUT 接口导入新模板。' },
      );
    }
    if (found.kind !== kind) {
      throw new ComfyConfigError(
        `模板「${templateId}」的类型是 ${found.kind}，但当前在跑${kind === 'video' ? '视频' : '图像'}任务。` +
          `请换成 kind=${kind} 的模板，或修改模板的 kind。`,
        400,
      );
    }
    return found;
  }

  const preferred =
    kind === 'image' && extra.hasRefImage
      ? ['sdxl-img2img', 'sdxl-t2i']
      : kind === 'image'
        ? ['sdxl-t2i', 'sdxl-img2img']
        : ['wan-t2v'];
  for (const id of preferred) {
    const found = getComfyTemplate(id);
    if (found && found.kind === kind) return found;
  }
  const first = listComfyTemplates().find((template) => template.kind === kind);
  if (first) {
    const found = getComfyTemplate(first.id);
    if (found) return found;
  }
  throw new ComfyWorkflowMissingError(
    `没有任何可用的 ComfyUI ${kind === 'video' ? '视频' : '图像'}模板。请先把工作流导入 ${COMFY_WORKFLOWS_DIR}/。`,
  );
}

/* ------------------------------------------------------------------ 占位符替换与自动注入 */

export interface PlaceholderValues {
  prompt: string;
  negative?: string;
  seed: number;
  width: number;
  height: number;
  steps: number;
  cfg: number;
  batch: number;
  /** 已上传到 ComfyUI 的参考图文件名（含 subfolder） */
  image?: string;
  /** 可选：{{VIDEO}} 输入（例如视频参考素材），暂未自动上传 */
  video?: string;
  /** 视频时长（秒） */
  duration?: number;
  /** 视频帧率 */
  fps?: number;
  /** 视频帧数（由 duration × fps 推算，Wan 要求 4n+1） */
  frames?: number;
  /** 步数分界（Wan2.2 双采样器：floor(steps/2)） */
  stepsHalf?: number;
  /** checkpoint 文件名 */
  checkpoint?: string;
  /** LoRA 文件名（如 GirlsFrontline2_SDXL_LoRA.safetensors） */
  lora?: string;
  /** LoRA 权重（默认 0.8） */
  loraStrength?: number;
  /** inpaint 蒙版文件名（runComfyWorkflow 上传后传入；白=重绘背景、黑=保留角色） */
  mask?: string;
  /** 图生图降噪强度 */
  denoise?: number;
  /** 采样器 / 调度器 */
  sampler?: string;
  scheduler?: string;
  /** 参考图「保持比例、最长边 1216」缩放后的宽高（{{SCALE_WIDTH}} / {{SCALE_HEIGHT}}） */
  scaleWidth?: number;
  scaleHeight?: number;
}

const NUMERIC_PLACEHOLDERS = new Set([
  'SEED',
  'WIDTH',
  'HEIGHT',
  'STEPS',
  'CFG',
  'BATCH',
  'DURATION',
  'FPS',
  'FRAMES',
  'STEPS_HALF',
  'DENOISE',
  'LORA_STRENGTH',
  'SCALE_WIDTH',
  'SCALE_HEIGHT',
]);

const PLACEHOLDER_RE = /\{\{([A-Z0-9_]+)\}\}/g;

/**
 * 递归替换模板里的 {{...}} 占位符。
 * - 整个字符串恰好是数字占位符（如 "{{WIDTH}}"）时换成 number，避免 ComfyUI 的 INT/FLOAT 输入报类型错误；
 * - 其余情况按字符串替换（例如 filename_prefix: "starnest-{{SEED}}"）。
 */
export function applyWorkflowPlaceholders(
  template: Record<string, unknown>,
  values: PlaceholderValues,
): Record<string, unknown> {
  const table: Record<string, string | number> = {
    PROMPT: values.prompt ?? '',
    NEGATIVE: values.negative ?? '',
    SEED: Math.max(0, Math.trunc(values.seed)),
    WIDTH: Math.max(16, Math.trunc(values.width)),
    HEIGHT: Math.max(16, Math.trunc(values.height)),
    STEPS: Math.max(1, Math.trunc(values.steps)),
    CFG: Number.isFinite(values.cfg) ? values.cfg : 7,
    BATCH: Math.max(1, Math.trunc(values.batch)),
  };
  if (values.image !== undefined) table.IMAGE = values.image;
  if (values.video !== undefined) table.VIDEO = values.video;
  if (values.duration !== undefined) table.DURATION = values.duration;
  if (values.fps !== undefined) table.FPS = values.fps;
  if (values.frames !== undefined) table.FRAMES = Math.max(1, Math.trunc(values.frames));
  if (values.stepsHalf !== undefined) table.STEPS_HALF = Math.max(1, Math.trunc(values.stepsHalf));
  if (values.checkpoint) table.CHECKPOINT = values.checkpoint;
  if (values.lora) table.LORA = values.lora;
  if (values.mask) table.MASK = values.mask;
  if (values.loraStrength !== undefined) table.LORA_STRENGTH = values.loraStrength;
  if (values.denoise !== undefined) table.DENOISE = values.denoise;
  if (values.sampler) table.SAMPLER = values.sampler;
  if (values.scheduler) table.SCHEDULER = values.scheduler;
  if (values.scaleWidth !== undefined) table.SCALE_WIDTH = Math.max(16, Math.trunc(values.scaleWidth));
  if (values.scaleHeight !== undefined) table.SCALE_HEIGHT = Math.max(16, Math.trunc(values.scaleHeight));

  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const exact = /^\{\{([A-Z0-9_]+)\}\}$/.exec(node.trim());
      if (exact && NUMERIC_PLACEHOLDERS.has(exact[1]) && exact[1] in table) {
        return table[exact[1]];
      }
      return node.replace(PLACEHOLDER_RE, (match, key: string) => (key in table ? String(table[key]) : match));
    }
    if (Array.isArray(node)) return node.map(walk);
    if (isPlainObject(node)) {
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(node)) out[key] = walk(value);
      return out;
    }
    return node;
  };

  return walk(template) as Record<string, unknown>;
}

interface EncoderTarget {
  id: string;
  node: { class_type: string; inputs?: Record<string, unknown> };
  fields: string[];
}

/** 从某个连线引用出发，向上游找到文本编码节点（CLIPTextEncode / CLIPTextEncodeFlux 等） */
function collectEncoderTargets(
  workflow: Record<string, unknown>,
  startRef: unknown,
): EncoderTarget[] {
  const out: EncoderTarget[] = [];
  const queue: string[] = [];
  const seen = new Set<string>();
  const pushRef = (value: unknown) => {
    if (Array.isArray(value) && typeof value[0] === 'string' && !seen.has(value[0])) {
      seen.add(value[0]);
      queue.push(value[0]);
    }
  };
  pushRef(startRef);
  while (queue.length) {
    const id = queue.shift() as string;
    const node = workflow[id];
    if (!isApiNode(node)) continue;
    if (
      node.class_type === 'CLIPTextEncode' ||
      node.class_type === 'CLIPTextEncodeSDXL' ||
      node.class_type === 'CLIPTextEncodeSDXLRefiner' ||
      node.class_type === 'BNK_CLIPTextEncodeAdvanced'
    ) {
      out.push({
        id,
        node,
        fields: node.class_type === 'CLIPTextEncodeSDXL' ? ['text_g', 'text_l'] : ['text'],
      });
      continue;
    }
    if (node.class_type === 'CLIPTextEncodeFlux') {
      out.push({ id, node, fields: ['t5xxl', 'clip_l'] });
      continue;
    }
    for (const value of Object.values(node.inputs ?? {})) pushRef(value);
  }
  return out;
}

function collectNodesByClass(
  workflow: Record<string, unknown>,
  predicate: (classType: string) => boolean,
): Array<{ id: string; node: { class_type: string; inputs?: Record<string, unknown> } }> {
  const out: Array<{ id: string; node: { class_type: string; inputs?: Record<string, unknown> } }> = [];
  for (const [id, node] of Object.entries(workflow)) {
    if (isApiNode(node) && predicate(node.class_type)) out.push({ id, node });
  }
  return out;
}

/** 找采样器节点：带 positive 连线引用的节点（KSampler / KSamplerAdvanced / SamplerCustom 等都符合） */
function findSamplerNodes(
  workflow: Record<string, unknown>,
): Array<{ id: string; node: { class_type: string; inputs?: Record<string, unknown> } }> {
  const withPositive = collectNodesByClass(workflow, (type) => /(KSampler|SamplerCustom)/.test(type));
  const filtered = withPositive.filter((item) => {
    const positive = item.node.inputs?.positive;
    return Array.isArray(positive) && typeof positive[0] === 'string';
  });
  if (filtered.length) return filtered;
  return collectNodesByClass(workflow, (type) => /(KSampler|SamplerCustom)/.test(type));
}

function hasWorkflowToken(workflow: Record<string, unknown>, name: string): boolean {
  return JSON.stringify(workflow).includes(`{{${name}}}`);
}

/** 找参考图注入目标：优先 VAEEncode.pixels 上游的 LoadImage，其次任意 LoadImage */
function findImageTargets(
  workflow: Record<string, unknown>,
): Array<{ id: string; node: { class_type: string; inputs?: Record<string, unknown> } }> {
  const targets = new Map<string, { id: string; node: { class_type: string; inputs?: Record<string, unknown> } }>();
  for (const item of collectNodesByClass(workflow, (type) => type === 'VAEEncode')) {
    const pixels = item.node.inputs?.pixels;
    if (!Array.isArray(pixels) || typeof pixels[0] !== 'string') continue;
    const upstreamId = pixels[0];
    const upstream = workflow[upstreamId];
    if (!isApiNode(upstream)) continue;
    if (/^LoadImage/.test(upstream.class_type)) {
      targets.set(upstreamId, { id: upstreamId, node: upstream });
      continue;
    }
    // 允许中间夹一层 ImageScale / ImageResize 等：继续往上游找一层
    for (const value of Object.values(upstream.inputs ?? {})) {
      if (!Array.isArray(value) || typeof value[0] !== 'string') continue;
      const deeper = workflow[value[0]];
      if (isApiNode(deeper) && /^LoadImage/.test(deeper.class_type)) {
        targets.set(value[0], { id: value[0], node: deeper });
      }
    }
  }
  if (!targets.size) {
    for (const item of collectNodesByClass(workflow, (type) => /^LoadImage/.test(type))) {
      targets.set(item.id, item);
    }
  }
  return [...targets.values()];
}

export interface PreparedComfyWorkflow {
  workflow: Record<string, unknown>;
  /** 自动注入说明（写进任务备注 / 进度提示） */
  notes: string[];
  /** 模板里无法识别的占位符（不会被替换，交给 ComfyUI 报错） */
  unresolved: string[];
}

/**
 * 一次性完成「占位符替换 + 自动注入兜底」：
 * - 模板没有 {{PROMPT}} / {{NEGATIVE}} 时，顺着 KSampler 的 positive / negative 找到 CLIPTextEncode 写 text；
 * - 模板没有 {{IMAGE}} 但含 LoadImage 时，把上传后的参考图文件名写进 LoadImage.image；
 * - 数字占位符整串替换保持 number 类型。
 */
export function prepareComfyWorkflow(
  template: Record<string, unknown>,
  values: PlaceholderValues,
): PreparedComfyWorkflow {
  const notes: string[] = [];
  const hasPromptToken = hasWorkflowToken(template, 'PROMPT');
  const hasNegativeToken = hasWorkflowToken(template, 'NEGATIVE');
  const hasImageToken = hasWorkflowToken(template, 'IMAGE');

  let workflow = applyWorkflowPlaceholders(template, values);

  // ---- 正向 / 负向提示词自动注入 ----
  if (!hasPromptToken) {
    const samplers = findSamplerNodes(workflow);
    const hasTextEncoder = Object.values(workflow).some(
      (node) => isApiNode(node) && /TextEncode/i.test(node.class_type),
    );
    let positiveTargets: EncoderTarget[] = [];
    for (const sampler of samplers) {
      positiveTargets = collectEncoderTargets(workflow, sampler.node.inputs?.positive);
      if (positiveTargets.length) break;
    }
    if (!positiveTargets.length && !samplers.length && !hasTextEncoder) {
      // 合法场景：LoadImage→SaveImage、放大/合并/动图等不需要文本条件的工作流——prompt 直接忽略
      notes.push('该模板没有文本条件输入（无采样器 / CLIPTextEncode），已忽略 prompt');
    }
    if (!positiveTargets.length && (samplers.length || hasTextEncoder)) {
      throw new ComfyConfigError(
        '模板里没有 {{PROMPT}} 占位符，也找不到可注入的文本编码节点（CLIPTextEncode）。' +
          '请把提示词要写进的 text 字段改成 {{PROMPT}}，或使用「CLIPTextEncode + KSampler」结构的工作流。',
        400,
        {
          hint:
            '自动注入依赖 KSampler.positive → CLIPTextEncode.text 的连线；' +
            '如果你的工作流用了自定义采样器，请手动在模板里加 {{PROMPT}}。',
        },
      );
    }
    for (const target of positiveTargets) {
      const inputs = (target.node.inputs ??= {});
      for (const field of target.fields) inputs[field] = values.prompt;
    }
    if (positiveTargets.length) {
      notes.push(`模板未使用 {{PROMPT}}，已自动写入节点 ${positiveTargets.map((t) => t.id).join('、')}`);
    }
  }

  if (!hasNegativeToken) {
    const negative = (values.negative ?? '').trim();
    if (negative) {
      const samplers = findSamplerNodes(workflow);
      let negativeTargets: EncoderTarget[] = [];
      for (const sampler of samplers) {
        negativeTargets = collectEncoderTargets(workflow, sampler.node.inputs?.negative);
        if (negativeTargets.length) break;
      }
      const positiveIds = new Set<string>();
      for (const sampler of samplers) {
        for (const target of collectEncoderTargets(workflow, sampler.node.inputs?.positive)) positiveIds.add(target.id);
      }
      const usable = negativeTargets.filter((target) => !positiveIds.has(target.id));
      if (usable.length) {
        for (const target of usable) {
          const inputs = (target.node.inputs ??= {});
          for (const field of target.fields) inputs[field] = negative;
        }
        notes.push(`模板未使用 {{NEGATIVE}}，已自动写入节点 ${usable.map((t) => t.id).join('、')}`);
      } else {
        notes.push('该模板没有独立的负面提示词输入（例如 FLUX），已忽略 negative');
      }
    }
  }

  // ---- 参考图自动注入 ----
  if (!hasImageToken && values.image) {
    const targets = findImageTargets(workflow);
    if (targets.length) {
      for (const target of targets) {
        const inputs = (target.node.inputs ??= {});
        inputs.image = values.image;
      }
      notes.push(`模板未使用 {{IMAGE}}，已自动写入 LoadImage 节点 ${targets.map((t) => t.id).join('、')}`);
    } else {
      notes.push('模板里没有 LoadImage 节点，参考图无法注入（已忽略）');
    }
  }

  validateComfyWorkflowReferences(workflow);

  const unresolved: string[] = [];
  for (const placeholder of COMFY_ALL_PLACEHOLDERS) {
    if (JSON.stringify(workflow).includes(placeholder)) unresolved.push(placeholder);
  }
  if (unresolved.length) {
    notes.push(`以下占位符没有可替换的值，将原样提交给 ComfyUI：${unresolved.join(' ')}`);
  }

  return { workflow, notes, unresolved };
}

/* ------------------------------------------------------------------ 状态探测 */

export interface ComfyDeviceInfo {
  name: string;
  /** 显存总量（字节） */
  vramTotal: number;
  /** 可用显存（字节） */
  vramFree: number;
  /** ComfyUI 报的后端类型，AMD ROCm / ZLUDA 下通常仍显示 cuda */
  type: string;
}

/** /object_info 里各类模型加载器的可选清单（供前端模型/LoRA 选择器使用） */
export interface ComfyModelCatalog {
  checkpoints: string[];
  unets: string[];
  loras: string[];
  vae: string[];
  clip: string[];
  controlnets: string[];
}

/** ComfyUI 队列里的单项（/queue 的数组元素规整后） */
export interface ComfyQueueItem {
  promptId: string;
  number: number;
  state: 'running' | 'pending';
  nodeCount: number;
}

/** ComfyUI 当前队列（running / pending 为数量，items 为明细） */
export interface ComfyQueueStatus {
  running: number;
  pending: number;
  total: number;
  items: ComfyQueueItem[];
}

/** 按显存分档的推荐生成参数（前端用于「32G 推荐」提示与一键填入） */
export interface ComfyRecommendedProfile {
  vramGb: number;
  label: string;
  /** SDXL 文生图（通用 / 动漫） */
  image: { width: number; height: number; steps: number; cfg: number; batch: number };
  /** 动漫插画专用（sampler 固定 euler_ancestral） */
  anime: { width: number; height: number; steps: number; cfg: number; sampler: string; batch: number };
  /** FLUX.1 dev fp8 */
  flux: { width: number; height: number; steps: number; cfg: number; batch: number };
  /** Wan 文生视频 */
  video: { width: number; height: number; duration: number; fps: number; steps: number; cfg: number };
  note: string;
}

export interface ComfyRecommendedInfo {
  /** 从 /system_stats devices 推断的显存（GB）；没有显卡信息时为 null */
  detectedVramGb: number | null;
  /** 命中的档位（8 / 16 / 24 / 32） */
  tier: number;
  /** 当前档位推荐值 */
  profile: ComfyRecommendedProfile;
  /** 全部档位，前端可手动切换查看 */
  tiers: ComfyRecommendedProfile[];
}

const RECOMMENDED_TIERS: ComfyRecommendedProfile[] = [
  {
    vramGb: 8,
    label: '8GB',
    image: { width: 1024, height: 1024, steps: 28, cfg: 7, batch: 1 },
    anime: { width: 832, height: 1216, steps: 28, cfg: 6.5, sampler: 'euler_ancestral', batch: 1 },
    flux: { width: 1024, height: 1024, steps: 20, cfg: 1, batch: 1 },
    video: { width: 832, height: 480, duration: 5, fps: 16, steps: 20, cfg: 5 },
    note: '8GB：SDXL 1024² batch 1；FLUX fp8 偏紧，建议 768–1024 并 batch 1；视频 480p 短帧。',
  },
  {
    vramGb: 16,
    label: '16GB',
    image: { width: 1024, height: 1024, steps: 28, cfg: 7, batch: 2 },
    anime: { width: 832, height: 1216, steps: 28, cfg: 6.5, sampler: 'euler_ancestral', batch: 2 },
    flux: { width: 1024, height: 1024, steps: 20, cfg: 1, batch: 1 },
    video: { width: 832, height: 480, duration: 5, fps: 16, steps: 20, cfg: 5 },
    note: '16GB：SDXL batch 2；FLUX.1 dev fp8 1024² 可跑（batch 1）；视频 480p 起步。',
  },
  {
    vramGb: 24,
    label: '24GB',
    image: { width: 1024, height: 1024, steps: 28, cfg: 7, batch: 3 },
    anime: { width: 832, height: 1216, steps: 28, cfg: 6.5, sampler: 'euler_ancestral', batch: 3 },
    flux: { width: 1024, height: 1024, steps: 20, cfg: 1, batch: 1 },
    video: { width: 960, height: 544, duration: 5, fps: 16, steps: 20, cfg: 5 },
    note: '24GB：SDXL batch 3；FLUX fp8 batch 1；视频 960×544，720p 建议 32G。',
  },
  {
    vramGb: 32,
    label: '32GB',
    image: { width: 1024, height: 1024, steps: 28, cfg: 7, batch: 4 },
    anime: { width: 832, height: 1216, steps: 28, cfg: 6.5, sampler: 'euler_ancestral', batch: 4 },
    flux: { width: 1024, height: 1024, steps: 20, cfg: 1, batch: 2 },
    video: { width: 1280, height: 720, duration: 5, fps: 16, steps: 20, cfg: 5 },
    note: '32GB（R9700）：SDXL batch 4；FLUX fp8 batch 1–2；Wan2.2 720p / 81 帧可跑，建议留页面文件。',
  },
];

/** 根据 devices 显存挑档位并返回推荐参数（没有显卡信息时按 8GB 保守档并标记 null） */
export function buildComfyRecommendation(devices: ComfyDeviceInfo[]): ComfyRecommendedInfo {
  let detectedVramGb: number | null = null;
  for (const device of devices) {
    const gb = Math.round(device.vramTotal / 1024 / 1024 / 1024);
    if (gb > 0 && (detectedVramGb === null || gb > detectedVramGb)) detectedVramGb = gb;
  }
  let profile = RECOMMENDED_TIERS[0];
  if (detectedVramGb !== null) {
    profile =
      [...RECOMMENDED_TIERS].reverse().find((tier) => detectedVramGb! >= tier.vramGb) ?? RECOMMENDED_TIERS[0];
  }
  return {
    detectedVramGb,
    tier: profile.vramGb,
    profile: cloneJson(profile),
    tiers: cloneJson(RECOMMENDED_TIERS),
  };
}

export interface ComfyStatus {
  online: boolean;
  baseUrl: string;
  checkedAt: number;
  version: string | null;
  devices: ComfyDeviceInfo[];
  /** 旧字段：checkpoint 列表（= models.checkpoints） */
  checkpoints: string[];
  /** 扩展开关：checkpoint / UNET / LoRA / VAE / CLIP / ControlNet 可选清单 */
  models: ComfyModelCatalog;
  /** ComfyUI 当前队列（运行中 + 排队中） */
  queue: ComfyQueueStatus;
  /** 按显存分档的推荐参数（8/16/24/32GB） */
  recommended: ComfyRecommendedInfo;
  templateCount: number;
  error: string | null;
}

interface SystemStatsPayload {
  system?: {
    comfyui_version?: unknown;
    os?: unknown;
    ram_total?: unknown;
    ram_free?: unknown;
    python_version?: unknown;
    pytorch_version?: unknown;
  };
  devices?: unknown;
}

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function parseDevices(payload: SystemStatsPayload): ComfyDeviceInfo[] {
  if (!Array.isArray(payload.devices)) return [];
  const out: ComfyDeviceInfo[] = [];
  for (const raw of payload.devices) {
    if (!isPlainObject(raw)) continue;
    const device = raw as Record<string, unknown>;
    const name = typeof device.name === 'string' && device.name.trim() ? device.name.trim() : '未知设备';
    const type = typeof device.type === 'string' ? device.type : 'cuda';
    // CPU 模式下 ComfyUI 会把 system RAM 填进 vram_total/vram_free，不能当显存用（否则推荐档位会算错）
    const isCpu = type.toLowerCase() === 'cpu' || /^cpu$/i.test(name);
    const vramTotal = isCpu ? 0 : toNumber(device.vram_total ?? device.torch_vram_total);
    const vramFree = isCpu ? 0 : toNumber(device.vram_free ?? device.torch_vram_free);
    out.push({ name, vramTotal, vramFree, type });
  }
  return out;
}

function emptyModelCatalog(): ComfyModelCatalog {
  return { checkpoints: [], unets: [], loras: [], vae: [], clip: [], controlnets: [] };
}

function emptyQueueStatus(): ComfyQueueStatus {
  return { running: 0, pending: 0, total: 0, items: [] };
}

/** 从 /object_info 某节点的 input.required|optional.<name> 里取下拉候选列表 */
function comboOptions(objectInfo: Record<string, unknown>, classType: string, inputName: string): string[] {
  const node = objectInfo[classType];
  if (!isPlainObject(node)) return [];
  const input = isPlainObject(node.input) ? (node.input as Record<string, unknown>) : {};
  for (const sectionName of ['required', 'optional']) {
    const section = input[sectionName];
    if (!isPlainObject(section)) continue;
    const field = (section as Record<string, unknown>)[inputName];
    // ComfyUI 格式：[ [候选...], { ...选项 } ]；个别自定义节点只给数组
    const candidates = Array.isArray(field) && Array.isArray(field[0]) ? field[0] : Array.isArray(field) ? field : [];
    const list = (candidates as unknown[]).filter((item): item is string => typeof item === 'string' && item.length > 0);
    if (list.length) return [...new Set(list)];
  }
  return [];
}

/** 把 /object_info 解析成模型清单（checkpoint / UNET / LoRA / VAE / CLIP / ControlNet） */
export function extractModelCatalog(objectInfo: unknown): ComfyModelCatalog {
  const catalog = emptyModelCatalog();
  if (!isPlainObject(objectInfo)) return catalog;
  const info = objectInfo as Record<string, unknown>;
  // checkpoint：兼容 CheckpointLoaderSimple / CheckpointLoader
  const checkpointLoaders = Object.keys(info).filter((key) => /^CheckpointLoader/.test(key));
  for (const loader of checkpointLoaders) {
    catalog.checkpoints.push(...comboOptions(info, loader, 'ckpt_name'));
  }
  catalog.unets = comboOptions(info, 'UNETLoader', 'unet_name');
  catalog.loras = [
    ...comboOptions(info, 'LoraLoader', 'lora_name'),
    ...comboOptions(info, 'LoraLoaderModelOnly', 'lora_name'),
  ];
  catalog.vae = comboOptions(info, 'VAELoader', 'vae_name');
  catalog.clip = [
    ...comboOptions(info, 'CLIPLoader', 'clip_name'),
    ...comboOptions(info, 'DualCLIPLoader', 'clip_name1'),
    ...comboOptions(info, 'DualCLIPLoader', 'clip_name2'),
    ...comboOptions(info, 'TripleCLIPLoader', 'clip_name1'),
    ...comboOptions(info, 'TripleCLIPLoader', 'clip_name2'),
    ...comboOptions(info, 'TripleCLIPLoader', 'clip_name3'),
  ];
  catalog.controlnets = [
    ...comboOptions(info, 'ControlNetLoader', 'control_net_name'),
    ...comboOptions(info, 'DiffControlNetLoader', 'control_net_name'),
  ];
  for (const key of Object.keys(catalog) as Array<keyof ComfyModelCatalog>) {
    catalog[key] = [...new Set(catalog[key])];
  }
  return catalog;
}

interface ModelCatalogCacheEntry {
  at: number;
  models: ComfyModelCatalog;
}
const modelCatalogCache = new Map<string, ModelCatalogCacheEntry>();
const MODEL_CACHE_TTL_MS = 60_000;

function rememberModelCatalog(baseUrl: string, models: ComfyModelCatalog): void {
  modelCatalogCache.set(baseUrl, { at: now(), models });
}

/** 读取 ComfyUI 模型清单（60s 缓存；失败抛 ComfyUnreachableError / Error） */
export async function fetchComfyModels(options: ComfyClientOptions): Promise<ComfyModelCatalog> {
  const base = normalizeComfyBaseUrl(options.baseUrl);
  const cached = modelCatalogCache.get(base);
  if (cached && now() - cached.at < MODEL_CACHE_TTL_MS) return cached.models;
  const res = await comfyFetch(options, '/object_info', {}, 20000);
  if (!res.ok) throw new Error(`ComfyUI /object_info 返回 HTTP ${res.status}`);
  const data = await readJsonLoose(res);
  const models = extractModelCatalog(data);
  rememberModelCatalog(base, models);
  return models;
}

/** 读取 ComfyUI 可用 checkpoint 列表（checkpoints 的便捷入口） */
export async function fetchComfyCheckpoints(options: ComfyClientOptions): Promise<string[]> {
  const models = await fetchComfyModels(options);
  return models.checkpoints;
}

/** 把 /queue 的原始返回规整成 ComfyQueueStatus（真实 ComfyUI 每项是数组） */
export function parseComfyQueue(raw: unknown): ComfyQueueStatus {
  const out = emptyQueueStatus();
  if (!isPlainObject(raw)) return out;
  const payload = raw as Record<string, unknown>;
  const readList = (value: unknown, state: 'running' | 'pending'): ComfyQueueItem[] => {
    if (!Array.isArray(value)) return [];
    const items: ComfyQueueItem[] = [];
    for (const entry of value) {
      if (Array.isArray(entry)) {
        const promptId = typeof entry[1] === 'string' ? entry[1] : '';
        if (!promptId) continue;
        const prompt = isPlainObject(entry[2]) ? (entry[2] as Record<string, unknown>) : {};
        items.push({
          promptId,
          number: toNumber(entry[0]),
          state,
          nodeCount: Object.keys(prompt).length,
        });
        continue;
      }
      if (!isPlainObject(entry)) continue;
      const item = entry as Record<string, unknown>;
      const promptId =
        typeof item.prompt_id === 'string'
          ? item.prompt_id
          : typeof item.promptId === 'string'
            ? item.promptId
            : '';
      if (!promptId) continue;
      const prompt = isPlainObject(item.prompt) ? (item.prompt as Record<string, unknown>) : {};
      items.push({ promptId, number: toNumber(item.number), state, nodeCount: Object.keys(prompt).length });
    }
    return items;
  };
  const running = readList(payload.queue_running, 'running');
  const pending = readList(payload.queue_pending, 'pending');
  out.running = running.length;
  out.pending = pending.length;
  out.total = running.length + pending.length;
  out.items = [...running, ...pending];
  return out;
}

/** 读取 ComfyUI 当前队列（运行中 + 排队中） */
export async function fetchComfyQueue(options: ComfyClientOptions): Promise<ComfyQueueStatus> {
  const res = await comfyFetch(options, '/queue', {}, 8000);
  if (!res.ok) throw new Error(`ComfyUI /queue 返回 HTTP ${res.status}`);
  return parseComfyQueue(await readJsonLoose(res));
}

/** 队列操作结果：成功标志 + 操作后的最新队列（尽力而为） */
export interface ComfyQueueMutationResult {
  ok: boolean;
  requested: string[] | 'all';
  queue: ComfyQueueStatus;
  error?: string;
}

async function postComfyQueue(options: ComfyClientOptions, body: Record<string, unknown>): Promise<boolean> {
  try {
    const res = await comfyFetch(
      options,
      '/queue',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      8000,
    );
    return res.ok;
  } catch {
    return false;
  }
}

/** 从 ComfyUI 队列删除指定 prompt（排队中 / 运行中都会从队列移除；运行中的执行需 /interrupt 才停） */
export async function deleteComfyQueueItems(
  options: ComfyClientOptions,
  promptIds: string[],
): Promise<ComfyQueueMutationResult> {
  const ids = [...new Set(promptIds.map((id) => id.trim()).filter(Boolean))].slice(0, 100);
  const ok = ids.length ? await postComfyQueue(options, { delete: ids }) : false;
  let queue: ComfyQueueStatus;
  let error: string | undefined;
  try {
    queue = await fetchComfyQueue(options);
  } catch (err) {
    queue = emptyQueueStatus();
    error = errorMessage(err);
  }
  return { ok, requested: ids, queue, ...(error ? { error } : {}) };
}

/** 清空 ComfyUI 队列（不管是谁提交的；运行中的项需 /interrupt 才停） */
export async function clearComfyQueue(options: ComfyClientOptions): Promise<ComfyQueueMutationResult> {
  const ok = await postComfyQueue(options, { clear: true });
  let queue: ComfyQueueStatus;
  let error: string | undefined;
  try {
    queue = await fetchComfyQueue(options);
  } catch (err) {
    queue = emptyQueueStatus();
    error = errorMessage(err);
  }
  return { ok, requested: 'all', queue, ...(error ? { error } : {}) };
}

/** 模型清单接口的数据结构（GET /api/media/comfy/models） */
export interface ComfyModelsStatus {
  online: boolean;
  baseUrl: string;
  checkedAt: number;
  models: ComfyModelCatalog;
  counts: Record<keyof ComfyModelCatalog, number>;
  error: string | null;
}

function catalogCounts(models: ComfyModelCatalog): Record<keyof ComfyModelCatalog, number> {
  return {
    checkpoints: models.checkpoints.length,
    unets: models.unets.length,
    loras: models.loras.length,
    vae: models.vae.length,
    clip: models.clip.length,
    controlnets: models.controlnets.length,
  };
}

/** 单独读取模型清单（失败降级为空列表 + 中文 error，不抛 500） */
export async function fetchComfyModelsStatus(options: ComfyClientOptions): Promise<ComfyModelsStatus> {
  const base = normalizeComfyBaseUrl(options.baseUrl);
  const checkedAt = now();
  try {
    const models = await fetchComfyModels(options);
    return { online: true, baseUrl: base, checkedAt, models, counts: catalogCounts(models), error: null };
  } catch (err) {
    const empty = emptyModelCatalog();
    return {
      online: false,
      baseUrl: base,
      checkedAt,
      models: empty,
      counts: catalogCounts(empty),
      error: `读取 ComfyUI 模型清单失败：${errorMessage(err)}`,
    };
  }
}

/**
 * 读取 ComfyUI 状态：版本、显卡、显存、模型清单（checkpoint/UNET/LoRA/VAE/CLIP/ControlNet）、当前队列。
 * /system_stats、/object_info、/queue 任一失败都只降级对应字段，不抛异常（供 GET /api/media/comfy/status）。
 */
export async function fetchComfyStatus(options: ComfyClientOptions): Promise<ComfyStatus> {
  const base = normalizeComfyBaseUrl(options.baseUrl);
  const checkedAt = now();
  let online = false;
  let version: string | null = null;
  let devices: ComfyDeviceInfo[] = [];
  let models = emptyModelCatalog();
  let queue = emptyQueueStatus();
  let error: string | null = null;

  const [statsResult, objectResult, queueResult] = await Promise.allSettled([
    (async () => {
      const res = await comfyFetch(options, '/system_stats', {}, 6000);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await readJsonLoose(res)) as SystemStatsPayload | null;
    })(),
    (async () => {
      const res = await comfyFetch(options, '/object_info', {}, 20000);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await readJsonLoose(res);
    })(),
    (async () => {
      const res = await comfyFetch(options, '/queue', {}, 8000);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await readJsonLoose(res);
    })(),
  ]);

  if (statsResult.status === 'fulfilled') {
    const payload = statsResult.value ?? {};
    online = true;
    const rawVersion = payload.system?.comfyui_version;
    version = typeof rawVersion === 'string' && rawVersion.trim() ? rawVersion.trim() : null;
    devices = parseDevices(payload);
  } else {
    const reason = statsResult.reason;
    const detail = reason instanceof ComfyUnreachableError ? reason.detail : errorMessage(reason);
    error = `ComfyUI 未启动：无法连接 ${base}（${detail}）。请先运行 ComfyUI（默认 8188 端口），或在「设置 → 模型与厂商 → ComfyUI」里改 Base URL。`;
  }

  if (objectResult.status === 'fulfilled') {
    models = extractModelCatalog(objectResult.value);
    rememberModelCatalog(base, models);
  } else if (online) {
    const reason = objectResult.reason;
    error = `ComfyUI 已连接，但读取 /object_info 失败：${errorMessage(reason)}`;
  }

  if (queueResult.status === 'fulfilled') {
    queue = parseComfyQueue(queueResult.value);
  }
  // /queue 失败只降级队列字段（不影响在线状态 / 出图）

  let templateCount = 0;
  try {
    templateCount = listComfyTemplates().length;
  } catch {
    templateCount = 0;
  }

  return {
    online,
    baseUrl: base,
    checkedAt,
    version,
    devices,
    checkpoints: models.checkpoints,
    models,
    queue,
    recommended: buildComfyRecommendation(devices),
    templateCount,
    error,
  };
}

/* ------------------------------------------------------------------ 提交 / 轮询 / 下载 */

interface PromptResponse {
  prompt_id?: string;
  number?: number;
  node_errors?: Record<string, unknown>;
  error?: { type?: string; message?: string; details?: string } | string;
}

function summarizeNodeErrors(nodeErrors: Record<string, unknown> | undefined): string {
  if (!nodeErrors) return '';
  const parts: string[] = [];
  for (const [nodeId, raw] of Object.entries(nodeErrors)) {
    if (!isPlainObject(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const classType = typeof entry.class_type === 'string' ? `（${entry.class_type}）` : '';
    const errors = Array.isArray(entry.errors) ? entry.errors : [];
    const messages = errors
      .map((item) => {
        if (!isPlainObject(item)) return '';
        const data = item as Record<string, unknown>;
        return [data.message, data.details].filter((part) => typeof part === 'string' && part).join('：');
      })
      .filter(Boolean)
      .join('；');
    parts.push(`节点 ${nodeId}${classType}${messages ? `：${messages}` : ''}`);
  }
  return parts.join('；').slice(0, 600);
}

/** 提交工作流，返回 prompt_id */
export async function queueComfyWorkflow(
  options: ComfyClientOptions,
  workflow: Record<string, unknown>,
  clientId?: string,
): Promise<string> {
  const body = { prompt: workflow, client_id: clientId ?? uid('comfy') };
  const res = await comfyFetch(
    options,
    '/prompt',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    options.requestTimeoutMs ?? 60000,
  );
  const text = await res.text().catch(() => '');
  let data: PromptResponse = {};
  try {
    data = text ? (JSON.parse(text) as PromptResponse) : {};
  } catch {
    if (!res.ok) {
      throw new Error(
        `ComfyUI 拒绝了工作流（HTTP ${res.status}）：${text.slice(0, 300) || '无返回'}。请确认工作流里引用的模型文件在本机存在。`,
      );
    }
    throw new Error('ComfyUI /prompt 返回的不是 JSON，可能地址填错了（应指向 ComfyUI 服务，不是前端页面）。');
  }
  if (!res.ok) {
    const detail = summarizeNodeErrors(data.node_errors) || (typeof data.error === 'string' ? data.error : data.error?.message) || '';
    throw new Error(
      `ComfyUI 拒绝了工作流（HTTP ${res.status}）：${detail || text.slice(0, 300) || '无返回'}。` +
        '通常是模板里引用的模型文件（checkpoint / unet / vae / lora）在本机不存在。',
    );
  }
  if (data.error) {
    const detail =
      typeof data.error === 'string'
        ? data.error
        : [data.error.message, data.error.details].filter(Boolean).join(' ');
    throw new Error(`ComfyUI 执行前校验失败：${detail || '未知错误'}`);
  }
  const nodeErrorSummary = summarizeNodeErrors(data.node_errors);
  if (nodeErrorSummary) {
    throw new Error(`ComfyUI 节点参数有误：${nodeErrorSummary}`);
  }
  if (!data.prompt_id) {
    throw new Error(`ComfyUI 没有返回 prompt_id（返回内容：${text.slice(0, 200)}）`);
  }
  return data.prompt_id;
}

/** 旧导出名（兼容）：提交工作流 */
export const queueWorkflow = queueComfyWorkflow;

export interface ComfyImageRef {
  filename: string;
  subfolder?: string;
  type?: string;
}

interface ComfyHistoryOutput {
  images?: ComfyImageRef[];
  gifs?: ComfyImageRef[];
  videos?: ComfyImageRef[];
  [key: string]: unknown;
}

interface ComfyHistoryEntry {
  outputs?: Record<string, ComfyHistoryOutput>;
  status?: {
    status_str?: string;
    completed?: boolean;
    messages?: unknown;
  };
}

/** history.outputs 里的 images / gifs / videos 三类产出统一收集 */
function collectHistoryOutputs(entry: ComfyHistoryEntry): ComfyImageRef[] {
  const out: ComfyImageRef[] = [];
  const seen = new Set<string>();
  for (const nodeOutput of Object.values(entry.outputs ?? {})) {
    if (!isPlainObject(nodeOutput)) continue;
    for (const key of ['images', 'gifs', 'videos'] as const) {
      const list = (nodeOutput as Record<string, unknown>)[key];
      if (!Array.isArray(list)) continue;
      for (const raw of list) {
        if (!isPlainObject(raw)) continue;
        const item = raw as Record<string, unknown>;
        if (typeof item.filename !== 'string' || !item.filename) continue;
        const key2 = `${typeof item.subfolder === 'string' ? item.subfolder : ''}/${item.filename}/${typeof item.type === 'string' ? item.type : 'output'}`;
        if (seen.has(key2)) continue;
        seen.add(key2);
        out.push({
          filename: item.filename,
          subfolder: typeof item.subfolder === 'string' ? item.subfolder : '',
          type: typeof item.type === 'string' ? item.type : 'output',
        });
      }
    }
  }
  return out;
}

function summarizeHistoryError(status: NonNullable<ComfyHistoryEntry['status']>): string {
  const messages = Array.isArray(status.messages) ? status.messages : [];
  for (const message of messages) {
    if (!Array.isArray(message) || message.length < 2) continue;
    const [eventName, payload] = message as [unknown, unknown];
    if (eventName !== 'execution_error' || !isPlainObject(payload)) continue;
    const data = payload as Record<string, unknown>;
    const nodeId = typeof data.node_id === 'string' ? data.node_id : '';
    const nodeType = typeof data.node_type === 'string' ? data.node_type : '';
    const exceptionMessage =
      typeof data.exception_message === 'string'
        ? data.exception_message
        : typeof data.exception_type === 'string'
          ? data.exception_type
          : '';
    const where = nodeId ? `节点 ${nodeId}${nodeType ? `（${nodeType}）` : ''}` : nodeType || '工作流';
    return `${where}执行出错：${exceptionMessage || '未知异常'}`;
  }
  try {
    return JSON.stringify(status.messages ?? {}).slice(0, 400);
  } catch {
    return '未知错误';
  }
}

/* ------------------------------ 取消：活动 prompt 登记 + /interrupt ------------------------------ */

interface ActivePromptEntry {
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  promptId: string;
}

/** jobId → ComfyUI prompt_id（取消时从路由直接 /interrupt） */
const activePrompts = new Map<string, ActivePromptEntry>();

function registerActivePrompt(jobId: string, options: ComfyClientOptions, promptId: string): void {
  activePrompts.set(jobId, {
    baseUrl: normalizeComfyBaseUrl(options.baseUrl),
    apiKey: options.apiKey,
    headers: options.headers,
    promptId,
  });
}

function unregisterActivePrompt(jobId: string): void {
  activePrompts.delete(jobId);
}

/** 向 ComfyUI 发 POST /interrupt（尽力而为，不抛错） */
export async function interruptComfy(options: ComfyClientOptions): Promise<boolean> {
  try {
    const res = await comfyFetch(options, '/interrupt', { method: 'POST' }, 5000);
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * 取消一个 ComfyUI prompt（尽力而为，不抛错）：
 * 1. 先查 `/queue` 判断它是「排队中」还是「运行中」；
 * 2. **排队中**：只 `POST /queue {delete:[prompt_id]}`，绝不 `/interrupt`（避免误杀别人正在跑的任务）；
 * 3. **运行中**：`/interrupt` 打断当前执行（ComfyUI 的 interrupt 是全局的，没有按 id 的接口）；
 * 4. 查不到队列（完成/已被清）或队列查询失败：退回「delete + interrupt」两步尽力而为。
 * 返回取消方式，便于路由日志与测试观察。
 */
export async function cancelComfyPrompt(
  options: ComfyClientOptions,
  promptId: string,
): Promise<{ queueRemoved: boolean; interrupted: boolean; mode: 'queued' | 'running' | 'unknown' }> {
  let queue: ComfyQueueStatus | null = null;
  try {
    queue = await fetchComfyQueue(options);
  } catch {
    queue = null;
  }
  if (queue) {
    const item = queue.items.find((entry) => entry.promptId === promptId);
    if (!item) {
      // 已经完成 / 不在队列：无需 interrupt（避免误杀别人的任务）
      return { queueRemoved: false, interrupted: false, mode: 'unknown' };
    }
    if (item.state === 'pending') {
      const removed = await postComfyQueue(options, { delete: [promptId] });
      return { queueRemoved: removed, interrupted: false, mode: 'queued' };
    }
    const interrupted = await interruptComfy(options);
    return { queueRemoved: false, interrupted, mode: 'running' };
  }
  // 队列查询失败：退化到「先删再中断」的尽力而为路径
  const removed = await postComfyQueue(options, { delete: [promptId] });
  const interrupted = await interruptComfy(options);
  return { queueRemoved: removed, interrupted, mode: 'unknown' };
}

/** 路由取消任务时调用：按 jobId 找到 prompt，先从 /queue 删排队项，再 /interrupt（尽力而为） */
export async function interruptActiveComfyJob(jobId: string): Promise<boolean> {
  const entry = activePrompts.get(jobId);
  if (!entry) return false;
  const result = await cancelComfyPrompt(
    {
      baseUrl: entry.baseUrl,
      apiKey: entry.apiKey,
      headers: entry.headers,
      requestTimeoutMs: 5000,
    },
    entry.promptId,
  );
  return result.queueRemoved || result.interrupted;
}

/* ------------------------------ WebSocket 进度（可选，失败就只轮询） ------------------------------ */

interface LooseWebSocket {
  addEventListener?: (type: string, listener: (event: { data?: unknown }) => void) => void;
  close?: () => void;
}

/** 连接 ComfyUI /ws 读取真实采样进度；连不上 / 不支持时静默降级为轮询。返回清理函数 */
function startComfyWebSocket(
  options: ComfyClientOptions,
  clientId: string,
  promptId: string,
  onEvent: (eventType: string, data: Record<string, unknown>) => void,
): () => void {
  const Ctor = (globalThis as unknown as { WebSocket?: new (url: string) => LooseWebSocket }).WebSocket;
  if (typeof Ctor !== 'function' || !clientId) return () => {};
  const base = normalizeComfyBaseUrl(options.baseUrl);
  let ws: LooseWebSocket;
  try {
    ws = new Ctor(`${base.replace(/^http/i, 'ws')}/ws?clientId=${encodeURIComponent(clientId)}`);
  } catch {
    return () => {};
  }
  ws.addEventListener?.('message', (event) => {
    if (typeof event.data !== 'string') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!isPlainObject(parsed)) return;
    const message = parsed as Record<string, unknown>;
    const type = typeof message.type === 'string' ? message.type : '';
    if (!type) return;
    const data = isPlainObject(message.data) ? (message.data as Record<string, unknown>) : {};
    const pid = typeof data.prompt_id === 'string' ? data.prompt_id : typeof message.prompt_id === 'string' ? message.prompt_id : '';
    if (pid && promptId && pid !== promptId) return;
    onEvent(type, data);
  });
  ws.addEventListener?.('error', () => {
    /* 连接失败：忽略，轮询兜底 */
  });
  return () => {
    try {
      ws.close?.();
    } catch {
      /* ignore */
    }
  };
}

export interface ComfyWaitOptions {
  timeoutMs?: number;
  onProgress?: ComfyProgress;
  /** 每轮轮询前检查：任务已被取消 / 删除时返回 true */
  isCanceled?: () => boolean;
  clientId?: string;
  pollIntervalMs?: number;
  /** 关掉 WebSocket（测试 / 排错用） */
  useWebSocket?: boolean;
  /** 进度提示里用的名词：图片 / 视频 */
  label?: string;
}

/**
 * 轮询 /history/{prompt_id} 直到产出文件或超时（图像默认 180s / 视频 900s）。
 * 可选接 WebSocket /ws 读 progress 事件，得到真实采样进度；连不上就只用轮询估算。
 */
export async function waitForComfyCompletion(
  options: ComfyClientOptions,
  promptId: string,
  wait: ComfyWaitOptions = {},
): Promise<ComfyImageRef[]> {
  const timeoutMs = wait.timeoutMs ?? COMFY_IMAGE_TIMEOUT_MS;
  const pollMs = Math.max(250, wait.pollIntervalMs ?? DEFAULT_POLL_MS);
  const label = wait.label ?? '图片';
  const startedAt = Date.now();
  let polls = 0;
  let lastProgress = 0.2;
  let wsErrorDetail: string | null = null;

  const report = (progress: number, note?: string) => {
    const next = Math.min(0.92, Math.max(0.2, progress));
    if (next > lastProgress + 0.001) {
      lastProgress = next;
      wait.onProgress?.(next, note);
    }
  };

  // 长任务（视频）轮询可能被 429/网络问题拉长间隔；取消检查按 400ms 切片，保证取消后尽快停下
  const throwCanceled = async (): Promise<never> => {
    await cancelComfyPrompt(options, promptId);
    throw new ComfyCanceledError(`任务已取消（已请求 ComfyUI 移除/中断 prompt ${promptId.slice(0, 8)}）`);
  };
  const sleepWithCancel = async (ms: number): Promise<void> => {
    const deadline = Date.now() + Math.max(0, ms);
    while (Date.now() < deadline) {
      if (wait.isCanceled?.()) await throwCanceled();
      await sleep(Math.min(400, Math.max(20, deadline - Date.now())));
    }
    if (wait.isCanceled?.()) await throwCanceled();
  };

  let currentDelayMs = pollMs;
  let consecutiveNetworkErrors = 0;
  let transientServerErrors = 0;
  let rateLimitHits = 0;
  const backoff = (from: number) => Math.min(8000, Math.max(pollMs, from * 2));

  const stopWs =
    wait.useWebSocket === false
      ? () => {}
      : startComfyWebSocket(options, wait.clientId ?? '', promptId, (eventType, data) => {
          if (eventType === 'progress') {
            const value = toNumber(data.value);
            const max = toNumber(data.max);
            if (max > 0) report(0.3 + 0.62 * (value / max), `采样进度 ${Math.round(value)}/${Math.round(max)}`);
            return;
          }
          if (eventType === 'executing') {
            const node = data.node;
            if (typeof node === 'string' && node) report(lastProgress, `正在执行节点 ${node}`);
            return;
          }
          if (eventType === 'execution_start') {
            report(lastProgress, 'ComfyUI 开始执行工作流');
            return;
          }
          if (eventType === 'execution_error') {
            const nodeId = typeof data.node_id === 'string' ? data.node_id : '';
            const nodeType = typeof data.node_type === 'string' ? data.node_type : '';
            const message = typeof data.exception_message === 'string' ? data.exception_message : '';
            wsErrorDetail = `${nodeId ? `节点 ${nodeId}` : ''}${nodeType ? `（${nodeType}）` : ''}${message ? `：${message}` : ''}`;
          }
        });

  try {
    while (Date.now() - startedAt < timeoutMs) {
      await sleepWithCancel(polls === 0 ? Math.min(600, pollMs) : currentDelayMs);
      polls += 1;

      let res: Response;
      try {
        res = await comfyFetch(options, `/history/${encodeURIComponent(promptId)}`, {}, 15000);
      } catch (err) {
        consecutiveNetworkErrors += 1;
        if (consecutiveNetworkErrors >= 5) throw err;
        currentDelayMs = backoff(currentDelayMs);
        report(
          Math.min(0.88, 0.3 + polls * 0.008),
          `ComfyUI 轮询中断，${(currentDelayMs / 1000).toFixed(0)} 秒后重试（${errorMessage(err).slice(0, 60)}）`,
        );
        continue;
      }
      consecutiveNetworkErrors = 0;

      // 429：ComfyUI / 反向代理限流，指数退避（1s → 2s → 4s → 8s 封顶）
      if (res.status === 429) {
        rateLimitHits += 1;
        currentDelayMs = backoff(currentDelayMs);
        const retryAfter = Number(res.headers.get('retry-after') ?? '');
        if (Number.isFinite(retryAfter) && retryAfter > 0) {
          currentDelayMs = Math.min(8000, Math.max(currentDelayMs, retryAfter * 1000));
        }
        report(
          Math.min(0.88, 0.3 + polls * 0.008),
          `ComfyUI 限流（429，第 ${rateLimitHits} 次），${(currentDelayMs / 1000).toFixed(0)} 秒后重试`,
        );
        continue;
      }
      if (res.status === 404 || res.status === 425) {
        currentDelayMs = pollMs;
        report(Math.min(0.88, 0.3 + polls * 0.015), '排队 / 生成中…');
        continue;
      }
      if (!res.ok) {
        // 5xx 视为 ComfyUI 短暂异常，退避重试 3 次后再报错
        if (res.status >= 500 && transientServerErrors < 3) {
          transientServerErrors += 1;
          currentDelayMs = backoff(currentDelayMs);
          report(
            Math.min(0.88, 0.3 + polls * 0.008),
            `ComfyUI 暂时异常（HTTP ${res.status}），${(currentDelayMs / 1000).toFixed(0)} 秒后重试`,
          );
          continue;
        }
        throw new Error(`ComfyUI 查询任务失败（HTTP ${res.status}）：请确认 ComfyUI 仍在运行。`);
      }
      transientServerErrors = 0;
      currentDelayMs = pollMs;
      const data = (await readJsonLoose(res)) as Record<string, ComfyHistoryEntry> | null;
      if (!data || typeof data !== 'object') continue;
      const entry = data[promptId];
      if (!entry) {
        report(Math.min(0.88, 0.3 + polls * 0.015), `排队 / 生成${label}中…`);
        continue;
      }
      const status = entry.status ?? {};
      if (status.status_str === 'error') {
        const detail = summarizeHistoryError(status) || wsErrorDetail || '未知错误';
        throw new Error(`ComfyUI 工作流执行失败：${detail}`);
      }
      const files = collectHistoryOutputs(entry);
      if (files.length) {
        report(0.92, 'ComfyUI 生成完成，开始下载产出');
        return files;
      }
      if (status.completed) {
        throw new Error(
          `ComfyUI 工作流执行完了，但没有产出文件。请确认模板里有 SaveImage / SaveVideo / SaveAnimatedWEBP / VHS_VideoCombine 等输出节点。`,
        );
      }
      report(Math.min(0.88, 0.3 + polls * 0.015), `生成${label}中…`);
    }
    const rateLimitNote = rateLimitHits ? `（轮询期间被限流 ${rateLimitHits} 次，已指数退避）` : '';
    throw new Error(
      `ComfyUI 出${label}超时（${Math.round(timeoutMs / 1000)} 秒）${rateLimitNote}。可能是显卡在排队或步数/分辨率太高，` +
        '可以稍后在 ComfyUI 队列里查看，或调小分辨率 / 步数 / 帧数后重试。',
    );
  } finally {
    stopWs();
  }
}

/** 旧导出名（兼容）：轮询直到完成 */
export function waitForCompletion(
  options: ComfyClientOptions,
  promptId: string,
  options2: { timeoutMs?: number; onProgress?: ComfyProgress } = {},
): Promise<ComfyImageRef[]> {
  return waitForComfyCompletion(options, promptId, {
    timeoutMs: options2.timeoutMs,
    onProgress: options2.onProgress,
    useWebSocket: false,
  });
}

/* ------------------------------ 产出下载 ------------------------------ */

const IMAGE_OUTPUT_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'avif', 'svg']);
/** 按目录约定：mp4/webm/gif 等视频类产出写 data/media/videos */
const VIDEO_OUTPUT_EXT = new Set(['mp4', 'webm', 'mov', 'mkv', 'm4v', 'gif']);

export interface ComfyOutputFile {
  buffer: Buffer;
  filename: string;
  subfolder: string;
  type: string;
  ext: string;
  mime: string;
  kind: 'image' | 'video';
}

function sniffOutputMedia(
  filename: string,
  contentType: string,
  buffer: Buffer,
): { ext: string; mime: string; kind: 'image' | 'video' } {
  const head = buffer.subarray(0, 16);
  const ascii = (start: number, end: number) => buffer.toString('ascii', start, end);
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
    return { ext: 'png', mime: 'image/png', kind: 'image' };
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg', kind: 'image' };
  }
  if (buffer.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp', kind: 'image' };
  }
  if (buffer.length >= 4 && ascii(0, 4) === 'GIF8') {
    return { ext: 'gif', mime: 'image/gif', kind: 'video' };
  }
  if (buffer.length >= 8 && ascii(4, 8) === 'ftyp') {
    return { ext: 'mp4', mime: 'video/mp4', kind: 'video' };
  }
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    return { ext: 'webm', mime: 'video/webm', kind: 'video' };
  }
  const rawExt = extOf(filename);
  const ext = rawExt === 'jpeg' ? 'jpg' : rawExt || 'png';
  const knownMime = mimeOf(`file.${ext}`);
  const mime = knownMime !== 'application/octet-stream' ? knownMime : contentType || 'application/octet-stream';
  const kind = VIDEO_OUTPUT_EXT.has(ext) ? 'video' : 'image';
  if (!IMAGE_OUTPUT_EXT.has(ext) && contentType.startsWith('video/')) return { ext, mime: contentType, kind: 'video' };
  return { ext, mime, kind };
}

/** 通过 /view 下载 ComfyUI 产出（图片 / 视频 / gif） */
export async function downloadComfyOutput(
  options: ComfyClientOptions,
  file: ComfyImageRef,
): Promise<ComfyOutputFile> {
  const query = new URLSearchParams({
    filename: file.filename,
    subfolder: file.subfolder ?? '',
    type: file.type ?? 'output',
  });
  const res = await comfyFetch(options, `/view?${query.toString()}`, {}, 180000);
  if (!res.ok) {
    throw new Error(`ComfyUI 产出下载失败（HTTP ${res.status}）：${file.filename}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  if (!buffer.length) throw new Error(`ComfyUI 返回了空文件：${file.filename}`);
  const contentType = res.headers.get('content-type') ?? '';
  const media = sniffOutputMedia(file.filename, contentType, buffer);
  return {
    buffer,
    filename: file.filename,
    subfolder: file.subfolder ?? '',
    type: file.type ?? 'output',
    ext: media.ext,
    mime: media.mime,
    kind: media.kind,
  };
}

/** 旧导出名（兼容）：下载图片 */
export async function downloadOutputImage(
  options: ComfyClientOptions,
  image: ComfyImageRef,
): Promise<ComfyOutputFile> {
  return downloadComfyOutput(options, image);
}

/** 识别参考图格式（只放行 ComfyUI LoadImage 支持的光栅格式；SVG / 未知格式拒绝） */
export function detectComfyRefImageFormat(buffer: Buffer): 'png' | 'jpg' | 'webp' | 'gif' | 'bmp' | null {
  if (!buffer || buffer.length < 4) return null;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return 'webp';
  }
  if (buffer.toString('ascii', 0, 4) === 'GIF8') return 'gif';
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'bmp';
  return null;
}

/**
 * 读取参考图尺寸（PNG / JPEG / GIF / BMP / WebP），只解析文件头，不依赖第三方库。
 * 读不出来返回 null（例如少见的 WebP 变体）——调用方退回请求里的 width/height。
 */
export function readComfyRefImageSize(buffer: Buffer): { width: number; height: number } | null {
  if (!buffer || buffer.length < 16) return null;
  const format = detectComfyRefImageFormat(buffer);
  const valid = (width: number, height: number) =>
    Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : null;
  if (format === 'png') {
    // IHDR：宽高是自偏移 16 起的两个大端 uint32
    return valid(buffer.readUInt32BE(16), buffer.readUInt32BE(20));
  }
  if (format === 'gif') {
    return valid(buffer.readUInt16LE(6), buffer.readUInt16LE(8));
  }
  if (format === 'bmp') {
    return valid(Math.abs(buffer.readInt32LE(18)), Math.abs(buffer.readInt32LE(22)));
  }
  if (format === 'jpg') {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1];
      // SOF0–SOF15（除 DHT 0xC4 / JPG 0xC8 / DAC 0xCC）：段内 +5 起是 高度(2B) 宽度(2B)
      const isSof =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      const length = buffer.readUInt16BE(offset + 2);
      if (isSof && length >= 7 && offset + 9 <= buffer.length) {
        return valid(buffer.readUInt16BE(offset + 7), buffer.readUInt16BE(offset + 5));
      }
      if (length < 2) return null;
      offset += 2 + length;
    }
    return null;
  }
  if (format === 'webp') {
    const chunk = buffer.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && buffer.length >= 30) {
      const width = 1 + buffer.readUIntLE(24, 3);
      const height = 1 + buffer.readUIntLE(27, 3);
      return valid(width, height);
    }
    if (chunk === 'VP8L' && buffer.length >= 25) {
      const bits = buffer.readUInt32LE(21);
      return valid((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
    if (chunk === 'VP8 ' && buffer.length >= 30) {
      return valid(buffer.readUInt16LE(26) & 0x3fff, buffer.readUInt16LE(28) & 0x3fff);
    }
    return null;
  }
  return null;
}

/**
 * 把参考图尺寸换算成「保持比例、最长边 longEdge」的目标宽高，并对齐到 8 的倍数
 * （SDXL 的 VAE 需要 /8；不对齐会在 VAEEncode 里补边，反而出现边缘伪影）。
 */
export function fitComfyRefImageSize(
  size: { width: number; height: number },
  longEdge: number = COMFY_CHAR_SHEET_LONG_EDGE,
): { width: number; height: number } {
  const target = Math.max(64, Math.trunc(longEdge));
  const longest = Math.max(size.width, size.height);
  const scale = longest > 0 ? target / longest : 1;
  const align8 = (value: number) => Math.max(64, Math.round((value * scale) / 8) * 8);
  return { width: align8(size.width), height: align8(size.height) };
}

/** 上传参考图到 ComfyUI 的 input 目录，返回可用于 LoadImage 的文件名（可能含子目录） */
export async function uploadInputImage(
  options: ComfyClientOptions,
  buffer: Buffer,
  filename: string,
): Promise<string> {
  if (!buffer.length) {
    throw new ComfyConfigError('参考图是空文件，请重新上传。', 400);
  }
  if (buffer.length > COMFY_MAX_UPLOAD_BYTES) {
    const sizeMb = (buffer.length / 1024 / 1024).toFixed(1);
    throw new ComfyConfigError(
      `参考图太大（${sizeMb} MB）：ComfyUI 接入最多支持 ${Math.round(COMFY_MAX_UPLOAD_BYTES / 1024 / 1024)} MB。` +
        '请压缩或缩小图片后重试。',
      400,
      { hint: '建议参考图长边不超过 2048px、文件控制在 5MB 内，生成速度也更快。' },
    );
  }
  const format = detectComfyRefImageFormat(buffer);
  if (!format) {
    throw new ComfyConfigError(
      '参考图格式不支持：ComfyUI 的 LoadImage 只接受 PNG / JPG / WEBP / GIF / BMP，请转换格式后重试。',
      400,
      { hint: 'SVG / HEIC / TIFF 等格式请先转成 PNG；星巢图像页上传的参考图一般已是 PNG/JPG。' },
    );
  }
  const fallbackName = `starnest-ref-${uid('img')}.${format}`;
  const safeFilename = (filename || '').replace(/[^\w.-]+/g, '_') || fallbackName;
  const form = new FormData();
  form.append('image', new Blob([new Uint8Array(buffer)], { type: mimeOf(safeFilename) }), safeFilename);
  form.append('overwrite', 'true');
  form.append('type', 'input');
  const res = await comfyFetch(options, '/upload/image', { method: 'POST', body: form }, 60000);
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`ComfyUI 参考图上传失败（HTTP ${res.status}）：${text.slice(0, 200) || '无返回'}`);
  }
  let data: { name?: string; subfolder?: string } = {};
  try {
    data = text ? (JSON.parse(text) as { name?: string; subfolder?: string }) : {};
  } catch {
    throw new Error('ComfyUI /upload/image 返回的不是 JSON，请确认地址正确。');
  }
  if (!data.name) throw new Error('ComfyUI 参考图上传没有返回文件名。');
  return data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
}

/* ------------------------------------------------------------------ 高层一次生成 */

export interface ComfyRunInput {
  kind: ComfyKind;
  options: ComfyClientOptions;
  templateId?: string;
  prompt: string;
  negative?: string;
  seed: number;
  width: number;
  height: number;
  steps?: number;
  /** 覆盖 {{STEPS_HALF}}（默认 floor(steps/2)，Wan2.2 双采样器用） */
  stepsHalf?: number;
  cfg?: number;
  batch?: number;
  duration?: number;
  fps?: number;
  checkpoint?: string;
  /** LoRA 文件名；模板使用 {{LORA}} 且未提供时自动取 ComfyUI 第一个 */
  lora?: string;
  /** LoRA 权重（默认 0.8） */
  loraStrength?: number;
  sampler?: string;
  scheduler?: string;
  denoise?: number;
  /** 已读取成 Buffer 的参考图；模板接受参考图时会上传到 ComfyUI */
  refImage?: { buffer: Buffer; filename: string };
  /** 已读取成 Buffer 的 inpaint 蒙版（模板含 {{MASK}} 时上传，白=重绘、黑=保留） */
  maskImage?: { buffer: Buffer; filename: string };
  /** 任务 id（用于取消时 /interrupt） */
  jobId?: string;
  isCanceled?: () => boolean;
  onProgress?: ComfyProgress;
  timeoutMs?: number;
}

export interface ComfyRunResult {
  promptId: string;
  template: { id: string; name: string; kind: ComfyKind };
  files: ComfyOutputFile[];
  notes: string[];
  width: number;
  height: number;
}

/** Wan 等视频模型要求帧数 = 4n + 1；把 duration × fps 对齐到最近的 4n+1（至少 5 帧） */
export function alignVideoFrames(durationSec: number, fps: number): number {
  const raw = Math.max(5, Math.round(durationSec * fps));
  return Math.max(5, Math.round((raw - 1) / 4) * 4 + 1);
}

/** 一次完整的「挑模板 → 注入参数 → 提交 → 跟踪 → 下载」，供 imageAdapters.ts 调用 */
export async function runComfyWorkflow(input: ComfyRunInput): Promise<ComfyRunResult> {
  if (input.isCanceled?.()) throw new ComfyCanceledError();

  const template = resolveComfyTemplate(input.kind, input.templateId, {
    hasRefImage: Boolean(input.refImage),
  });
  const workflowTemplate = cloneJson(template.workflow);
  const acceptsImage = workflowAcceptsImage(workflowTemplate);

  input.onProgress?.(0.03, `使用 ComfyUI 模板「${template.name}」（${template.id}）`);

  // ---- checkpoint 兜底 ----
  let checkpoint = input.checkpoint;
  if (!checkpoint && JSON.stringify(workflowTemplate).includes('{{CHECKPOINT}}')) {
    input.onProgress?.(0.06, '读取 ComfyUI 可用 checkpoint 列表');
    let list: string[] = [];
    try {
      list = await fetchComfyCheckpoints(input.options);
    } catch (err) {
      // 连接被拒 / 超时：保留原始错误，让适配器映射成「ComfyUI 未启动」503
      if (err instanceof ComfyUnreachableError) throw err;
      throw new ComfyConfigError(
        `读取 ComfyUI checkpoint 列表失败：${errorMessage(err)}。请确认 ComfyUI 在线，或直接给模板写死 ckpt_name。`,
        503,
      );
    }
    checkpoint = list[0];
    if (!checkpoint) {
      throw new ComfyConfigError(
        `模板「${template.name}」需要 {{CHECKPOINT}}，但 ComfyUI 的 CheckpointLoaderSimple 列表是空的。` +
          '请把模型放进 ComfyUI/models/checkpoints，或在模板里把 ckpt_name 改成固定文件名。',
        501,
        { hint: `模型目录：<ComfyUI>/models/checkpoints；也可以 PUT 一个新模板覆盖 ${template.id}。` },
      );
    }
  }

  // ---- 参考图上传 ----
  let remoteImage: string | undefined;
  if (acceptsImage) {
    if (!input.refImage) {
      throw new ComfyConfigError(
        `模板「${template.name}」需要参考图（含 LoadImage / {{IMAGE}}），请先上传一张参考图再生成。`,
        400,
        { hint: '文生图请选 sdxl-t2i / flux-t2i，或去掉请求里的 refImages。' },
      );
    }
    input.onProgress?.(0.1, '上传参考图到 ComfyUI');
    remoteImage = await uploadInputImage(input.options, input.refImage.buffer, input.refImage.filename);
  }

  // ---- inpaint 蒙版上传（模板用到 {{MASK}} 时） ----
  let remoteMask: string | undefined;
  if (JSON.stringify(workflowTemplate).includes('{{MASK}}')) {
    if (!input.maskImage) {
      throw new ComfyConfigError(
        `模板「${template.name}」需要 inpaint 蒙版（{{MASK}}），请通过 params.mask 提供蒙版图片（白=重绘背景、黑=保留角色）。`,
        400,
        { hint: '可用 scripts/make-bg-mask.mjs 从黑底角色图生成 mask，再把路径/URL 传给 params.mask。' },
      );
    }
    input.onProgress?.(0.12, '上传 inpaint 蒙版到 ComfyUI');
    remoteMask = await uploadInputImage(input.options, input.maskImage.buffer, input.maskImage.filename);
  } else if (input.maskImage) {
    // 模板不使用 mask 时忽略，避免误以为已生效
  }

  // ---- LoRA 兜底（模板用到 {{LORA}} 时） ----
  let lora = input.lora;
  if (!lora && JSON.stringify(workflowTemplate).includes('{{LORA}}')) {
    input.onProgress?.(0.07, '读取 ComfyUI 可用 LoRA 列表');
    let loras: string[] = [];
    try {
      loras = (await fetchComfyModels(input.options)).loras;
    } catch (err) {
      if (err instanceof ComfyUnreachableError) throw err;
      throw new ComfyConfigError(
        `读取 ComfyUI LoRA 列表失败：${errorMessage(err)}。请确认 ComfyUI 在线，或在模板里写死 lora_name。`,
        503,
      );
    }
    lora = loras[0];
    if (!lora) {
      throw new ComfyConfigError(
        `模板「${template.name}」需要 {{LORA}}，但 ComfyUI 的 LoraLoader 列表是空的。` +
          '请把 LoRA 放进 ComfyUI/models/loras，或在请求 params.lora 里指定文件名。',
        501,
        { hint: 'LoRA 目录：<ComfyUI>/models/loras；也可以用 params.checkpoint/params.sampler 覆盖模板参数。' },
      );
    }
  }
  const loraStrength = input.loraStrength ?? 0.8;

  // ---- 参考图「保持比例、最长边 1216」缩放（模板用 {{SCALE_WIDTH}} / {{SCALE_HEIGHT}} 时） ----
  // 角色设定图不能把参考图硬拉成目标宽高：比例一变，三视图里的人物就会横向变形。
  let scaleSize: { width: number; height: number } | null = null;
  let scaleFromRef = false;
  const templateJson = JSON.stringify(workflowTemplate);
  if (templateJson.includes('{{SCALE_WIDTH}}') || templateJson.includes('{{SCALE_HEIGHT}}')) {
    const refSize = input.refImage ? readComfyRefImageSize(input.refImage.buffer) : null;
    if (refSize) {
      scaleSize = fitComfyRefImageSize(refSize);
      scaleFromRef = true;
    } else {
      // 拿不到参考图尺寸（无参考图 / 少见图格式）：退回请求里的宽高，并同样对齐到 8
      scaleSize = {
        width: Math.max(64, Math.round(input.width / 8) * 8),
        height: Math.max(64, Math.round(input.height / 8) * 8),
      };
    }
  }

  // ---- 组装占位符值 ----
  const duration = input.duration ?? (input.kind === 'video' ? 4 : undefined);
  const fps = input.fps ?? (input.kind === 'video' ? 16 : undefined);
  const frames = duration !== undefined && fps ? alignVideoFrames(duration, fps) : undefined;
  const steps = input.steps ?? (input.kind === 'video' ? 20 : 28);
  const cfg = input.cfg ?? (input.kind === 'video' ? 5 : 7);
  const sampler = input.sampler ?? (input.kind === 'video' ? 'uni_pc' : 'euler');
  const scheduler = input.scheduler ?? (input.kind === 'video' ? 'simple' : 'normal');
  const denoise = input.denoise ?? (input.kind === 'image' && acceptsImage ? 0.6 : 1);
  // Wan2.2 双采样器用 {{STEPS_HALF}} 作为高/低噪声两段的分界
  const stepsHalf = input.stepsHalf ?? Math.max(1, Math.floor(steps / 2));

  const prepared = prepareComfyWorkflow(workflowTemplate, {
    prompt: input.prompt,
    negative: input.negative,
    seed: input.seed,
    width: input.width,
    height: input.height,
    steps,
    cfg,
    batch: input.batch ?? 1,
    image: remoteImage,
    duration,
    fps,
    frames,
    stepsHalf,
    checkpoint,
    lora,
    loraStrength,
    mask: remoteMask,
    denoise,
    sampler,
    scheduler,
    ...(scaleSize ? { scaleWidth: scaleSize.width, scaleHeight: scaleSize.height } : {}),
  });

  const notes = [...prepared.notes];
  if (remoteImage) notes.push(`参考图已上传：${remoteImage}`);
  if (remoteMask) notes.push(`inpaint 蒙版已上传：${remoteMask}（白=重绘背景、黑=保留角色）`);
  if (scaleSize) {
    notes.push(
      scaleFromRef
        ? `参考图按原比例缩放到 ${scaleSize.width}×${scaleSize.height}（最长边 ${COMFY_CHAR_SHEET_LONG_EDGE}，不拉伸）`
        : `参考图尺寸未能识别，按请求尺寸缩放到 ${scaleSize.width}×${scaleSize.height}`,
    );
  }
  if (checkpoint) notes.push(`checkpoint：${checkpoint}`);
  if (lora) notes.push(`LoRA：${lora}（权重 ${loraStrength}）`);
  if (!acceptsImage && input.refImage) notes.push('当前模板不接受参考图，已忽略上传');

  input.onProgress?.(0.2, `提交工作流到 ComfyUI（${template.name}）`);
  const clientId = uid('comfy');
  const promptId = await queueComfyWorkflow(input.options, prepared.workflow, clientId);
  input.onProgress?.(0.25, `ComfyUI 已受理（${promptId.slice(0, 8)}）`);

  if (input.jobId) registerActivePrompt(input.jobId, input.options, promptId);
  try {
    const refs = await waitForComfyCompletion(input.options, promptId, {
      timeoutMs: input.timeoutMs ?? (input.kind === 'video' ? COMFY_VIDEO_TIMEOUT_MS : COMFY_IMAGE_TIMEOUT_MS),
      onProgress: input.onProgress,
      isCanceled: input.isCanceled,
      clientId,
      label: input.kind === 'video' ? '视频' : '图片',
    });
    const files: ComfyOutputFile[] = [];
    for (const ref of refs) {
      input.onProgress?.(0.94, `下载产出 ${ref.filename}`);
      files.push(await downloadComfyOutput(input.options, ref));
    }
    input.onProgress?.(0.98, 'ComfyUI 产出已下载');
    return {
      promptId,
      template: { id: template.id, name: template.name, kind: template.kind },
      files,
      notes,
      width: input.width,
      height: input.height,
    };
  } finally {
    if (input.jobId) unregisterActivePrompt(input.jobId);
  }
}

/** 便捷别名：图像生成（= runComfyWorkflow kind=image） */
export function runComfyImage(input: Omit<ComfyRunInput, 'kind'>): Promise<ComfyRunResult> {
  return runComfyWorkflow({ ...input, kind: 'image' });
}

/** 便捷别名：视频生成（= runComfyWorkflow kind=video） */
export function runComfyVideo(input: Omit<ComfyRunInput, 'kind'>): Promise<ComfyRunResult> {
  return runComfyWorkflow({ ...input, kind: 'video' });
}

/* ------------------------------------------------------------------ 提示词模板库 */

export type ComfyPromptCategory = 'character' | 'scene' | 'character-sheet';

/** 提示词模板（GET /api/media/comfy/prompt-presets，供前端一键填入） */
export interface ComfyPromptPreset {
  id: string;
  name: string;
  category: ComfyPromptCategory;
  description: string;
  tags: string[];
  /** 推荐搭配的模板与参数（前端可一键套用） */
  workflow: {
    templateId: string;
    /** 有参考图时改用 img2img 模板（可选） */
    img2imgTemplateId?: string;
    width: number;
    height: number;
    steps: number;
    cfg: number;
    sampler: string;
    denoise?: number;
  };
  positive: string;
  negative: string;
  /** 有参考图时的高保真复制建议（img2img denoise 范围等） */
  referenceHint?: string;
  example?: { title: string; positive: string; negative: string; note?: string };
}

/** 各模板共享的安全负面词（禁止色情/未成年/真人化等） */
export const COMFY_SAFETY_NEGATIVE =
  'nsfw, nude, explicit, sexual content, nipples, cleavage, child, loli, underage, ' +
  'photorealistic, realistic face, celebrity, real person';

const COMFY_QUALITY_NEGATIVE =
  'worst quality, low quality, lowres, bad anatomy, bad hands, extra digits, fewer digits, extra limbs, ' +
  'watermark, signature, username, jpeg artifacts, blurry';

export const COMFY_PROMPT_PRESETS: ComfyPromptPreset[] = [
  {
    id: 'anime-character',
    name: '动漫角色插画（含 95 式示例）',
    category: 'character',
    description:
      '二次元角色半身/胸像插画。先用质量词 + 角色外观标签，再补构图/镜头/光效；模板建议 sdxl-anime（832×1216 / CFG 6.5 / 28 步）。',
    tags: ['动漫', '角色', '插画', '95式', '二次元'],
    workflow: { templateId: 'sdxl-anime', width: 832, height: 1216, steps: 28, cfg: 6.5, sampler: 'euler_ancestral' },
    positive:
      'masterpiece, best quality, amazing quality, very aesthetic, absurdres, 1girl, solo, ' +
      '[角色名/外观 tag], [发型], [瞳色], [服装], looking at viewer, upper body, gentle smile, ' +
      'cherry blossoms, evening, cinematic lighting, soft light, depth of field, anime illustration, detailed eyes',
    negative: `${COMFY_QUALITY_NEGATIVE}, multiple views, multiple girls, distorted face, bad eyes, mutated hands, extra fingers, text, logo, artist name, ${COMFY_SAFETY_NEGATIVE}`,
    example: {
      title: '少女前线 · 95 式（官方设定：黑长直/金瞳/蓝头花/白裙蓝结）',
      positive:
        'masterpiece, best quality, amazing quality, very aesthetic, absurdres, 1girl, solo, girls frontline, ' +
        '95 (girls frontline), black hair, long straight hair, blunt bangs, golden eyes, blue flower hair ornament, ' +
        'black headband, white dress, blue ribbon, white gloves, black thighhighs, holding qbz-95 rifle, ' +
        'looking at viewer, upper body, cherry blossoms, evening, cinematic lighting, soft light, depth of field, ' +
        'anime illustration, detailed eyes',
      negative:
        `${COMFY_QUALITY_NEGATIVE}, multiple views, multiple girls, distorted face, bad eyes, mutated hands, extra fingers, ` +
        `red eyes, blue eyes, red hair, twin tails, text, logo, artist name, ${COMFY_SAFETY_NEGATIVE}`,
      note:
        '官方 95 式为黑长直齐刘海 + 金色瞳孔 + 蓝色头花/黑色发箍 + 白色修女风连衣裙 + 蓝色蝴蝶结 + 白手套/黑色过膝袜；' +
        '不要写成红瞳/红发/旗袍。用参考图 img2img 时 denoise 0.50–0.60 可高保真还原。仅限本地个人同人创作，禁止商用/二次分发。',
    },
  },
  {
    id: 'anime-scene',
    name: '动漫场景 / 背景',
    category: 'scene',
    description: '无人物或远景场景插画：先定场景类型，再补时间/天气/光效与构图。模板 sdxl-anime，横版 1216×832。',
    tags: ['场景', '背景', '风景', '动漫'],
    workflow: { templateId: 'sdxl-anime', width: 1216, height: 832, steps: 28, cfg: 6.5, sampler: 'euler_ancestral' },
    positive:
      'masterpiece, best quality, very aesthetic, no humans, scenery, ' +
      '[场景：城市 rooftop / 樱花庭院 / 海边灯塔 / 教室窗边], [时间：黄昏 / 夜晚 / 清晨], ' +
      '[天气：薄雾 / 小雨 / 落樱], wide shot, depth of field, volumetric lighting, cinematic composition, anime background',
    negative: `${COMFY_QUALITY_NEGATIVE}, people, person, character, text, logo, watermark, ${COMFY_SAFETY_NEGATIVE}`,
  },
  {
    id: 'character-sheet',
    name: '角色立绘 / 设定图（img2img 优先）',
    category: 'character-sheet',
    description:
      '角色全身立绘/设定图。**有官方立绘/参考图时优先 img2img（sdxl-char-img2img / sdxl-char-sheet），denoise 0.50–0.60 ' +
      '可高保真还原角色**（金色瞳孔/蓝色头花/黑色发箍/白裙蓝结等）；从零生成用 sdxl-anime。',
    tags: ['立绘', '角色设定', '全身', '参考图'],
    referenceHint: '参考图 img2img：denoise 0.50–0.60 可高保真还原官方立绘；0.45 更保形，0.65 更敢重排但易丢特征。',
    workflow: {
      templateId: 'sdxl-anime',
      img2imgTemplateId: 'sdxl-char-img2img',
      width: 832,
      height: 1216,
      steps: 28,
      cfg: 6.5,
      sampler: 'euler_ancestral',
      denoise: 0.55,
    },
    positive:
      'masterpiece, best quality, amazing quality, 1girl, solo, full body, standing, character sheet, ' +
      'front view, [角色名/外观 tag], [发型], [瞳色], [服装], simple background, white background, ' +
      'official art, anime illustration, clean lineart',
    negative: `${COMFY_QUALITY_NEGATIVE}, multiple views, multiple girls, cropped, out of frame, busy background, text, logo, watermarks, ${COMFY_SAFETY_NEGATIVE}`,
  },
  {
    id: 'character-sheet-3view',
    name: '角色设定图 / 三视图（一张插画 → 正面/侧面/背面）',
    category: 'character-sheet',
    description:
      '用一张角色插画当参考，出「character sheet / turnaround」三视图（正面 + 侧面 + 背面，全身站立、白底、官方设定稿风）。' +
      '两条路线：① 内置模板 sdxl-char-sheet / sdxl-char-sheet-batch（参考图保持比例、最长边 1216，denoise 0.45–0.6；' +
      '把插画平铺成三格拼图再 img2img 最稳，但「背面」要靠背面参考）；' +
      '② 社区多视图 LoRA（charturn，示例 sdxl-char-sheet-charturn）：文生图直接排 4 个视图并稳定带出背面，' +
      '需先下载 LoRA（见 docs/modules/comfyui.md §14.8）。' +
      '角色名/外观 tag 一定要写（配合 LoRA 权重 0.6–0.8）。' +
      '另一条社区通用路线：同 seed 只换视角词分 3 次生成（front / side / back）+ 后期拼版。',
    tags: ['角色设定图', '三视图', 'turnaround', '参考图', 'LoRA', '社区方案'],
    referenceHint:
      '参考图 img2img：denoise 0.50–0.60 可高保真还原官方立绘（金瞳/蓝头花/黑发箍/白裙蓝结）；0.45 更保形，0.65 更敢重排但易丢特征。' +
      '要背面又只有正面参考图时：参考图 img2img 单独生成 back 视图（denoise 0.65–0.75 + prompt "back view, from behind" + negative "face, eyes"），再和 front/side 拼版。',
    workflow: {
      templateId: 'sdxl-char-sheet',
      img2imgTemplateId: 'sdxl-char-sheet',
      width: 832,
      height: 1216,
      steps: 12,
      cfg: 6.5,
      sampler: 'euler_ancestral',
      denoise: 0.55,
    },
    positive:
      `${COMFY_CHAR_SHEET_PROMPT}, masterpiece, best quality, very aesthetic, absurdres, 1girl, solo, ` +
      '[角色名 / 外观 tag：95 (girls frontline) / qbz-95、black hair、long straight hair、blunt bangs、golden eyes、' +
      'blue flower hair ornament、black headband、white dress、blue ribbon、white gloves、black thighhighs], ' +
      'three-quarter view, profile, from behind, simple background, lineart, reference sheet, concept art, anime illustration',
    negative:
      `${COMFY_CHAR_SHEET_NEGATIVE}, ${COMFY_QUALITY_NEGATIVE}, different outfit, inconsistent clothing, ` +
      `bare legs, labels, multiple girls, red eyes, blue eyes, red hair, twin tails, ${COMFY_SAFETY_NEGATIVE}`,
    example: {
      title: '少女前线 · 95 式（一张官方立绘 → 三视图设定稿）',
      positive:
        `${COMFY_CHAR_SHEET_PROMPT}, masterpiece, best quality, very aesthetic, absurdres, 1girl, solo, ` +
        'girls frontline, 95 (girls frontline), qbz-95, black hair, long straight hair, blunt bangs, golden eyes, ' +
        'blue flower hair ornament, black headband, white dress, blue ribbon, white gloves, black thighhighs, ' +
        'holding qbz-95 rifle, full body, standing, arms at sides, three-quarter view, profile, from behind, ' +
        'simple background, white background, official art, anime illustration, clean lineart, concept art',
      negative:
        `${COMFY_CHAR_SHEET_NEGATIVE}, ${COMFY_QUALITY_NEGATIVE}, multiple girls, ` +
        `red eyes, blue eyes, red hair, twin tails, ${COMFY_SAFETY_NEGATIVE}`,
      note:
        '官方 95 式 = 黑长直齐刘海/金瞳/蓝色头花+黑色发箍/白色修女风连衣裙+蓝蝴蝶结/白手套/黑色过膝袜；' +
        'LoRA 触发词 QBZ95 配合权重 0.6–0.8；有官方立绘参考图时先用 img2img denoise 0.50–0.60 高保真还原，再转三视图。',
    },
  },
  {
    id: 'character-expression-sheet',
    name: '角色表情差分（一张角色 → 4 格表情）',
    category: 'character-sheet',
    description:
      '同一角色的表情/情绪差分表：用 sdxl-char-expression（animagine + 角色 LoRA，batch 固定 4、横版 1216×832）' +
      '一次出 4 张不同表情，便于挑素材做立绘表情、差分立绘、漫画分镜。' +
      '不需要额外模型（复用现有角色 LoRA）；表情用标签网格写清（smile / blush / angry / surprised / tearful …），' +
      '并固定同一套外观 tag 保证角色一致。',
    tags: ['角色', '表情差分', '设定图', 'LoRA', '社区方案'],
    referenceHint:
      '有官方立绘时可用 sdxl-char-repro（denoise 0.50）先复刻一张干净底图，再用表情差分模板换表情；' +
      'LoRA 权重 0.6–0.7 最稳，>0.8 会压制表情多样性。',
    workflow: {
      templateId: 'sdxl-char-expression',
      width: 1216,
      height: 832,
      steps: 12,
      cfg: 7,
      sampler: 'euler_ancestral',
    },
    positive:
      'masterpiece, best quality, amazing quality, very aesthetic, absurdres, 1girl, solo, ' +
      '[角色名 / 外观 tag：95 (girls frontline) / qbz-95、black hair、long straight hair、blunt bangs、golden eyes、' +
      'blue flower hair ornament、black headband、white dress、blue ribbon、white gloves、black thighhighs], ' +
      'expression sheet, multiple expressions, 4 expressions, same character, same outfit, ' +
      'smile, open mouth smile, blush, surprised, angry, sad, looking at viewer, upper body, ' +
      'simple background, white background, anime illustration, detailed eyes',
    negative:
      `${COMFY_QUALITY_NEGATIVE}, different character, different outfit, inconsistent clothing, ` +
      `multiple girls, cropped head, bad eyes, mutated hands, text, labels, logo, ` +
      `red eyes, blue eyes, red hair, twin tails, ${COMFY_SAFETY_NEGATIVE}`,
    example: {
      title: '少女前线 · 95 式（4 格表情差分）',
      positive:
        'masterpiece, best quality, amazing quality, very aesthetic, absurdres, 1girl, solo, ' +
        'girls frontline, 95 (girls frontline), qbz-95, black hair, long straight hair, blunt bangs, golden eyes, ' +
        'blue flower hair ornament, black headband, white dress, blue ribbon, white gloves, black thighhighs, ' +
        'expression sheet, multiple expressions, 4 expressions, same character, same outfit, ' +
        'gentle smile, closed eyes smile, surprised, slight blush, looking at viewer, upper body, ' +
        'simple background, white background, anime illustration, detailed eyes',
      negative:
        `${COMFY_QUALITY_NEGATIVE}, different character, different outfit, multiple girls, cropped head, ` +
        `bad eyes, mutated hands, text, labels, logo, red eyes, blue eyes, red hair, twin tails, ${COMFY_SAFETY_NEGATIVE}`,
      note:
        '同一批 4 张共用同 seed 域与外观 tag，只让表情词变化；LoRA 权重 0.6–0.7。' +
        '若要严格「一格一个表情」，可改用 4 次单张生成（同 seed）再拼版，稳定性更高。',
    },
  },
  {
    id: 'official-replica',
    name: '官方立绘 · 角色复刻（img2img 高保真）',
    category: 'character',
    description:
      '把官方立绘作为参考图，用 **sdxl-char-repro** 轻微重绘（denoise 0.50 / 26 步 / euler_ancestral / CFG 6.5），' +
      '高保真保留服装/瞳色/发饰/姿势。参考图放官方立绘，denoise **0.45–0.55**；>0.60 细节开始漂移。',
    tags: ['角色复刻', '官方立绘', '高保真', 'img2img'],
    referenceHint: '参考图 = 官方立绘；denoise 0.45–0.55（0.50 最稳），0.55 以上服装/发饰开始变化。',
    workflow: {
      templateId: 'sdxl-char-repro',
      img2imgTemplateId: 'sdxl-char-repro',
      width: 832,
      height: 1216,
      steps: 26,
      cfg: 6.5,
      sampler: 'euler_ancestral',
      denoise: 0.5,
    },
    positive:
      'masterpiece, best quality, amazing quality, very aesthetic, absurdres, 1girl, solo, girls frontline, ' +
      '95 (girls frontline), black hair, long straight hair, blunt bangs, golden eyes, blue flower hair ornament, ' +
      'black headband, white dress, blue ribbon, white gloves, black thighhighs, holding qbz-95 rifle, ' +
      'official art, anime illustration, detailed eyes, clean lineart',
    negative:
      `${COMFY_QUALITY_NEGATIVE}, red eyes, blue eyes, red hair, twin tails, multiple girls, ` +
      `text, logo, watermark, ${COMFY_SAFETY_NEGATIVE}`,
  },
  {
    id: 'scene-change',
    name: '保留角色 · 换场景',
    category: 'character',
    description:
      '用 **sdxl-char-scene**（denoise 0.62 / 26 步）把角色放进新场景，保留面部/服装特征、重排背景与光照。' +
      'denoise **0.60–0.65**；0.55 背景变化小，>0.70 角色服装/面部会失真。',
    tags: ['换场景', '角色一致性', 'img2img', '背景'],
    referenceHint: '角色参考图 + 场景提示词；denoise 0.60–0.65，>0.70 角色失真、<0.55 背景几乎不变。',
    workflow: {
      templateId: 'sdxl-char-scene',
      img2imgTemplateId: 'sdxl-char-scene',
      width: 832,
      height: 1216,
      steps: 26,
      cfg: 6.5,
      sampler: 'euler_ancestral',
      denoise: 0.62,
    },
    positive:
      'masterpiece, best quality, very aesthetic, absurdres, 1girl, solo, girls frontline, 95 (girls frontline), ' +
      'black hair, long straight hair, blunt bangs, golden eyes, blue flower hair ornament, black headband, white dress, ' +
      'blue ribbon, white gloves, black thighhighs, [场景：snowy street at night / cherry blossom garden / seaside sunset], ' +
      'cinematic lighting, detailed background, anime illustration',
    negative:
      `${COMFY_QUALITY_NEGATIVE}, red eyes, blue eyes, red hair, twin tails, multiple girls, ` +
      `text, logo, watermark, ${COMFY_SAFETY_NEGATIVE}`,
  },
  {
    id: 'background-inpaint',
    name: '先出角色 · 再换背景（inpaint）',
    category: 'character',
    description:
      '用 **sdxl-bg-inpaint**：角色图 + 背景 mask → VAEEncodeForInpaint(grow 6) → KSampler denoise 1.0 / 26 步。' +
      'mask **白色 = 要重绘的背景、黑色 = 保留角色**；可先用 scripts/make-bg-mask.mjs 从黑底角色图生成 mask。' +
      '提示词只写新背景（不要重复角色外观）。',
    tags: ['换背景', 'inpaint', 'mask', '背景重绘'],
    referenceHint: 'mask 白=重绘背景、黑=保留角色；grow_mask_by 6 避免边缘漏色；prompt 只写新背景。',
    workflow: {
      templateId: 'sdxl-bg-inpaint',
      width: 832,
      height: 1216,
      steps: 26,
      cfg: 6.5,
      sampler: 'euler_ancestral',
      denoise: 1,
    },
    positive:
      'masterpiece, best quality, very aesthetic, absurdres, cherry blossom park at sunset, warm sunlight, ' +
      'petals falling, depth of field, cinematic lighting, detailed background, anime scenery',
    negative: `${COMFY_QUALITY_NEGATIVE}, text, logo, watermark, ${COMFY_SAFETY_NEGATIVE}`,
  },
];

/* ------------------------------------------------------------------ 旧版兼容入口 */

/** 旧版：读取工作流模板（没有 data/comfy-workflow.json 时回落到内置 sdxl-t2i） */
export function loadWorkflowTemplate(): Record<string, unknown> {
  if (!fs.existsSync(COMFY_WORKFLOW_PATH)) {
    const builtin = findBuiltin('sdxl-t2i');
    if (builtin) return cloneJson(builtin.workflow);
    throw new ComfyWorkflowMissingError(`未找到 ComfyUI 工作流模板（${COMFY_WORKFLOWS_DIR} 也没有内置模板）。`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(COMFY_WORKFLOW_PATH, 'utf8'));
  } catch (err) {
    if (err instanceof ComfyConfigError) throw new ComfyWorkflowMissingError(err.message);
    throw new ComfyWorkflowMissingError(`ComfyUI 工作流模板无法读取：${errorMessage(err)}`);
  }
  return normalizeComfyWorkflow(isPlainObject(parsed) && 'workflow' in parsed ? parsed.workflow : parsed);
}

/** 旧版：一次完整的「提交 → 轮询 → 下载」 */
export async function runWorkflow(
  options: ComfyClientOptions & { timeoutMs?: number },
  workflow: Record<string, unknown>,
  onProgress?: ComfyProgress,
): Promise<ComfyOutputFile[]> {
  const promptId = await queueComfyWorkflow(options, workflow);
  onProgress?.(0.25, `ComfyUI 已受理（${promptId.slice(0, 8)}）`);
  const refs = await waitForComfyCompletion(options, promptId, {
    timeoutMs: options.timeoutMs ?? COMFY_IMAGE_TIMEOUT_MS,
    onProgress,
    useWebSocket: false,
  });
  const out: ComfyOutputFile[] = [];
  for (const ref of refs) out.push(await downloadComfyOutput(options, ref));
  onProgress?.(0.97, '产出已下载');
  return out;
}

/** 探测 ComfyUI 是否在线（供 /api/media/engines / 厂商测试按钮使用） */
export async function pingComfy(options: ComfyClientOptions): Promise<{ ok: boolean; message: string }> {
  const base = normalizeComfyBaseUrl(options.baseUrl);
  try {
    const res = await comfyFetch(options, '/system_stats', {}, 5000);
    if (!res.ok) return { ok: false, message: `ComfyUI 返回 HTTP ${res.status}` };
    return { ok: true, message: 'ComfyUI 在线' };
  } catch (err) {
    return { ok: false, message: `无法连接 ComfyUI：${errorMessage(err)}` };
  }
}
