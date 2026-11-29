import { addMemory } from './memory.ts';
import { synthesize } from './tts.ts';
import { getGameState, isGameMode, readSettings } from './gameMode.ts';
import { observeScreen } from './screenSense.ts';
import { errorMessage, now } from '../utils.ts';

/**
 * 游戏陪玩循环（笔记本端 P0 第 2–4 项串起来）
 *
 * tick 顺序：游戏模式判定 → 截屏 + OCR → 文本变化检测 → 事件分类
 *          → 小模型（CPU，num_gpu=0）出一句台词 → Kokoro 朗读 → 记忆入库
 *
 * 资源约束：全程零显存（LLM 走 Ollama num_gpu=0，OCR 走 RapidOCR CPU，TTS 走 Kokoro CPU）；
 * 默认 15 秒一帧，只在「画面文本变化」时才生成台词，避免复读和浪费 CPU。
 */

const OLLAMA = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const MODEL = process.env.STARNEST_GAME_MODEL || 'qwen3:0.6b';
const VOICE = process.env.STARNEST_GAME_VOICE || 'zf_xiaobei';
const MAX_LINE_CHARS = 40;

export interface CompanionLine {
  at: number;
  event: string;
  text: string;
  audioUrl?: string;
  durationMs?: number;
  llmMs: number;
  ttsMs: number;
  ocrText: string;
}

export interface CompanionState {
  running: boolean;
  intervalMs: number;
  busy: boolean;
  stats: { ticks: number; lines: number; idleSkips: number; unchanged: number; errors: number };
  lastError: string | null;
  lastTickAt: number | null;
  model: string;
  voice: string;
  lines: CompanionLine[];
}

let timer: NodeJS.Timeout | null = null;
let running = false;
let intervalMs = 15_000;
let busy = false;
let lastText = '';
let lastError: string | null = null;
let lastTickAt: number | null = null;
const stats = { ticks: 0, lines: 0, idleSkips: 0, unchanged: 0, errors: 0 };
const recentLines: CompanionLine[] = [];

function normalize(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/[|｜]/g, ' ')
    .trim();
}

/** 从画面文本猜事件（galgame/3A 通用词表，后续可配置） */
function classify(text: string): string {
  const t = text.toLowerCase();
  if (/(死亡|失败|game ?over|你死了|阵亡|战败|gameover|you died)/i.test(t)) return '死亡';
  if (/(胜利|通关|完成|clear|win|赢了|达成)/i.test(t)) return '胜利';
  if (/(选项|选择|choose|分支|chapter|序章|第.章)/i.test(t)) return '剧情';
  if (/(任务|quest|目标|objective)/i.test(t)) return '任务';
  return '画面';
}

/** 用 CPU 小模型生成一句台词（num_gpu=0 保证游戏时不占显存） */
async function makeLine(event: string, text: string): Promise<string> {
  const system =
    '你是一个陪玩家打游戏的桌宠：中文、口语、短句（不超过 30 字）、不说教、不复读。' +
    '根据画面文字说一句自然的陪伴台词：可以吐槽、关心、接话或好奇追问。不要罗列识别的文字。';
  const user = `事件：${event}\n画面文字：${text.slice(0, 300)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25_000);
  try {
    const res = await fetch(`${OLLAMA}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: readSettings().chatModel || MODEL,
        stream: false,
        think: false,
        options: { num_gpu: 0, num_thread: 8, num_predict: 64, temperature: 0.85, top_p: 0.9 },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const data = (await res.json()) as { message?: { content?: string }; response?: string };
    const raw = (data.message?.content ?? data.response ?? '').trim();
    const line = raw.replace(/^["「『]|["」』]$/g, '').replace(/\s+/g, '').slice(0, MAX_LINE_CHARS);
    return line || '这画面有点意思。';
  } finally {
    clearTimeout(timeout);
  }
}

