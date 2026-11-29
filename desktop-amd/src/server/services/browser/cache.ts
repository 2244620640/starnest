import fs from 'node:fs';
import { db } from '../../db.ts';
import { json, now, safeJson } from '../../utils.ts';
import { resolveRefPath } from './config.ts';
import type { AgentSource } from '../../../shared/types.ts';
import type { ParsedInstruction } from './prompt.ts';

/**
 * 联网创作 Agent 的「来源 + 参考图」缓存（kv 表 `agent.cache`）。
 *
 * 目的：同一个游戏 + 角色在 24 小时内再次生成时，跳过搜索/浏览器/参考图下载，
 * 直接复用上次的来源与参考图（参考图文件仍在 data/browser/refs，复用前会校验存在）。
 * 命中会写进 step detail / log / result.cache，便于前端与日志排查。
 */

export const AGENT_CACHE_KEY = 'agent.cache';
export const AGENT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export interface AgentCacheEntry {
  key: string;
  game?: string;
  character?: string;
  /** 写入时间（ms） */
  at: number;
  sources: AgentSource[];
  /** 参考图 URL（/api/agent/refs/<file>） */
  references: string[];
  /** 角色设定摘录（≤4000 字），复用时给提示词模型 */
  excerpt?: string;
}

interface CacheStore {
  entries: Record<string, AgentCacheEntry>;
}

function normalizeToken(value: string | undefined): string {
  return (value ?? '')
    .replace(/[《》「」【】"'“”‘’\s]/g, '')
    .replace(/[：:]/g, '')
    .toLowerCase()
    .slice(0, 80);
}

/** 缓存 key：游戏 + 角色（都为空时不缓存） */
export function makeAgentCacheKey(parsed: ParsedInstruction | null | undefined): string | null {
  if (!parsed) return null;
  const game = normalizeToken(parsed.game);
  const character = normalizeToken(parsed.character);
  if (!game && !character) return null;
  return `${game}|${character}`;
}

function readStore(): CacheStore {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(AGENT_CACHE_KEY) as
    | { value: string }
    | undefined;
  if (!row) return { entries: {} };
  const store = safeJson<CacheStore>(row.value, { entries: {} });
  if (!store || typeof store !== 'object' || !store.entries || typeof store.entries !== 'object') {
    return { entries: {} };
  }
  return store;
}

function writeStore(store: CacheStore): void {
  const keys = Object.keys(store.entries);
  if (keys.length > 50) {
    // 按写入时间保留最近 50 条，避免 kv 无限增长
    const keep = keys
      .map((key) => store.entries[key])
      .filter(Boolean)
      .sort((a, b) => b.at - a.at)
      .slice(0, 50);
    const entries: Record<string, AgentCacheEntry> = {};
    for (const entry of keep) entries[entry.key] = entry;
    store = { entries };
  }
  db.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(AGENT_CACHE_KEY, json(store), now());
}

/** 清理过期条目（读取时顺带执行） */
function prune(store: CacheStore): boolean {
  const cutoff = now() - AGENT_CACHE_TTL_MS;
  let changed = false;
  for (const [key, entry] of Object.entries(store.entries)) {
    if (!entry || typeof entry.at !== 'number' || entry.at < cutoff) {
      delete store.entries[key];
      changed = true;
    }
  }
  return changed;
}

/** 读取命中条目：校验参考图文件仍然存在；失效条目会被删除 */
export function loadAgentCache(parsed: ParsedInstruction | null | undefined): AgentCacheEntry | null {
  const key = makeAgentCacheKey(parsed);
  if (!key) return null;
  try {
    const store = readStore();
    const pruned = prune(store);
    const entry = store.entries[key];
    if (!entry || !Array.isArray(entry.sources) || !entry.sources.length) {
      if (pruned) writeStore(store);
      return null;
    }
    if (now() - entry.at > AGENT_CACHE_TTL_MS) {
      delete store.entries[key];
      writeStore(store);
      return null;
    }
    const validRefs = (entry.references ?? []).filter((url) => {
      const file = resolveRefPath(url);
      if (!file) return false;
      try {
        return fs.existsSync(file) && fs.statSync(file).size > 0;
      } catch {
        return false;
      }
    });
    if ((entry.references ?? []).length && !validRefs.length && (entry.sources ?? []).length) {
      // 参考图被清理 / 删除：视为失效，重新抓取
      delete store.entries[key];
      writeStore(store);
      return null;
    }
    if (pruned) writeStore(store);
    return { ...entry, references: validRefs };
  } catch {
    return null;
  }
}

/** 写入缓存（成功后调用；references 存对外 URL） */
export function saveAgentCache(
  parsed: ParsedInstruction | null | undefined,
  data: { sources: AgentSource[]; references: string[]; excerpt?: string },
): AgentCacheEntry | null {
  const key = makeAgentCacheKey(parsed);
  if (!key) return null;
  if (!data.sources?.length && !data.references?.length) return null;
  try {
    const store = readStore();
    prune(store);
    const entry: AgentCacheEntry = {
      key,
      game: parsed?.game,
      character: parsed?.character,
      at: now(),
      sources: (data.sources ?? []).slice(0, 8).map((source) => ({
        title: source.title,
        url: source.url,
        ...(source.site ? { site: source.site } : {}),
      })),
      references: (data.references ?? []).slice(0, 8),
      excerpt: (data.excerpt ?? '').slice(0, 4000) || undefined,
    };
    store.entries[key] = entry;
    writeStore(store);
    return entry;
  } catch {
    return null;
  }
}

/** 清空缓存（测试 / 设置页「清缓存」可用；当前只有 smoke 使用） */
export function clearAgentCache(): void {
  try {
    db.prepare('DELETE FROM kv WHERE key = ?').run(AGENT_CACHE_KEY);
  } catch {
    /* ignore */
  }
}

/** 缓存条目数（诊断用） */
export function agentCacheCount(): number {
  try {
    const store = readStore();
    prune(store);
    return Object.keys(store.entries).length;
  } catch {
    return 0;
  }
}
