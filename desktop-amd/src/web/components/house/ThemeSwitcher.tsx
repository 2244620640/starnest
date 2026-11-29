/**
 * ThemeSwitcher —— fish-house 主题包卡片面板。
 *
 * 能力：
 *  - 列出 /api/house/themes（封面、名称、角色 chip、video/sprite chip、内置标记、节点数）
 *  - 激活主题（激活后广播 HOUSE_THEME_EVENT，HouseStage 会重新拉 config/state）
 *  - 导入 zip（FormData file → /api/house/themes/import，展示后端 warnings）
 *  - 导出（GET /api/house/themes/:id/export，浏览器下载 zip）
 *  - 删除自定义主题（内置主题只能激活/导出）
 *  - 空态提示「导入 fish-house 主题包」
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ROOMMATE_BY_ID } from '../../../shared/characters.ts';
import type { HouseTheme, HouseThemeSummary } from '../../../shared/types.ts';
import { Button, Chip, useToast } from '../ui.tsx';
import { Icon } from '../icons.tsx';
import { HouseApiError, broadcastHouseTheme, houseApi, type HouseThemesResponse } from './houseApi.ts';
import '../../styles/house.css';

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

/* ==========================================================================
 *  数据 hook：主题列表 + 激活/导入/删除
 * ========================================================================== */

export interface HouseThemesState {
  themes: HouseThemeSummary[];
  activeId: string;
  loading: boolean;
  error: string;
  busyId: string;
  reload: () => void;
  activate: (id: string) => Promise<void>;
  importTheme: (file: File) => Promise<{ themeId: string; warnings: string[] }>;
  removeTheme: (id: string) => Promise<void>;
  /** 新建空白主题（2 节点默认图，PUT ?as=newId） */
  createTheme: () => Promise<{ themeId: string }>;
  /** 复制为新主题（PUT ?as=newId），快速基于现有主题改一版 */
  duplicateTheme: (id: string) => Promise<{ themeId: string }>;
}

/** 2 节点空白画布：循环等待 → 动作，后端 normalize 会补 library/durations 等字段 */
function blankTheme(id: string, name: string): HouseTheme {
  return {
    schema: 1,
    meta: { id, name, version: '1.0.0', kind: 'video', builtin: false },
    config: {
      flow: {
        nodes: [
          { id: 'wait_1', label: '循环等待', role: 'wait', loop: true, prompt: '', duration: 0, x: 260, y: 230 },
          { id: 'action_1', label: '动作节点', role: 'action', loop: false, prompt: '', duration: 4, x: 640, y: 230 },
        ],
        edges: [{ id: 'e_wait_action', from: 'wait_1', to: 'action_1', label: '' }],
      },
      settings: { crossfade_ms: 400, show_bubble: true },
      videos: {},
      audio: {},
      durations: { wait_1: 0, action_1: 4 },
      library: [],
      actions: [
        { key: 'wait_1', label: '循环等待', hint: '还没配素材时的循环占位', loop: true },
        { key: 'action_1', label: '动作节点', hint: '配一段视频或精灵图', loop: false },
      ],
    },
  };
}

