import fs from 'node:fs';
import path from 'node:path';
import { AGENT_BATCHES_FILE, AGENT_DATA_DIR, AGENT_RUNS_FILE } from './config.ts';
import { errorMessage } from '../../utils.ts';

/**
 * Agent 运行/批次的 JSONL 持久化（追加写 + 启动加载）。
 *
 * - 文件：`data/agent/runs.jsonl`、`data/agent/batches.jsonl`，每行一条 JSON 快照；
 * - 写入：appendFileSync（UTF-8，一行一条）；批次更新会追加新行（同 id 后写覆盖先写）；
 * - 启动：读取文件尾部，跳过损坏行（JSON.parse 失败 / 非对象），runs 最近 50、batches 最近 20；
 * - 体积控制：追加后行数超过阈值时压缩为最近 N 条（重写临时文件后 rename）。
 */

export const RUNS_KEEP_ON_LOAD = 50;
export const BATCHES_KEEP_ON_LOAD = 20;
const RUNS_COMPACT_AT = 600;
const BATCHES_COMPACT_AT = 300;

function ensureAgentDataDir(): void {
  try {
    fs.mkdirSync(AGENT_DATA_DIR, { recursive: true });
  } catch {
    /* 只读目录忽略 */
  }
}

/** 读取 JSONL 里最近 limit 条合法对象（按文件顺序，跳过损坏行） */
export function readJsonLines<T extends object>(file: string, limit: number): T[] {
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  if (!raw.trim()) return [];
  const out: T[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      out.push(parsed as T);
    } catch {
      // 损坏行（写一半 / 手工编辑）直接跳过
    }
  }
  return out.slice(-Math.max(1, Math.trunc(limit) || 1));
}

/** 追加一行 JSON；超过阈值时压缩（只保留最近 keep 条合法行） */
export function appendJsonLine(file: string, value: unknown, compactAt?: number, keep?: number): void {
  ensureAgentDataDir();
  try {
    fs.appendFileSync(file, `${JSON.stringify(value)}\n`, 'utf8');
  } catch (err) {
    console.warn(`[agent-store] 追加失败 ${path.basename(file)}：${errorMessage(err)}`);
    return;
  }
  if (!compactAt || !keep) return;
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim()).length;
    if (lines <= compactAt) return;
    const recent = readJsonLines<object>(file, keep);
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, recent.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    /* 压缩失败不影响追加结果 */
  }
}

/* ------------------------------------------------------------------ runs */

/** 启动加载最近运行（最多 50 条） */
export function loadRunRecords(limit = RUNS_KEEP_ON_LOAD): Record<string, unknown>[] {
  return readJsonLines<Record<string, unknown>>(AGENT_RUNS_FILE, limit);
}

/** 追加一条运行结果 */
export function appendRunRecord(result: unknown): void {
  appendJsonLine(AGENT_RUNS_FILE, result, RUNS_COMPACT_AT, RUNS_KEEP_ON_LOAD);
}

/* ------------------------------------------------------------------ batches */

/** 启动加载最近批次（最多 20 条，按文件顺序；同 id 后写覆盖由调用方处理） */
export function loadBatchRecords(limit = BATCHES_KEEP_ON_LOAD): Record<string, unknown>[] {
  return readJsonLines<Record<string, unknown>>(AGENT_BATCHES_FILE, limit);
}

/** 追加一条批次快照 */
export function appendBatchRecord(snapshot: unknown): void {
  appendJsonLine(AGENT_BATCHES_FILE, snapshot, BATCHES_COMPACT_AT, BATCHES_KEEP_ON_LOAD);
}
