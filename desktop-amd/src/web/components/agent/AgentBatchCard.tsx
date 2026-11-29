import { useState } from 'react';
import { Button, Chip, copyText, useToast } from '../ui.tsx';
import { Icon } from '../icons.tsx';
import { navigate } from '../../lib/router.ts';
import { formatTime } from '../../lib/api.ts';
import type { AgentSavedDoc } from './agentPersist.ts';
import {
  batchItemAdvice,
  batchItemImages,
  batchItemReferences,
  batchItemSources,
  batchStepTitle,
  type AgentBatchItem,
  type AgentBatchOptions,
  type AgentBatchSnapshot,
} from './agentBatchApi.ts';
import { AGENT_STEP_TITLES } from './steps.ts';

/* ==========================================================================
 * 批量角色插画卡片：每行子任务状态 / 来源数 / 参考图数 / 成品缩略图
 * 支持取消（停止轮询）、重试失败项（新建失败项批次）、写入当前会话、保存为文档
 * ========================================================================== */

export type AgentBatchUiStatus = 'starting' | 'running' | 'done' | 'cancelled' | 'error';

export interface AgentBatchState {
  localId: string;
  batchId?: string;
  status: AgentBatchUiStatus;
  instructions: string[];
  options: AgentBatchOptions;
  createdAt: number;
  snapshot?: AgentBatchSnapshot;
  error?: string;
  /** 轮询偶发失败提示（不影响继续轮询） */
  pollError?: string;
  // 持久化
  savedDoc?: AgentSavedDoc;
  savingDoc?: boolean;
  saveDocError?: string;
  savedMessage?: { id: string; conversationId: string };
  savingMessage?: boolean;
  saveMessageError?: string;
  /** true = 从「历史批次」载入的只读快照（运行中的历史批次仍可取消） */
  history?: boolean;
  /** 后端 cancel 接口返回的统计（canceled 数 / 是否仍有运行中子任务） */
  cancelResult?: { canceled: number; running: boolean; note?: string };
}

