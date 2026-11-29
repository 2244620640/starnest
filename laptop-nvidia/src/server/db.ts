import { DatabaseSync } from 'node:sqlite';
import { ensureDirs, PATHS } from './env.ts';
import { now, safeJson, json, sealSecret, unsealSecret } from './utils.ts';
import type { AppSettings, ProviderConfig } from '../shared/types.ts';

ensureDirs();

export const db = new DatabaseSync(PATHS.db);

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  preset_id TEXT,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  data TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model TEXT NOT NULL,
  persona_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  attachments TEXT,
  provider_id TEXT,
  model TEXT,
  persona_id TEXT,
  reasoning TEXT,
  usage TEXT,
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  meta TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS media_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt TEXT NOT NULL,
  negative TEXT,
  params TEXT,
  ref_images TEXT,
  status TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0,
  outputs TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_created ON media_jobs(created_at DESC);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  path TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS roommates (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dorm_tasks (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0,
  reset_at INTEGER NOT NULL,
  completed_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS activities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  meta TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activities_created ON activities(created_at DESC);

/* 长期记忆（AIRI 风格：索引行 + 正文 + 重要性 + 墓碑软删；不引向量） */
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  roommate_id TEXT NOT NULL DEFAULT 'all',
  kind TEXT NOT NULL DEFAULT 'fact',
  summary TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  importance INTEGER NOT NULL DEFAULT 3,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_memories_lookup ON memories(roommate_id, deleted_at, importance DESC, last_used_at DESC);
`);

/* ---------------------------------------------------------------- kv / settings */

export const DEFAULT_SETTINGS: AppSettings = {
  userName: '旅行者',
  userAvatar: '',
  userTitle: '',
  userBio: '',
  assistantTone: 'warm',
  theme: 'aurora',
  defaultChatProviderId: 'mock',
  defaultChatModel: 'nest-pro',
  defaultImageProviderId: 'mock',
  defaultImageModel: 'nest-pixel',
  defaultVideoProviderId: 'mock',
  defaultVideoModel: 'nest-motion',
  defaultDocProviderId: 'mock',
  defaultDocModel: 'nest-pro',
  petEnabled: true,
  petRoommateId: 'shenxue',
  petSize: 'm',
  petNameMode: 'model',
  petAlwaysOnTop: true,
  telemetry: false,
  onboarded: false,
};

export function getSetting<K extends keyof AppSettings>(key: K): AppSettings[K];
export function getSetting<K extends keyof AppSettings>(key: K): AppSettings[K] {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(`settings.${String(key)}`) as
    | { value: string }
    | undefined;
  if (!row) return DEFAULT_SETTINGS[key];
  return safeJson(row.value, DEFAULT_SETTINGS[key]) as AppSettings[K];
}

export function getSettings(): AppSettings {
  const rows = db.prepare("SELECT key, value FROM kv WHERE key LIKE 'settings.%'").all() as Array<{
    key: string;
    value: string;
  }>;
  const out: AppSettings = { ...DEFAULT_SETTINGS };
  for (const row of rows) {
    const key = row.key.replace('settings.', '') as keyof AppSettings;
    (out as unknown as Record<string, unknown>)[key] = safeJson(row.value, out[key]);
  }
  return out;
}

export function patchSettings(patch: Partial<AppSettings>): AppSettings {
  const stmt = db.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    stmt.run(`settings.${key}`, json(value), now());
  }
  return getSettings();
}

/* ---------------------------------------------------------------- providers */

interface ProviderRow {
  id: string;
  data: string;
  enabled: number;
  created_at: number;
  updated_at: number;
}

export function listProviders(): ProviderConfig[] {
  const rows = db.prepare('SELECT * FROM providers ORDER BY created_at ASC').all() as unknown as ProviderRow[];
  return rows.map((r) => {
    const data = safeJson<ProviderConfig>(r.data, {} as ProviderConfig);
    return {
      ...data,
      id: r.id,
      // 存储层是混淆后的密文，对外（服务内部）还原成明文，接口再脱敏
      apiKey: unsealSecret(data.apiKey ?? ''),
      enabled: r.enabled === 1,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  });
}

export function getProvider(id: string): ProviderConfig | undefined {
  return listProviders().find((p) => p.id === id);
}

export function upsertProvider(p: ProviderConfig): ProviderConfig {
  const ts = now();
  const stored = {
    ...p,
    // 落盘前做混淆，避免明文密钥出现在数据库文件与截图里
    apiKey: p.apiKey ? sealSecret(p.apiKey) : '',
    createdAt: p.createdAt ?? ts,
    updatedAt: ts,
  };
  db.prepare(
    `INSERT INTO providers (id, preset_id, kind, name, data, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       preset_id = excluded.preset_id, kind = excluded.kind, name = excluded.name,
       data = excluded.data, enabled = excluded.enabled, updated_at = excluded.updated_at`,
  ).run(
    stored.id,
    stored.presetId ?? null,
    stored.kind,
    stored.name,
    json(stored),
    stored.enabled ? 1 : 0,
    stored.createdAt!,
    ts,
  );
  return { ...p, createdAt: stored.createdAt, updatedAt: ts };
}

/** 把历史版本里明文存储的密钥迁移成混淆格式（幂等） */
function migrateProviderSecrets(): void {
  const rows = db.prepare('SELECT id, data FROM providers').all() as Array<{ id: string; data: string }>;
  const update = db.prepare('UPDATE providers SET data = ? WHERE id = ?');
  for (const row of rows) {
    const data = safeJson<ProviderConfig>(row.data, {} as ProviderConfig);
    if (!data.apiKey || data.apiKey.startsWith('v1:')) continue;
    update.run(json({ ...data, apiKey: sealSecret(data.apiKey) }), row.id);
  }
}

migrateProviderSecrets();

export function removeProvider(id: string): void {
  db.prepare('DELETE FROM providers WHERE id = ?').run(id);
}

/* ---------------------------------------------------------------- activities */

export function logActivity(kind: string, text: string, meta?: unknown): void {
  db.prepare('INSERT INTO activities (kind, text, meta, created_at) VALUES (?, ?, ?, ?)').run(
    kind,
    text,
    meta ? json(meta) : null,
    now(),
  );
  // 只保留最近 500 条
  db.prepare(
    'DELETE FROM activities WHERE id NOT IN (SELECT id FROM activities ORDER BY id DESC LIMIT 500)',
  ).run();
}

export function listActivities(limit = 20): Array<{ id: string; kind: string; text: string; at: number }> {
  const rows = db
    .prepare('SELECT id, kind, text, created_at FROM activities ORDER BY id DESC LIMIT ?')
    .all(limit) as Array<{ id: number; kind: string; text: string; created_at: number }>;
  return rows.map((r) => ({ id: String(r.id), kind: r.kind, text: r.text, at: r.created_at }));
}
