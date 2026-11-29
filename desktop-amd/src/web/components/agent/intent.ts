import type { AgentStepId } from '../../../shared/types.ts';

/**
 * 意图识别：判断一条聊天消息是否应该自动走「联网创作 Agent」流水线。
 *
 * 目标句式（需求原句）：
 *   「帮我生成游戏《少女前线》里面的 95 式角色的插画」
 *
 * 规则（谨慎优先，宁可漏判也不误判）：
 *   1. 必须同时命中「创作动作/产物」与「作品或角色主体」；
 *   2. 咨询/教程/评价类（怎么画、教程、评价、分析…）默认不触发；
 *   3. 图表示意图（流程图 / 关系图 / 架构图…）不触发；
 *   4. 明确否定（不要画 / 不用生成…）不触发；
 *   5. 命中后返回可用于 UI 提示的作品名与角色名。
 *
 * 纯函数、无副作用，方便在 Chat 里对输入做实时预判。
 */

export interface AgentIntent {
  matched: boolean;
  /** 机器可读原因，便于排查误判 */
  reason:
    | 'hit-art-noun'
    | 'hit-verb'
    | 'empty'
    | 'too-long'
    | 'negated'
    | 'consult'
    | 'question'
    | 'comment'
    | 'noise'
    | 'diagram'
    | 'no-subject'
    | 'no-action';
  /** 命中时给用户看的一句话（未命中为 undefined） */
  hint?: string;
  /** 命中时提取到的作品名（来自《》），用于展示 */
  title?: string;
  /** 命中时提取到的角色名（启发式，仅用于展示） */
  character?: string;
}

const MAX_LENGTH = 500;

/** 图像产物名词：出现即可视为明确的出图诉求 */
const ART_NOUN = /(插画|立绘|同人图|fan\s*art|fanart|角色图|人物图|半身图|全身图|插图|配图|美图|壁纸)/i;

/** 创作动作动词 */
const GEN_VERB = /(生成|绘制|画|出图|产出|来一张|来张|做一张|整一张|搞一张|生成一?[张幅个]|画一?[张幅个]|来一个)/;

/** 作品 / 角色主体标记 */
const SUBJECT =
  /(《[^》]{1,40}》|「[^」]{1,30}」|角色|人物|游戏|动漫|番剧|动画|手游|端游|二次元|舰娘|干员|vtuber|虚拟主播|歌姬|公主|女仆|娘化)/i;

/** 明确否定 */
const NEGATION = /(不要|别|不用|无需|不必|取消|停止)(再)?(画|生成|绘制|出图|做|整)/;

/** 咨询 / 教程 / 评价类意图（这类消息是「聊」而不是「画」） */
const CONSULT =
  /((怎么|如何|怎样)(画|生成|绘制|做|出图)|(画法|教程|原理|区别|评价|点评|赏析|分析|解释|介绍|科普|攻略|剧情|台词|设定集|背景故事))/;

/** 明确请求语气：只有「请求代词 + 创作动词」或「量词短语」才压过 CONSULT */
const REQUEST =
  /((帮我|帮忙|给我|麻烦|请)(画|绘制|生成|做|整|搞|出图|来一张|来张)|来一张|来张|生成一?[张幅个]|画一?[张幅个]|绘制一?[张幅]|做一?[张幅]|整一?[张幅]|搞一?[张幅]|出一张)/;

/** 问句 / 闲聊口吻：没有明确请求时，不自动触发（如「角色插画好看吗」） */
const QUESTION = /[?？]\s*$|(吗|呢)\s*$/;
const COMMENT = /(好看|不错|真棒|漂亮|喜欢|觉得|看起来|感觉)/;

/** 明确的非出图任务 */
const NOISE = /(文案|文章|报告|总结|大纲|表格|代码|脚本|计划|攻略|剧情|台词|销量|新闻|百科|资料|需求|bug|接口|函数)/i;

/** 图表示意图（要的是用来沟通的图，不是插画） */
const DIAGRAM = /(关系图|流程图|思维导图|结构图|架构图|示意图|甘特图|时序图|拓扑图|类图)/;

function miss(reason: AgentIntent['reason']): AgentIntent {
  return { matched: false, reason };
}

/** 从《作品名》里取标题（无书名号返回 undefined） */
function extractTitle(text: string): string | undefined {
  const match = text.match(/《([^》]{1,40})》/);
  return match?.[1]?.trim() || undefined;
}

/** 启发式提取角色名：「95 式 / 95式」「雷电将军」「小樱」等（只用于 UI 提示，允许失败） */
function extractCharacter(text: string, title: string | undefined): string | undefined {
  const patterns = [
    /(?:里面的|其中的|里的|中的|中的角色|的)([A-Za-z0-9\u4e00-\u9fa5·]{1,12}?)(?:这个)?(?:角色|人物|酱)/,
    /([A-Za-z0-9]{1,8}\s*式)/,
    /(?:角色|人物|干员|舰娘)[：: ]?([\u4e00-\u9fa5A-Za-z0-9·]{2,10})/,
  ];
  const generic = /^(的|了|和|与|及|插画|立绘|同人图|壁纸|图|角色|人物|设计|设定)$/;
  for (const pattern of patterns) {
    const match = text.match(pattern);
    const value = (match?.[1] ?? '').replace(/^[的之]/, '').trim();
    if (!value || value === title || generic.test(value)) continue;
    if (/(的立绘|的插画|的同人图|的壁纸)/.test(value)) continue;
    return value;
  }
  return undefined;
}

export function detectAgentIntent(text: string): AgentIntent {
  const raw = (text ?? '').trim();
  if (!raw) return miss('empty');
  if (raw.length > MAX_LENGTH) return miss('too-long');
  if (NEGATION.test(raw)) return miss('negated');
  if (DIAGRAM.test(raw)) return miss('diagram');
  const requested = REQUEST.test(raw);
  if (CONSULT.test(raw) && !requested) return miss('consult');
  if (!requested && QUESTION.test(raw)) return miss('question');
  if (!requested && COMMENT.test(raw)) return miss('comment');
  if (NOISE.test(raw) && !ART_NOUN.test(raw)) return miss('noise');

  const title = extractTitle(raw);
  const hasSubject = Boolean(title) || SUBJECT.test(raw);
  if (!hasSubject) return miss('no-subject');

  const hasArtNoun = ART_NOUN.test(raw);
  const hasVerb = GEN_VERB.test(raw);
  if (!hasArtNoun && !hasVerb) return miss('no-action');

  const character = extractCharacter(raw, title);
  const target = title ? `《${title}》` : character ? `「${character}」` : '角色';
  const hint = hasArtNoun ? `识别到${target}插画需求，将自动联网创作` : `识别到${target}绘制需求，将自动联网创作`;
  return {
    matched: true,
    reason: hasArtNoun ? 'hit-art-noun' : 'hit-verb',
    hint,
    title,
    character,
  };
}

/** 步骤 id 的中文别名（调试 / 文档用，避免散落魔法字符串） */
export const AGENT_STEP_LABELS: Record<AgentStepId, string> = {
  parse: '解析',
  search: '搜索',
  browse: '浏览',
  extract: '提取',
  prompt: '提示词',
  generate: '出图',
  verify: '校验',
};
