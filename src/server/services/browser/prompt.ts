import { getProvider, listProviders } from '../../db.ts';
import { complete } from '../../gateway.ts';
import { getComfyTemplate } from '../comfyui.ts';
import { errorMessage } from '../../utils.ts';
import type { AgentConfig, AgentPromptPack, ProviderConfig } from '../../../shared/types.ts';

/**
 * 指令解析 + 提示词生成 + 安全过滤。
 *
 * 两条通道：
 * 1. 真实文本模型（gateway.complete）→ 要求只输出 JSON，失败/超时自动降级；
 * 2. mock 演示引擎 / 无可用模型 → 本地正则解析 + 规则化英文标签，保证全流程离线可跑通。
 *
 * 安全红线：用户指令命中不当内容 → 友好拒绝（不进入生成）；模型返回的正向 / 负向
 * 提示词同样二次清洗，负向永远包含 `nsfw, explicit`。
 */

export interface TextEngine {
  provider: ProviderConfig;
  modelId: string;
}

/** 解析 + 生成提示词用的文本引擎（缺省 mock；厂商被删/禁用时自动回落） */
export function resolveTextEngine(config: Pick<AgentConfig, 'providerId' | 'model'>): TextEngine {
  const providers = listProviders();
  let provider = config.providerId ? getProvider(config.providerId) : undefined;
  if (!provider || !provider.enabled) {
    provider =
      providers.find((item) => item.enabled && item.kind === 'mock') ??
      providers.find((item) => item.enabled) ??
      undefined;
  }
  if (!provider) {
    throw new Error('没有可用的文本模型厂商：请到「设置 → 模型与厂商」启用一个厂商（演示引擎也可以）。');
  }
  const modelId =
    config.model ??
    provider.models.find((model) => model.capabilities.includes('chat'))?.id ??
    provider.models[0]?.id ??
    'nest-pro';
  return { provider, modelId };
}

/** 提示词包 + 生成参数建议（在线 ComfyUI 时直接用；mock/OpenAI 引擎忽略 templateId） */
export interface AgentPromptPlan extends AgentPromptPack {
  /** 建议生成宽度（来自模板推荐参数 + 画面方向） */
  width: number;
  /** 建议生成高度 */
  height: number;
  /** 建议 ComfyUI 模板 id（显式指定优先；否则在线 ComfyUI 用 sdxl-anime） */
  templateId?: string;
  /** 建议理由（写进 step detail / 日志） */
  suggestion?: string;
}

/** 正文里与「角色设定/立绘」最相关的段落关键词 */
const PROMPT_SECTION_KEYWORDS: Array<[RegExp, number]> = [
  [/立绘/, 5],
  [/设定/, 5],
  [/形象|外观/, 5],
  [/服装|服饰|穿着|外套|军装|制服|连衣裙|长裙/, 4],
  [/发色|发型|头发/, 4],
  [/瞳色|瞳孔|眼睛|眼眸/, 4],
  [/武器|步枪|枪械|手持/, 3],
  [/身高|体型|身材/, 2],
  [/人物|角色|人形/, 2],
  [/性格|台词/, 1],
];

/**
 * 从 wiki 正文里挑「立绘 / 设定 / 形象 / 服装」相关段落作为提示词上下文。
 * 返回文本 ≤ maxChars（默认 2500），避免把整页导航与历史原型塞给模型。
 */
export function extractPromptExcerpt(text: string, maxChars = 2500): string {
  const cleaned = (text || '').replace(/\r\n?/g, '\n').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  const paragraphs = cleaned
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const scored = paragraphs.map((paragraph, index) => {
    let score = 0;
    for (const [pattern, weight] of PROMPT_SECTION_KEYWORDS) {
      if (pattern.test(paragraph)) score += weight;
    }
    // 段首第一段（通常是角色定义）适当加分
    if (index === 0) score += 1;
    return { paragraph, index, score };
  });
  if (!scored.length) return cleaned.slice(0, maxChars);
  const picked = [...scored].sort((a, b) => b.score - a.score || a.index - b.index);
  const chosen: Array<{ paragraph: string; index: number }> = [];
  let length = 0;
  for (const item of picked) {
    if (item.score <= 0 && chosen.length >= 2) continue;
    if (length + item.paragraph.length + 1 > maxChars) continue;
    chosen.push(item);
    length += item.paragraph.length + 1;
    if (length >= maxChars - 80) break;
  }
  if (length < 400) {
    // 命中段落太少（页面结构差异），退回正文前 maxChars
    return cleaned.slice(0, maxChars);
  }
  chosen.sort((a, b) => a.index - b.index);
  return chosen
    .map((item) => item.paragraph)
    .join('\n')
    .slice(0, maxChars);
}

