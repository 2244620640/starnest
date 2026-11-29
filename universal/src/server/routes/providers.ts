import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { listProviders, getProvider, upsertProvider, removeProvider, getSettings } from '../db.ts';
import { PROVIDER_PRESETS, presetToProvider } from '../../shared/catalog.ts';
import { testProvider } from '../gateway.ts';
import { maskKey, now, safeJson, uid } from '../utils.ts';
import type { Capability, ModelDef, ModelOption, ProviderConfig, ProviderKind, ProviderStatus } from '../../shared/types.ts';

const capabilitySchema = z.enum(['chat', 'vision', 'reasoning', 'code', 'image', 'video', 'mesh', 'embed', 'audio']);
const kindSchema = z.enum(['openai', 'anthropic', 'gemini', 'ollama', 'comfyui', 'sdwebui', 'blender', 'mock']);
const modelSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  capabilities: z.array(capabilitySchema).default(['chat']),
  contextWindow: z.number().optional(),
  personaId: z.string().optional(),
  note: z.string().optional(),
});
const providerBodySchema = z.object({
  presetId: z.string().optional(),
  name: z.string().min(1).optional(),
  kind: kindSchema.optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  enabled: z.boolean().optional(),
  models: z.array(modelSchema).optional(),
  note: z.string().optional(),
});

export function sanitizeProvider(p: ProviderConfig) {
  const { apiKey, ...rest } = p;
  return { ...rest, hasKey: Boolean(apiKey), keyPreview: maskKey(apiKey) };
}

export function buildModelOptions(providers = listProviders()): ModelOption[] {
  const out: ModelOption[] = [];
  for (const provider of providers) {
    if (!provider.enabled) continue;
    for (const model of provider.models) {
      out.push({
        providerId: provider.id,
        providerName: provider.name,
        providerKind: provider.kind,
        modelId: model.id,
        label: model.label,
        capabilities: model.capabilities,
        local: provider.kind === 'mock' || ['ollama', 'comfyui', 'sdwebui', 'blender'].includes(provider.kind) || /127\.0\.0\.1|localhost/.test(provider.baseUrl),
      });
    }
  }
  return out;
}

/** 读取 Ollama 服务版本（/api/version）；失败静默返回 undefined，不影响测试结果 */
async function readOllamaVersion(baseUrl: string): Promise<string | undefined> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/version`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { version?: unknown };
    return typeof data.version === 'string' ? data.version : undefined;
  } catch {
    return undefined;
  }
}

/** 本机地址（localhost / 回环 / mock / local 协议），这类端点通常不需要 API Key */
export function isLocalEndpoint(baseUrl: string): boolean {
  const raw = (baseUrl || '').trim();
  if (!raw) return false;
  if (/^(mock|local):\/\//i.test(raw)) return true;
  try {
    const parsed = new URL(raw.includes('://') ? raw : `http://${raw}`);
    const host = parsed.hostname.toLowerCase();
    return ['127.0.0.1', 'localhost', '0.0.0.0', '::1', '[::1]'].includes(host);
  } catch {
    return /^(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])/i.test(raw);
  }
}

export function createProviderFromPreset(presetId: string, overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  const preset = PROVIDER_PRESETS.find((p) => p.presetId === presetId);
  if (!preset) throw new Error(`未知厂商预设：${presetId}`);
  const base = presetToProvider(preset, uid('p'));
  const existing = listProviders().filter((p) => p.presetId === presetId);
  const name = existing.length ? `${preset.name} ${existing.length + 1}` : preset.name;
  // 过滤 undefined：POST /api/providers { presetId } 不带 name 时，不能把预置名称覆盖成 undefined
  // （node:sqlite 不接受 undefined 参数，曾导致 500 ERR_INVALID_ARG_TYPE）
  const cleanOverrides = Object.fromEntries(
    Object.entries(overrides).filter(([, value]) => value !== undefined),
  ) as Partial<ProviderConfig>;
  return upsertProvider({ ...base, name, ...cleanOverrides, presetId } as ProviderConfig);
}