export function useHouseThemes(): HouseThemesState {
  const [data, setData] = useState<HouseThemesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState('');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    houseApi
      .themes()
      .then((res) => {
        if (!alive) return;
        setData({ themes: Array.isArray(res?.themes) ? res.themes : [], activeId: res?.activeId ?? '' });
        setError('');
      })
      .catch((err) => {
        if (!alive) return;
        setData(null);
        setError(messageOf(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [tick]);

  const reload = useCallback(() => setTick((value) => value + 1), []);

  const activate = useCallback(
    async (id: string) => {
      setBusyId(id);
      try {
        await houseApi.activateTheme(id);
        setData((prev) => (prev ? { ...prev, activeId: id } : prev));
        broadcastHouseTheme(id);
        reload();
      } finally {
        setBusyId('');
      }
    },
    [reload],
  );

  const importTheme = useCallback(
    async (file: File) => {
      setBusyId('import');
      try {
        const res = await houseApi.importTheme(file);
        const themeId = res?.theme?.meta?.id ?? '';
        reload();
        broadcastHouseTheme(themeId);
        return { themeId, warnings: res?.warnings ?? [] };
      } finally {
        setBusyId('');
      }
    },
    [reload],
  );

  const removeTheme = useCallback(
    async (id: string) => {
      setBusyId(id);
      try {
        await houseApi.deleteTheme(id);
        reload();
        broadcastHouseTheme();
      } finally {
        setBusyId('');
      }
    },
    [reload],
  );

  const createTheme = useCallback(async () => {
    setBusyId('create');
    try {
      const count = (data?.themes ?? []).length + 1;
      const id = `theme_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
      const baseId = data?.activeId || data?.themes?.[0]?.id || 'default';
      await houseApi.updateTheme(baseId, blankTheme(id, `新小屋 ${count}`), id);
      reload();
      broadcastHouseTheme(id);
      return { themeId: id };
    } finally {
      setBusyId('');
    }
  }, [data, reload]);

  const duplicateTheme = useCallback(
    async (id: string) => {
      setBusyId(`copy:${id}`);
      try {
        let newId = '';
        try {
          // 新后端：POST /themes/:id/duplicate（复制整个主题目录，含素材文件）
          const result = await houseApi.duplicateTheme(id);
          newId = result.id;
        } catch (error) {
          const legacyBackend =
            error instanceof HouseApiError && (error.status === 404 || error.status === 405 || error.status === 501);
          if (!legacyBackend) throw error;
          // 旧后端兼容：读对外版主题 → 改名 → PUT ?as=
          const detail = await houseApi.themeDetail(id);
          newId = `copy_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
          const body: HouseTheme = {
            ...detail.theme,
            meta: { ...detail.theme.meta, name: `${detail.theme.meta?.name || id} 副本` },
          };
          await houseApi.updateTheme(id, body, newId);
        }
        reload();
        broadcastHouseTheme(newId);
        return { themeId: newId };
      } finally {
        setBusyId('');
      }
    },
    [reload],
  );

  return {
    themes: data?.themes ?? [],
    activeId: data?.activeId ?? '',
    loading,
    error,
    busyId,
    reload,
    activate,
    importTheme,
    removeTheme,
    createTheme,
    duplicateTheme,
  };
}

/* ==========================================================================
 *  卡片面板
 * ========================================================================== */

export interface ThemeSwitcherProps {
  state: HouseThemesState;
  /** 覆盖高亮的激活主题（例如 ?theme= 固定主题时） */
  activeId?: string;
  onActiveChange?: (id: string) => void;
  compact?: boolean;
  className?: string;
  onEdit?: (id: string) => void;
  /** 新建空白主题成功后的回调（例如自动打开画布编辑器） */
  onCreated?: (id: string) => void;
}

function kindLabel(theme: HouseThemeSummary): string {
  return theme.kind === 'sprite' ? 'sprite' : 'video';
}

export function ThemeSwitcher({
  state,
  activeId,
  onActiveChange,
  compact = false,
  className = '',
  onEdit,
  onCreated,
}: ThemeSwitcherProps) {
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const current = activeId ?? state.activeId;
  const [charFilter, setCharFilter] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [importWarnings, setImportWarnings] = useState<string[]>([]);
  const [warnOnly, setWarnOnly] = useState(false);
  const [themeWarnings, setThemeWarnings] = useState<Record<string, string[]>>({});
  const [warnLoading, setWarnLoading] = useState(false);

  const charOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const theme of state.themes) {
      if (!theme.charId) continue;
      map.set(theme.charId, ROOMMATE_BY_ID.get(theme.charId)?.name ?? theme.charId);
    }
    return [...map.entries()];
  }, [state.themes]);

  const visibleThemes = (warnOnly ? state.themes.filter((theme) => Boolean(themeWarnings[theme.id])) : state.themes).filter(
    (theme) => !charFilter || theme.charId === charFilter,
  );

  /** 主题素材体检：只在开启「只看素材问题」时按需拉取，避免面板每次打开都请求 N 个详情 */
  useEffect(() => {
    if (!warnOnly || !state.themes.length) return;
    let alive = true;
    setWarnLoading(true);
    Promise.all(
      state.themes.map(async (theme) => {
        try {
          const detail = await houseApi.themeDetail(theme.id);
          return [theme.id, detail.warnings] as const;
        } catch {
          return [theme.id, [] as string[]] as const;
        }
      }),
    )
      .then((entries) => {
        if (!alive) return;
        const map: Record<string, string[]> = {};
        for (const [id, warnings] of entries) {
          if (warnings.length) map[id] = warnings;
        }
        setThemeWarnings(map);
        setWarnLoading(false);
      })
      .catch(() => {
        if (alive) setWarnLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [warnOnly, state.themes]);

  const handleCreate = async () => {
    try {
      const result = await state.createTheme();
      toast.push('ok', `已新建空白主题「${result.themeId}」，可在画布编辑器里加素材`);
      onCreated?.(result.themeId);
    } catch (error) {
      toast.push('err', messageOf(error));
    }
  };

  const handleDuplicate = async (theme: HouseThemeSummary) => {
    try {
      const result = await state.duplicateTheme(theme.id);
      toast.push('ok', `已复制为「${result.themeId}」，可直接编辑`);
      onCreated?.(result.themeId);
    } catch (error) {
      toast.push('err', messageOf(error));
    }
  };

  const toggleCharFilter = (charId: string) => {
    setCharFilter((prev) => (prev === charId ? '' : charId));
  };

  const handleActivate = async (theme: HouseThemeSummary) => {
    try {
      await state.activate(theme.id);
      onActiveChange?.(theme.id);
      toast.push('ok', `已切换到「${theme.name}」`);
    } catch (error) {
      toast.push('err', messageOf(error));
    }
  };

  const handleImport = async (file: File | undefined) => {
    if (!file) return;
    if (!/\.zip$/i.test(file.name)) {
      toast.push('err', '只支持导入 fish-house 主题包 zip');
      return;
    }
    setImportWarnings([]);
    try {
      const result = await state.importTheme(file);
      toast.push('ok', result.themeId ? `已导入主题「${result.themeId}」` : '主题包已导入');
      if (result.warnings.length) {
        setImportWarnings(result.warnings);
        toast.push('info', result.warnings.slice(0, 2).join('；'));
      }
    } catch (error) {
      toast.push('err', messageOf(error));
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const handleExport = (theme: HouseThemeSummary) => {
    try {
      const anchor = document.createElement('a');
      anchor.href = houseApi.exportUrl(theme.id);
      anchor.download = `${theme.id}.zip`;
      anchor.rel = 'noopener';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } catch (error) {
      toast.push('err', messageOf(error));
    }
  };

  const handleDelete = async (theme: HouseThemeSummary) => {
    if (!window.confirm(`删除自定义主题「${theme.name}」？主题包文件会一起删掉，内置主题不受影响。`)) return;
    try {
      await state.removeTheme(theme.id);
      toast.push('ok', '主题已删除');
    } catch (error) {
      toast.push('err', messageOf(error));
    }
  };

  return (
    <section
      className={`house-theme-switcher ${compact ? 'compact' : ''} ${dragOver ? 'dragover' : ''} ${className}`.trim()}
      onDragEnter={(event) => {
        event.preventDefault();
        setDragOver(true);
      }}
      onDragOver={(event) => {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDragOver(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragOver(false);
        const file = event.dataTransfer?.files?.[0];
        void handleImport(file);
      }}
    >
      {dragOver ? <div className="house-theme-drop-hint">松开导入 fish-house 主题包 zip</div> : null}
      <div className="house-theme-head">
        <div className="house-theme-title">
          <Icon name="palette" size={15} />
          <strong>小屋主题包</strong>
          <span className="tiny muted">
            {state.themes.length ? `${state.themes.length} 个 · 来自 fish-house 主题包` : 'fish-house 同构主题'}
          </span>
        </div>
        <span className="spacer" />
        <Button size="sm" variant="ghost" icon="refresh" onClick={state.reload} title="刷新主题列表">
          刷新
        </Button>
        <Button
          size="sm"
          icon="plus"
          loading={state.busyId === 'create'}
          onClick={() => void handleCreate()}
          title="新建 2 节点空白主题"
          data-house-new-theme="1"
        >
          新建主题
        </Button>
        <Button
          size="sm"
          icon="upload"
          loading={state.busyId === 'import'}
          onClick={() => fileRef.current?.click()}
          data-house-import="1"
        >
          导入 zip
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept=".zip,application/zip,application/x-zip-compressed"
          hidden
          onChange={(event) => void handleImport(event.target.files?.[0])}
        />
      </div>

      {state.loading && !state.themes.length ? (
        <div className="house-theme-status">
          <span className="spinner" /> 正在读取主题包…
        </div>
      ) : null}

      {state.error && !state.themes.length ? (
        <div className="house-theme-status house-theme-status--error">
          读取主题列表失败：{state.error}
        </div>
      ) : null}

      {importWarnings.length ? (
        <div className="house-theme-warnings">
          <span>导入提示（{importWarnings.length}）</span>
          <ul>
            {importWarnings.slice(0, 6).map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
          <button type="button" className="house-theme-warnings-close" onClick={() => setImportWarnings([])} aria-label="关闭导入提示">
            ×
          </button>
        </div>
      ) : null}

      {!state.loading && !state.themes.length ? (
        <div className="house-theme-empty">
          <div className="house-theme-empty-title">还没有小屋主题</div>
          <div className="house-theme-empty-text">
            导入 fish-house 主题包（zip：theme.json + videos/ + 可选精灵图），或等待内置主题安装完成。
          </div>
          <Button size="sm" icon="upload" onClick={() => fileRef.current?.click()}>
            导入 fish-house 主题包
          </Button>
        </div>
      ) : null}

      {charOptions.length ? (
        <div className="house-theme-filter">
          <span className="house-theme-filter-label">角色筛选</span>
          <button
            type="button"
            className={`house-theme-filter-chip ${charFilter ? '' : 'active'}`}
            onClick={() => setCharFilter('')}
            data-house-char-filter=""
          >
            全部 {state.themes.length}
          </button>
          {charOptions.map(([charId, name]) => (
            <button
              key={charId}
              type="button"
              className={`house-theme-filter-chip ${charFilter === charId ? 'active' : ''}`}
              onClick={() => toggleCharFilter(charId)}
              data-house-char-filter={charId}
            >
              角色 · {name}
            </button>
          ))}
          {charFilter ? <span className="tiny muted">显示 {visibleThemes.length} 个</span> : null}
        </div>
      ) : null}

      <div className="house-theme-filter">
        <span className="house-theme-filter-label">体检筛选</span>
        <button
          type="button"
          className={`house-theme-filter-chip ${warnOnly ? 'active' : ''}`}
          onClick={() => setWarnOnly((value) => !value)}
          title="只显示素材缺失/空文件等有体检问题的主题"
          data-house-warning-filter="1"
        >
          {warnLoading ? '素材检查中…' : warnOnly ? `只看素材问题（${visibleThemes.length}）` : '只看素材问题'}
        </button>
        {!warnOnly && Object.keys(themeWarnings).length ? (
          <span className="tiny muted">{Object.keys(themeWarnings).length} 个主题有素材提示</span>
        ) : null}
      </div>

      {state.themes.length ? (
        <div className="house-theme-grid">
          {visibleThemes.map((theme) => {
            const active = theme.id === current;
            const charName = theme.charId ? ROOMMATE_BY_ID.get(theme.charId)?.name : '';
            return (
              <article key={theme.id} className={`house-theme-card ${active ? 'active' : ''}`} data-theme-id={theme.id}>
                <div className="house-theme-cover">
                  {theme.cover ? (
                    <img src={theme.cover} alt={theme.name} loading="lazy" />
                  ) : (
                    <span className="house-theme-cover-fallback">{theme.kind === 'sprite' ? 'sprite' : 'video'}</span>
                  )}
                  {active ? <span className="house-theme-active-badge">使用中</span> : null}
                  {themeWarnings[theme.id]?.length ? (
                    <span
                      className="house-theme-warning-badge"
                      title={themeWarnings[theme.id].join('\n')}
                      data-theme-warning={themeWarnings[theme.id].length}
                    >
                      ⚠ {themeWarnings[theme.id].length}
                    </span>
                  ) : null}
                </div>
                <div className="house-theme-body">
                  <div className="house-theme-name" title={`${theme.name}（${theme.id}）`}>
                    {theme.name}
                  </div>
                  <div className="house-theme-chips">
                    <Chip>{kindLabel(theme)}</Chip>
                    <Chip>{theme.nodeCount} 节点</Chip>
                    {theme.builtin ? <Chip tone="accent">内置</Chip> : null}
                    {charName ? (
                      <button
                        type="button"
                        className={`chip ok house-theme-char-chip ${charFilter === theme.charId ? 'active' : ''}`}
                        title={`只看「${charName}」的屋子`}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (theme.charId) toggleCharFilter(theme.charId);
                        }}
                      >
                        角色 · {charName}
                      </button>
                    ) : null}
                  </div>
                  {!compact ? (
                    <div className="house-theme-desc">{theme.description || '来自 fish-house 的小屋主题包'}</div>
                  ) : null}
                </div>
                <div className="house-theme-actions">
                  <Button
                    size="sm"
                    variant={active ? 'ghost' : 'primary'}
                    loading={state.busyId === theme.id}
                    onClick={() => void handleActivate(theme)}
                    data-house-activate={theme.id}
                  >
                    {active ? '重新激活' : '激活'}
                  </Button>
                  {onEdit ? (
                    <Button size="sm" variant="ghost" icon="code" onClick={() => onEdit(theme.id)} title="编辑画布">
                      编辑
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="copy"
                    loading={state.busyId === `copy:${theme.id}`}
                    onClick={() => void handleDuplicate(theme)}
                    title="复制为新主题（PUT ?as=）"
                    data-house-duplicate={theme.id}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="download"
                    onClick={() => handleExport(theme)}
                    title="导出主题包 zip"
                    data-house-export={theme.id}
                  >
                    导出
                  </Button>
                  {theme.builtin ? null : (
                    <Button
                      size="sm"
                      variant="danger"
                      icon="trash"
                      onClick={() => void handleDelete(theme)}
                      title="删除自定义主题"
                      aria-label={`删除主题 ${theme.name}`}
                    />
                  )}
                </div>
              </article>
            );
          })}
        </div>
      ) : null}

      {state.themes.length && !visibleThemes.length ? (
        <div className="house-theme-empty">
          <div className="house-theme-empty-title">
            {warnOnly ? '没有检测到素材问题的主题' : '这个角色还没有专属小屋'}
          </div>
          <div className="house-theme-empty-text">
            {warnOnly ? '素材都在：视频/精灵图可访问，节点引用完整。' : '点「角色筛选 · 全部」回到所有主题，或导入一个带该 charId 的主题包。'}
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setCharFilter('');
              setWarnOnly(false);
            }}
          >
            显示全部主题
          </Button>
        </div>
      ) : null}
    </section>
  );
}

export default ThemeSwitcher;
