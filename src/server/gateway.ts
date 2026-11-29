import type {
  ChatRequest,
  ModelDef,
  ProviderConfig,
  ProviderStatus,
  TokenUsage,
} from '../shared/types.ts';
import { estimateTokens, errorMessage, now, sleep } from './utils.ts';
import { ROOMMATE_BY_ID, roommateSystemPrompt } from '../shared/characters.ts';

/* ==========================================================================
 *  统一模型网关
 *  一个异步生成器覆盖：OpenAI 兼容 / Anthropic / Gemini / Ollama / 演示引擎
 * ========================================================================== */

export interface GatewayMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  /** data URL 数组（data:image/png;base64,...） */
  images?: string[];
}

export interface StreamOptions {
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  personaId?: string;
  reasoning?: ChatRequest['reasoningEffort'];
}

export type StreamChunk =
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'usage'; usage: TokenUsage };

const DEFAULT_TIMEOUT_MS = 180_000;

export function resolveModel(provider: ProviderConfig, modelId: string): ModelDef | undefined {
  return provider.models.find((m) => m.id === modelId);
}

export class GatewayError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

function normalizeBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

function authHeaders(provider: ProviderConfig): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (provider.apiKey) {
    if (provider.kind === 'anthropic') {
      headers['x-api-key'] = provider.apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else {
      headers.Authorization = `Bearer ${provider.apiKey}`;
    }
  }
  return { ...headers, ...(provider.headers ?? {}) };
}

async function readError(res: Response): Promise<string> {
  let detail = '';
  try {
    const text = await res.text();
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const err = parsed.error as Record<string, unknown> | string | undefined;
      if (typeof err === 'string') detail = err;
      else if (err && typeof err.message === 'string') detail = err.message;
      else detail = text;
    } catch {
      detail = text;
    }
  } catch {
    detail = '';
  }
  return `${res.status} ${res.statusText}${detail ? ` · ${detail.slice(0, 400)}` : ''}`;
}

/** 逐行读取 SSE / JSONL 流 */
async function* streamLines(res: Response, signal?: AbortSignal): AsyncGenerator<string> {
  if (!res.body) throw new GatewayError('响应没有可读数据流');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const onAbort = () => void reader.cancel().catch(() => {});
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line.trim()) yield line;
      }
    }
    if (buffer.trim()) yield buffer.trim();
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock?.();
  }
}

/* ------------------------------------------------------------------ 演示引擎 */

function pickCatchphrase(personaId?: string): string {
  const r = personaId ? ROOMMATE_BY_ID.get(personaId) : undefined;
  if (!r) return '';
  const phrase = r.catchphrases[Math.floor(Math.random() * r.catchphrases.length)];
  return `*${phrase}*\n\n`;
}

