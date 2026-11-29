/** 画廊主页面的「提示词标签快捷条」：有标签时展示 top N + 计数，点击即筛选（与提示词库联动） */
export function GalleryTagBar({
  tags,
  value,
  onChange,
}: {
  tags: Array<{ name: string; count: number }>;
  value: string;
  onChange: (tag: string) => void;
}) {
  if (!tags.length) return null;
  return (
    <div className="gallery-tag-quickbar" role="group" aria-label="提示词标签快捷筛选">
      <span className="gallery-tag-quickbar-label">提示词标签</span>
      <button type="button" className={`gallery-tag ${value === 'all' ? 'active' : ''}`} onClick={() => onChange('all')}>
        全部
      </button>
      {tags.map((tag) => (
        <button
          key={tag.name}
          type="button"
          className={`gallery-tag ${value === tag.name ? 'active' : ''}`}
          onClick={() => onChange(tag.name)}
          title={`筛选带「${tag.name}」标签的提示词与关联作品`}
        >
          {tag.name}
          <span className="gallery-tag-count">{tag.count}</span>
        </button>
      ))}
      <span className="spacer" />
      <span className="tiny muted">点击筛选关联作品，并与提示词库筛选联动</span>
    </div>
  );
}