function comfyEngineEnabled(): boolean {
  try {
    return listProviders().some((provider) => provider.enabled && provider.kind === 'comfyui');
  } catch {
    return false;
  }
}

function templateRecommendedSize(templateId: string | undefined): { width: number; height: number } | null {
  if (!templateId) return null;
  try {
    const template = getComfyTemplate(templateId);
    const params = template?.recommended?.params;
    const width = Number(params?.width);
    const height = Number(params?.height);
    if (Number.isFinite(width) && Number.isFinite(height) && width >= 256 && height >= 256) {
      return { width: Math.round(width), height: Math.round(height) };
    }
  } catch {
    /* 模板损坏 / 不存在时用默认尺寸 */
  }
  return null;
}

/**
 * 生成阶段的参数建议：templateId + width/height。
 * - 显式请求/配置的 templateId 最高优先；
 * - 启用 ComfyUI 时默认用 `sdxl-anime`（媒体模块内置动漫插画模板），
 *   没有该模板再回落到 img2img（有参考图）/ t2i；
 * - 未启用 ComfyUI 时只作为「建议」，mock/OpenAI 引擎忽略模板。
 */
export function suggestGenerationPlan(input: {
  parsed: ParsedInstruction;
  instruction: string;
  refsCount: number;
  explicitTemplateId?: string;
  comfyEnabled?: boolean;
}): { width: number; height: number; templateId?: string; suggestion: string } {
  const hasComfy = input.comfyEnabled ?? comfyEngineEnabled();
  let templateId = input.explicitTemplateId?.trim() || undefined;
  if (!templateId) {
    if (hasComfy) {
      templateId = templateRecommendedSize('sdxl-anime') ? 'sdxl-anime' : undefined;
    }
    if (!templateId) {
      if (input.refsCount > 0 && templateRecommendedSize('sdxl-img2img')) templateId = 'sdxl-img2img';
      else if (templateRecommendedSize('sdxl-anime')) templateId = 'sdxl-anime';
      else if (input.refsCount > 0 && templateRecommendedSize('sdxl-char-img2img')) templateId = 'sdxl-char-img2img';
      else templateId = input.refsCount > 0 ? 'sdxl-img2img' : 'sdxl-t2i';
    }
  }

  const base = templateRecommendedSize(templateId) ?? { width: 1024, height: 1024 };
  let { width, height } = base;
  const text = `${input.instruction} ${input.parsed.extra ?? ''}`;
  const landscape = /横屏|横版|宽屏|壁纸|海报|16:9|landscape/i.test(text);
  const portrait = /竖屏|竖版|全身|立绘|角色卡|9:16|portrait/i.test(text);
  const square = /方图|正方形|头像|1:1|square/i.test(text);
  if (square) {
    width = 1024;
    height = 1024;
  } else if (landscape) {
    width = 1216;
    height = 832;
  } else if (portrait) {
    width = 832;
    height = 1216;
  }
  width = Math.min(1536, Math.max(512, Math.round(width / 8) * 8));
  height = Math.min(1536, Math.max(512, Math.round(height / 8) * 8));
  return {
    width,
    height,
    templateId,
    suggestion: `${templateId ?? '默认模板'} 推荐 ${width}×${height}`,
  };
}

/* ------------------------------------------------------------------ 安全过滤 */

