import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../env.ts';
import { db } from '../db.ts';
import { extOf, mimeOf, now, safeName, uid } from '../utils.ts';
import type { Attachment } from '../../shared/types.ts';

export interface StoredAsset {
  id: string;
  name: string;
  mime: string;
  size: number;
  path: string;
  createdAt: number;
}

interface AssetRow {
  id: string;
  name: string;
  mime: string;
  size: number;
  path: string;
  created_at: number;
}

export function saveAsset(buffer: Buffer, filename: string, mime?: string): StoredAsset {
  const id = uid('a');
  const ext = extOf(filename);
  const filePath = path.join(PATHS.uploads, `${id}${ext ? `.${ext}` : ''}`);
  fs.writeFileSync(filePath, buffer);
  const record: StoredAsset = {
    id,
    name: safeName(filename),
    mime: mime && mime !== 'application/octet-stream' ? mime : mimeOf(filename),
    size: buffer.length,
    path: filePath,
    createdAt: now(),
  };
  db.prepare('INSERT INTO assets (id, name, mime, size, path, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    record.id,
    record.name,
    record.mime,
    record.size,
    record.path,
    record.createdAt,
  );
  return record;
}

export function getAsset(id: string): StoredAsset | undefined {
  const row = db.prepare('SELECT * FROM assets WHERE id = ?').get(id) as AssetRow | undefined;
  if (!row) return undefined;
  return { id: row.id, name: row.name, mime: row.mime, size: row.size, path: row.path, createdAt: row.created_at };
}

export function assetToAttachment(asset: StoredAsset): Attachment {
  const kind = asset.mime.startsWith('image/') ? 'image' : 'file';
  return {
    id: asset.id,
    name: asset.name,
    mime: asset.mime,
    kind,
    size: asset.size,
    url: `/api/assets/${asset.id}`,
  };
}

export function assetDataUrl(id: string): string | null {
  const asset = getAsset(id);
  if (!asset || !fs.existsSync(asset.path)) return null;
  const base64 = fs.readFileSync(asset.path).toString('base64');
  return `data:${asset.mime};base64,${base64}`;
}

export function listAssets(limit = 50): StoredAsset[] {
  const rows = db.prepare('SELECT * FROM assets ORDER BY created_at DESC LIMIT ?').all(limit) as unknown as AssetRow[];
  return rows.map((row) => ({ id: row.id, name: row.name, mime: row.mime, size: row.size, path: row.path, createdAt: row.created_at }));
}

/** 把 data URL 或 /api/assets/:id 转成给模型用的 data URL */
export function toModelImage(ref: string): string | null {
  if (ref.startsWith('data:')) return ref;
  const match = /\/api\/assets\/([\w-]+)/.exec(ref);
  if (match) return assetDataUrl(match[1]);
  if (ref.startsWith('/media/')) {
    const file = path.join(PATHS.media, ref.slice('/media/'.length));
    if (fs.existsSync(file)) {
      return `data:${mimeOf(file)};base64,${fs.readFileSync(file).toString('base64')}`;
    }
  }
  return null;
}
