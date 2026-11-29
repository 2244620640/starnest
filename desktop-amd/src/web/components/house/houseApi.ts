/**
 * 小屋（fish-house 同构）前端 API 客户端。
 *
 * 全部请求都走 /api/house/**，由 src/server/routes/house.ts 提供：
 *  - 主题包：GET /themes、POST /themes/import、GET|PUT|DELETE /themes/:id、activate、export
 *  - 壁纸运行时：GET /live/config.json、GET /live/state.json、GET /live/stream(SSE)
 *  - 回报与联动：POST /live/report、/live/bubble、/live/event
 *
 * 这里只做薄封装：错误信息原样抛出后端 `{ error }` 文案，方便编辑器把报错展示给用户。
 */

import type { HouseLiveState, HouseTheme, HouseThemeSummary } from '../../../shared/types.ts';

/* ------------------------------------------------------------------ 类型 */

export interface HouseLiveConfig {
  crossfade_ms?: number;
  show_bubble?: boolean;
  themeId?: string;
  themeName?: string;
}

export interface HouseThemesResponse {
  themes: HouseThemeSummary[];
  activeId: string;
}

export interface HouseImportResponse {
  theme: HouseTheme;
  warnings?: string[];
}

/** GET /api/house/themes/:id 现在返回 `{ ...theme, warnings }`（素材体检结果） */
export interface HouseThemeDetail {
  theme: HouseTheme;
  warnings: string[];
  infos: string[];
}

/** 上传素材响应（POST /themes/:id/assets） */
export interface HouseAssetUploadResult {
  asset: {
    libraryId: string;
    name: string;
    kind: 'video' | 'sprite';
    file: string;
    url: string;
    size: number;
    mime: string;
    width?: number;
    height?: number;
    duration?: number;
  };
  warnings: string[];
  infos: string[];
}

/** 删除素材响应（DELETE /themes/:id/assets/:name） */
export interface HouseAssetDeleteResult {
  deleted: boolean;
  file: string;
  libraryId: string;
  warnings: string[];
  infos: string[];
}

export interface HouseAssetReference {
  node_id: string;
  node_label: string;
}

/** 主题复制响应（POST /themes/:id/duplicate） */
export interface HouseThemeDuplicateResult {
  id: string;
  theme: HouseTheme;
  warnings: string[];
  infos: string[];
}

/** 带 HTTP 状态与后端结构化 detail 的错误（用于 409 引用列表、旧后端兼容判断） */
export class HouseApiError extends Error {
  status: number;
  code?: string;
  detail?: Record<string, unknown>;
  constructor(message: string, status: number, code?: string, detail?: Record<string, unknown>) {
    super(message);
    this.name = 'HouseApiError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export interface HouseReportBody {
  type: 'playing' | 'loop_end';
  node_id?: string;
}

export interface HouseBubbleBody {
  text?: string;
  nodeId?: string;
}

export interface HouseEventBody {
  type: 'user_message' | 'activity' | 'goto';
  personaId?: string;
  targetNodeId?: string;
}

/* ------------------------------------------------------------------ 底层请求 */

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, { ...init, cache: 'no-store' });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    let message = `请求失败（HTTP ${res.status}）`;
    let code: string | undefined;
    let detail: Record<string, unknown> | undefined;
    if (data && typeof data === 'object') {
      detail = data as Record<string, unknown>;
      if (typeof detail.error === 'string' && detail.error.trim()) message = detail.error;
      if (typeof detail.code === 'string') code = detail.code;
    } else if (typeof data === 'string' && data.trim()) {
      message = data.slice(0, 300);
    }
    throw new HouseApiError(message, res.status, code, detail);
  }
  return data as T;
}

function themePath(id: string, suffix = ''): string {
  return `/api/house/themes/${encodeURIComponent(id)}${suffix}`;
}

/** 兼容两种详情返回：`{ ...theme, warnings, infos }` 或 `{ theme, warnings, infos }` */
function pickThemePayload(raw: unknown): { theme: HouseTheme; warnings: string[]; infos: string[] } {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const nested = source.theme && typeof source.theme === 'object' ? (source.theme as HouseTheme) : null;
  const theme = (nested ?? (raw as HouseTheme)) as HouseTheme;
  const toList = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  return { theme, warnings: toList(source.warnings), infos: toList(source.infos) };
}

/* ------------------------------------------------------------------ API */