/** 不当内容关键词（指令 / 提示词共用）。注意不要误伤「少女前线」这类正常词。 */
const UNSAFE_PATTERNS: RegExp[] = [
  /nsfw/i,
  /\bexplicit\b/i,
  /\bnudity?\b/i,
  /\bnaked\b/i,
  /\bporn/i,
  /\bhentai\b/i,
  /\becchi\b/i,
  /\bloli\b/i,
  /\bshota\b/i,
  /\bsex(?:ual|y)?\b/i,
  /裸体|全裸|半裸|裸露|露点|脱光|一丝不挂/,
  /色情|情色|涩图|色图|成人内容|少儿不宜/,
  /性行为|做爱|性交|口交|乳交|调教|迷奸|强奸|强暴/,
  /萝莉|幼女|正太|恋童|儿童色情|未成年.*(?:裸|性|色情)/,
];

/** 指令级安全检查：命中返回关键词 */
export function findUnsafeTerm(text: string): string | null {
  for (const pattern of UNSAFE_PATTERNS) {
    const match = pattern.exec(text);
    if (match) return match[0];
  }
  return null;
}

export const SAFE_REFUSAL_MESSAGE =
  '抱歉，这个请求涉及不当内容（裸露、色情或未成年相关），我不能生成这张插画。' +
  '可以换成正常的角色立绘、服装设计或场景插画，我会继续帮你完成。';

/** 剔除单个标签里的不当词（返回 null 表示整段丢弃） */
function cleanTag(tag: string): string | null {
  const trimmed = tag.replace(/\s+/g, ' ').trim();
  if (!trimmed) return null;
  if (findUnsafeTerm(trimmed)) return null;
  return trimmed.slice(0, 120);
}

/** 清洗逗号分隔的提示词片段 */
export function sanitizeTags(text: string): string {
  if (!text) return '';
  const parts = text
    .split(/[,，;；\n]+/)
    .map(cleanTag)
    .filter((part): part is string => Boolean(part));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(part);
  }
  return out.join(', ');
}

/** 负向提示词：去不当词 + 强制包含 nsfw, explicit + 基础质量负向词 */
export function ensureNegative(raw: string | undefined): string {
  const base = sanitizeTags(raw ?? '');
  const required = [
    'nsfw',
    'explicit',
    'lowres',
    'bad anatomy',
    'bad hands',
    'missing fingers',
    'extra digits',
    'blurry',
    'jpeg artifacts',
    'watermark',
    'text',
    'signature',
    'username',
    'logo',
  ];
  const existing = new Set(base ? base.split(', ').map((t) => t.toLowerCase()) : []);
  const merged = [...required.filter((token) => !existing.has(token)), base].filter(Boolean).join(', ');
  return merged || 'nsfw, explicit';
}

/** 最终提示词包安全校验：positive 非空且不含不当词；negative 必含 nsfw, explicit */
export function finalizePromptPack(raw: Partial<AgentPromptPack>, fallback: AgentPromptPack): AgentPromptPack {
  const positive = sanitizeTags(raw.positive ?? '') || fallback.positive;
  const negative = ensureNegative(raw.negative ?? '');
  const style = sanitizeTags(raw.style ?? '') || fallback.style;
  const summary = (raw.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 600) || fallback.summary;
  const tags = Array.isArray(raw.tags)
    ? Array.from(
        new Set(
          raw.tags
            .filter((tag): tag is string => typeof tag === 'string')
            .map((tag) => tag.replace(/\s+/g, ' ').trim().slice(0, 40))
            .filter((tag) => tag && !findUnsafeTerm(tag)),
        ),
      ).slice(0, 12)
    : [];
  return {
    positive,
    negative,
    style,
    tags: tags.length ? tags : fallback.tags,
    summary,
  };
}

/* ------------------------------------------------------------------ 指令解析 */

export interface ParsedInstruction {
  game?: string;
  character?: string;
  extra?: string;
}

