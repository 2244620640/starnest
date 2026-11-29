import { now, uid } from '../../utils.ts';
import { AGENT_STEP_TITLES, createAgentSteps } from './pipeline.ts';
import { appendBatchRecord, loadBatchRecords } from './store.ts';
import type {
  AgentConfig,
  AgentEvent,
  AgentIllustrationResult,
  AgentStep,
  AgentStepId,
} from '../../../shared/types.ts';

/**
 * 批量角色插画（顺序执行）的内存存储 + JSONL 持久化 + 事件分发。
 *
 * - POST /api/agent/illustration/batch 创建批次后，路由用 runAgentPipeline 逐个跑；
 * - 每个子任务保留 7 步状态、结果、错误与进度；
 * - 支持轮询 `GET /api/agent/batches/:id` 或 SSE 订阅（`text/event-stream`）；
 * - 失败继续：单个子任务失败只标记该 item，不影响后续；
 * - 批次总超时 10 分钟（由路由侧 AbortController + 计时器控制）；
 * - 取消：pending 立即标记 canceled，正在跑的允许完成；重启后从 batches.jsonl 恢复。
 */

export const AGENT_BATCH_MAX_ITEMS = 5;
export const AGENT_BATCH_TIMEOUT_MS = 10 * 60 * 1000;

export type AgentBatchItemStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'canceled';
export type AgentBatchStatus = 'running' | 'done';

