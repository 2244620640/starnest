import { useEffect, useMemo, useState } from 'react';
import type {
  AgentIllustrationResult,
  AgentPromptPack,
  AgentSource,
  AgentStep,
} from '../../../shared/types.ts';
import { navigate } from '../../lib/router.ts';
import { formatTime } from '../../lib/api.ts';
import { Button, Chip, copyText, useToast } from '../ui.tsx';
import { Icon } from '../icons.tsx';
import { AGENT_STEP_HINTS, AGENT_STEP_TITLES, stepProgress } from './steps.ts';
import { formatAgentDuration, isAgentNotReadyMessage } from './agentApi.ts';
import type { AgentSavedDoc } from './agentPersist.ts';

/* ==========================================================================
 * AgentRunCard —— 联网创作进度卡片
 * 7 步时间线 / 实时日志 / 来源 / 参考图 / 提示词复制 / 生成图 / 失败与中止 / 摘要
 * ========================================================================== */

export type AgentRunStatus = 'running' | 'done' | 'error' | 'stopped';

export interface AgentLogLine {
  text: string;
  at: number;
}

export interface AgentRunState {
  id: string;
  instruction: string;
  status: AgentRunStatus;
  steps: AgentStep[];
  logs: AgentLogLine[];
  /** 最新一行日志，实时显示在时间线下方 */
  latestLog?: string;
  sources: AgentSource[];
  references: string[];
  prompt: AgentPromptPack | null;
  images: string[];
  jobId?: string;
  demo: boolean;
  error?: string;
  errorHint?: string;
  /** 错误矩阵里的「重试策略」文案（400/404/409/超时各自不同） */
  retryHint?: string;
  /** 后端接口未就绪（404/未挂载），用于展示「去设置检查」等降级操作 */
  notReady?: boolean;
  parsed?: AgentIllustrationResult['parsed'];
  /** 完成后自动归档到文档工作室的文档（/api/docs/paste） */
  savedDoc?: AgentSavedDoc;
  savingDoc?: boolean;
  saveDocError?: string;
  /** 摘要写入当前会话（POST /api/conversations/:id/messages） */
  savedMessage?: { id: string; conversationId: string };
  savingMessage?: boolean;
  saveMessageError?: string;
  startedAt: number;
  endedAt?: number;
  result?: AgentIllustrationResult;
}

export interface AgentRunCardProps {
  run: AgentRunState;
  onStop?: () => void;
  onRetry?: () => void;
  onSendAsChat?: () => void;
  /** 归档失败后的重试入口（Chat.tsx 里调用 /api/docs/paste） */
  onSaveDoc?: () => void;
  /** 写入会话失败后的重试入口（Chat.tsx 里调用 /api/conversations/:id/messages） */
  onSaveMessage?: () => void;
  /** 打开「运行历史」弹窗（最近 10 条 runs） */
  onOpenHistory?: () => void;
}

const STATUS_TEXT: Record<AgentRunStatus, string> = {
  running: '进行中',
  done: '完成',
  error: '失败',
  stopped: '已停止',
};

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return url.replace(/^https?:\/\//i, '').split('/')[0] || url;
  }
}