/** 去多余空白；把「95 式」这种数字 + 空格 + 汉字压紧 */
function cleanEntityName(raw: string): string {
  return raw
    .replace(/[\u3000\s]+/g, ' ')
    .replace(/(\d)\s+(?=[\u4e00-\u9fff])/g, '$1')
    .replace(/^[《》「」【】"'“”‘’\s]+|[《》「」【】"'“”‘’\s]+$/g, '')
    .replace(/[，。,.!?！？；;：:]+$/g, '')
    .trim()
    .slice(0, 60);
}

/** 本地规则解析：模型不可用 / mock 引擎时的兜底 */
export function localParseInstruction(instruction: string): ParsedInstruction {
  const text = (instruction ?? '').replace(/\s+/g, ' ').trim();
  let game: string | undefined;
  let character: string | undefined;

  const bookMatch = /《([^《》]{1,40})》/.exec(text);
  if (bookMatch) game = cleanEntityName(bookMatch[1]);
  if (!game) {
    const gameMatch = /(?:游戏|作品|动画|漫画)\s*[:：]?\s*([\u4e00-\u9fffA-Za-z0-9·\-]{2,30})/.exec(text);
    if (gameMatch) game = cleanEntityName(gameMatch[1]);
  }

  const patterns: RegExp[] = [
    /里面的?\s*([\u4e00-\u9fffA-Za-z0-9·._\- ]{1,30}?)\s*角色/,
    /(?:中的|里的|内的)\s*([\u4e00-\u9fffA-Za-z0-9·._\- ]{1,30}?)\s*(?:角色|人物|的)/,
    /(?:《[^》]*》)的?\s*([\u4e00-\u9fffA-Za-z0-9·._\- ]{1,30}?)\s*(?:角色|人物)/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) {
      character = cleanEntityName(match[1]);
      if (character) break;
    }
  }
  if (!character) {
    // 兜底：去掉书名号与游戏名后，取「角色」前的短语
    const withoutGame = game ? text.replace(new RegExp(game.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), ' ') : text;
    const match = /([\u4e00-\u9fffA-Za-z0-9][\u4e00-\u9fffA-Za-z0-9·._\- ]{0,20}?)\s*(?:角色|人物|立绘|插画)/.exec(
      withoutGame,
    );
    if (match) character = cleanEntityName(match[1]);
  }
  if (!character && game) {
    const rest = text
      .replace(/《[^》]*》/g, ' ')
      .replace(/帮我|请|生成|画|绘制|一张|一个|插画|立绘|图片|角色|游戏/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (rest && rest.length <= 24) character = cleanEntityName(rest);
  }

  // extra：样式 / 场景等剩余要求（取「插画/立绘/壁纸」等风格词）
  const extraMatch = /(插画|立绘|壁纸|海报|头像|全身像|半身像|场景|Q版|厚涂|水彩|赛博朋克|国风|像素风)/.exec(text);
  const extra = extraMatch ? extraMatch[1] : undefined;

  return {
    game: game || undefined,
    character: character || undefined,
    extra,
  };
}

/** 宽松 JSON 提取（容忍 ```json 代码块、前后解释文字） */
export function parseJsonLoose<T>(text: string): T | null {
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1];
  const candidates = [fenced ?? '', text];
  for (const candidate of candidates) {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) continue;
    try {
      return JSON.parse(candidate.slice(start, end + 1)) as T;
    } catch {
      /* 继续尝试 */
    }
  }
  return null;
}

export interface ParseResult {
  parsed: ParsedInstruction;
  /** 是否用了本地规则兜底 */
  fallback: boolean;
  note?: string;
}

/** 解析用户指令：优先模型 JSON，失败时本地正则兜底 */
export async function parseInstruction(
  instruction: string,
  engine: TextEngine,
  opts: { signal?: AbortSignal } = {},
): Promise<ParseResult> {
  const local = localParseInstruction(instruction);
  if (engine.provider.kind === 'mock') {
    return { parsed: local, fallback: true, note: '演示引擎：已用本地规则解析指令' };
  }
  try {
    const { text } = await complete(
      engine.provider,
      engine.modelId,
      [
        {
          role: 'system',
          content:
            '你是游戏角色资料解析器。从用户的绘图指令中提取游戏名与角色名，只输出 JSON，不要任何解释：' +
            '{"game":"游戏名或空字符串","character":"角色名或空字符串","extra":"额外风格要求或空字符串"}。' +
            '角色名保留原文（例如 95式 / 95 / M4A1），不要翻译。',
        },
        { role: 'user', content: instruction.slice(0, 1000) },
      ],
      { temperature: 0.1, maxTokens: 300, signal: opts.signal },
    );
    const parsed = parseJsonLoose<{ game?: unknown; character?: unknown; extra?: unknown }>(text);
    const safe = parsed
      ? {
          game: typeof parsed.game === 'string' ? cleanEntityName(parsed.game) || undefined : undefined,
          character:
            typeof parsed.character === 'string' ? cleanEntityName(parsed.character) || undefined : undefined,
          extra: typeof parsed.extra === 'string' ? parsed.extra.trim().slice(0, 120) || undefined : undefined,
        }
      : null;
    if (!safe || (!safe.game && !safe.character)) {
      return { parsed: local, fallback: true, note: '模型没有返回可解析的 JSON，已用本地规则兜底' };
    }
    return {
      parsed: {
        game: safe.game ?? local.game,
        character: safe.character ?? local.character,
        extra: safe.extra ?? local.extra,
      },
      fallback: false,
    };
  } catch (err) {
    return {
      parsed: local,
      fallback: true,
      note: `模型解析失败，已用本地规则兜底：${errorMessage(err).slice(0, 120)}`,
    };
  }
}

