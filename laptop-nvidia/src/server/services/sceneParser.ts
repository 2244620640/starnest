import { now } from '../utils.ts';
import type { ObservationResult } from './screenSense.ts';

/**
 * 画面结构化解析（角色 + 场景）
 *
 * 为什么需要：陪玩不能只读"一坨文字"。galgame/3A 的画面里其实有明确结构：
 *   底部对话框 = 台词正文；对话框左上方小字 = 说话人名字标签；
 *   舞台区（上方 55%）= 背景与立绘，背景变化 = 场景切换。
 *
 * 数据来源：RapidOCR 返回的每行文字 + 像素坐标（screenSense.items）。
 * 做法（纯几何规则，零显存、零额外模型）：
 *   1. 按 y 把文字块分成"舞台区 / 名字区 / 对话框区"
 *   2. 对话框区里，紧贴其上方、短小无标点的块 → 名字标签
 *   3. 名字兜底：`名字：台词` / `“台词” 名字` 两种常见格式
 *   4. 场景：用舞台区指纹 bgHash 判断切换（背景变了才算新场景，台词滚动不算）
 */

export interface FrameItem {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  score: number | null;
}

export interface SceneState {
  sceneId: number;
  bgHash: string;
  /** 候选场景指纹（抖动抑制：连续 2 帧一致才切换） */
  pendingBgHash: string;
  pendingCount: number;
  sceneStartedAt: number;
  lastSpeaker: string | null;
  speakers: Record<string, number>;
  lastFrameAt: number;
}

export interface ParsedFrame {
  at: number;
  speaker: string | null;
  text: string;
  /** 台词区外的其它文字（旁白/选项/提示），用于上下文 */
  context: string[];
  sceneId: number;
  sceneChanged: boolean;
  sceneSeconds: number;
  bgHash: string;
  /** 名字标签位置 → 猜测立绘在左/右 */
  portrait: 'left' | 'center' | 'right' | null;
  confidence: number;
}

