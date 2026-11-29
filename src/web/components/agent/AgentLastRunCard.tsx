import { useState } from 'react';
import type { AgentIllustrationResult, AgentPromptPack, AgentSource } from '../../../shared/types.ts';
import { formatTime, loadLocal, saveLocal } from '../../lib/api.ts';
import { navigate } from '../../lib/router.ts';
import { Button, Chip, useToast } from '../ui.tsx';
import { Icon } from '../icons.tsx';
import { buildAgentSummary, type AgentRunState } from './AgentRunCard.tsx';

/* ==========================================================================
 * 「上次联网创作结果（已结束）」—— localStorage 缓存卡
 *
 * 背景：会话消息还没有后端 append 接口，刷新后对话历史里只剩用户消息。
 * 这里把最近一次成功结果压缩后存进 localStorage（只保留 URL / 摘要，剔除 data: 大图），
 * 打开非空会话时若没有当前卡片，就展示一张可折叠的「上次结果」，支持查看详情与去归档。
 * 存储键：localStorage['starnest.agent.lastRun']（loadLocal/saveLocal 自动加 starnest. 前缀）
 * ========================================================================== */

export const LAST_RUN_STORAGE_KEY = 'agent.lastRun';
const SNAPSHOT_VERSION = 1;
const MAX_SUMMARY_CHARS = 4000;
const MAX_URL_CHARS = 500;

export interface AgentLastRunSnapshot {
  version: number;
  id: string;
  instruction: string;
  status: 'done';
  startedAt: number;
  endedAt?: number;
  parsed?: AgentIllustrationResult['parsed'];
  sources: AgentSource[];
  references: string[];
  prompt: AgentPromptPack | null;
  images: string[];
  jobId?: string;
  demo: boolean;
  /** buildAgentSummary 生成的摘要（已剔除 data: 大图、截断到 4000 字） */
  summary: string;
  doc?: { id: string; name: string };
  /** 摘要已写入会话时记录（用于与真实落库去重，避免重复展示） */
  persisted?: boolean;
  conversationId?: string;
}

/** 可安全写入 localStorage 的 URL：http(s) 或站内相对路径；排除 data: 内联大图 */
function isStorableUrl(url: string | undefined): url is string {
  if (!url || url.length > MAX_URL_CHARS) return false;
  return /^(https?:\/\/|\/)/i.test(url);
}

function truncate(text: string | undefined, max: number): string {
  const value = (text ?? '').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** 把完成态 run 压缩成可缓存的快照（仅 url/摘要，不含日志、步骤明细、大图） */
export function buildLastRunSnapshot(run: AgentRunState): AgentLastRunSnapshot | null {
  if (run.status !== 'done' || !run.result) return null;
  const result = run.result;
  const prompt = run.prompt
    ? {
        positive: truncate(run.prompt.positive, 800),
        negative: truncate(run.prompt.negative, 400),
        style: truncate(run.prompt.style, 120),
        tags: (run.prompt.tags ?? []).slice(0, 16).map((tag) => truncate(tag, 60)),
        summary: truncate(run.prompt.summary, 300),
      }
    : null;
  const summary = buildAgentSummary(run)
    .replace(/!\[[^\]]*\]\(data:[^)]*\)/g, '（内联图片已省略，完整图见归档文档）')
    .slice(0, MAX_SUMMARY_CHARS);
  return {
    version: SNAPSHOT_VERSION,
    id: run.id,
    instruction: run.instruction,
    status: 'done',
    startedAt: run.startedAt,
    endedAt: run.endedAt ?? result.endedAt,
    parsed: result.parsed ?? run.parsed,
    sources: (result.sources ?? run.sources).slice(0, 5).map((source) => ({
      title: truncate(source.title || source.url, 120),
      url: source.url,
      site: source.site,
    })),
    references: (result.references ?? run.references).filter(isStorableUrl).slice(0, 4),
    prompt,
    images: (result.images ?? run.images).filter(isStorableUrl).slice(0, 2),
    jobId: result.jobId ?? run.jobId,
    demo: result.demo ?? run.demo,
    summary,
    doc: run.savedDoc ? { id: run.savedDoc.id, name: run.savedDoc.name } : undefined,
    persisted: Boolean(run.savedMessage),
    conversationId: run.savedMessage?.conversationId,
  };
}

/** 读取缓存快照（脏数据/旧版本返回 null） */
export function loadLastRunSnapshot(): AgentLastRunSnapshot | null {
  const raw = loadLocal<unknown>(LAST_RUN_STORAGE_KEY, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== SNAPSHOT_VERSION) return null;
  if (typeof record.id !== 'string' || !record.id) return null;
  if (typeof record.instruction !== 'string') return null;
  if (record.status !== 'done') return null;
  if (!Array.isArray(record.sources) || !Array.isArray(record.images) || !Array.isArray(record.references)) return null;
  return raw as AgentLastRunSnapshot;
}

