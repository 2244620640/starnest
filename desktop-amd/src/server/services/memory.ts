/**
 * 长期记忆服务（AIRI 风格轻方案，2026-11-27）
 *
 * 设计要点（见 docs/research/airi/README.md §5）：
 * - 索引行 summary ≤60 字 + 正文 body ≤500 字，模型先看到索引再决定是否读正文；
 * - importance 1-5 + last_used_at 新鲜度排序，不做向量检索（本机 SQLite 暴力足够）；
 * - 墓碑软删除（deleted_at），90 天未使用自动降权，不物理删；
 * - 记忆归属 roommate_id（'all' 表示通用记忆），避免人格之间串味。
 *
 * 只负责存取与提示词拼装；写入时机由各路由决定。
 */
import { db } from '../db.ts';
import { uid, now } from '../utils.ts';

export type MemoryKind = 'preference' | 'fact' | 'event' | 'milestone' | 'correction' | 'observation';

export interface Memory {
  id: string;
  roommateId: string;
  kind: MemoryKind;
  summary: string;
  body: string;
  importance: number;
  createdAt: number;
  lastUsedAt: number;
}

interface MemoryRow {
  id: string;
  roommate_id: string;
  kind: string;
  summary: string;
  body: string;
  importance: number;
  created_at: number;
  last_used_at: number;
}

const DAY = 86_400_000;

