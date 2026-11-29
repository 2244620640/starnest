import { Button, Card, Chip, Segmented } from '../ui.tsx';
import { Icon } from '../icons.tsx';
import {
  GALLERY_SORT_OPTIONS,
  providerKindLabel,
  type GalleryFilters,
  type GalleryProvider,
  type GallerySort,
  type GalleryTypeFilter,
} from './types.ts';

const TYPE_OPTIONS: Array<{ value: 'all' | GalleryTypeFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'image', label: '图像' },
  { value: 'video', label: '视频' },
  { value: 'mesh', label: '渲染' },
];

const VIEW_OPTIONS: Array<{ value: 'grid' | 'list'; label: string }> = [
  { value: 'grid', label: '网格' },
  { value: 'list', label: '列表' },
];

export function GalleryToolbar({
  filters,
  onChange,
  providers,
  engines,
  counts,
  selectedCount,
  busy,
  promptCount,
  onRefresh,
  onSelectAll,
  onClearSelection,
  onBatchDelete,
  onOpenPrompts,
  onExportMarkdown,
}: {
  filters: GalleryFilters;
  onChange: (patch: Partial<GalleryFilters>) => void;
  providers: GalleryProvider[];
  engines: string[];
  counts: { total: number; image: number; video: number; mesh: number };
  selectedCount: number;
  busy: boolean;
  promptCount: number;
  onRefresh: () => void;
  onSelectAll: () => void;
  onClearSelection: () => void;
  onBatchDelete: () => void;
  onOpenPrompts: () => void;
  onExportMarkdown: () => void;
}) {
  return (
    <Card tight>
      <div className="gallery-toolbar">
        <div className="gallery-toolbar-row">
          <div className="gallery-search">
            <Icon name="image" size={14} />
            <input
              className="input gallery-search-input"
              value={filters.keyword}
              onChange={(event) => onChange({ keyword: event.target.value })}
              placeholder="搜索提示词 / 模型 / 厂商…"
              aria-label="关键词搜索"
            />
            {filters.keyword ? (
              <button type="button" className="gallery-search-clear" aria-label="清空关键词" onClick={() => onChange({ keyword: '' })}>
                <Icon name="close" size={12} />
              </button>
            ) : null}
          </div>

          <Segmented value={filters.type} options={TYPE_OPTIONS} onChange={(value) => onChange({ type: value })} />

          <select
            className="select gallery-filter"
            value={filters.provider}
            onChange={(event) => onChange({ provider: event.target.value })}
            aria-label="按厂商筛选"
            title="按厂商筛选"
          >
            <option value="all">全部厂商</option>
            {providers.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.name}
              </option>
            ))}
          </select>

          <select
            className="select gallery-filter"
            value={filters.engine}
            onChange={(event) => onChange({ engine: event.target.value })}
            aria-label="按引擎筛选"
            title="按引擎类型筛选"
          >
            <option value="all">全部引擎</option>
            {engines.map((engine) => (
              <option key={engine} value={engine}>
                {providerKindLabel(engine)}
              </option>
            ))}
          </select>

          <select
            className="select gallery-filter"
            value={filters.sort}
            onChange={(event) => onChange({ sort: event.target.value as GallerySort })}
            aria-label="排序方式"
            title="排序方式"
          >
            {GALLERY_SORT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => onChange({ sortDir: filters.sortDir === 'desc' ? 'asc' : 'desc' })}
            title={filters.sortDir === 'desc' ? '当前降序，点击切升序' : '当前升序，点击切降序'}
            aria-label="切换排序方向"
          >
            {filters.sortDir === 'desc' ? '降序 ↓' : '升序 ↑'}
          </Button>

          <span className="spacer" />
          <Segmented value={filters.view} options={VIEW_OPTIONS} onChange={(value) => onChange({ view: value })} />
          <Button size="sm" variant="ghost" icon="book" onClick={onOpenPrompts} title="收藏的提示词（本机保存）">
            {promptCount ? `提示词库 ${promptCount}` : '提示词库'}
          </Button>
          <Button size="sm" variant="ghost" icon="refresh" loading={busy} onClick={onRefresh} title="刷新画廊">
            刷新
          </Button>
        </div>

        <div className="gallery-toolbar-row gallery-toolbar-row-split">
          <div className="gallery-stats">
            <Chip icon="image">{`共 ${counts.total}`}</Chip>
            <Chip>{`图像 ${counts.image}`}</Chip>
            <Chip>{`视频 ${counts.video}`}</Chip>
            <Chip>{`渲染 ${counts.mesh}`}</Chip>
            {selectedCount ? <Chip tone="accent">{`已选 ${selectedCount}`}</Chip> : null}
          </div>

          <div className="gallery-batch-actions">
            <Button size="sm" variant="ghost" onClick={onSelectAll} disabled={!counts.total}>
              全选当前筛选
            </Button>
            <Button size="sm" variant="ghost" onClick={onClearSelection} disabled={!selectedCount}>
              清空选择
            </Button>
            <Button size="sm" variant="ghost" icon="download" onClick={onExportMarkdown} disabled={!selectedCount}>
              {selectedCount ? `导出 Markdown（${selectedCount}）` : '导出 Markdown'}
            </Button>
            <Button size="sm" variant="danger" icon="trash" onClick={onBatchDelete} disabled={!selectedCount}>
              {selectedCount ? `删除所选（${selectedCount}）` : '删除所选'}
            </Button>
          </div>
        </div>
      </div>
    </Card>
  );
}
