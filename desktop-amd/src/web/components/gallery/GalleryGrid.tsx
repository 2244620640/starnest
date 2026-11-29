import { Button, Chip } from '../ui.tsx';
import { GalleryMedia } from './GalleryMedia.tsx';
import {
  isDemoOutput,
  isLocalProvider,
  previewModeOf,
  providerKindLabel,
  TYPE_LABELS,
  type GalleryEntry,
} from './types.ts';

/** 网格视图：一个产出一个卡片，支持勾选批量删除与悬浮快捷操作 */
export function GalleryGrid({
  entries,
  selected,
  busy,
  onToggleSelect,
  onOpen,
  onUseAsRef,
  onRetry,
  onDelete,
}: {
  entries: GalleryEntry[];
  selected: Set<string>;
  busy: boolean;
  onToggleSelect: (key: string) => void;
  onOpen: (entry: GalleryEntry) => void;
  onUseAsRef: (entry: GalleryEntry) => void;
  onRetry: (entry: GalleryEntry) => void;
  onDelete: (entry: GalleryEntry) => void;
}) {
  return (
    <div className="gallery-grid">
      {entries.map((entry) => {
        const checked = selected.has(entry.key);
        const demo = isDemoOutput(entry.output);
        const mode = previewModeOf(entry.output);
        return (
          <figure key={entry.key} className={`gallery-card ${checked ? 'selected' : ''}`}>
            <div
              className="gallery-card-media"
              onClick={() => onOpen(entry)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') onOpen(entry);
              }}
              role="button"
              tabIndex={0}
              aria-label={`预览：${entry.prompt || '未命名'}`}
            >
              <GalleryMedia output={entry.output} alt={entry.prompt || '生成物'} />
              <label className="gallery-check" onClick={(event) => event.stopPropagation()} title="选择以批量删除">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => onToggleSelect(entry.key)}
                  aria-label={`选择 ${entry.prompt || '条目'}`}
                />
              </label>
              <span className="gallery-card-badges">
                <Chip>{TYPE_LABELS[entry.kind]}</Chip>
                {isLocalProvider(entry.providerKind) ? <Chip tone="accent">本地</Chip> : null}
                {demo ? <Chip tone="warn">演示</Chip> : null}
              </span>
              <div className="gallery-hover-actions" onClick={(event) => event.stopPropagation()}>
                <Button size="sm" variant="ghost" icon="eye" onClick={() => onOpen(entry)} title="预览">
                  预览
                </Button>
                {entry.kind === 'image' && mode !== 'video' ? (
                  <Button size="sm" variant="ghost" icon="image" onClick={() => onUseAsRef(entry)} title="用作图像参考图">
                    参考
                  </Button>
                ) : null}
                <Button size="sm" variant="ghost" icon="refresh" disabled={busy} onClick={() => onRetry(entry)} title="用同样参数重试">
                  重试
                </Button>
                <Button size="sm" variant="ghost" icon="trash" onClick={() => onDelete(entry)} title="删除任务">
                  删除
                </Button>
              </div>
            </div>
            <figcaption className="gallery-card-body" onClick={() => onOpen(entry)}>
              <span className="gallery-card-prompt" title={entry.prompt}>
                {entry.prompt || '（无提示词）'}
              </span>
              <span className="gallery-card-meta">
                <span className="nowrap">{providerKindLabel(entry.providerKind)}</span>
                <span>·</span>
                <span className="nowrap">{entry.model}</span>
              </span>
            </figcaption>
          </figure>
        );
      })}
    </div>
  );
}

/** 空态/加载态共用的小图块 */
export function GallerySkeletonGrid({ count = 12 }: { count?: number }) {
  return (
    <div className="gallery-grid" aria-hidden>
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="gallery-card skeleton-card">
          <div className="skeleton gallery-skeleton-media" />
          <div className="gallery-skeleton-body">
            <div className="skeleton" style={{ height: 12, width: '82%' }} />
            <div className="skeleton" style={{ height: 10, width: '56%' }} />
          </div>
        </div>
      ))}
    </div>
  );
}

export function GallerySkeletonList({ count = 6 }: { count?: number }) {
  return (
    <div className="gallery-list" aria-hidden>
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="gallery-row">
          <div className="skeleton gallery-skeleton-thumb" />
          <div className="gallery-row-main">
            <div className="skeleton" style={{ height: 12, width: '58%' }} />
            <div className="skeleton" style={{ height: 10, width: '34%' }} />
          </div>
        </div>
      ))}
    </div>
  );
}