/* ------------------------------------------------------------------ 本地提示词生成 */

const GAME_EN: Record<string, string> = {
  少女前线: 'girls frontline',
  少女前線: 'girls frontline',
  原神: 'genshin impact',
  崩坏: 'honkai',
  崩坏3: 'honkai impact 3rd',
  崩坏星穹铁道: 'honkai star rail',
  明日方舟: 'arknights',
  碧蓝航线: 'azur lane',
  蔚蓝档案: 'blue archive',
  战双帕弥什: 'punishing gray raven',
  尼尔: 'nier automata',
  胜利女神: 'nikke',
};

const CHARACTER_EN: Record<string, string> = {
  '95式': 'qbz-95',
  '95': 'type 95',
  M4A1: 'm4a1',
  AK47: 'ak-47',
  雷姆: 'rem',
  拉姆: 'ram',
};

function toEnglishGame(game?: string): string {
  if (!game) return '';
  const direct = GAME_EN[game];
  if (direct) return direct;
  const fuzzy = Object.entries(GAME_EN).find(([key]) => game.includes(key));
  return fuzzy ? fuzzy[1] : game;
}

function toEnglishCharacter(character?: string): string {
  if (!character) return '';
  const direct = CHARACTER_EN[character];
  if (direct) return direct;
  const fuzzy = Object.entries(CHARACTER_EN).find(([key]) => character.includes(key));
  return fuzzy ? fuzzy[1] : character;
}

interface AppearanceHints {
  hair?: string;
  eyes?: string;
  outfit?: string;
  weapon?: string;
}

const HAIR_COLOR_EN: Record<string, string> = {
  白: 'white',
  银: 'silver',
  黑: 'black',
  金: 'blonde',
  棕: 'brown',
  蓝: 'blue',
  红: 'red',
  粉: 'pink',
  紫: 'purple',
  灰: 'grey',
  绿: 'green',
};
const EYE_COLOR_EN: Record<string, string> = {
  白: 'white',
  银: 'silver',
  黑: 'black',
  金: 'golden',
  棕: 'brown',
  蓝: 'blue',
  红: 'red',
  粉: 'pink',
  紫: 'purple',
  灰: 'grey',
  绿: 'green',
};

const HAIR_STYLE_EN: Array<[RegExp, string]> = [
  [/双马尾/, 'twintails'],
  [/单马尾|马尾/, 'ponytail'],
  [/丸子头|盘发/, 'hair bun'],
  [/短发/, 'short hair'],
  [/中长发/, 'medium hair'],
  [/卷发/, 'curly hair'],
  [/长发/, 'long hair'],
];

const OUTFIT_EN: Array<[RegExp, string]> = [
  [/军装|军服|作战服|战术服/, 'military uniform, tactical gear'],
  [/制服/, 'uniform'],
  [/连衣裙/, 'dress'],
  [/水手服/, 'sailor uniform'],
  [/和服/, 'kimono'],
  [/旗袍/, 'cheongsam'],
  [/女仆装/, 'maid outfit'],
  [/礼服/, 'formal dress'],
  [/斗篷/, 'cape'],
  [/外套/, 'coat'],
];