export function createBatchState(instructions: string[], options: AgentBatchOptions): AgentBatchState {
  return {
    localId: `batch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    status: 'starting',
    instructions,
    options,
    createdAt: Date.now(),
  };
}

export interface AgentBatchCardProps {
  batch: AgentBatchState;
  onCancel: () => void;
  onRetryFailed: () => void;
  onSaveDoc: () => void;
  onSaveConversation: () => void;
  /** 历史批次面板载入的只读快照 */
  readonly?: boolean;
}

const STATUS_TEXT: Record<AgentBatchUiStatus, string> = {
  starting: '准备中',
  running: '进行中',
  done: '已完成',
  cancelled: '已取消',
  error: '失败',
};

function BatchGlyph({ status }: { status: AgentBatchItem['status'] }) {
  if (status === 'running') return <span className="spinner agent-chip-spinner" aria-label="进行中" />;
  if (status === 'succeeded') {
    return (
      <span className="agent-step-icon done" aria-label="完成">
        <Icon name="check" size={11} />
      </span>
    );
  }
  if (status === 'failed') {
    return (
      <span className="agent-step-icon error" aria-label="失败">
        <Icon name="close" size={11} />
      </span>
    );
  }
  return <span className="agent-step-icon pending" aria-label="等待中" />;
}

/** batch id 展示：保留 batch_ 前缀与前 6 位（如 batch_5fdb…）；短 id 完整显示（如 batch_qa_r17） */
function shortBatchId(id: string): string {
  const body = id.startsWith('batch_') ? id.slice('batch_'.length) : id;
  return body.length > 6 ? `batch_${body.slice(0, 6)}…` : `batch_${body}`;
}

function itemStatusLabel(item: AgentBatchItem): string {
  if (item.status === 'succeeded') return '完成';
  if (item.status === 'failed') return '失败';
  if (item.status === 'canceled') return '已取消';
  if (item.status === 'running') return '进行中';
  return '等待';
}

export function AgentBatchCard({ batch, onCancel, onRetryFailed, onSaveDoc, onSaveConversation, readonly }: AgentBatchCardProps) {
  const [preview, setPreview] = useState<{ url: string; alt: string } | null>(null);
  const { push } = useToast();
  const snapshot = batch.snapshot;
  const total = snapshot?.total ?? batch.instructions.length;
  const completed = snapshot?.completed ?? 0;
  const failedCount = snapshot?.failed ?? 0;
  const canceledCount = snapshot?.canceled ?? 0;
  const finished = completed + failedCount + canceledCount;
  const running = batch.status === 'starting' || batch.status === 'running';
  const isHistory = readonly || batch.history === true;
  const items: AgentBatchItem[] =
    snapshot?.items ??
    batch.instructions.map((instruction, index) => ({
      index,
      instruction,
      status: 'pending',
      progress: 0,
      steps: [],
    })) as AgentBatchItem[];
  const hasImages = items.some((item) => batchItemImages(item).length > 0);

  const copyTextSafe = (text: string, label: string) => {
    void copyText(text).then((ok) => push(ok ? 'ok' : 'err', ok ? `${label}已复制` : '复制失败'));
  };

  return (
    <section
      className="card agent-card agent-batch-card"
      role="region"
      aria-label="批量角色插画"
      aria-busy={running}
      data-testid="agent-batch-card"
      data-status={batch.status}
    >
      <header className="agent-card-head">
        <div className="agent-card-title">
          <Icon name="spark" size={15} />
          <span>批量创作</span>
          {isHistory ? <Chip tone="accent">历史批次</Chip> : null}
          <Chip tone={batch.status === 'done' ? 'ok' : batch.status === 'error' ? 'err' : batch.status === 'cancelled' ? 'warn' : 'default'}>
            {running ? <span className="spinner agent-chip-spinner" /> : null}
            {STATUS_TEXT[batch.status]}
          </Chip>
          <span className="tiny muted">
            {finished}/{total} 完成{failedCount ? ` · ${failedCount} 失败` : ''}
            {canceledCount ? ` · ${canceledCount} 已取消` : ''} · {formatTime(batch.createdAt)}
          </span>
          {batch.batchId ? (
            <span className="tiny muted mono" title={batch.batchId}>
              {shortBatchId(batch.batchId)}
            </span>
          ) : null}
        </div>
        <div className="agent-card-actions">
          {running ? (
            <Button
              size="sm"
              variant="danger"
              icon="stop"
              onClick={onCancel}
              aria-label="取消批量创作（后端取消待执行子任务）"
              title="调用后端取消接口：待执行的子任务立即取消，正在跑的允许完成"
            >
              {isHistory ? '取消批次' : '取消'}
            </Button>
          ) : null}
          {failedCount > 0 && !running && !isHistory ? (
            <Button size="sm" icon="refresh" onClick={onRetryFailed} aria-label="重试失败项">
              重试失败项（{failedCount}）
            </Button>
          ) : null}
        </div>
      </header>

      <div className="agent-progress" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={finished} aria-label={`批量进度 ${finished}/${total}`}>
        <i style={{ width: `${total ? (finished / total) * 100 : 0}%` }} />
      </div>

      {batch.error && batch.status !== 'cancelled' ? (
        <div className="agent-error" role="alert">
          <div className="agent-error-head">
            <Icon name="close" size={14} />
            <strong>批量任务失败</strong>
          </div>
          <div className="agent-error-message">{batch.error}</div>
        </div>
      ) : null}
      {batch.cancelResult ? (
        <div className="agent-batch-cancel-result" data-testid="agent-batch-cancel-result">
          <Icon name="stop" size={13} />
          <span>
            取消结果：已取消 {batch.cancelResult.canceled} 个待执行子任务 ·{' '}
            {batch.cancelResult.running ? '仍有子任务在运行（允许完成）' : '没有运行中的子任务'}
            {batch.cancelResult.note ? ` · ${batch.cancelResult.note}` : ''}
          </span>
        </div>
      ) : null}
      {batch.pollError ? <div className="tiny muted">轮询暂时失败：{batch.pollError}（仍在重试）</div> : null}

      <ol className="agent-batch-items">
        {items.map((item) => {
          const advice = item.status === 'failed' ? batchItemAdvice(item) : null;
          const images = batchItemImages(item);
          const sources = batchItemSources(item);
          const refs = batchItemReferences(item);
          const stepTitle = batchStepTitle(item);
          return (
            <li key={item.index} className={`agent-batch-item ${item.status}`} data-testid="agent-batch-item" data-index={item.index} data-status={item.status}>
              <div className="agent-batch-item-head">
                <BatchGlyph status={item.status} />
                <span className="agent-batch-item-index">#{item.index + 1}</span>
                <strong className="agent-batch-item-title" title={item.instruction}>
                  {item.instruction}
                </strong>
                <span className="spacer" />
                <Chip tone={item.status === 'succeeded' ? 'ok' : item.status === 'failed' ? 'err' : 'default'}>{itemStatusLabel(item)}</Chip>
              </div>

              {item.status === 'running' || item.status === 'pending' ? (
                <>
                  <div className="agent-progress agent-batch-item-progress">
                    <i style={{ width: `${Math.max(2, Math.round((item.progress ?? 0) * 100))}%` }} />
                  </div>
                  <div className="tiny muted">{stepTitle || (item.status === 'pending' ? '排队中，等待前一个角色完成' : '正在执行')}</div>
                </>
              ) : null}

              {item.status === 'canceled' ? (
                <div className="tiny muted agent-batch-item-canceled" data-testid="agent-batch-item-canceled">
                  已取消{item.error ? `：${item.error}` : '（尚未开始）'}
                </div>
              ) : null}

              {item.status === 'failed' ? (
                <div className="agent-error agent-batch-item-error" data-testid="agent-batch-item-error">
                  <div className="agent-error-message">{item.error || '未知错误'}</div>
                  {advice ? (
                    <>
                      <div className="agent-error-hint">
                        <Icon name="bolt" size={13} />
                        <span>{advice.hint}</span>
                      </div>
                      <div className="agent-error-retry">
                        <Icon name="refresh" size={13} />
                        <span>重试策略：{advice.retry}</span>
                      </div>
                    </>
                  ) : null}
                </div>
              ) : null}

              {item.status === 'succeeded' ? (
                <div className="agent-batch-item-result">
                  {images.length ? (
                    <div className="agent-batch-thumbs">
                      {images.map((url, imageIndex) => (
                        <button
                          key={`${url}-${imageIndex}`}
                          type="button"
                          className="agent-batch-thumb"
                          onClick={() => setPreview({ url, alt: `#${item.index + 1} 生成插画 ${imageIndex + 1}` })}
                          aria-label={`放大查看第 ${item.index + 1} 个角色的生成插画`}
                        >
                          <img src={url} alt={`#${item.index + 1} 生成插画`} loading="lazy" />
                        </button>
                      ))}
                    </div>
                  ) : (
                    <span className="tiny muted">无图片</span>
                  )}
                  <div className="agent-batch-meta">
                    <Chip>{sources.length} 条来源</Chip>
                    <Chip>{refs.length} 张参考图</Chip>
                    {item.result?.demo ? <Chip tone="warn">演示引擎</Chip> : null}
                    <span className="spacer" />
                    {item.result?.jobId ? (
                      <button
                        type="button"
                        className="agent-mode-link agent-batch-primary"
                        onClick={() => navigate(`/gallery?job=${encodeURIComponent(item.result!.jobId!)}`)}
                        title="在画廊中定位本次结果"
                      >
                        在画廊中定位本次结果
                      </button>
                    ) : null}
                    <details className="agent-step-detail agent-batch-more">
                      <summary>更多</summary>
                      <div className="agent-step-detail-body agent-batch-more-body">
                        {sources.length ? (
                          <button
                            type="button"
                            className="agent-mode-link"
                            onClick={() => copyTextSafe(sources.map((source) => source.url).join('\n'), '来源链接')}
                          >
                            复制来源链接
                          </button>
                        ) : null}
                        {(item.steps.length ? item.steps : []).map((step) => (
                          <div key={step.id}>
                            {AGENT_STEP_TITLES[step.id] ?? step.title}：{step.status === 'done' ? '完成' : step.status === 'error' ? '失败' : step.status === 'running' ? '进行中' : '等待'}
                          </div>
                        ))}
                        {!item.steps.length ? <div>暂无步骤信息</div> : null}
                      </div>
                    </details>
                  </div>
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>

      {!running && hasImages ? (
        <div className="agent-batch-persist">
          <div className="agent-conversation" data-testid="agent-batch-conversation">
            {batch.savingMessage ? (
              <>
                <span className="spinner agent-chip-spinner" />
                <span>正在把批量结果写入当前会话…</span>
              </>
            ) : batch.savedMessage ? (
              <>
                <Icon name="check" size={13} />
                <Chip tone="ok">已写入当前会话</Chip>
                <span className="tiny muted">一条汇总消息，含每个角色的图片链接</span>
                <span className="spacer" />
                <Button
                  size="sm"
                  variant="ghost"
                  icon="chat"
                  onClick={() => navigate(`/chat?c=${encodeURIComponent(batch.savedMessage!.conversationId)}`)}
                  title="打开写入该汇总的会话"
                >
                  查看会话
                </Button>
              </>
            ) : batch.saveMessageError ? (
              <>
                <Icon name="bolt" size={13} />
                <span>写入会话失败：{batch.saveMessageError}</span>
                <Button size="sm" variant="ghost" icon="refresh" onClick={onSaveConversation} aria-label="重试写入当前会话">
                  重试写入
                </Button>
              </>
            ) : (
              <>
                <Icon name="chat" size={13} />
                <span>把批量结果作为一条汇总消息写入当前会话</span>
                <span className="spacer" />
                <Button size="sm" icon="send" onClick={onSaveConversation} aria-label="写入当前会话">
                  写入当前会话
                </Button>
              </>
            )}
          </div>

          <div className={`agent-archive ${batch.savedDoc ? 'saved' : batch.saveDocError ? 'failed' : ''}`} data-testid="agent-batch-archive">
            {batch.savingDoc ? (
              <>
                <span className="spinner agent-chip-spinner" />
                <span>正在把批量结果保存为文档…</span>
              </>
            ) : batch.savedDoc ? (
              <>
                <Icon name="doc" size={13} />
                <span>已保存为文档：</span>
                <button type="button" className="agent-mode-link" onClick={() => navigate(`/docs?doc=${encodeURIComponent(batch.savedDoc!.id)}`)}>
                  {batch.savedDoc.name}
                </button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="copy"
                  onClick={() =>
                    copyTextSafe(`${window.location.origin}${window.location.pathname}#/docs?doc=${batch.savedDoc!.id}`, '文档链接')
                  }
                  title="复制文档链接"
                >
                  复制链接
                </Button>
              </>
            ) : (
              <>
                <Icon name="doc" size={13} />
                <span>把每个角色的解析/提示词/图片保存为文档</span>
                <span className="spacer" />
                <Button size="sm" icon="download" onClick={onSaveDoc} aria-label="保存为文档">
                  保存为文档
                </Button>
              </>
            )}
          </div>
        </div>
      ) : null}

      <footer className="agent-card-foot">
        <span className="tiny muted">
          {running
            ? '逐条顺序执行；单条失败不影响后续。「取消」会调用后端取消接口（待执行子任务立即取消，正在跑的允许完成）。'
            : isHistory
              ? '历史批次只读快照（来自后端持久化 batches.jsonl）；可写入当前会话或保存为文档长期查看。'
              : '批量结果仅在本页展示，可写入当前会话或保存为文档长期查看。'}
        </span>
      </footer>

      {preview ? (
        <div className="overlay agent-lightbox" onClick={() => setPreview(null)} role="dialog" aria-modal="true" aria-label="图片预览">
          <div className="agent-lightbox-inner" onClick={(event) => event.stopPropagation()}>
            <img src={preview.url} alt={preview.alt} />
            <div className="agent-lightbox-bar">
              <span className="tiny">{preview.alt}</span>
              <span className="spacer" />
              <a className="btn btn-sm btn-ghost" href={preview.url} target="_blank" rel="noreferrer noopener">
                打开原图
              </a>
              <Button size="sm" variant="ghost" icon="close" onClick={() => setPreview(null)} aria-label="关闭图片预览" autoFocus>
                关闭
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
