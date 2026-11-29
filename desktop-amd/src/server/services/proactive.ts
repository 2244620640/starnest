import { db } from '../db.ts';
import { now } from '../utils.ts';

/**
 * 主动回忆（Proactive Recall）
 *
 * 目的：让陪伴助手「自己想起来」，而不是等用户问。
 * 规则（保守，避免打扰）：
 *  - 只看 `event` / `milestone` 类记忆里带「M 月 D 日」的日期；
 *  - 距今 0–2 天 → 提醒（今天/明天/后天）；
 *  - 同一条记忆同一天只提醒一次（kv `proactive.sent` 记录 id→日期）；
 *  - 用户可「忽略」，忽略后该记忆当天不再提醒（记入 kv 的 dismiss 命中）。
 *
 * 不做的事：不定时弹窗轰炸；只在用户打开工作台/记忆页时给一次提示，由 UI 决定怎么展示。
 */

export interface ProactiveSuggestion {
  id: string;
  memoryId: string;
  summary: string;
  /** 距今天数：0=今天，1=明天… */
  days: number;
  /** 可直接展示/注入的中文句子 */
  text: string;
  /** 重要度（用于排序） */
  importance: number;
}

const KV_SENT = 'proactive.sent';

function todayKey(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function readSent(): Record<string, string> {
  try {
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(KV_SENT) as { value?: string } | undefined;
    if (!row?.value) return {};
    const parsed = JSON.parse(row.value) as Record<string, string>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeSent(map: Record<string, string>): void {
  try {
    // 只保留近 60 天的记录，避免无限增长
    const cutoff = new Date(Date.now() - 60 * 86_400_000);
    const trimmed: Record<string, string> = {};
    for (const [key, value] of Object.entries(map)) {
      const date = new Date(`${value}T00:00:00`);
      if (!Number.isNaN(date.getTime()) && date >= cutoff) trimmed[key] = value;
    }
    db.prepare(
      `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(KV_SENT, JSON.stringify(trimmed), now());
  } catch {
    /* ignore */
  }
}

function parseDaysUntil(summary: string, today = new Date()): number | null {
  const match = summary.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/);
  if (!match) return null;
  const month = Number(match[1]);
  const day = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  let target = new Date(today.getFullYear(), month - 1, day).getTime();
  if (target < start) target = new Date(today.getFullYear() + 1, month - 1, day).getTime();
  return Math.round((target - start) / 86_400_000);
}

const DAY_WORD = (days: number): string => (days === 0 ? '今天' : days === 1 ? '明天' : `${days} 天后`);

/** 计算当前应提醒的条目（默认 0–2 天内；includeSent=false 时过滤掉今天已提醒的） */
export function dueSuggestions(
  roommateId = 'shenxue',
  options: { horizonDays?: number; includeSent?: boolean } = {},
): ProactiveSuggestion[] {
  const horizon = Math.min(30, Math.max(0, Math.round(options.horizonDays ?? 2)));
  const includeSent = options.includeSent ?? false;
  const rows = db
    .prepare(
      `SELECT id, summary, importance FROM memories
       WHERE deleted_at IS NULL AND kind IN ('event','milestone') AND (roommate_id = 'all' OR roommate_id = ?)
       ORDER BY created_at DESC LIMIT 200`,
    )
    .all(roommateId) as unknown as Array<{ id: string; summary: string; importance: number }>;

  const sent = readSent();
  const day = todayKey();
  const out: ProactiveSuggestion[] = [];
  for (const row of rows) {
    const days = parseDaysUntil(row.summary);
    if (days === null || days < 0 || days > horizon) continue;
    if (!includeSent && sent[row.id] === day) continue;
    out.push({
      id: `${row.id}:${day}`,
      memoryId: row.id,
      summary: row.summary,
      days,
      text: `${DAY_WORD(days)}就到「${row.summary}」了，别忘了`,
      importance: Number(row.importance ?? 3),
    });
  }
  return out.sort((a, b) => a.days - b.days || b.importance - a.importance);
}

/** 标记已提醒（ack）或忽略（dismiss 同样记为已处理） */
export function ackSuggestion(memoryId: string): boolean {
  const row = db.prepare('SELECT id FROM memories WHERE id = ? AND deleted_at IS NULL').get(memoryId) as { id?: string } | undefined;
  if (!row?.id) return false;
  const sent = readSent();
  sent[memoryId] = todayKey();
  writeSent(sent);
  return true;
}

/** 生成注入到对话/气泡的一段话（没有到期项返回空串） */
export function proactiveText(roommateId = 'shenxue', limit = 2): string {
  const items = dueSuggestions(roommateId).slice(0, Math.min(5, Math.max(1, limit)));
  if (!items.length) return '';
  return items.map((item) => `- ${item.text}`).join('\n');
}

/** 供 UI 调试：把今天已提醒的记录也返回 */
export function suggestionState(roommateId = 'shenxue', horizonDays = 2) {
  return {
    due: dueSuggestions(roommateId, { horizonDays, includeSent: false }),
    all: dueSuggestions(roommateId, { horizonDays, includeSent: true }),
    today: todayKey(),
  };
}
