import { addMemory } from './memory.ts';
import { synthesize } from './tts.ts';
import { getGameState, isGameMode, readSettings } from './gameMode.ts';
import { observeScreen } from './screenSense.ts';
import { describeFrame, newSceneState, parseFrame, portraitHint, type ParsedFrame } from './sceneParser.ts';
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
const MODEL = process.env.STARNEST_GAME_MODEL || 'qwen2.5:1.5b';
const VOICE = process.env.STARNEST_GAME_VOICE || 'zf_xiaobei';
const MAX_LINE_CHARS = 40;

export interface CompanionLine {
  at: number;
  event: string;
  text: string;
  /** 说话角色（来自名字标签/文本推断） */
  speaker: string | null;
  /** 场景序号（背景切换 +1） */
  sceneId: number;
  sceneChanged: boolean;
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
  /** 最近一帧的结构化解析结果（角色/场景/台词），用于验收 */
  lastFrame: ParsedFrame | null;
  lines: CompanionLine[];
}

let timer: NodeJS.Timeout | null = null;
let running = false;
let intervalMs = 10_000;
let busy = false;
let lastText = '';
let lastError: string | null = null;
let lastTickAt: number | null = null;
let sceneState = newSceneState();
let lastFrame: ParsedFrame | null = null;
const stats = { ticks: 0, lines: 0, idleSkips: 0, unchanged: 0, errors: 0 };
const recentLines: CompanionLine[] = [];

function normalize(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/[|｜]/g, ' ')
    .trim();
}

/** 画面只是菜单/设置/存档/商店等 UI 时不要搭话（galgame 常见"社区中心/点数商店/讨论区"） */
function isUiText(text: string): boolean {
  const ui = /(社区中心|点数商店|讨论区|运行日期|游戏时间|截图|截屏|设置|设定|选项|退出|返回标题|开始游戏|继续游戏|读取存档|保存|加载|画廊|回想|CG|音量|全屏|窗口|语言|按键|操作说明)/;
  const hits = (text.match(ui) ?? []).length;
  // 命中 2 个以上 UI 词、且整段很短 → 判定为菜单
  return hits >= 2 && text.length <= 60;
}

/** 从画面文本猜事件（galgame/3A 通用词表，后续可配置） */
function classify(text: string): string {
  const t = text.toLowerCase();
  if (/(死亡|失败|game ?over|你死了|阵亡|战败|gameover|you died|复活|重来)/i.test(t)) return '死亡';
  if (/(胜利|通关|完成|clear|win|赢了|达成)/i.test(t)) return '胜利';
  if (/(选项|选择|choose|分支|chapter|序章|第.章)/i.test(t)) return '剧情';
  if (/(任务|quest|目标|objective|血量|HP|BOSS|Boss|击杀|等级|升级)/.test(text)) return '战斗';
  return '画面';
}