function mockReply(messages: GatewayMessage[], opts: StreamOptions): string {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const text = lastUser?.content?.trim() ?? '';
  const hasImage = Boolean(lastUser?.images?.length);
  const lower = text.toLowerCase();
  const persona = opts.personaId;
  const name = persona ? ROOMMATE_BY_ID.get(persona)?.name : undefined;
  const prefix = pickCatchphrase(persona);
  const who = name ? `我是${name}` : '星巢演示引擎';

  if (hasImage) {
    return `${prefix}我收到 ${lastUser?.images?.length} 张参考图了。${who}，当前运行在**离线演示模式**，能看懂"有图"这件事，但还不能真正解析像素。

**图示占位描述**
- 画面主体：立绘 / 场景参考（视觉模型接入后会给出真实分析）
- 建议下一步：到「设置 → 模型与厂商」填入任意视觉模型（GPT-4.1、Qwen-VL、GLM-4V、Claude 均可），即可自动获得图像理解能力

要不要先把这张图作为**风格参考**丢进图像工作室？`;
  }

  if (/代码|code|函数|实现|bug|报错|refactor|重构/.test(lower)) {
    return `${prefix}${who}，先用一个最小实现把结构立起来：

\`\`\`ts
// 示例：把任意异步任务排队串行执行
export function createQueue<T>() {
  let chain: Promise<unknown> = Promise.resolve();
  return (task: () => Promise<T>): Promise<T> => {
    const run = chain.then(task, task);
    chain = run.catch(() => {});
    return run;
  };
}
\`\`\`

**接下来三件事**
1. 把你真实的代码 / 报错贴进来（或放进工作区），我按你的上下文改写
2. 明确验收标准：能跑通？可读性？性能？
3. 接上真实模型（DeepSeek / Qwen-Coder / Claude）后，我可以直接扫描整个文件并给出补丁

> 当前是离线演示回复：逻辑结构真实，具体内容需要接入厂商模型才会针对你的代码生成。`;
  }

  if (/文档|总结|摘要|翻译|整理|pdf|docx/.test(lower)) {
    return `${prefix}${who}，文档处理流程我可以先帮你跑通：

**我能做的**
- 上传 PDF / Word / Excel / Markdown → 抽取正文与结构
- 生成摘要、分级大纲、术语表、翻译
- 把结果导出成 Markdown，或直接回填到对话继续追问

**这一步的建议**
1. 先去「文档工作室」拖一份文件进来（本地解析，不上传云端）
2. 选择动作：摘要 / 大纲 / 翻译 / 自定义指令
3. 接上模型后，长文档会按段落分块处理，避免超上下文

> 演示模式返回的是固定建议；接入模型后可对真实文档内容作答。`;
  }

  if (/画|image|生成图|绘图|渲染|视频|video|3d|模型/.test(lower)) {
    return `${prefix}${who}，创作类任务我帮你把管线串起来：

**图像**
- 本地：ComfyUI / SD WebUI（\`http://127.0.0.1:8188\` / \`:7860\`）
- 云端：即梦 Seedream、通义万相、CogView、GPT Image、Imagen
- 支持文生图、参考图重绘（img2img）、负向提示词、批量出图

**视频 / 3D**
- 视频：Wan / Seedance / CogVideoX（ComfyUI 工作流或厂商 API）
- 3D：Blender 无头模式跑 bpy 脚本 → 自动渲染出图

> 演示模式会生成一张 SVG 占位作品，用来验证「提交 → 队列 → 画廊」整条链路。`;
  }

  const trimmed = text.length > 60 ? `${text.slice(0, 60)}…` : text;
  return `${prefix}${who}在线。你刚才说的是：

> ${trimmed || '（空消息）'}

**我先给出可执行的下一步**
1. 在「设置 → 模型与厂商」里填入任意厂商密钥，或启动本地 Ollama，即可切换到真实模型
2. 需要处理文件就打开「文档工作室」，要写代码就打开「代码工作室」
3. 想让我记住偏好，可以在设置里改称呼与语气

现在处于**离线演示模式**（内置 mock 引擎），所有界面与流程都可以完整体验，不需要网络与密钥。`;
}

async function* mockStream(messages: GatewayMessage[], opts: StreamOptions): AsyncGenerator<StreamChunk> {
  const reply = mockReply(messages, opts);
  const isReasoning = opts.reasoning && opts.reasoning !== 'off';
  if (isReasoning) {
    const reasoning = '拆解问题 → 判断意图 → 选择可执行方案 → 输出结构化回答。';
    for (const ch of reasoning) {
      yield { type: 'reasoning', text: ch };
      await sleep(4);
    }
  }
  let index = 0;
  while (index < reply.length) {
    const step = 2 + Math.floor(Math.random() * 6);
    const text = reply.slice(index, index + step);
    index += step;
    yield { type: 'delta', text };
    await sleep(10 + Math.random() * 14);
  }
  const promptTokens = estimateTokens(messages.map((m) => m.content).join('\n'));
  yield { type: 'usage', usage: { promptTokens, completionTokens: estimateTokens(reply), totalTokens: promptTokens + estimateTokens(reply) } };
}

/* ------------------------------------------------------------------ OpenAI 兼容 */

function openaiMessages(messages: GatewayMessage[]) {
  return messages.map((m) => {
    if (m.images?.length) {
      return {
        role: m.role,
        content: [
          ...(m.content ? [{ type: 'text', text: m.content }] : []),
          ...m.images.map((url) => ({ type: 'image_url', image_url: { url } })),
        ],
      };
    }
    return { role: m.role, content: m.content };
  });
}

