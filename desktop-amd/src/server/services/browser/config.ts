import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../../env.ts';
import { db } from '../../db.ts';
import { json, now, resolveInside, safeJson, safeName } from '../../utils.ts';
import type { AgentConfig } from '../../../shared/types.ts';

/**
 * 联网创作 Agent 的配置与落盘路径。
 *
 * - 配置持久化在 kv 表 `agent.config`（和 settings.* 并列，但属于 agent 自己的命名空间）。
 * - 参考图固定写到 `data/browser/refs/`，由 agent 路由用 `/api/agent/refs/<file>` 流式返回
 *   （index.ts 的静态目录不在 agent 写作用域内，所以不能注册 /data/browser 静态服务）。
 * - 浏览器 profile 写到 `data/browser/profiles/<id>/`，每次运行结束删除。
 */

export const AGENT_CONFIG_KEY = 'agent.config';

/** 浏览器相关数据根目录（临时 profile + 参考图） */
export const BROWSER_DATA_DIR = path.join(PATHS.data, 'browser');

/** Agent 运行/批次持久化目录：data/agent/{runs,batches}.jsonl */
export const AGENT_DATA_DIR = path.join(PATHS.data, 'agent');
export const AGENT_RUNS_FILE = path.join(AGENT_DATA_DIR, 'runs.jsonl');
export const AGENT_BATCHES_FILE = path.join(AGENT_DATA_DIR, 'batches.jsonl');

/** 角色素材包目录：data/browser/materials/<game>/<character>/manifest.json */
export const MATERIALS_DIR = path.join(BROWSER_DATA_DIR, 'materials');

/** 参考图目录：唯一允许通过 /api/agent/refs/:file 读取的目录 */
export const REFS_DIR = path.join(BROWSER_DATA_DIR, 'refs');

/** 临时浏览器 profile 根目录 */
export const PROFILE_DIR = path.join(BROWSER_DATA_DIR, 'profiles');

/** 结构审计 / 运行产物目录（截图自检等，测试用；正常运行时不需要） */
export const ARTIFACTS_DIR = path.join(BROWSER_DATA_DIR, 'artifacts');

export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  headless: false,
  searchEngine: 'bing',
  maxRefs: 4,
  maxPageChars: 8000,
};

const SEARCH_ENGINES = new Set<AgentConfig['searchEngine']>(['bing', 'baidu', 'moegirl', 'fixture']);

function optionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 120) : undefined;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** 把任意输入规整成合法 AgentConfig（容忍脏数据，不抛错） */
export function normalizeAgentConfig(raw: unknown): AgentConfig {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const engine = typeof record.searchEngine === 'string' ? record.searchEngine : '';
  return {
    headless: record.headless === true,
    searchEngine: SEARCH_ENGINES.has(engine as AgentConfig['searchEngine'])
      ? (engine as AgentConfig['searchEngine'])
      : DEFAULT_AGENT_CONFIG.searchEngine,
    maxRefs: clampInt(record.maxRefs, DEFAULT_AGENT_CONFIG.maxRefs, 1, 8),
    maxPageChars: clampInt(record.maxPageChars, DEFAULT_AGENT_CONFIG.maxPageChars, 1000, 20000),
    providerId: optionalString(record.providerId),
    model: optionalString(record.model),
    templateId: optionalString(record.templateId),
  };
}

/** 读取持久化配置（没有则返回默认值，且不回写，保持 GET 幂等） */
export function readAgentConfig(): AgentConfig {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(AGENT_CONFIG_KEY) as
    | { value: string }
    | undefined;
  if (!row) return { ...DEFAULT_AGENT_CONFIG };
  return normalizeAgentConfig(safeJson<unknown>(row.value, {}));
}

/** 部分更新配置并返回完整配置 */
export function writeAgentConfig(patch: unknown): AgentConfig {
  const current = readAgentConfig();
  const rawPatch = patch && typeof patch === 'object' ? (patch as Record<string, unknown>) : {};
  const merged = normalizeAgentConfig({ ...current, ...rawPatch });
  db.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(AGENT_CONFIG_KEY, json(merged), now());
  return merged;
}

/** 确保浏览器数据目录存在 */
export function ensureBrowserDirs(): void {
  for (const dir of [BROWSER_DATA_DIR, REFS_DIR, PROFILE_DIR, ARTIFACTS_DIR, AGENT_DATA_DIR, MATERIALS_DIR]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* 只读安装目录忽略 */
    }
  }
}

/** 崩溃残留 profile 的自动清理阈值：默认 24 小时（不碰正在运行的临时 profile） */
export const STALE_PROFILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * 清理 24 小时前的浏览器临时 profile。
 * 正常关闭失败（Windows 文件句柄延迟 / 进程被杀）时，下一次运行会在这里兜底清掉，
 * 避免 `data/browser/profiles/` 越积越多。
 */
export function sweepStaleProfiles(maxAgeMs = STALE_PROFILE_MAX_AGE_MS): number {
  let removed = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(PROFILE_DIR, { withFileTypes: true });
  } catch {
    return 0;
  }
  const nowMs = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith('run-')) continue;
    const target = path.join(PROFILE_DIR, entry.name);
    try {
      const stat = fs.statSync(target);
      if (nowMs - stat.mtimeMs < Math.max(60_000, maxAgeMs)) continue;
      fs.rmSync(target, { recursive: true, force: true });
      removed += 1;
    } catch {
      /* 仍被占用：留给下一次 */
    }
  }
  return removed;
}

/* ------------------------------------------------------------------ 参考图路径与 URL */

export const REF_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp']);

/** 参考图文件名（只允许单层、安全字符、白名单扩展名） */
export function isSafeRefName(name: string): boolean {
  if (!name || name !== safeName(name)) return false;
  if (name !== path.basename(name)) return false;
  const ext = path.extname(name).slice(1).toLowerCase();
  return REF_EXTENSIONS.has(ext);
}

/** 参考图对外 URL：/api/agent/refs/<file> */
export function refUrlOf(file: string): string {
  return `/api/agent/refs/${encodeURIComponent(file)}`;
}

/** 参考图 URL / 文件名 → 绝对路径（越界或非法返回 null） */
export function resolveRefPath(nameOrUrl: string): string | null {
  let name = nameOrUrl;
  if (name.startsWith('/api/agent/refs/')) {
    try {
      name = decodeURIComponent(name.slice('/api/agent/refs/'.length));
    } catch {
      return null;
    }
  }
  name = name.split('?')[0];
  if (!isSafeRefName(name)) return null;
  const target = resolveInside(REFS_DIR, name);
  if (!target) return null;
  return target;
}

/** 生成一个参考图文件名 */
export function nextRefFileName(ext: string): string {
  const safeExt = REF_EXTENSIONS.has(ext.toLowerCase()) ? ext.toLowerCase() : 'png';
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}.${safeExt}`;
}