/** 生成一句台词并朗读，返回完整记录 */
export async function composeLine(event: string, ocrText: string): Promise<CompanionLine> {
  const started = now();
  let text = '';
  let llmError: string | null = null;
  try {
    text = await makeLine(event, ocrText);
  } catch (err) {
    llmError = errorMessage(err);
    text = '';
  }
  const llmMs = now() - started;
  if (!text) {
    // 模型失败也要出声，避免"哑巴陪玩"
    text = '我在呢，继续。';
  }
  let audioUrl: string | undefined;
  let durationMs: number | undefined;
  let ttsMs = 0;
  const ttsStart = now();
  try {
    const result = await synthesize(text, { engine: 'kokoro', voice: VOICE });
    audioUrl = result.url;
    durationMs = result.durationMs;
    ttsMs = now() - ttsStart;
  } catch (err) {
    ttsMs = now() - ttsStart;
    lastError = `TTS 失败：${errorMessage(err)}`;
  }
  const line: CompanionLine = { at: now(), event, text, audioUrl, durationMs, llmMs, ttsMs, ocrText: ocrText.slice(0, 300) };
  if (llmError) lastError = `LLM 失败：${llmError}`;
  recentLines.unshift(line);
  if (recentLines.length > 20) recentLines.pop();
  stats.lines += 1;
  // 记忆：只记「有信息量」的画面，避免刷屏
  try {
    if (ocrText.length >= 8) {
      addMemory({
        roommateId: 'pet',
        summary: `游戏${event}：${ocrText.slice(0, 40)}`,
        body: `画面文字：${ocrText.slice(0, 240)}\n我说：${text}`,
        importance: event === '死亡' || event === '胜利' ? 3 : 2,
      });
    }
  } catch {
    /* 记忆写失败不影响陪玩 */
  }
  return line;
}

async function tick(): Promise<void> {
  if (!running || busy) return;
  busy = true;
  lastTickAt = now();
  stats.ticks += 1;
  try {
    if (!isGameMode()) {
      stats.idleSkips += 1;
      return;
    }
    const state = getGameState();
    // 只在「前台本身就是游戏」时用前台 pid；否则一律用白名单里的游戏窗口 pid。
    // 注意不能用 foreground.isGame —— 它表示"游戏模式已激活"，不等于前台是游戏。
    const fg = state.foreground;
    const fgIsTheGame = Boolean(fg && fg.matchedBy && !fg.matchedBy.startsWith('白名单窗口'));
    const pid = fgIsTheGame && fg ? fg.pid : (state.gameWindows[0]?.pid ?? 0);
    // 找不到游戏窗口就跳过（绝不截聊天/浏览器等无关窗口）
    if (!pid) {
      stats.idleSkips += 1;
      return;
    }
    const observation = await observeScreen(pid);
    if (!observation.ok) {
      stats.errors += 1;
      lastError = observation.error ?? '截屏/OCR 失败';
      return;
    }
    const text = normalize(observation.text);
    if (!text || text === lastText) {
      stats.unchanged += 1;
      return;
    }
    lastText = text;
    if (text.length < 6) {
      stats.unchanged += 1;
      return;
    }
    const event = classify(text);
    await composeLine(event, text);
    lastError = null;
  } catch (err) {
    stats.errors += 1;
    lastError = errorMessage(err);
  } finally {
    busy = false;
  }
}

export function startCompanion(interval?: number): CompanionState {
  if (Number.isFinite(interval) && Number(interval) >= 5000) {
    intervalMs = Math.min(120_000, Math.round(Number(interval)));
  }
  if (!running) {
    running = true;
    lastText = '';
    timer = setInterval(() => {
      void tick();
    }, intervalMs);
    timer.unref?.();
  }
  return companionState();
}

export function stopCompanion(): CompanionState {
  running = false;
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  return companionState();
}

export function companionState(): CompanionState {
  return {
    running,
    intervalMs,
    busy,
    stats: { ...stats },
    lastError,
    lastTickAt,
    model: readSettings().chatModel || MODEL,
    voice: VOICE,
    lines: recentLines.slice(0, 10),
  };
}

/** 测试用：不经过截屏，直接让模型对给定文本说一句 */
export async function sayAbout(text: string, event = '手动'): Promise<CompanionLine> {
  return composeLine(event, text.slice(0, 400));
}
