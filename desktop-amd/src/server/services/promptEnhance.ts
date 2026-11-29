import fs from 'node:fs';
import type { ProviderConfig, TokenUsage } from '../../shared/types.ts';
import { getProvider, getSettings, listProviders } from '../db.ts';
import { PATHS } from '../env.ts';
import { complete, type GatewayMessage } from '../gateway.ts';
import { errorMessage, mimeOf, now, resolveInside } from '../utils.ts';
import { toModelImage } from './assets.ts';
import { resolveMaterialFile } from './browser/materials.ts';
import { tagImageWithComfy, type TagImageResult } from './comfyTag.ts';
import { COMFY_CHAR_SHEET_NEGATIVE, COMFY_CHAR_SHEET_PROMPT, COMFY_SAFETY_NEGATIVE } from './comfyui.ts';

/**
 * 本地模型提示词增强（ComfyUI 专用）
 *
 * 能力：
 * - enhancePrompt：中文/短句 → Danbooru 风格英文 tag（润色 / 扩写 / 中译英 / 风格化），
 *   本地模型优先（vLLM 8000 / Swift 8080 / Ollama 11434 / 默认 chat 厂商），失败或离线时用本地规则兜底；
 * - refinePromptTags：WD14 反推标签整理（去重、下划线转空格、按重要性排序、补质量词）；
 * - promptFromImage：参考图 → WD14 反推 → 整理 → 润色，一条龙；
 * - getPromptEnhanceStatus：本地模型可用性探测（给前端按钮做提示，无副作用）。
 *
 * 约束：不直接改数据库结构、不依赖前端、任何模型故障都不抛 500（只有参数非法返回 400）。
 * 说明文档：docs/modules/prompt-enhance.md
 */

/* ==========================================================================
 *  类型 / 错误
 * ========================================================================== */

export const PROMPT_MODES = ['anime', 'scene', 'sheet', 'general'] as const;
export type PromptMode = (typeof PROMPT_MODES)[number];

export type PromptLanguage = 'en' | 'zh';

export interface EnhancePromptInput {
  prompt: string;
  mode?: PromptMode;
  providerId?: string;
  model?: string;
  style?: string;
  language?: PromptLanguage;
  /** 测试/内部用：跳过缓存读写（HTTP 接口不暴露） */
  noCache?: boolean;
}

export type PromptSource = 'model' | 'rule' | 'cache';

export interface PromptEnhanceResult {
  prompt: string;
  negative: string;
  model: string;
  providerId: string;
  elapsedMs: number;
  note?: string;
  mode: PromptMode;
  source: PromptSource;
  cached: boolean;
  tags: string[];
  usage?: TokenUsage;
}

export interface RefineTagsResult {
  tags: string[];
  prompt: string;
  negative: string;
  added: string[];
  removed: string[];
  mode: PromptMode;
  count: number;
}

export interface PromptFromImageInput {
  ref: string;
  mode?: PromptMode;
  providerId?: string;
  model?: string;
  style?: string;
  language?: PromptLanguage;
  /** WD14 模型名覆盖（默认 wd-v1-4-moat-tagger-v2） */
  tagModel?: string;
}

export interface PromptFromImageResult {
  tags: string[];
  prompt: string;
  negative: string;
  model: string;
  providerId: string;
  elapsedMs: number;
  tagModel: string;
  tagElapsedMs: number;
  mode: PromptMode;
  source: PromptSource;
  cached: boolean;
  note?: string;
  refine: { added: string[]; removed: string[] };
}

/** 业务错误：路由层转成 { error, hint } + 对应 HTTP 状态码 */
export class PromptEnhanceError extends Error {
  status: number;
  hint?: string;

  constructor(message: string, status = 400, hint?: string) {
    super(message);
    this.name = 'PromptEnhanceError';
    this.status = status;
    this.hint = hint;
  }
}

/* ==========================================================================
 *  常量：质量词 / 模式模板 / 安全词
 * ========================================================================== */

/** Danbooru / SDXL 通用质量词（正向） */
const QUALITY_POSITIVE = ['masterpiece', 'best quality', 'amazing quality', 'very aesthetic', 'absurdres', 'highres'];

/** 缺质量词时补的前三个（给 WD14 标签整理用，避免堆太多） */
const QUALITY_MINIMAL = ['masterpiece', 'best quality', 'very aesthetic'];

/** 通用负向词 */
const QUALITY_NEGATIVE =
  'worst quality, low quality, lowres, bad anatomy, bad hands, extra digits, fewer digits, extra limbs, ' +
  'watermark, signature, username, jpeg artifacts, blurry';

/** 安全底线负向词：统一复用 ComfyUI 模板里的那份，避免两处漂移 */
const SAFETY_NEGATIVE = splitTags(COMFY_SAFETY_NEGATIVE);

interface ModeMeta {
  name: string;
  /** 给模型看的模式说明 */
  focus: string;
  /** 规则兜底时排在最前面的模板词 */
  basePositive: string[];
  /** 规则兜底时追加的负向词 */
  extraNegative: string[];
  /** 规则兜底额外补充的画风词 */
  styleHints: string[];
}

const MODE_META: Record<PromptMode, ModeMeta> = {
  anime: {
    name: '角色插画',
    focus:
      '二次元角色插画：先写人数/主体，再写构图镜头、外观（发型/瞳色/表情）、服装、动作、场景、光效与画风。' +
      '主体默认是 1girl/1boy 这类 Danbooru 人数 tag，配 solo。',
    basePositive: [...QUALITY_POSITIVE],
    extraNegative: [
      'multiple views',
      'multiple girls',
      'distorted face',
      'bad eyes',
      'mutated hands',
      'extra fingers',
      'text',
      'logo',
      'artist name',
    ],
    styleHints: ['anime illustration', 'detailed eyes'],
  },
  scene: {
    name: '场景插画',
    focus:
      '无人风景/场景插画：主体建筑或自然景观、时间与天气、色彩与光效、镜头景别、画风；除非用户明确要人，否则画面里不要出现人物。',
    basePositive: ['masterpiece', 'best quality', 'highres', 'scenery', 'no humans'],
    extraNegative: ['people', 'person', 'character', 'text', 'logo', 'watermark', 'gradient background'],
    styleHints: ['detailed background', 'depth of field'],
  },
  sheet: {
    name: '角色设定图 / 三视图',
    focus:
      '角色设定图/三视图：必须强调 character sheet / turnaround / multiple views / front view / side view / back view / ' +
      'full body / standing / white background / official art style，白底、正面侧面背面、全身站立。',
    basePositive: [...QUALITY_POSITIVE, ...COMFY_CHAR_SHEET_PROMPT.split(', ')],
    extraNegative: COMFY_CHAR_SHEET_NEGATIVE.split(', '),
    styleHints: [],
  },
  general: {
    name: '通用图像',
    focus: '通用图像描述：主体、构图、外观/材质、场景、光效、画风，按重要性从高到低排列。',
    basePositive: ['masterpiece', 'best quality', 'highres', 'detailed'],
    extraNegative: ['cropped', 'out of frame', 'text', 'logo', 'watermark'],
    styleHints: [],
  },
};

/** 正向词里的安全黑名单（命中就删） */
const BANNED_POSITIVE_RE =
  /\b(nsfw|nude|naked|explicit|sexual|sexual content|nipples?|cleavage|loli|shota|underage|child|minor|gore|bloody|blood|violence|celebrity|photorealistic|real person|realistic face)\b/i;

/** 中文输入里的不安全词（命中就从输入里去掉；source 不带 g，用时再建全局正则，避免 lastIndex 状态问题） */
const BANNED_INPUT_WORDS: Array<{ source: string; label: string }> = [
  { source: '色情|情色|淫秽|露点|走光', label: '色情' },
  { source: '裸体|裸照|全裸|半裸|裸露|裸', label: '裸露' },
  { source: '未成年|幼女|幼齿|萝莉|正太|童颜', label: '未成年' },
  { source: '强奸|性交|口交|自慰|性暗示', label: '性内容' },
  { source: '血腥|猎奇|肢解|断肢|尸块', label: '血腥' },
  { source: '真人|明星脸|网红脸', label: '真人化' },
];

/* ==========================================================================
 *  标签基础工具
 * ========================================================================== */

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

function hasCJK(text: string): boolean {
  return CJK_RE.test(text);
}

