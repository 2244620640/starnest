import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Chip, Empty, Modal } from '../ui.tsx';
import { Icon } from '../icons.tsx';
import { formatRelative } from '../../lib/api.ts';

/** 收藏的提示词条目（存本机 localStorage，不上传）；tags 为旧数据兼容的可选字段 */
export interface SavedPrompt {
  id: string;
  text: string;
  createdAt: number;
  tags?: string[];
}

/** 画廊内的「提示词库」弹窗：标签分类/重命名/合并/批量打标签、收藏、搜索、复制、去生成、删除、清空、导入导出 */
export function PromptLibrary({
  open,
  prompts,
  onClose,
  onAdd,
  onRemove,
  onClear,
  onCopy,
  onGenerate,
  onExport,
  onImport,
  onRenameTag,
  onMergeTags,
  onBatchTag,
  tagFilter,
  onTagFilter,
}: {
  open: boolean;
  prompts: SavedPrompt[];
  onClose: () => void;
  onAdd: (text: string, tags: string[]) => void;
  onRemove: (id: string) => void;
  onClear: () => void;
  onCopy: (text: string) => void;
  onGenerate: (text: string) => void;
  onExport: () => void;
  onImport: (file: File) => void;
  onRenameTag: (from: string, to: string) => void;
  onMergeTags: (source: string, target: string) => void;
  onBatchTag: (ids: string[], tag: string) => void;
  /** 与画廊主页面标签快捷条联动（受控） */
  tagFilter: string;
  onTagFilter: (tag: string) => void;
}) {
  const [draft, setDraft] = useState('');
  const [draftTags, setDraftTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState('');
  const [keyword, setKeyword] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchTag, setBatchTag] = useState('');
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergeTarget, setMergeTarget] = useState('');
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      setDraft('');
      setDraftTags([]);
      setTagInput('');
      setKeyword('');
      setConfirmClear(false);
      setSelectedIds(new Set());
      setBatchTag('');
      setRenameOpen(false);
      setRenameValue('');
      setMergeOpen(false);
      setMergeTarget('');
    }
  }, [open]);

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const prompt of prompts) {
      for (const tag of prompt.tags ?? []) if (tag.trim()) set.add(tag.trim());
    }
    return Array.from(set).sort((left, right) => left.localeCompare(right, 'zh'));
  }, [prompts]);

  // 当前筛选标签被删空后回到「全部」
  useEffect(() => {
    if (tagFilter !== 'all' && !allTags.includes(tagFilter)) {
      onTagFilter('all');
      setRenameOpen(false);
      setMergeOpen(false);
    }
  }, [allTags, tagFilter]);

  const filtered = useMemo(() => {
    const needle = keyword.trim().toLowerCase();
    return prompts.filter((prompt) => {
      if (tagFilter !== 'all' && !(prompt.tags ?? []).includes(tagFilter)) return false;
      if (needle && !prompt.text.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [prompts, keyword, tagFilter]);

  const allFilteredSelected = filtered.length > 0 && filtered.every((prompt) => selectedIds.has(prompt.id));

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    setSelectedIds((prev) => {
      if (!filtered.length) return prev;
      if (filtered.every((prompt) => prev.has(prompt.id))) {
        const next = new Set(prev);
        for (const prompt of filtered) next.delete(prompt.id);
        return next;
      }
      const next = new Set(prev);
      for (const prompt of filtered) next.add(prompt.id);
      return next;
    });
  };

  const applyBatchTag = () => {
    const ids = Array.from(selectedIds);
    onBatchTag(ids, batchTag);
    if (batchTag.trim()) setBatchTag('');
  };

  const toggleDraftTag = (tag: string) => {
    setDraftTags((prev) => (prev.includes(tag) ? prev.filter((item) => item !== tag) : [...prev, tag]));
  };

  const addTagFromInput = () => {
    const tag = tagInput.trim();
    if (!tag) return;
    setDraftTags((prev) => (prev.includes(tag) ? prev : [...prev, tag]));
    setTagInput('');
  };

  const addDraft = () => {
    const text = draft.trim();
    if (!text) return;
    onAdd(text, draftTags);
    setDraft('');
    setDraftTags([]);
    setTagInput('');
  };

  return (
    <Modal
      open={open}
      title={
        <span className="gallery-preview-title">
          <Icon name="book" size={16} /> 提示词库
          <Chip tone="accent">{`${prompts.length}`}</Chip>
        </span>
      }
      onClose={onClose}
      width={900}
      footer={
        <div className="gallery-preview-footer">
          <span className="tiny muted">收藏保存在本机 localStorage，不上传服务器</span>
          <span className="spacer" />
          {confirmClear ? (
            <>
              <span className="tiny">确认清空全部提示词？</span>
              <Button
                size="sm"
                variant="danger"
                icon="trash"
                onClick={() => {
                  onClear();
                  setConfirmClear(false);
                }}
              >
                确认清空
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmClear(false)}>
                取消
              </Button>
            </>
          ) : (
            <Button size="sm" variant="ghost" icon="trash" disabled={!prompts.length} onClick={() => setConfirmClear(true)}>
              清空全部
            </Button>
          )}
          <Button size="sm" variant="ghost" icon="download" disabled={!prompts.length} onClick={onExport}>
            导出 JSON
          </Button>
          <Button size="sm" variant="ghost" icon="upload" onClick={() => fileRef.current?.click()}>
            导入 JSON
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) onImport(file);
              event.target.value = '';
            }}
          />
          <Button size="sm" onClick={onClose}>
            关闭
          </Button>
        </div>
      }
    >
      <div className="gallery-prompt-lib">
        <div className="gallery-prompt-lib-add">
          <span className="field-label">收藏新提示词</span>
          <textarea
            className="textarea gallery-prompt-lib-input"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                event.preventDefault();
                addDraft();
              }
            }}
            placeholder="粘贴或输入要收藏的提示词，Ctrl + Enter 收藏"
            aria-label="收藏新提示词"
          />

          <div className="gallery-tag-editor">
            <span className="field-label">标签（可选，用于分类筛选）</span>
            <div className="gallery-tag-row">
              {draftTags.map((tag) => (
                <button key={tag} type="button" className="gallery-tag active" onClick={() => toggleDraftTag(tag)} title="点击移除">
                  {tag}
                  <Icon name="close" size={11} />
                </button>
              ))}
              <input
                className="input gallery-tag-input"
                value={tagInput}
                onChange={(event) => setTagInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    addTagFromInput();
                  }
                }}
                placeholder="输入新标签后回车"
                aria-label="新增标签"
              />
              <Button size="sm" variant="ghost" icon="plus" disabled={!tagInput.trim()} onClick={addTagFromInput}>
                加标签
              </Button>
            </div>
            {allTags.length ? (
              <div className="gallery-tag-row gallery-tag-suggest">
                <span className="tiny muted">已有标签：</span>
                {allTags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    className={`gallery-tag ${draftTags.includes(tag) ? 'active' : ''}`}
                    onClick={() => toggleDraftTag(tag)}
                  >
                    {tag}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="row">
            <Button size="sm" icon="plus" disabled={!draft.trim()} onClick={addDraft}>
              收藏提示词
            </Button>
            <span className="tiny muted">在画廊预览里点「收藏」也能把作品提示词存进来</span>
          </div>
        </div>

        {allTags.length ? (
          <div className="gallery-tag-filter" role="group" aria-label="按标签筛选">
            <button type="button" className={`gallery-tag ${tagFilter === 'all' ? 'active' : ''}`} onClick={() => onTagFilter('all')}>
              全部
              <span className="gallery-tag-count">{prompts.length}</span>
            </button>
            {allTags.map((tag) => (
              <button
                key={tag}
                type="button"
                className={`gallery-tag ${tagFilter === tag ? 'active' : ''}`}
                onClick={() => onTagFilter(tag)}
              >
                {tag}
                <span className="gallery-tag-count">{prompts.filter((prompt) => (prompt.tags ?? []).includes(tag)).length}</span>
              </button>
            ))}
          </div>
        ) : null}

        {tagFilter !== 'all' ? (
          <div className="gallery-tag-manage">
            {renameOpen ? (
              <>
                <input
                  className="input gallery-tag-input"
                  value={renameValue}
                  onChange={(event) => setRenameValue(event.target.value)}
                  placeholder="新的标签名"
                  aria-label="新的标签名"
                />
                <Button
                  size="sm"
                  icon="check"
                  disabled={!renameValue.trim()}
                  onClick={() => {
                    onRenameTag(tagFilter, renameValue);
                    setRenameOpen(false);
                    setRenameValue('');
                  }}
                >
                  确认重命名
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setRenameOpen(false)}>
                  取消
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                icon="refresh"
                onClick={() => {
                  setRenameOpen(true);
                  setRenameValue(tagFilter);
                }}
              >
                重命名「{tagFilter}」
              </Button>
            )}

            {mergeOpen ? (
              <>
                <select
                  className="select gallery-tag-select"
                  value={mergeTarget}
                  onChange={(event) => setMergeTarget(event.target.value)}
                  aria-label="选择合并目标标签"
                >
                  <option value="">选择目标标签…</option>
                  {allTags
                    .filter((tag) => tag !== tagFilter)
                    .map((tag) => (
                      <option key={tag} value={tag}>
                        {tag}
                      </option>
                    ))}
                </select>
                <Button
                  size="sm"
                  icon="check"
                  disabled={!mergeTarget}
                  onClick={() => {
                    onMergeTags(tagFilter, mergeTarget);
                    onTagFilter(mergeTarget || 'all');
                    setMergeOpen(false);
                    setMergeTarget('');
                  }}
                >
                  确认合并
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setMergeOpen(false)}>
                  取消
                </Button>
              </>
            ) : (
              <Button size="sm" variant="ghost" icon="refresh" onClick={() => setMergeOpen(true)}>
                合并到其它标签…
              </Button>
            )}
          </div>
        ) : null}

        <div className="gallery-prompt-batch">
          <label className="gallery-check gallery-check-inline" title="全选当前筛选">
            <input type="checkbox" checked={allFilteredSelected} onChange={toggleSelectAll} aria-label="全选当前筛选提示词" />
          </label>
          <span className="tiny muted">{selectedIds.size ? `已选 ${selectedIds.size} 条` : '勾选多条可批量打标签'}</span>
          <span className="spacer" />
          <input
            className="input gallery-tag-input"
            value={batchTag}
            onChange={(event) => setBatchTag(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                applyBatchTag();
              }
            }}
            placeholder="输入标签后回车（或选已有）"
            aria-label="批量标签"
          />
          <Button size="sm" icon="plus" disabled={!batchTag.trim() || !selectedIds.size} onClick={applyBatchTag}>
            批量加标签
          </Button>
          {selectedIds.size ? (
            <Button size="sm" variant="ghost" onClick={() => setSelectedIds(new Set())}>
              清空选择
            </Button>
          ) : null}
        </div>

        <div className="gallery-search">
          <Icon name="book" size={14} />
          <input
            className="gallery-search-input"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索已收藏的提示词…"
            aria-label="搜索提示词库"
          />
          {keyword ? (
            <button type="button" className="gallery-search-clear" aria-label="清空搜索" onClick={() => setKeyword('')}>
              <Icon name="close" size={12} />
            </button>
          ) : null}
        </div>

        {!prompts.length ? (
          <div className="gallery-prompt-lib-empty">
            <Empty
              icon="book"
              title="提示词库还是空的"
              description="收藏喜欢的提示词后可以打标签分类、随时复制，或一键带去图像工作室继续生成。"
            />
          </div>
        ) : !filtered.length ? (
          <div className="tiny muted">
            {tagFilter !== 'all' ? `标签「${tagFilter}」下没有匹配的提示词。` : '没有匹配的提示词，换个关键词试试。'}
          </div>
        ) : (
          <div className="gallery-prompt-list">
            {filtered.map((prompt) => (
              <div key={prompt.id} className={`gallery-prompt-item ${selectedIds.has(prompt.id) ? 'selected' : ''}`}>
                <div className="gallery-prompt-item-head">
                  <label className="gallery-check gallery-check-inline" onClick={(event) => event.stopPropagation()}>
                    <input
                      type="checkbox"
                      checked={selectedIds.has(prompt.id)}
                      onChange={() => toggleSelect(prompt.id)}
                      aria-label={`选择 ${prompt.text.slice(0, 20)}`}
                    />
                  </label>
                  <div className="gallery-prompt-item-text">{prompt.text}</div>
                </div>
                {prompt.tags?.length ? (
                  <div className="gallery-tag-row gallery-prompt-tags">
                    {prompt.tags.map((tag) => (
                      <button key={tag} type="button" className="gallery-tag" onClick={() => onTagFilter(tag)} title={`筛选标签：${tag}`}>
                        {tag}
                      </button>
                    ))}
                  </div>
                ) : null}
                <div className="gallery-prompt-item-meta">
                  <span className="tiny muted">{formatRelative(prompt.createdAt)}</span>
                  <span className="spacer" />
                  <Button size="sm" variant="ghost" icon="copy" onClick={() => onCopy(prompt.text)}>
                    复制
                  </Button>
                  <Button size="sm" variant="ghost" icon="spark" onClick={() => onGenerate(prompt.text)} title="复制并去图像工作室生成">
                    去生成
                  </Button>
                  <Button size="sm" variant="ghost" icon="trash" onClick={() => onRemove(prompt.id)}>
                    删除
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
