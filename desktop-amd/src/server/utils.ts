import crypto from 'node:crypto';
import path from 'node:path';

export const now = () => Date.now();

export function uid(prefix = ''): string {
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  return prefix ? `${prefix}_${id}` : id;
}

export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export function safeJson<T>(raw: unknown, fallback: T): T {
  if (raw == null) return fallback;
  if (typeof raw !== 'string') return raw as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export const json = (v: unknown): string => JSON.stringify(v ?? null);

/** 粗估 token：中文 1 字 ≈ 1 token，英文 4 字符 ≈ 1 token */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (const ch of text) {
    if (/[\u3400-\u9fff\uf900-\ufaff]/.test(ch)) cjk += 1;
  }
  const rest = text.length - cjk;
  return Math.ceil(cjk + rest / 4);
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n…（已截断，原文 ${text.length} 字）`;
}

export function extOf(name: string): string {
  const ext = path.extname(name).toLowerCase();
  return ext.startsWith('.') ? ext.slice(1) : ext;
}

export const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'avif']);
export const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'json', 'yaml', 'yml', 'toml', 'ini', 'csv', 'tsv',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs', 'java', 'kt',
  'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'sh', 'bat', 'ps1', 'sql', 'html', 'css',
  'scss', 'less', 'xml', 'vue', 'svelte', 'lua', 'r', 'jl', 'swift', 'dart', 'log',
]);

export const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  gif: 'image/gif', bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  json: 'application/json', md: 'text/markdown', txt: 'text/plain',
  csv: 'text/csv', html: 'text/html', pdf: 'application/pdf',
  glb: 'model/gltf-binary', gltf: 'model/gltf+json', obj: 'text/plain',
  zip: 'application/zip',
};

export function mimeOf(name: string): string {
  return MIME_BY_EXT[extOf(name)] ?? 'application/octet-stream';
}

export function isImageFile(name: string, mime?: string): boolean {
  if (mime?.startsWith('image/')) return true;
  return IMAGE_EXT.has(extOf(name));
}

/** 只保留安全字符，避免路径穿越 */
export function safeName(name: string): string {
  return (name || 'file')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, 120) || 'file';
}

/** 解析相对路径并保证落在 root 内，返回 null 表示越界 */
export function resolveInside(root: string, relative: string): string | null {
  const target = path.resolve(root, relative || '.');
  const normalizedRoot = path.resolve(root);
  if (target === normalizedRoot) return target;
  return target.startsWith(normalizedRoot + path.sep) ? target : null;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** 轻量密钥混淆（不是加密，只避免明文出现在文件与截图里） */
const KEY_SALT = 'starnest-local-v1';
export function sealSecret(raw: string): string {
  if (!raw) return '';
  const buf = Buffer.from(raw, 'utf8');
  const salt = Buffer.from(KEY_SALT, 'utf8');
  const out = Buffer.alloc(buf.length);
  for (let i = 0; i < buf.length; i++) out[i] = buf[i] ^ salt[i % salt.length];
  return `v1:${out.toString('base64')}`;
}

export function unsealSecret(sealed: string): string {
  if (!sealed) return '';
  if (!sealed.startsWith('v1:')) return sealed;
  try {
    const buf = Buffer.from(sealed.slice(3), 'base64');
    const salt = Buffer.from(KEY_SALT, 'utf8');
    const out = Buffer.alloc(buf.length);
    for (let i = 0; i < buf.length; i++) out[i] = buf[i] ^ salt[i % salt.length];
    return out.toString('utf8');
  } catch {
    return '';
  }
}

export function maskKey(key: string | undefined): string {
  if (!key) return '';
  if (key.length <= 8) return '••••';
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}