export interface AgentBatchItem {
  index: number;
  instruction: string;
  status: AgentBatchItemStatus;
  /** 0..1（按 7 步完成度估算） */
  progress: number;
  currentStep?: AgentStepId;
  steps: AgentStep[];
  result?: AgentIllustrationResult;
  error?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface AgentBatchConfigSummary {
  providerId?: string;
  model?: string;
  templateId?: string;
  headless: boolean;
  searchEngine: AgentConfig['searchEngine'];
  maxRefs: number;
  maxPageChars: number;
}

export interface AgentBatchSnapshot {
  id: string;
  status: AgentBatchStatus;
  createdAt: number;
  updatedAt: number;
  total: number;
  completed: number;
  failed: number;
  /** 被取消（pending → canceled）的子任务数 */
  canceled: number;
  /** 批次总超时（ms），默认 10 分钟 */
  timeoutMs: number;
  options: AgentBatchConfigSummary;
  items: AgentBatchItem[];
  error?: string;
  canceledAt?: number;
  /** true 表示从 batches.jsonl 恢复（重启恢复的 running 批次会被标记中断） */
  restored?: boolean;
}

export type AgentBatchEvent =
  | { type: 'batch'; batch: AgentBatchSnapshot }
  | { type: 'item'; index: number; item: AgentBatchItem }
  | { type: 'step'; index: number; step: AgentStep }
  | { type: 'log'; index: number; text: string; at: number }
  | { type: 'agent'; index: number; event: AgentEvent }
  | { type: 'done'; batch: AgentBatchSnapshot }
  | { type: 'error'; index?: number; message: string };

interface BatchRecord {
  snapshot: AgentBatchSnapshot;
  listeners: Set<(event: AgentBatchEvent) => void>;
  finished: boolean;
  cancelRequested: boolean;
}

const batches = new Map<string, BatchRecord>();
const MAX_BATCHES = 20;
let restored = false;

/* ------------------------------------------------------------------ 恢复 / 规整 */

const ITEM_STATUSES = new Set<AgentBatchItemStatus>(['pending', 'running', 'succeeded', 'failed', 'canceled']);

function finiteNumber(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeSnapshot(raw: Record<string, unknown>): AgentBatchSnapshot | null {
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  const rawItems = Array.isArray(raw.items) ? (raw.items as Record<string, unknown>[]) : [];
  if (!rawItems.length) return null;
  const items: AgentBatchItem[] = rawItems.map((item, index) => {
    const status = typeof item.status === 'string' && ITEM_STATUSES.has(item.status as AgentBatchItemStatus)
      ? (item.status as AgentBatchItemStatus)
      : 'pending';
    const rawSteps = Array.isArray(item.steps) ? (item.steps as AgentStep[]) : [];
    const steps = createAgentSteps().map((base) => {
      const found = rawSteps.find((step) => step && step.id === base.id);
      return found ? { ...base, ...found } : base;
    });
    return {
      index: finiteNumber(item.index, index),
      instruction: typeof item.instruction === 'string' ? item.instruction : '',
      status,
      progress: Math.min(1, Math.max(0, finiteNumber(item.progress, status === 'succeeded' || status === 'failed' || status === 'canceled' ? 1 : 0))),
      ...(typeof item.currentStep === 'string' ? { currentStep: item.currentStep as AgentStepId } : {}),
      steps,
      ...(item.result && typeof item.result === 'object' ? { result: item.result as AgentIllustrationResult } : {}),
      ...(typeof item.error === 'string' ? { error: item.error } : {}),
      ...(typeof item.startedAt === 'number' ? { startedAt: item.startedAt } : {}),
      ...(typeof item.endedAt === 'number' ? { endedAt: item.endedAt } : {}),
    };
  });
  const rawOptions = raw.options && typeof raw.options === 'object' ? (raw.options as Record<string, unknown>) : {};
  const snapshot: AgentBatchSnapshot = {
    id,
    status: raw.status === 'done' ? 'done' : 'running',
    createdAt: finiteNumber(raw.createdAt, now()),
    updatedAt: finiteNumber(raw.updatedAt, finiteNumber(raw.createdAt, now())),
    total: items.length,
    completed: finiteNumber(raw.completed, 0),
    failed: finiteNumber(raw.failed, 0),
    canceled: finiteNumber(raw.canceled, 0),
    timeoutMs: finiteNumber(raw.timeoutMs, AGENT_BATCH_TIMEOUT_MS),
    options: {
      ...(typeof rawOptions.providerId === 'string' ? { providerId: rawOptions.providerId } : {}),
      ...(typeof rawOptions.model === 'string' ? { model: rawOptions.model } : {}),
      ...(typeof rawOptions.templateId === 'string' ? { templateId: rawOptions.templateId } : {}),
      headless: rawOptions.headless === true,
      searchEngine: typeof rawOptions.searchEngine === 'string' ? (rawOptions.searchEngine as AgentConfig['searchEngine']) : 'bing',
      maxRefs: finiteNumber(rawOptions.maxRefs, 4),
      maxPageChars: finiteNumber(rawOptions.maxPageChars, 8000),
    },
    items,
    ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
    ...(typeof raw.canceledAt === 'number' ? { canceledAt: raw.canceledAt } : {}),
    restored: true,
  };
  recount(snapshot);
  return snapshot;
}

function recount(snapshot: AgentBatchSnapshot): void {
  snapshot.total = snapshot.items.length;
  snapshot.completed = snapshot.items.filter((item) => item.status === 'succeeded').length;
  snapshot.failed = snapshot.items.filter((item) => item.status === 'failed').length;
  snapshot.canceled = snapshot.items.filter((item) => item.status === 'canceled').length;
}

function interruptSnapshot(snapshot: AgentBatchSnapshot): AgentBatchSnapshot {
  for (const item of snapshot.items) {
    if (item.status === 'pending' || item.status === 'running') {
      item.status = 'failed';
      item.progress = 1;
      item.error = '服务重启，批次已中断';
      item.endedAt = item.endedAt ?? now();
    }
  }
  snapshot.status = 'done';
  snapshot.error = snapshot.error ?? '服务重启，批次已中断';
  snapshot.updatedAt = now();
  recount(snapshot);
  return snapshot;
}

/** 首次访问时加载 batches.jsonl（最近 20 个；同 id 以最后一条为准；running 的标记为中断） */
function ensureRestored(): void {
  if (restored) return;
  restored = true;
  let records: Record<string, unknown>[] = [];
  try {
    records = loadBatchRecords(MAX_BATCHES);
  } catch {
    records = [];
  }
  const byId = new Map<string, AgentBatchSnapshot>();
  for (const raw of records) {
    const snapshot = normalizeSnapshot(raw);
    if (!snapshot) continue;
    byId.delete(snapshot.id);
    byId.set(snapshot.id, snapshot);
  }
  const ordered = [...byId.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_BATCHES).reverse();
  for (const snapshot of ordered) {
    const normalized = snapshot.status === 'running' ? interruptSnapshot(snapshot) : snapshot;
    if (normalized !== snapshot) appendBatchRecord(normalized);
    batches.set(normalized.id, {
      snapshot: normalized,
      listeners: new Set(),
      finished: normalized.status === 'done',
      cancelRequested: false,
    });
  }
}

function persist(record: BatchRecord): void {
  try {
    appendBatchRecord(snapshotOf(record));
  } catch {
    /* 持久化失败不影响内存批次 */
  }
}

/* ------------------------------------------------------------------ 快照 / 订阅 */

function cloneItem(item: AgentBatchItem): AgentBatchItem {
  return {
    ...item,
    steps: item.steps.map((step) => ({ ...step })),
    result: item.result,
  };
}

export function snapshotOf(record: BatchRecord): AgentBatchSnapshot {
  return {
    ...record.snapshot,
    options: { ...record.snapshot.options },
    items: record.snapshot.items.map(cloneItem),
  };
}

function broadcast(id: string, event: AgentBatchEvent): void {
  const record = batches.get(id);
  if (!record) return;
  for (const listener of [...record.listeners]) {
    try {
      listener(event);
    } catch {
      /* 单个订阅者异常不影响批次 */
    }
  }
}

/* ------------------------------------------------------------------ 创建 / 查询 */

/** 创建批次（steps 预置为 pending；同时追加 batches.jsonl） */
export function createBatch(instructions: string[], options: AgentBatchConfigSummary): AgentBatchSnapshot {
  ensureRestored();
  const id = uid('batch');
  const ts = now();
  const snapshot: AgentBatchSnapshot = {
    id,
    status: 'running',
    createdAt: ts,
    updatedAt: ts,
    total: instructions.length,
    completed: 0,
    failed: 0,
    canceled: 0,
    timeoutMs: AGENT_BATCH_TIMEOUT_MS,
    options,
    items: instructions.map((instruction, index) => ({
      index,
      instruction,
      status: 'pending' as const,
      progress: 0,
      steps: createAgentSteps(),
    })),
  };
  const record: BatchRecord = { snapshot, listeners: new Set(), finished: false, cancelRequested: false };
  batches.set(id, record);
  // 只保留最近 20 个批次（内存）
  if (batches.size > MAX_BATCHES) {
    const oldest = [...batches.keys()].slice(0, batches.size - MAX_BATCHES);
    for (const key of oldest) batches.delete(key);
  }
  persist(record);
  return snapshotOf(record);
}

export function getBatch(id: string): AgentBatchSnapshot | undefined {
  ensureRestored();
  const record = batches.get(id);
  return record ? snapshotOf(record) : undefined;
}

export function listBatches(limit = 10): AgentBatchSnapshot[] {
  ensureRestored();
  return [...batches.values()]
    .sort((a, b) => b.snapshot.createdAt - a.snapshot.createdAt)
    .slice(0, Math.max(1, Math.min(MAX_BATCHES, limit)))
    .map(snapshotOf);
}

export function subscribeBatch(id: string, listener: (event: AgentBatchEvent) => void): () => void {
  ensureRestored();
  const record = batches.get(id);
  if (!record) return () => {};
  record.listeners.add(listener);
  return () => record.listeners.delete(listener);
}

export function emitBatchEvent(id: string, event: AgentBatchEvent): void {
  ensureRestored();
  broadcast(id, event);
}

/* ------------------------------------------------------------------ 状态更新 */

/** 标记某个子任务开始 */
export function startBatchItem(id: string, index: number): AgentBatchItem | undefined {
  ensureRestored();
  const record = batches.get(id);
  if (!record) return undefined;
  const item = record.snapshot.items[index];
  if (!item) return undefined;
  item.status = 'running';
  item.startedAt = item.startedAt ?? now();
  item.progress = Math.max(item.progress, 0.01);
  const snapshot = cloneItem(item);
  broadcast(id, { type: 'item', index, item: snapshot });
  return snapshot;
}

/** 同步当前子任务的步骤状态（由 runAgentPipeline 的 step 事件驱动；不逐条持久化） */
export function updateBatchItemStep(id: string, index: number, step: AgentStep): void {
  ensureRestored();
  const record = batches.get(id);
  if (!record) return;
  const item = record.snapshot.items[index];
  if (!item) return;
  const existing = item.steps.find((candidate) => candidate.id === step.id);
  if (existing) Object.assign(existing, step);
  else item.steps.push({ ...step });
  const doneCount = item.steps.filter((candidate) => candidate.status === 'done').length;
  item.progress = Math.min(0.99, Math.max(item.progress, doneCount / 7));
  if (step.status === 'running') item.currentStep = step.id;
  record.snapshot.updatedAt = now();
  broadcast(id, { type: 'step', index, step: { ...step } });
}

/** 子任务成功 */
export function finishBatchItemSuccess(id: string, index: number, result: AgentIllustrationResult): void {
  ensureRestored();
  const record = batches.get(id);
  if (!record) return;
  const item = record.snapshot.items[index];
  if (!item) return;
  item.status = 'succeeded';
  item.result = result;
  item.progress = 1;
  delete item.error;
  item.endedAt = now();
  item.steps = result.steps.map((step) => ({ ...step }));
  recount(record.snapshot);
  record.snapshot.updatedAt = now();
  persist(record);
  broadcast(id, { type: 'item', index, item: cloneItem(item) });
}

/** 子任务失败（继续后续任务） */
export function finishBatchItemFailure(id: string, index: number, message: string): void {
  ensureRestored();
  const record = batches.get(id);
  if (!record) return;
  const item = record.snapshot.items[index];
  if (!item) return;
  item.status = 'failed';
  item.error = message;
  item.progress = 1;
  item.endedAt = now();
  item.currentStep = undefined;
  recount(record.snapshot);
  record.snapshot.updatedAt = now();
  persist(record);
  broadcast(id, { type: 'item', index, item: cloneItem(item) });
}

/* ------------------------------------------------------------------ 取消 */

export interface BatchCancelResult {
  ok: boolean;
  canceled: number;
  running: boolean;
  batch: AgentBatchSnapshot;
  note?: string;
}

/**
 * 取消批次：pending 子任务立即标记 canceled；正在跑的子任务允许完成。
 * 返回本次取消数量与是否仍有运行中的子任务。
 */
export function requestBatchCancel(id: string): BatchCancelResult | null {
  ensureRestored();
  const record = batches.get(id);
  if (!record) return null;
  if (record.snapshot.status === 'done') {
    return { ok: true, canceled: 0, running: false, batch: snapshotOf(record), note: '批次已结束' };
  }
  record.cancelRequested = true;
  let canceled = 0;
  for (const item of record.snapshot.items) {
    if (item.status !== 'pending') continue;
    item.status = 'canceled';
    item.progress = 1;
    item.error = '用户取消（尚未开始）';
    item.endedAt = now();
    canceled += 1;
    broadcast(id, { type: 'item', index: item.index, item: cloneItem(item) });
  }
  if (canceled > 0) record.snapshot.canceledAt = now();
  recount(record.snapshot);
  record.snapshot.updatedAt = now();
  persist(record);
  const running = record.snapshot.items.some((item) => item.status === 'running');
  return {
    ok: true,
    canceled,
    running,
    batch: snapshotOf(record),
    ...(canceled === 0 && running ? { note: '没有待开始的子任务；正在运行的任务会继续完成' } : {}),
  };
}

/** 路由的批处理循环在每个子任务前检查：已取消则不再开始新任务 */
export function isBatchCanceled(id: string): boolean {
  ensureRestored();
  return batches.get(id)?.cancelRequested === true;
}

/* ------------------------------------------------------------------ 收尾 */

/** 批次收尾（写 batches.jsonl 并广播 done） */
export function finishBatch(id: string, error?: string): AgentBatchSnapshot | undefined {
  ensureRestored();
  const record = batches.get(id);
  if (!record) return undefined;
  const wasCanceled = record.cancelRequested;
  // 兜底：取消后仍处于 pending 的（例如恢复出来的旧数据）统一标记 canceled
  for (const item of record.snapshot.items) {
    if (item.status === 'pending') {
      item.status = 'canceled';
      item.progress = 1;
      item.error = '批次已取消';
      item.endedAt = item.endedAt ?? now();
    }
  }
  record.finished = true;
  record.snapshot.status = 'done';
  if (error) record.snapshot.error = error;
  else if (wasCanceled) record.snapshot.error = '用户取消（正在跑的子任务已完成）';
  record.snapshot.updatedAt = now();
  recount(record.snapshot);
  persist(record);
  const snapshot = snapshotOf(record);
  broadcast(id, { type: 'done', batch: snapshot });
  record.listeners.clear();
  return snapshot;
}

/** 供文档 / 前端展示的 7 步顺序 */
export const AGENT_BATCH_STEP_ORDER: AgentStepId[] = ['parse', 'search', 'browse', 'extract', 'prompt', 'generate', 'verify'];
export const AGENT_BATCH_STEP_TITLES = AGENT_STEP_TITLES;