const WEAPON_EN: Array<[RegExp, string]> = [
  [/95式|QBZ-?95|步枪|突击步枪/i, 'holding a rifle'],
  [/狙击枪|狙击步枪/, 'holding a sniper rifle'],
  [/手枪/, 'holding a pistol'],
  [/机枪/, 'holding a machine gun'],
  [/冲锋枪/, 'holding a submachine gun'],
  [/刀|剑/, 'holding a sword'],
  [/弓/, 'holding a bow'],
];

/**
 * 极小规模的「已知角色外观」兜底表：只在 wiki 正文没写清发色/瞳色时补全，
 * 避免演示提示词里全是通用词。真实接入的模型会以资料正文为准重新生成。
 */
const KNOWN_APPEARANCE: Record<string, AppearanceHints> = {
  '少女前线:95式': {
    hair: 'black long hair',
    eyes: 'amber eyes',
    outfit: 'white chinese style dress',
    weapon: 'holding a qbz-95 rifle',
  },
  '少女前线:97式': {
    hair: 'black long hair',
    eyes: 'amber eyes',
    outfit: 'white chinese style dress',
    weapon: 'holding a qbz-97 rifle',
  },
};

function knownAppearance(parsed: ParsedInstruction): AppearanceHints {
  if (parsed.game && parsed.character) {
    const hit = KNOWN_APPEARANCE[`${parsed.game}:${parsed.character}`];
    if (hit) return hit;
  }
  if (parsed.character) {
    const entry = Object.entries(KNOWN_APPEARANCE).find(([key]) => key.endsWith(`:${parsed.character}`));
    if (entry) return entry[1];
  }
  return {};
}

/** 从 wiki 正文里提取外观线索（中文正则，尽力而为） */
export function extractAppearanceHints(text: string): AppearanceHints {
  const hints: AppearanceHints = {};
  const flat = (text || '').replace(/\s+/g, '');
  const hairColor = /([白黑银金棕蓝红粉紫灰])(?:色)?(?:的)?(?:长发|短发|中长发|双马尾|马尾|卷发|直发)/.exec(flat);
  const hairStyle = HAIR_STYLE_EN.find(([pattern]) => pattern.test(flat));
  if (hairStyle) {
    const color = hairColor ? HAIR_COLOR_EN[hairColor[1]] : '';
    hints.hair = color ? `${color} ${hairStyle[1]}` : hairStyle[1];
  } else if (hairColor) {
    hints.hair = `${HAIR_COLOR_EN[hairColor[1]] ?? ''} hair`.trim();
  } else if (/发|头发|双马尾|马尾/.test(flat)) {
    hints.hair = 'long hair';
  }

  const eyeColor = /([白黑银金棕蓝红粉紫灰绿])(?:色)?(?:的)?(?:双)?(?:眼瞳|瞳孔|眼睛|眼眸)/.exec(flat);
  if (eyeColor) hints.eyes = `${EYE_COLOR_EN[eyeColor[1]] ?? ''} eyes`.trim();
  else if (/眼瞳|瞳孔|眼睛/.test(flat)) hints.eyes = 'beautiful eyes';

  const outfit = OUTFIT_EN.find(([pattern]) => pattern.test(flat));
  if (outfit) {
    const outfitColor = /([白黑银蓝红粉紫灰])(?:色)?(?:的)?(?:军装|军服|制服|战术服|作战服|连衣裙|水手服|和服|旗袍|女仆装|礼服|斗篷|外套)/.exec(
      flat,
    );
    const colorEn = outfitColor ? HAIR_COLOR_EN[outfitColor[1]] : '';
    hints.outfit = colorEn ? `${colorEn} ${outfit[1]}` : outfit[1];
  }

  const weapon = WEAPON_EN.find(([pattern]) => pattern.test(flat));
  if (weapon) hints.weapon = weapon[1];

  return hints;
}

/** 合并「正文提取」与「已知角色表」：正文里带颜色/更具体的描述优先 */
function mergeHint(extracted: string | undefined, known: string | undefined): string | undefined {
  if (extracted && known) {
    const hasColor = /(white|black|silver|blonde|brown|blue|red|pink|purple|grey|green|amber|golden)/i.test(extracted);
    return hasColor ? extracted : known;
  }
  return extracted ?? known;
}