async function* openaiStream(
  provider: ProviderConfig,
  model: string,
  messages: GatewayMessage[],
  opts: StreamOptions,
): AsyncGenerator<StreamChunk> {
  const url = `${normalizeBase(provider.baseUrl)}/chat/completions`;
  const body: Record<string, unknown> = {
    model,
    messages: openaiMessages(messages),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (opts.temperature != null) body.temperature = opts.temperature;
  if (opts.maxTokens) body.max_tokens = opts.maxTokens;
  if (provider.extra && typeof provider.extra === 'object' && provider.extra.compatOptions) {
    Object.assign(body, provider.extra.compatOptions);
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: authHeaders(provider),
    body: JSON.stringify(body),
    signal: opts.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) throw new GatewayError(await readError(res), res.status);

  for await (const line of streamLines(res, opts.signal)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const parsed = JSON.parse(data) as {
        choices?: Array<{ delta?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      const delta = parsed.choices?.[0]?.delta;
      const reasoning = delta?.reasoning_content ?? delta?.reasoning;
      if (reasoning) yield { type: 'reasoning', text: reasoning };
      if (delta?.content) yield { type: 'delta', text: delta.content };
      if (parsed.usage) {
        yield {
          type: 'usage',
          usage: {
            promptTokens: parsed.usage.prompt_tokens,
            completionTokens: parsed.usage.completion_tokens,
            totalTokens: parsed.usage.total_tokens,
          },
        };
      }
    } catch {
      /* 忽略非 JSON 心跳 */
    }
  }
}

/* ------------------------------------------------------------------ Anthropic */

function anthropicPayload(messages: GatewayMessage[]) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const rest = messages
    .filter((m) => m.role !== 'system')
    .map((m) => {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ type: 'text', text: m.content });
      for (const img of m.images ?? []) {
        const match = /^data:([^;]+);base64,(.*)$/.exec(img);
        if (match) parts.push({ type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } });
      }
      return { role: m.role === 'assistant' ? 'assistant' : 'user', content: parts.length ? parts : [{ type: 'text', text: '' }] };
    });
  return { system: system || undefined, messages: rest };
}

