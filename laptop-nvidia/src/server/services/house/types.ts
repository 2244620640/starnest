/**
 * 小屋（fish-house 同构）后端内部类型与常量。
 *
 * 产物格式与 jiuchai/fish-house（MIT）保持一致：
 *   theme.json = { schema: 1, meta, config: { actions, videos, audio, durations, library, flow, settings } }
 * 在此基础上扩展两处（不破坏 fish-house 可导入性）：
 *   1. `meta.charId / meta.kind / meta.builtin` —— 绑定 AI 角色 / 素材类型 / 内置标记；
 *   2. `node.material` —— 视频之外支持 WebP 精灵图（sprite）素材。
 *
 * 磁盘上所有素材路径都是「主题目录内的相对路径」，对外 API 统一改写为
 * `/house-media/themes/<id>/<rel>` 绝对 URL；导出时再还原成相对路径。
 */

import type {
  HouseFlowEdge,
  HouseFlowNode,
  HouseLiveState,
  HouseMaterial,
  HouseNodeRole,
  HouseTheme,
  HouseThemeSummary,
} from '../../../shared/types.ts';

/* ------------------------------------------------------------------ 常量 */

export const HOUSE_SCHEMA = 1;

/** 节点 id：与 fish-house `[A-Za-z0-9_.-]{1,64}` 一致 */
export const NODE_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
/** 主题 id（目录名）：比 fish-house 略严，必须是纯 ASCII 安全字符，保证 URL 可直接拼接 */
export const THEME_ID_RE = /^[A-Za-z0-9_.-]{1,80}$/;

export const MAX_NODES = 200;
export const MAX_EDGES = 800;
export const MAX_LIBRARY = 200;
export const MAX_ACTIONS = 50;
export const MAX_THEME_FILES = 600;

/** 单个素材文件上限 200MB */
export const MAX_FILE_BYTES = 200 * 1024 * 1024;
/** 单个主题包解压后总大小上限 500MB */
export const MAX_TOTAL_BYTES = 500 * 1024 * 1024;

/** 对外媒体 URL 前缀：index.ts 把 data/house 挂到 /house-media/ */
export const HOUSE_MEDIA_PREFIX = '/house-media/themes/';
/** 桌宠素材目录（引擎生成的 sprite 主题引用，不经 house-media） */
export const PET_ASSETS_PREFIX = '/pet-assets/';

/** 气泡有效期（毫秒） */
export const BUBBLE_TTL_MS = 3000;
/** 一次性节点「时长到点」判定后额外等待（毫秒），与 fish-house +0.25s 语义对齐 */
export const ADVANCE_MARGIN_MS = 150;
/** 走动（聊天联动路径）每跳额外余量（毫秒），fish-house 为 +0.25s */
export const WALK_MARGIN_MS = 250;
/** work/both 循环节点空闲多久自动走下一步（fish-house idle_timeout=60s） */
export const IDLE_TIMEOUT_MS = 60_000;
/** 等待循环衔接点的兜底切换（前端没回报 loop_end 时避免卡死） */
export const SEAM_FALLBACK_EXTRA_MS = 1000;
/** 等待模型选分歧出边的超时 */
export const EDGE_CHOICE_TIMEOUT_MS = 2000;
/** 生成气泡的模型超时 */
export const BUBBLE_TIMEOUT_MS = 10_000;
/** 聊天联动等待到达 phone/both 节点的超时（可用环境变量在测试中缩短） */
export const USER_MESSAGE_TIMEOUT_MS = 10_000;
/** 生成气泡时保留的最近句子数（去重窗口） */
export const RECENT_BUBBLES = 8;
/** 节点没有时长信息时的兜底播放秒数 */
export const FALLBACK_DURATION_S = 5;
/** 运行时节点历史保留条数 */
export const HISTORY_LIMIT = 20;
/** 自动 activity 默认关闭（0=off）；可用 STARNEST_HOUSE_AUTO_ACTIVITY_MS 或 kv house.autoActivityMs 打开 */
export const AUTO_ACTIVITY_DEFAULT_MS = 0;
/** 设置页可选的自动 idle 档位（分钟）：0=关闭 */
export const AUTO_ACTIVITY_TIER_MINUTES = [0, 5, 15, 30] as const;

/** 允许导入/导出的素材扩展名白名单（zip 内）。zip 本身不落盘。 */
export const MEDIA_EXT_WHITELIST = new Set([
  // 视频
  'mp4', 'webm', 'mov', 'm4v', 'ogv', 'oggvideo',
  // 图片
  'jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'bmp',
  // 音频
  'mp3', 'm4a', 'aac', 'wav', 'ogg', 'flac', 'opus',
]);

/** fish-house 旧角色名 → 本项目 5 种角色 */
export const LEGACY_ROLE_MAP: Record<string, HouseNodeRole> = {
  rest: 'wait',
  idle: 'wait',
  work: 'both',
  work_loop: 'both',
  both_done: 'both',
  work_done: 'both',
  phone_loop: 'phone',
  phone_pickup: 'action',
  phone_putdown: 'transition',
  move: 'transition',
};