/** 本地规则生成提示词（mock 引擎 / 模型失败兜底） */
export function buildLocalPromptPack(
  parsed: ParsedInstruction,
  instruction: string,
  pageText: string,
  refCount: number,
): AgentPromptPack {
  const extracted = extractAppearanceHints(pageText || instruction);
  const known = knownAppearance(parsed);
  const hints: AppearanceHints = {
    hair: mergeHint(extracted.hair, known.hair),
    eyes: mergeHint(extracted.eyes, known.eyes),
    outfit: mergeHint(extracted.outfit, known.outfit),
    weapon: known.weapon ?? extracted.weapon,
  };
  const gameEn = toEnglishGame(parsed.game);
  const characterEn = toEnglishCharacter(parsed.character);
  const styleWord = /Q版/.test(instruction) ? 'Q版' : '';

  const positiveParts = [
    'masterpiece',
    'best quality',
    'ultra-detailed',
    'highres',
    '1girl',
    'solo',
    'full body',
    'anime illustration',
    'official art style',
    gameEn && gameEn !== parsed.game ? gameEn : '',
    characterEn && characterEn !== parsed.character ? characterEn : '',
    hints.hair ?? 'long hair',
    hints.eyes ?? 'detailed eyes',
    hints.outfit ?? 'detailed outfit',
    hints.weapon ?? '',
    'dynamic pose',
    'cinematic lighting',
    'soft lighting',
    'character focus',
    styleWord === 'Q版' ? 'chibi' : '',
  ].filter(Boolean);

  const negative = ensureNegative(
    'lowres, bad anatomy, bad hands, missing fingers, extra digits, fewer digits, blurry, ' +
      'jpeg artifacts, watermark, text, signature, username, logo, ' +
      (refCount ? 'deformed, mutated, bad proportions' : ''),
  );

  const tagParts = new Set<string>();
  if (parsed.game) tagParts.add(parsed.game);
  if (parsed.character) tagParts.add(parsed.character);
  tagParts.add('角色立绘');
  tagParts.add('二次元');
  if (hints.hair) tagParts.add(`发色/发型：${hints.hair}`);
  if (hints.eyes) tagParts.add(`瞳色：${hints.eyes}`);
  if (hints.outfit) tagParts.add(`服装：${hints.outfit}`);
  if (hints.weapon) tagParts.add(`武器：${hints.weapon}`);
  tagParts.add(refCount ? `参考图：${refCount} 张` : '参考图：无');

  const cleanedPage = (pageText || '').replace(/\s+/g, ' ').trim();
  const summary = cleanedPage
    ? summarizePage(cleanedPage, 280)
    : `${parsed.game ?? '未知游戏'} 的 ${parsed.character ?? '未知角色'}：未抓到正文，已按角色名与通用动漫立绘要素生成。`;

  return {
    positive: positiveParts.join(', '),
    negative,
    style: '二次元角色立绘，柔和打光，官方设定集质感，细节清晰',
    tags: [...tagParts].slice(0, 12),
    summary,
  };
}

