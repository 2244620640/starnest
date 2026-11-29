import { useEffect, useMemo, useState, type ComponentType } from 'react';
import { ROUTES, navigate, useRoute, type RouteKey } from './lib/router.ts';
import { AppProvider, useApp } from './lib/appContext.tsx';
import { loadLocal, saveLocal } from './lib/api.ts';
import { ToastProvider, Button } from './components/ui.tsx';
import { Icon } from './components/icons.tsx';
import { PetDock } from './components/PetDock.tsx';
import './styles/app.css';

import DashboardPage from './pages/Dashboard.tsx';
import ChatPage from './pages/Chat.tsx';
import DocsPage from './pages/Docs.tsx';
import CodePage from './pages/Code.tsx';
import ImagePage from './pages/Image.tsx';
import VideoPage from './pages/Video.tsx';
import Studio3DPage from './pages/Studio3D.tsx';
import DormPage from './pages/Dorm.tsx';
import SettingsPage from './pages/Settings.tsx';
import PetWindowPage from './pages/PetWindow.tsx';
import HousePage from './pages/House.tsx';
import GalleryPage from './pages/Gallery.tsx';
import EnginesPage from './pages/Engines.tsx';
import DeployPage from './pages/Deploy.tsx';
import AvatarPage from './pages/Avatar.tsx';
import MemoryPage from './pages/Memory.tsx';
import CompanionPage from './pages/Companion.tsx';

export type PageProps = { params: URLSearchParams };

const PAGES: Record<RouteKey, ComponentType<PageProps>> = {
  dashboard: DashboardPage,
  chat: ChatPage,
  docs: DocsPage,
  code: CodePage,
  image: ImagePage,
  video: VideoPage,
  studio3d: Studio3DPage,
  dorm: DormPage,
  settings: SettingsPage,
  pet: PetWindowPage,
  house: HousePage,
  gallery: GalleryPage,
  engines: EnginesPage,
  deploy: DeployPage,
  avatar: AvatarPage,
  memory: MemoryPage,
  companion: CompanionPage,
};

const THEMES = ['aurora', 'midnight', 'sakura', 'forest'] as const;
const THEME_LABELS: Record<string, string> = {
  aurora: '明亮',
  midnight: '深色',
  sakura: '暖光',
  forest: '青竹',
};
const FLUSH_PAGES = new Set<RouteKey>(['chat', 'house']);

function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const items = useMemo(
    () => ROUTES.filter((r) => !query || `${r.label}${r.hint}${r.path}`.toLowerCase().includes(query.toLowerCase())),
    [query],
  );

  useEffect(() => {
    if (open) {
      setQuery('');
      setCursor(0);
    }
  }, [open]);

  if (!open) return null;
  return (
    <div className="overlay" onClick={onClose}>
      <div className="cmdk" onClick={(event) => event.stopPropagation()}>
        <input
          className="cmdk-input"
          autoFocus
          placeholder="跳转到…（Esc 关闭）"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') onClose();
            if (event.key === 'ArrowDown') setCursor((c) => Math.min(items.length - 1, c + 1));
            if (event.key === 'ArrowUp') setCursor((c) => Math.max(0, c - 1));
            if (event.key === 'Enter' && items[cursor]) {
              navigate(items[cursor].path);
              onClose();
            }
          }}
        />
        <div className="cmdk-list">
          {items.map((item, index) => (
            <div
              key={item.key}
              className={`cmdk-item ${index === cursor ? 'active' : ''}`}
              onMouseEnter={() => setCursor(index)}
              onClick={() => {
                navigate(item.path);
                onClose();
              }}
            >
              <Icon name={item.icon as never} size={15} />
              <span>{item.label}</span>
              <span className="spacer" />
              <span className="tiny muted">{item.hint}</span>
            </div>
          ))}
          {!items.length ? <div className="cmdk-item">没有匹配项</div> : null}
        </div>
      </div>
    </div>
  );
}

