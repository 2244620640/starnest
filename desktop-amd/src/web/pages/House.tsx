/**
 * 小屋壁纸页（fish-house 同构）—— 独立全屏，不带工作台外壳。
 *
 * URL 参数：
 *  - ?theme=<id>   固定主题（与当前激活主题不同时进入预览模式，不干扰激活运行时）
 *  - ?wallpaper=1  只留舞台 + 气泡，隐藏全部控件（给 OBS 浏览器源 / 桌面壁纸用）
 *  - ?sound=1      默认开声（否则沿用 localStorage 里的声音偏好）
 *
 * 控件：主题面板（ThemeSwitcher）、编辑画布（CanvasEditor）、返回宿舍 / 星巢。
 */

import { useEffect, useState } from 'react';
import { navigate } from '../lib/router.ts';
import { Button, Chip } from '../components/ui.tsx';
import { Icon } from '../components/icons.tsx';
import { HouseStage } from '../components/house/HouseStage.tsx';
import { ThemeSwitcher, useHouseThemes } from '../components/house/ThemeSwitcher.tsx';
import { CanvasEditor } from '../components/house/CanvasEditor.tsx';
import '../styles/house.css';

export default function HousePage({ params }: { params: URLSearchParams }) {
  const themeParam = (params.get('theme') || '').trim();
  const wallpaper = params.get('wallpaper') === '1' || params.get('wallpaper') === 'true';
  const sound = params.get('sound') === '1' || params.get('sound') === 'true';
  const fitParamRaw = (params.get('fit') || '').trim();
  const fitParam = fitParamRaw === 'cover' || fitParamRaw === 'contain' ? fitParamRaw : undefined;
  const themes = useHouseThemes();
  const [panelOpen, setPanelOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorThemeId, setEditorThemeId] = useState('');

  const highlightedId = themeParam || themes.activeId;
  const editableThemeId = editorThemeId || themeParam || themes.activeId || themes.themes[0]?.id || '';
  const themeNameOf = (id: string): string => {
    if (!id) return '';
    return themes.themes.find((theme) => theme.id === id)?.name || id;
  };

  useEffect(() => {
    if (wallpaper) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPanelOpen(false);
        setEditorOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [wallpaper]);

  const handleActiveChange = (id: string) => {
    // 固定主题模式下激活了主题：回到「跟随当前主题」，否则画面会一直停在旧预览
    if (themeParam) navigate('/house');
  };

  const openEditor = (id?: string) => {
    const target = id || editableThemeId;
    if (!target) return;
    setEditorThemeId(target);
    setEditorOpen(true);
  };

  return (
    <div className={`house-page ${wallpaper ? 'house-page--wallpaper' : ''}`.trim()}>
      <HouseStage
        themeId={themeParam || undefined}
        mode="wallpaper"
        showTools={!wallpaper}
        defaultSound={sound ? true : undefined}
        initialFit={fitParam}
        defaultFit={wallpaper ? 'contain' : 'cover'}
        className="house-page-stage"
        onOpenThemes={() => setPanelOpen((value) => !value)}
        onEdit={() => openEditor()}
      />

      {wallpaper ? null : (
        <>
          <header className="house-page-bar">
            <button type="button" className="house-page-brand" onClick={() => navigate('/dorm')} title="回到宿舍">
              <Icon name="door" size={16} />
              <span>小屋壁纸</span>
            </button>
            <span className="house-page-sub">fish-house 主题包驱动的会动小屋</span>
            <span className="spacer" />
            {themeParam ? (
              <>
                <Chip tone="accent">固定主题 · {themeNameOf(themeParam)}</Chip>
                <Button size="sm" variant="ghost" icon="refresh" onClick={() => navigate('/house')}>
                  跟随当前主题
                </Button>
              </>
            ) : (
              <Chip tone="ok">
                {themes.activeId ? `当前主题 · ${themeNameOf(themes.activeId)}` : '主题加载中…'}
              </Chip>
            )}
            <Button
              size="sm"
              icon="palette"
              variant={panelOpen ? 'primary' : 'default'}
              onClick={() => setPanelOpen((value) => !value)}
              data-house-open-themes="1"
            >
              主题面板
            </Button>
            <Button size="sm" icon="code" disabled={!editableThemeId} onClick={() => openEditor()} data-house-open-editor="1">
              编辑画布
            </Button>
            <Button size="sm" variant="ghost" icon="home" onClick={() => navigate('/')}>
              返回星巢
            </Button>
          </header>

          {panelOpen ? (
            <aside className="house-page-panel" aria-label="小屋主题面板">
              <ThemeSwitcher
                state={themes}
                activeId={highlightedId}
                onActiveChange={handleActiveChange}
                onEdit={(id) => openEditor(id)}
              />
              <div className="house-page-panel-foot">
                <span className="tiny muted">导入 fish-house 的 theme.zip 后，可直接在这里切换</span>
                <Button size="sm" variant="ghost" onClick={() => setPanelOpen(false)}>
                  收起
                </Button>
              </div>
            </aside>
          ) : null}

          <CanvasEditor
            open={editorOpen}
            themeId={editableThemeId}
            themes={themes.themes}
            onClose={() => setEditorOpen(false)}
            onSaved={() => themes.reload()}
          />
        </>
      )}
    </div>
  );
}
