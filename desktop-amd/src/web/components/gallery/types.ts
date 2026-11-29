import { formatRelative } from '../../lib/api.ts';
import type { MediaJob, MediaKind, MediaOutput, ProviderKind } from '../../../shared/types.ts';

/** 创作画廊（Gallery）前端共享类型与纯函数 —— owner: media 模块 */

export const TYPE_LABELS: Record<MediaKind, string> = {
  image: '图像',
  video: '视频',
  mesh: '渲染',
};

const PROVIDER_KIND_LABELS: Record<string, string> = {
  mock: '演示引擎',
  openai: 'OpenAI 兼容',
  sdwebui: 'SD WebUI',
  comfyui: 'ComfyUI',
  gemini: 'Gemini',
  anthropic: 'Anthropic',
  ollama: 'Ollama',
  blender: 'Blender',
};

/** GET /api/media/gallery 的条目（MediaOutput + 所属任务信息） */
export interface GalleryItem extends MediaOutput {
  jobId: string;
  kind: MediaKind;
  prompt: string;
  providerId: string;
  model: string;
}

/** GET /api/providers 的裁剪视图（不接触密钥字段） */
export interface GalleryProvider {
  id: string;
  name: string;
  kind: ProviderKind;
  enabled: boolean;
}

export type PreviewMode = 'image' | 'video' | 'svg' | 'other';

/** 画廊里的一条展示项 = 一个产出 + 所属任务的参数/状态 */
export interface GalleryEntry {
  /** `${jobId}:${outputId}` */
  key: string;
  jobId: string;
  output: MediaOutput;
  kind: MediaKind;
  prompt: string;
  providerId: string;
  model: string;
  providerName: string;
  providerKind?: ProviderKind;
  /** 任务详情（列表里能对上就有，没有则按需拉取） */
  job?: MediaJob;
}

export type GallerySort = 'newest' | 'size' | 'engine' | 'duration';
export type GallerySortDir = 'asc' | 'desc';

export const GALLERY_SORT_OPTIONS: Array<{ value: GallerySort; label: string }> = [
  { value: 'newest', label: '最新' },
  { value: 'size', label: '尺寸' },
  { value: 'engine', label: '引擎' },
  { value: 'duration', label: '任务耗时' },
];

export type GalleryTypeFilter = 'all' | MediaKind;
export type GalleryViewMode = 'grid' | 'list';

export interface GalleryFilters {
  type: GalleryTypeFilter;
  provider: string;
  engine: string;
  keyword: string;
  view: GalleryViewMode;
  sort: GallerySort;
  /** 排序方向：desc = 原语义（大→小/新→旧/A→Z），asc = 反向 */
  sortDir: GallerySortDir;
}

export const DEFAULT_FILTERS: GalleryFilters = {
  type: 'all',
  provider: 'all',
  engine: 'all',
  keyword: '',
  view: 'grid',
  sort: 'newest',
  sortDir: 'desc',
};

/** 判断产出应该用哪种标签渲染 */
export function previewModeOf(output: MediaOutput): PreviewMode {
  const mime = (output.mime || '').toLowerCase();
  const url = output.url || '';
  if (mime.startsWith('video/')) return 'video';
  if (mime.includes('svg')) return 'svg';
  if (mime.startsWith('image/')) return 'image';
  if (/\.(mp4|webm|mov|m4v|mkv|ogv)$/i.test(url)) return 'video';
  if (/\.svg$/i.test(url)) return 'svg';
  if (/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(url)) return 'image';
  return 'other';
}

export function providerKindLabel(kind?: ProviderKind | string): string {
  if (!kind) return '未知引擎';
  return PROVIDER_KIND_LABELS[kind] ?? String(kind);
}

/** 本地引擎（不联网） */
export function isLocalProvider(kind?: ProviderKind): boolean {
  return kind === 'mock' || kind === 'comfyui' || kind === 'sdwebui' || kind === 'blender' || kind === 'ollama';
}

export function isDemoOutput(output?: MediaOutput): boolean {
  if (!output) return false;
  return Boolean(output.meta?.demo) || previewModeOf(output) === 'svg';
}

/** 安全读取数字参数 */
export function numericParam(params: Record<string, unknown> | undefined, key: string, fallback: number): number {
  const value = params?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function stringParam(params: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = params?.[key];
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/** seed 优先取任务参数，其次取产出 meta */
export function seedOf(job?: MediaJob, output?: MediaOutput): number | undefined {
  const fromMeta = output?.meta?.seed;
  if (typeof fromMeta === 'number' && Number.isFinite(fromMeta)) return fromMeta;
  const fromParams = job?.params?.seed;
  if (typeof fromParams === 'number' && Number.isFinite(fromParams)) return fromParams;
  return undefined;
}

export function templateIdOf(job?: MediaJob): string | undefined {
  return stringParam(job?.params, 'templateId');
}

/** 预览里展示的参数键值对（中文标签） */
export function outputParams(job?: MediaJob): Array<{ label: string; value: string }> {
  if (!job) return [];
  const params = job.params ?? {};
  const rows: Array<{ label: string; value: string }> = [];
  if (job.kind === 'image') {
    const width = numericParam(params, 'width', 0);
    const height = numericParam(params, 'height', 0);
    if (width && height) rows.push({ label: '尺寸', value: `${width} × ${height}` });
    if (params.steps !== undefined) rows.push({ label: '步数', value: String(params.steps) });
    if (params.cfg !== undefined) rows.push({ label: 'CFG', value: String(params.cfg) });
    if (params.batch !== undefined) rows.push({ label: '批量', value: String(params.batch) });
    if (params.strength !== undefined) rows.push({ label: '重绘强度', value: String(params.strength) });
  } else if (job.kind === 'video') {
    if (params.aspect !== undefined) rows.push({ label: '画幅', value: String(params.aspect) });
    if (params.duration !== undefined) rows.push({ label: '时长', value: `${params.duration} 秒` });
    if (params.fps !== undefined) rows.push({ label: '帧率', value: String(params.fps) });
    if (params.imageUrl !== undefined) rows.push({ label: '参考图', value: String(params.imageUrl) });
  }
  const seed = seedOf(job);
  if (seed !== undefined) rows.push({ label: '种子', value: String(seed) });
  const templateId = templateIdOf(job);
  if (templateId) rows.push({ label: '模板 ID', value: templateId });
  return rows;
}

/** 参数 JSON（复制用） */
export function paramsJson(job?: MediaJob): string {
  if (!job) return '';
  return JSON.stringify(job.params ?? {}, null, 2);
}

export function createdAtLabel(ts?: number): string {
  if (!ts) return '';
  return formatRelative(ts);
}

export function safeFileName(output: MediaOutput, prompt: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(output.url)?.[1] ?? 'bin';
  const base = prompt.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40) || 'starnest';
  return `${base}.${ext}`;
}
/** 产出像素面积（用于「尺寸」排序；未知尺寸按 0） */
export function outputArea(output: MediaOutput): number {
  return Math.max(0, output.width ?? 0) * Math.max(0, output.height ?? 0);
}

/** 任务耗时（毫秒）：createdAt → updatedAt；没有任务详情时按 0 */
export function jobDurationMs(job?: MediaJob): number {
  if (!job) return 0;
  return Math.max(0, (job.updatedAt || 0) - (job.createdAt || 0));
}

export function formatDurationMs(ms: number): string {
  if (!ms) return '—';
  if (ms < 1000) return '<1 秒';
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} 秒`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  return `${minutes} 分 ${seconds} 秒`;
}