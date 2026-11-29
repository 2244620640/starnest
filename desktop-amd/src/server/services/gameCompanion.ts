import { now } from '../utils.ts';
import { addMemory } from './memory.ts';

/**
 * 游戏陪伴 · 识图出话（两步法，参考开源项目 dsh-game-pet / Shinsekai 的做法）
 *
 * 为什么拆两步：
 *  一步到位（"描述画面 + 给建议"）模型会把 UI 逐项念出来（"画面里有血条和敌人"），
 *  那不是陪伴，是读屏。所以：
 *   第 1 步：视觉模型只看「这是哪款游戏 + 现下局势」，输出结构化 JSON（不描述画面）
 *   第 2 步：文本模型拿结构化局势，按人设说一句有用的短话（不念屏幕）
 *
 * 资源策略：视觉模型按需加载（keep_alive 短），文本模型常驻；游戏时两者都走 Ollama GPU。
 */

const KNOWN_GAMES: Array<[RegExp, string]> = [
  [/counter[- ]?strike|cs2|csgo/i, 'CS2'],
  [/卡拉彼丘|strinova|calabiyau/i, '卡拉彼丘'],
  [/valorant|无畏契约/i, '无畏契约'],
  [/delta force|三角洲/i, '三角洲行动'],
  [/call of duty|cod|使命召唤/i, '使命召唤'],
  [/overwatch|守望先锋/i, '守望先锋'],
  [/apex/i, 'Apex 英雄'],
  [/pubg|绝地求生|和平精英/i, 'PUBG'],
  [/rainbow six|彩虹六号/i, '彩虹六号'],
  [/the finals/i, 'The Finals'],
  [/battlefield|战地/i, '战地'],
  [/destiny|命运/i, '命运2'],
  [/minecraft|我的世界/i, '我的世界'],
  [/elden ring|艾尔登法环/i, '艾尔登法环'],
  [/black myth|黑神话/i, '黑神话：悟空'],
];

function guessGameFromTitle(title?: string): string | null {
  if (!title) return null;
  for (const [re, name] of KNOWN_GAMES) if (re.test(title)) return name;
  return null;
}

const OLLAMA_URL = (process.env.STARNEST_OLLAMA_URL ?? 'http://127.0.0.1:11434').replace(/\/$/, '');
const VISION_MODEL = process.env.STARNEST_VISION_MODEL ?? 'qwen2.5vl:3b';
const LLM_MODEL = process.env.STARNEST_GAME_LLM ?? 'qwen3:4b';

/**
 * 视觉模型择优：优先用调研推荐的最快档，不可用则回退。
 * 顺序：qwen3-vl:2b-instruct（快且中文好）→ qwen2.5vl:3b（现有基线）→ 环境变量 STARNEST_VISION_MODEL 强制
 */
const VISION_PREFERENCE = [
  'qwen3-vl:2b-instruct',
  'qwen2.5vl:3b',
];

let visionPick: { at: number; model: string } | null = null;

async function pickVisionModel(): Promise<string> {
  const forced = (process.env.STARNEST_VISION_MODEL ?? '').trim();
  if (forced) return forced;
  if (visionPick && Date.now() - visionPick.at < 5 * 60_000) return visionPick.model;
  let installed: string[] = [];
  try {
    const res = await fetch(`${OLLAMA_URL}/api/tags`);
    if (res.ok) {
      const data = (await res.json()) as { models?: Array<{ name?: string }> };
      installed = (data.models ?? []).map((m) => String(m.name ?? '')).filter(Boolean);
    }
  } catch {
    /* 探测失败就用默认 */
  }
  const hit = VISION_PREFERENCE.find((name) => installed.some((n) => n === name || n.startsWith(name.split(':')[0] + ':')));
  const model = hit ?? VISION_MODEL;
  visionPick = { at: Date.now(), model };
  return model;
}

export interface GameSituation {
  game: string;
  mode: string;
  player: string;
  enemy: string;
  objective: string;
  danger: number;
}

export interface GameObserveResult {
  ok: boolean;
  game: string | null;
  situation: GameSituation | null;
  line: string | null;
  elapsedMs: number;
  error?: string;
  model: { vision: string; llm: string };
}

interface OllamaChatResponse {
  message?: { content?: string };
  error?: string;
}

