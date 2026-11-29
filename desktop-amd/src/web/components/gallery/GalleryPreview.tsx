import type { ReactNode } from 'react';
import { Button, Chip, Modal } from '../ui.tsx';
import { Icon } from '../icons.tsx';
import { formatRelative } from '../../lib/api.ts';
import { GalleryMedia } from './GalleryMedia.tsx';
import {
  createdAtLabel,
  isDemoOutput,
  isLocalProvider,
  outputParams,
  paramsJson,
  previewModeOf,
  providerKindLabel,
  safeFileName,
  seedOf,
  templateIdOf,
  TYPE_LABELS,
  type GalleryEntry,
} from './types.ts';
import type { MediaJob } from '../../../shared/types.ts';

function CopyButton({ label, value, onCopy }: { label: string; value?: string; onCopy: (label: string, value?: string) => void }) {
  return (
    <Button size="sm" variant="ghost" icon="copy" disabled={!value} onClick={() => onCopy(label, value)} title={`复制${label}`}>
      复制
    </Button>
  );
}

function KvRow({ label, value, copy }: { label: string; value: string; copy?: ReactNode }) {
  return (
    <div className="gallery-kv-row">
      <span className="gallery-kv-label">{label}</span>
      <span className="gallery-kv-value">{value || '—'}</span>
      <span className="gallery-kv-copy">{copy}</span>
    </div>
  );
}

