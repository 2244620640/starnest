import { db } from '../db.ts';
import { now } from '../utils.ts';

/**
 * 情绪（Mood）推断：让皮套"有表情"而不只是动嘴
 *
 * 输入：长期记忆（重要日期 / 偏好 / 纠正）+ 当前时间
 * 输出：一个 mood id + 中文理由 + 皮套表情候选名（按优先级）
 *
 * 设计原则：
 *  - **可解释**：每种情绪都带 reason，UI 上直接显示"为什么现在是这个表情"；
 *  - **可覆盖**：用户手动选的情绪优先（kv `avatar.mood`），避免"AI 猜错了还改不了"；
 *  - **不依赖模型能力**：纯规则，没有 VRM 模型时也能验证（表情名只是候选）。
 */

export type MoodId = 'happy' | 'calm' | 'anticipating' | 'concerned' | 'sleepy';

export interface MoodResult {
  mood: MoodId;
  label: string;
  /** 为什么是这个情绪（中文，可直接展示） */
  reason: string;
  /** 皮套表情 morph 候选（按优先级，模糊匹配） */
  expressionHints: string[];
  /** 表情强度 0–1（anticipating 略强，sleepy 较弱） */
  weight: number;
  /** 手动覆盖（有值时说明用户指定了） */
  manual: boolean;
  /** 相关记忆（用于 UI 展示依据） */
  evidence: Array<{ id: string; summary: string; kind: string }>;
}

const LABEL: Record<MoodId, string> = {
  happy: '开心',
  calm: '平静',
  anticipating: '期待',
  concerned: '在意',
  sleepy: '困倦',
};

/** 每种情绪对应的皮套表情候选（VRM 0.x 的 Fcl_* 与 VRM 1.0 的常见命名都覆盖） */
const EXPRESSION_HINTS: Record<MoodId, string[]> = {
  happy: ['Fcl_ALL_Joy', 'Fcl_EYE_Joy', 'joy', 'happy', 'smile', 'vrc.v_aa'],
  calm: ['Fcl_ALL_Neutral', 'neutral', 'relaxed', 'Fcl_ALL_Fun'],
  anticipating: ['Fcl_ALL_Fun', 'Fcl_ALL_Joy', 'fun', 'excited', 'joy'],
  concerned: ['Fcl_ALL_Sorrow', 'Fcl_ALL_Angry', 'sorrow', 'sad', 'worried'],
  sleepy: ['Fcl_ALL_Sorrow', 'Fcl_ALL_Neutral', 'sleepy', 'neutral'],
};

const WEIGHT: Record<MoodId, number> = {
  happy: 0.85,
  calm: 0.35,
  anticipating: 0.75,
  concerned: 0.6,
  sleepy: 0.45,
};

const KV_MOOD = 'avatar.mood';

export function readMoodOverride(): MoodId | null {
  try {
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(KV_MOOD) as { value?: string } | undefined;
    if (!row?.value) return null;
    const parsed = JSON.parse(row.value) as { mood?: string };
    return parsed.mood && parsed.mood in LABEL ? (parsed.mood as MoodId) : null;
  } catch {
    return null;
  }
}

export function writeMoodOverride(mood: MoodId | null): void {
  try {
    if (!mood) {
      db.prepare('DELETE FROM kv WHERE key = ?').run(KV_MOOD);
    } else {
      db.prepare(
        `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(KV_MOOD, JSON.stringify({ mood, at: now() }), now());
    }
  } catch {
    /* ignore */
  }
}

interface MemoryLite {
  id: string;
  kind: string;
  summary: string;
  created_at: number;
}

/** 从摘要里解析「M月D日」，返回距今天的天数（未来为正） */
function daysUntil(summary: string, today = new Date()): number | null {
  const match = summary.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/);
  if (!match) return null;
  const month = Number(match[1]);
  const day = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const target = new Date(today.getFullYear(), month - 1, day);
  if (Number.isNaN(target.getTime())) return null;
  // 已过今年 → 算明年
  if (target.getTime() < new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()) {
    target.setFullYear(target.getFullYear() + 1);
  }
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  return Math.round((target.getTime() - start) / 86_400_000);
}

/** 计算当前情绪（带缓存 30s，避免每帧查库） */
let cache: { at: number; roommateId: string; result: MoodResult } | null = null;

export function computeMood(roommateId = 'shenxue'): MoodResult {
  const manual = readMoodOverride();
  if (cache && cache.roommateId === roommateId && now() - cache.at < 30_000) {
    // 手动覆盖优先级最高，但缓存里可能是旧值 → 手动值单独判定
    if (manual === cache.result.mood || (!manual && !cache.result.manual)) return cache.result;
  }

  const rows = db
    .prepare("SELECT id, kind, summary, created_at FROM memories WHERE deleted_at IS NULL AND (roommate_id = 'all' OR roommate_id = ?) ORDER BY created_at DESC LIMIT 60")
    .all(roommateId) as unknown as MemoryLite[];

  const build = (mood: MoodId, reason: string, evidence: MemoryLite[]): MoodResult => ({
    mood,
    label: LABEL[mood],
    reason,
    expressionHints: EXPRESSION_HINTS[mood],
    weight: WEIGHT[mood],
    manual: false,
    evidence: evidence.slice(0, 3).map((row) => ({ id: row.id, summary: row.summary, kind: row.kind })),
  });

  let result: MoodResult;
  if (manual) {
    result = {
      mood: manual,
      label: LABEL[manual],
      reason: `你手动指定为「${LABEL[manual]}」`,
      expressionHints: EXPRESSION_HINTS[manual],
      weight: WEIGHT[manual],
      manual: true,
      evidence: [],
    };
  } else {
    // 1) 未来 7 天内有重要日期 → 期待/在意
    const upcoming = rows
      .filter((row) => row.kind === 'event' || row.kind === 'milestone')
      .map((row) => ({ row, days: daysUntil(row.summary) }))
      .filter((item) => item.days !== null && item.days >= 0 && item.days <= 7)
      .sort((a, b) => (a.days ?? 99) - (b.days ?? 99));
    const hour = new Date().getHours();
    if (upcoming.length && upcoming[0].row) {
      const { row, days } = upcoming[0];
      const when = days === 0 ? '就是今天' : `还有 ${days} 天`;
      result = build('anticipating', `「${row.summary}」${when}，所以有点上心`, upcoming.map((item) => item.row));
    } else if (hour >= 0 && hour < 6) {
      // 2) 深夜 → 困倦（但如果是用户刚说完话，UI 侧会切回 happy）
      result = build('sleepy', `现在是${hour}点，夜深了`, rows.slice(0, 1));
    } else if (rows.some((row) => row.kind === 'correction' && now() - row.created_at < 86_400_000)) {
      // 3) 最近被纠正 → 在意（小心别再错）
      const row = rows.find((item) => item.kind === 'correction')!;
      result = build('concerned', `刚被纠正过：「${row.summary}」，先谨慎点`, [row]);
    } else if (rows.filter((row) => row.kind === 'preference').length >= 1) {
      // 4) 记得你的偏好 → 开心
      const row = rows.find((item) => item.kind === 'preference')!;
      result = build('happy', `记得你的偏好（${row.summary}），心情不错`, [row]);
    } else {
      result = build('calm', '没什么特别的事，安安静静陪着', []);
    }
  }

  cache = { at: now(), roommateId, result };
  return result;
}

export function clearMoodCache(): void {
  cache = null;
}

export const MOOD_IDS: MoodId[] = ['happy', 'calm', 'anticipating', 'concerned', 'sleepy'];
export const MOOD_LABELS = LABEL;
