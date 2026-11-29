import type {
  AgentIllustrationResult,
  AgentSource,
  AgentStep,
  AgentStepId,
} from '../../../shared/types.ts';
import { AgentApiError, agentErrorAdvice } from './agentApi.ts';

/* ==========================================================================
 * 批量角色插画（POST /api/agent/illustration/batch + GET /api/agent/batches/:id）
 *
 * 后端契约（owner: browser-lab）：
 *   POST /api/agent/illustration/batch  body { instructions≤5, providerId?, model?, templateId?, headless?, searchEngine? }
 *       默认返回 AgentBatchSnapshot（后台顺序执行，前端轮询）；Accept: text/event-stream 时走 SSE。
 *   GET  /api/agent/batches            最近 20 个批次
 *   GET  /api/agent/batches/:id        批次快照（轮询子任务状态/结果/进度）
 *   GET  /api/agent/batches/:id/events SSE 订阅（本页 UI 采用轮询，便于取消/恢复；接口已就绪）
 *
 * 前端采用轮询：取消 = 停止轮询（后端批次可能继续，UI 会标注）；重试失败项 = 用失败指令新建一个批次。
 * ========================================================================== */

export type AgentBatchItemStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'canceled';
export type AgentBatchStatus = 'running' | 'done';

export interface AgentBatchItem {
  index: number;
  instruction: string;
  status: AgentBatchItemStatus;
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
  searchEngine: 'bing' | 'baidu' | 'moegirl' | 'fixture';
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
  timeoutMs: number;
  options: AgentBatchConfigSummary;
  items: AgentBatchItem[];
  error?: string;
  canceledAt?: number;
  /** true 表示从 batches.jsonl 恢复（重启恢复的 running 批次会被标记中断） */
  restored?: boolean;
}

export interface AgentBatchCancelResult {
  ok: boolean;
  /** 本次被取消（尚未开始）的子任务数 */
  canceled: number;
  /** 取消后是否仍有子任务在运行 */
  running: boolean;
  batch?: AgentBatchSnapshot;
  note?: string;
}

export interface AgentBatchRequest {
  instructions: string[];
  providerId?: string;
  model?: string;
  templateId?: string;
  /** 角色素材包 id（可选；生成时参考素材包设定/图片） */
  materialId?: string;
  headless?: boolean;
  /** 生成前用本地 Qwen/Swift 润色提示词 */
  enhance?: boolean;
  /** 生成角色设定图/三视图 */
  sheet?: boolean;
  searchEngine?: AgentBatchConfigSummary['searchEngine'];
}

export interface AgentBatchOptions {
  providerId?: string;
  model?: string;
  templateId?: string;
  /** 角色素材包 id（可选） */
  materialId?: string;
  headless?: boolean;
  /** 生成前用本地 Qwen/Swift 润色提示词 */
  enhance?: boolean;
  /** 生成角色设定图/三视图 */
  sheet?: boolean;
  searchEngine: AgentBatchConfigSummary['searchEngine'];
}

const MAX_BATCH_ITEMS = 5;

/** 校验/清洗多行输入：去空行、去重、限制 5 条、单条 2000 字 */
export function normalizeBatchInstructions(raw: string[] | string): { instructions: string[]; error?: string } {
  const list = (Array.isArray(raw) ? raw : raw.split('\n'))
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line, index, arr) => arr.indexOf(line) === index);
  if (!list.length) return { instructions: [], error: '至少填写一行角色或指令' };
  if (list.length > MAX_BATCH_ITEMS) return { instructions: list.slice(0, MAX_BATCH_ITEMS), error: `最多 ${MAX_BATCH_ITEMS} 行，已截断为前 ${MAX_BATCH_ITEMS} 行` };
  const tooLong = list.find((line) => line.length > 2000);
  if (tooLong) return { instructions: list, error: `单条指令最多 2000 字（第 ${list.indexOf(tooLong) + 1} 行超长）` };
  return { instructions: list };
}

async function readError(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  if (text) {
    try {
      const data = JSON.parse(text) as unknown;
      if (data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string') {
        return (data as { error: string }).error;
      }
    } catch {
      /* 非 JSON */
    }
    return text.slice(0, 400);
  }
  return `${res.status} ${res.statusText || '请求失败'}`;
}

