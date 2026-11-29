import fs from 'node:fs';
import path from 'node:path';
import { RESOURCES_DIR, resolveResource } from '../env.ts';
import type { DeployRole } from '../../shared/types.ts';
import { z } from 'zod';

/**
 * 可部署清单的数据源加载器
 *
 * 目标（验收标准 ①）：清单不再写死在代码里，而是放在可编辑的 JSON 里，
 * **改完刷新页面即生效**（按 mtime 热加载），不需要重新构建。
 *
 * 解析顺序：
 *   1) 环境变量 `STARNEST_CATALOG` 指定的文件；
 *   2) `assets/catalog/deploy-items.json`（随包分发）；
 *   3) 都没有 / 解析全失败 → 回退到代码内置的默认清单（保证永远可用）。
 *
 * 容错策略：
 *   - 文件存在但 JSON 语法错 → 用上一次成功解析的结果（没有则用内置），并把错误写进 `warning`；
 *   - 单条目不合法 → 只跳过该条，其余照常加载（一条错别字不会让整个清单消失）。
 */

export interface CatalogFileEntry {
  id: string;
  name: string;
  kind: string;
  description: string;
  vramGb: number;
  ramGb: number;
  sizeMb: number;
  license: string;
  homepage?: string;
  files: Array<{ url: string; target: string; sizeMb?: number; mirrors?: string[] }>;
  requires?: string[];
  conflicts?: string[];
  role?: DeployRole;
  priority: number;
  builtin?: boolean;
  root?: 'models' | 'engine';
}

export interface CatalogLoadResult<T = CatalogFileEntry> {
  items: T[];
  /** file = 来自 JSON；builtin = 代码内置兜底 */
  source: 'file' | 'builtin';
  path: string;
  /** 解析过程中的告警（跳过条目、JSON 语法错等） */
  warnings: string[];
  /** 文件 mtime（用于热加载判断） */
  mtimeMs: number;
}

const itemSchema = z.object({
  id: z.string().min(1).max(80),
  name: z.string().min(1).max(120),
  kind: z.string().min(1).max(24),
  description: z.string().max(600).default(''),
  vramGb: z.number().min(0).max(512).default(0),
  ramGb: z.number().min(0).max(512).default(0),
  sizeMb: z.number().min(0).max(200_000).default(0),
  license: z.string().max(200).default('未标注'),
  homepage: z.string().max(400).optional(),
  files: z
    .array(
      z.object({
        url: z.string().url().max(600),
        target: z.string().min(1).max(300),
        sizeMb: z.number().min(0).max(200_000).optional(),
        mirrors: z.array(z.string().url().max(600)).max(6).optional(),
      }),
    )
    .max(40)
    .default([]),
  requires: z.array(z.string().max(80)).max(20).optional(),
  conflicts: z.array(z.string().max(80)).max(20).optional(),
  role: z.enum(['image', 'video', 'tts', 'asr', 'agent', 'workflow', 'tool']).optional(),
  priority: z.number().min(0).max(10_000).default(100),
  builtin: z.boolean().optional(),
  root: z.enum(['models', 'engine']).optional(),
});

const fileSchema = z.object({
  version: z.number().optional(),
  updatedAt: z.string().optional(),
  note: z.string().optional(),
  items: z.array(z.unknown()).min(0).max(200),
});

/** 清单文件路径（env 优先，其次随包的 assets/catalog） */
export function catalogFilePath(): string {
  const explicit = process.env.STARNEST_CATALOG?.trim();
  if (explicit) return explicit;
  return resolveResource('assets', 'catalog', 'deploy-items.json');
}

let lastGood: { items: CatalogFileEntry[]; mtimeMs: number } | null = null;

/** 读取并校验清单文件；失败时回退 lastGood → 内置 */
export function loadCatalogFile(builtin: CatalogFileEntry[]): CatalogLoadResult {
  const file = catalogFilePath();
  const warnings: string[] = [];

  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return { items: builtin, source: 'builtin', path: file, warnings: [`清单文件不存在（${file}），使用内置默认清单`], mtimeMs: 0 };
  }

  // 热加载：mtime 没变就直接用缓存
  if (lastGood && lastGood.mtimeMs === stat.mtimeMs) {
    return { items: lastGood.items, source: 'file', path: file, warnings: [], mtimeMs: stat.mtimeMs };
  }

  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const fallback = lastGood?.items ?? builtin;
    return {
      items: fallback,
      source: lastGood ? 'file' : 'builtin',
      path: file,
      warnings: [`清单文件读不出来：${reason}`],
      mtimeMs: lastGood?.mtimeMs ?? 0,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const fallback = lastGood?.items ?? builtin;
    return {
      items: fallback,
      source: lastGood ? 'file' : 'builtin',
      path: file,
      warnings: [`清单 JSON 语法错误：${reason}`],
      mtimeMs: lastGood?.mtimeMs ?? 0,
    };
  }

  const root = fileSchema.safeParse(parsed);
  if (!root.success) {
    return {
      items: lastGood?.items ?? builtin,
      source: lastGood ? 'file' : 'builtin',
      path: file,
      warnings: [`清单结构不合法：${root.error.issues[0]?.message ?? '未知错误'}`],
      mtimeMs: lastGood?.mtimeMs ?? 0,
    };
  }

  const items: CatalogFileEntry[] = [];
  for (const entry of root.data.items) {
    const one = itemSchema.safeParse(entry);
    if (!one.success) {
      const id = (entry as { id?: string } | null)?.id ?? '(无 id)';
      warnings.push(`跳过条目 ${id}：${one.error.issues[0]?.message ?? '不合法'}`);
      continue;
    }
    items.push(one.data as CatalogFileEntry);
  }
  if (!items.length) {
    warnings.push('清单文件里没有可用条目，使用内置默认清单');
    return { items: builtin, source: 'builtin', path: file, warnings, mtimeMs: stat.mtimeMs };
  }

  // 依赖引用检查（只告警，不阻断）
  const ids = new Set(items.map((item) => item.id));
  for (const item of items) {
    for (const req of item.requires ?? []) {
      if (!ids.has(req)) warnings.push(`「${item.name}」依赖的 ${req} 不存在`);
    }
  }

  lastGood = { items, mtimeMs: stat.mtimeMs };
  return { items, source: 'file', path: file, warnings, mtimeMs: stat.mtimeMs };
}
