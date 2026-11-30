import { db } from '../db.ts';
import { fastChat } from './fastChat.ts';
import { now, uid } from '../utils.ts';

/**
 * 文本游戏 · 剧情记忆与推理陪伴
 *
 * 目标：把文字游戏（AVG/Galgame/文字冒险）的剧情文本变成**可回忆、可推理、可讨论**的记忆：
 *  - ingest：OCR/粘贴进来的剧情文本 → 去重入队
 *  - summarize：攒够一批 → 本地小模型抽取「事件/角色/章节/摘要」写入长期记忆
 *  - chat：陪你聊剧情、提猜想（有上下文、不剧透、记得之前猜过什么）
 *
 * 设计参考：Shinsekai（屏幕 OCR + 长期记忆）、dsh-game-pet（结构化抽取后再出话）。
 * 全部本地：OCR=RapidOCR，理解=Ollama qwen2.5:1.5b，无云端。
 */

interface EventRow {
  id: string;
  session_id: string;
  at: number;
  kind: string;
  text: string;
  summary: string;
  importance: number;
}

export interface StoryState {
  ok: boolean;
  game: string;
  chapter: string;
  summary: string;
  pendingLines: number;
  events: number;
  characters: Array<{ name: string; notes: string }>;
  guesses: string[];
  recent: Array<{ at: number; summary: string; importance: number }>;
}

let tablesReady = false;