async function* anthropicStream(
  provider: ProviderConfig,
  model: string,
  messages: GatewayMessage[],
  opts: StreamOptions,
): AsyncGenerator<StreamChunk> {
  const url = `${normalizeBase(provider.baseUrl)}/messages`;
  const payload = anthropicPayload(messages);
  const body: Record<string, unknown> = {
    model,
    max_tokens: opts.maxTokens ?? 4096,
    messages: payload.messages,
    stream: true,
  };
  if (payload.system) body.system = payload.system;
  if (opts.temperature != null) body.temperature = opts.temperature;

  const res = await fetch(url, {
    method: 'POST',
    headers: authHeaders(provider),
    body: JSON.stringify(body),
    signal: opts.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) throw new GatewayError(await readError(res), res.status);

  for await (const line of streamLines(res, opts.signal)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    try {
      const parsed = JSON.parse(data) as {
        type: string;
        delta?: { type?: string; text?: string; thinking?: string };
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      if (parsed.type === 'content_block_delta') {
        if (parsed.delta?.text) yield { type: 'delta', text: parsed.delta.text };
        if (parsed.delta?.thinking) yield { type: 'reasoning', text: parsed.delta.thinking };
      }
      if (parsed.type === 'message_delta' && parsed.usage) {
        yield {
          type: 'usage',
          usage: { completionTokens: parsed.usage.output_tokens, promptTokens: parsed.usage.input_tokens },
        };
      }
    } catch {
      /* ignore */
    }
  }
}

/* ------------------------------------------------------------------ Gemini */

async function* geminiStream(
  provider: ProviderConfig,
  model: string,
  messages: GatewayMessage[],
  opts: StreamOptions,
): AsyncGenerator<StreamChunk> {
  const base = normalizeBase(provider.baseUrl);
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const contents = messages
    .filter((m) => m.role !== 'system')
    .map((m) => {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ text: m.content });
      for (const img of m.images ?? []) {
        const match = /^data:([^;]+);base64,(.*)$/.exec(img);
        if (match) parts.push({ inline_data: { mime_type: match[1], data: match[2] } });
      }
      return { role: m.role === 'assistant' ? 'model' : 'user', parts };
    });

  const body: Record<string, unknown> = {
    contents,
    generationConfig: {
      temperature: opts.temperature ?? 0.8,
      maxOutputTokens: opts.maxTokens ?? 4096,
    },
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };

  const url = `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(provider.apiKey ?? '')}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: opts.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) throw new GatewayError(await readError(res), res.status);

  for await (const line of streamLines(res, opts.signal)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const parsed = JSON.parse(data) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
      };
      for (const part of parsed.candidates?.[0]?.content?.parts ?? []) {
        if (!part.text) continue;
        if (part.thought) yield { type: 'reasoning', text: part.text };
        else yield { type: 'delta', text: part.text };
      }
      if (parsed.usageMetadata) {
        yield {
          type: 'usage',
          usage: {
            promptTokens: parsed.usageMetadata.promptTokenCount,
            completionTokens: parsed.usageMetadata.candidatesTokenCount,
            totalTokens: parsed.usageMetadata.totalTokenCount,
          },
        };
      }
    } catch {
      /* ignore */
    }
  }
}

/* ------------------------------------------------------------------ Ollama */

async function* ollamaStream(
  provider: ProviderConfig,
  model: string,
  messages: GatewayMessage[],
  opts: StreamOptions,
): AsyncGenerator<StreamChunk> {
  const url = `${normalizeBase(provider.baseUrl)}/api/chat`;
  const body = {
    model,
    messages: messages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.images?.length ? { images: m.images.map((i) => i.replace(/^data:[^;]+;base64,/, '')) } : {}),
    })),
    stream: true,
    options: {
      temperature: opts.temperature ?? 0.8,
      ...(opts.maxTokens ? { num_predict: opts.maxTokens } : {}),
    },
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: authHeaders(provider),
    body: JSON.stringify(body),
    signal: opts.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) throw new GatewayError(await readError(res), res.status);

  for await (const line of streamLines(res, opts.signal)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed) as {
        message?: { content?: string; thinking?: string };
        done?: boolean;
        prompt_eval_count?: number;
        eval_count?: number;
        error?: string;
      };
      if (parsed.error) throw new GatewayError(parsed.error);
      if (parsed.message?.thinking) yield { type: 'reasoning', text: parsed.message.thinking };
      if (parsed.message?.content) yield { type: 'delta', text: parsed.message.content };
      if (parsed.done && (parsed.prompt_eval_count || parsed.eval_count)) {
        yield {
          type: 'usage',
          usage: {
            promptTokens: parsed.prompt_eval_count,
            completionTokens: parsed.eval_count,
            totalTokens: (parsed.prompt_eval_count ?? 0) + (parsed.eval_count ?? 0),
          },
        };
      }
    } catch (err) {
      if (err instanceof GatewayError) throw err;
    }
  }
}

/* ------------------------------------------------------------------ 分派 */

export function buildMessages(req: ChatRequest): GatewayMessage[] {
  const messages: GatewayMessage[] = [];
  const system = req.systemPrompt ?? (req.personaId ? roommateSystemPrompt(req.personaId) : '');
  if (system) messages.push({ role: 'system', content: system });
  for (const m of req.messages) {
    if (m.role === 'system') continue;
    messages.push({
      role: m.role,
      content: m.content,
      images: m.attachments?.filter((a) => a.kind === 'image' && a.url).map((a) => a.url!) ?? undefined,
    });
  }
  return messages;
}

export async function* streamChat(
  provider: ProviderConfig,
  modelId: string,
  messages: GatewayMessage[],
  opts: StreamOptions = {},
): AsyncGenerator<StreamChunk> {
  if (!provider.enabled) throw new GatewayError(`厂商「${provider.name}」已被禁用，请到设置中启用`, 400);
  switch (provider.kind) {
    case 'mock':
      yield* mockStream(messages, opts);
      return;
    case 'openai':
      yield* openaiStream(provider, modelId, messages, opts);
      return;
    case 'anthropic':
      yield* anthropicStream(provider, modelId, messages, opts);
      return;
    case 'gemini':
      yield* geminiStream(provider, modelId, messages, opts);
      return;
    case 'ollama':
      yield* ollamaStream(provider, modelId, messages, opts);
      return;
    default:
      throw new GatewayError(`厂商「${provider.name}」(${provider.kind}) 不支持对话，请选择聊天模型`, 400);
  }
}

/** 聚合流式结果，供文档处理 / 脚本生成等非流式场景使用 */
export async function complete(
  provider: ProviderConfig,
  modelId: string,
  messages: GatewayMessage[],
  opts: StreamOptions = {},
): Promise<{ text: string; reasoning?: string; usage?: TokenUsage }> {
  let text = '';
  let reasoning = '';
  let usage: TokenUsage | undefined;
  for await (const chunk of streamChat(provider, modelId, messages, opts)) {
    if (chunk.type === 'delta') text += chunk.text;
    else if (chunk.type === 'reasoning') reasoning += chunk.text;
    else if (chunk.type === 'usage') usage = chunk.usage;
  }
  if (!text && !reasoning) throw new GatewayError('模型没有返回内容');
  return { text, reasoning: reasoning || undefined, usage };
}

/* ------------------------------------------------------------------ 连通性检测 */

export async function testProvider(provider: ProviderConfig): Promise<ProviderStatus> {
  const started = now();
  const base = {
    providerId: provider.id,
    checkedAt: now(),
  };
  const withLatency = (ok: boolean, message: string, models?: string[]): ProviderStatus => ({
    ...base,
    ok,
    message,
    latencyMs: now() - started,
    models,
  });

  try {
    if (provider.kind === 'mock') return withLatency(true, '演示引擎常驻可用');

    if (provider.kind === 'blender') {
      const { checkBlender } = await import('./services/blender.ts');
      const status = await checkBlender();
      return withLatency(status.installed, status.message, status.version ? [status.version] : undefined);
    }

    if (provider.kind === 'ollama') {
      const res = await fetch(`${normalizeBase(provider.baseUrl)}/api/tags`, {
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(await readError(res));
      const data = (await res.json()) as { models?: Array<{ name: string }> };
      const models = (data.models ?? []).map((m) => m.name);
      return withLatency(true, `Ollama 在线，已安装 ${models.length} 个模型`, models);
    }

    if (provider.kind === 'comfyui') {
      const res = await fetch(`${normalizeBase(provider.baseUrl)}/system_stats`, {
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(await readError(res));
      const data = (await res.json()) as { system?: { comfyui_version?: string } };
      return withLatency(true, `ComfyUI 在线 ${data.system?.comfyui_version ?? ''}`.trim());
    }

    if (provider.kind === 'sdwebui') {
      const res = await fetch(`${normalizeBase(provider.baseUrl)}/sdapi/v1/options`, {
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(await readError(res));
      return withLatency(true, 'Stable Diffusion WebUI 在线');
    }

    if (!provider.apiKey && provider.kind !== 'openai') {
      return withLatency(false, '尚未填写 API Key');
    }

    // 轻量列表接口
    const listUrl =
      provider.kind === 'gemini'
        ? `${normalizeBase(provider.baseUrl)}/models?key=${encodeURIComponent(provider.apiKey ?? '')}`
        : `${normalizeBase(provider.baseUrl)}/models`;
    const res = await fetch(listUrl, { headers: authHeaders(provider), signal: AbortSignal.timeout(10000) });
    if (res.ok) {
      const data = (await res.json()) as { data?: Array<{ id: string }>; models?: Array<{ name: string }> };
      const models = data.data?.map((m) => m.id) ?? data.models?.map((m) => m.name);
      return withLatency(true, `连接成功${models?.length ? `，可见 ${models.length} 个模型` : ''}`, models?.slice(0, 20));
    }
    if (res.status === 401 || res.status === 403) {
      return withLatency(false, `鉴权失败（${res.status}），请检查 API Key`);
    }
    return withLatency(false, await readError(res));
  } catch (err) {
    return withLatency(false, `连接失败：${errorMessage(err)}`);
  }
}
