import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 项目根目录：
 * - 源码/开发模式：src/server/env.ts → ../../（项目根）
 * - 桌面安装版：由 Electron 主进程注入 STARNEST_ROOT（用户数据目录，可写）
 */
export const ROOT = process.env.STARNEST_ROOT
  ? path.resolve(process.env.STARNEST_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 应用资源目录（源码根；桌面版里是 resources/app） */
export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const PORT = Number(process.env.STARNEST_PORT ?? 57301);
export const HOST = process.env.STARNEST_HOST ?? '127.0.0.1';

/** 前端构建产物目录：桌面版由 Electron 指向 resources/web */
const WEB_DIST = process.env.STARNEST_WEB_DIST
  ? path.resolve(process.env.STARNEST_WEB_DIST)
  : path.join(APP_ROOT, 'dist', 'web');

/** 桌宠素材目录：安装版放在用户数据目录（可写），开发放在项目 assets/pets */
const PETS_DIR = process.env.STARNEST_PETS_DIR
  ? path.resolve(process.env.STARNEST_PETS_DIR)
  : path.join(ROOT, 'assets', 'pets');

/** 桌宠下载脚本：安装版由 Electron 指向 resources/scripts/fetch-pets.mjs */
export const FETCH_PETS_SCRIPT =
  process.env.STARNEST_FETCH_SCRIPT ?? path.join(APP_ROOT, 'scripts', 'fetch-pets.mjs');

/**
 * 资源根目录：
 * - 开发/直接跑源码时 = 仓库根（APP_ROOT）
 * - Electron 打包后 = process.resourcesPath（main.cjs 通过 STARNEST_RESOURCES 注入），
 *   因为 esbuild 产物在 resources/server/server.mjs，向上两级会指到解压根目录而不是 resources/
 */
export const RESOURCES_DIR = (process.env.STARNEST_RESOURCES?.trim() || APP_ROOT);
/** 从「资源目录 → 应用根」依次找第一个存在的路径 */
export function resolveResource(...relative: string[]): string {
  const tail = relative.filter(Boolean);
  const candidates = [path.join(RESOURCES_DIR, ...tail), path.join(APP_ROOT, ...tail)];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return candidates[0];
}

export const PATHS = {
  root: ROOT,
  appRoot: APP_ROOT,
  data: path.join(ROOT, 'data'),
  uploads: path.join(ROOT, 'data', 'uploads'),
  media: path.join(ROOT, 'data', 'media'),
  images: path.join(ROOT, 'data', 'media', 'images'),
  videos: path.join(ROOT, 'data', 'media', 'videos'),
  renders: path.join(ROOT, 'data', 'media', 'renders'),
  exports: path.join(ROOT, 'data', 'exports'),
  scripts: path.join(ROOT, 'data', 'scripts'),
  workspace: path.join(ROOT, 'workspace'),
  pets: PETS_DIR,
  house: path.join(ROOT, 'data', 'house'),
  houseThemes: path.join(ROOT, 'data', 'house', 'themes'),
  /** 随包内置的小屋主题（video 默认主题 + sprite 角色主题由代码生成） */
  builtinHouseThemes: process.env.STARNEST_BUILTIN_HOUSE
    ? path.resolve(process.env.STARNEST_BUILTIN_HOUSE)
    : path.join(APP_ROOT, 'assets', 'house', 'themes'),
  webDist: WEB_DIST,
  db: path.join(ROOT, 'data', 'starnest.db'),
};

export function ensureDirs(): void {
  for (const dir of [
    PATHS.data,
    PATHS.uploads,
    PATHS.media,
    PATHS.images,
    PATHS.videos,
    PATHS.renders,
    PATHS.exports,
    PATHS.scripts,
    PATHS.workspace,
    PATHS.pets,
    PATHS.house,
    PATHS.houseThemes,
  ]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* 只读资源目录（如安装包内）忽略 */
    }
  }
}

export const APP_VERSION = '0.2.0';
export const APP_CODENAME = 'StarNest';
