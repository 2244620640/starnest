import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Card, Chip, Empty, Modal, Progress, copyText, useAsync, useToast } from '../components/ui.tsx';
import { del, get, loadLocal, post, saveLocal } from '../lib/api.ts';
import { navigate } from '../lib/router.ts';
import { GalleryToolbar } from '../components/gallery/GalleryToolbar.tsx';
import { GalleryGrid, GallerySkeletonGrid, GallerySkeletonList } from '../components/gallery/GalleryGrid.tsx';
import { GalleryList } from '../components/gallery/GalleryList.tsx';
import { GalleryPreview } from '../components/gallery/GalleryPreview.tsx';
import { GalleryTagBar } from '../components/gallery/GalleryTagBar.tsx';
import { PromptLibrary, type SavedPrompt } from '../components/gallery/PromptLibrary.tsx';
import {
  DEFAULT_FILTERS,
  formatDurationMs,
  jobDurationMs,
  numericParam,
  outputArea,
  outputParams,
  paramsJson,
  providerKindLabel,
  seedOf,
  templateIdOf,
  type GalleryEntry,
  type GalleryFilters,
  type GalleryItem,
  type GalleryProvider,
} from '../components/gallery/types.ts';
import '../styles/gallery.css';
import type { MediaJob } from '../../shared/types.ts';

/**
 * 创作画廊 —— owner: media 模块
 * 数据：GET /api/media/gallery（产出清单） + GET /api/media/jobs（任务参数/状态，用于重试与预览）
 * 能力：类型/厂商/引擎筛选、关键词搜索、网格/列表、大图预览（提示词/参数/seed/模型/templateId 可复制）、
 *       用作参考图（跳转 /image?ref=）、重试任务、批量选择删除、空态/加载态、深色模式。
 */
