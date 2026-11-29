import type { Attachment, ChatStreamEvent, ChatStreamRequest } from '../../shared/types.ts';

export class ApiError extends Error {
  status: number;
  detail?: unknown;
  constructor(message: string, status: number, detail?: unknown) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

async function parse<T>(res: Response): Promise<T> {
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    if (data && typeof data === 'object' && 'error' in data) {
      const detail = (data as { error: unknown }).error;
      if (typeof detail === 'string') message = detail;
    } else if (typeof data === 'string' && data.trim()) {
      message = data.slice(0, 300);
    }
    throw new ApiError(message, res.status, data);
  }
  return data as T;
}

export async function api<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  const headers = new Headers(rest.headers);
  let body = rest.body;
  if (json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(json);
  }
  const res = await fetch(path, { ...rest, headers, body });
  return parse<T>(res);
}

export const get = <T>(path: string) => api<T>(path);
export const post = <T>(path: string, json?: unknown) => api<T>(path, { method: 'POST', json });
export const patch = <T>(path: string, json?: unknown) => api<T>(path, { method: 'PATCH', json });
export const put = <T>(path: string, json?: unknown) => api<T>(path, { method: 'PUT', json });
export const del = <T>(path: string) => api<T>(path, { method: 'DELETE' });

export async function uploadFiles(path: string, files: File[]): Promise<Attachment[]> {
  const form = new FormData();
  for (const file of files) form.append('file', file, file.name);
  const res = await fetch(path, { method: 'POST', body: form });
  return parse<Attachment[]>(res);
}

export interface ChatStreamHandlers {
  onMeta?: (event: Extract<ChatStreamEvent, { type: 'meta' }>) => void;
  onDelta?: (text: string) => void;
  onReasoning?: (text: string) => void;
  onUsage?: (usage: NonNullable<Extract<ChatStreamEvent, { type: 'usage' }>['usage']>) => void;
  onDone?: (event: Extract<ChatStreamEvent, { type: 'done' }>) => void;
  onError?: (message: string) => void;
}

export async function streamChat(
  body: ChatStreamRequest,
  handlers: ChatStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch('/api/chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new ApiError(`对话请求失败：${res.status} ${detail.slice(0, 200)}`, res.status);
  }
  if (!res.body) throw new ApiError('浏览器不支持流式响应', 500);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index: number;
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const line = chunk.split('\n').find((l) => l.startsWith('data:'));
      if (!line) continue;
      try {
        const event = JSON.parse(line.slice(5).trim()) as ChatStreamEvent;
        if (event.type === 'meta') handlers.onMeta?.(event);
        else if (event.type === 'delta') handlers.onDelta?.(event.text);
        else if (event.type === 'reasoning') handlers.onReasoning?.(event.text);
        else if (event.type === 'usage') handlers.onUsage?.(event.usage);
        else if (event.type === 'done') handlers.onDone?.(event);
        else if (event.type === 'error') handlers.onError?.(event.message);
      } catch {
        /* 忽略心跳 */
      }
    }
  }
}

export function formatBytes(bytes?: number): string {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export function formatTime(ts?: number): string {
  if (!ts) return '';
  const date = new Date(ts);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const hh = `${date.getHours()}`.padStart(2, '0');
  const mm = `${date.getMinutes()}`.padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
}

export function formatRelative(ts?: number): string {
  if (!ts) return '从未';
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

/** 常用 localStorage 状态 */
export function loadLocal<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`starnest.${key}`);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function saveLocal(key: string, value: unknown): void {
  try {
    localStorage.setItem(`starnest.${key}`, JSON.stringify(value));
  } catch {
    /* 忽略配额错误 */
  }
}
