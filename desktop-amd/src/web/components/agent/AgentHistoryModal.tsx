import { useEffect, useMemo, useState } from 'react';
import type { AgentIllustrationResult } from '../../../shared/types.ts';
import { formatTime } from '../../lib/api.ts';
import { Button, Chip, Modal, copyText, useToast } from '../ui.tsx';
import { Icon } from '../icons.tsx';
import { agentRunStatusOf, fetchAgentRunHistory } from './agentApi.ts';

/* ==========================================================================
 * 运行历史（Round 11）：最近 10 条 Agent 运行，点开可看来源 / 提示词 / 图片
 * ========================================================================== */

const STATUS_META: Record<'succeeded' | 'failed' | 'running', { label: string; tone: 'ok' | 'err' | 'default' }> = {
  succeeded: { label: '成功', tone: 'ok' },
  failed: { label: '失败', tone: 'err' },
  running: { label: '运行中', tone: 'default' },
};

function titleOf(run: AgentIllustrationResult): string {
  const parsed = run.parsed;
  const parts = [parsed?.game, parsed?.character].filter(Boolean);
  return parts.length ? parts.join(' · ') : run.instruction.slice(0, 32) || '角色插画';
}

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return url.replace(/^https?:\/\//i, '').split('/')[0] || url;
  }
}

export function AgentHistoryModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { push } = useToast();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runs, setRuns] = useState<AgentIllustrationResult[]>([]);
  const [total, setTotal] = useState(0);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    setError(null);
    fetchAgentRunHistory(10)
      .then((result) => {
        if (!alive) return;
        setRuns(result.items);
        setTotal(result.total);
      })
      .catch((err: Error) => {
        if (alive) setError(err.message || '运行历史读取失败');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open]);

  const rows = useMemo(
    () =>
      runs.map((run) => ({
        run,
        status: agentRunStatusOf(run),
        images: (run.images ?? []).filter((url) => typeof url === 'string' && url),
        sources: run.sources ?? [],
        references: run.references ?? [],
      })),
    [runs],
  );

  const copyPrompt = (run: AgentIllustrationResult) => {
    const prompt = run.prompt;
    const text = prompt
      ? `正向提示词：${prompt.positive}\n负向提示词：${prompt.negative}\n风格：${prompt.style}\n标签：${(prompt.tags ?? []).join(', ')}`
      : '';
    void copyText(text).then((ok) => push(ok ? 'ok' : 'err', ok ? '提示词已复制' : '复制失败'));
  };

  return (
    <Modal open={open} title={<><Icon name="book" size={15} /> 运行历史 <span className="tiny muted">（最近 10 条 · 共 {total} 条）</span></>} onClose={onClose} width={820} footer={<Button onClick={onClose}>关闭</Button>}>
      {loading ? (
        <div className="row" style={{ gap: 8 }}>
          <span className="spinner" />
          <span className="tiny muted">正在读取运行历史…</span>
        </div>
      ) : error ? (
        <div className="settings-form-error">运行历史读取失败：{error}</div>
      ) : !rows.length ? (
        <div className="tiny muted">还没有联网创作运行记录。完成一次单条创作后会出现在这里。</div>
      ) : (
        <ul className="agent-history-list" data-testid="agent-history-list">
          {rows.map(({ run, status, images, sources, references }) => {
            const isOpen = expanded === run.id;
            const meta = STATUS_META[status];
            return (
              <li key={run.id} className={`agent-history-row ${isOpen ? 'open' : ''}`} data-run-id={run.id}>
                <button
                  type="button"
                  className="agent-history-main"
                  aria-expanded={isOpen}
                  onClick={() => setExpanded(isOpen ? null : run.id)}
                >
                  <span className="agent-history-when">{formatTime(run.startedAt)}</span>
                  <strong className="agent-history-title">{titleOf(run)}</strong>
                  <span className="agent-history-instruction">{run.instruction}</span>
                  <span className="spacer" />
                  <Chip tone={meta.tone}>{meta.label}</Chip>
                  {run.demo ? <Chip tone="warn">演示引擎</Chip> : null}
                  <span className="tiny muted">{sources.length} 来源 · {images.length} 图</span>
                  <Icon name={isOpen ? 'close' : 'eye'} size={13} />
                </button>

                {isOpen ? (
                  <div className="agent-history-detail">
                    {run.parsed ? (
                      <div className="agent-history-section">
                        <strong>角色解析</strong>
                        <div>
                          {[run.parsed.game, run.parsed.character, run.parsed.extra].filter(Boolean).join(' · ') || '—'}
                        </div>
                      </div>
                    ) : null}

                    {run.error ? (
                      <div className="agent-history-section">
                        <strong>错误</strong>
                        <div style={{ color: 'var(--err)' }}>{run.error}</div>
                      </div>
                    ) : null}

                    {sources.length ? (
                      <div className="agent-history-section">
                        <strong>来源</strong>
                        <ul className="agent-sources">
                          {sources.map((source, index) => (
                            <li key={`${source.url}-${index}`}>
                              <a className="agent-source" href={source.url} target="_blank" rel="noreferrer noopener">
                                <span className="agent-source-title">{source.title || source.url}</span>
                                <span className="agent-source-domain">{source.site || domainOf(source.url)}</span>
                              </a>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}

                    {run.prompt ? (
                      <div className="agent-history-section">
                        <div className="row" style={{ gap: 8 }}>
                          <strong>提示词</strong>
                          <span className="spacer" />
                          <Button size="sm" variant="ghost" icon="copy" onClick={() => copyPrompt(run)}>
                            复制提示词
                          </Button>
                        </div>
                        <div className="agent-history-prompt">
                          <div>正向：{run.prompt.positive || '—'}</div>
                          <div>负向：{run.prompt.negative || '—'}</div>
                          <div>风格：{run.prompt.style || '—'}</div>
                          {run.prompt.tags?.length ? <div>标签：{run.prompt.tags.join('、')}</div> : null}
                        </div>
                      </div>
                    ) : null}

                    {references.length ? (
                      <div className="agent-history-section">
                        <strong>参考图</strong>
                        <div className="agent-history-thumbs">
                          {references.slice(0, 6).map((url, index) => (
                            <button key={`${url}-${index}`} type="button" className="agent-batch-thumb" onClick={() => setPreview(url)} aria-label={`预览参考图 ${index + 1}`}>
                              <img src={url} alt={`参考图 ${index + 1}`} loading="lazy" />
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : null}

                    {images.length ? (
                      <div className="agent-history-section">
                        <strong>生成插画</strong>
                        <div className="agent-history-thumbs">
                          {images.map((url, index) => (
                            <button key={`${url}-${index}`} type="button" className="agent-batch-thumb" onClick={() => setPreview(url)} aria-label={`预览生成图 ${index + 1}`}>
                              <img src={url} alt={`生成插画 ${index + 1}`} loading="lazy" />
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {preview ? (
        <div className="overlay agent-lightbox" onClick={() => setPreview(null)} role="dialog" aria-modal="true" aria-label="图片预览">
          <div className="agent-lightbox-inner" onClick={(event) => event.stopPropagation()}>
            <img src={preview} alt="运行历史图片" />
            <div className="agent-lightbox-bar">
              <span className="tiny">运行历史图片</span>
              <span className="spacer" />
              <a className="btn btn-sm btn-ghost" href={preview} target="_blank" rel="noreferrer noopener">
                打开原图
              </a>
              <Button size="sm" variant="ghost" icon="close" onClick={() => setPreview(null)} aria-label="关闭图片预览" autoFocus>
                关闭
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