/** 写入缓存（失败静默，不影响 UI） */
export function saveLastRunSnapshot(snapshot: AgentLastRunSnapshot): void {
  saveLocal(LAST_RUN_STORAGE_KEY, snapshot);
}

export interface AgentLastRunCardProps {
  snapshot: AgentLastRunSnapshot;
  onDismiss?: () => void;
}

/** 折叠卡：默认只显示标题与「查看详情 / 去归档」，展开后展示解析、来源、提示词、图片与归档入口 */
export function AgentLastRunCard({ snapshot, onDismiss }: AgentLastRunCardProps) {
  const [expanded, setExpanded] = useState(false);
  const { push } = useToast();
  const title =
    [snapshot.parsed?.game, snapshot.parsed?.character].filter(Boolean).join(' · ') || snapshot.prompt?.style || '角色插画';
  const endedAt = snapshot.endedAt ?? snapshot.startedAt;

  const openArchive = () => {
    if (snapshot.doc) {
      navigate(`/docs?doc=${encodeURIComponent(snapshot.doc.id)}`);
      return;
    }
    push('info', '这次结果没有归档文档，可在对话里重新生成或到文档工作室查看历史归档');
  };

  return (
    <section className="agent-last-run" aria-label="上次联网创作结果" data-testid="agent-last-run">
      <div className="agent-last-run-head">
        <Icon name="spark" size={14} />
        <strong>上次联网创作结果（已结束）</strong>
        {snapshot.demo ? <Chip tone="warn">演示引擎</Chip> : null}
        <span className="tiny muted">
          {title} · {formatTime(endedAt)}
        </span>
        <span className="spacer" />
        <Button
          size="sm"
          variant="ghost"
          icon={expanded ? 'close' : 'eye'}
          aria-expanded={expanded}
          aria-controls="agent-last-run-detail"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起详情' : '查看详情'}
        </Button>
        <Button size="sm" variant="ghost" icon="doc" onClick={openArchive} aria-label="去归档文档查看上次结果">
          去归档
        </Button>
        {onDismiss ? (
          <Button
            size="sm"
            variant="ghost"
            icon="close"
            aria-label="隐藏上次联网创作结果"
            title="隐藏这张缓存卡片（不会删除归档文档）"
            onClick={onDismiss}
          />
        ) : null}
      </div>

      {expanded ? (
        <div className="agent-last-run-body" id="agent-last-run-detail">
          <div className="tiny muted">原始指令：{snapshot.instruction}</div>

          {snapshot.parsed ? (
            <div className="agent-last-run-row">
              <strong>角色解析</strong>
              <span>
                {[snapshot.parsed.game, snapshot.parsed.character, snapshot.parsed.extra].filter(Boolean).join(' · ') || '—'}
              </span>
            </div>
          ) : null}

          {snapshot.sources.length ? (
            <div className="agent-last-run-row">
              <strong>参考来源</strong>
              <ul className="agent-sources">
                {snapshot.sources.map((source, index) => (
                  <li key={`${source.url}-${index}`}>
                    <a className="agent-source" href={source.url} target="_blank" rel="noreferrer noopener">
                      <span className="agent-source-title">{source.title || source.url}</span>
                      <span className="agent-source-domain">{source.site ?? ''}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {snapshot.prompt ? (
            <div className="agent-last-run-row">
              <strong>提示词摘要</strong>
              <span>{snapshot.prompt.summary || snapshot.prompt.positive}</span>
            </div>
          ) : null}

          {snapshot.images.length ? (
            <div className="agent-last-run-row">
              <strong>生成插画</strong>
              <div className="agent-last-run-images">
                {snapshot.images.map((url, index) => (
                  <a key={`${url}-${index}`} href={url} target="_blank" rel="noreferrer noopener" title="打开原图">
                    <img src={url} alt={`上次生成插画 ${index + 1}`} loading="lazy" />
                  </a>
                ))}
              </div>
            </div>
          ) : null}

          <div className="agent-last-run-row">
            <strong>结果归档</strong>
            {snapshot.doc ? (
              <button type="button" className="agent-mode-link" onClick={openArchive}>
                {snapshot.doc.name}（文档工作室）
              </button>
            ) : (
              <span className="tiny muted">本次结果未归档</span>
            )}
          </div>

          {snapshot.jobId ? (
            <div className="agent-last-run-row">
              <strong>图像任务</strong>
              <span className="mono tiny">{snapshot.jobId}</span>
            </div>
          ) : null}

          <div className="tiny muted">
            {snapshot.persisted
              ? '本次摘要已写入会话，以上缓存仅用于本机概览；完整内容以会话消息与归档文档为准。'
              : '仅保存在本机浏览器（localStorage），不占对话历史；图片只存 URL、大图已截断，完整内容以归档文档为准。'}
          </div>
        </div>
      ) : null}
    </section>
  );
}
