import { listProviders } from '../db.ts';
import { errorMessage, now, uid } from '../utils.ts';
import { normalizeComfyBaseUrl } from './comfyui.ts';

/**
 * 图像提示词反推（WD14 Tagger，运行在本地 ComfyUI 上）
 *
 * 依赖：ComfyUI 安装 `ComfyUI-WD14-Tagger` 自定义节点 + `wd-v1-4-moat-tagger-v2` 模型
 * （本项目已内置安装脚本与镜像配置，见 docs/modules/comfyui.md）。
 */

export interface TagImageResult {
  tags: string[];
  text: string;
  model: string;
  providerId: string;
  baseUrl: string;
  elapsedMs: number;
}

interface ComfyTarget {
  providerId: string;
  baseUrl: string;
}

function resolveComfyTarget(): ComfyTarget {
  const providers = listProviders().filter((p) => p.kind === 'comfyui' && p.enabled);
  const preferred = providers.find((p) => p.id === 'comfyui') ?? providers[0];
  const raw = preferred?.baseUrl || process.env.STARNEST_COMFY_BASE_URL || 'http://127.0.0.1:8188';
  return { providerId: preferred?.id ?? 'comfyui', baseUrl: normalizeComfyBaseUrl(raw) };
}

async function comfyFetchJson(url: string, init: RequestInit, timeoutMs = 60_000): Promise<unknown> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`ComfyUI 返回 HTTP ${res.status}：${text.slice(0, 260) || '无返回'}`);
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error('ComfyUI 返回的不是 JSON，请确认地址指向 ComfyUI 服务');
  }
}

async function uploadImage(baseUrl: string, buffer: Buffer, filename: string): Promise<string> {
  const form = new FormData();
  form.append('image', new Blob([new Uint8Array(buffer)]), filename);
  form.append('overwrite', 'true');
  const data = (await comfyFetchJson(`${baseUrl}/upload/image`, { method: 'POST', body: form }, 60_000)) as {
    name?: string;
    subfolder?: string;
  };
  if (!data?.name) throw new Error('ComfyUI 上传图片失败（没有返回文件名）');
  return data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
}

const TAGGER_MODEL = 'wd-v1-4-moat-tagger-v2';

function buildTaggerWorkflow(imageName: string): Record<string, unknown> {
  return {
    1: { class_type: 'LoadImage', inputs: { image: imageName } },
    2: {
      class_type: 'WD14Tagger|pysssss',
      inputs: {
        image: ['1', 0],
        model: TAGGER_MODEL,
        threshold: 0.35,
        character_threshold: 0.85,
        replace_underscore: false,
        trailing_comma: false,
        exclude_tags: '',
      },
    },
  };
}

/** 从 ComfyUI /history 中取出 WD14 节点返回的标签串 */
function extractTags(outputs: unknown): string {
  if (!outputs || typeof outputs !== 'object') return '';
  for (const value of Object.values(outputs as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const tags = (value as { tags?: unknown }).tags;
    if (typeof tags === 'string' && tags.trim()) return tags.trim();
    if (Array.isArray(tags) && tags.length) {
      const first = tags.find((item): item is string => typeof item === 'string' && item.trim().length > 0);
      if (first) return first.trim();
    }
  }
  return '';
}

/** 把 WD14 的逗号分隔标签串拆成数组并做可读化处理 */
export function normalizeTagList(raw: string): string[] {
  return raw
    .split(',')
    .map((tag) => tag.replace(/\\/g, '').trim())
    .filter(Boolean);
}

export async function tagImageWithComfy(
  buffer: Buffer,
  filename: string,
  options: { model?: string; timeoutMs?: number } = {},
): Promise<TagImageResult> {
  if (!buffer.length) throw new Error('图片是空文件');
  const startedAt = now();
  const target = resolveComfyTarget();
  const model = (options.model || TAGGER_MODEL).trim();
  const timeoutMs = Math.min(180_000, Math.max(10_000, options.timeoutMs ?? 90_000));

  const imageName = await uploadImage(target.baseUrl, buffer, filename || `starnest-ref-${uid('img')}.png`);
  const workflow = buildTaggerWorkflow(imageName);
  if (model !== TAGGER_MODEL) {
    (workflow as Record<string, { inputs?: Record<string, unknown> }>)[2].inputs!.model = model;
  }

  const queued = (await comfyFetchJson(
    `${target.baseUrl}/prompt`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: workflow, client_id: uid('tagger') }),
    },
    30_000,
  )) as { prompt_id?: string; error?: unknown };
  if (!queued?.prompt_id) throw new Error('ComfyUI 拒绝了反推工作流（可能是缺少 WD14-Tagger 节点或模型）');

  const promptId = queued.prompt_id;
  const deadline = Date.now() + timeoutMs;
  let lastError: string | null = null;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 800));
    let history: Record<string, { outputs?: unknown; status?: { completed?: boolean; status_str?: string } }>;
    try {
      history = (await comfyFetchJson(`${target.baseUrl}/history/${promptId}`, {}, 15_000)) as typeof history;
    } catch (err) {
      lastError = errorMessage(err);
      continue;
    }
    const entry = history[promptId];
    if (!entry) continue;
    if (entry.status?.completed) {
      const text = extractTags(entry.outputs);
      if (!text) throw new Error('反推完成但没有拿到标签（请确认 ComfyUI-WD14-Tagger 已正确安装）');
      return {
        tags: normalizeTagList(text),
        text: normalizeTagList(text).join(', '),
        model,
        providerId: target.providerId,
        baseUrl: target.baseUrl,
        elapsedMs: now() - startedAt,
      };
    }
    if (entry.status?.status_str === 'error') {
      throw new Error(`反推执行失败：${lastError ?? 'ComfyUI 节点报错'}`);
    }
  }
  throw new Error(`反推超时（>${Math.round(timeoutMs / 1000)}s）；请确认 ComfyUI 在线且已加载 WD14-Tagger 模型`);
}
