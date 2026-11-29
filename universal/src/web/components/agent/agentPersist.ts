import type { AgentIllustrationResult, ChatMessage, Conversation, DocRecord } from '../../../shared/types.ts';
import { post } from '../../lib/api.ts';

/* ==========================================================================
 * 联网创作结果持久化
 *
 * 主路径（Round 8 起）：调用后端新增的 POST /api/conversations/:id/messages，
 *   把摘要作为 assistant 消息真正写进当前会话（无会话时先创建），meta 以 `agent-meta:` 前缀存进消息 reasoning，
 *   刷新页面后消息仍在；前端通过 meta.runId 与 localStorage 上次结果去重。
 * 兜底路径：归档到文档工作室（POST /api/docs/paste），在卡片/摘要里给 /docs?doc=<id> 链接。
 *   —— 当会话写入失败时卡片提示「写入会话失败，已保留归档」，并允许重试。
 * ========================================================================== */

export const AGENT_META_PREFIX = 'agent-meta:';

/** 从消息 reasoning 里解析 agent-meta（不是联网创作消息返回 null） */
export function parseAgentMessageMeta(reasoning?: string): Record<string, unknown> | null {
  if (!reasoning || !reasoning.startsWith(AGENT_META_PREFIX)) return null;
  try {
    const parsed = JSON.parse(reasoning.slice(AGENT_META_PREFIX.length)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 当前会话里已经落库的联网创作 runId 集合（用于和 localStorage 上次结果去重） */
export function persistedAgentRunIds(messages: ChatMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    const meta = parseAgentMessageMeta(message.reasoning);
    if (meta && typeof meta.runId === 'string' && meta.runId) ids.add(meta.runId);
  }
  return ids;
}

/** 为新会话生成标题：联网创作 · 少女前线 95 式 / 指令前 24 字 */
export function buildAgentConversationTitle(instruction: string, parsed?: AgentIllustrationResult['parsed']): string {
  const target = [parsed?.game, parsed?.character].filter(Boolean).join(' ');
  const base = target || instruction.replace(/\s+/g, ' ').trim();
  return `联网创作 · ${truncate(base, 24)}`;
}

/** 创建会话（无会话时用于承接联网创作摘要） */
export async function createAgentConversation(input: {
  title: string;
  providerId?: string;
  model?: string;
  personaId?: string;
}): Promise<Conversation> {
  return post<Conversation>('/api/conversations', input);
}

export interface AppendAgentMessageInput {
  content: string;
  providerId?: string;
  model?: string;
  personaId?: string;
  meta?: Record<string, unknown>;
}

/** 向已有会话追加 assistant 消息（Round 8 新后端接口） */
export async function appendAgentMessage(
  conversationId: string,
  input: AppendAgentMessageInput,
): Promise<{ message: ChatMessage; conversationId: string }> {
  return post<{ message: ChatMessage; conversationId: string }>(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
    role: 'assistant',
    ...input,
  });
}

export interface AgentSavedDoc {
  id: string;
  name: string;
  createdAt: number;
}

export interface SaveAgentDocResult {
  ok: boolean;
  doc?: AgentSavedDoc;
  error?: string;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function stamp(date = new Date()): string {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}`;
}

function truncate(text: string | undefined, max: number): string {
  const value = (text ?? '').trim();
  if (!value) return '';
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function statusLabel(status: string): string {
  if (status === 'done') return '✓ 完成';
  if (status === 'error') return '✗ 失败';
  if (status === 'running') return '进行中';
  return '等待';
}

function durationOf(step: { startedAt?: number; endedAt?: number }): string {
  if (!step.startedAt || !step.endedAt || step.endedAt < step.startedAt) return '';
  const ms = step.endedAt - step.startedAt;
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** 归档文件名：联网创作-95式-20261123-2345.md */
export function buildAgentDocName(result: AgentIllustrationResult, at = new Date()): string {
  const label = result.parsed?.character || result.parsed?.game || '角色插画';
  const safe = label.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40);
  return `联网创作-${safe}-${stamp(at)}.md`;
}

/** 结果 → 可长期保存的 Markdown（解析 / 来源 / 提示词 / 图片 / 流水线） */
export function buildAgentDocText(result: AgentIllustrationResult, at = new Date()): string {
  const parsed = result.parsed;
  const titleParts = [parsed?.game, parsed?.character].filter(Boolean).join(' · ');
  const lines: string[] = [];

  lines.push(`# 联网创作结果${titleParts ? ` · ${titleParts}` : ''}`);
  lines.push('');
  lines.push(`> 由星巢「联网创作 Agent」自动归档 · ${at.toLocaleString('zh-CN', { hour12: false })}`);
  lines.push(`> 原始指令：${result.instruction}`);
  lines.push('');

  lines.push('## 角色解析');
  if (parsed) {
    if (parsed.game) lines.push(`- 作品：${parsed.game}`);
    if (parsed.character) lines.push(`- 角色：${parsed.character}`);
    if (parsed.extra) lines.push(`- 补充：${truncate(parsed.extra, 400)}`);
  }
  if (!parsed?.game && !parsed?.character && !parsed?.extra) lines.push('- 未解析出明确的作品 / 角色');
  lines.push('');

  lines.push(`## 参考来源（${result.sources.length} 条）`);
  if (result.sources.length) {
    for (const [index, source] of result.sources.entries()) {
      const site = source.site || source.url;
      lines.push(`${index + 1}. [${source.title || source.url}](${source.url}) · ${site}`);
    }
  } else {
    lines.push('- 本次运行没有命中可用来源');
  }
  lines.push('');

  lines.push(`## 参考立绘（${result.references.length} 张）`);
  if (result.references.length) {
    for (const [index, url] of result.references.entries()) {
      lines.push(`- [参考图 ${index + 1}](${url})`);
    }
  } else {
    lines.push('- 未提取到参考立绘');
  }
  lines.push('');

  lines.push('## 提示词');
  if (result.prompt) {
    lines.push(`- 正向：${result.prompt.positive || '—'}`);
    lines.push(`- 负向：${result.prompt.negative || '—'}`);
    lines.push(`- 风格：${result.prompt.style || '—'}`);
    lines.push(`- 标签：${result.prompt.tags?.length ? result.prompt.tags.join('、') : '—'}`);
    if (result.prompt.summary) lines.push(`- 摘要：${result.prompt.summary}`);
  } else {
    lines.push('- 未生成提示词');
  }
  lines.push('');

  lines.push(`## 生成插画（${result.images.length} 张${result.demo ? ' · 演示引擎' : ''}）`);
  if (result.images.length) {
    for (const [index, url] of result.images.entries()) {
      lines.push(`![生成插画 ${index + 1}](${url})`);
      lines.push('');
      lines.push(`原图：${url}`);
      lines.push('');
    }
  } else {
    lines.push('- 未生成图片');
  }
  if (result.jobId) lines.push(`- 图像任务：\`${result.jobId}\`（可在「图像工作室」或「创作画廊」查看）`);
  lines.push('');

  lines.push('## 流水线');
  for (const step of result.steps) {
    const duration = durationOf(step);
    lines.push(
      `- ${step.title || step.id}：${statusLabel(step.status)}${duration ? ` · ${duration}` : ''}${step.detail ? ` · ${truncate(step.detail, 160)}` : ''}`,
    );
  }
  lines.push('');
  lines.push('---');
  lines.push('> 说明：这是联网创作 Agent 的归档文档；摘要消息会单独写入会话，刷新后仍可查看。');
  return lines.join('\n');
}

/** 通用：把任意 Markdown 存为文档（批量创作等复用），失败不抛错 */
export async function saveTextAsDoc(name: string, text: string, at = new Date()): Promise<SaveAgentDocResult> {
  try {
    const record = await post<DocRecord>('/api/docs/paste', { name, text });
    if (!record?.id) return { ok: false, error: '文档服务没有返回文档 id' };
    return { ok: true, doc: { id: record.id, name: record.name, createdAt: record.createdAt ?? at.getTime() } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '保存文档失败' };
  }
}

/** 把结果保存为文档（POST /api/docs/paste），失败不抛错，交给 UI 展示与重试 */
export async function saveAgentRunAsDoc(result: AgentIllustrationResult, at = new Date()): Promise<SaveAgentDocResult> {
  return saveTextAsDoc(buildAgentDocName(result, at), buildAgentDocText(result, at), at);
}