/** 大图预览弹窗：媒体 + 提示词/参数/seed/模型/templateId（可复制）+ 复用动作 */
export function GalleryPreview({
  entry,
  job,
  loadingJob,
  index,
  total,
  busy,
  onClose,
  onPrev,
  onNext,
  onCopy,
  onUseAsRef,
  onRetry,
  onDelete,
  onSavePrompt,
}: {
  entry: GalleryEntry | null;
  job: MediaJob | undefined;
  loadingJob: boolean;
  index: number;
  total: number;
  busy: boolean;
  onClose: () => void;
  onPrev: () => void;
  onNext: () => void;
  onCopy: (label: string, value?: string) => void;
  onUseAsRef: (entry: GalleryEntry) => void;
  onRetry: (entry: GalleryEntry) => void;
  onDelete: (entry: GalleryEntry) => void;
  onSavePrompt: (text: string) => void;
}) {
  const mode = entry ? previewModeOf(entry.output) : 'image';
  const seed = seedOf(job, entry?.output);
  const templateId = templateIdOf(job);
  const paramRows = outputParams(job);

  return (
    <Modal
      open={Boolean(entry)}
      title={
        <span className="gallery-preview-title">
          <Icon name="image" size={16} /> 作品详情
          {entry ? <Chip tone="accent">{TYPE_LABELS[entry.kind]}</Chip> : null}
        </span>
      }
      onClose={onClose}
      width={1080}
      footer={
        <div className="gallery-preview-footer">
          <Button size="sm" variant="ghost" onClick={onPrev} disabled={total <= 1}>
            上一张
          </Button>
          <span className="tiny muted">
            {index >= 0 ? index + 1 : '—'} / {total}
          </span>
          <Button size="sm" variant="ghost" onClick={onNext} disabled={total <= 1}>
            下一张
          </Button>
          <span className="spacer" />
          <Button size="sm" onClick={onClose}>
            关闭
          </Button>
        </div>
      }
    >
      {entry ? (
        <div className="gallery-preview">
          <div className="gallery-preview-media">
            <div className={`gallery-preview-stage mode-${mode}`}>
              <GalleryMedia output={entry.output} variant="preview" alt={entry.prompt || '生成物'} />
            </div>

            <div className="gallery-preview-chips">
              <Chip>{providerKindLabel(entry.providerKind)}</Chip>
              {isLocalProvider(entry.providerKind) ? <Chip tone="accent">本地</Chip> : null}
              {isDemoOutput(entry.output) ? <Chip tone="warn">演示模式</Chip> : null}
              <span className="tiny muted">{formatRelative(entry.output.createdAt)}</span>
            </div>

            <div className="gallery-preview-actions">
              <a className="btn btn-sm" href={entry.output.url} download={safeFileName(entry.output, entry.prompt)} title="下载原文件">
                <Icon name="download" size={14} /> 保存到本地
              </a>
              {entry.kind === 'image' && mode !== 'video' ? (
                <Button size="sm" icon="image" onClick={() => onUseAsRef(entry)}>
                  用作参考图
                </Button>
              ) : null}
              <Button size="sm" icon="refresh" loading={busy} onClick={() => onRetry(entry)}>
                重试此任务
              </Button>
              <Button size="sm" variant="danger" icon="trash" onClick={() => onDelete(entry)}>
                删除任务
              </Button>
            </div>
          </div>

          <div className="gallery-preview-side">
            <section className="gallery-preview-section">
              <div className="gallery-section-head">
                <span>提示词</span>
                <div className="gallery-copy-group">
                  <Button size="sm" variant="ghost" icon="book" onClick={() => onSavePrompt(entry.prompt)} title="收藏到提示词库">
                    收藏
                  </Button>
                  <CopyButton label="提示词" value={entry.prompt} onCopy={onCopy} />
                </div>
              </div>
              <div className="gallery-prompt-block">{entry.prompt || '（无提示词）'}</div>
            </section>

            {job?.negative ? (
              <section className="gallery-preview-section">
                <div className="gallery-section-head">
                  <span>负向提示词</span>
                  <CopyButton label="负向提示词" value={job.negative} onCopy={onCopy} />
                </div>
                <div className="gallery-prompt-block">{job.negative}</div>
              </section>
            ) : null}

            <section className="gallery-preview-section">
              <div className="gallery-section-head">
                <span>元信息</span>
              </div>
              <div className="gallery-kv">
                <KvRow label="厂商" value={job?.providerId ? entry.providerName : entry.providerId} />
                <KvRow
                  label="模型"
                  value={job?.model ?? entry.model}
                  copy={<CopyButton label="模型" value={job?.model ?? entry.model} onCopy={onCopy} />}
                />
                <KvRow label="引擎" value={providerKindLabel(entry.providerKind)} />
                <KvRow
                  label="尺寸"
                  value={
                    entry.output.width && entry.output.height ? `${entry.output.width} × ${entry.output.height}` : '—'
                  }
                />
                <KvRow label="格式" value={entry.output.mime || '未知'} />
                <KvRow label="创建" value={createdAtLabel(entry.output.createdAt)} />
                <KvRow
                  label="任务"
                  value={entry.jobId}
                  copy={<CopyButton label="任务 ID" value={entry.jobId} onCopy={onCopy} />}
                />
              </div>
            </section>

            <section className="gallery-preview-section">
              <div className="gallery-section-head">
                <span>关键参数</span>
                <div className="gallery-copy-group">
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="copy"
                    disabled={seed === undefined}
                    onClick={() => onCopy('seed', seed === undefined ? '' : String(seed))}
                    title="复制 seed"
                  >
                    seed
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="copy"
                    disabled={!templateId}
                    onClick={() => onCopy('templateId', templateId)}
                    title="复制 templateId"
                  >
                    templateId
                  </Button>
                </div>
              </div>
              {loadingJob ? (
                <div className="stack">
                  <div className="skeleton" style={{ height: 12, width: '60%' }} />
                  <div className="skeleton" style={{ height: 12, width: '44%' }} />
                </div>
              ) : paramRows.length ? (
                <div className="gallery-kv">
                  {paramRows.map((row) => (
                    <KvRow
                      key={row.label}
                      label={row.label}
                      value={row.value}
                      copy={
                        row.label === '种子' || row.label === '模板 ID' || row.label === '尺寸' ? (
                          <CopyButton label={row.label} value={row.value} onCopy={onCopy} />
                        ) : undefined
                      }
                    />
                  ))}
                </div>
              ) : (
                <div className="tiny muted">该任务没有记录额外参数（可能是旧任务或非本地引擎）。</div>
              )}
            </section>

            <section className="gallery-preview-section">
              <div className="gallery-section-head">
                <span>参数 JSON</span>
                <CopyButton label="参数 JSON" value={paramsJson(job)} onCopy={onCopy} />
              </div>
              <pre className="gallery-pre">{loadingJob ? '加载中…' : paramsJson(job) || '{}'}</pre>
            </section>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