/** 用 CPU 小模型生成一句台词（num_gpu=0 保证游戏时不占显存） */
async function makeLine(event: string, text: string, structured?: string): Promise<string> {
  // 小模型（1–2B）对"提示词里写示例"很敏感，会直接抄；所以把示例放进**对话历史**里当 few-shot，
  // 模型只需照着语气接一句。温度压低一点减少胡言，num_predict 放宽到 64 防止半句被截断。
  const system =
    '你是坐在玩家旁边一起看他打游戏的桌宠。每次看到画面，就随口说一句很短的中文反应（不超过 25 字），' +
    '像朋友在旁边吐槽、惊叹、关心或接话。如果画面标了角色名，就针对那个角色说话；标了场景就结合场景气氛。' +
    '只输出这一句台词，不要解释、不要复述画面、不要提菜单。';
  const story = text
    .split(/[。！？!?\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(-4)
    .join('。');
  const scene = (story || text).slice(0, 160);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25_000);
  // 有结构化解析（角色/场景）就优先用它，让模型知道"谁在说、第几幕"
  const finalUser = structured ? `${structured}\n说一句：` : `画面：${scene}\n事件：${event}\n说一句：`;
  try {
    const res = await fetch(`${OLLAMA}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: readSettings().chatModel || MODEL,
        stream: false,
        keep_alive: '30m',
        think: false,
        options: { num_gpu: 0, num_thread: 8, num_predict: 64, temperature: 0.7, top_p: 0.9 },
        messages: [
          { role: 'system', content: system },
          // few-shot：与当前画面无关的两个例子，只教语气
          { role: 'user', content: '画面：天空忽然裂开一道口子，黑雨落下来。\n事件：剧情\n说一句：' },
          { role: 'assistant', content: '这天空……看着有点不妙啊。' },
          { role: 'user', content: '画面：他整整找了三天，只找到一枚烧焦的纽扣。\n事件：剧情\n说一句：' },
          { role: 'assistant', content: '找了这么久就剩这个……有点难受。' },
          { role: 'user', content: finalUser },
        ],
      }),
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const data = (await res.json()) as { message?: { content?: string }; response?: string };
    const raw = (data.message?.content ?? data.response ?? '').trim();
    const line = raw
      .replace(/^["「『]|["」』]$/g, '')
      .replace(/\s+/g, '')
      .split(/\n/)[0]
      .slice(0, MAX_LINE_CHARS);
    return line;
  } finally {
    clearTimeout(timeout);
  }
}

/** 生成一句台词并朗读，返回完整记录 */
export async function composeLine(event: string, ocrText: string, frame?: ParsedFrame | null): Promise<CompanionLine> {
  const started = now();
  let text = '';
  let llmError: string | null = null;
  const structured = frame ? `${describeFrame(frame)}${portraitHint(frame.portrait)}` : undefined;
  // 台词里如果已经带了「角色：」前缀，去掉以免气泡显示两次
  if (frame?.speaker) {
    const prefix = new RegExp(`^${frame.speaker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[：:]\\s*`);
    ocrText = ocrText.replace(prefix, '').trim();
  }
  try {
    text = await makeLine(event, ocrText, structured);
  } catch (err) {
    llmError = errorMessage(err);
    text = '';
  }
  const llmMs = now() - started;
  // 复述守卫：小模型容易把画面文字再念一遍（提示词禁止了但偶尔失效）
  if (text) {
    const lineOnly = text.replace(/[^\u4e00-\u9fa5]/g, '');
    const sceneOnly = ocrText.replace(/[^\u4e00-\u9fa5]/g, '');
    if (lineOnly.length >= 6 && sceneOnly.length >= 6) {
      const hit = lineOnly.split('').filter((ch) => sceneOnly.includes(ch)).length;
      const ratio = hit / lineOnly.length; // 台词里有多少字来自画面
      const share = lineOnly.length / sceneOnly.length; // 台词占画面的比例
      if (ratio > 0.8 && share > 0.5) {
        const pool = ['我在旁边看着呢，继续吧。', '这一段有点舍不得快进。', '别急，我陪你慢慢看。', '这气氛，我先不出声了。'];
        text = pool[Math.floor(Math.random() * pool.length)];
      }
    }
  }
  if (!text) text = '我在呢，继续。';
  // 模型偶尔会拿"菜单/设置"当借口搪塞；剧情/战斗事件下换一次更明确的提示
  const looksLikeRefusal = /菜单|设置|存档|商店|先看看|没什么好说|不知道说什么|继续玩吧|有什么想说的|新发现|好的，|收到/.test(text);
  if (looksLikeRefusal && event !== '菜单') {
    try {
      const retry = await makeLine(event, `${ocrText}\n（请针对这段画面里正在发生的事，像旁边看的人那样具体反应一句，不要泛泛而谈）`);
      if (retry && !/菜单|设置|存档|商店/.test(retry)) text = retry;
    } catch {
      /* 保留原台词 */
    }
  }
  // 关键：先把台词放进列表（桌宠气泡 3s 内就能看到文字），语音再异步补
  const line: CompanionLine = {
    at: now(),
    event,
    text,
    speaker: frame?.speaker ?? null,
    sceneId: frame?.sceneId ?? 0,
    sceneChanged: frame?.sceneChanged ?? false,
    llmMs,
    ttsMs: 0,
    ocrText: ocrText.slice(0, 300),
  };
  recentLines.unshift(line);
  if (recentLines.length > 20) recentLines.pop();
  stats.lines += 1;
  if (llmError) lastError = `LLM 失败：${llmError}`;

  // 语音默认关闭（先打磨文本）；打开后异步补音频，不阻塞气泡显示
  const speak = readSettings().speakEnabled;
  if (speak) {
    const ttsStart = now();
    try {
      const result = await synthesize(text, { engine: 'kokoro', voice: VOICE });
      line.audioUrl = result.url;
      line.durationMs = result.durationMs;
      line.ttsMs = now() - ttsStart;
    } catch (err) {
      line.ttsMs = now() - ttsStart;
      lastError = `TTS 失败：${errorMessage(err)}`;
    }
  }
  // 记忆：只记「有信息量」的画面，避免刷屏；带上角色/场景/立绘等结构信息
  try {
    const memoryText = (frame?.text ?? ocrText).trim();
    if (memoryText.length >= 6) {
      const who = frame?.speaker ? `[${frame.speaker}]` : '';
      const where = frame && frame.sceneId > 0 ? `第${frame.sceneId + 1}幕 ` : '';
      addMemory({
        roommateId: 'pet',
        summary: `游戏${event}：${where}${who}${memoryText.slice(0, 38)}`,
        body: JSON.stringify({
          speaker: frame?.speaker ?? null,
          sceneId: frame?.sceneId ?? 0,
          sceneChanged: frame?.sceneChanged ?? false,
          sceneSeconds: frame?.sceneSeconds ?? 0,
          portrait: frame?.portrait ?? null,
          text: memoryText.slice(0, 240),
          said: text,
          event,
        }),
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
    // 结构化解析：角色（名字标签/文本推断）+ 场景（背景指纹切换）
    const parsed = parseFrame(observation, sceneState);
    sceneState = parsed.state;
    lastFrame = parsed.frame;
    const text = normalize(parsed.frame.text || observation.text);
    if (!text || text === lastText) {
      stats.unchanged += 1;
      return;
    }
    lastText = text;
    if (text.length < 6) {
      stats.unchanged += 1;
      return;
    }
    if (isUiText(text)) {
      stats.unchanged += 1;
      return;
    }
    const event = classify(text);
    await composeLine(event, text, lastFrame);
    lastError = null;
  } catch (err) {
    stats.errors += 1;
    lastError = errorMessage(err);
  } finally {
    busy = false;
  }
}

export function startCompanion(interval?: number): CompanionState {
  const fromSettings = readSettings().screenshotIntervalMs;
  if (Number.isFinite(interval) && Number(interval) >= 500) {
    intervalMs = Math.min(120_000, Math.round(Number(interval)));
  } else if (Number.isFinite(fromSettings) && fromSettings >= 500) {
    intervalMs = Math.min(120_000, Math.round(fromSettings));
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

/** 设置里的截屏频率变化后调用：运行中则用新频率重建定时器 */
export function applyInterval(next?: number): CompanionState {
  const target = Number(next) >= 2000 ? Math.min(120_000, Math.round(Number(next))) : readSettings().screenshotIntervalMs;
  if (!Number.isFinite(target) || target < 2000) return companionState();
  intervalMs = target;
  if (running) {
    if (timer) clearInterval(timer);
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
    lastFrame,
    lines: recentLines.slice(0, 10),
  };
}

/** 测试用：不经过截屏，直接让模型对给定文本说一句（可指定角色） */
export async function sayAbout(text: string, event = '手动', speaker?: string | null): Promise<CompanionLine> {
  const frame: ParsedFrame = {
    at: now(),
    speaker: speaker?.trim() || null,
    text: text.slice(0, 400),
    context: [],
    sceneId: sceneState.sceneId,
    sceneChanged: false,
    sceneSeconds: Math.round((now() - sceneState.sceneStartedAt) / 1000),
    bgHash: '',
    portrait: null,
    confidence: 1,
  };
  return composeLine(event, text.slice(0, 400), frame);
}