function truncate(text: string | undefined, max: number): string {
  const value = (text ?? '').trim();
  if (!value) return '';
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function StepGlyph({ status }: { status: AgentStep['status'] }) {
  if (status === 'running') return <span className="spinner agent-step-spinner" aria-label="进行中" />;
  if (status === 'done') {
    return (
      <span className="agent-step-icon done" aria-label="完成">
        <Icon name="check" size={11} />
      </span>
    );
  }
  if (status === 'error') {
    return (
      <span className="agent-step-icon error" aria-label="失败">
        <Icon name="close" size={11} />
      </span>
    );
  }
  return <span className="agent-step-icon pending" aria-label="等待中" />;
}

function CopyButton({ text, label, disabled }: { text: string; label: string; disabled?: boolean }) {
  const { push } = useToast();
  return (
    <Button
      size="sm"
      variant="ghost"
      icon="copy"
      disabled={disabled || !text}
      title={`复制${label}`}
      aria-label={`复制${label}`}
      onClick={() => {
        void copyText(text).then((ok) => push(ok ? 'ok' : 'err', ok ? `${label}已复制` : '复制失败，请手动选择文本'));
      }}
    >
      复制
    </Button>
  );
}

function PromptField({ label, value }: { label: string; value: string }) {
  return (
    <div className="agent-prompt-row">
      <span className="agent-prompt-label">{label}</span>
      <code className="agent-prompt-text">{value || '—'}</code>
      <CopyButton text={value} label={`${label}提示词`} />
    </div>
  );
}

export function AgentRunCard({ run, onStop, onRetry, onSendAsChat, onSaveDoc, onSaveMessage, onOpenHistory }: AgentRunCardProps) {
  const [preview, setPreview] = useState<{ url: string; alt: string } | null>(null);
  const [broken, setBroken] = useState<Record<string, boolean>>({});
  const { push } = useToast();

  const progress = stepProgress(run.steps);
  const runningIndex = run.steps.findIndex((step) => step.status === 'running');
  const currentStep = runningIndex >= 0 ? run.steps[runningIndex] : undefined;
  const duration = formatAgentDuration((run.endedAt ?? Date.now()) - run.startedAt);
  const notReady = Boolean(run.notReady || isAgentNotReadyMessage(run.error));

  useEffect(() => {
    if (!preview) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPreview(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [preview]);

  const promptText = useMemo(() => {
    if (!run.prompt) return '';
    const tags = run.prompt.tags?.length ? run.prompt.tags.join(', ') : '';
    return [
      `正向提示词：${run.prompt.positive}`,
      `负向提示词：${run.prompt.negative}`,
      run.prompt.style ? `风格：${run.prompt.style}` : '',
      tags ? `标签：${tags}` : '',
      run.prompt.summary ? `摘要：${run.prompt.summary}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }, [run.prompt]);

  const markBroken = (url: string) => setBroken((prev) => ({ ...prev, [url]: true }));

  const statusTone: 'default' | 'ok' | 'warn' | 'err' =
    run.status === 'done' ? 'ok' : run.status === 'error' ? 'err' : run.status === 'stopped' ? 'warn' : 'default';
  const statusLabel =
    run.status === 'running' && currentStep
      ? `进行中 · 第 ${runningIndex + 1}/${run.steps.length} 步`
      : STATUS_TEXT[run.status];
  /** 屏幕阅读器播报：步骤变化时通过 aria-live 播报一句 */
  const liveStepText =
    run.status === 'running'
      ? currentStep
        ? `第 ${runningIndex + 1}/${run.steps.length} 步：${currentStep.title}，进行中`
        : `联网创作进行中，等待第 1 步开始`
      : run.status === 'done'
        ? `联网创作已完成，共 ${run.steps.length} 步`
        : run.status === 'error'
          ? `联网创作失败：${run.error ?? '未知错误'}`
          : run.status === 'stopped'
            ? '联网创作已停止'
            : '联网创作待启动';

  return (
    <section
      className="card agent-card"
      role="region"
      aria-label="联网创作进度与结果"
      aria-busy={run.status === 'running'}
      data-testid="agent-run-card"
      data-status={run.status}
    >
      <span className="agent-sr-only" aria-live="polite" aria-atomic="true">
        {liveStepText}
      </span>
      <header className="agent-card-head">
        <div className="agent-card-title">
          <Icon name="spark" size={15} />
          <span>联网创作</span>
          {run.demo ? <Chip tone="warn">演示引擎</Chip> : null}
          <Chip tone={statusTone}>
            {run.status === 'running' ? <span className="spinner agent-chip-spinner" /> : null}
            {statusLabel}
          </Chip>
          <span className="tiny muted">{formatTime(run.startedAt)}</span>
          {run.status !== 'running' && duration ? <span className="tiny muted">· {duration}</span> : null}
        </div>
        <div className="agent-card-actions">
          {run.status === 'running' ? (
            <Button
              size="sm"
              variant="danger"
              icon="stop"
              onClick={onStop}
              aria-label="停止联网创作"
              title="中止联网创作（AbortController）"
            >
              停止
            </Button>
          ) : (
            <>
              {onOpenHistory ? (
                <Button size="sm" variant="ghost" icon="book" onClick={onOpenHistory} aria-label="查看运行历史">
                  运行历史
                </Button>
              ) : null}
              <Button size="sm" icon="refresh" onClick={onRetry} aria-label="重试联网创作" title="用同一句指令重新运行">
                重试
              </Button>
            </>
          )}
        </div>
      </header>

      <div
        className="agent-progress"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={progress.total}
        aria-valuenow={progress.done}
        aria-label={`已完成 ${progress.done}/${progress.total} 步`}
      >
        <i style={{ width: `${(progress.done / progress.total) * 100}%` }} />
      </div>

      <ol className="agent-steps">
        {run.steps.map((step, index) => {
          const isCurrent = step.status === 'running';
          const detail = step.detail || (isCurrent ? run.latestLog : undefined) || AGENT_STEP_HINTS[step.id];
          return (
            <li key={step.id} className={`agent-step ${step.status}`} data-step={step.id} data-status={step.status}>
              <span className="agent-step-rail" aria-hidden>
                <StepGlyph status={step.status} />
              </span>
              <div className="agent-step-main">
                <div className="agent-step-head">
                  <span className="agent-step-index">{index + 1}</span>
                  <span className="agent-step-title">{step.title || AGENT_STEP_TITLES[step.id]}</span>
                  {isCurrent && run.latestLog ? <span className="agent-step-live">{truncate(run.latestLog, 90)}</span> : null}
                </div>
                {isCurrent ? (
                  <div className="agent-step-detail-body">{detail}</div>
                ) : detail ? (
                  <details className="agent-step-detail">
                    <summary>详情</summary>
                    <div className="agent-step-detail-body">{detail}</div>
                  </details>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>

      {run.latestLog && run.status === 'running' ? (
        <div className="agent-live-log" aria-live="polite">
          <span className="spinner agent-chip-spinner" />
          <span>{run.latestLog}</span>
        </div>
      ) : null}

      {run.logs.length ? (
        <details className="agent-logs">
          <summary>
            运行日志 <span className="tiny muted">（{run.logs.length} 条，最新在最后）</span>
          </summary>
          <ul className="agent-log-list">
            {run.logs.slice(-60).map((line, index) => (
              <li key={`${line.at}-${index}`}>
                <span className="agent-log-time">{formatTime(line.at)}</span>
                <span>{line.text}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {run.sources.length ? (
        <div className="agent-section" data-testid="agent-sources">
          <div className="agent-section-head">
            <strong>参考来源</strong>
            <Chip>{run.sources.length} 条</Chip>
          </div>
          <ul className="agent-sources">
            {run.sources.map((source, index) => (
              <li key={`${source.url}-${index}`}>
                <a className="agent-source" href={source.url} target="_blank" rel="noreferrer noopener" title={source.url}>
                  <span className="agent-source-title">{source.title || source.url}</span>
                  <span className="agent-source-domain">{source.site || domainOf(source.url)}</span>
                  <Icon name="spark" size={11} />
                </a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {run.references.length ? (
        <div className="agent-section" data-testid="agent-references">
          <div className="agent-section-head">
            <strong>参考立绘</strong>
            <Chip>{run.references.length} 张</Chip>
            <span className="tiny muted">点击放大</span>
          </div>
          <div className="agent-refs">
            {run.references.map((url, index) => (
              <button
                key={`${url}-${index}`}
                type="button"
                className="agent-ref"
                onClick={() => setPreview({ url, alt: `参考立绘 ${index + 1}` })}
                aria-label={`放大查看参考立绘 ${index + 1}`}
                title="点击放大预览"
              >
                {broken[url] ? (
                  <span className="agent-thumb-fallback">
                    <Icon name="image" size={16} /> 加载失败
                  </span>
                ) : (
                  <img src={url} alt={`参考立绘 ${index + 1}`} loading="lazy" onError={() => markBroken(url)} />
                )}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {run.prompt ? (
        <div className="agent-section agent-prompt" data-testid="agent-prompt">
          <div className="agent-section-head">
            <strong>提示词</strong>
            {run.prompt.tags?.length ? <Chip>{run.prompt.tags.length} 个标签</Chip> : null}
            <span className="spacer" />
            <CopyButton text={promptText} label="全部提示词" />
          </div>
          {run.prompt.summary ? (
            <div className="agent-prompt-summary" title={run.prompt.summary}>
              {truncate(run.prompt.summary, 220)}
            </div>
          ) : null}
          <PromptField label="正向" value={run.prompt.positive} />
          <PromptField label="负向" value={run.prompt.negative} />
          <PromptField label="风格" value={run.prompt.style} />
          {run.prompt.tags?.length ? (
            <div className="agent-prompt-row">
              <span className="agent-prompt-label">标签</span>
              <div className="agent-tags">
                {run.prompt.tags.map((tag) => (
                  <span className="agent-tag" key={tag}>
                    {tag}
                  </span>
                ))}
              </div>
              <CopyButton text={run.prompt.tags.join(', ')} label="标签" />
            </div>
          ) : null}
        </div>
      ) : null}

      {run.images.length ? (
        <div className="agent-section" data-testid="agent-images">
          <div className="agent-section-head">
            <strong>生成插画</strong>
            <Chip tone="ok">{run.images.length} 张</Chip>
            <span className="spacer" />
            <Button
              size="sm"
              variant="ghost"
              icon="image"
              onClick={() => navigate(run.jobId ? `/gallery?job=${encodeURIComponent(run.jobId)}` : '/gallery')}
              aria-label="在画廊中定位本次结果"
              title="打开创作画廊并定位本次结果"
            >
              在画廊查看
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon="image"
              onClick={() => navigate(run.jobId ? `/image?job=${encodeURIComponent(run.jobId)}` : '/image')}
              aria-label="在图像工作室打开本次结果"
              title="直接打开本次图像任务"
            >
              在图像工作室打开
            </Button>
            {run.jobId ? (
              <span className="agent-param-note" title="打开创作画廊并定位本次结果">
                在画廊中定位本次结果
              </span>
            ) : null}
          </div>
          <div className="agent-images">
            {run.images.map((url, index) => (
              <figure className="agent-image" key={`${url}-${index}`}>
                {broken[url] ? (
                  <div className="agent-thumb-fallback large">
                    <Icon name="image" size={20} /> 插画加载失败
                  </div>
                ) : (
                  <button
                    type="button"
                    className="agent-image-open"
                    onClick={() => setPreview({ url, alt: `生成插画 ${index + 1}` })}
                    aria-label={`放大查看生成插画 ${index + 1}`}
                  >
                    <img src={url} alt={`生成插画 ${index + 1}`} loading="lazy" onError={() => markBroken(url)} />
                  </button>
                )}
                <figcaption className="agent-image-foot">
                  <span className="tiny muted">#{index + 1}</span>
                  <span className="spacer" />
                  <a className="tiny" href={url} target="_blank" rel="noreferrer noopener">
                    打开原图
                  </a>
                </figcaption>
              </figure>
            ))}
          </div>
        </div>
      ) : null}

      {run.status === 'error' ? (
        <div className="agent-error" role="alert" data-testid="agent-error">
          <div className="agent-error-head">
            <Icon name="close" size={14} />
            <strong>联网创作失败</strong>
            {notReady ? <Chip tone="warn">后端未就绪</Chip> : null}
          </div>
          <div className="agent-error-message">{run.error || '未知错误'}</div>
          {run.errorHint ? (
            <div className="agent-error-hint">
              <Icon name="bolt" size={13} />
              <span>{run.errorHint}</span>
            </div>
          ) : null}
          {run.retryHint ? (
            <div className="agent-error-retry" data-testid="agent-retry-hint">
              <Icon name="refresh" size={13} />
              <span>重试策略：{run.retryHint}</span>
            </div>
          ) : null}
          <div className="agent-error-actions">
            <Button size="sm" icon="refresh" onClick={onRetry} aria-label="重试联网创作">
              重试
            </Button>
            {notReady ? (
              <Button size="sm" variant="ghost" icon="gear" onClick={() => navigate('/settings?s=engines')}>
                去设置检查
              </Button>
            ) : null}
            {onSendAsChat ? (
              <Button size="sm" variant="ghost" icon="chat" onClick={onSendAsChat}>
                用普通对话重发
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {run.status === 'stopped' ? (
        <div className="agent-stopped" data-testid="agent-stopped">
          <Icon name="stop" size={13} />
          <span>已停止本次联网创作。</span>
          <Button size="sm" variant="ghost" icon="refresh" onClick={onRetry}>
            重新运行
          </Button>
        </div>
      ) : null}

      {run.status === 'done' ? (
        <>
          <div className="agent-done-note">
            <Icon name="check" size={13} />
            <span>流水线完成{run.demo ? '（演示引擎，未调用真实 ComfyUI）' : ''}。</span>
            <Button
              size="sm"
              variant="ghost"
              icon="copy"
              onClick={() => {
                const text = run.images[0] ?? run.prompt?.positive ?? '';
                void copyText(text).then((ok) => push(ok ? 'ok' : 'err', ok ? '已复制' : '复制失败'));
              }}
              title={run.images[0] ? '复制图片地址' : '复制正向提示词'}
            >
              {run.images[0] ? '复制图片地址' : '复制提示词'}
            </Button>
          </div>

          <div
            className={`agent-archive ${run.savedDoc ? 'saved' : run.saveDocError ? 'failed' : ''}`}
            data-testid="agent-archive"
            aria-live="polite"
          >
            {run.savingDoc ? (
              <>
                <span className="spinner agent-chip-spinner" />
                <span>正在把解析、来源、提示词与图片归档到文档工作室…</span>
              </>
            ) : run.savedDoc ? (
              <>
                <Icon name="doc" size={13} />
                <span>已归档到文档工作室：</span>
                <button
                  type="button"
                  className="agent-mode-link"
                  onClick={() => navigate(`/docs?doc=${encodeURIComponent(run.savedDoc!.id)}`)}
                  title="打开归档文档"
                >
                  {run.savedDoc.name}
                </button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="copy"
                  onClick={() => {
                    const url = `${window.location.origin}${window.location.pathname}#/docs?doc=${run.savedDoc!.id}`;
                    void copyText(url).then((ok) => push(ok ? 'ok' : 'err', ok ? '文档链接已复制' : '复制失败'));
                  }}
                  title="复制归档文档链接"
                >
                  复制链接
                </Button>
              </>
            ) : (
              <>
                <Icon name="bolt" size={13} />
                <span>结果尚未归档{run.saveDocError ? `：${run.saveDocError}` : ''}</span>
                {onSaveDoc ? (
                  <Button size="sm" variant="ghost" icon="refresh" onClick={onSaveDoc}>
                    重试归档
                  </Button>
                ) : null}
              </>
            )}
          </div>

          <div
            className={`agent-conversation ${run.savedMessage ? 'saved' : run.saveMessageError ? 'failed' : ''}`}
            data-testid="agent-conversation"
            aria-live="polite"
          >
            {run.savingMessage ? (
              <>
                <span className="spinner agent-chip-spinner" />
                <span>正在把摘要写入当前会话…</span>
              </>
            ) : run.savedMessage ? (
              <>
                <Icon name="check" size={13} />
                <Chip tone="ok">已写入当前会话</Chip>
                <span className="tiny muted">刷新后消息仍在，可直接继续追问</span>
                <span className="spacer" />
                <Button
                  size="sm"
                  variant="ghost"
                  icon="chat"
                  onClick={() => navigate(`/chat?c=${encodeURIComponent(run.savedMessage!.conversationId)}`)}
                  title="打开写入该摘要的会话"
                >
                  查看会话
                </Button>
              </>
            ) : run.saveMessageError ? (
              <>
                <Icon name="bolt" size={13} />
                <span>写入会话失败，已保留归档：{run.saveMessageError}</span>
                {onSaveMessage ? (
                  <Button size="sm" variant="ghost" icon="refresh" onClick={onSaveMessage} aria-label="重试写入当前会话">
                    重试写入
                  </Button>
                ) : null}
              </>
            ) : null}
          </div>
        </>
      ) : null}

      <footer className="agent-card-foot">
        <span className="tiny muted">
          {run.status === 'running'
            ? '可随时点「停止」；完成后会写入当前会话并归档到文档工作室。'
            : run.savedMessage
              ? '摘要已写入当前会话（刷新后仍在）；完整内容另存于文档工作室。'
              : run.savedDoc
                ? '完整结果已归档到文档工作室（/docs）；写入会话失败时仍可凭归档长期查看。'
                : '会话与归档均未写入；可在完成后重试。'}
        </span>
        {run.jobId ? <span className="tiny muted mono">job {run.jobId.slice(0, 12)}</span> : null}
      </footer>

      {preview ? (
        <div
          className="overlay agent-lightbox"
          onClick={() => setPreview(null)}
          role="dialog"
          aria-modal="true"
          aria-label="图片预览"
        >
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

/* ------------------------------------------------------------------ 完成后摘要 */

/** 生成一条 assistant 摘要（Markdown）：写会话消息用；卡片里的前端摘要气泡也复用它 */
export function buildAgentSummary(run: AgentRunState, options?: { persisted?: boolean }): string {
  const result = run.result;
  const parsed = result?.parsed ?? run.parsed;
  const persisted = options?.persisted ?? Boolean(run.savedMessage);
  const lines: string[] = [];
  const heading = parsed?.game || parsed?.character || run.prompt?.style || '角色插画';
  lines.push(`**联网创作完成${run.demo ? '（演示引擎）' : ''} · ${heading}**`);

  const parsedParts: string[] = [];
  if (parsed?.game) parsedParts.push(`作品 \`${parsed.game}\``);
  if (parsed?.character) parsedParts.push(`角色 \`${parsed.character}\``);
  if (parsed?.extra) parsedParts.push(truncate(parsed.extra, 80));
  if (parsedParts.length) lines.push(`- 角色解析：${parsedParts.join(' · ')}`);

  if (run.sources.length) {
    const links = run.sources
      .slice(0, 5)
      .map((source) => `[${source.title || domainOf(source.url)}](${source.url})`)
      .join('、');
    lines.push(`- 参考来源：${links}`);
  }
  if (run.prompt) {
    lines.push(`- 提示词摘要：${truncate(run.prompt.summary || run.prompt.positive, 160)}`);
  }
  if (run.images.length) {
    lines.push(`- 生成插画：${run.images.length} 张${run.jobId ? ` · job \`${run.jobId}\`` : ''}`);
    const first = run.images[0];
    if (first && first.length < 2000) lines.push('', `![生成插画](${first})`);
  }
  if (run.savedDoc) {
    lines.push(`- 结果归档：[${run.savedDoc.name}](#/docs?doc=${run.savedDoc.id})（文档工作室，刷新后仍可查看）`);
  }
  if (persisted) {
    lines.push('', '> 本次结果已写入当前会话，刷新后仍可查看。');
  } else if (run.savedDoc) {
    lines.push('', '> 完整结果已归档为文档；摘要尚未写入会话（可点卡片上的重试）。');
  } else {
    lines.push('', '> 本次结果仅展示在当前页面，尚未写入会话或归档。');
  }
  return lines.join('\n');
}
