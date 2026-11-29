import type { FastifyInstance, FastifyReply } from 'fastify';
import { getMaterial, materialRefImages } from '../services/browser/materials.ts';
import { z } from 'zod';
import { logActivity } from '../db.ts';
import { errorMessage } from '../utils.ts';
import {
  PROMPT_MODES,
  PromptEnhanceError,
  enhancePrompt,
  getPromptEnhanceStatus,
  promptFromImage,
  refinePromptTags,
} from '../services/promptEnhance.ts';

/**
 * 本地模型提示词增强 API（owner：prompt-lab）
 *
 * - GET  /api/ai/ping                  → 存活探测（implemented=true，列出能力）
 * - GET  /api/ai/status                → 本地模型可用性（qwen27b / swift15 / Ollama / 默认 chat / 缓存）
 * - POST /api/ai/prompt-enhance        → 中文/短句 → Danbooru 英文 tag（润色/扩写/中译英/风格化）
 * - POST /api/ai/prompt-refine-tags    → 整理 WD14 反推标签（去重/下划线转空格/排序/补质量词）
 * - POST /api/ai/prompt-from-image     → 参考图 → WD14 反推 → 整理 → 润色（一条龙）
 *
 * 错误约定：只有参数非法返回 400；ComfyUI/WD14 离线返回 503（带 hint）；
 * 本地大模型离线/失败不报错，自动降级为本地规则扩写（HTTP 200 + source:'rule'）。
 * 文档：docs/modules/prompt-enhance.md
 */

const modeSchema = z.enum(['anime', 'scene', 'sheet', 'general']);
const languageSchema = z.enum(['en', 'zh']);

const enhanceSchema = z.object({
  prompt: z.string().trim().min(1).max(4000),
  mode: modeSchema.optional(),
  providerId: z.string().trim().max(120).optional(),
  model: z.string().trim().max(160).optional(),
  style: z.string().trim().max(300).optional(),
  language: languageSchema.optional(),
});

const refineSchema = z.object({
  tags: z.array(z.string().max(200)).min(1).max(200),
  mode: modeSchema.optional(),
});

const fromImageSchema = z
  .object({
    /** /api/assets/:id、/media/...、/api/agent/materials/.../file/... 或 data URL */
    ref: z.string().min(1).max(4_000_000).optional(),
    /** 角色素材包 id：不传 ref 时自动取素材包里的最佳参考图 */
    materialId: z.string().trim().max(80).optional(),
  mode: modeSchema.optional(),
  providerId: z.string().trim().max(120).optional(),
  model: z.string().trim().max(160).optional(),
  style: z.string().trim().max(300).optional(),
  language: languageSchema.optional(),
  /** WD14 模型名覆盖（默认 wd-v1-4-moat-tagger-v2） */
  tagModel: z.string().trim().max(120).optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.ref && !value.materialId) {
      ctx.addIssue({ code: 'custom', message: '需要 ref（图片 URL）或 materialId（角色素材包 id）二选一' });
    }
  });

/** 统一错误出口：业务错误带 hint，未知错误兜底 500 中文 */
function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof PromptEnhanceError) {
    return reply.code(err.status).send({
      error: err.message,
      ...(err.hint ? { hint: err.hint } : {}),
    });
  }
  return reply.code(500).send({ error: `提示词增强失败：${errorMessage(err)}` });
}

export default async function aiRoutes(app: FastifyInstance) {
  app.get('/api/ai/ping', async () => ({
    ok: true,
    module: 'ai',
    implemented: true,
    modes: PROMPT_MODES,
    endpoints: [
      'GET /api/ai/status',
      'POST /api/ai/prompt-enhance',
      'POST /api/ai/prompt-refine-tags',
      'POST /api/ai/prompt-from-image',
    ],
  }));

  /** 本地模型可用性探测（无副作用，结果内部缓存 10s） */
  app.get('/api/ai/status', async () => getPromptEnhanceStatus());

  /** 提示词润色 / 扩写 / 中译英 / 风格化 */
  app.post('/api/ai/prompt-enhance', async (req, reply) => {
    const parsed = enhanceSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '参数不合法：需要 prompt（1–4000 字），mode 可选 anime/scene/sheet/general',
        detail: parsed.error.issues,
      });
    }
    try {
      const result = await enhancePrompt(parsed.data);
      if (result.source === 'model') {
        logActivity(
          'ai',
          `提示词润色（${result.providerId}/${result.model}，${result.elapsedMs}ms）：${parsed.data.prompt.slice(0, 30)}`,
        );
      }
      return result;
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** 整理 WD14 反推标签（纯规则，不调模型） */
  app.post('/api/ai/prompt-refine-tags', async (req, reply) => {
    const parsed = refineSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '参数不合法：需要 tags（1–200 个字符串）',
        detail: parsed.error.issues,
      });
    }
    try {
      return refinePromptTags(parsed.data.tags, parsed.data.mode ?? 'general');
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** 参考图 → WD14 反推 → 标签整理 → 提示词润色 */
  app.post('/api/ai/prompt-from-image', async (req, reply) => {
    const parsed = fromImageSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '参数不合法：需要 ref（图片 URL / data URL）或 materialId（角色素材包 id）二选一，mode 可选',
        detail: parsed.error.issues,
      });
    }
    try {
      const input = { ...parsed.data };
      if (!input.ref && input.materialId) {
        const pack = getMaterial(input.materialId);
        if (!pack) {
          return reply.code(404).send({ error: '素材包不存在或已删除，请重新采集' });
        }
        const best = materialRefImages(pack, 1)[0];
        if (!best) {
          return reply.code(422).send({ error: '该素材包没有可用参考图，请先重新采集或换一个素材包' });
        }
        input.ref = best.url;
      }
      const ref = input.ref;
      if (!ref) {
        return reply.code(400).send({ error: '需要 ref 或 materialId' });
      }
      const result = await promptFromImage({ ...input, ref });
      logActivity(
        'ai',
        `参考图→提示词（反推 ${result.tags.length} 标签 · ${result.model} · ${result.elapsedMs}ms）`,
      );
      return result;
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