/** 创建批次：POST JSON，立即拿到快照，后台顺序执行 */
export async function createAgentBatch(body: AgentBatchRequest, signal?: AbortSignal): Promise<AgentBatchSnapshot> {
  let res: Response;
  try {
    res = await fetch('/api/agent/illustration/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new AgentApiError('无法连接批量创作接口，请确认星巢后端正在运行', 0, err);
  }
  if (!res.ok) throw new AgentApiError(await readError(res), res.status);
  return (await res.json()) as AgentBatchSnapshot;
}

/** 轮询批次快照 */
export async function fetchAgentBatch(batchId: string, signal?: AbortSignal): Promise<AgentBatchSnapshot> {
  let res: Response;
  try {
    res = await fetch(`/api/agent/batches/${encodeURIComponent(batchId)}`, { signal });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new AgentApiError('无法连接批量创作接口，请确认星巢后端正在运行', 0, err);
  }
  if (!res.ok) throw new AgentApiError(await readError(res), res.status);
  return (await res.json()) as AgentBatchSnapshot;
}

/** 最近批次（持久化 JSONL，最近 20 个；用于「历史批次」面板） */
export async function fetchAgentBatches(limit = 20): Promise<AgentBatchSnapshot[]> {
  const res = await fetch(`/api/agent/batches?limit=${encodeURIComponent(String(limit))}`);
  if (!res.ok) throw new AgentApiError(await readError(res), res.status);
  const data = (await res.json()) as unknown;
  return Array.isArray(data) ? (data as AgentBatchSnapshot[]) : [];
}

/** 取消批次（后端：pending 立即 canceled、正在跑的允许完成） */
export async function cancelAgentBatch(batchId: string): Promise<AgentBatchCancelResult> {
  const res = await fetch(`/api/agent/batches/${encodeURIComponent(batchId)}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: '{}',
  });
  if (!res.ok) throw new AgentApiError(await readError(res), res.status);
  return (await res.json()) as AgentBatchCancelResult;
}

/** 批次快照 → UI 状态（历史批次用：运行中 / 已完成 / 已取消） */
export function batchUiStatusOf(snapshot: AgentBatchSnapshot | undefined): 'running' | 'done' | 'cancelled' {
  if (!snapshot) return 'done';
  if (snapshot.status === 'running') return 'running';
  if ((snapshot.canceled ?? 0) > 0 || /取消/.test(snapshot.error ?? '')) return 'cancelled';
  return 'done';
}

/** 批次总进度分母（取消的子任务也算结束） */
export function batchFinishedCount(snapshot: AgentBatchSnapshot | undefined): number {
  if (!snapshot) return 0;
  return snapshot.completed + snapshot.failed + (snapshot.canceled ?? 0);
}

export function batchTitleOf(instruction: string): string {
  const title = instruction.replace(/^帮我(生成|画|绘制|出图|做)/, '').trim();
  return title.length > 24 ? `${title.slice(0, 24)}…` : title || '角色插画';
}

/** 归档文件名：批量角色插画-3个-20261124-0421.md */
export function buildBatchDocName(snapshot: AgentBatchSnapshot): string {
  const d = new Date(snapshot.createdAt);
  const pad = (value: number) => String(value).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  return `批量角色插画-${snapshot.total}个-${stamp}.md`;
}

export function batchStepTitle(item: AgentBatchItem): string {
  const step = item.steps.find((candidate) => candidate.id === item.currentStep) ?? item.steps.find((candidate) => candidate.status === 'running');
  return step?.title ?? '';
}

/** 失败子任务的建议（安全拒绝 / 站点超时 / 无 ComfyUI 等） */
export function batchItemAdvice(item: AgentBatchItem): { hint: string; retry: string } | null {
  if (!item.error) return null;
  return agentErrorAdvice(item.error);
}

export function batchItemImages(item: AgentBatchItem): string[] {
  return (item.result?.images ?? []).filter((url) => typeof url === 'string' && (url.startsWith('/') || /^https?:\/\//i.test(url)));
}

export function batchItemSources(item: AgentBatchItem): AgentSource[] {
  return item.result?.sources ?? [];
}

export function batchItemReferences(item: AgentBatchItem): string[] {
  return item.result?.references ?? [];
}

function truncate(text: string | undefined, max: number): string {
  const value = (text ?? '').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** 批次 → 写入会话/展示用的 Markdown 汇总（每角色一行，含图片/来源/失败原因） */
export function buildBatchSummaryMarkdown(snapshot: AgentBatchSnapshot, extras?: { doc?: { id: string; name: string } }): string {
  const lines: string[] = [];
  const succeeded = snapshot.items.filter((item) => item.status === 'succeeded');
  const failed = snapshot.items.filter((item) => item.status === 'failed');
  lines.push(`**批量角色插画完成 · ${succeeded.length}/${snapshot.total} 个角色成功${failed.length ? `，${failed.length} 个失败` : ''}**`);
  lines.push('');
  for (const item of snapshot.items) {
    const title = item.result?.parsed?.character || item.result?.parsed?.game || batchTitleOf(item.instruction);
    if (item.status === 'succeeded') {
      const image = batchItemImages(item)[0];
      const sources = batchItemSources(item).length;
      lines.push(`- ✅ **${title}**：${image ? `![${title}](${image})` : '（无图片）'} · 来源 ${sources} 条${item.result?.demo ? ' · 演示引擎' : ''}`);
    } else if (item.status === 'canceled') {
      lines.push(`- ⏹️ **${title}**：已取消${item.error ? `（${truncate(item.error, 80)}）` : ''}`);
    } else if (item.status === 'failed') {
      const advice = batchItemAdvice(item);
      lines.push(`- ❌ **${title}**：${truncate(item.error, 160)}${advice ? `（${advice.hint}）` : ''}`);
    } else {
      lines.push(`- ⏳ **${title}**：${item.status === 'running' ? '进行中' : '等待中'}`);
    }
  }
  if (extras?.doc) {
    lines.push('');
    lines.push(`- 完整归档：[${extras.doc.name}](#/docs?doc=${extras.doc.id})（文档工作室）`);
  }
  lines.push('');
  lines.push('> 批量结果已写入当前会话，刷新后仍可查看。');
  return lines.join('\n');
}

/** 批次 → 归档 Markdown（每个角色含解析/来源/提示词/图片/错误） */
export function buildBatchDocMarkdown(snapshot: AgentBatchSnapshot, batchLabel?: string): string {
  const lines: string[] = [];
  lines.push(`# 批量角色插画 · ${batchLabel || `${snapshot.total} 个角色`}`);
  lines.push('');
  lines.push(`> 由星巢「联网创作 Agent · 批量」自动归档 · ${new Date(snapshot.createdAt).toLocaleString('zh-CN', { hour12: false })}`);
  lines.push(`> 批次：\`${snapshot.id}\` · 成功 ${snapshot.completed}/${snapshot.total} · 失败 ${snapshot.failed}`);
  lines.push('');
  snapshot.items.forEach((item, index) => {
    lines.push(`## ${index + 1}. ${item.instruction}`);
    lines.push(`- 状态：${item.status === 'succeeded' ? '成功' : item.status === 'failed' ? '失败' : item.status === 'canceled' ? '已取消' : item.status}`);
    const parsed = item.result?.parsed;
    if (parsed) lines.push(`- 解析：${[parsed.game, parsed.character, parsed.extra].filter(Boolean).join(' · ')}`);
    if (item.error) {
      const advice = batchItemAdvice(item);
      lines.push(`- 错误：${item.error}`);
      if (advice) lines.push(`- 建议：${advice.hint}；重试策略：${advice.retry}`);
    }
    if (item.result?.prompt) {
      lines.push(`- 提示词摘要：${truncate(item.result.prompt.summary || item.result.prompt.positive, 240)}`);
      lines.push(`- 正向：${truncate(item.result.prompt.positive, 600)}`);
    }
    const sources = batchItemSources(item);
    if (sources.length) {
      lines.push(`- 来源：${sources.map((source) => `[${source.title || source.url}](${source.url})`).join('、')}`);
    }
    const refs = batchItemReferences(item);
    if (refs.length) lines.push(`- 参考图：${refs.map((url) => `[${url}](${url})`).join('、')}`);
    for (const image of batchItemImages(item)) {
      lines.push('');
      lines.push(`![生成插画](${image})`);
      lines.push(`原图：${image}`);
    }
    lines.push('');
  });
  lines.push('---');
  lines.push('> 说明：这是批量创作的归档文档；对话页卡片仍是前端展示，摘要消息会单独写入会话。');
  return lines.join('\n');
}