async function ollamaChat(model: string, messages: unknown[], keepAlive: string, timeoutMs: number): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        model,
        messages,
        stream: false,
        keep_alive: keepAlive,
        // qwen3 系列默认会先"思考"，思考占满 num_predict 时 content 为空；关掉思考直接出话
        ...(model.startsWith('qwen3') ? { think: false } : {}),
        options: { temperature: 0.6, num_predict: 220 },
      }),
    });
    if (!res.ok) throw new Error(`Ollama ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = (await res.json()) as OllamaChatResponse;
    return (data.message?.content ?? '').trim();
  } finally {
    clearTimeout(timer);
  }
}

function extractJson(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const STEP1_PROMPT = `你是游戏画面分析器。只看这一帧游戏截图，输出严格 JSON，不要任何解释。
字段：
- game: 游戏名（中文，不确定就写英文名；完全看不出写 "unknown"）
- mode: 当前模式/场景（如 对枪、跑图、回合开始、结算、菜单）
- player: 玩家自身状态一句话（血量/弹药/位置，只写看得到的）
- enemy: 敌人/对手状态一句话（有没有、距离、数量）
- objective: 当前目标一句话（该做什么）
- danger: 0-3 的危险度（3=马上要死）
只输出 JSON：{"game":"","mode":"","player":"","enemy":"","objective":"","danger":0}`;

const STEP2_SYSTEM = `你是"星巢"里的小陪伴，正在陪主人打游戏。
规则：
1. 只说一句，≤30 个汉字，口语化，活泼但不聒噪。
2. 绝不描述画面（不念"画面里有血条/敌人"这种）。
3. 按局势给最有用的建议或短吐槽；危险时直接提醒撤退/换位，平稳时轻松调侃。
4. 不编造没给的信息，不用列表、不用标点堆砌，不喊"主人"。
5. 只返回 JSON：{"line":"你的一句话"} —— 不要解释、不要复述输入、不要输出任何其他文字。`;

/* ------------------------------------------------------------------ 出话 */

/** 从局势里抽出关键信号 */
function signalsOf(s: GameSituation) {
  const text = `${s.mode} ${s.player} ${s.enemy} ${s.objective}`;
  const hp = /(?:血量|HP|生命)[^0-9]{0,4}(\d{1,3})/i.exec(text);
  const enemyCount = /(\d+)\s*(?:个|名)?\s*(?:敌人|对手|人)/.exec(text);
  return {
    hp: hp ? Number(hp[1]) : null,
    enemyCount: enemyCount ? Number(enemyCount[1]) : /无|没有|未发现/.test(s.enemy) ? 0 : null,
    visible: !/无|没有|未发现|未知/.test(s.enemy),
    roundStart: /回合开始|准备|开局|出生/.test(text),
    roundEnd: /结算|胜利|失败|回合结束/.test(text),
  };
}

const pick = (arr: string[]) => arr[Math.floor(Math.random() * arr.length)];

/**
 * 模板教练出话：0 延迟、不幻觉、不念屏幕。
 * LLM 打磨默认关闭（qwen3 关思考后会复述输入），需要时设 STARNEST_GAME_LLM_POLISH=1。
 */
function buildLine(s: GameSituation): string {
  const sig = signalsOf(s);
  if (s.danger >= 3) return pick(['快撤！血不多了', '别硬顶，先退一格', '危险，找掩体']);
  if (s.danger >= 2) return pick(['小心，先躲一下', '有人压过来了，稳住', '别露头，等一手']);
  if (sig.visible && (sig.enemyCount ?? 0) >= 2) return pick(['有人包夹，别硬刚', '两个方向都有，换个位置', '人不少，先架住']);
  if (sig.visible) return pick(['看到人了，别急着开枪', '有人，先卡住这条线', '对面露头了，稳住打']);
  if (sig.roundStart) return pick(['回合开始，稳一点', '开局先到位，别单走', '这回合慢慢来']);
  if (sig.roundEnd) return pick(['打得不错，歇一口', '这回合过了，继续']);
  if (sig.hp !== null && sig.hp <= 30) return pick(['血有点少，找机会回一下', '不多了，别对枪']);
  return pick(['稳住，别急', '别着急冲，先看信息', '这波慢慢来']);
}

let lastMemoryKey = '';
let lastMemoryAt = 0;
const MEMORY_COOLDOWN_MS = 3 * 60_000;

/** 把这次识图沉淀成长期记忆（限流 + 去重，失败不影响出话） */
function rememberGame(s: GameSituation): void {
  if (!s.game || s.game === '未知游戏') return;
  const key = `${s.game}|${s.mode}|${s.objective}|${s.danger}`;
  if (key === lastMemoryKey && now() - lastMemoryAt < MEMORY_COOLDOWN_MS) return;
  const summary = `和主人打${s.game}：${s.mode || s.objective || '正在进行'}`.slice(0, 60);
  const body = `模式：${s.mode}｜玩家：${s.player}｜对手：${s.enemy}｜目标：${s.objective}｜危险度：${s.danger}`.slice(0, 300);
  try {
    addMemory({ kind: 'fact', summary, body, importance: s.danger >= 2 ? 3 : 2 });
    lastMemoryKey = key;
    lastMemoryAt = now();
  } catch {
    /* 记忆失败不影响陪伴 */
  }
}

export async function observeGame(
  imageDataUrl: string,
  opts: { windowTitle?: string; kind?: 'competitive' | 'single' | 'none'; hudText?: string } = {},
): Promise<GameObserveResult> {
  const started = now();
  const visionModel = await pickVisionModel();
  const model = { vision: visionModel, llm: LLM_MODEL };
  if (!imageDataUrl.startsWith('data:image/')) {
    return { ok: false, game: null, situation: null, line: null, elapsedMs: 0, error: '图片格式必须是 data:image/...', model };
  }
  const base64 = imageDataUrl.slice(imageDataUrl.indexOf(',') + 1);
  const titleHint = (opts.windowTitle ?? '').trim();
  const hudText = (opts.hudText ?? '').trim().slice(0, 600);
  const fromTitle = guessGameFromTitle(titleHint);

  // 第 1 步：结构化局势（视觉模型，按需加载，keep_alive 短）
  let step1: Record<string, unknown> | null = null;
  try {
    const raw = await ollamaChat(
      visionModel,
      [
        {
          role: 'user',
          content:
            STEP1_PROMPT +
            (titleHint ? `\n参考：前台窗口标题是「${titleHint}」，若这是游戏名请据此填写 game。` : '') +
            (fromTitle ? `\n提示：标题看起来是「${fromTitle}」。` : '') +
            (hudText ? `\nOCR 读到的画面文字（HUD/字幕，可信）：${hudText}` : ''),
          images: [base64],
        },
      ],
      '2m',
      45_000,
    );
    step1 = extractJson(raw);
  } catch (error) {
    return { ok: false, game: null, situation: null, line: null, elapsedMs: now() - started, error: `视觉模型不可用：${(error as Error).message}`, model };
  }
  if (!step1) {
    return { ok: false, game: null, situation: null, line: null, elapsedMs: now() - started, error: '视觉模型没有返回可解析的 JSON', model };
  }

  const game = String(step1.game ?? 'unknown').trim() || 'unknown';
  const gameKnown = !/^(unknown|none|未知|不清楚|无法识别|PVP|对战)$/i.test(game);
  // 窗口标题是最可信的游戏名来源：标题命中已知游戏时**优先于**模型猜测（模型可能把 FPS 认成原神）
  const resolvedGame = fromTitle ?? (gameKnown ? game : '未知游戏');
  const situation: GameSituation = {
    game: resolvedGame,
    mode: String(step1.mode ?? ''),
    player: String(step1.player ?? ''),
    enemy: String(step1.enemy ?? ''),
    objective: String(step1.objective ?? ''),
    danger: Math.max(0, Math.min(3, Number(step1.danger ?? 0) || 0)),
  };

  // 第 2 步：出话（默认模板教练；LLM 打磨需显式开启）
  const template = buildLine(situation);
  if (process.env.STARNEST_GAME_LLM_POLISH !== '1') {
    rememberGame(situation);
    return { ok: true, game: resolvedGame, situation, line: template, elapsedMs: now() - started, model };
  }
  try {
    const line = await ollamaChat(
      LLM_MODEL,
      [
        { role: 'system', content: STEP2_SYSTEM },
        { role: 'user', content: `局势：${JSON.stringify(situation)}\n只输出 {"line":"..."}` },
      ],
      '5m',
      20_000,
    );
    const parsed = extractJson(line);
    const candidate = String((parsed && (parsed.line ?? parsed.text)) ?? '')
      .replace(/^["「『]+|["」』]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    // 严格校验：拒绝复述/列表/英文泄漏/过长
    const bad = !candidate || candidate.length > 40 || /JSON|game|mode|危险度|首先|用户|^- |^\d+\./.test(candidate);
    return { ok: true, game: resolvedGame, situation, line: bad ? template : candidate, elapsedMs: now() - started, model };
  } catch {
    return { ok: true, game: resolvedGame, situation, line: template, elapsedMs: now() - started, model };
  }
}

/** 卸载视觉模型（游戏退出时调用，释放显存） */
export async function unloadVisionModel(): Promise<{ ok: boolean; model: string }> {
  const model = await pickVisionModel();
  try {
    await fetch(`${OLLAMA_URL}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt: '', keep_alive: 0 }),
    });
    return { ok: true, model };
  } catch {
    return { ok: false, model };
  }
}

export function gameCompanionConfig() {
  return { ollamaUrl: OLLAMA_URL, visionModel: VISION_MODEL, visionPreference: VISION_PREFERENCE, llmModel: LLM_MODEL };
}