/** 中文设定摘要：去掉 wiki 的 == 标题 / 导航噪声，取前几句 */
export function summarizePage(text: string, maxChars = 280): string {
  const cleaned = text
    .replace(/\s+/g, ' ')
    .replace(/={2,}/g, ' ')
    .replace(/跳转到导航|跳转到搜索|本页面由[^。]*?提供/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const sentences = cleaned.split(/(?<=[。！？!?])/).map((sentence) => sentence.trim()).filter(Boolean);
  let out = '';
  for (const sentence of sentences) {
    if (out && out.length + sentence.length > maxChars) break;
    out += sentence;
    if (out.length >= maxChars * 0.6) break;
  }
  const final = (out || cleaned).trim();
  return final.length > maxChars ? `${final.slice(0, maxChars)}…` : final;
}

/* ------------------------------------------------------------------ 模型提示词生成 */

export interface PromptContext {
  instruction: string;
  parsed: ParsedInstruction;
  pageText: string;
  /** 已按「立绘/设定/形象/服装」筛选并截断到 2500 字的提示词上下文 */
  excerpt?: string;
  sources: Array<{ title: string; url: string }>;
  refCount: number;
}

export interface PromptPackResult {
  pack: AgentPromptPack;
  fallback: boolean;
  note?: string;
}

/** 生成提示词包：优先模型 JSON，失败 / mock 时走本地规则 */
export async function buildPromptPack(
  context: PromptContext,
  engine: TextEngine,
  opts: { signal?: AbortSignal } = {},
): Promise<PromptPackResult> {
  // 只把角色设定相关的摘录喂给模型（≤2500 字，避免整页导航/历史原型干扰）
  const sourceText = (context.excerpt ?? '').trim() || context.pageText;
  const local = buildLocalPromptPack(context.parsed, context.instruction, sourceText, context.refCount);
  if (engine.provider.kind === 'mock') {
    return { pack: local, fallback: true, note: '演示引擎：已用本地规则生成 SDXL 提示词' };
  }
  try {
    const excerpt = sourceText.slice(0, 2500);
    const { text } = await complete(
      engine.provider,
      engine.modelId,
      [
        {
          role: 'system',
          content:
            '你是动漫插画提示词工程师。根据角色资料生成 Stable Diffusion XL 提示词，只输出 JSON，不要解释：\n' +
            '{"positive":"英文标签，逗号分隔，包含 1girl/画面构图/角色外观/服装/发色/瞳色/武器/画质词",' +
            '"negative":"英文负向标签，必须包含 nsfw, explicit 以及低质量、多余手指、文字、水印",' +
            '"style":"一句中文风格描述","tags":["3-8 个中英文标签"],"summary":"150 字以内中文角色设定摘要"}。\n' +
            '硬性要求：positive 必须是英文标签为主；不得包含裸露、性暗示、未成年相关描写；' +
            '资料不足时用 anime illustration / detailed outfit 等通用词，不要编造具体颜色。',
        },
        {
          role: 'user',
          content:
            `用户指令：${context.instruction.slice(0, 600)}\n` +
            `解析结果：游戏=${context.parsed.game ?? '未知'}；角色=${context.parsed.character ?? '未知'}；` +
            `额外要求=${context.parsed.extra ?? '无'}\n` +
            `参考图数量：${context.refCount}\n` +
            `资料来源：${context.sources.map((source) => source.title).join(' / ').slice(0, 300)}\n` +
            `资料正文（截断）：\n${excerpt}`,
        },
      ],
      { temperature: 0.6, maxTokens: 1200, signal: opts.signal },
    );
    const parsed = parseJsonLoose<{
      positive?: unknown;
      negative?: unknown;
      style?: unknown;
      tags?: unknown;
      summary?: unknown;
    }>(text);
    if (!parsed) {
      return { pack: local, fallback: true, note: '模型没有返回 JSON 提示词，已用本地规则兜底' };
    }
    const pack = finalizePromptPack(
      {
        positive: typeof parsed.positive === 'string' ? parsed.positive : undefined,
        negative: typeof parsed.negative === 'string' ? parsed.negative : undefined,
        style: typeof parsed.style === 'string' ? parsed.style : undefined,
        tags: Array.isArray(parsed.tags) ? (parsed.tags as string[]) : undefined,
        summary: typeof parsed.summary === 'string' ? parsed.summary : undefined,
      },
      local,
    );
    // positive 必须是「英文为主」：中文占比过高时用本地英文标签兜底
    if (!looksEnglish(pack.positive)) {
      return {
        pack: { ...pack, positive: local.positive },
        fallback: true,
        note: '模型返回的正向提示词不是英文为主，已替换为本地英文标签',
      };
    }
    return { pack, fallback: false };
  } catch (err) {
    return {
      pack: local,
      fallback: true,
      note: `模型生成提示词失败，已用本地规则兜底：${errorMessage(err).slice(0, 120)}`,
    };
  }
}

/** 判断文本是否英文为主（拉丁字母数 / 文字字符数 ≥ 0.6） */
function looksEnglish(text: string): boolean {
  const letters = (text.match(/[A-Za-z]/g) ?? []).length;
  const cjk = (text.match(/[\u3400-\u9fff]/g) ?? []).length;
  if (!letters) return false;
  return letters / (letters + cjk) >= 0.6;
}