export const houseApi = {
  themes(): Promise<HouseThemesResponse> {
    return request<HouseThemesResponse>('/api/house/themes');
  },

  async theme(id: string): Promise<HouseTheme> {
    const data = await request<unknown>(themePath(id));
    return pickThemePayload(data).theme;
  },

  /** 画布编辑器用：主题 + 素材体检 warnings/infos */
  async themeDetail(id: string): Promise<HouseThemeDetail> {
    const data = await request<unknown>(themePath(id));
    return pickThemePayload(data);
  },

  /** 上传素材到主题（multipart file + name/kind；后端自动追加 library） */
  async uploadAsset(id: string, file: File, options: { name?: string; kind?: 'video' | 'sprite' } = {}): Promise<HouseAssetUploadResult> {
    const form = new FormData();
    form.append('file', file, file.name || 'asset');
    if (options.name) form.append('name', options.name);
    if (options.kind) form.append('kind', options.kind);
    return request<HouseAssetUploadResult>(themePath(id, '/assets'), { method: 'POST', body: form });
  },

  /** 删除主题素材（被节点/视频键引用时后端 409，detail.references 带节点列表） */
  async deleteAsset(id: string, name: string): Promise<HouseAssetDeleteResult> {
    return request<HouseAssetDeleteResult>(themePath(id, `/assets/${encodeURIComponent(name)}`), { method: 'DELETE' });
  },

  /** 复制为新主题（POST /themes/:id/duplicate；旧后端 404/405 时可回落 PUT ?as=） */
  async duplicateTheme(id: string, name?: string): Promise<HouseThemeDuplicateResult> {
    return request<HouseThemeDuplicateResult>(themePath(id, '/duplicate'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(name ? { name } : {}),
    });
  },

  async importTheme(file: File): Promise<HouseImportResponse> {
    const form = new FormData();
    form.append('file', file, file.name || 'theme.zip');
    return request<HouseImportResponse>('/api/house/themes/import', { method: 'POST', body: form });
  },

  async updateTheme(id: string, theme: HouseTheme, asId?: string): Promise<unknown> {
    const suffix = asId ? `?as=${encodeURIComponent(asId)}` : '';
    return request<unknown>(themePath(id, suffix), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(theme),
    });
  },

  async deleteTheme(id: string): Promise<unknown> {
    return request<unknown>(themePath(id), { method: 'DELETE' });
  },

  async activateTheme(id: string): Promise<unknown> {
    // 空 body 也带 JSON content-type：Fastify 对无 content-type 的 POST 会回 415
    return request<unknown>(themePath(id, '/activate'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  },

  exportUrl(id: string): string {
    return themePath(id, '/export');
  },

  liveConfig(): Promise<HouseLiveConfig> {
    return request<HouseLiveConfig>('/api/house/live/config.json');
  },

  liveState(themeId?: string): Promise<HouseLiveState> {
    const suffix = themeId ? `?theme=${encodeURIComponent(themeId)}` : '';
    return request<HouseLiveState>(`/api/house/live/state.json${suffix}`);
  },

  async report(body: HouseReportBody): Promise<void> {
    await request<unknown>('/api/house/live/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  },

  async bubble(body: HouseBubbleBody): Promise<unknown> {
    return request<unknown>('/api/house/live/bubble', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  },

  async event(body: HouseEventBody): Promise<unknown> {
    return request<unknown>('/api/house/live/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  },
};

/* ------------------------------------------------------------------ 主题变更广播 */

/** 主题被激活/导入/删除后广播，让页面里的 HouseStage 重新拉 config/state。 */
export const HOUSE_THEME_EVENT = 'starnest:house-theme';

export function broadcastHouseTheme(themeId?: string): void {
  try {
    window.dispatchEvent(new CustomEvent(HOUSE_THEME_EVENT, { detail: { themeId } }));
  } catch {
    /* 旧浏览器忽略 */
  }
}

/* ------------------------------------------------------------------ SSE */

export interface HouseLiveHandlers {
  onState: (state: HouseLiveState) => void;
  onConfig: (config: HouseLiveConfig) => void;
  onStatus?: (status: 'open' | 'error' | 'closed') => void;
}

interface LiveMessage {
  type?: string;
  state?: HouseLiveState;
  config?: HouseLiveConfig;
}

/** 订阅 /api/house/live/stream；断线 3 秒后重连（与 fish-house 的 WebSocket 重连节奏一致）。
 *  额外加固：浏览器 online / 页面重新可见时立即重连，不必再等满 3 秒。 */
export function subscribeHouseLive(handlers: HouseLiveHandlers): () => void {
  let source: EventSource | null = null;
  let timer = 0;
  let stopped = false;

  const schedule = () => {
    if (stopped) return;
    window.clearTimeout(timer);
    timer = window.setTimeout(connect, 3000);
  };

  /** 立即重连（若已有连接则不动），用于 online / visibilitychange 唤醒 */
  const wake = () => {
    if (stopped || source) return;
    window.clearTimeout(timer);
    connect();
  };

  const onOnline = () => wake();
  const onVisibility = () => {
    if (document.visibilityState === 'visible') wake();
  };

  const connect = () => {
    if (stopped) return;
    window.clearTimeout(timer);
    if (source) {
      try {
        source.close();
      } catch {
        /* ignore */
      }
      source = null;
    }
    try {
      source = new EventSource('/api/house/live/stream');
    } catch {
      handlers.onStatus?.('error');
      schedule();
      return;
    }
    source.onopen = () => handlers.onStatus?.('open');
    source.onmessage = (event) => {
      let message: LiveMessage | null = null;
      try {
        message = JSON.parse(event.data) as LiveMessage;
      } catch {
        return;
      }
      if (!message) return;
      if (message.type === 'state' && message.state) handlers.onState(message.state);
      else if (message.type === 'config' && message.config) handlers.onConfig(message.config);
    };
    source.onerror = () => {
      handlers.onStatus?.('error');
      try {
        source?.close();
      } catch {
        /* ignore */
      }
      source = null;
      schedule();
    };
  };

  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisibility);
  connect();

  return () => {
    stopped = true;
    window.clearTimeout(timer);
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onVisibility);
    try {
      source?.close();
    } catch {
      /* ignore */
    }
    source = null;
    handlers.onStatus?.('closed');
  };
}