function ensureTables(): void {
  if (tablesReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS story_sessions (
      id TEXT PRIMARY KEY,
      game TEXT NOT NULL,
      chapter TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      started_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS story_events (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      importance INTEGER NOT NULL DEFAULT 3
    );
    CREATE TABLE IF NOT EXISTS story_characters (
      session_id TEXT NOT NULL,
      name TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, name)
    );
  `);
  tablesReady = true;
}

function latestSession(game: string): { id: string; game: string; chapter: string; summary: string } {
  // 按游戏名分档：不同作品各自一份剧情记忆（同一作品继续用同一存档）
  const row = db.prepare('SELECT * FROM story_sessions WHERE game = ? ORDER BY updated_at DESC LIMIT 1').get(game) as
    | { id: string; game: string; chapter: string; summary: string }
    | undefined;
  if (row) return row;
  const id = uid('story_');
  db.prepare('INSERT INTO story_sessions (id, game, chapter, summary, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    game,
    '',
    '',
    now(),
    now(),
  );
  return { id, game, chapter: '', summary: '' };
}

function touch(sessionId: string): void {
  db.prepare('UPDATE story_sessions SET updated_at = ? WHERE id = ?').run(now(), sessionId);
}

/** 清洗 OCR 文本：去掉 HUD 噪声、合并断行 */
export function cleanStoryText(raw: string): string {
  const lines = raw
    .replace(/\r/g, '')
    .split('\n')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 4)
    .filter((s) => !/^(FPS|PING|CPU|GPU|Version|v\d+\.|难度|自动|存档|读档|设置|继续|返回)$/i.test(s))
    .filter((s) => !/^\d{1,3}:\d{2}$/.test(s));
  // 整屏 OCR 会混入大量 UI 文字：只保留"像剧情/对话"的行
  const dialogueLike = (s: string): boolean => {
    if (/^(Lv\.|FPS|PING|排位|胜率|战绩|商城|赛事|仓库|成就|回合|击败|段位)/.test(s)) return false;
    const hasSentence = /[。！？…」』”]|「|『/.test(s);
    const hasNoise = /^[\d\s.%:：+\-\/]+$/.test(s);
    return !hasNoise && (s.length >= 8 || hasSentence);
  };
  return Array.from(new Set(lines)).filter(dialogueLike).join('\n');
}

/** 入队一段剧情文本，返回新增行数（自动去重） */
export function ingestStoryText(text: string, game = '文本游戏'): { sessionId: string; added: number; total: number } {
  ensureTables();
  const session = latestSession(game);
  const cleaned = cleanStoryText(text);
  if (!cleaned) return { sessionId: session.id, added: 0, total: countEvents(session.id) };
  const recent = db
    .prepare("SELECT text FROM story_events WHERE session_id = ? AND kind = 'line' ORDER BY at DESC LIMIT 80")
    .all(session.id) as Array<{ text: string }>;
  const seen = new Set(recent.map((r) => r.text));
  const lines = cleaned.split('\n').filter((s) => !seen.has(s));
  const stmt = db.prepare('INSERT INTO story_events (id, session_id, at, kind, text, summary, importance) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const line of lines) stmt.run(uid('evt_'), session.id, now(), 'line', line, '', 2);
  touch(session.id);
  return { sessionId: session.id, added: lines.length, total: countEvents(session.id) };
}

function countEvents(sessionId: string): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM story_events WHERE session_id = ?').get(sessionId) as { n: number };
  return Number(row?.n ?? 0);
}

function pendingLines(sessionId: string): Array<EventRow> {
  return db
    .prepare("SELECT * FROM story_events WHERE session_id = ? AND kind = 'line' ORDER BY at ASC LIMIT 40")
    .all(sessionId) as unknown as EventRow[];
}

const SUMMARY_PROMPT = `你是剧情记录员（不是编剧）。玩家刚玩了一段文字游戏，下面是新出现的剧情文本。请抽取成 JSON（只输出 JSON）：
{
  "chapter": "当前章节名（原文有就用原文，如 序章/第一章；不确定就空字符串）",
  "events": [{"summary": "**只写原文明确发生的事**（≤30字，不推断、不脑补）", "importance": 1-5, "characters": ["涉及角色名"]}],
  "summary": "把目前剧情压缩成 120 字以内的**客观回顾**（只写文中明确出现的信息，禁止编造死因/身份/动机）",
  "characters": [{"name": "角色名", "notes": "原文明确给出的设定（如：她哥哥的遗物）；没写就留空"}],
  "guesses": ["基于原文留白提出的**疑问句**（如：怀表为何停在七点零三分？），≤2条，可空"]
}
硬性要求：事件与摘要里不允许出现原文没有的推断（谁死没死、谁是谁）——推断只能放在 guesses 里。`;

interface SummaryPayload {
  chapter?: string;
  events?: Array<{ summary?: string; importance?: number; characters?: string[] }>;
  summary?: string;
  characters?: Array<{ name?: string; notes?: string }>;
  guesses?: string[];
}

/** 攒够一批后，用本地小模型抽取事件/角色/摘要 */
export async function summarizePending(sessionId: string, minLines = 8): Promise<{ summarized: boolean; highlight: string | null }> {
  ensureTables();
  const session = db.prepare('SELECT * FROM story_sessions WHERE id = ?').get(sessionId) as
    | { id: string; game: string; chapter: string; summary: string }
    | undefined;
  if (!session) return { summarized: false, highlight: null };
  const lines = pendingLines(sessionId);
  if (lines.length < minLines) return { summarized: false, highlight: null };

  const payloadText = lines.map((l) => l.text).join('\n').slice(0, 3000);
  const context = session.summary ? `已有回顾：${session.summary}\n` : '';
  const res = await fastChat(SUMMARY_PROMPT, `${context}新剧情：\n${payloadText}`, { maxTokens: 420, timeoutMs: 30_000, temperature: 0.25 });
  let payload: SummaryPayload | null = null;
  if (res.ok) {
    const start = res.text.indexOf('{');
    const end = res.text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        payload = JSON.parse(res.text.slice(start, end + 1)) as SummaryPayload;
      } catch {
        payload = null;
      }
    }
  }

  const nowAt = now();
  let highlight: string | null = null;
  const insertEvent = db.prepare('INSERT INTO story_events (id, session_id, at, kind, text, summary, importance) VALUES (?, ?, ?, ?, ?, ?, ?)');
  if (payload?.events?.length) {
    const sourceChars = new Set(payloadText.replace(/\s+/g, '').split(''));
    const grounded = (text: string) => {
      // 事件摘要必须和原文有足够字重叠，否则视为幻觉丢弃
      const own = text.replace(/\s+/g, '').split('');
      const hit = own.filter((ch) => sourceChars.has(ch)).length;
      return own.length > 0 && hit / own.length >= 0.5;
    };
    for (const ev of payload.events.slice(0, 12)) {
      const summary = String(ev.summary ?? '').trim();
      if (!summary || !grounded(summary)) continue;
      insertEvent.run(uid('evt_'), sessionId, nowAt, 'event', '', summary.slice(0, 80), Math.max(1, Math.min(5, Number(ev.importance ?? 3))));
    }
    const top = payload.events
      .slice()
      .sort((a, b) => Number(b.importance ?? 3) - Number(a.importance ?? 3))[0];
    if (top?.summary) highlight = String(top.summary).slice(0, 60);
  } else {
    // 模型失败也要记一条，避免剧情记忆断档
    insertEvent.run(uid('evt_'), sessionId, nowAt, 'event', '', lines[lines.length - 1].text.slice(0, 60), 2);
  }

  const fresh = String(payload?.summary ?? '').trim();
  const oldSummary = String(session.summary ?? '').trim();
  // 防覆盖：模型偶尔只写"最近一段"，明显短于旧摘要时保留旧内容再拼新内容（上限 2000 字）
  const mergedSummary =
    fresh && oldSummary && fresh.length < oldSummary.length * 0.6
      ? `${oldSummary}｜${fresh}`
      : fresh || oldSummary || lines[lines.length - 1].text.slice(0, 120);
  const summary = mergedSummary.slice(0, 2000);
  db.prepare('UPDATE story_sessions SET summary = ?, chapter = ?, updated_at = ? WHERE id = ?').run(
    summary.slice(0, 2000),
    String(payload?.chapter ?? session.chapter ?? '').slice(0, 60),
    nowAt,
    sessionId,
  );

  for (const ch of payload?.characters ?? []) {
    const name = String(ch.name ?? '').trim().slice(0, 40);
    const notes = String(ch.notes ?? '').trim().slice(0, 200);
    if (!name) continue;
    db.prepare(
      'INSERT INTO story_characters (session_id, name, notes, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id, name) DO UPDATE SET notes = excluded.notes, updated_at = excluded.updated_at',
    ).run(sessionId, name, notes, nowAt);
  }

  const GUESS_JUNK = /^(值得猜的点|猜想|无|暂无|没有|空|猜测点)$/;
  for (const raw of payload?.guesses ?? []) {
    const guess = String(raw ?? '')
      .replace(/^(值得猜的点|猜想|猜测点|可猜的点)[:：]?\s*/,'')
      .trim()
      .slice(0, 120);
    if (!guess || GUESS_JUNK.test(guess) || guess.length < 6) continue;
    insertEvent.run(uid('evt_'), sessionId, nowAt, 'guess', '', guess, 3);
  }

  // 已归纳的行标记为 consumed（保留原文可回溯）
  const ids = lines.map((l) => l.id);
  const upd = db.prepare("UPDATE story_events SET kind = 'consumed' WHERE id = ?");
  for (const id of ids) upd.run(id);

  return { summarized: true, highlight };
}

export function storyState(game?: string): StoryState {
  ensureTables();
  // 不传 game 时展示「最近更新的存档」，避免明明有剧情却显示空
  const session = game
    ? latestSession(game)
    : ((db.prepare('SELECT * FROM story_sessions ORDER BY updated_at DESC LIMIT 1').get() as
        | { id: string; game: string; chapter: string; summary: string }
        | undefined) ?? latestSession('文本游戏'));
  const pending = (db.prepare("SELECT COUNT(*) AS n FROM story_events WHERE session_id = ? AND kind = 'line'").get(session.id) as { n: number }).n;
  const events = (db.prepare("SELECT COUNT(*) AS n FROM story_events WHERE session_id = ? AND kind = 'event'").get(session.id) as { n: number }).n;
  const characters = db.prepare('SELECT name, notes FROM story_characters WHERE session_id = ? ORDER BY updated_at DESC LIMIT 20').all(session.id) as Array<{ name: string; notes: string }>;
  const guesses = (db.prepare("SELECT summary FROM story_events WHERE session_id = ? AND kind = 'guess' ORDER BY at DESC LIMIT 10").all(session.id) as Array<{ summary: string }>).map((r) => r.summary);
  const recent = db
    .prepare("SELECT at, summary, importance FROM story_events WHERE session_id = ? AND kind = 'event' ORDER BY at DESC LIMIT 12")
    .all(session.id) as Array<{ at: number; summary: string; importance: number }>;
  return {
    ok: true,
    game: session.game,
    chapter: session.chapter,
    summary: session.summary,
    pendingLines: Number(pending ?? 0),
    events: Number(events ?? 0),
    characters,
    guesses,
    recent,
  };
}

/** 剧情上下文（给聊天用）：摘要 + 最近事件 + 角色 + 未解猜想 */
export function storyContext(sessionId?: string): string {
  ensureTables();
  const session = sessionId
    ? (db.prepare('SELECT * FROM story_sessions WHERE id = ?').get(sessionId) as { id: string; chapter: string; summary: string; game: string })
    : latestSession('文本游戏');
  const chars = db.prepare('SELECT name, notes FROM story_characters WHERE session_id = ? ORDER BY updated_at DESC LIMIT 12').all(session.id) as Array<{ name: string; notes: string }>;
  const events = db
    .prepare("SELECT summary FROM story_events WHERE session_id = ? AND kind = 'event' ORDER BY at DESC LIMIT 15")
    .all(session.id) as Array<{ summary: string }>;
  const guesses = db
    .prepare("SELECT summary FROM story_events WHERE session_id = ? AND kind = 'guess' ORDER BY at DESC LIMIT 6")
    .all(session.id) as Array<{ summary: string }>;
  const parts = [`作品：${session.game}`, `章节：${session.chapter || '未知'}`, `当前回顾：${session.summary || '（还没有剧情记录）'}`];
  if (chars.length) parts.push(`角色：${chars.map((c) => `${c.name}（${c.notes || '暂无备注'}）`).join('；')}`);
  if (events.length) parts.push(`最近剧情：${events.map((e) => e.summary).reverse().join('；')}`);
  if (guesses.length) parts.push(`之前猜过的点：${guesses.map((g) => g.summary).join('；')}`);
  return parts.join('\n');
}

/** 陪你聊剧情：可推理、可提猜想，不剧透（只依据已记录内容） */
export async function storyChat(message: string): Promise<{ ok: boolean; reply: string; savedGuess: boolean; ms: number }> {
  ensureTables();
  // 用「最近更新的存档」：不管作品叫什么名，都接着玩家刚在玩的那份剧情记忆聊
  const session =
    (db.prepare('SELECT * FROM story_sessions ORDER BY updated_at DESC LIMIT 1').get() as
      | { id: string; game: string; chapter: string; summary: string }
      | undefined) ?? latestSession('文本游戏');
  const context = storyContext(session.id);
  const system = [
    '你陪玩家看文字游戏剧情，像朋友一样讨论。',
    '规则：1) 只依据下面记录的剧情，不要编造没发生的事（不剧透）；2) 可以推理人物动机、埋的伏笔、下一步会发生什么；3) 玩家提出猜想时，先回应想法（赞同/存疑/补充），再说你自己怎么猜；4) 口语化、简短（≤80字），别写成分析报告。',
    context,
  ].join('\n');
  const res = await fastChat(system, message, { maxTokens: 180, timeoutMs: 20_000 });
  const guessLike = /猜|觉得|是不是|应该|会不会|怀疑|伏笔/.test(message);
  if (guessLike) {
    db.prepare('INSERT INTO story_events (id, session_id, at, kind, text, summary, importance) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      uid('evt_'),
      session.id,
      now(),
      'guess',
      message.slice(0, 200),
      message.slice(0, 120),
      3,
    );
    touch(session.id);
  }
  const reply = (res.text || '这段我还没看明白，你再给我点线索？').replace(/\s+/g, ' ').trim();
  const clipped = reply.length > 100 ? `${reply.slice(0, 100)}…` : reply;
  return { ok: res.ok, reply: clipped, savedGuess: guessLike, ms: res.ms };
}

export function resetStory(game?: string): { ok: boolean } {
  ensureTables();
  if (game) {
    const session = latestSession(game);
    db.prepare('DELETE FROM story_events WHERE session_id = ?').run(session.id);
    db.prepare('DELETE FROM story_characters WHERE session_id = ?').run(session.id);
    db.prepare("UPDATE story_sessions SET summary = '', chapter = '', updated_at = ? WHERE id = ?").run(now(), session.id);
    return { ok: true };
  }
  // 不带 game：清空全部剧情记忆（验收/重开用）
  db.prepare('DELETE FROM story_events').run();
  db.prepare('DELETE FROM story_characters').run();
  db.prepare("UPDATE story_sessions SET summary = '', chapter = '', updated_at = ?").run(now());
  return { ok: true };
}