const NAME_STOP = /^[（(【\[]?(auto|skip|菜单|存档|读档|设置|返回|退出|系统|音量|全屏|窗口)[）)】\]]?$/i;
const PUNCT = /[。！？!?，,、…—"「」『』：:；;]/;
/** OCR 常把按钮/图标识别成这些单字，不能当角色名 */
const NAME_NOISE = /^[\s\u3000]*$/;

function isNameLike(s: string): boolean {
  const t = s.replace(/[：:]\s*$/, '').trim();
  if (t.length < 2 || t.length > 8) return false;
  if (PUNCT.test(t)) return false;
  if (NAME_STOP.test(t)) return false;
  if (/^[口×xXoO0●○◆◇■□▼▲\s]+$/.test(t)) return false;
  if (!/[\u4e00-\u9fa5A-Za-z]/.test(t)) return false;
  return true;
}

export function newSceneState(): SceneState {
  return {
    sceneId: 0,
    bgHash: '',
    pendingBgHash: '',
    pendingCount: 0,
    sceneStartedAt: now(),
    lastSpeaker: null,
    speakers: {},
    lastFrameAt: 0,
  };
}

function pickSpeakerByGeometry(items: FrameItem[], dialogue: FrameItem[], height: number): { speaker: string | null; portrait: ParsedFrame['portrait'] } {
  if (!dialogue.length) return { speaker: null, portrait: null };
  const top = Math.min(...dialogue.map((d) => d.y));

  // 情况 A：名字标签在对话框「上方」（3A 字幕 / 部分 galgame 布局）
  const above = items.filter(
    (it) =>
      it.y < top &&
      it.y > top - Math.max(70, height * 0.09) &&
      it.text.length <= 10 &&
      !PUNCT.test(it.text) &&
      !NAME_STOP.test(it.text),
  );
  if (above.length) {
    const tag = above.sort((a, b) => b.y - a.y)[0];
    const center = (tag.x + tag.w / 2) / Math.max(1, dialogue[0].w + dialogue[0].x);
    const portrait: ParsedFrame['portrait'] = center < 0.34 ? 'left' : center > 0.66 ? 'right' : 'center';
    return { speaker: tag.text.replace(/[：:]\s*$/, '').trim(), portrait };
  }

  // 情况 B：名字和台词都在对话框内（本作《夏末盛开的花》就是这种）：
  //   最长的一行是台词，剩余短行（2–6 字、无标点）是名字标签
  const sortedByLen = [...dialogue].sort((a, b) => b.text.length - a.text.length);
  const main = sortedByLen[0];
  const names = sortedByLen.slice(1).filter((it) => isNameLike(it.text));
  if (names.length) {
    // 优先取离台词最近的那个短标签
    const tag = names.sort((a, b) => Math.abs(a.y - main.y) - Math.abs(b.y - main.y))[0];
    const rel = (tag.x + tag.w / 2) / Math.max(1, main.x + main.w);
    const portrait: ParsedFrame['portrait'] = rel < 0.34 ? 'left' : rel > 0.66 ? 'right' : 'center';
    return { speaker: tag.text.replace(/[：:]\s*$/, '').trim(), portrait };
  }
  return { speaker: null, portrait: null };
}

function speakerFromText(text: string): string | null {
  const colon = text.match(/^([^\s：:]{2,8})[：:]\s*(.+)$/);
  if (colon && colon[2].length >= 2) return colon[1];
  const trailing = text.match(/[“「](.+?)[”」]\s*([^\s“「”」]{2,6})$/);
  if (trailing && trailing[2].length >= 2) return trailing[2];
  const bare = text.match(/^([\u4e00-\u9fa5]{2,4})\s*[「“]/);
  if (bare) return bare[1];
  return null;
}

export function parseFrame(obs: ObservationResult, state: SceneState): { frame: ParsedFrame; state: SceneState } {
  const title = (obs.capture?.title || '').trim();
  const items: FrameItem[] = (obs.items ?? []).filter((it) => {
    if (!it.text || it.w <= 0 || it.h <= 0) return false;
    if (title && (it.text === title || title.includes(it.text))) return false; // 标题栏
    if (/^[口×xXoO0●○◆◇■□▼▲\s]+$/.test(it.text)) return false; // 按钮/图标杂字
    return true;
  });
  const height = obs.capture?.h || 0;
  const width = obs.capture?.w || 0;

  // 1) 对话区：底部 38%（不够高时退化为"最下面 3 行"）
  const bottomLine = height > 0 ? height * 0.62 : 0;
  let dialogue = items.filter((it) => it.y >= bottomLine);
  if (dialogue.length === 0 && items.length > 0) {
    const sorted = [...items].sort((a, b) => a.y - b.y);
    dialogue = sorted.slice(-3);
  }
  dialogue.sort((a, b) => (Math.abs(a.y - b.y) < 12 ? a.x - b.x : a.y - b.y));

  // 2) 名字标签
  const geo = pickSpeakerByGeometry(items, dialogue, height);
  // 台词正文 = 对话框里最长的一行（名字标签/选项等短行不算正文）
  const mainLine = [...dialogue].sort((a, b) => b.text.length - a.text.length)[0];
  const dialogueText = (mainLine?.text ?? '').trim();

  // 3) 名字兜底 & 正文清理
  let speaker = geo.speaker;
  let text = dialogueText;
  const fromText = speakerFromText(dialogueText);
  if (!speaker && fromText) speaker = fromText;
  if (speaker) {
    text = dialogueText.replace(new RegExp(`^${speaker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[：:]\s*`), '').trim();
  }

  // 4) 场景：舞台区指纹变化 → 新场景（1.5s 内抖动不重复计数）
  const bgHash = obs.capture?.bgHash ?? '';
  let sceneChanged = false;
  if (bgHash && bgHash !== state.bgHash) {
    // 抖动抑制：同一"新指纹"连续 2 帧才算真的换场景（立绘/特效闪烁不算）
    if (state.pendingBgHash === bgHash) {
      state.pendingCount += 1;
    } else {
      state.pendingBgHash = bgHash;
      state.pendingCount = 1;
    }
    if (state.pendingCount >= 2 && now() - state.sceneStartedAt > 1500) {
      state.bgHash = bgHash;
      state.sceneId += 1;
      state.sceneStartedAt = now();
      state.pendingCount = 0;
      state.pendingBgHash = '';
      sceneChanged = true;
    }
  } else if (bgHash) {
    state.pendingBgHash = '';
    state.pendingCount = 0;
  }
  if (speaker) {
    state.lastSpeaker = speaker;
    state.speakers[speaker] = (state.speakers[speaker] ?? 0) + 1;
  }
  state.lastFrameAt = now();

  const dialogueIds = new Set(dialogue.map((d) => d.text));
  const context = items
    .filter((it) => !dialogueIds.has(it.text) && !(geo.speaker && it.text === geo.speaker))
    .map((it) => it.text)
    .slice(0, 8);

  const confidence = (speaker ? 0.5 : 0) + (text.length >= 4 ? 0.3 : 0) + Math.min(0.2, dialogue.length * 0.05);

  return {
    frame: {
      at: now(),
      speaker,
      text,
      context,
      sceneId: state.sceneId,
      sceneChanged,
      sceneSeconds: Math.round((now() - state.sceneStartedAt) / 1000),
      bgHash,
      portrait: geo.portrait,
      confidence: Math.round(confidence * 100) / 100,
    },
    state,
  };
}

/** 给模型看的一行结构化描述 */
export function describeFrame(frame: ParsedFrame): string {
  const who = frame.speaker ? `角色：${frame.speaker}` : '角色：旁白/未知';
  const where = frame.sceneId > 0 ? `场景：第 ${frame.sceneId + 1} 幕（本幕已 ${frame.sceneSeconds}s）` : '场景：第 1 幕';
  return `${who}
${where}
台词：${frame.text}`;
}

/** 立绘位置 → 中文提示（可让台词更贴：对着左边说话的人） */
export function portraitHint(portrait: ParsedFrame['portrait']): string {
  if (portrait === 'left') return '（人物在画面左侧）';
  if (portrait === 'right') return '（人物在画面右侧）';
  if (portrait === 'center') return '（人物在画面中间）';
  return '';
}