function toMemory(row: MemoryRow): Memory {
  return {
    id: row.id,
    roommateId: row.roommate_id,
    kind: row.kind as MemoryKind,
    summary: row.summary,
    body: row.body,
    importance: row.importance,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

/** 新增一条记忆；同住客同摘要已存在则跳过，避免重复刷屏 */
/** 记忆变化时让情绪缓存失效，避免皮套表情滞后 30 秒 */
function invalidateMood(): void {
  void import('./mood.ts').then((mod) => mod.clearMoodCache()).catch(() => undefined);
}

export function addMemory(input: {
  roommateId?: string;
  kind?: MemoryKind;
  summary: string;
  body?: string;
  importance?: number;
}): Memory | null {
  const summary = input.summary.trim().slice(0, 60);
  if (!summary) return null;
  const roommateId = (input.roommateId ?? 'all').trim() || 'all';
  const body = (input.body ?? '').trim().slice(0, 500);
  const importance = Math.min(5, Math.max(1, Math.round(input.importance ?? 3)));
  const exists = db
    .prepare('SELECT id FROM memories WHERE roommate_id = ? AND summary = ? AND deleted_at IS NULL')
    .get(roommateId, summary);
  if (exists) return null;
  const row: MemoryRow = {
    id: uid('mem_'),
    roommate_id: roommateId,
    kind: input.kind ?? 'fact',
    summary,
    body,
    importance,
    created_at: now(),
    last_used_at: now(),
  };
  invalidateMood();
  db.prepare(
    `INSERT INTO memories (id, roommate_id, kind, summary, body, importance, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.roommate_id, row.kind, row.summary, row.body, row.importance, row.created_at, row.last_used_at);
  return toMemory(row);
}

/** 列出记忆（默认含通用记忆）；includeDeleted 供界面查看墓碑 */
export function listMemories(roommateId?: string, limit = 100, includeDeleted = false): Memory[] {
  const rows = db
    .prepare(
      `SELECT * FROM memories
       WHERE deleted_at IS NULL OR ? = 1
       ORDER BY importance DESC, last_used_at DESC LIMIT ?`,
    )
    .all(includeDeleted ? 1 : 0, Math.min(500, Math.max(1, limit))) as unknown as MemoryRow[];
  // 不传 roommateId = 返回全部；传了则包含「通用(all) + 该住客」
  return rows.filter((r) => !roommateId || r.roommate_id === 'all' || r.roommate_id === roommateId).map(toMemory);
}

/**
 * 取注入用的记忆：当前住客 + 通用，按重要性×新鲜度排序。
 * 新鲜度权重：90 天未使用降为 0.5，30 天内满权。
 */
export function recallMemories(roommateId: string, limit = 24): Memory[] {
  const rows = db
    .prepare('SELECT * FROM memories WHERE deleted_at IS NULL')
    .all() as unknown as MemoryRow[];
  const t = now();
  const scored = rows
    .filter((r) => !roommateId || r.roommate_id === 'all' || r.roommate_id === roommateId)
    .map((r) => {
      const age = Math.max(0, t - r.last_used_at) / DAY;
      const fresh = age <= 30 ? 1 : age >= 90 ? 0.5 : 1 - ((age - 30) / 60) * 0.5;
      return { row: r, score: r.importance * fresh };
    })
    .sort((a, b) => b.score - a.score || b.row.created_at - a.row.created_at)
    .slice(0, Math.min(24, Math.max(1, limit)))
    .map((x) => x.row);
  // 标记本次被取用
  const touch = db.prepare('UPDATE memories SET last_used_at = ? WHERE id = ?');
  for (const r of scored) touch.run(t, r.id);
  return scored.map(toMemory);
}

/** 墓碑软删除（不物理删，避免上下文断链） */
export function forgetMemory(id: string): boolean {
  invalidateMood();
  const res = db.prepare('UPDATE memories SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(now(), id);
  return res.changes > 0;
}

/**
 * 构造注入到 system 的记忆块：索引行全给，正文最多 2 条，总预算 ≤2500 token（约 6000 字）。
 * 模型可以据此判断要不要在回复里引用某段记忆。
 */
export function buildMemoryContext(roommateId: string): string {
  const items = recallMemories(roommateId, 24);
  if (!items.length) return '';
  const lines: string[] = ['【你记得的事】（按需引用，不要生硬罗列）'];
  items.forEach((m, i) => {
    lines.push(`${i + 1}. [${m.kind}] ${m.summary}`);
  });
  const withBody = items.filter((m) => m.body).slice(0, 2);
  if (withBody.length) {
    lines.push('【细节】');
    withBody.forEach((m) => lines.push(`- ${m.summary}：${m.body}`));
  }
  return lines.join('\n').slice(0, 6000);
}

/** 从一段用户文本里尝试抽取值得记的事实（简单规则，交给调用方决定是否 add） */
export function suggestMemoryFromText(text: string): { summary: string; body: string; kind: MemoryKind; importance: number } | null {
  const t = text.trim();
  if (t.length < 4 || t.length > 300) return null;
  if (/记住|别忘了|记一下|以后都/.test(t)) {
    return { summary: t.replace(/^(请|帮我)?(记住|别忘了|记一下)[:：]?\s*/, '').slice(0, 60), body: t, kind: 'fact', importance: 5 };
  }
  if (/我喜欢|我讨厌|我偏好|我不喜欢/.test(t)) {
    return { summary: `偏好：${t.slice(0, 50)}`, body: t, kind: 'preference', importance: 4 };
  }
  if (/我叫|我是.*(职业|做)/.test(t)) {
    return { summary: t.slice(0, 60), body: t, kind: 'fact', importance: 4 };
  }
  return null;
}

/* ------------------------------------------------------------------ 增强（2026-11-29 追加，不改变上面已有行为） */

/**
 * 关键词相关性检索：在原有「重要度×新鲜度」基础上叠加「当前这句话的关键词命中」。
 * 中文按 2 字滑窗切词（不引分词库），英文按单词；池子取最近 500 条，10^4 量级毫秒级完成。
 */
export function searchMemories(roommateId: string | undefined, query: string, limit = 8): Memory[] {
  const rows = db.prepare('SELECT * FROM memories WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 500').all() as unknown as MemoryRow[];
  const flat = String(query ?? '')
    .toLowerCase()
    .replace(/[\s，。！？、,.!?"'（）()\[\]{}<>《》~`]+/g, ' ')
    .trim();
  const keys = new Set<string>();
  for (const word of flat.split(/\s+/)) {
    if (!word) continue;
    if (/^[a-z0-9_-]{2,}$/.test(word)) keys.add(word);
    else if (word.length >= 2) for (let i = 0; i + 2 <= word.length; i += 1) keys.add(word.slice(i, i + 2));
  }
  const needle = [...keys].slice(0, 24);
  const t0 = now();
  const scored = rows
    .filter((r) => r.roommate_id === 'all' || r.roommate_id === roommateId)
    .map((r) => {
      const haystack = `${r.summary} ${r.body}`.toLowerCase();
      const hits = needle.reduce((sum, key) => (haystack.includes(key) ? sum + 1 : sum), 0);
      const ageDays = Math.max(0, t0 - r.last_used_at) / DAY;
      const fresh = ageDays <= 30 ? 1 : ageDays >= 90 ? 0.5 : 1 - ((ageDays - 30) / 60) * 0.5;
      return { row: r, hits, score: hits * 2 + r.importance * fresh };
    });
  const withHits = scored.filter((item) => item.hits > 0);
  const chosen = (withHits.length ? withHits : scored).sort((a, b) => b.score - a.score).slice(0, Math.min(30, Math.max(1, limit)));
  return chosen.map((item) => item.row).map(toMemory);
}

/** 标记记忆被使用过（用于新鲜度衰减） */
export function touchMemories(ids: string[]): void {
  const at = now();
  const stmt = db.prepare('UPDATE memories SET last_used_at = ? WHERE id = ?');
  for (const id of ids.slice(0, 32)) {
    try {
      stmt.run(at, id);
    } catch {
      /* ignore */
    }
  }
}

/**
 * 按当前对话检索并拼装记忆块（比 buildMemoryContext 更聚焦）：
 * - 索引行最多 maxSummaries 条，正文最多 2 条；
 * - 总字符预算 budgetChars（默认 1200 字，约 800 tokens）。
 */
export function buildMemoryBlock(
  roommateId: string,
  query = '',
  options: { maxSummaries?: number; budgetChars?: number } = {},
): { text: string; used: Memory[] } {
  const maxSummaries = Math.min(40, Math.max(1, Math.round(options.maxSummaries ?? 16)));
  const budget = Math.min(4000, Math.max(200, Math.round(options.budgetChars ?? 1200)));
  const found = searchMemories(roommateId, query, maxSummaries);
  if (!found.length) return { text: '', used: [] };
  const lines: string[] = [];
  const used: Memory[] = [];
  let chars = 0;
  for (const memory of found) {
    const line = `- [${memory.kind}] ${memory.summary}`;
    if (chars + line.length > budget) break;
    lines.push(line);
    chars += line.length;
    used.push(memory);
  }
  for (const memory of found.slice(0, 2).filter((item) => item.body)) {
    const detail = `  · 详情：${memory.body.slice(0, 200)}`;
    if (chars + detail.length > budget) break;
    lines.push(detail);
    chars += detail.length;
  }
  return { text: lines.join('\n'), used };
}

export interface MemoryCandidate {
  summary: string;
  body: string;
  kind: MemoryKind;
  importance: number;
}

/** 从一句话里抽取候选（保守规则，宁可漏记不要记垃圾） */
export function extractCandidates(userText: string): MemoryCandidate[] {
  const text = String(userText ?? '').replace(/\s+/g, ' ').trim();
  if (text.length < 4 || text.length > 500) return [];
  const out: MemoryCandidate[] = [];
  const push = (summary: string, kind: MemoryKind, importance: number) => {
    const clean = summary.replace(/\s+/g, ' ').trim().slice(0, 60);
    if (clean.length >= 3) out.push({ summary: clean, body: text.slice(0, 500), kind, importance });
  };
  const explicit = text.match(/(?:记住|记一下|别忘(?:了)?|请记得)[:：]?\s*([^。！？!?\n]{2,50})/);
  if (explicit) push(explicit[1], 'fact', 5);
  const like = text.match(/我(?:很|最|特别)?(?:喜欢|爱喝|爱吃|爱听|爱看)([^。！？!?\n]{1,30})/);
  if (like) push(`偏好：喜欢${like[1].trim()}`, 'preference', 4);
  const hate = text.match(/我(?:很|最|特别)?(?:不喜欢|讨厌|受不了)([^。！？!?\n]{1,30})/);
  if (hate) push(`偏好：不喜欢${hate[1].trim()}`, 'preference', 4);
  const name = text.match(/(?:我)?(?:叫|的名字是)([^\s，。！？!?、]{1,12})/);
  if (name) push(`主人自称「${name[1].trim()}」`, 'fact', 5);
  const date = text.match(/(\d{1,2}月\d{1,2}[日号]|生日是[^。！？!?\n]{1,20})/);
  if (date) push(`重要日期：${date[1].trim()}`, 'event', 4);
  const plan = text.match(/(?:明天|下周|以后|每天|今晚)([^。！？!?\n]{2,40})/);
  if (plan) push(`约定：${plan[0].trim()}`, 'milestone', 3);
  const correction = text.match(/(?:不是|纠正一下)[^。！？!?\n]{2,40}(?:是|应该是)([^。！？!?\n]{2,40})/);
  if (correction) push(`纠正：${correction[1].trim()}`, 'correction', 5);
  const seen = new Set<string>();
  return out.filter((item) => (seen.has(item.summary) ? false : (seen.add(item.summary), true))).slice(0, 4);
}

/** 抽取并写入高置信候选（importance ≥ 4），返回真正写入的条目 */
export function autoRemember(roommateId: string, userText: string): Memory[] {
  const saved: Memory[] = [];
  for (const candidate of extractCandidates(userText).filter((item) => item.importance >= 4)) {
    const memory = addMemory({ roommateId, summary: candidate.summary, body: candidate.body, kind: candidate.kind, importance: candidate.importance });
    if (memory) saved.push(memory);
  }
  return saved;
}

/** 恢复一条被软删除的记忆 */
export function restoreMemory(id: string): boolean {
  invalidateMood();
  const res = db.prepare('UPDATE memories SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL').run(id);
  return res.changes > 0;
}

/** 统计：总数 / 有效数 / 按类型 */
export function memoryStats(): { total: number; active: number; byKind: Record<string, number> } {
  const totalRow = db.prepare('SELECT COUNT(*) AS c FROM memories').get() as { c?: number };
  const activeRow = db.prepare('SELECT COUNT(*) AS c FROM memories WHERE deleted_at IS NULL').get() as { c?: number };
  const kindRows = db.prepare('SELECT kind, COUNT(*) AS c FROM memories WHERE deleted_at IS NULL GROUP BY kind').all() as unknown as Array<{ kind: string; c: number }>;
  const byKind: Record<string, number> = {};
  for (const row of kindRows) byKind[row.kind] = Number(row.c ?? 0);
  return { total: Number(totalRow?.c ?? 0), active: Number(activeRow?.c ?? 0), byKind };
}

/* ------------------------------------------------------------------ 去重与合并（2026-11-29 追加） */

/** 按 id 读一条（未删除），供合并后回读 */
function getMemoryById(id: string): Memory | null {
  const row = db.prepare('SELECT * FROM memories WHERE id = ? AND deleted_at IS NULL').get(id) as unknown as MemoryRow | undefined;
  return row ? toMemory(row) : null;
}

/** 把文本切成用于相似度比较的 2 字片段（中文）+ 英文单词 */
const STOP_BIGRAMS = ['主人', '喜欢', '爱喝', '爱吃', '爱听', '爱看', '特别', '非常', '觉得', '记得'];

function shingles(text: string): Set<string> {
  let flat = String(text ?? '')
    .toLowerCase()
    .replace(/[\s，。！？、,.!?"'（）()\[\]{}<>《》~:：;；]+/g, ' ')
    .trim();
  for (const stop of STOP_BIGRAMS) flat = flat.split(stop).join(' ');
  const out = new Set<string>();
  for (const word of flat.split(/\s+/)) {
    if (!word) continue;
    if (/^[a-z0-9_-]{2,}$/.test(word)) out.add(word);
    else if (word.length >= 2) for (let i = 0; i + 2 <= word.length; i += 1) out.add(word.slice(i, i + 2));
  }
  return out;
}

/** Jaccard 相似度（0–1） */
export function similarity(left: string, right: string): number {
  const a = shingles(left);
  const b = shingles(right);
  if (!a.size || !b.size) return 0;
  let overlap = 0;
  for (const key of a) if (b.has(key)) overlap += 1;
  // 包含度：短句被长句覆盖的比例（中文摘要长度差异大，Jaccard 会把相似项算得过低）
  return overlap / Math.min(a.size, b.size);
}

export interface DuplicateGroup {
  /** 相似度（最高的那一对） */
  score: number;
  /** 建议保留的那条（重要度最高、最早创建） */
  primaryId: string;
  items: Memory[];
}

/**
 * 找出疑似重复的记忆组（同住客 + 相似度 ≥ 阈值，默认 0.55）。
 * 只在最近 300 条里找，避免大库全量 O(n²)。
 */
export function findDuplicateGroups(roommateId = 'all', threshold = 0.4, limit = 20): DuplicateGroup[] {
  const rows = db
    .prepare("SELECT * FROM memories WHERE deleted_at IS NULL AND (roommate_id = 'all' OR roommate_id = ?) ORDER BY created_at DESC LIMIT 300")
    .all(roommateId) as unknown as MemoryRow[];
  const memories = rows.map(toMemory);
  const used = new Set<string>();
  const groups: DuplicateGroup[] = [];
  for (let i = 0; i < memories.length; i += 1) {
    if (used.has(memories[i].id)) continue;
    const group = [memories[i]];
    let best = 0;
    for (let j = i + 1; j < memories.length; j += 1) {
      if (used.has(memories[j].id)) continue;
      const kindA = memories[i].kind;
      const kindB = memories[j].kind;
      const compatible = kindA === kindB || ([kindA, kindB].every((kind) => kind === 'preference' || kind === 'fact'));
      if (!compatible) continue;
      const score = similarity(`${memories[i].summary} ${memories[i].body}`, `${memories[j].summary} ${memories[j].body}`);
      if (score >= threshold) {
        group.push(memories[j]);
        best = Math.max(best, score);
      }
    }
    if (group.length > 1) {
      for (const item of group) used.add(item.id);
      const sorted = [...group].sort((a, b) => b.importance - a.importance || a.createdAt - b.createdAt);
      groups.push({ score: Math.round(best * 100) / 100, primaryId: sorted[0].id, items: sorted });
    }
  }
  return groups.sort((a, b) => b.score - a.score).slice(0, Math.min(50, Math.max(1, limit)));
}

/**
 * 合并多条记忆：保留 primary（默认重要度最高/最早创建），
 * 正文去重拼接（≤500 字），重要度取最大，创建时间取最早，其余软删除。
 */
export function mergeMemories(ids: string[], primaryId?: string): { primary: Memory; mergedCount: number } | null {
  const unique = [...new Set(ids)].filter(Boolean).slice(0, 20);
  if (unique.length < 2) return null;
  const rows = unique
    .map((id) => db.prepare('SELECT * FROM memories WHERE id = ? AND deleted_at IS NULL').get(id) as unknown as MemoryRow | undefined)
    .filter((row): row is MemoryRow => Boolean(row));
  if (rows.length < 2) return null;
  const memories = rows.map(toMemory);
  const primary =
    (primaryId ? memories.find((item) => item.id === primaryId) : undefined) ??
    [...memories].sort((a, b) => b.importance - a.importance || a.createdAt - b.createdAt)[0];

  // 正文：按句子去重拼接
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const item of memories) {
    for (const piece of `${item.body || item.summary}`.split(/[。；;\n]/)) {
      const sentence = piece.trim();
      if (!sentence || seen.has(sentence)) continue;
      seen.add(sentence);
      parts.push(sentence);
    }
  }
  const body = parts.join('。').slice(0, 500);
  const importance = Math.max(...memories.map((item) => item.importance));
  const createdAt = Math.min(...memories.map((item) => item.createdAt));

  db.prepare('UPDATE memories SET body = ?, importance = ?, created_at = ?, last_used_at = ? WHERE id = ?').run(
    body,
    importance,
    createdAt,
    now(),
    primary.id,
  );
  const stmt = db.prepare('UPDATE memories SET deleted_at = ? WHERE id = ?');
  for (const item of memories) {
    if (item.id !== primary.id) stmt.run(now(), item.id);
  }
  invalidateMoodForMerge();
  const updated = getMemoryById(primary.id);
  return updated ? { primary: updated, mergedCount: memories.length - 1 } : null;
}

function invalidateMoodForMerge(): void {
  void import('./mood.ts').then((mod) => mod.clearMoodCache()).catch(() => undefined);
}