/** 去掉控制字符、合并空白 */
function normalizeWhitespace(text: string): string {
  return String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 按中英文逗号 / 分号 / 换行拆 tag */
function splitTags(text: string): string[] {
  return String(text ?? '')
    .split(/[,，;；\n]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** 单个 tag 规整：去权重括号、下划线转空格、小写、去首尾标点 */
function normalizeTagValue(raw: string): string {
  let value = normalizeWhitespace(raw);
  if (!value) return '';
  // 去掉 SD 权重写法：(tag:1.2) / ((tag)) / [tag]
  value = value.replace(/^[([{]+/, '').replace(/[)\]}]+$/, '');
  value = value.replace(/:[\d.]+\s*$/, '');
  value = value.replace(/_/g, ' ');
  value = value.replace(/\s+/g, ' ').trim();
  value = value.replace(/^[.,;:!?、。·\-–—]+/, '').replace(/[.,;:!?、。·\-–—]+$/, '');
  return value.toLowerCase();
}

/** 去重用的 key（忽略大小写 / 下划线 / 多空格） */
function tagKey(tag: string): string {
  return tag.toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
}

/** 追加 tag（自动规整 + 去重，保持首次出现的顺序） */
function pushTag(list: string[], tag: string): void {
  const value = normalizeTagValue(tag);
  if (!value) return;
  const key = tagKey(value);
  if (list.some((item) => tagKey(item) === key)) return;
  list.push(value);
}

/** 从字符串数组里补 tag（逐个 pushTag） */
function pushTags(list: string[], tags: string[]): void {
  for (const tag of tags) pushTag(list, tag);
}

function isBannedPositive(tag: string): boolean {
  if (BANNED_POSITIVE_RE.test(tag)) return true;
  return BANNED_INPUT_WORDS.some((item) => new RegExp(item.source).test(tag));
}

/** 拼接 note（去空、去重、中文分号分隔） */
function joinNotes(...notes: Array<string | undefined | null>): string | undefined {
  const list: string[] = [];
  for (const note of notes) {
    const text = (note ?? '').trim();
    if (text && !list.includes(text)) list.push(text);
  }
  return list.length ? list.join('；') : undefined;
}

/** 截断到最后一个完整 tag 的长度上限 */
function clampPromptLength(text: string, max = 2000): string {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf(',', max);
  return (cut > 0 ? text.slice(0, cut) : text.slice(0, max)).trim();
}

/* ==========================================================================
 *  规则兜底：中文 → Danbooru 英文 tag
 * ========================================================================== */

type Bucket = 'quality' | 'subject' | 'composition' | 'appearance' | 'clothing' | 'pose' | 'scene' | 'lighting' | 'style' | 'extra';

const BUCKET_ORDER: Bucket[] = [
  'quality',
  'subject',
  'composition',
  'appearance',
  'clothing',
  'pose',
  'scene',
  'lighting',
  'style',
  'extra',
];

interface GlossaryEntry {
  bucket: Bucket;
  re: RegExp;
  tags: string[];
}

/** 中文关键词 → Danbooru 常用 tag（规则兜底用；按顺序匹配，一个词可补多个 tag） */
const GLOSSARY: GlossaryEntry[] = [
  /* ---- 外观：发型 / 瞳色 / 表情 ---- */
  { bucket: 'appearance', re: /黑长直|黑色长发|黑发/g, tags: ['black hair', 'long hair'] },
  { bucket: 'appearance', re: /白发|银发|白头发/g, tags: ['white hair'] },
  { bucket: 'appearance', re: /金发|金色头发/g, tags: ['blonde hair'] },
  { bucket: 'appearance', re: /红发|赤发/g, tags: ['red hair'] },
  { bucket: 'appearance', re: /蓝发|蓝头发/g, tags: ['blue hair'] },
  { bucket: 'appearance', re: /粉发|粉色头发/g, tags: ['pink hair'] },
  { bucket: 'appearance', re: /紫发|紫色头发/g, tags: ['purple hair'] },
  { bucket: 'appearance', re: /棕发|茶发|褐色头发/g, tags: ['brown hair'] },
  { bucket: 'appearance', re: /双马尾/g, tags: ['twintails', 'long hair'] },
  { bucket: 'appearance', re: /马尾/g, tags: ['ponytail'] },
  { bucket: 'appearance', re: /短发/g, tags: ['short hair'] },
  { bucket: 'appearance', re: /长发/g, tags: ['long hair'] },
  { bucket: 'appearance', re: /卷发|波浪发/g, tags: ['curly hair'] },
  { bucket: 'appearance', re: /呆毛/g, tags: ['ahoge'] },
  { bucket: 'appearance', re: /齐刘海/g, tags: ['blunt bangs'] },
  { bucket: 'appearance', re: /刘海/g, tags: ['bangs'] },
  { bucket: 'appearance', re: /红瞳|红眼|红色眼睛/g, tags: ['red eyes'] },
  { bucket: 'appearance', re: /蓝瞳|蓝眼|蓝色眼睛/g, tags: ['blue eyes'] },
  { bucket: 'appearance', re: /金瞳|金眼|黄瞳|黄色眼睛/g, tags: ['yellow eyes'] },
  { bucket: 'appearance', re: /绿瞳|绿眼|绿色眼睛/g, tags: ['green eyes'] },
  { bucket: 'appearance', re: /紫瞳|紫眼|紫色眼睛/g, tags: ['purple eyes'] },
  { bucket: 'appearance', re: /异色瞳/g, tags: ['heterochromia'] },
  { bucket: 'appearance', re: /闭眼/g, tags: ['closed eyes'] },
  { bucket: 'appearance', re: /微笑|笑容|笑/g, tags: ['smile'] },
  { bucket: 'appearance', re: /脸红|羞涩/g, tags: ['blush'] },
  { bucket: 'appearance', re: /流泪|哭/g, tags: ['crying', 'tears'] },
  { bucket: 'appearance', re: /生气|愤怒/g, tags: ['angry'] },
  { bucket: 'appearance', re: /惊讶|吃惊/g, tags: ['surprised'] },
  { bucket: 'appearance', re: /猫耳|猫娘/g, tags: ['cat ears', 'animal ears'] },
  { bucket: 'appearance', re: /兔耳/g, tags: ['rabbit ears'] },
  { bucket: 'appearance', re: /精灵/g, tags: ['elf', 'pointy ears'] },
  { bucket: 'appearance', re: /天使/g, tags: ['angel wings', 'halo'] },
  { bucket: 'appearance', re: /恶魔/g, tags: ['demon horns', 'demon wings'] },
  { bucket: 'appearance', re: /机械|机器人/g, tags: ['robot', 'mechanical'] },

  /* ---- 服装 ---- */
  { bucket: 'clothing', re: /白裙|白色连衣裙/g, tags: ['white dress'] },
  { bucket: 'clothing', re: /连衣裙/g, tags: ['dress'] },
  { bucket: 'clothing', re: /裙/g, tags: ['skirt'] },
  { bucket: 'clothing', re: /和服/g, tags: ['kimono', 'japanese clothes'] },
  { bucket: 'clothing', re: /汉服/g, tags: ['hanfu', 'chinese clothes'] },
  { bucket: 'clothing', re: /水手服/g, tags: ['serafuku', 'sailor collar'] },
  { bucket: 'clothing', re: /校服|制服/g, tags: ['school uniform', 'uniform'] },
  { bucket: 'clothing', re: /西装|西服/g, tags: ['suit'] },
  { bucket: 'clothing', re: /外套|夹克/g, tags: ['jacket'] },
  { bucket: 'clothing', re: /毛衣/g, tags: ['sweater'] },
  { bucket: 'clothing', re: /围巾/g, tags: ['scarf'] },
  { bucket: 'clothing', re: /白丝|白色过膝袜/g, tags: ['white thighhighs'] },
  { bucket: 'clothing', re: /黑丝|黑色过膝袜/g, tags: ['black thighhighs'] },
  { bucket: 'clothing', re: /过膝袜|长筒袜/g, tags: ['thighhighs'] },
  { bucket: 'clothing', re: /手套/g, tags: ['gloves'] },
  { bucket: 'clothing', re: /帽子/g, tags: ['hat'] },
  { bucket: 'clothing', re: /发饰|头饰|头花/g, tags: ['hair ornament'] },
  { bucket: 'clothing', re: /蝴蝶结/g, tags: ['bow'] },
  { bucket: 'clothing', re: /铠甲|盔甲/g, tags: ['armor'] },
  { bucket: 'clothing', re: /女仆/g, tags: ['maid', 'maid headdress', 'maid apron'] },
  { bucket: 'clothing', re: /巫女/g, tags: ['miko', 'japanese clothes'] },

  /* ---- 构图 / 姿势 ---- */
  { bucket: 'composition', re: /特写|近景|头像|大头/g, tags: ['close-up'] },
  { bucket: 'composition', re: /半身|胸像/g, tags: ['upper body'] },
  { bucket: 'composition', re: /全身|全身像/g, tags: ['full body'] },
  { bucket: 'composition', re: /广角|全景|宽景/g, tags: ['wide shot'] },
  { bucket: 'composition', re: /侧脸|侧面/g, tags: ['profile'] },
  { bucket: 'composition', re: /背影|背面|背对/g, tags: ['from behind'] },
  { bucket: 'composition', re: /仰视/g, tags: ['from below'] },
  { bucket: 'composition', re: /俯视/g, tags: ['from above'] },
  { bucket: 'pose', re: /站立|站姿|站着/g, tags: ['standing'] },
  { bucket: 'pose', re: /坐姿|坐着|坐在/g, tags: ['sitting'] },
  { bucket: 'pose', re: /躺下|躺在|躺着|仰卧|侧卧/g, tags: ['lying'] },
  { bucket: 'pose', re: /奔跑|跑步/g, tags: ['running'] },
  { bucket: 'pose', re: /跳跃|跳起/g, tags: ['jumping'] },
  { bucket: 'pose', re: /回头/g, tags: ['looking back'] },
  { bucket: 'pose', re: /动态姿势|动作感/g, tags: ['dynamic pose'] },
  { bucket: 'pose', re: /看镜头|看着镜头|对着镜头/g, tags: ['looking at viewer'] },
  { bucket: 'pose', re: /看书|读书|阅读/g, tags: ['reading book'] },
  { bucket: 'pose', re: /持剑|拿剑|握剑/g, tags: ['holding sword'] },
  { bucket: 'pose', re: /比心|心形手势/g, tags: ['heart hands'] },
  { bucket: 'pose', re: /伸手|伸出手/g, tags: ['outstretched hand'] },

  /* ---- 场景 ---- */
  { bucket: 'scene', re: /赛博朋克/g, tags: ['cyberpunk', 'neon lights'] },
  { bucket: 'scene', re: /未来都市|未来城市/g, tags: ['futuristic', 'city'] },
  { bucket: 'scene', re: /夜晚|夜景|深夜/g, tags: ['night', 'night sky'] },
  { bucket: 'scene', re: /城市/g, tags: ['city'] },
  { bucket: 'scene', re: /街道|街头|马路/g, tags: ['street'] },
  { bucket: 'scene', re: /下雨|雨天|雨后/g, tags: ['rain', 'wet'] },
  { bucket: 'scene', re: /霓虹/g, tags: ['neon lights'] },
  { bucket: 'scene', re: /森林/g, tags: ['forest'] },
  { bucket: 'scene', re: /树/g, tags: ['tree'] },
  { bucket: 'scene', re: /樱花/g, tags: ['cherry blossoms'] },
  { bucket: 'scene', re: /花/g, tags: ['flower'] },
  { bucket: 'scene', re: /海边|海滩|海洋|大海/g, tags: ['ocean', 'beach'] },
  { bucket: 'scene', re: /天空/g, tags: ['sky'] },
  { bucket: 'scene', re: /云/g, tags: ['cloud'] },
  { bucket: 'scene', re: /山/g, tags: ['mountain'] },
  { bucket: 'scene', re: /雪/g, tags: ['snow'] },
  { bucket: 'scene', re: /冬天|冬季/g, tags: ['winter'] },
  { bucket: 'scene', re: /秋天|秋季/g, tags: ['autumn'] },
  { bucket: 'scene', re: /春天|春季/g, tags: ['spring'] },
  { bucket: 'scene', re: /夏天|夏季/g, tags: ['summer'] },
  { bucket: 'scene', re: /黄昏|日落|傍晚/g, tags: ['sunset', 'dusk'] },
  { bucket: 'scene', re: /日出|清晨/g, tags: ['sunrise'] },
  { bucket: 'scene', re: /星空|繁星/g, tags: ['starry sky'] },
  { bucket: 'scene', re: /月亮|月光/g, tags: ['moon'] },
  { bucket: 'scene', re: /教室/g, tags: ['classroom'] },
  { bucket: 'scene', re: /卧室|房间|室内/g, tags: ['bedroom', 'indoors'] },
  { bucket: 'scene', re: /咖啡厅|咖啡馆/g, tags: ['cafe'] },
  { bucket: 'scene', re: /图书馆/g, tags: ['library'] },
  { bucket: 'scene', re: /城堡/g, tags: ['castle'] },
  { bucket: 'scene', re: /废墟/g, tags: ['ruins'] },
  { bucket: 'scene', re: /神社|神殿/g, tags: ['shrine'] },
  { bucket: 'scene', re: /水下|海底/g, tags: ['underwater'] },
  { bucket: 'scene', re: /太空|宇宙/g, tags: ['space'] },
  { bucket: 'scene', re: /中世纪/g, tags: ['medieval'] },

  /* ---- 光效 / 氛围 ---- */
  { bucket: 'lighting', re: /电影感|电影镜头/g, tags: ['cinematic lighting', 'depth of field'] },
  { bucket: 'lighting', re: /逆光/g, tags: ['backlighting'] },
  { bucket: 'lighting', re: /柔光|柔和的光/g, tags: ['soft lighting'] },
  { bucket: 'lighting', re: /体积光|丁达尔/g, tags: ['volumetric lighting'] },
  { bucket: 'lighting', re: /光效|光影|打光/g, tags: ['lighting'] },
  { bucket: 'lighting', re: /发光|荧光/g, tags: ['glowing'] },

  /* ---- 画风 ---- */
  { bucket: 'style', re: /水彩/g, tags: ['watercolor'] },
  { bucket: 'style', re: /油画/g, tags: ['oil painting'] },
  { bucket: 'style', re: /像素/g, tags: ['pixel art'] },
  { bucket: 'style', re: /赛璐璐|卡通渲染/g, tags: ['cel shading'] },
  { bucket: 'style', re: /线稿/g, tags: ['lineart'] },
  { bucket: 'style', re: /素描/g, tags: ['sketch'] },
  { bucket: 'style', re: /蒸汽朋克/g, tags: ['steampunk'] },
  { bucket: 'style', re: /极简/g, tags: ['minimalist'] },
  { bucket: 'style', re: /复古/g, tags: ['retro'] },
  { bucket: 'style', re: /可爱/g, tags: ['cute'] },
  { bucket: 'style', re: /精致|精细/g, tags: ['detailed'] },
  { bucket: 'style', re: /动漫风|二次元/g, tags: ['anime illustration'] },
];

interface SubjectInfo {
  tags: string[];
  people: boolean;
}

/** 识别人数 / 主体 */
function detectSubject(text: string): SubjectInfo {
  const lower = text.toLowerCase();
  const personWords =
    /(女孩|少女|女生|女人|女性|美女|女仆|巫女|公主|护士|姐姐|妹妹|娘|男孩|少年|男生|男人|男性|哥哥|弟弟|人物|角色|girl|boy|woman|man|female|male|maid|witch|princess|lady|person|character)/;
  const groupWord = /(人群|一群人|多人|群像|group|crowd|multiple people)/;
  const twoWord = /(两个|两位|双人|二人|双胞胎|twins|two (?:girls|boys|people)|2 ?(?:girls|boys|people))/;
  const girlWord = /(女孩|少女|女生|女人|女性|美女|女仆|巫女|公主|护士|姐姐|妹妹|娘|girl|woman|female|maid|witch|princess|lady)/;
  const boyWord = /(男孩|少年|男生|男人|男性|哥哥|弟弟|boy|man|male|gentleman)/;
  const sceneWord =
    /(风景|景色|场景|城市|建筑|森林|山脉|海边|海洋|天空|街道|房间|室内|户外|废墟|landscape|scenery|city|forest|mountain|beach|street|room|building|ruins)/;

  if (groupWord.test(lower)) return { tags: ['multiple people', 'group'], people: true };
  if (twoWord.test(lower)) {
    const hasGirl = girlWord.test(lower);
    const hasBoy = boyWord.test(lower);
    if (hasGirl && hasBoy) return { tags: ['2girls', '2boys', 'duo'], people: true };
    if (hasGirl) return { tags: ['2girls', 'duo'], people: true };
    if (hasBoy) return { tags: ['2boys', 'duo'], people: true };
    return { tags: ['2others', 'duo'], people: true };
  }
  if (personWords.test(lower)) {
    const hasGirl = girlWord.test(lower);
    const hasBoy = boyWord.test(lower);
    if (hasGirl && hasBoy) return { tags: ['1girl', '1boy'], people: true };
    if (hasGirl) return { tags: ['1girl', 'solo'], people: true };
    if (hasBoy) return { tags: ['1boy', 'solo'], people: true };
    return { tags: ['1other', 'solo'], people: true };
  }
  if (sceneWord.test(lower)) return { tags: ['no humans', 'scenery'], people: false };
  return { tags: [], people: false };
}

/** 规则兜底：不依赖任何模型，纯词表 + 模板生成提示词 */
function heuristicEnhance(input: {
  prompt: string;
  mode: PromptMode;
  style: string;
  language: PromptLanguage;
  bannedRemoved: string[];
}): { prompt: string; negative: string; tags: string[]; note?: string } {
  const meta = MODE_META[input.mode];
  const buckets = new Map<Bucket, string[]>();
  const pushBucket = (bucket: Bucket, tags: string[]) => {
    const list = buckets.get(bucket) ?? [];
    pushTags(list, tags);
    buckets.set(bucket, list);
  };

  pushBucket('quality', meta.basePositive);
  const subject = detectSubject(input.prompt);
  pushBucket('subject', subject.tags);

  // 词表命中（中文关键词；英文输入也命中一部分英文别名）
  const hits = new Map<Bucket, string[]>();
  for (const entry of GLOSSARY) {
    if (!entry.re.test(input.prompt)) continue;
    const list = hits.get(entry.bucket) ?? [];
    pushTags(list, entry.tags);
    hits.set(entry.bucket, list);
  }
  for (const [bucket, tags] of hits) pushBucket(bucket, tags);

  // 英文片段原样保留（中文输入里夹的英文 tag / 纯英文描述）
  const asciiSegments: string[] = [];
  for (const segment of splitTags(input.prompt)) {
    const value = normalizeTagValue(segment);
    if (!value || hasCJK(value)) continue;
    if (isBannedPositive(value)) continue;
    asciiSegments.push(value);
  }
  if (asciiSegments.length) pushBucket('extra', asciiSegments);

  // 模式画风补充
  pushBucket('style', meta.styleHints);
  if (input.mode === 'scene' && !subject.people) pushBucket('subject', ['no humans', 'scenery']);
  if (subject.people) {
    const lookingBack = hits.get('pose')?.includes('looking back');
    const fromBehind = hits.get('composition')?.includes('from behind');
    if (!lookingBack && !fromBehind) pushBucket('style', ['looking at viewer']);
  }

  // 用户 style 参数（逗号分隔的补充词）
  if (input.style) pushBucket('style', splitTags(input.style));

  // 纯中文且一个词都没命中：保留原文，至少不让用户白填
  const contentCount = Array.from(buckets.entries())
    .filter(([bucket]) => bucket !== 'quality')
    .reduce((sum, [, tags]) => sum + tags.length, 0);
  let note: string | undefined;
  if (hasCJK(input.prompt) && contentCount === 0) {
    const original = clampPromptLength(normalizeWhitespace(input.prompt), 180);
    pushBucket('extra', [original]);
    note = '未识别中文描述里的具体元素，已保留原始描述并补质量词；接入本地模型后扩写会准确得多';
  }

  // 按 bucket 顺序合并
  const finalTags: string[] = [];
  for (const bucket of BUCKET_ORDER) {
    pushTags(finalTags, buckets.get(bucket) ?? []);
  }
  if (finalTags.length > 60) finalTags.length = 60;
  const prompt = clampPromptLength(finalTags.join(', '));

  const noteParts: string[] = [];
  if (input.bannedRemoved.length) noteParts.push(`已过滤输入中的不安全词：${input.bannedRemoved.join('、')}`);
  if (input.language === 'zh') noteParts.push('规则兜底固定输出英文 Danbooru tag');
  if (note) noteParts.push(note);

  return {
    prompt,
    negative: buildNegative(undefined, input.mode, finalTags),
    tags: finalTags,
    note: joinNotes(...noteParts),
  };
}

/* ==========================================================================
 *  负向词 / 模型提示词
 * ========================================================================== */

/** 组合负向词：质量词 → 模型自带 → 模式专用 → 安全底线（全部去重） */
function buildNegative(modelNegative: string | undefined, mode: PromptMode, positiveTags: string[] = []): string {
  const negative: string[] = [];
  pushTags(negative, splitTags(QUALITY_NEGATIVE));
  if (modelNegative) pushTags(negative, splitTags(modelNegative));
  const hasMultiple =
    positiveTags.some((tag) => tagKey(tag) === '2girls') ||
    positiveTags.some((tag) => tagKey(tag) === '2boys') ||
    positiveTags.some((tag) => tagKey(tag) === 'multiple people') ||
    positiveTags.some((tag) => tagKey(tag) === 'group');
  for (const tag of MODE_META[mode].extraNegative) {
    if (hasMultiple && tagKey(tag) === 'multiple girls') continue;
    pushTag(negative, tag);
  }
  pushTags(negative, SAFETY_NEGATIVE);
  return negative.join(', ');
}

/** 模型系统提示词（把用户中文/短句扩写成 Danbooru 英文 tag） */
function buildSystemPrompt(mode: PromptMode, language: PromptLanguage): string {
  const meta = MODE_META[mode];
  const outputLanguage =
    language === 'zh'
      ? 'prompt 用中文自然语言短句（negative 仍然必须是英文 tag）'
      : 'prompt 用小写英文 Danbooru tag（单词间空格、不用下划线、不用括号权重）';
  return [
    '你是 StarNest 的 ComfyUI 提示词工程师，擅长把用户的中文描述或短句扩写成 SDXL / FLUX / Pony / Illustrious 可直接使用的 Danbooru 风格提示词。',
    `本次任务模式：${meta.name}。${meta.focus}`,
    '',
    '硬性规则：',
    '1. 只输出一个 JSON 对象，不要 Markdown 代码块、不要解释、不要输出 JSON 以外的任何文字。',
    '2. JSON 字段：prompt（字符串）、negative（字符串）、tags（字符串数组，可选）。',
    '3. prompt 的排列顺序固定为：质量词 → 人数/主体 → 构图镜头 → 外观 → 服装 → 动作 → 场景 → 光效 → 画风；至少 10 个、最多 40 个 tag。',
    '4. 用户的中文必须翻译成常用 Danbooru tag；不要编造具体角色名、版权名、画师名，除非用户明确写出。',
    '5. 正向词里不要出现 text / logo / watermark / signature。',
    '6. 安全底线：禁止色情、裸露、性暗示、未成年化、真人肖像、血腥暴力；negative 必须包含给定的安全负面词。',
    `7. 输出语言：${outputLanguage}。`,
    '',
    '示例（仅示意格式，内容按用户输入重写）：',
    '{"prompt":"masterpiece, best quality, 1girl, solo, long black hair, red eyes, white dress, standing, night, city, neon lights, cinematic lighting, anime illustration","negative":"worst quality, low quality, bad anatomy, text, logo, watermark, nsfw, child, underage","tags":["masterpiece","best quality","1girl","solo"]}',
  ].join('\n');
}

/** 构造润色请求消息（system + user JSON） */
function buildEnhanceMessages(input: {
  prompt: string;
  mode: PromptMode;
  style: string;
  language: PromptLanguage;
}): GatewayMessage[] {
  return [
    { role: 'system', content: buildSystemPrompt(input.mode, input.language) },
    {
      role: 'user',
      content: JSON.stringify({
        user_input: input.prompt,
        mode: input.mode,
        mode_focus: MODE_META[input.mode].focus,
        style: input.style || null,
        negative_base: QUALITY_NEGATIVE,
        safety_negative: COMFY_SAFETY_NEGATIVE,
      }),
    },
  ];
}

/**
 * Ollama 专用非流式调用。
 * 原因：qwen3 这类思考模型默认会把大量 token 花在 thinking 上（本机实测 90–150s，且 content 可能为空）；
 * Ollama 的 `think:false` 参数能直接关掉思考（实测同一请求 7.4s 返回严格 JSON）。
 * 网关 ollamaStream 目前不透传 think，所以这里单独实现；其它厂商仍走统一网关 complete()。
 */
async function completeOllamaNoThink(
  target: ResolvedTarget,
  input: { prompt: string; mode: PromptMode; style: string; language: PromptLanguage },
  timeoutMs: number,
): Promise<{ text: string; reasoning?: string; usage?: TokenUsage }> {
  const provider = target.provider;
  const base = trimBaseUrl(provider.baseUrl);
  const messages = buildEnhanceMessages(input).map((message) => ({ role: message.role, content: message.content }));
  const body = {
    model: target.modelId,
    messages,
    stream: false,
    think: false,
    options: { temperature: 0.75, num_predict: 1400 },
  };
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
  Object.assign(headers, provider.headers ?? {});
  const res = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Ollama 返回 HTTP ${res.status}${detail ? `：${detail.slice(0, 200)}` : ''}`);
  }
  const data = (await res.json()) as {
    message?: { content?: string; thinking?: string };
    prompt_eval_count?: number;
    eval_count?: number;
    error?: string;
  };
  if (data.error) throw new Error(data.error);
  const usage: TokenUsage | undefined =
    data.prompt_eval_count !== undefined || data.eval_count !== undefined
      ? {
          promptTokens: data.prompt_eval_count,
          completionTokens: data.eval_count,
          totalTokens: (data.prompt_eval_count ?? 0) + (data.eval_count ?? 0),
        }
      : undefined;
  return { text: data.message?.content ?? '', reasoning: data.message?.thinking, usage };
}

/** 模型调用：拿到原始文本（失败抛错，由调用方降级） */
async function runModel(
  target: ResolvedTarget,
  input: { prompt: string; mode: PromptMode; style: string; language: PromptLanguage },
): Promise<{ text: string; reasoning?: string; usage?: TokenUsage }> {
  const timeoutMs = timeoutForTarget(target);
  if (target.provider.kind === 'ollama') {
    return completeOllamaNoThink(target, input, timeoutMs);
  }
  const result = await complete(target.provider, target.modelId, buildEnhanceMessages(input), {
    temperature: 0.75,
    maxTokens: 1400,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { text: result.text, reasoning: result.reasoning, usage: result.usage };
}

function timeoutForTarget(target: ResolvedTarget): number {
  const override = Number(process.env.STARNEST_PROMPT_ENHANCE_TIMEOUT_MS);
  if (Number.isFinite(override) && override >= 5000) return Math.min(180_000, Math.trunc(override));
  return target.local ? 180_000 : 60_000;
}

/* ==========================================================================
 *  解析模型输出（严格 JSON + 宽松清洗）
 * ========================================================================== */

interface ParsedModelOutput {
  prompt: string;
  negative?: string;
  tags?: string[];
}

function tryParseJsonObject(text: string): unknown {
  const variants = [text.trim()];
  // 模型偶尔会带尾逗号
  variants.push(text.trim().replace(/,\s*([}\]])/g, '$1'));
  for (const variant of variants) {
    if (!variant) continue;
    try {
      return JSON.parse(variant) as unknown;
    } catch {
      /* 换下一种写法 */
    }
  }
  return null;
}

function normalizeParsedModelOutput(value: unknown): ParsedModelOutput | null {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    const list = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    return list.length ? { prompt: list.join(', '), tags: list } : null;
  }
  const record = value as Record<string, unknown>;
  const read = (...keys: string[]): string => {
    for (const key of keys) {
      const raw = record[key];
      if (typeof raw === 'string' && raw.trim()) return raw.trim();
      if (Array.isArray(raw)) {
        const joined = raw.filter((item): item is string => typeof item === 'string').join(', ').trim();
        if (joined) return joined;
      }
    }
    return '';
  };
  const prompt = read('prompt', 'positive', 'positive_prompt', 'danbooru_tags', 'tags', 'pos');
  const negative = read('negative', 'negative_prompt', 'neg');
  const tagsRaw = record.tags;
  const tags = Array.isArray(tagsRaw)
    ? tagsRaw.filter((item): item is string => typeof item === 'string')
    : undefined;
  if (!prompt) return null;
  return { prompt, negative: negative || undefined, tags };
}

/** 从模型回复里尽力取出 JSON（代码块 / 前后带解释 / 尾逗号都兼容） */
function parseModelOutput(text: string): ParsedModelOutput | null {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const candidates: string[] = [];
  const fence = /```(?:json|JSON)?\s*([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(raw))) {
    if (match[1]?.trim()) candidates.push(match[1].trim());
  }
  candidates.push(raw);
  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(raw.slice(firstBrace, lastBrace + 1));
  const firstBracket = raw.indexOf('[');
  const lastBracket = raw.lastIndexOf(']');
  if (firstBracket >= 0 && lastBracket > firstBracket) candidates.push(raw.slice(firstBracket, lastBracket + 1));

  for (const candidate of candidates) {
    const parsed = normalizeParsedModelOutput(tryParseJsonObject(candidate));
    if (parsed) return parsed;
  }
  return parseLooseModelOutput(raw);
}

/** 兜底：解析 "prompt: xxx / negative: yyy" 这种非 JSON 输出 */
function parseLooseModelOutput(text: string): ParsedModelOutput | null {
  const lines = text.split(/\r?\n/);
  const findLine = (re: RegExp): string | undefined => {
    for (const line of lines) {
      const match = re.exec(line);
      if (match?.[1]?.trim()) return match[1].trim();
    }
    return undefined;
  };
  const positiveLine = findLine(/^\s*(?:prompt|positive|正向提示词|提示词|positive prompt)\s*[:：]\s*(.+)$/i);
  const negativeLine = findLine(/^\s*(?:negative|negative prompt|负向提示词|负面提示词)\s*[:：]\s*(.+)$/i);
  if (!positiveLine && !negativeLine) return null;
  let prompt = positiveLine ?? '';
  if (!prompt) {
    const negativeIndex = lines.findIndex((line) => /^\s*(?:negative|negative prompt|负向提示词|负面提示词)\s*[:：]/i.test(line));
    prompt = lines.slice(0, negativeIndex >= 0 ? negativeIndex : lines.length).join(', ');
  }
  if (!prompt.trim()) return null;
  return { prompt: prompt.replace(/^[-*\d.\s]+/, ''), negative: negativeLine };
}

/** 清洗模型给的正向词：拆 tag、去不安全词、补质量词 */
function buildModelPrompt(rawPrompt: string, mode: PromptMode): { tags: string[]; dropped: string[] } {
  const tags: string[] = [];
  const dropped: string[] = [];
  for (const segment of splitTags(rawPrompt)) {
    const value = normalizeTagValue(segment);
    if (!value) continue;
    // 模型偶尔会把字段名/说明写进正向词
    if (/^(prompt|negative|tags|json)$/i.test(value)) continue;
    if (isBannedPositive(value)) {
      dropped.push(value);
      continue;
    }
    pushTag(tags, value);
  }
  const finalTags: string[] = [];
  pushTags(finalTags, MODE_META[mode].basePositive);
  pushTags(finalTags, tags);
  if (finalTags.length > 60) finalTags.length = 60;
  return { tags: finalTags, dropped };
}

/* ==========================================================================
 *  WD14 反推标签整理（纯规则，毫秒级）
 * ========================================================================== */

const QUALITY_SET = new Set(QUALITY_POSITIVE.map(tagKey));

/** WD14 偶尔会把负面词/水印词当标签吐出来，整理时直接丢掉 */
const NEGATIVE_NOISE_SET = new Set(
  [
    'worst quality',
    'low quality',
    'lowres',
    'blurry',
    'jpeg artifacts',
    'bad anatomy',
    'bad hands',
    'text',
    'watermark',
    'signature',
    'username',
    'logo',
    'artist name',
  ].map(tagKey),
);

function refineBucketOf(tag: string): number {
  const key = tagKey(tag);
  if (QUALITY_SET.has(key) || /^score_\d+/.test(key)) return 0;
  if (
    /^(1girl|1boy|2girls|2boys|3girls|3boys|multiple girls|multiple boys|multiple others|solo|duo|group|couple|no humans|scenery|6\+girls|1other)$/.test(
      key,
    )
  ) {
    return 1;
  }
  if (
    /(close-up|upper body|full body|cowboy shot|wide shot|from behind|from side|from below|from above|profile|portrait|looking at viewer|dynamic pose|standing|sitting|lying)/.test(
      key,
    )
  ) {
    return 2;
  }
  return 3;
}

/**
 * 整理 WD14 反推标签：去重、下划线转空格、过滤不安全词、按重要性排序、补质量词。
 * 不调用模型（秒回），供「反推 → 润色」链路和前端按钮使用。
 */
export function refinePromptTags(rawTags: string[], mode: PromptMode = 'general'): RefineTagsResult {
  const removed: string[] = [];
  const cleaned: string[] = [];
  for (const raw of Array.isArray(rawTags) ? rawTags : []) {
    if (typeof raw !== 'string') continue;
    const value = normalizeTagValue(raw);
    if (!value) continue;
    if (isBannedPositive(value)) {
      if (!removed.includes(value)) removed.push(value);
      continue;
    }
    // 过滤负面词 / 水印词 / 模型标记类噪声
    if (NEGATIVE_NOISE_SET.has(tagKey(value)) || /^(unknown|none|null|n\/a)$/.test(value)) {
      if (!removed.includes(value)) removed.push(value);
      continue;
    }
    pushTag(cleaned, value);
  }

  const added: string[] = [];
  for (const quality of QUALITY_MINIMAL) {
    const key = tagKey(quality);
    if (cleaned.some((tag) => tagKey(tag) === key)) continue;
    added.push(quality);
  }

  const sorted = cleaned
    .map((tag, index) => ({ tag, index, bucket: refineBucketOf(tag) }))
    .sort((a, b) => a.bucket - b.bucket || a.index - b.index)
    .map((item) => item.tag);
  const tags: string[] = [];
  pushTags(tags, added);
  pushTags(tags, sorted);
  if (tags.length > 120) tags.length = 120;

  return {
    tags,
    prompt: clampPromptLength(tags.join(', ')),
    negative: buildNegative(undefined, mode, tags),
    added,
    removed,
    mode,
    count: tags.length,
  };
}

/* ==========================================================================
 *  模型探测与选择（本地优先）
 * ========================================================================== */

interface LocalAlias {
  id: string;
  name: string;
  baseUrl: string;
}

interface EndpointProbe {
  online: boolean;
  models: string[];
  latencyMs: number;
  error?: string;
}

const PROBE_TTL_MS = 10_000;
const probeCache = new Map<string, { at: number; result: EndpointProbe }>();

function envOr(name: string, fallback: string): string {
  const value = (process.env[name] ?? '').trim();
  return value || fallback;
}

function trimBaseUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

/** 本地大模型的固定入口（可用环境变量改地址） */
function localAliases(): LocalAlias[] {
  return [
    {
      id: 'qwen27b',
      name: 'Qwen3.8-27B · vLLM',
      baseUrl: trimBaseUrl(envOr('STARNEST_QWEN_BASE_URL', 'http://127.0.0.1:8000/v1')),
    },
    {
      id: 'swift15',
      name: 'Swift-1.5 · OpenAI 兼容',
      baseUrl: trimBaseUrl(envOr('STARNEST_SWIFT_BASE_URL', 'http://127.0.0.1:8080/v1')),
    },
  ];
}

/** 是否是本机大模型入口（8000 / 8080） */
function isLocalLlmUrl(url: string): boolean {
  return /^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|0\.0\.0\.0):(?:8000|8080)(?:\/|$)/i.test(trimBaseUrl(url));
}

function aliasModelEnv(id: string): string | undefined {
  if (id === 'qwen27b') return (process.env.STARNEST_QWEN_MODEL ?? '').trim() || undefined;
  if (id === 'swift15') return (process.env.STARNEST_SWIFT_MODEL ?? '').trim() || undefined;
  return undefined;
}

function probeKey(kind: string, baseUrl: string): string {
  return `${kind}:${trimBaseUrl(baseUrl)}`;
}

async function probeOpenAIEndpoint(
  baseUrl: string,
  apiKey?: string,
  headers?: Record<string, string>,
): Promise<EndpointProbe> {
  const base = trimBaseUrl(baseUrl);
  const key = probeKey('openai', base);
  const cached = probeCache.get(key);
  if (cached && now() - cached.at < PROBE_TTL_MS) return cached.result;
  const startedAt = now();
  let result: EndpointProbe;
  try {
    const res = await fetch(`${base}/models`, {
      headers: {
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        ...(headers ?? {}),
      },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) {
      result = { online: false, models: [], latencyMs: now() - startedAt, error: `HTTP ${res.status}` };
    } else {
      const data = (await res.json().catch(() => ({}))) as {
        data?: Array<{ id?: string }>;
        models?: Array<{ name?: string }>;
      };
      const models = [
        ...(data.data ?? []).map((item) => item.id).filter((id): id is string => Boolean(id)),
        ...(data.models ?? []).map((item) => item.name).filter((name): name is string => Boolean(name)),
      ];
      result = { online: true, models, latencyMs: now() - startedAt };
    }
  } catch (err) {
    result = { online: false, models: [], latencyMs: now() - startedAt, error: errorMessage(err) };
  }
  probeCache.set(key, { at: now(), result });
  return result;
}

async function probeOllama(baseUrl: string): Promise<EndpointProbe> {
  const base = trimBaseUrl(baseUrl);
  const key = probeKey('ollama', base);
  const cached = probeCache.get(key);
  if (cached && now() - cached.at < PROBE_TTL_MS) return cached.result;
  const startedAt = now();
  let result: EndpointProbe;
  try {
    const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) {
      result = { online: false, models: [], latencyMs: now() - startedAt, error: `HTTP ${res.status}` };
    } else {
      const data = (await res.json().catch(() => ({}))) as { models?: Array<{ name?: string }> };
      const models = (data.models ?? []).map((item) => item.name).filter((name): name is string => Boolean(name));
      result = { online: true, models, latencyMs: now() - startedAt };
    }
  } catch (err) {
    result = { online: false, models: [], latencyMs: now() - startedAt, error: errorMessage(err) };
  }
  probeCache.set(key, { at: now(), result });
  return result;
}

interface ResolvedTarget {
  provider: ProviderConfig;
  modelId: string;
  reason: string;
  local: boolean;
}

interface TargetResolution {
  target: ResolvedTarget | null;
  note?: string;
  /** 默认聊天厂商是演示引擎（等于离线） */
  mock?: boolean;
}

function synthAliasProvider(alias: LocalAlias, discovered: string[]): ProviderConfig {
  const modelId = aliasModelEnv(alias.id) || discovered[0] || 'local-model';
  return {
    id: alias.id,
    name: alias.name,
    kind: 'openai',
    baseUrl: alias.baseUrl,
    apiKey: '',
    enabled: true,
    models: [{ id: modelId, label: modelId, capabilities: ['chat'] }],
  };
}

function pickModelId(provider: ProviderConfig, requestedModel?: string, discovered: string[] = []): string {
  const wanted = (requestedModel ?? '').trim();
  if (wanted) return wanted;
  if (isLocalLlmUrl(provider.baseUrl) && discovered.length) return discovered[0];
  const chat = provider.models.find((model) => model.capabilities.includes('chat'));
  if (chat) return chat.id;
  if (discovered.length) return discovered[0];
  return provider.models[0]?.id ?? 'default';
}

function pickAliasModelId(alias: LocalAlias, discovered: string[], requestedModel?: string): string {
  const wanted = (requestedModel ?? '').trim();
  if (wanted) return wanted;
  return aliasModelEnv(alias.id) || discovered[0] || 'local-model';
}

/** 从模型名粗略提取参数量（qwen3:8b → 8、qwen3:0.6b → 0.6），用于优先选更大的已装模型 */
function modelSizeHint(id: string): number {
  const match = /(\d+(?:\.\d+)?)\s*b\b/i.exec(id);
  return match ? Number(match[1]) : 0;
}

function pickOllamaModel(provider: ProviderConfig, installed: string[], requestedModel?: string): string | null {
  const wanted = (requestedModel ?? '').trim();
  if (wanted) return wanted;
  const configured = provider.models.filter((model) => model.capabilities.includes('chat')).map((model) => model.id);
  const matched = configured.filter((id) => installed.includes(id));
  if (matched.length) {
    // 同时装了 0.6B / 8B 时优先大模型：提示词 JSON 遵循度对参数量很敏感
    return [...matched].sort((a, b) => modelSizeHint(b) - modelSizeHint(a))[0];
  }
  if (installed.length) return installed[0];
  return configured[0] ?? null;
}

/**
 * 选择润色用的模型（严格按优先级）：
 * 请求指定 → 正在运行的本机 openai 端点（8000/8080）→ 本地别名 → Ollama → 默认 chat 厂商 → 规则兜底。
 */
async function resolvePromptTarget(input: EnhancePromptInput): Promise<TargetResolution> {
  const notes: string[] = [];
  const requestedId = (input.providerId ?? '').trim();

  // 1) 请求指定厂商（数据库里的 id 优先，其次本地别名）
  if (requestedId) {
    const direct = getProvider(requestedId);
    if (direct) {
      if (!direct.enabled) {
        notes.push(`厂商「${direct.name}」已停用`);
      } else {
        return {
          target: {
            provider: direct,
            modelId: pickModelId(direct, input.model),
            reason: `指定厂商 ${direct.name}`,
            local: isLocalLlmUrl(direct.baseUrl),
          },
          note: joinNotes(...notes),
        };
      }
    } else {
      const alias = localAliases().find((item) => item.id === requestedId.toLowerCase());
      if (alias) {
        const probe = await probeOpenAIEndpoint(alias.baseUrl);
        if (probe.online) {
          const provider = synthAliasProvider(alias, probe.models);
          return {
            target: {
              provider,
              modelId: pickAliasModelId(alias, probe.models, input.model),
              reason: `本地模型 ${alias.name}`,
              local: true,
            },
          };
        }
        notes.push(`本地模型 ${alias.name} 未启动（${alias.baseUrl}）`);
      } else {
        notes.push(`厂商「${requestedId}」不存在`);
      }
    }
  }

  const providers = listProviders();

  // 2) 正在运行的本机 OpenAI 兼容端点（8000 / 8080）
  const localProviders = providers.filter(
    (provider) => provider.enabled && provider.kind === 'openai' && isLocalLlmUrl(provider.baseUrl),
  );
  if (localProviders.length) {
    const probes = await Promise.all(
      localProviders.map((provider) => probeOpenAIEndpoint(provider.baseUrl, provider.apiKey, provider.headers)),
    );
    const index = probes.findIndex((probe) => probe.online);
    if (index >= 0) {
      const provider = localProviders[index];
      return {
        target: {
          provider,
          modelId: pickModelId(provider, input.model, probes[index].models),
          reason: `本机 OpenAI 兼容端点 ${provider.name}`,
          local: true,
        },
        note: joinNotes(...notes),
      };
    }
    notes.push(`本机端点 ${localProviders.map((provider) => provider.name).join(' / ')} 未响应`);
  }

  // 3) 本地固定别名（用户没在设置里建厂商时也能直接用）
  const covered = new Set(localProviders.map((provider) => trimBaseUrl(provider.baseUrl)));
  const remainingAliases = localAliases().filter((alias) => !covered.has(trimBaseUrl(alias.baseUrl)));
  if (remainingAliases.length) {
    const probes = await Promise.all(remainingAliases.map((alias) => probeOpenAIEndpoint(alias.baseUrl)));
    const index = probes.findIndex((probe) => probe.online);
    if (index >= 0) {
      const alias = remainingAliases[index];
      const provider = synthAliasProvider(alias, probes[index].models);
      return {
        target: {
          provider,
          modelId: pickAliasModelId(alias, probes[index].models, input.model),
          reason: `本地模型 ${alias.name}`,
          local: true,
        },
        note: joinNotes(...notes),
      };
    }
  }

  // 4) Ollama
  const ollama = providers.find((provider) => provider.enabled && provider.kind === 'ollama');
  if (ollama) {
    const probe = await probeOllama(ollama.baseUrl);
    if (probe.online) {
      const modelId = pickOllamaModel(ollama, probe.models, input.model);
      if (modelId) {
        return {
          target: { provider: ollama, modelId, reason: `Ollama 本地模型 ${modelId}`, local: true },
          note: joinNotes(...notes),
        };
      }
      notes.push('Ollama 在线但没有可用的聊天模型');
    } else {
      notes.push('Ollama 未启动');
    }
  }

  // 5) 设置里的默认 chat 厂商
  const settings = getSettings();
  const defaultProvider = settings.defaultChatProviderId ? getProvider(settings.defaultChatProviderId) : undefined;
  if (defaultProvider && defaultProvider.enabled) {
    if (defaultProvider.kind === 'mock') {
      return {
        target: null,
        mock: true,
        note: joinNotes(...notes, '当前默认聊天厂商是演示引擎，已用本地规则扩写'),
      };
    }
    return {
      target: {
        provider: defaultProvider,
        modelId: pickModelId(defaultProvider, input.model ?? settings.defaultChatModel),
        reason: `默认聊天厂商 ${defaultProvider.name}`,
        local: isLocalLlmUrl(defaultProvider.baseUrl),
      },
      note: joinNotes(...notes),
    };
  }

  // 6) 没有可用模型 → 规则兜底
  return {
    target: null,
    note: joinNotes(...notes, '没有可用的本地/聊天模型，已用本地规则扩写'),
  };
}

/* ==========================================================================
 *  缓存（同 prompt+mode 5 分钟内复用，内存 LRU 20 条）
 * ========================================================================== */

const CACHE_MAX = 20;
const CACHE_TTL_MS = 5 * 60_000;
/** 规则兜底结果只缓存 1 分钟：本地模型刚启动时能快速恢复用真模型 */
const RULE_CACHE_TTL_MS = 60_000;

interface CacheEntry {
  at: number;
  ttlMs: number;
  result: PromptEnhanceResult;
}

const enhanceCache = new Map<string, CacheEntry>();

function cacheKeyOf(prompt: string, mode: PromptMode, style: string, language: PromptLanguage): string {
  return [mode, language, normalizeWhitespace(style).toLowerCase(), tagKey(prompt)].join('|');
}

function cacheGet(key: string): PromptEnhanceResult | null {
  const entry = enhanceCache.get(key);
  if (!entry) return null;
  if (now() - entry.at > entry.ttlMs) {
    enhanceCache.delete(key);
    return null;
  }
  // LRU：命中后挪到队尾
  enhanceCache.delete(key);
  enhanceCache.set(key, entry);
  return entry.result;
}

function cacheSet(key: string, result: PromptEnhanceResult, ttlMs: number): void {
  if (enhanceCache.size >= CACHE_MAX) {
    const oldest = enhanceCache.keys().next().value;
    if (oldest) enhanceCache.delete(oldest);
  }
  enhanceCache.set(key, { at: now(), ttlMs, result });
}

/** 清空润色缓存（调试 / smoke 用） */
export function clearPromptEnhanceCache(): void {
  enhanceCache.clear();
}

export function promptEnhanceCacheStats(): { size: number; max: number; ttlMs: number; ruleTtlMs: number } {
  return { size: enhanceCache.size, max: CACHE_MAX, ttlMs: CACHE_TTL_MS, ruleTtlMs: RULE_CACHE_TTL_MS };
}

/* ==========================================================================
 *  入口：提示词润色
 * ========================================================================== */

function normalizeUserPrompt(raw: string): string {
  return normalizeWhitespace(raw).slice(0, 4000);
}

/** 去掉输入里的不安全词，返回 { text, removedLabels }（text 可能为空：表示内容全被过滤） */
function sanitizeUnsafeInput(text: string): { text: string; removedLabels: string[] } {
  let value = text;
  const removedLabels: string[] = [];
  for (const item of BANNED_INPUT_WORDS) {
    const pattern = new RegExp(item.source, 'g');
    if (pattern.test(value)) {
      removedLabels.push(item.label);
      value = value.replace(pattern, '');
    }
  }
  value = normalizeWhitespace(value).replace(/^[,，、\s]+|[,，、\s]+$/g, '');
  return { text: value, removedLabels };
}

/** 规则兜底结果（内部复用） */
function ruleResult(
  args: {
    prompt: string;
    mode: PromptMode;
    style: string;
    language: PromptLanguage;
    removedLabels: string[];
  },
  startedAt: number,
  notes: Array<string | undefined>,
): PromptEnhanceResult {
  const heuristic = heuristicEnhance({
    prompt: args.prompt,
    mode: args.mode,
    style: args.style,
    language: args.language,
    bannedRemoved: args.removedLabels,
  });
  return {
    prompt: heuristic.prompt,
    negative: heuristic.negative,
    model: 'starnest-heuristic',
    providerId: 'rule',
    elapsedMs: now() - startedAt,
    note: joinNotes(...notes, heuristic.note),
    mode: args.mode,
    source: 'rule',
    cached: false,
    tags: heuristic.tags,
  };
}

/**
 * POST /api/ai/prompt-enhance 的服务实现：
 * - 选择本地模型 → 提示词工程 → 严格 JSON 解析 → 安全过滤 → 失败/离线自动规则兜底；
 * - 同 prompt+mode+style+language 5 分钟内走缓存（模型结果）/ 1 分钟（规则结果）。
 */
export async function enhancePrompt(input: EnhancePromptInput): Promise<PromptEnhanceResult> {
  const startedAt = now();
  const prompt = normalizeUserPrompt(input.prompt);
  if (!prompt) throw new PromptEnhanceError('提示词不能为空', 400);
  if (prompt.length > 4000) throw new PromptEnhanceError('提示词太长（最多 4000 字）', 400);

  const mode: PromptMode = input.mode ?? 'general';
  const language: PromptLanguage = input.language ?? 'en';
  const style = normalizeWhitespace(input.style ?? '').slice(0, 300);
  const cacheKey = cacheKeyOf(prompt, mode, style, language);

  if (!input.noCache) {
    const cached = cacheGet(cacheKey);
    if (cached) {
      return { ...cached, source: 'cache', cached: true, elapsedMs: now() - startedAt };
    }
  }

  const sanitized = sanitizeUnsafeInput(prompt);
  const resolution = await resolvePromptTarget(input);
  const target = resolution.target;
  const filterNote = sanitized.removedLabels.length
    ? `已过滤输入中的不安全词：${sanitized.removedLabels.join('、')}`
    : undefined;
  const emptyNote = sanitized.text ? undefined : '输入里的内容已被安全策略全部过滤，只保留模板质量词';

  const ruleArgs = {
    prompt: sanitized.text,
    mode,
    style,
    language,
    removedLabels: sanitized.removedLabels,
  };

  // 演示引擎 / 输入全被过滤 / 没有任何可用模型：直接规则兜底，不浪费一次无意义调用
  if (!target || target.provider.kind === 'mock' || !sanitized.text) {
    const result = ruleResult(ruleArgs, startedAt, [
      resolution.note,
      emptyNote,
      target?.provider.kind === 'mock' ? '当前是离线演示模式，已用本地规则扩写；启动本地模型后效果更自然' : undefined,
    ]);
    if (!input.noCache) cacheSet(cacheKey, result, RULE_CACHE_TTL_MS);
    return result;
  }

  try {
    const outcome = await runModel(target, { prompt: sanitized.text, mode, style, language });
    const rawForParse = (outcome.text ?? '').trim() || (outcome.reasoning ?? '').trim();
    const parsed = parseModelOutput(rawForParse);
    if (!parsed || !parsed.prompt.trim()) {
      throw new Error(outcome.text.trim() ? '模型返回的不是可解析的 JSON' : '模型只返回了思考内容');
    }
    const built = buildModelPrompt(parsed.prompt, mode);
    const tags = built.tags;
    if (!tags.length) throw new Error('模型返回的正向词为空');
    const notes: Array<string | undefined> = [resolution.note, filterNote];
    if (!outcome.text.trim() && outcome.reasoning?.trim()) notes.push('模型把结果写在思考流里，已自动提取');
    if (built.dropped.length) notes.push(`已移除不安全正向词：${built.dropped.slice(0, 6).join('、')}`);
    const result: PromptEnhanceResult = {
      prompt: clampPromptLength(tags.join(', ')),
      negative: buildNegative(parsed.negative, mode, tags),
      model: target.modelId,
      providerId: target.provider.id,
      elapsedMs: now() - startedAt,
      note: joinNotes(...notes),
      mode,
      source: 'model',
      cached: false,
      tags,
      usage: outcome.usage,
    };
    if (!input.noCache) cacheSet(cacheKey, result, CACHE_TTL_MS);
    return result;
  } catch (err) {
    const reason = errorMessage(err);
    const shortReason = reason.length > 140 ? `${reason.slice(0, 140)}…` : reason;
    const result = ruleResult(ruleArgs, startedAt, [
      resolution.note,
      `模型调用失败（${target.reason}：${shortReason}），已用本地规则兜底`,
    ]);
    if (!input.noCache) cacheSet(cacheKey, result, RULE_CACHE_TTL_MS);
    return result;
  }
}

/* ==========================================================================
 *  入口：参考图 → 反推 → 整理 → 润色
 * ========================================================================== */

const MATERIAL_REF_RE = /^\/api\/agent\/materials\/([\w-]+)\/file\/(.+)$/;

/** 把各种图片 ref 统一转成 data URL（/media 只允许读 data/media 目录内文件，防路径穿越） */
export function resolveImageRefToDataUrl(ref: string): string | null {
  const raw = String(ref ?? '').trim();
  if (!raw) return null;
  if (raw.startsWith('data:')) {
    return /^data:image\/[\w.+-]+;base64,/i.test(raw) ? raw : null;
  }
  const material = MATERIAL_REF_RE.exec(raw);
  if (material) {
    let file: string | null = null;
    try {
      file = resolveMaterialFile(material[1], decodeURIComponent(material[2]));
    } catch {
      file = null;
    }
    if (!file || !fs.existsSync(file)) return null;
    return `data:${mimeOf(file)};base64,${fs.readFileSync(file).toString('base64')}`;
  }
  if (raw.startsWith('/media/')) {
    const target = resolveInside(PATHS.media, raw.slice('/media/'.length));
    if (!target || !fs.existsSync(target) || !fs.statSync(target).isFile()) return null;
    return `data:${mimeOf(target)};base64,${fs.readFileSync(target).toString('base64')}`;
  }
  return toModelImage(raw);
}

/**
 * POST /api/ai/prompt-from-image 的服务实现：
 * 参考图 → ComfyUI WD14 反推 → 标签整理（补质量词）→ 提示词润色。
 * ComfyUI / WD14 不在线时抛 503（前端提示先启动本地引擎），不静默编造标签。
 */
export async function promptFromImage(input: PromptFromImageInput): Promise<PromptFromImageResult> {
  const startedAt = now();
  const dataUrl = resolveImageRefToDataUrl(input.ref);
  if (!dataUrl) {
    throw new PromptEnhanceError(
      '参考图无法读取：只支持星巢上传的 /api/assets、/media、/api/agent/materials 或 data URL',
      400,
    );
  }
  const comma = dataUrl.indexOf(',');
  const buffer = Buffer.from(comma >= 0 ? dataUrl.slice(comma + 1) : '', 'base64');
  if (!buffer.length) throw new PromptEnhanceError('图片是空文件', 400);

  const mode: PromptMode = input.mode ?? 'general';
  const language: PromptLanguage = input.language ?? 'en';
  const style = normalizeWhitespace(input.style ?? '').slice(0, 300);

  let tagged: TagImageResult;
  const tagStartedAt = now();
  try {
    tagged = await tagImageWithComfy(buffer, 'starnest-prompt-ref.png', {
      model: input.tagModel,
      timeoutMs: 90_000,
    });
  } catch (err) {
    throw new PromptEnhanceError(
      `参考图反推失败：${errorMessage(err)}`,
      503,
      '请确认 ComfyUI 在线且已安装 ComfyUI-WD14-Tagger 与 wd-v1-4-moat-tagger-v2（设置 → 本地引擎可检测）；也可以先手动输入提示词再润色。',
    );
  }
  const tagElapsedMs = now() - tagStartedAt;

  const refined = refinePromptTags(tagged.tags, mode);
  const enhanced = await enhancePrompt({
    prompt: refined.prompt,
    mode,
    providerId: input.providerId,
    model: input.model,
    style,
    language,
    noCache: false,
  });

  return {
    tags: refined.tags,
    prompt: enhanced.prompt,
    negative: enhanced.negative,
    model: enhanced.model,
    providerId: enhanced.providerId,
    elapsedMs: now() - startedAt,
    tagModel: tagged.model,
    tagElapsedMs,
    mode,
    source: enhanced.source,
    cached: enhanced.cached,
    note: joinNotes(enhanced.note, refined.removed.length ? `反推标签里已过滤：${refined.removed.slice(0, 6).join('、')}` : undefined),
    refine: { added: refined.added, removed: refined.removed },
  };
}

/* ==========================================================================
 *  状态探测（给前端提示本地模型是否就绪）
 * ========================================================================== */

export async function getPromptEnhanceStatus(): Promise<Record<string, unknown>> {
  const aliases = localAliases();
  const providers = listProviders();
  const localProviders = providers.filter(
    (provider) => provider.enabled && provider.kind === 'openai' && isLocalLlmUrl(provider.baseUrl),
  );
  const ollama = providers.find((provider) => provider.enabled && provider.kind === 'ollama');

  const [aliasProbes, dbProbes, ollamaProbe] = await Promise.all([
    Promise.all(aliases.map((alias) => probeOpenAIEndpoint(alias.baseUrl))),
    Promise.all(
      localProviders.map((provider) => probeOpenAIEndpoint(provider.baseUrl, provider.apiKey, provider.headers)),
    ),
    ollama ? probeOllama(ollama.baseUrl) : Promise.resolve(null),
  ]);

  const local: Record<string, unknown> = {};
  aliases.forEach((alias, index) => {
    const probe = aliasProbes[index];
    local[alias.id] = {
      id: alias.id,
      name: alias.name,
      baseUrl: alias.baseUrl,
      online: probe.online,
      latencyMs: probe.latencyMs,
      model: probe.online
        ? aliasModelEnv(alias.id) || probe.models[0] || 'local-model'
        : aliasModelEnv(alias.id) ?? null,
      models: probe.models,
      error: probe.error,
    };
  });

  const settings = getSettings();
  const defaultProvider = settings.defaultChatProviderId ? getProvider(settings.defaultChatProviderId) : undefined;
  const ready =
    aliasProbes.some((probe) => probe.online) ||
    dbProbes.some((probe) => probe.online) ||
    Boolean(ollamaProbe?.online);

  return {
    ok: true,
    implemented: true,
    ready,
    mode: 'local-first',
    modes: PROMPT_MODES,
    local,
    localProviders: localProviders.map((provider, index) => ({
      providerId: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl,
      online: dbProbes[index]?.online ?? false,
      models: dbProbes[index]?.models ?? [],
    })),
    ollama: ollama
      ? {
          providerId: ollama.id,
          baseUrl: ollama.baseUrl,
          online: Boolean(ollamaProbe?.online),
          models: ollamaProbe?.models ?? [],
          model: ollamaProbe?.online ? pickOllamaModel(ollama, ollamaProbe.models) : null,
        }
      : null,
    defaultChat: defaultProvider
      ? {
          providerId: defaultProvider.id,
          name: defaultProvider.name,
          kind: defaultProvider.kind,
          model: settings.defaultChatModel ?? null,
          enabled: defaultProvider.enabled,
        }
      : null,
    cache: promptEnhanceCacheStats(),
    checkedAt: now(),
  };
}
