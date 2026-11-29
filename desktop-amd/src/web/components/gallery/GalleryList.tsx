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

/** 列表视图：一行一个产出，适合快速扫提示词与参数 */
export function GalleryList({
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
    <div className="gallery-list">
      {entries.map((entry) => {
        const checked = selected.has(entry.key);
        const demo = isDemoOutput(entry.output);
        const mode = previewModeOf(entry.output);
        const seed = typeof entry.output.meta?.seed === 'number' ? entry.output.meta.seed : undefined;
        return (
          <div
            key={entry.key}
            className={`gallery-row ${checked ? 'selected' : ''}`}
            role="button"
            tabIndex={0}
            onClick={() => onOpen(entry)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') onOpen(entry);
            }}
          >
            <label className="gallery-check gallery-check-inline" onClick={(event) => event.stopPropagation()}>
              <input
                type="checkbox"
                checked={checked}
                onChange={() => onToggleSelect(entry.key)}
                aria-label={`选择 ${entry.prompt || '条目'}`}
              />
            </label>

            <span className="gallery-row-thumb">
              <GalleryMedia output={entry.output} alt={entry.prompt || '生成物'} />
            </span>

            <div className="gallery-row-main">
              <span className="gallery-row-title" title={entry.prompt}>
                {entry.prompt || '（无提示词）'}
              </span>
              <span className="gallery-row-meta">
                <Chip>{TYPE_LABELS[entry.kind]}</Chip>
                <Chip>{providerKindLabel(entry.providerKind)}</Chip>
                {isLocalProvider(entry.providerKind) ? <Chip tone="accent">本地</Chip> : null}
                {demo ? <Chip tone="warn">演示</Chip> : null}
                <span>{entry.model}</span>
                {entry.output.width && entry.output.height ? (
                  <span>
                    {entry.output.width}×{entry.output.height}
                  </span>
                ) : null}
                {seed !== undefined ? <span>seed {seed}</span> : null}
              </span>
            </div>

            <div className="gallery-row-actions" onClick={(event) => event.stopPropagation()}>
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
        );
      })}
    </div>
  );
}