export const VALID_ROLES: HouseNodeRole[] = ['wait', 'action', 'phone', 'both', 'transition'];
export const LOOP_ROLES: HouseNodeRole[] = ['wait', 'phone', 'both'];

/* ------------------------------------------------------------------ 错误 */

/** 错误分类（导入 URL / 市场 / 文件导入共用；route 会原样返回 `code`） */
export type HouseErrorCode =
  | 'url' // 地址不合法 / 协议不允许
  | 'network' // DNS、连接、TLS 等网络失败
  | 'http' // 远端返回非 2xx
  | 'timeout' // 下载/请求超时
  | 'size' // 超过大小上限
  | 'format' // zip / theme.json / schema / JSON 格式问题
  | 'security' // 路径穿越、绝对路径、非法扩展名等安全拦截
  | 'not_found'
  | 'conflict'
  | 'unsupported';

/** 业务错误：route 层统一转成 `{ error: 中文说明, code?, ...details }` 与对应状态码 */
export class HouseError extends Error {
  status: number;
  code?: HouseErrorCode;
  /** 附加结构化信息（例如 409 时被引用的节点列表，route 会平铺进响应体） */
  details?: Record<string, unknown>;
  constructor(message: string, status = 400, code?: HouseErrorCode, details?: Record<string, unknown>) {
    super(message);
    this.name = 'HouseError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** 主题 meta 的 StarNest 扩展字段（shared/types.ts 暂未收录，按可选读取） */
export interface HouseThemeMetaExt {
  /** 主题包来源 URL（URL 导入时记录；导出会写回 theme.json meta，fish-house 会忽略） */
  sourceUrl?: string;
}

/** GET /api/house/market 的候选主题 */
export interface HouseMarketItem {
  id?: string;
  name: string;
  author?: string;
  description?: string;
  version?: string;
  /** 主题 zip 下载地址（http/https） */
  url?: string;
  /** 封面图地址 */
  cover?: string;
  tags?: string[];
}

/** GET /api/house/market 响应 */
export interface HouseMarketResult {
  sourceUrl: string;
  fetchedAt: number;
  count: number;
  items: HouseMarketItem[];
  /** 解析时兼容掉的字段/条目说明 */
  warnings: string[];
}

/** POST /api/house/themes/import-url 响应 */
export interface HouseImportUrlResult {
  id: string;
  theme: HouseTheme;
  warnings: string[];
  sourceUrl: string;
  filename: string;
  size: number;
}

/* ------------------------------------------------------------------ 主题素材（上传/删除） */

/** 上传到 data/house/themes/<id>/assets/ 的素材信息 */
export interface HouseThemeAsset {
  /** 素材库条目 id（m_xxxxxxxx，对应 config.library[].id） */
  libraryId: string;
  /** 人类可读名称（默认取文件名去扩展名） */
  name: string;
  kind: 'video' | 'sprite';
  /** 主题目录内相对路径（assets/<file>） */
  file: string;
  /** 对外绝对 URL（/house-media/themes/<id>/assets/<file>） */
  url: string;
  size: number;
  mime: string;
  width?: number;
  height?: number;
  duration?: number;
}

/** POST /api/house/themes/:id/assets 响应 */
export interface HouseAssetUploadResult {
  asset: HouseThemeAsset;
  warnings: string[];
  infos: string[];
}

/** DELETE /api/house/themes/:id/assets/:name 响应 */
export interface HouseAssetDeleteResult {
  deleted: boolean;
  file: string;
  libraryId: string;
  warnings: string[];
  infos: string[];
}

/** 主题复制（POST /api/house/themes/:id/duplicate）响应 */
export interface HouseThemeDuplicateResult {
  id: string;
  theme: HouseTheme;
  warnings: string[];
  infos: string[];
}

/** 主题素材体检结果（detail 接口 / 上传/删除共用） */
export interface HouseThemeDiagnostics {
  warnings: string[];
  infos: string[];
}

/* ------------------------------------------------------------------ 运行时类型 */

/** GET /api/house/live/config.json */
export interface HouseLiveConfig {
  crossfade_ms: number;
  show_bubble: boolean;
  themeId: string;
  themeName: string;
}

/** 主题校验/归一化结果 */
export interface ThemeNormalizeResult {
  theme: HouseTheme;
  warnings: string[];
}

/** 导入结果 */
export interface ThemeImportResult {
  id: string;
  theme: HouseTheme;
  warnings: string[];
}

/** SSE 客户端 */
export interface HouseSseClient {
  id: number;
  write: (chunk: string) => void;
  heartbeat: NodeJS.Timeout;
  close: () => void;
}

/** 一次节点进入的等待者（聊天联动用） */
export interface HouseArrivalWaiter {
  targetId: string;
  resolve: (result: HouseArrivalResult) => void;
  timer: NodeJS.Timeout;
  personaId?: string;
}

/** notifyUserMessage 的解析结果 */
export interface HouseArrivalResult {
  arrived: boolean;
  node_id: string;
  timedOut: boolean;
  /** persona 不匹配 / 没有回消息节点 / 被新的等待替代等 */
  reason?: 'persona_mismatch' | 'no_reply_node' | 'already_reply' | 'timeout' | 'superseded' | 'no_engine';
}

/** POST /api/house/live/report 请求体 */
export interface HouseReportBody {
  type?: 'playing' | 'loop_end';
  node_id?: string;
}

/** POST /api/house/live/event 请求体 */
export interface HouseEventBody {
  type?: 'user_message' | 'activity' | 'goto';
  personaId?: string;
  targetNodeId?: string;
  text?: string;
}

/** POST /api/house/live/bubble 请求体 */
export interface HouseBubbleBody {
  text?: string;
  nodeId?: string;
}

/** 推进结果 */
export interface HouseAdvanceResult {
  advanced: boolean;
  edgeId?: string;
  node_id: string;
  via?: 'loop_end' | 'timer' | 'idle' | 'walk' | 'seam' | 'return' | 'activity' | 'user_message' | 'fallback' | 'goto' | 'manual';
}

/** 节点历史（GET /api/house/stats 用） */
export interface HouseNodeHistoryEntry {
  seq: number;
  node_id: string;
  node_label: string;
  node_role: HouseNodeRole;
  at: number;
  /** enter=正常进入节点；auto_activity=自动 idle 触发；return=被 user_message 叫走后按出边回到来源节点 */
  source?: 'enter' | 'auto_activity' | 'return';
  edgeId?: string;
  /** source=return 时记录回到的来源节点 id */
  returnedTo?: string;
}

/** 主题读取缓存统计（GET /api/house/stats.cache） */
export interface HouseCacheStats {
  summaryEntries: number;
  themeEntries: number;
  listHits: number;
  listMisses: number;
  themeHits: number;
  themeMisses: number;
  invalidations: number;
}

/** 自动 idle activity 状态（GET /api/house/stats.runtime.autoActivity） */
export interface HouseAutoActivityState {
  enabled: boolean;
  intervalMs: number;
  lastAt: number;
  nextAt: number;
  /** nextAt 的 ISO 字符串（null=未排期） */
  nextAtIso: string | null;
  count: number;
  lastEdgeId?: string;
}

/** 自动 idle 设置（GET/PATCH /api/house/settings） */
export interface HouseSettings {
  /** kv 里保存的值（null=未设置，会继承环境变量/默认关闭） */
  autoActivityMs: number | null;
  /** 实际生效间隔（环境变量 > kv > 默认 0） */
  effectiveMs: number;
  enabled: boolean;
  /** 生效来源 */
  source: 'env' | 'kv' | 'default';
  /** 环境变量覆盖值（null=未设置）；设置页据此提示「被环境变量覆盖」 */
  envMs: number | null;
  /** kv 行更新时间（0=没有该行） */
  updatedAt: number;
  /** 可选档位（分钟 + ms + 文案） */
  presets: Array<{ minutes: number; ms: number; label: string }>;
}

/** PATCH /api/house/settings 请求体 */
export interface HouseSettingsPatch {
  autoActivityMs?: number | null;
}

/** GET /api/house/stats 响应 */
export interface HouseStats {
  generatedAt: number;
  themes: {
    total: number;
    builtin: number;
    sprite: number;
    video: number;
    nodeTotal: number;
  };
  active: {
    themeId: string;
    themeName: string;
    nodeCount: number;
    edgeCount: number;
    charId?: string;
    kind: 'video' | 'sprite';
  };
  runtime: {
    node_id: string;
    node_label: string;
    node_role: HouseNodeRole;
    node_loop: boolean;
    seq: number;
    bubble: string;
    bubble_until: number;
    updatedAt: number;
    clients: number;
    /** 聊天联动等待循环衔接点时，要切去的目标节点 */
    pendingTarget: string | null;
    /** 是否在等待循环衔接点（loop_end 只有在 true 时才消费） */
    loopEndAwait: boolean;
    /** 剩余走动路径（不含当前节点） */
    walkPath: string[];
    /** 是否挂着一轮后推进 / both 空闲推进的定时器 */
    scheduledAdvance: boolean;
    /** both 空闲自动推进的截止时间（0 表示没有） */
    idleDeadline: number;
    lastPlaying?: { node_id: string; at: number };
    /** 被 user_message 叫走后待返回的来源节点（null=无） */
    returnTo: string | null;
    /** 自动 idle activity（模拟小鱼自己找事做） */
    autoActivity: HouseAutoActivityState;
  };
  /** 主题 JSON 读取缓存命中统计 */
  cache: HouseCacheStats;
  /** 节点历史分页后的结果 */
  history: HouseNodeHistoryEntry[];
  /** 历史总条数（未分页前，最多 HISTORY_LIMIT） */
  historyTotal: number;
  historyLimit: number;
  historyOffset: number;
}

/** 主题摘要（列表用） */
export type { HouseFlowEdge, HouseFlowNode, HouseLiveState, HouseMaterial, HouseTheme, HouseThemeSummary };