export default async function providerRoutes(app: FastifyInstance) {
  app.get('/api/providers', async () => listProviders().map(sanitizeProvider));

  app.get('/api/providers/presets', async () => PROVIDER_PRESETS);

  app.get('/api/models', async () => buildModelOptions());

  app.post('/api/providers', async (req, reply) => {
    const parsed = providerBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法', detail: parsed.error.issues });
    const body = parsed.data;

    if (body.presetId) {
      const created = createProviderFromPreset(body.presetId, {
        name: body.name,
        baseUrl: body.baseUrl,
        apiKey: body.apiKey ?? '',
        enabled: body.enabled ?? true,
        note: body.note,
      });
      return sanitizeProvider(created);
    }

    if (!body.name || !body.kind || !body.baseUrl) {
      return reply.code(400).send({ error: '自定义厂商需要 name / kind / baseUrl' });
    }
    const created = upsertProvider({
      id: uid('p'),
      name: body.name,
      kind: body.kind as ProviderKind,
      baseUrl: body.baseUrl,
      apiKey: body.apiKey ?? '',
      enabled: body.enabled ?? true,
      models: (body.models ?? [{ id: 'default', label: '默认模型', capabilities: ['chat' as Capability] }]) as ModelDef[],
      note: body.note,
    });
    return sanitizeProvider(created);
  });

  app.patch('/api/providers/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = getProvider(id);
    if (!existing) return reply.code(404).send({ error: '厂商不存在' });
    const parsed = providerBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法', detail: parsed.error.issues });
    const body = parsed.data;
    const updated = upsertProvider({
      ...existing,
      name: body.name ?? existing.name,
      kind: (body.kind as ProviderKind) ?? existing.kind,
      baseUrl: body.baseUrl ?? existing.baseUrl,
      apiKey: body.apiKey === undefined ? existing.apiKey : body.apiKey,
      enabled: body.enabled ?? existing.enabled,
      models: (body.models as ModelDef[]) ?? existing.models,
      note: body.note ?? existing.note,
      updatedAt: now(),
    });
    return sanitizeProvider(updated);
  });

  app.delete('/api/providers/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!getProvider(id)) return reply.code(404).send({ error: '厂商不存在' });
    removeProvider(id);
    return { ok: true };
  });

  app.post('/api/providers/:id/test', async (req, reply) => {
    const { id } = req.params as { id: string };
    const provider = getProvider(id);
    if (!provider) return reply.code(404).send({ error: '厂商不存在' });
    // 远程 OpenAI 兼容厂商没有密钥时不必真的发请求：直接给出可读结论（本地端点/自建服务仍允许无密钥测试）
    if (provider.kind === 'openai' && !provider.apiKey && !isLocalEndpoint(provider.baseUrl)) {
      const skipped: ProviderStatus = {
        providerId: provider.id,
        ok: false,
        latencyMs: 0,
        checkedAt: now(),
        message: '尚未填写 API Key，无法测试远程厂商。请先「编辑」填入密钥；本地 OpenAI 兼容端点（127.0.0.1 / localhost）可留空。',
      };
      app.log.info({ provider: provider.id, ok: false, message: skipped.message }, 'provider test skipped');
      return skipped;
    }
    const status = await testProvider(provider);
    // 本地 Ollama：补充版本信息，供设置页「本地引擎」与测试 chip 展示（失败静默）
    if (provider.kind === 'ollama' && status.ok) {
      const version = await readOllamaVersion(provider.baseUrl);
      const withVersion = version ? { ...status, version } : status;
      app.log.info({ provider: provider.id, ok: status.ok, version, message: status.message }, 'provider test');
      return withVersion;
    }
    app.log.info({ provider: provider.id, ok: status.ok, message: status.message }, 'provider test');
    return status;
  });

  app.get('/api/providers/:id/raw-model', async (req, reply) => {
    const { id } = req.params as { id: string };
    const provider = getProvider(id);
    if (!provider) return reply.code(404).send({ error: '厂商不存在' });
    return { id: provider.id, kind: provider.kind, models: provider.models };
  });
}

/** 供其它路由复用的模型查找 */
export function pickProviderModel(providerId: string, modelId: string) {
  const provider = getProvider(providerId);
  if (!provider) return { error: '厂商不存在' as const };
  const model = provider.models.find((m) => m.id === modelId) ?? provider.models[0];
  if (!model) return { error: '厂商还没有配置模型' as const };
  return { provider, model };
}

/** 默认模型解析：设置里的默认值 → 第一个可用模型 */
export function resolveDefaultModel(capability: Capability): { providerId: string; modelId: string } | null {
  const settings = getSettings();
  const options = buildModelOptions().filter((m) => m.capabilities.includes(capability));
  if (!options.length) return null;
  const preferred = options.find((m) => {
    if (capability === 'image') return m.providerId === settings.defaultImageProviderId && m.modelId === settings.defaultImageModel;
    if (capability === 'video') return m.providerId === settings.defaultVideoProviderId && m.modelId === settings.defaultVideoModel;
    return m.providerId === settings.defaultChatProviderId && m.modelId === settings.defaultChatModel;
  });
  const chosen = preferred ?? options[0];
  return { providerId: chosen.providerId, modelId: chosen.modelId };
}

export function safeParseJson<T>(value: unknown, fallback: T): T {
  return safeJson(value, fallback);
}