export default function GalleryPage(_props: { params: URLSearchParams }) {
  const toast = useToast();
  const [filters, setFilters] = useState<GalleryFilters>(() => {
    const saved = loadLocal<{ sort?: GalleryFilters['sort']; sortDir?: GalleryFilters['sortDir'] }>('gallery.sort', {});
    return {
      ...DEFAULT_FILTERS,
      sort: saved.sort ?? DEFAULT_FILTERS.sort,
      sortDir: saved.sortDir === 'asc' ? 'asc' : 'desc',
    };
  });
  const [tagFilter, setTagFilter] = useState<string>('all');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, MediaJob>>({});
  const [deleteTarget, setDeleteTarget] = useState<{ jobIds: string[]; keys: string[]; outputCount: number } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [savedPrompts, setSavedPrompts] = useState<SavedPrompt[]>(() => loadLocal<SavedPrompt[]>('gallery.prompts', []));
  const [promptLibOpen, setPromptLibOpen] = useState(() => _props.params?.get('prompts') === '1');
  const [deleteProgress, setDeleteProgress] = useState<{ done: number; total: number } | null>(null);
  const fetching = useRef<Set<string>>(new Set());
  const deepLinkJob = useRef('');

  const galleryState = useAsync(() => get<GalleryItem[]>('/api/media/gallery'), []);
  const jobsState = useAsync(() => get<MediaJob[]>('/api/media/jobs?limit=200'), []);
  const providersState = useAsync(() => get<GalleryProvider[]>('/api/providers'), []);

  // 深链 #/gallery?prompts=1 直接打开提示词库（同页 hash 变化时也要生效）
  useEffect(() => {
    if (_props.params?.get('prompts') === '1') setPromptLibOpen(true);
  }, [_props.params]);

  // 排序偏好持久化（排序字段 + 升降序）
  useEffect(() => {
    saveLocal('gallery.sort', { sort: filters.sort, sortDir: filters.sortDir });
  }, [filters.sort, filters.sortDir]);

  // 提示词标签汇总（快捷条展示 top 8；与提示词库筛选联动）
  const tagSummaries = useMemo(() => {
    const counts = new Map<string, number>();
    for (const prompt of savedPrompts) {
      for (const tag of prompt.tags ?? []) {
        const name = tag.trim();
        if (!name) continue;
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name, 'zh'));
  }, [savedPrompts]);

  const refreshAll = () => {
    galleryState.reload();
    jobsState.reload();
    providersState.reload();
  };

  const jobsById = useMemo(() => {
    const map = new Map<string, MediaJob>();
    for (const job of jobsState.data ?? []) map.set(job.id, job);
    for (const [id, job] of Object.entries(details)) map.set(id, job);
    return map;
  }, [jobsState.data, details]);

  const providersById = useMemo(() => {
    const map = new Map<string, GalleryProvider>();
    for (const provider of providersState.data ?? []) map.set(provider.id, provider);
    return map;
  }, [providersState.data]);

  const allEntries = useMemo<GalleryEntry[]>(() => {
    const items = galleryState.data ?? [];
    const entries = items.map((item) => {
      const job = jobsById.get(item.jobId);
      const provider = providersById.get(item.providerId);
      return {
        key: `${item.jobId}:${item.id}`,
        jobId: item.jobId,
        output: item,
        kind: item.kind,
        prompt: job?.prompt ?? item.prompt,
        providerId: item.providerId,
        model: job?.model ?? item.model,
        providerName: provider?.name ?? item.providerId,
        providerKind: provider?.kind,
        job,
      } satisfies GalleryEntry;
    });
    return entries.sort((left, right) => (right.output.createdAt || 0) - (left.output.createdAt || 0));
  }, [galleryState.data, jobsById, providersById]);

  // 深链 #/gallery?job=<id>：打开该任务产出的预览（agent-ui「在画廊查看」已带参）
  const jobParam = _props.params?.get('job') ?? '';
  useEffect(() => {
    if (!jobParam || galleryState.loading || !galleryState.data) return;
    if (deepLinkJob.current === jobParam) return;
    deepLinkJob.current = jobParam;
    const entry = allEntries.find((item) => item.jobId === jobParam);
    if (entry) {
      setPreviewKey(entry.key);
    } else {
      toast.push('err', '没有找到该任务的作品（可能已删除或未成功产出）');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobParam, allEntries, galleryState.loading, galleryState.data]);

  const providerOptions = useMemo<GalleryProvider[]>(() => {
    const map = new Map<string, GalleryProvider>();
    for (const provider of providersState.data ?? []) map.set(provider.id, provider);
    for (const entry of allEntries) {
      const current = map.get(entry.providerId);
      map.set(entry.providerId, {
        id: entry.providerId,
        name: current?.name ?? entry.providerName,
        kind: current?.kind ?? entry.providerKind ?? 'mock',
        enabled: current?.enabled ?? true,
      });
    }
    return Array.from(map.values()).sort((left, right) => left.name.localeCompare(right.name, 'zh'));
  }, [providersState.data, allEntries]);

  const engineOptions = useMemo(() => {
    const kinds = new Set<string>();
    for (const provider of providerOptions) kinds.add(provider.kind);
    return Array.from(kinds).sort((left, right) => providerKindLabel(left).localeCompare(providerKindLabel(right), 'zh'));
  }, [providerOptions]);

  const filteredEntries = useMemo(() => {
    const keyword = filters.keyword.trim().toLowerCase();
    // 标签快捷条：只保留提示词文本与「带该标签的收藏提示词」匹配的关联作品
    const taggedTexts =
      tagFilter === 'all'
        ? []
        : savedPrompts
            .filter((prompt) => (prompt.tags ?? []).includes(tagFilter))
            .map((prompt) => prompt.text.trim())
            .filter(Boolean);
    return allEntries.filter((entry) => {
      if (filters.type !== 'all' && entry.kind !== filters.type) return false;
      if (filters.provider !== 'all' && entry.providerId !== filters.provider) return false;
      if (filters.engine !== 'all' && entry.providerKind !== filters.engine) return false;
      if (tagFilter !== 'all') {
        const promptText = entry.prompt.trim();
        const related = taggedTexts.some((text) => text === promptText || promptText.includes(text) || text.includes(promptText));
        if (!related) return false;
      }
      if (keyword) {
        const haystack = `${entry.prompt} ${entry.model} ${entry.providerName} ${providerKindLabel(entry.providerKind)}`.toLowerCase();
        if (!haystack.includes(keyword)) return false;
      }
      return true;
    });
  }, [allEntries, filters, tagFilter, savedPrompts]);

  const counts = useMemo(
    () => ({
      total: filteredEntries.length,
      image: filteredEntries.filter((entry) => entry.kind === 'image').length,
      video: filteredEntries.filter((entry) => entry.kind === 'video').length,
      mesh: filteredEntries.filter((entry) => entry.kind === 'mesh').length,
    }),
    [filteredEntries],
  );

  // 排序：与筛选组合（最新 / 尺寸 / 引擎 / 任务耗时），方向由 sortDir 控制
  const sortedEntries = useMemo(() => {
    const list = [...filteredEntries];
    const newestFirst = (left: GalleryEntry, right: GalleryEntry) => (right.output.createdAt || 0) - (left.output.createdAt || 0);
    const dir = filters.sortDir === 'asc' ? -1 : 1;
    switch (filters.sort) {
      case 'size':
        return list.sort(
          (left, right) => dir * (outputArea(right.output) - outputArea(left.output)) || newestFirst(left, right),
        );
      case 'engine':
        return list.sort(
          (left, right) =>
            dir * providerKindLabel(left.providerKind).localeCompare(providerKindLabel(right.providerKind), 'zh') ||
            newestFirst(left, right),
        );
      case 'duration':
        return list.sort(
          (left, right) => dir * (jobDurationMs(right.job) - jobDurationMs(left.job)) || newestFirst(left, right),
        );
      default:
        return list.sort((left, right) => dir * newestFirst(left, right));
    }
  }, [filteredEntries, filters.sort, filters.sortDir]);

  // 全量统计（不受筛选影响），用于页脚「继续创作」统计条
  const totalCounts = useMemo(
    () => ({
      total: allEntries.length,
      image: allEntries.filter((entry) => entry.kind === 'image').length,
      video: allEntries.filter((entry) => entry.kind === 'video').length,
      mesh: allEntries.filter((entry) => entry.kind === 'mesh').length,
    }),
    [allEntries],
  );

  const selectedEntries = useMemo(() => allEntries.filter((entry) => selected.has(entry.key)), [allEntries, selected]);
  const selectedJobIds = useMemo(
    () => Array.from(new Set(selectedEntries.map((entry) => entry.jobId))),
    [selectedEntries],
  );

  const previewEntry = useMemo(
    () => (previewKey ? allEntries.find((entry) => entry.key === previewKey) ?? null : null),
    [previewKey, allEntries],
  );
  const previewJob = previewEntry ? jobsById.get(previewEntry.jobId) : undefined;
  const previewIndex = previewEntry ? sortedEntries.findIndex((entry) => entry.key === previewEntry.key) : -1;

  /* ---------------------------------------------------------------- 任务详情按需加载 */

  const ensureJob = async (jobId: string): Promise<MediaJob | undefined> => {
    const cached = jobsById.get(jobId);
    if (cached) return cached;
    if (fetching.current.has(jobId)) return undefined;
    fetching.current.add(jobId);
    try {
      const job = await get<MediaJob>(`/api/media/jobs/${jobId}`);
      setDetails((prev) => ({ ...prev, [jobId]: job }));
      return job;
    } catch (err) {
      toast.push('err', `读取任务失败：${(err as Error).message}`);
      return undefined;
    } finally {
      fetching.current.delete(jobId);
    }
  };

  useEffect(() => {
    if (!previewEntry || previewEntry.job) return;
    void ensureJob(previewEntry.jobId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewEntry?.key, previewEntry?.job?.id]);

  // 刷新后条目消失（被删/筛选）时自动关闭预览
  useEffect(() => {
    if (!previewKey || galleryState.loading) return;
    if (!allEntries.some((entry) => entry.key === previewKey)) setPreviewKey(null);
  }, [allEntries, previewKey, galleryState.loading]);

  /* ---------------------------------------------------------------- 预览切换 */

  const previewNav = (delta: number) => {
    if (!sortedEntries.length) return;
    const base = previewIndex >= 0 ? previewIndex : 0;
    const next = (base + delta + sortedEntries.length) % sortedEntries.length;
    setPreviewKey(sortedEntries[next].key);
  };

  useEffect(() => {
    if (!previewKey) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        previewNav(-1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        previewNav(1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewKey, previewIndex, sortedEntries]);

  /* ---------------------------------------------------------------- 选择 */

  const toggleSelect = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectAllFiltered = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const entry of filteredEntries) next.add(entry.key);
      return next;
    });
  };

  const clearSelection = () => setSelected(new Set());

  /* ---------------------------------------------------------------- 复制 / 参考图 */

  const handleCopy = async (label: string, value?: string) => {
    if (!value) {
      toast.push('err', `${label} 为空，无法复制`);
      return;
    }
    const ok = await copyText(value);
    toast.push(ok ? 'ok' : 'err', ok ? `${label} 已复制` : `${label} 复制失败，请手动选择复制`);
  };

  const handleUseAsRef = (entry: GalleryEntry) => {
    // 图像页已消费 ?ref= 并给出「已从画廊填入参考图」提示，这里只负责跳转，避免重复 toast
    navigate(`/image?ref=${encodeURIComponent(entry.output.url)}`);
  };

  /* ---------------------------------------------------------------- 提示词库（localStorage） */

  const persistPrompts = (next: SavedPrompt[]) => {
    setSavedPrompts(next);
    saveLocal('gallery.prompts', next);
  };

  const handleAddPrompt = (text: string, tags: string[] = []) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const nextTags = Array.from(new Set(tags.map((tag) => tag.trim()).filter(Boolean)));
    const existing = savedPrompts.find((prompt) => prompt.text.trim() === trimmed);
    if (existing) {
      if (nextTags.length) {
        const mergedTags = Array.from(new Set([...(existing.tags ?? []), ...nextTags]));
        persistPrompts(savedPrompts.map((prompt) => (prompt.id === existing.id ? { ...prompt, tags: mergedTags } : prompt)));
        toast.push('info', '提示词已存在，已合并新标签');
      } else {
        toast.push('info', '这条提示词已经在库里了');
      }
      return;
    }
    persistPrompts([
      { id: `p_${Date.now().toString(36)}`, text: trimmed, createdAt: Date.now(), tags: nextTags },
      ...savedPrompts,
    ]);
    toast.push('ok', nextTags.length ? `已收藏到提示词库（标签：${nextTags.join('、')}）` : '已收藏到提示词库');
  };

  const handleRemovePrompt = (id: string) => {
    persistPrompts(savedPrompts.filter((prompt) => prompt.id !== id));
    toast.push('ok', '已从提示词库删除');
  };

  const handleClearPrompts = () => {
    persistPrompts([]);
    toast.push('ok', '提示词库已清空');
  };

  const handleCopyPrompt = (text: string) => {
    void handleCopy('提示词', text);
  };

  const handleGeneratePrompt = (text: string) => {
    // 图像页已消费 ?prompt= 并提示「已从画廊填入提示词」
    navigate(`/image?prompt=${encodeURIComponent(text)}`);
  };

  const handleExportPrompts = () => {
    if (!savedPrompts.length) {
      toast.push('err', '提示词库为空，没有可导出的内容');
      return;
    }
    const payload = {
      app: 'starnest',
      kind: 'gallery-prompts',
      version: 1,
      exportedAt: Date.now(),
      prompts: savedPrompts,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `starnest-prompts-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(url);
    toast.push('ok', `已导出 ${savedPrompts.length} 条提示词`);
  };

  const handleImportPrompts = async (file: File) => {
    try {
      const raw = await file.text();
      const parsed = JSON.parse(raw) as unknown;
      const list = Array.isArray(parsed) ? parsed : (parsed as { prompts?: unknown })?.prompts;
      if (!Array.isArray(list)) throw new Error('JSON 里没有 prompts 数组');
      const seen = new Set(savedPrompts.map((prompt) => prompt.text.trim()));
      const merged: SavedPrompt[] = [];
      for (const [index, item] of list.entries()) {
        const record = item as { text?: unknown; createdAt?: unknown; tags?: unknown };
        const text = typeof record?.text === 'string' ? record.text.trim() : '';
        if (!text || seen.has(text)) continue;
        seen.add(text);
        // 兼容旧数据：tags 缺失或非数组时按空处理
        const tags = Array.isArray(record?.tags)
          ? Array.from(new Set(record.tags.filter((tag): tag is string => typeof tag === 'string').map((tag) => tag.trim()).filter(Boolean)))
          : [];
        merged.push({
          id: `p_${Date.now().toString(36)}_${index}`,
          text,
          createdAt:
            typeof record?.createdAt === 'number' && Number.isFinite(record.createdAt) ? record.createdAt : Date.now(),
          tags,
        });
      }
      if (!merged.length) {
        toast.push('info', '没有可导入的新提示词（为空或都已存在）');
        return;
      }
      persistPrompts([...merged, ...savedPrompts]);
      toast.push('ok', `已导入 ${merged.length} 条提示词`);
    } catch (err) {
      toast.push('err', `导入失败：${(err as Error).message}`);
    }
  };

  /* ---------------------------------------------------------------- 标签管理（重命名 / 合并 / 批量打标签） */

  const handleRenameTag = (from: string, to: string) => {
    const target = to.trim();
    if (!target || target === from) {
      toast.push('err', '新标签不能为空或与原标签相同');
      return;
    }
    let touched = 0;
    const merged: SavedPrompt[] = savedPrompts.map((prompt) => {
      if (!(prompt.tags ?? []).includes(from)) return prompt;
      touched += 1;
      const tags = Array.from(new Set((prompt.tags ?? []).map((tag) => (tag === from ? target : tag))));
      return { ...prompt, tags };
    });
    if (!touched) {
      toast.push('err', `没有提示词使用标签「${from}」`);
      return;
    }
    persistPrompts(merged);
    toast.push('ok', `标签「${from}」已重命名为「${target}」（${touched} 条）`);
  };

  const handleMergeTags = (source: string, target: string) => {
    const to = target.trim();
    if (!to || to === source) {
      toast.push('err', '请选择不同的目标标签');
      return;
    }
    let touched = 0;
    const merged: SavedPrompt[] = savedPrompts.map((prompt) => {
      const tags = prompt.tags ?? [];
      if (!tags.includes(source)) return prompt;
      touched += 1;
      return { ...prompt, tags: Array.from(new Set(tags.map((tag) => (tag === source ? to : tag)))) };
    });
    if (!touched) {
      toast.push('err', `没有提示词使用标签「${source}」`);
      return;
    }
    persistPrompts(merged);
    toast.push('ok', `标签「${source}」已合并到「${to}」（${touched} 条）`);
  };

  const handleBatchTag = (ids: string[], tag: string) => {
    const target = tag.trim();
    if (!target) {
      toast.push('err', '请先输入或选择标签');
      return;
    }
    if (!ids.length) {
      toast.push('err', '请先勾选提示词');
      return;
    }
    let touched = 0;
    const next = savedPrompts.map((prompt) => {
      if (!ids.includes(prompt.id)) return prompt;
      const tags = prompt.tags ?? [];
      if (tags.includes(target)) return prompt;
      touched += 1;
      return { ...prompt, tags: [...tags, target] };
    });
    if (!touched) {
      toast.push('info', `所选提示词都已有标签「${target}」`);
      return;
    }
    persistPrompts(next);
    toast.push('ok', `已给 ${touched} 条提示词加上标签「${target}」`);
  };

  /* ---------------------------------------------------------------- 导出为 Markdown / 存为文档 */

  const [markdownPreview, setMarkdownPreview] = useState<string | null>(null);
  const [markdownSaving, setMarkdownSaving] = useState(false);
  const [savedDoc, setSavedDoc] = useState<{ id: string; name: string } | null>(null);

  const buildMarkdown = (entries: GalleryEntry[]): string => {
    const groups = new Map<string, GalleryEntry[]>();
    for (const entry of entries) {
      const list = groups.get(entry.jobId) ?? [];
      list.push(entry);
      groups.set(entry.jobId, list);
    }
    const lines: string[] = [
      '# 星巢创作画廊导出',
      '',
      `> 导出时间：${new Date().toLocaleString('zh-CN', { hour12: false })} · 共 ${groups.size} 个任务 / ${entries.length} 个产出`,
      '',
    ];
    let index = 0;
    for (const [jobId, items] of groups) {
      index += 1;
      const first = items[0];
      const job = first.job;
      const title = (first.prompt || '未命名作品').split('\n')[0].slice(0, 48) || '未命名作品';
      lines.push(`## ${index}. ${title}`, '');
      lines.push(`- 任务 ID：\`${jobId}\``);
      lines.push(`- 引擎：${providerKindLabel(first.providerKind)} · 厂商：${first.providerName}`);
      lines.push(`- 模型：${job?.model ?? first.model}`);
      if (job) {
        lines.push(
          `- 创建：${new Date(job.createdAt).toLocaleString('zh-CN', { hour12: false })} · 耗时：${formatDurationMs(jobDurationMs(job))}`,
        );
      }
      const paramRows = outputParams(job);
      if (paramRows.length) lines.push(`- 参数：${paramRows.map((row) => `${row.label}=${row.value}`).join(' · ')}`);
      const seed = seedOf(job, first.output);
      if (seed !== undefined) lines.push(`- seed：${seed}`);
      const templateId = templateIdOf(job);
      if (templateId) lines.push(`- templateId：\`${templateId}\``);
      lines.push('', '### 提示词', '', first.prompt || '（无提示词）', '');
      if (job?.negative) lines.push('### 负向提示词', '', job.negative, '');
      lines.push('### 产出', '');
      for (const item of items) {
        const size =
          item.output.width && item.output.height ? `${item.output.width}×${item.output.height}` : '';
        lines.push(`![${title}](${item.output.url})`, '');
        lines.push(`- 链接：\`${item.output.url}\`${size ? `（${size}，${item.output.mime}）` : `（${item.output.mime}）`}`);
        lines.push('');
      }
      if (job) lines.push('### 参数 JSON', '', '```json', paramsJson(job), '```', '');
    }
    return lines.join('\n');
  };

  const openMarkdownExport = async () => {
    if (!selectedEntries.length) {
      toast.push('err', '请先勾选要导出的作品');
      return;
    }
    const jobMap = new Map<string, MediaJob>();
    for (const entry of selectedEntries) if (entry.job) jobMap.set(entry.jobId, entry.job);
    for (const entry of selectedEntries) {
      if (jobMap.has(entry.jobId)) continue;
      const job = await ensureJob(entry.jobId);
      if (job) jobMap.set(entry.jobId, job);
    }
    const enriched = selectedEntries.map((entry) => ({ ...entry, job: jobMap.get(entry.jobId) ?? entry.job }));
    setMarkdownPreview(buildMarkdown(enriched));
    setSavedDoc(null);
  };

  const downloadMarkdown = () => {
    if (!markdownPreview) return;
    const blob = new Blob([markdownPreview], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `starnest-gallery-${new Date().toISOString().slice(0, 10)}.md`;
    link.click();
    URL.revokeObjectURL(url);
    toast.push('ok', 'Markdown 已开始下载');
  };

  const saveMarkdownDoc = async () => {
    if (!markdownPreview) return;
    setMarkdownSaving(true);
    try {
      const doc = await post<{ id: string; name: string }>('/api/docs/paste', {
        name: `创作画廊-${new Date().toISOString().slice(0, 10)}.md`,
        text: markdownPreview,
      });
      setSavedDoc({ id: doc.id, name: doc.name });
      toast.push('ok', `已保存为文档「${doc.name}」`);
    } catch (err) {
      toast.push('err', `保存为文档失败：${(err as Error).message}`);
    } finally {
      setMarkdownSaving(false);
    }
  };

  /* ---------------------------------------------------------------- 重试 */

  const handleRetry = async (entry: GalleryEntry) => {
    const job = await ensureJob(entry.jobId);
    if (!job) return;
    const params = job.params ?? {};
    try {
      if (job.kind === 'image') {
        await post('/api/media/image', {
          providerId: job.providerId,
          model: job.model,
          prompt: job.prompt,
          negative: job.negative,
          width: numericParam(params, 'width', 1024),
          height: numericParam(params, 'height', 1024),
          steps: params.steps,
          cfg: params.cfg,
          seed: params.seed,
          batch: numericParam(params, 'batch', 1),
          refImages: job.refImages,
          strength: params.strength,
          templateId: params.templateId,
          async: true,
        });
      } else if (job.kind === 'video') {
        await post('/api/media/video', {
          providerId: job.providerId,
          model: job.model,
          prompt: job.prompt,
          negative: job.negative,
          duration: numericParam(params, 'duration', 4),
          aspect: typeof params.aspect === 'string' ? params.aspect : '16:9',
          fps: numericParam(params, 'fps', 24),
          imageUrl: typeof params.imageUrl === 'string' ? params.imageUrl : job.refImages?.[0],
          templateId: params.templateId,
          async: true,
        });
      } else {
        toast.push('err', '渲染任务请到「建模」工作室重试');
        return;
      }
      toast.push('ok', '已按同样参数提交重试，可到「图像 / 视频」页查看进度');
    } catch (err) {
      toast.push('err', `重试失败：${(err as Error).message}`);
    }
  };

  /* ---------------------------------------------------------------- 删除 */

  const requestDelete = (jobIds: string[]) => {
    const unique = Array.from(new Set(jobIds));
    const keys = allEntries.filter((entry) => unique.includes(entry.jobId)).map((entry) => entry.key);
    setDeleteTarget({ jobIds: unique, keys, outputCount: keys.length });
  };

  /** 并发限流删除：每批最多 4 个，失败的任务整批重试 1 次（退避 400ms） */
  const deleteJobsLimited = async (jobIds: string[], concurrency = 4): Promise<{ succeeded: string[]; failed: string[] }> => {
    const succeeded: string[] = [];
    let pending = [...jobIds];
    setDeleteProgress({ done: 0, total: jobIds.length });
    for (let attempt = 0; attempt < 2 && pending.length; attempt += 1) {
      const failed: string[] = [];
      for (let start = 0; start < pending.length; start += concurrency) {
        const batch = pending.slice(start, start + concurrency);
        const results = await Promise.allSettled(batch.map((id) => del(`/api/media/jobs/${id}`)));
        results.forEach((result, index) => {
          if (result.status === 'fulfilled') succeeded.push(batch[index]);
          else failed.push(batch[index]);
        });
        setDeleteProgress({ done: succeeded.length + failed.length, total: jobIds.length });
      }
      pending = failed;
      if (pending.length) await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return { succeeded, failed: pending };
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const { succeeded, failed } = await deleteJobsLimited(deleteTarget.jobIds);
      const succeededJobSet = new Set(succeeded);
      const failedJobSet = new Set(failed);
      const succeededKeys = allEntries.filter((entry) => succeededJobSet.has(entry.jobId)).map((entry) => entry.key);
      if (succeeded.length) toast.push('ok', `已删除 ${succeeded.length} 个任务，产出文件已同步清理`);
      if (failed.length) {
        toast.push('err', `${failed.length} 个任务删除失败（已自动重试 1 次），已保留勾选，可再次删除`);
      }
      setSelected((prev) => {
        const next = new Set(prev);
        for (const key of succeededKeys) next.delete(key);
        // 失败的任务保留选择，方便直接重试
        for (const entry of allEntries) {
          if (failedJobSet.has(entry.jobId) && !next.has(entry.key)) next.add(entry.key);
        }
        return next;
      });
      if (previewEntry && succeededJobSet.has(previewEntry.jobId)) setPreviewKey(null);
      setDeleteTarget(null);
      refreshAll();
    } finally {
      setDeleting(false);
      setDeleteProgress(null);
    }
  };

  /* ---------------------------------------------------------------- 渲染 */

  const busy = deleting || galleryState.loading;
  const view = filters.view;

  return (
    <div className="page gallery-page">
      <GalleryToolbar
        filters={filters}
        onChange={(patch) => setFilters((prev) => ({ ...prev, ...patch }))}
        providers={providerOptions}
        engines={engineOptions}
        counts={counts}
        selectedCount={selectedEntries.length}
        busy={busy}
        onRefresh={refreshAll}
        onSelectAll={selectAllFiltered}
        onClearSelection={clearSelection}
        onBatchDelete={() => requestDelete(selectedJobIds)}
        promptCount={savedPrompts.length}
        onOpenPrompts={() => setPromptLibOpen(true)}
        onExportMarkdown={() => void openMarkdownExport()}
      />

      <GalleryTagBar tags={tagSummaries.slice(0, 8)} value={tagFilter} onChange={setTagFilter} />

      {galleryState.loading && !galleryState.data ? (
        view === 'grid' ? (
          <GallerySkeletonGrid />
        ) : (
          <GallerySkeletonList />
        )
      ) : galleryState.error ? (
        <Card>
          <Empty
            icon="image"
            title="画廊加载失败"
            description={galleryState.error}
            action={
              <Button size="sm" icon="refresh" onClick={refreshAll}>
                重试
              </Button>
            }
          />
        </Card>
      ) : !allEntries.length ? (
        <Card>
          <Empty
            icon="spark"
            title="画廊还是空的"
            description="去图像 / 视频工作室生成第一件作品，成功后会出现在这里，支持筛选、预览与一键复用。"
            action={
              <div className="row">
                <Button variant="primary" icon="spark" onClick={() => navigate('/image')}>
                  去图像工作室
                </Button>
                <Button icon="video" onClick={() => navigate('/video')}>
                  去视频工作室
                </Button>
              </div>
            }
          />
        </Card>
      ) : !filteredEntries.length ? (
        <Card>
          <Empty
            icon="image"
            title="没有匹配的创作"
            description={
              tagFilter !== 'all'
                ? `标签「${tagFilter}」下没有关联作品，清除标签筛选或换个关键词再试。`
                : '换一个关键词，或清除类型 / 厂商 / 引擎筛选后再试。'
            }
            action={
              <Button
                size="sm"
                icon="close"
                onClick={() => {
                  setFilters({ ...DEFAULT_FILTERS, view, sort: filters.sort, sortDir: filters.sortDir });
                  setTagFilter('all');
                }}
              >
                清除筛选
              </Button>
            }
          />
        </Card>
      ) : view === 'grid' ? (
        <GalleryGrid
          entries={sortedEntries}
          selected={selected}
          busy={busy}
          onToggleSelect={toggleSelect}
          onOpen={(entry) => setPreviewKey(entry.key)}
          onUseAsRef={handleUseAsRef}
          onRetry={handleRetry}
          onDelete={(entry) => requestDelete([entry.jobId])}
        />
      ) : (
        <GalleryList
          entries={sortedEntries}
          selected={selected}
          busy={busy}
          onToggleSelect={toggleSelect}
          onOpen={(entry) => setPreviewKey(entry.key)}
          onUseAsRef={handleUseAsRef}
          onRetry={handleRetry}
          onDelete={(entry) => requestDelete([entry.jobId])}
        />
      )}

      <Card className="gallery-cta" tight>
        <div className="gallery-cta-main">
          <div className="gallery-cta-copy">
            <span className="gallery-cta-title">继续创作</span>
            <span className="gallery-cta-desc">
              画廊里的作品都保存在本机 data/media，随时可以带着提示词、参数或参考图回到工作室继续生成。
            </span>
          </div>
          <div className="gallery-cta-actions">
            <Button variant="primary" icon="spark" onClick={() => navigate('/image')}>
              去图像工作室
            </Button>
            <Button icon="video" onClick={() => navigate('/video')}>
              去视频工作室
            </Button>
          </div>
        </div>
        <div className="gallery-cta-stats">
          <Chip icon="image">{`产出 ${totalCounts.total}`}</Chip>
          <Chip>{`图像 ${totalCounts.image}`}</Chip>
          <Chip>{`视频 ${totalCounts.video}`}</Chip>
          <Chip>{`渲染 ${totalCounts.mesh}`}</Chip>
          <Chip icon="book">{`提示词 ${savedPrompts.length}`}</Chip>
        </div>
      </Card>

      <div className="gallery-footnote tiny muted">
        {`共 ${totalCounts.total} 个产出 · 本地生成物 · 仅本机可见`}
        {selectedEntries.length ? ` · 已选 ${selectedEntries.length} 个` : ''}
      </div>

      <GalleryPreview
        entry={previewEntry}
        job={previewJob}
        loadingJob={Boolean(previewEntry && !previewJob)}
        index={previewIndex}
        total={sortedEntries.length}
        busy={busy}
        onClose={() => setPreviewKey(null)}
        onPrev={() => previewNav(-1)}
        onNext={() => previewNav(1)}
        onCopy={handleCopy}
        onUseAsRef={handleUseAsRef}
        onRetry={handleRetry}
        onDelete={(entry) => requestDelete([entry.jobId])}
        onSavePrompt={handleAddPrompt}
      />

      <PromptLibrary
        open={promptLibOpen}
        prompts={savedPrompts}
        onClose={() => setPromptLibOpen(false)}
        onAdd={handleAddPrompt}
        onRemove={handleRemovePrompt}
        onClear={handleClearPrompts}
        onCopy={handleCopyPrompt}
        onGenerate={handleGeneratePrompt}
        onExport={handleExportPrompts}
        onImport={(file) => void handleImportPrompts(file)}
        onRenameTag={handleRenameTag}
        onMergeTags={handleMergeTags}
        onBatchTag={handleBatchTag}
        tagFilter={tagFilter}
        onTagFilter={setTagFilter}
      />

      <Modal
        open={Boolean(markdownPreview)}
        title="导出为 Markdown"
        width={940}
        onClose={() => {
          if (!markdownSaving) {
            setMarkdownPreview(null);
            setSavedDoc(null);
          }
        }}
        footer={
          <>
            <Button size="sm" variant="ghost" icon="copy" onClick={() => void handleCopy('Markdown', markdownPreview ?? '')}>
              复制 Markdown
            </Button>
            <Button size="sm" variant="ghost" icon="download" onClick={downloadMarkdown}>
              下载 .md
            </Button>
            <span className="spacer" />
            {savedDoc ? (
              <>
                <span className="tiny muted">已存为文档 · </span>
                <a className="tiny" href={`#/docs?doc=${savedDoc.id}`} title="在文档工作室打开">
                  /docs?doc={savedDoc.id}
                </a>
                <Button size="sm" icon="doc" onClick={() => navigate(`/docs?doc=${savedDoc.id}`)}>
                  打开文档
                </Button>
              </>
            ) : (
              <Button size="sm" variant="primary" icon="doc" loading={markdownSaving} onClick={() => void saveMarkdownDoc()}>
                保存为文档
              </Button>
            )}
            <Button
              size="sm"
              onClick={() => {
                setMarkdownPreview(null);
                setSavedDoc(null);
              }}
              disabled={markdownSaving}
            >
              关闭
            </Button>
          </>
        }
      >
        <p className="tiny muted" style={{ marginBottom: 8 }}>
          将选中任务导出为 Markdown（含提示词、参数、seed/templateId 与产出链接），保存后会进入「文档工作室」。
        </p>
        <pre className="gallery-pre gallery-md-pre">{markdownPreview ?? ''}</pre>
      </Modal>

      <Modal
        open={Boolean(deleteTarget)}
        title="删除任务"
        onClose={() => {
          if (!deleting) setDeleteTarget(null);
        }}
        footer={
          <>
            <Button size="sm" onClick={() => setDeleteTarget(null)} disabled={deleting}>
              取消
            </Button>
            <Button size="sm" variant="danger" icon="trash" loading={deleting} onClick={() => void confirmDelete()}>
              确认删除
            </Button>
          </>
        }
      >
        <p>
          将删除 <strong>{deleteTarget?.jobIds.length ?? 0}</strong> 个任务及其 <strong>{deleteTarget?.outputCount ?? 0}</strong>{' '}
          个产出，任务记录与 data/media 下的文件会一起清理，无法恢复。
        </p>
        {deleteProgress ? (
          <div className="gallery-delete-progress">
            <Progress value={deleteProgress.total ? deleteProgress.done / deleteProgress.total : 0} tone="cool" />
            <span className="tiny muted">
              {`正在删除 ${deleteProgress.done}/${deleteProgress.total}（每批 4 个，失败自动重试 1 次）`}
            </span>
          </div>
        ) : (
          <p className="tiny muted" style={{ marginTop: 8 }}>
            删除会并发执行（每批 4 个），失败的任务会自动重试 1 次；仍失败的任务会保留勾选，方便再次删除。
          </p>
        )}
      </Modal>
    </div>
  );
}
