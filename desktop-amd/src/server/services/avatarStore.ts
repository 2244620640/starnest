import fs from 'node:fs';
import path from 'node:path';
import { PATHS, resolveResource } from '../env.ts';

/**
 * 皮套存储层（路由与商城服务共用，避免 routes ↔ services 循环导入）
 *
 * 为什么放 data/avatars：VRM/Live2D 模型通常是第三方授权素材（不允许再分发），
 * 仓库（public）里绝不能存；放运行时目录，用户自己导入、自己备份。
 */

export const AVATAR_ALLOWED = /\.(vrm|glb|gltf)$/i;

/** 内置示例皮套目录（随程序分发，CC0） */
export function builtinAvatarDir(): string {
  return resolveResource('assets', 'avatars');
}

export function listBuiltinAvatars(): Array<AvatarModel & { builtin: true; imported: boolean; rel: string; variant?: boolean }> {
  const dir = builtinAvatarDir();
  if (!fs.existsSync(dir)) return [];
  const imported = new Set(listAvatarModels().map((model) => model.name));
  const rows: Array<{ name: string; rel: string; variant: boolean }> = [];
  for (const name of fs.readdirSync(dir)) {
    if (AVATAR_ALLOWED.test(name)) rows.push({ name, rel: name, variant: false });
  }
  const variantDir = path.join(dir, 'variants');
  if (fs.existsSync(variantDir)) {
    for (const name of fs.readdirSync(variantDir)) {
      if (AVATAR_ALLOWED.test(name)) rows.push({ name, rel: `variants/${name}`, variant: true });
    }
  }
  return rows
    .map(({ name, rel, variant }) => {
      const stat = fs.statSync(path.join(dir, rel));
      return {
        name,
        rel,
        variant,
        sizeBytes: stat.size,
        kind: /\.vrm$/i.test(name) ? ('vrm' as const) : ('glb' as const),
        url: `/api/avatar/builtin/file/${encodeURIComponent(rel)}`,
        modifiedAt: stat.mtimeMs,
        builtin: true as const,
        imported: imported.has(name),
      };
    });
}

export interface AvatarModel {
  name: string;
  sizeBytes: number;
  kind: 'vrm' | 'glb';
  url: string;
  modifiedAt: number;
}

export function avatarDir(): string {
  const dir = path.join(PATHS.data, 'avatars');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function listAvatarModels(): AvatarModel[] {
  const dir = avatarDir();
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => AVATAR_ALLOWED.test(name))
      .map((name) => {
        const stat = fs.statSync(path.join(dir, name));
        return {
          name,
          sizeBytes: stat.size,
          kind: /\.vrm$/i.test(name) ? ('vrm' as const) : ('glb' as const),
          url: `/api/avatar/file/${encodeURIComponent(name)}`,
          modifiedAt: stat.mtimeMs,
        };
      })
      .sort((a, b) => b.modifiedAt - a.modifiedAt);
  } catch {
    return [];
  }
}