function Shell() {
  const route = useRoute();
  const { settings, models, updateSettings, ready } = useApp();
  const [cmdk, setCmdk] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => loadLocal('ui.sidebarCollapsed', false));
  // 桌面壳有独立透明桌宠窗口时，主界面不再渲染第二只桌宠
  const desktopShell = typeof window !== 'undefined' && Boolean((window as Window & { starnestDesktop?: { electron?: string } }).starnestDesktop?.electron);
  useEffect(() => {
    saveLocal('ui.sidebarCollapsed', sidebarCollapsed);
  }, [sidebarCollapsed]);
  const Page = PAGES[route.key];

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCmdk((v) => !v);
      }
      if ((event.ctrlKey || event.metaKey) && /^[1-9]$/.test(event.key)) {
        event.preventDefault();
        const target = ROUTES[Number(event.key) - 1];
        if (target) navigate(target.path);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const groups = ['创作', '生活', '系统'] as const;
  const cycleTheme = () => {
    const index = THEMES.indexOf(settings.theme as (typeof THEMES)[number]);
    void updateSettings({ theme: THEMES[(index + 1) % THEMES.length] });
  };

  // 桌面桌宠窗口：整页透明，不渲染工作台外壳
  if (route.key === 'pet') return <PetWindowPage params={route.params} />;
  // 小屋壁纸页：独立全屏（可直接给 OBS / 桌面壁纸用）
  if (route.key === 'house') return <HousePage params={route.params} />;

  return (
    <div className={`app ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">✦</div>
          <div className="brand-text">
            <div className="brand-title">StarNest</div>
            <div className="brand-sub">星巢 · 私人 AI 工作台</div>
          </div>
          <button
            type="button"
            className="sidebar-toggle"
            onClick={() => setSidebarCollapsed((prev) => !prev)}
            title={sidebarCollapsed ? '展开侧栏' : '收起侧栏'}
            aria-label={sidebarCollapsed ? '展开侧栏' : '收起侧栏'}
          >
            <Icon name={sidebarCollapsed ? 'menu' : 'chevronLeft'} size={14} />
          </button>
        </div>

        <button className={`nav-item ${route.key === 'dashboard' ? 'active' : ''}`} onClick={() => navigate('/')} title="今日总览">
          <Icon name="home" size={16} />
          <span className="nav-item-label">今日</span>
        </button>

        {groups.map((group) => (
          <div key={group}>
            <div className="nav-group-label">{group}</div>
            {ROUTES.filter((r) => r.group === group && r.key !== 'dashboard' && !r.hidden).map((item) => (
              <button
                key={item.key}
                className={`nav-item ${route.key === item.key ? 'active' : ''}`}
                onClick={() => navigate(item.path)}
                title={item.hint}
              >
                <Icon name={item.icon as never} size={16} />
                <span className="nav-item-label">{item.label}</span>
              </button>
            ))}
          </div>
        ))}

        <div className="sidebar-footer">
          <div className="user-chip" title={settings.userName || '旅行者'}>
            {settings.userAvatar ? (
              <img className="user-avatar user-avatar-img" src={settings.userAvatar} alt={settings.userName || '头像'} />
            ) : (
              <div className="user-avatar">{(settings.userName || '旅')[0]}</div>
            )}
            <div className="user-meta">
              <div style={{ fontSize: 12.5, fontWeight: 500, lineHeight: 1.4 }}>{settings.userName || '旅行者'}</div>
              <div className="tiny muted" style={{ fontSize: 10.5 }}>
                {settings.userTitle || `${models.length} 个模型可用`}
              </div>
            </div>
          </div>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div>
            <div className="topbar-title">{route.def.label}</div>
            <div className="topbar-sub">{route.def.hint}</div>
          </div>
          <div className="topbar-actions">
            <Button variant="ghost" size="sm" icon={sidebarCollapsed ? 'menu' : 'chevronLeft'} onClick={() => setSidebarCollapsed((prev) => !prev)} title={sidebarCollapsed ? '展开侧栏' : '收起侧栏'} />
            <span className="chip" title="当前可用模型">
              <span className={`dot ${ready ? '' : 'off'}`} />
              {models.length} 模型
            </span>
            <Button variant="ghost" size="sm" icon="palette" onClick={cycleTheme} title="切换主题">
              {THEME_LABELS[settings.theme] ?? '明亮'}
            </Button>
            <Button variant="ghost" size="sm" icon="bolt" onClick={() => setCmdk(true)} title="命令面板 Ctrl+K">
              <span className="mono" style={{ fontSize: 11 }}>
                Ctrl K
              </span>
            </Button>
            <Button variant="ghost" size="sm" icon="gear" onClick={() => navigate('/settings')} title="设置" />
          </div>
        </header>

        <div className={`content ${FLUSH_PAGES.has(route.key) ? 'flush' : ''}`}>
          <Page params={route.params} />
        </div>
      </main>

      {desktopShell ? null : <PetDock />}
      <CommandPalette open={cmdk} onClose={() => setCmdk(false)} />
    </div>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <AppProvider>
        <Shell />
      </AppProvider>
    </ToastProvider>
  );
}
