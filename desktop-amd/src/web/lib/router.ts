import { useEffect, useState } from 'react';

export type RouteKey =
  | 'dashboard'
  | 'chat'
  | 'docs'
  | 'code'
  | 'image'
  | 'video'
  | 'studio3d'
  | 'dorm'
  | 'settings'
  | 'pet'
  | 'house'
  | 'gallery'
  | 'engines'
  | 'companion'
  | 'deploy'
  | 'avatar'
  | 'memory';

export interface RouteDef {
  key: RouteKey;
  path: string;
  label: string;
  icon: string;
  hint: string;
  group: '创作' | '生活' | '系统';
  /** 不在侧边栏展示（如桌面桌宠独立窗口） */
  hidden?: boolean;
}

export const ROUTES: RouteDef[] = [
  { key: 'dashboard', path: '/', label: '今日', icon: 'home', hint: '总览与快捷入口', group: '系统' },
  { key: 'chat', path: '/chat', label: '对话', icon: 'chat', hint: '多模型对话工作台', group: '创作' },
  { key: 'docs', path: '/docs', label: '文档', icon: 'doc', hint: '解析 / 摘要 / 翻译', group: '创作' },
  { key: 'code', path: '/code', label: '代码', icon: 'code', hint: '工作区文件与 AI 补丁', group: '创作' },
  { key: 'image', path: '/image', label: '图像', icon: 'image', hint: '文生图 / 参考图 / 画廊', group: '创作' },
  { key: 'video', path: '/video', label: '视频', icon: 'video', hint: '文生视频与任务队列', group: '创作' },
  { key: 'studio3d', path: '/3d', label: '建模', icon: 'cube', hint: 'Blender 无头渲染', group: '创作' },
  { key: 'dorm', path: '/dorm', label: '宿舍', icon: 'door', hint: '桌宠与陪伴管理', group: '生活' },
  { key: 'settings', path: '/settings', label: '设置', icon: 'gear', hint: '厂商、密钥与偏好', group: '系统' },
  { key: 'gallery', path: '/gallery', label: '画廊', icon: 'image', hint: '生成物集中浏览与复用', group: '创作' },
  { key: 'engines', path: '/engines', label: '本地引擎', icon: 'cpu', hint: '启动 ComfyUI / Blender，自定义工作流与调参', group: '创作' },
  { key: 'deploy', path: '/deploy', label: '部署与预算', icon: 'download', hint: '按硬件划资源线，挑模型/工作流下载', group: '系统' },
  { key: 'memory', path: '/memory', label: '记忆', icon: 'book', hint: 'AI 记住的偏好/事实/约定，可增删检索', group: '生活' },
  { key: 'avatar', path: '/avatar', label: '虚拟形象', icon: 'heart', hint: 'VRM 皮套 · 透明背景 · 语音驱动口型（OBS 可捕获）', group: '生活' },
  { key: 'companion', path: '/companion', label: '智能陪伴', icon: 'eye', hint: '看屏幕给建议 · 独立输入代操作（不碰真实光标）', group: '生活' },
  { key: 'house', path: '/house', label: '小屋壁纸', icon: 'door', hint: 'fish-house 主题包驱动的会动小屋', group: '生活', hidden: true },
  { key: 'pet', path: '/pet', label: '桌宠', icon: 'heart', hint: '桌面桌宠窗口', group: '生活', hidden: true },
];

const BY_KEY = new Map(ROUTES.map((r) => [r.key, r]));

export interface RouteState {
  key: RouteKey;
  def: RouteDef;
  params: URLSearchParams;
  hash: string;
}

function parseHash(): RouteState {
  const raw = window.location.hash.replace(/^#/, '') || '/';
  const [pathname, query = ''] = raw.split('?');
  const def = ROUTES.find((r) => r.path === pathname) ?? ROUTES[0];
  return { key: def.key, def, params: new URLSearchParams(query), hash: raw };
}

let cache = parseHash();
const listeners = new Set<() => void>();

function emit() {
  cache = parseHash();
  for (const listener of listeners) listener();
}

window.addEventListener('hashchange', emit);

export function navigate(path: string, options: { replace?: boolean } = {}) {
  const target = `#${path.startsWith('/') ? path : `/${path}`}`;
  if (options.replace) window.location.replace(target);
  else window.location.hash = target;
}

export function useRoute(): RouteState {
  const [state, setState] = useState(cache);
  useEffect(() => {
    const listener = () => setState(cache);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return state;
}

export function routeDef(key: RouteKey): RouteDef {
  return BY_KEY.get(key) ?? ROUTES[0];
}
