import { now } from '../utils.ts';

/**
 * 快速文本陪伴（本地小模型常驻）
 *
 * 实测（AMD / Ollama）：
 *   qwen2.5:1.5b-instruct 冷启动 7.2s（加载权重）→ 预热后 TTFT 20–60ms、整句 50–90ms
 *   qwen3 系列关思考会复述输入、开思考输出为空 → 不适合短对话
 * 因此：启动时预热一次并 keep_alive 30m，游戏中桌宠对话直接走这条快线。
 */

const OLLAMA_URL = (process.env.STARNEST_OLLAMA_URL ?? 'http://127.0.0.1:11434').replace(/\/$/, '');
const MODEL = process.env.STARNEST_FAST_MODEL ?? 'qwen2.5:1.5b-instruct';
const KEEP_ALIVE = process.env.STARNEST_FAST_KEEP_ALIVE ?? '30m';

export interface FastChatResult {
  ok: boolean;
  text: string;
  ms: number;
  model: string;
  error?: string;
}

async function call(messages: Array<{ role: string; content: string }>, timeoutMs: number, maxTokens: number, temperature = 0.8): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        model: MODEL,
        messages,
        stream: false,
        keep_alive: KEEP_ALIVE,
        // 按调研结论固定采样参数：
        // - 固定 num_ctx（避免每次重分配 KV 缓存导致 TTFT 抖动）
        // - 非贪婪 + presence_penalty 抑制小模型复读
        // - num_predict 封顶整句长度
        options: {
          temperature,
          top_p: 0.9,
          top_k: 40,
          presence_penalty: 1.5,
          repeat_penalty: 1.08,
          num_ctx: 2048,
          num_predict: maxTokens,
        },
      }),
    });
    if (!res.ok) throw new Error(`Ollama ${res.status}`);
    const data = (await res.json()) as { message?: { content?: string } };
    return (data.message?.content ?? '').trim();
  } finally {
    clearTimeout(timer);
  }
}

/** 预热：把模型权重加载进显存/内存（失败不影响主流程） */
export async function preloadFastModel(): Promise<{ ok: boolean; ms: number; error?: string }> {
  const started = now();
  try {
    await call([{ role: 'user', content: '你好' }], 120_000, 2);
    return { ok: true, ms: now() - started };
  } catch (error) {
    return { ok: false, ms: now() - started, error: (error as Error).message };
  }
}

export async function fastChat(system: string, user: string, opts: { timeoutMs?: number; maxTokens?: number; temperature?: number } = {}): Promise<FastChatResult> {
  const started = now();
  try {
    const text = await call(
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      opts.timeoutMs ?? 15_000,
      opts.maxTokens ?? 160,
      opts.temperature ?? 0.8,
    );
    return { ok: Boolean(text), text, ms: now() - started, model: MODEL };
  } catch (error) {
    return { ok: false, text: '', ms: now() - started, model: MODEL, error: (error as Error).message };
  }
}

export function fastChatConfig() {
  return { ollamaUrl: OLLAMA_URL, model: MODEL, keepAlive: KEEP_ALIVE };
}
