/**
 * 小屋主题仓库（fish-house 同构）。
 *
 * 职责：
 *  - 主题目录扫描 / 读取 / 归一化（schema:1 校验、节点图清洗）
 *  - 磁盘内部路径 ↔ 对外绝对 URL 的双向改写（/house-media/themes/<id>/<rel>）
 *  - 导入 fish-house 主题 zip（安全解压、白名单、大小限制）、导出可再导入的 zip
 *  - 画布编辑保存（PUT）、删除保护、首次启动种子（默认视频主题 + 9 套 sprite 主题）
 *
 * 磁盘上的 theme.json 永远保存**相对路径**，与 fish-house 完全兼容；
 * 扫描只认 data/house/themes/<id>/theme.json（id 即目录名）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { unzipSync, zipSync } from 'fflate';
import type { UnzipFileInfo } from 'fflate';
import { PATHS } from '../../env.ts';
import { resolveInside, safeName, uid } from '../../utils.ts';
import type {
  HouseFlowEdge,
  HouseFlowNode,
  HouseMaterial,
  HouseNodeRole,
  HouseTheme,
  HouseThemeMeta,
  HouseThemeSummary,
} from '../../../shared/types.ts';
import {
  ADVANCE_MARGIN_MS,
  FALLBACK_DURATION_S,
  HOUSE_MEDIA_PREFIX,
  HOUSE_SCHEMA,
  LEGACY_ROLE_MAP,
  LOOP_ROLES,
  MAX_ACTIONS,
  MAX_EDGES,
  MAX_FILE_BYTES,
  MAX_LIBRARY,
  MAX_NODES,
  MAX_THEME_FILES,
  MAX_TOTAL_BYTES,
  MEDIA_EXT_WHITELIST,
  NODE_ID_RE,
  PET_ASSETS_PREFIX,
  THEME_ID_RE,
  VALID_ROLES,
  HouseError,
  type HouseAssetDeleteResult,
  type HouseAssetUploadResult,
  type HouseCacheStats,
  type HouseErrorCode,
  type HouseThemeAsset,
  type HouseThemeDiagnostics,
  type HouseThemeDuplicateResult,
  type HouseThemeMetaExt,
  type ThemeImportResult,
  type ThemeNormalizeResult,
} from './types.ts';
import { ensureSpriteThemes } from './spriteThemes.ts';

/* ==========================================================================
 *  基础工具
 * ========================================================================== */

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function str(value: unknown, max = 200): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function positiveInt(value: unknown, fallback: number): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function isRemoteRef(value: string): boolean {
  return /^(?:https?:)?\/\//i.test(value) || /^(?:data|blob):/i.test(value);
}

/** 主题 id（同时也是目录名）规范化：只留 ASCII 安全字符 */
export function makeThemeId(raw: unknown): string {
  const cleaned = safeName(String(raw ?? '').trim())
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .replace(/^[._-]+/, '_')
    .replace(/[._-]+$/, '')
    .slice(0, 80);
  return THEME_ID_RE.test(cleaned) ? cleaned : 'theme';
}

export function assertThemeId(id: string): string {
  if (!THEME_ID_RE.test(id || '')) throw new HouseError('主题 id 不合法（只允许字母、数字与 _ . -）', 400);
  return id;
}

export function themeDiskPath(id: string): string {
  return path.join(PATHS.houseThemes, id);
}

export function themeJsonPath(id: string): string {
  return path.join(themeDiskPath(id), 'theme.json');
}

export function themeExists(id: string): boolean {
  try {
    return THEME_ID_RE.test(id) && fs.existsSync(themeJsonPath(id));
  } catch {
    return false;
  }
}

/** 主题目录内相对路径 → 对外 URL（逐段编码，支持中文/空格文件名） */
export function mediaUrlFor(themeId: string, rel: string): string {
  if (!rel) return '';
  if (isRemoteRef(rel) || rel.startsWith(PET_ASSETS_PREFIX) || rel.startsWith(HOUSE_MEDIA_PREFIX)) return rel;
  const encoded = rel
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment && segment !== '.')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${HOUSE_MEDIA_PREFIX}${themeId}/${encoded}`;
}

/** 对外 URL → { themeId, 主题目录内相对路径 } */
export function parseMediaUrl(url: string): { themeId: string; rel: string } | null {
  if (typeof url !== 'string' || !url.startsWith(HOUSE_MEDIA_PREFIX)) return null;
  const rest = url.slice(HOUSE_MEDIA_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  const themeId = rest.slice(0, slash);
  const rel = decodeRefPath(rest.slice(slash + 1));
  if (!THEME_ID_RE.test(themeId) || !rel) return null;
  return { themeId, rel };
}

function decodeRefPath(encoded: string): string {
  return encoded
    .split('/')
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join('/');
}

/**
 * 校验素材引用：
 *  - 允许 http(s)/data/blob 远程地址、/pet-assets/ 桌宠素材、主题目录内相对路径；
 *  - 拒绝绝对文件路径（C:\...、\server\share）、`..` 穿越、其它应用绝对路径。
 * @returns 规范化后的引用（'' 表示空）
 */
function sanitizeAssetRef(raw: unknown, where: string): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return '';
  if (isRemoteRef(value)) return value;
  const slashed = value.replace(/\\/g, '/');
  if (/^[a-zA-Z]:/.test(slashed) || slashed.startsWith('//')) {
    throw new HouseError(`${where} 不能使用绝对路径：${value}`);
  }
  if (slashed.startsWith('/')) {
    if (slashed.startsWith(PET_ASSETS_PREFIX)) return slashed;
    throw new HouseError(`${where} 只能引用主题内素材或 /pet-assets/ 素材：${value}`);
  }
  const segments = slashed.split('/').filter((segment) => segment && segment !== '.');
  if (segments.some((segment) => segment === '..')) {
    throw new HouseError(`${where} 不能包含 .. 路径穿越：${value}`);
  }
  return segments.join('/');
}

/** 对外 URL（可能是 /house-media/themes/<id>/...）还原成主题目录内相对路径 */
function storedRef(value: unknown, where: string): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  const parsed = parseMediaUrl(raw);
  if (parsed) return sanitizeAssetRef(parsed.rel, where);
  return sanitizeAssetRef(raw, where);
}

function fileExistsInTheme(themeId: string, rel: string): boolean {
  if (!rel || isRemoteRef(rel) || rel.startsWith(PET_ASSETS_PREFIX)) return false;
  const target = resolveInside(themeDiskPath(themeId), rel);
  if (!target) return false;
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function stemOf(rel: string): string {
  const base = rel.split('/').filter(Boolean).pop() ?? rel;
  return base.replace(/\.[^.]+$/, '');
}

/** 只接受 http(s) 来源地址（用于 meta.sourceUrl；避免把 file:/javascript: 写进主题包） */
function sanitizeSourceUrl(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim().slice(0, 500) : '';
  if (!value) return '';
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.href;
  } catch {
    return '';
  }
}

/* ==========================================================================
 *  主题读取缓存（mtime + size 失效；激活/保存/导入/删除时显式失效）
 * ========================================================================== */

interface CachedSummary {
  mtimeMs: number;
  size: number;
  summary: HouseThemeSummary | null;
}

interface CachedTheme {
  mtimeMs: number;
  size: number;
  theme: HouseTheme;
}

const summaryCache = new Map<string, CachedSummary>();
const storedThemeCache = new Map<string, CachedTheme>();
const cacheCounters = {
  listHits: 0,
  listMisses: 0,
  themeHits: 0,
  themeMisses: 0,
  invalidations: 0,
};

function themeFileStamp(id: string): { mtimeMs: number; size: number } | null {
  try {
    const stat = fs.statSync(themeJsonPath(id));
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

/**
 * 让主题缓存失效：
 *  - 传 id：只失效该主题（保存 / 导入 / 删除 / 激活后调用）；
 *  - 不传：清空全部（首次播种等）。
 * 每次读盘仍会 stat 一次 theme.json，外部脚本直接改文件也能靠 mtime 自动失效。
 */
export function invalidateThemeCache(id?: string): void {
  if (id) {
    summaryCache.delete(id);
    storedThemeCache.delete(id);
  } else {
    summaryCache.clear();
    storedThemeCache.clear();
  }
  cacheCounters.invalidations += 1;
}

/** 缓存命中统计（GET /api/house/stats.cache） */
export function getThemeCacheStats(): HouseCacheStats {
  return {
    summaryEntries: summaryCache.size,
    themeEntries: storedThemeCache.size,
    listHits: cacheCounters.listHits,
    listMisses: cacheCounters.listMisses,
    themeHits: cacheCounters.themeHits,
    themeMisses: cacheCounters.themeMisses,
    invalidations: cacheCounters.invalidations,
  };
}

/* ==========================================================================
 *  主题归一化 / 校验
 * ========================================================================== */

function normalizeMaterial(raw: unknown, warnings: string[], where: string): HouseMaterial | undefined {
  if (!isRecord(raw)) return undefined;
  const type = str(raw.type, 16).toLowerCase();
  if (type === 'sprite' || (!type && typeof raw.webp === 'string')) {
    const webp = sanitizeAssetRef(raw.webp, `${where} 的 sprite.webp`);
    if (!webp) {
      warnings.push(`${where} 的精灵图素材缺少 webp，已忽略`);
      return undefined;
    }
    const columns = positiveInt(raw.columns, 8);
    const rows = positiveInt(raw.rows, 0) || Math.max(1, Math.ceil(positiveInt(raw.frameCount, columns) / columns));
    const frameCount = positiveInt(raw.frameCount, columns * rows);
    return {
      type: 'sprite',
      webp,
      frameWidth: positiveInt(raw.frameWidth, 640),
      frameHeight: positiveInt(raw.frameHeight, 360),
      columns,
      rows,
      frameCount,
      fps: positiveInt(raw.fps, 12),
      audio: typeof raw.audio === 'string' && raw.audio.trim() ? sanitizeAssetRef(raw.audio, `${where} 的音频`) : null,
    };
  }
  if (type === 'video' || (!type && typeof raw.src === 'string')) {
    const src = sanitizeAssetRef(raw.src, `${where} 的视频 src`);
    if (!src) {
      warnings.push(`${where} 的视频素材缺少 src，已忽略`);
      return undefined;
    }
    return { type: 'video', src, duration: Math.max(0, num(raw.duration)), audio: raw.audio === true };
  }
  warnings.push(`${where} 的 material 类型「${type || '未知'}」不认识，已忽略`);
  return undefined;
}

function materialSpriteDuration(material?: HouseMaterial): number {
  if (!material || material.type !== 'sprite') return 0;
  if (!material.fps || !material.frameCount) return 0;
  return round2(material.frameCount / material.fps);
}

/**
 * 校验并归一化一个主题。
 * @param raw 磁盘内部格式（素材引用为相对路径）
 * @param opts.themeId 主题 id（强制覆盖 meta.id）
 * @param opts.builtin 内置标记（undefined 时沿用 meta.builtin）
 */
export function normalizeTheme(raw: unknown, opts: {
  themeId: string;
  builtin?: boolean;
  /** 主题包来源 URL（URL 导入时写入 meta.sourceUrl） */
  sourceUrl?: string;
  /** 覆盖主题显示名（URL 导入时用户可自定义） */
  nameOverride?: string;
}): ThemeNormalizeResult {
  const warnings: string[] = [];
  if (!isRecord(raw)) throw new HouseError('主题格式错误：根节点必须是对象');
  if (num(raw.schema, 0) !== HOUSE_SCHEMA) {
    throw new HouseError(`主题缺少或不支持 schema（当前只支持 schema: ${HOUSE_SCHEMA}）`);
  }
  const metaRaw = isRecord(raw.meta) ? raw.meta : {};
  const configRaw = isRecord(raw.config) ? raw.config : null;
  if (!configRaw) throw new HouseError('主题缺少 config 配置');
  const flowRaw = isRecord(configRaw.flow) ? configRaw.flow : null;
  if (!flowRaw) throw new HouseError('主题缺少节点图 config.flow');
  const nodesRaw = Array.isArray(flowRaw.nodes) ? flowRaw.nodes : null;
  if (!nodesRaw) throw new HouseError('主题缺少节点列表 config.flow.nodes');
  if (nodesRaw.length > MAX_NODES) throw new HouseError(`节点数超过上限（最多 ${MAX_NODES} 个）`);

  /* ---------- 动作库 ---------- */
  const actions: Array<{ key: string; label: string; hint?: string; loop: boolean }> = [];
  if (Array.isArray(configRaw.actions)) {
    const keys = new Set<string>();
    for (const item of configRaw.actions.slice(0, MAX_ACTIONS)) {
      if (!isRecord(item)) continue;
      const key = str(item.key, 32);
      if (!key || keys.has(key)) continue;
      keys.add(key);
      const action: { key: string; label: string; hint?: string; loop: boolean } = {
        key,
        label: str(item.label, 40) || key,
        loop: item.loop === true,
      };
      const hint = str(item.hint, 120);
      if (hint) action.hint = hint;
      actions.push(action);
    }
  }

  /* ---------- videos / audio / durations ---------- */
  const videos: Record<string, string> = {};
  if (isRecord(configRaw.videos)) {
    for (const [key, value] of Object.entries(configRaw.videos).slice(0, 120)) {
      const ref = sanitizeAssetRef(value, `videos.${key}`);
      if (ref) videos[key] = ref;
    }
  }
  const audio: Record<string, boolean> = {};
  if (isRecord(configRaw.audio)) {
    for (const [key, value] of Object.entries(configRaw.audio).slice(0, 120)) {
      audio[key] = value === true;
    }
  }
  const durations: Record<string, number> = {};
  if (isRecord(configRaw.durations)) {
    for (const [key, value] of Object.entries(configRaw.durations).slice(0, 120)) {
      durations[key] = Math.max(0, num(value));
    }
  }

  /* ---------- 素材库 ---------- */
  const library: NonNullable<HouseTheme['config']['library']> = [];
  if (Array.isArray(configRaw.library)) {
    const libIds = new Set<string>();
    for (const item of configRaw.library.slice(0, MAX_LIBRARY * 2)) {
      if (library.length >= MAX_LIBRARY) {
        warnings.push(`素材库超过 ${MAX_LIBRARY} 条，多余条目已忽略`);
        break;
      }
      if (!isRecord(item)) continue;
      const id = str(item.id, 64);
      if (!id) {
        warnings.push('已跳过一条缺少 id 的素材');
        continue;
      }
      if (libIds.has(id)) {
        warnings.push(`素材 id 重复：${id}，已跳过`);
        continue;
      }
      const video = sanitizeAssetRef(item.video, `library.${id}.video`);
      const material = normalizeMaterial(item.material, warnings, `素材 ${id}`);
      if (!video && !material) {
        warnings.push(`素材 ${id} 既没有视频也没有 material，已跳过`);
        continue;
      }
      libIds.add(id);
      const entry: NonNullable<HouseTheme['config']['library']>[number] = {
        id,
        name: str(item.name, 40) || (video ? stemOf(video) : id),
        duration: Math.max(0, num(item.duration)),
      };
      if (video) entry.video = video;
      if (material) entry.material = material;
      library.push(entry);
    }
  }

  /* ---------- 节点 ---------- */
  const nodes: HouseFlowNode[] = [];
  const nodeIds = new Set<string>();
  for (const item of nodesRaw) {
    if (!isRecord(item)) {
      warnings.push('已跳过一个非对象节点');
      continue;
    }
    const id = str(item.id, 64);
    if (!id || !NODE_ID_RE.test(id)) {
      throw new HouseError(`节点 id 不合法（只允许字母、数字与 _ . -，最长 64）：${id || '(空)'}`);
    }
    if (nodeIds.has(id)) throw new HouseError(`节点 id 重复：${id}`);
    nodeIds.add(id);

    const roleRaw = str(item.role, 20).toLowerCase() || 'action';
    let role: HouseNodeRole | undefined = VALID_ROLES.includes(roleRaw as HouseNodeRole)
      ? (roleRaw as HouseNodeRole)
      : LEGACY_ROLE_MAP[roleRaw];
    if (!role) {
      role = 'action';
      warnings.push(`节点 ${id} 的角色「${roleRaw}」不认识，已按 action 处理`);
    }
    const loop = item.loop == null ? LOOP_ROLES.includes(role) : item.loop === true;

    const material = normalizeMaterial(item.material, warnings, `节点 ${id}`);
    const video = sanitizeAssetRef(item.video, `节点 ${id} 的 video`);
    const mediaId = str(item.media_id, 64);
    let duration = Math.max(0, num(item.duration));
    if (!duration) {
      const libItem = mediaId ? library.find((entry) => entry.id === mediaId) : undefined;
      if (libItem?.duration) duration = libItem.duration;
      else if (libItem?.material) duration = materialSpriteDuration(libItem.material);
      else if (material?.type === 'video' && material.duration) duration = material.duration;
      else if (material?.type === 'sprite') duration = materialSpriteDuration(material);
    }

    const node: HouseFlowNode = {
      id,
      label: str(item.label, 40) || id,
      role,
      loop,
      duration: round2(duration),
      x: num(item.x, 100),
      y: num(item.y, 100),
    };
    const prompt = str(item.prompt, 300);
    if (prompt) node.prompt = prompt;
    if (video) node.video = video;
    if (item.audio === true) node.audio = true;
    if (material) node.material = material;
    if (mediaId) node.media_id = mediaId;
    nodes.push(node);
  }

  /* ---------- 连线 ---------- */
  const edges: HouseFlowEdge[] = [];
  const edgeIds = new Set<string>();
  const edgesRaw = Array.isArray(flowRaw.edges) ? flowRaw.edges : [];
  for (const item of edgesRaw.slice(0, MAX_EDGES * 2)) {
    if (edges.length >= MAX_EDGES) {
      warnings.push(`连线超过 ${MAX_EDGES} 条，多余连线已忽略`);
      break;
    }
    if (!isRecord(item)) continue;
    const from = str(item.from, 64);
    const to = str(item.to, 64);
    if (!nodeIds.has(from) || !nodeIds.has(to)) {
      throw new HouseError(`连线指向不存在的节点：${from || '(空)'} → ${to || '(空)'}`);
    }
    let edgeId = str(item.id, 120) || `${from}->${to}`;
    if (edgeIds.has(edgeId)) {
      let suffix = 2;
      while (edgeIds.has(`${edgeId}-${suffix}`)) suffix += 1;
      warnings.push(`连线 id 重复，已重命名：${edgeId}`);
      edgeId = `${edgeId}-${suffix}`;
    }
    edgeIds.add(edgeId);
    edges.push({ id: edgeId, from, to, label: str(item.label, 120) });
  }

  if (!nodes.length) throw new HouseError('主题至少需要 1 个节点');
  if (!nodes.some((node) => node.loop)) throw new HouseError('画布至少要保留一个循环播放节点');

  /* ---------- meta / settings ---------- */
  const settingsRaw = isRecord(configRaw.settings) ? configRaw.settings : {};
  const crossfade = Math.min(5000, Math.max(0, num(settingsRaw.crossfade_ms, 400)));
  const showBubble = settingsRaw.show_bubble !== false;

  const kindHint = str(metaRaw.kind, 16).toLowerCase();
  const kind: 'video' | 'sprite' =
    kindHint === 'sprite' || kindHint === 'video'
      ? (kindHint as 'video' | 'sprite')
      : nodes.some((node) => node.material?.type === 'sprite')
        ? 'sprite'
        : 'video';
  const charIdRaw = str(metaRaw.charId, 32);
  const cover = sanitizeAssetRef(metaRaw.cover, 'meta.cover');
  const createdAt = num(metaRaw.created_at, 0);

  const meta: HouseThemeMeta = {
    id: opts.themeId,
    name: (opts.nameOverride || '').trim().slice(0, 60) || str(metaRaw.name, 60) || opts.themeId,
    version: str(metaRaw.version, 32) || '1.0.0',
    kind,
    builtin: opts.builtin ?? metaRaw.builtin === true,
  };
  if (str(metaRaw.author, 40)) meta.author = str(metaRaw.author, 40);
  if (str(metaRaw.description, 2000)) meta.description = str(metaRaw.description, 2000);
  if (createdAt > 0) meta.created_at = createdAt;
  if (cover) meta.cover = cover;
  if (/^[A-Za-z0-9_-]{1,32}$/.test(charIdRaw)) meta.charId = charIdRaw;
  const sourceUrl = sanitizeSourceUrl(metaRaw.sourceUrl) || sanitizeSourceUrl(opts.sourceUrl);
  if (sourceUrl) (meta as HouseThemeMeta & HouseThemeMetaExt).sourceUrl = sourceUrl;

  const theme: HouseTheme = {
    schema: HOUSE_SCHEMA,
    meta,
    config: {
      videos,
      audio,
      durations,
      library,
      flow: { nodes, edges },
      settings: { crossfade_ms: crossfade, show_bubble: showBubble },
    },
  };
  if (actions.length) theme.config.actions = actions;
  return { theme, warnings };
}

/* ==========================================================================
 *  URL 改写（磁盘相对路径 ↔ 对外绝对 URL）
 * ========================================================================== */

function externalRef(themeId: string, rel?: string): string | undefined {
  if (!rel) return rel;
  if (isRemoteRef(rel) || rel.startsWith(PET_ASSETS_PREFIX) || rel.startsWith(HOUSE_MEDIA_PREFIX)) return rel;
  return mediaUrlFor(themeId, rel);
}

function externalMaterial(themeId: string, material?: HouseMaterial): HouseMaterial | undefined {
  if (!material) return material;
  if (material.type === 'video') return { ...material, src: externalRef(themeId, material.src) ?? '' };
  return {
    ...material,
    webp: externalRef(themeId, material.webp) ?? '',
    audio: material.audio ? (externalRef(themeId, material.audio) ?? null) : null,
  };
}

/** 磁盘内部主题 → 对外 API 版本（所有素材都换成绝对 URL） */
export function toExternalTheme(themeId: string, theme: HouseTheme): HouseTheme {
  const out = structuredClone(theme);
  out.meta.id = themeId;
  if (out.meta.cover) out.meta.cover = externalRef(themeId, out.meta.cover);
  const config = out.config;
  if (config.videos) {
    for (const key of Object.keys(config.videos)) {
      config.videos[key] = externalRef(themeId, config.videos[key]) ?? '';
    }
  }
  for (const item of config.library ?? []) {
    if (item.video) item.video = externalRef(themeId, item.video);
    if (item.material) item.material = externalMaterial(themeId, item.material);
  }
  for (const node of config.flow.nodes) {
    if (node.video) node.video = externalRef(themeId, node.video);
    if (node.material) node.material = externalMaterial(themeId, node.material);
  }
  return out;
}

/** 对外主题 → 磁盘内部版本（绝对 URL 还原成相对路径，保证 fish-house 可导入） */
export function toStoredTheme(themeId: string, theme: HouseTheme): HouseTheme {
  const out = structuredClone(theme);
  if (!out.meta || typeof out.meta !== 'object') {
    out.meta = { id: themeId, name: themeId, builtin: false, kind: 'video' };
  }
  out.meta.id = themeId;
  if (out.meta.cover) out.meta.cover = storedRef(out.meta.cover, 'meta.cover');
  if (!out.config || typeof out.config !== 'object') {
    out.config = { flow: { nodes: [], edges: [] } };
  }
  const config = out.config;
  if (config.videos) {
    for (const key of Object.keys(config.videos)) {
      config.videos[key] = storedRef(config.videos[key], `videos.${key}`);
    }
  }
  for (const item of config.library ?? []) {
    if (item.video) item.video = storedRef(item.video, `library.${item.id}.video`);
    if (item.material) item.material = storedMaterial(item.material);
  }
  for (const node of config.flow?.nodes ?? []) {
    if (node.video) node.video = storedRef(node.video, `节点 ${node.id} 的 video`);
    if (node.material) node.material = storedMaterial(node.material);
  }
  return out;
}

function storedMaterial(material: HouseMaterial): HouseMaterial {
  if (material.type === 'video') return { ...material, src: storedRef(material.src, 'material.src') };
  return {
    ...material,
    webp: storedRef(material.webp, 'material.webp'),
    audio: material.audio ? storedRef(material.audio, 'material.audio') || null : null,
  };
}

/* ==========================================================================
 *  读取 / 列表
 * ========================================================================== */

export function listThemeIds(): string[] {
  try {
    return fs
      .readdirSync(PATHS.houseThemes, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && THEME_ID_RE.test(entry.name))
      .filter((entry) => fs.existsSync(path.join(PATHS.houseThemes, entry.name, 'theme.json')))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** 读取磁盘内部主题（归一化后，素材仍为相对路径）；按 theme.json mtime+size 缓存 */
export function readThemeStored(id: string): HouseTheme {
  assertThemeId(id);
  const stamp = themeFileStamp(id);
  if (!stamp) throw new HouseError('主题不存在', 404);
  const cached = storedThemeCache.get(id);
  if (cached && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) {
    cacheCounters.themeHits += 1;
    return cached.theme;
  }
  cacheCounters.themeMisses += 1;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(themeJsonPath(id), 'utf8'));
  } catch {
    throw new HouseError('主题文件不是合法 JSON，请重新导入', 400);
  }
  const theme = normalizeTheme(raw, { themeId: id }).theme;
  storedThemeCache.set(id, { mtimeMs: stamp.mtimeMs, size: stamp.size, theme });
  return theme;
}

/** 读取并换成对外版本；主题不存在/损坏时抛 HouseError */
export function readThemeExternal(id: string): HouseTheme {
  return toExternalTheme(id, readThemeStored(id));
}

/**
 * 主题素材体检（供 GET /api/house/themes/:id 返回 warnings/infos，给画布编辑器做节点角标）。
 * 与导入/保存共用同一套 collectAssetDiagnostics 规则。
 */
export function themeAssetDiagnostics(id: string): HouseThemeDiagnostics {
  assertThemeId(id);
  const theme = readThemeStored(id);
  return collectAssetDiagnostics(id, theme);
}

/** 只取 warnings（旧调用点兼容） */
export function themeAssetWarnings(id: string): string[] {
  return themeAssetDiagnostics(id).warnings;
}

function coverUrlFor(id: string, theme: HouseTheme): string | undefined {
  const cover = (theme.meta.cover ?? '').trim();
  if (!cover) return undefined;
  if (isRemoteRef(cover) || cover.startsWith(PET_ASSETS_PREFIX) || cover.startsWith(HOUSE_MEDIA_PREFIX)) return cover;
  return fileExistsInTheme(id, cover) ? mediaUrlFor(id, cover) : undefined;
}

function kindOf(theme: HouseTheme): 'video' | 'sprite' {
  if (theme.meta.kind === 'sprite' || theme.meta.kind === 'video') return theme.meta.kind;
  return theme.config.flow.nodes.some((node) => node.material?.type === 'sprite') ? 'sprite' : 'video';
}

export function themeSummary(id: string): HouseThemeSummary | null {
  const stamp = themeFileStamp(id);
  if (!stamp) {
    summaryCache.delete(id);
    return null;
  }
  const cached = summaryCache.get(id);
  if (cached && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) {
    cacheCounters.listHits += 1;
    return cached.summary;
  }
  cacheCounters.listMisses += 1;
  try {
    const theme = readThemeStored(id);
    let updatedAt = 0;
    try {
      updatedAt = Math.round(fs.statSync(themeJsonPath(id)).mtimeMs);
    } catch {
      updatedAt = 0;
    }
    const summary: HouseThemeSummary = {
      id,
      name: theme.meta.name,
      builtin: id === 'default' || theme.meta.builtin === true,
      kind: kindOf(theme),
      nodeCount: theme.config.flow.nodes.length,
      updatedAt,
    };
    if (theme.meta.author) summary.author = theme.meta.author;
    if (theme.meta.description) summary.description = theme.meta.description;
    if (theme.meta.version) summary.version = theme.meta.version;
    if (theme.meta.charId) summary.charId = theme.meta.charId;
    const sourceUrl = (theme.meta as HouseThemeMeta & HouseThemeMetaExt).sourceUrl;
    if (sourceUrl) (summary as HouseThemeSummary & HouseThemeMetaExt).sourceUrl = sourceUrl;
    const cover = coverUrlFor(id, theme);
    if (cover) summary.cover = cover;
    summaryCache.set(id, { mtimeMs: stamp.mtimeMs, size: stamp.size, summary });
    return summary;
  } catch {
    summaryCache.set(id, { mtimeMs: stamp.mtimeMs, size: stamp.size, summary: null });
    return null;
  }
}

/** 主题列表：default 置顶，其余内置在前、按更新时间倒序（summary 走 mtime 缓存） */
export function listThemes(): HouseThemeSummary[] {
  const ids = listThemeIds();
  const alive = new Set(ids);
  for (const key of summaryCache.keys()) {
    if (!alive.has(key)) summaryCache.delete(key);
  }
  for (const key of storedThemeCache.keys()) {
    if (!alive.has(key)) storedThemeCache.delete(key);
  }
  const items: HouseThemeSummary[] = [];
  for (const id of ids) {
    const summary = themeSummary(id);
    if (summary) items.push(summary);
  }
  items.sort((a, b) => {
    const rank = (item: HouseThemeSummary) => (item.id === 'default' ? 0 : item.builtin ? 1 : 2);
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  return items;
}

/** 某一主题的「起点节点」：第一个 wait，否则第一个循环节点，否则第一个节点 */
export function startNodeOf(theme: HouseTheme): HouseFlowNode | null {
  const nodes = theme.config.flow.nodes;
  if (!nodes.length) return null;
  return nodes.find((node) => node.role === 'wait') ?? nodes.find((node) => node.loop) ?? nodes[0];
}

/** 查找节点 */
export function findNode(theme: HouseTheme, nodeId: string): HouseFlowNode | null {
  return theme.config.flow.nodes.find((node) => node.id === nodeId) ?? null;
}

/** 节点出边 */
export function outgoingEdges(theme: HouseTheme, nodeId: string): HouseFlowEdge[] {
  return theme.config.flow.edges.filter((edge) => edge.from === nodeId);
}

/** 节点实际播放时长（秒）：node.duration → 素材库 → material → 兜底 5s */
export function nodeDuration(theme: HouseTheme, node: HouseFlowNode): number {
  if (node.duration > 0) return node.duration;
  const libItem = node.media_id ? theme.config.library?.find((item) => item.id === node.media_id) : undefined;
  if (libItem?.duration && libItem.duration > 0) return libItem.duration;
  if (libItem?.material) {
    const value = materialSpriteDuration(libItem.material);
    if (value > 0) return value;
  }
  if (node.material?.type === 'video' && node.material.duration > 0) return node.material.duration;
  const sprite = materialSpriteDuration(node.material);
  if (sprite > 0) return sprite;
  return FALLBACK_DURATION_S;
}

/** 一次性节点计时器延时（毫秒） */
export function advanceDelayMs(theme: HouseTheme, node: HouseFlowNode): number {
  return Math.round(nodeDuration(theme, node) * 1000) + ADVANCE_MARGIN_MS;
}

/* ==========================================================================
 *  写入 / 保存 / 删除
 * ========================================================================== */

function writeThemeJson(id: string, theme: HouseTheme): void {
  const dir = themeDiskPath(id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'theme.json');
  const tmp = path.join(dir, `.theme.json.${uid('tmp')}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(theme, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.rmSync(file, { force: true });
    fs.renameSync(tmp, file);
  }
  invalidateThemeCache(id);
}

function walkStrings(value: unknown, visit: (text: string) => void): void {
  if (typeof value === 'string') {
    visit(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walkStrings(item, visit);
    return;
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) walkStrings(item, visit);
  }
}

/** 把 body 里指向其它主题的素材复制到目标主题目录（另存为时保持素材可用） */
function copyReferencedFiles(sourceTheme: unknown, targetId: string): void {
  const targetDir = themeDiskPath(targetId);
  walkStrings(sourceTheme, (text) => {
    const parsed = parseMediaUrl(text);
    if (!parsed || parsed.themeId === targetId) return;
    const source = resolveInside(themeDiskPath(parsed.themeId), parsed.rel);
    const target = resolveInside(targetDir, parsed.rel);
    if (!source || !target || !fs.existsSync(source)) return;
    try {
      if (fs.existsSync(target)) return;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    } catch {
      /* 单个素材复制失败不阻塞保存 */
    }
  });
}

function builtinFlagOf(id: string): boolean {
  if (id === 'default') return true;
  try {
    return readThemeStored(id).meta.builtin === true;
  } catch {
    return false;
  }
}

/**
 * 主题素材体检：
 *  - warnings（需要修）：sprite/封面文件缺失、video/封面为空文件、sprite 主题节点缺 material；
 *  - infos（仅提示）：素材库条目未被任何节点引用（避免画布越堆越乱）。
 */
function collectAssetDiagnostics(id: string, theme: HouseTheme): HouseThemeDiagnostics {
  const refs = new Map<string, string>();
  const add = (value: string | undefined, label: string) => {
    const ref = String(value ?? '').trim();
    if (!ref || isRemoteRef(ref)) return;
    if (ref.startsWith(PET_ASSETS_PREFIX)) {
      refs.set(`pets:${decodeRefPath(ref.slice(PET_ASSETS_PREFIX.length))}`, label);
      return;
    }
    const parsed = parseMediaUrl(ref);
    if (parsed) {
      if (parsed.themeId === id) refs.set(`theme:${parsed.rel}`, label);
      return;
    }
    if (ref.startsWith('/')) return;
    refs.set(`theme:${ref.replace(/\\/g, '/')}`, label);
  };
  add(theme.meta.cover, '封面');
  for (const [key, value] of Object.entries(theme.config.videos ?? {})) add(value, `videos.${key}`);
  for (const item of theme.config.library ?? []) {
    add(item.video, `素材库 ${item.id}`);
    if (item.material?.type === 'video') add(item.material.src, `素材库 ${item.id}`);
    else if (item.material?.type === 'sprite') add(item.material.webp, `素材库 ${item.id}`);
  }
  const isSpriteTheme = theme.meta.kind === 'sprite' || theme.config.flow.nodes.some((node) => node.material?.type === 'sprite');
  for (const node of theme.config.flow.nodes) {
    add(node.video, `节点 ${node.id} 的 video`);
    if (node.material?.type === 'video') add(node.material.src, `节点 ${node.id} 的 video`);
    else if (node.material?.type === 'sprite') add(node.material.webp, `节点 ${node.id} 的 sprite`);
    else if (isSpriteTheme) refs.set(`node:${node.id}`, `节点 ${node.id} 缺少 sprite material`);
  }

  const warnings: string[] = [];
  for (const [key, label] of refs) {
    if (warnings.length >= 12) break;
    if (key.startsWith('node:')) {
      const nodeId = key.slice(5);
      warnings.push(`精灵图主题的节点 ${nodeId} 没有 sprite 素材（material.webp）`);
      continue;
    }
    const isPets = key.startsWith('pets:');
    const rel = key.slice(isPets ? 5 : 6);
    const abs = isPets ? resolveInside(PATHS.pets, rel) : resolveInside(themeDiskPath(id), rel);
    const display = isPets ? `${PET_ASSETS_PREFIX}${rel}` : rel;
    if (!abs) {
      warnings.push(`素材路径不合法（${label}）：${display}`);
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      warnings.push(`素材不存在（${label}）：${display}`);
      continue;
    }
    if (!stat.isFile()) warnings.push(`素材不是文件（${label}）：${display}`);
    else if (stat.size <= 0) warnings.push(`素材是空文件（${label}）：${display}`);
  }

  // info：素材库条目是否被节点引用
  const usedIds = new Set<string>();
  const usedFiles = new Set<string>();
  for (const node of theme.config.flow.nodes) {
    if (node.media_id) usedIds.add(node.media_id);
    if (node.video) usedFiles.add(node.video.replace(/\\/g, '/'));
    if (node.material?.type === 'video') usedFiles.add(node.material.src.replace(/\\/g, '/'));
    else if (node.material?.type === 'sprite') usedFiles.add(node.material.webp.replace(/\\/g, '/'));
  }
  const infos: string[] = [];
  for (const item of theme.config.library ?? []) {
    if (infos.length >= 20) break;
    const files = [
      item.video ?? '',
      item.material?.type === 'video' ? item.material.src : '',
      item.material?.type === 'sprite' ? item.material.webp : '',
    ]
      .filter(Boolean)
      .map((value) => value.replace(/\\/g, '/'));
    const used = usedIds.has(item.id) || files.some((file) => usedFiles.has(file));
    if (!used) infos.push(`素材库条目未被节点使用：${item.name}（${item.id}）`);
  }
  return { warnings, infos };
}

function collectAssetWarnings(id: string, theme: HouseTheme): string[] {
  return collectAssetDiagnostics(id, theme).warnings;
}

/**
 * 保存画布编辑结果（PUT /api/house/themes/:id）。
 * @param body 对外格式主题（素材可能是绝对 URL）
 * @param opts.as 另存为的新主题 id；不传表示更新原主题
 */
export function saveTheme(
  id: string,
  body: unknown,
  opts: { as?: string } = {},
): ThemeImportResult & { created: boolean } {
  assertThemeId(id);
  if (!isRecord(body)) throw new HouseError('请求体必须是主题 JSON 对象');
  const targetId = opts.as ? makeThemeId(opts.as) : id;
  if (opts.as && !THEME_ID_RE.test(targetId)) throw new HouseError('目标主题 id 不合法');
  const existed = themeExists(targetId);
  if (!opts.as && !existed) throw new HouseError('主题不存在，无法保存', 404);
  if (opts.as && existed) throw new HouseError(`主题「${targetId}」已存在，请换一个名字`, 409);

  const raw = structuredClone(body) as unknown as HouseTheme;
  const stored = toStoredTheme(targetId, raw);
  const builtin = existed ? builtinFlagOf(targetId) : false;
  if (existed) {
    // 更新已有主题：沿用内置标记，避免一次保存把内置主题变成可删除
    if (isRecord(stored.meta)) stored.meta.builtin = builtin;
  }
  const { theme, warnings } = normalizeTheme(stored, { themeId: targetId, builtin });
  copyReferencedFiles(raw, targetId);
  writeThemeJson(targetId, theme);
  for (const warning of collectAssetWarnings(targetId, theme)) warnings.push(warning);
  return { id: targetId, theme: toExternalTheme(targetId, theme), warnings, created: !existed };
}

/** 删除主题（内置主题由调用方再叠加「激活中不可删」判断） */
export function deleteTheme(id: string): void {
  assertThemeId(id);
  if (!themeExists(id)) throw new HouseError('主题不存在', 404);
  if (builtinFlagOf(id)) throw new HouseError('内置主题不能删除', 400);
  const dir = themeDiskPath(id);
  const root = path.resolve(PATHS.houseThemes);
  const resolved = path.resolve(dir);
  if (!resolved.startsWith(root + path.sep)) throw new HouseError('主题路径不合法', 400);
  fs.rmSync(resolved, { recursive: true, force: true });
  invalidateThemeCache(id);
}

/** 主题 id 冲突时自动加后缀：default → default-2 → default-3 */
export function uniqueThemeId(base: string): string {
  let candidate = makeThemeId(base);
  if (!themeExists(candidate)) return candidate;
  for (let index = 2; index < 999; index += 1) {
    const next = `${candidate.slice(0, 72)}-${index}`;
    if (!themeExists(next)) return next;
  }
  return `${candidate.slice(0, 60)}-${Date.now().toString(36)}`;
}

/* ==========================================================================
 *  主题素材上传 / 删除 / 主题复制
 * ========================================================================== */

const VIDEO_ASSET_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv']);
const IMAGE_ASSET_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'bmp']);

/** 图片 ≤20MB、视频 ≤200MB（测试可用 env 缩小） */
function assetSizeLimits(): { image: number; video: number } {
  const imageEnv = Number(process.env.STARNEST_HOUSE_ASSET_MAX_IMAGE_BYTES);
  const videoEnv = Number(process.env.STARNEST_HOUSE_ASSET_MAX_VIDEO_BYTES);
  return {
    image: Number.isFinite(imageEnv) && imageEnv > 0 ? imageEnv : 20 * 1024 * 1024,
    video: Number.isFinite(videoEnv) && videoEnv > 0 ? videoEnv : 200 * 1024 * 1024,
  };
}

/** 上传接口 multipart 的单文件上限（取图片/视频上限较大者，读完后按类型再校验） */
export function assetUploadMaxBytes(): number {
  const limits = assetSizeLimits();
  return Math.max(limits.image, limits.video);
}

/** 图片内容识别（扩展名 + magic 双校验） */
function looksLikeImage(buffer: Buffer): boolean {
  if (buffer.length < 12) return false;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return true; // PNG
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return true; // JPEG
  if (buffer.toString('latin1', 0, 4) === 'GIF8') return true; // GIF
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') return true; // WEBP
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return true; // BMP
  if (buffer.toString('latin1', 4, 8) === 'ftyp' && /avi[fs]/.test(buffer.toString('latin1', 8, 12))) return true; // AVIF
  return false;
}

/** 视频内容识别：mp4/mov ftyp、webm/ogv magic */
function looksLikeVideo(buffer: Buffer): boolean {
  if (buffer.length < 12) return false;
  if (buffer.toString('latin1', 4, 8) === 'ftyp') return true; // mp4 / mov / m4v
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return true; // webm
  if (buffer.toString('latin1', 0, 4) === 'OggS') return true; // ogv
  return false;
}

/** 读图片宽高（PNG/JPEG/GIF/WEBP 常见格式；失败返回 null） */
function readImageSize(buffer: Buffer): { width: number; height: number } | null {
  try {
    if (buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50) {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    if (buffer.length >= 10 && buffer.toString('latin1', 0, 4) === 'GIF8') {
      return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
    }
    if (buffer.length >= 12 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') {
      const chunk = buffer.toString('latin1', 12, 16);
      if (chunk === 'VP8X' && buffer.length >= 30) {
        const width = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
        const height = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
        return { width, height };
      }
      if (chunk === 'VP8 ' && buffer.length >= 30) {
        const width = buffer.readUInt16LE(26) & 0x3fff;
        const height = buffer.readUInt16LE(28) & 0x3fff;
        return { width, height };
      }
      if (chunk === 'VP8L' && buffer.length >= 25) {
        const bits = buffer.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
      return null;
    }
    if (buffer.length > 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = buffer[offset + 1];
        const length = buffer.readUInt16BE(offset + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) };
        }
        offset += 2 + length;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function uniqueAssetFilename(dir: string, filename: string): string {
  const parsed = path.parse(filename);
  let candidate = filename;
  for (let index = 2; index < 999; index += 1) {
    if (!fs.existsSync(path.join(dir, candidate))) return candidate;
    candidate = `${parsed.name}-${index}${parsed.ext}`;
  }
  return `${parsed.name}-${Date.now().toString(36)}${parsed.ext}`;
}

/**
 * 上传主题素材：写入 <theme>/assets/<安全文件名>，并自动追加 config.library 条目。
 * - 图片 → sprite material（宽高从图片头解析，单帧静态图）
 * - 视频 → library.video（duration 暂记 0，节点可自行填）
 * kind 只用于显式确认，不允许跨类型（图片传 kind=video 会 400）。
 */
export function addThemeAsset(
  id: string,
  input: { filename: string; buffer: Buffer; name?: string; kind?: string; mime?: string },
): HouseAssetUploadResult {
  assertThemeId(id);
  if (!themeExists(id)) throw new HouseError('主题不存在', 404, 'not_found');
  const rawName = path.basename(String(input.filename ?? '').trim());
  if (!rawName || rawName === '.' || rawName === '..') throw new HouseError('文件名不合法', 400, 'security');
  const ext = path.extname(rawName).slice(1).toLowerCase();
  if (!ext) throw new HouseError('文件缺少扩展名（图片 png/jpg/webp/gif，视频 mp4/webm/mov）', 400, 'security');

  const isVideoExt = VIDEO_ASSET_EXTENSIONS.has(ext);
  const isImageExt = IMAGE_ASSET_EXTENSIONS.has(ext);
  if (!isVideoExt && !isImageExt) {
    throw new HouseError(`不支持的素材类型：.${ext}（图片 png/jpg/webp/gif/avif/bmp，视频 mp4/webm/mov/m4v/ogv）`, 400, 'security');
  }
  const requestedKind = String(input.kind ?? '').trim().toLowerCase();
  if (requestedKind && requestedKind !== 'video' && requestedKind !== 'sprite') {
    throw new HouseError('kind 只能是 video 或 sprite', 400, 'format');
  }
  if (requestedKind === 'video' && !isVideoExt) throw new HouseError('视频素材必须使用视频扩展名（mp4/webm/mov）', 400, 'format');
  if (requestedKind === 'sprite' && !isImageExt) throw new HouseError('精灵图素材必须使用图片扩展名（png/webp/jpg/gif）', 400, 'format');

  const buffer = Buffer.isBuffer(input.buffer) ? input.buffer : Buffer.from(input.buffer ?? []);
  if (!buffer.byteLength) throw new HouseError('文件是空的', 400, 'format');
  const limits = assetSizeLimits();
  if (isVideoExt) {
    if (!looksLikeVideo(buffer)) throw new HouseError('文件内容不是有效视频（缺少 mp4/webm 文件头）', 400, 'format');
    if (buffer.byteLength > limits.video) {
      throw new HouseError(`视频超过大小上限：${(buffer.byteLength / 1048576).toFixed(1)}MB > ${(limits.video / 1048576).toFixed(1)}MB`, 413, 'size');
    }
  } else {
    if (!looksLikeImage(buffer)) throw new HouseError('文件内容不是有效图片（扩展名与文件头不符）', 400, 'format');
    if (buffer.byteLength > limits.image) {
      throw new HouseError(`图片超过大小上限：${(buffer.byteLength / 1048576).toFixed(1)}MB > ${(limits.image / 1048576).toFixed(1)}MB`, 413, 'size');
    }
  }

  const safeBase = safeName(rawName).replace(/[\\/]/g, '_').slice(0, 120) || `asset.${ext}`;
  const withExt = path.extname(safeBase) ? safeBase : `${safeBase}.${ext}`;
  const assetsDir = path.join(themeDiskPath(id), 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  const finalName = uniqueAssetFilename(assetsDir, withExt);
  const target = resolveInside(assetsDir, finalName);
  if (!target) throw new HouseError('文件名不合法', 400, 'security');
  const tmp = `${target}.${uid('tmp')}.tmp`;
  fs.writeFileSync(tmp, buffer);
  fs.renameSync(tmp, target);

  const fileRel = `assets/${finalName}`;
  const name = String(input.name ?? '').trim().slice(0, 40) || path.parse(finalName).name.slice(0, 40) || '素材';
  const libraryId = `m_${uid().slice(0, 8)}`;
  const theme = readThemeStored(id);
  const library = [...(theme.config.library ?? [])];
  const kind: 'video' | 'sprite' = isVideoExt ? 'video' : 'sprite';
  if (kind === 'video') {
    library.push({ id: libraryId, name, video: fileRel, duration: 0 });
  } else {
    const size = readImageSize(buffer);
    library.push({
      id: libraryId,
      name,
      material: {
        type: 'sprite',
        webp: fileRel,
        frameWidth: size?.width ?? 640,
        frameHeight: size?.height ?? 360,
        columns: 1,
        rows: 1,
        frameCount: 1,
        fps: 1,
        audio: null,
      },
    });
  }
  const nextTheme: HouseTheme = { ...theme, config: { ...theme.config, library } };
  writeThemeJson(id, nextTheme);

  const diagnostics = collectAssetDiagnostics(id, nextTheme);
  const asset: HouseThemeAsset = {
    libraryId,
    name,
    kind,
    file: fileRel,
    url: mediaUrlFor(id, fileRel),
    size: buffer.byteLength,
    mime: String(input.mime ?? '') || (kind === 'video' ? 'video/mp4' : `image/${ext === 'jpg' ? 'jpeg' : ext}`),
  };
  if (kind === 'sprite') {
    const size = readImageSize(buffer);
    if (size) {
      asset.width = size.width;
      asset.height = size.height;
    }
  }
  return { asset, warnings: diagnostics.warnings, infos: diagnostics.infos };
}

/** 查找素材库条目：支持按条目 id 或文件名（assets/<name>） */
function findAssetEntry(theme: HouseTheme, rawName: string): NonNullable<HouseTheme['config']['library']>[number] | null {
  const name = String(rawName ?? '').trim();
  if (!name) return null;
  const library = theme.config.library ?? [];
  const byId = library.find((item) => item.id === name);
  if (byId) return byId;
  const wanted = name.replace(/^assets\//, '');
  return (
    library.find((item) => {
      const file = item.video ?? (item.material?.type === 'video' ? item.material.src : item.material?.type === 'sprite' ? item.material.webp : '');
      return file.replace(/^assets\//, '') === wanted || path.basename(file.replace(/\\/g, '/')) === path.basename(wanted);
    }) ?? null
  );
}

/** 删除主题素材（被节点引用时 409 并返回引用列表） */
export function deleteThemeAsset(id: string, rawName: string): HouseAssetDeleteResult {
  assertThemeId(id);
  const theme = readThemeStored(id);
  const entry = findAssetEntry(theme, rawName);
  if (!entry) throw new HouseError('素材不存在（可用素材库条目 id 或 assets/ 下的文件名）', 404, 'not_found');
  const fileRel =
    entry.video ?? (entry.material?.type === 'video' ? entry.material.src : entry.material?.type === 'sprite' ? entry.material.webp : '');
  const references: Array<{ node_id: string; node_label: string }> = [];
  for (const node of theme.config.flow.nodes) {
    const nodeFiles = [
      node.video ?? '',
      node.material?.type === 'video' ? node.material.src : node.material?.type === 'sprite' ? node.material.webp : '',
    ].filter(Boolean);
    if (node.media_id === entry.id || (fileRel && nodeFiles.includes(fileRel))) {
      references.push({ node_id: node.id, node_label: node.label });
    }
  }
  const videoKeys = Object.entries(theme.config.videos ?? {})
    .filter(([, value]) => fileRel && value === fileRel)
    .map(([key]) => key);
  if (references.length || videoKeys.length) {
    throw new HouseError(
      `素材仍被 ${references.length ? `${references.length} 个节点` : ''}${references.length && videoKeys.length ? ' / ' : ''}${
        videoKeys.length ? `${videoKeys.length} 个视频键` : ''
      }使用，先解除引用再删除`,
      409,
      'conflict',
      {
        references,
        ...(videoKeys.length ? { videoKeys } : {}),
      },
    );
  }

  const library = (theme.config.library ?? []).filter((item) => item.id !== entry.id);
  const stillUsed = library.some((item) => {
    const file = item.video ?? (item.material?.type === 'video' ? item.material.src : item.material?.type === 'sprite' ? item.material.webp : '');
    return file === fileRel;
  });
  writeThemeJson(id, { ...theme, config: { ...theme.config, library } });
  if (fileRel && fileRel.startsWith('assets/') && !stillUsed) {
    const target = resolveInside(themeDiskPath(id), fileRel);
    if (target) {
      try {
        fs.rmSync(target, { force: true });
      } catch {
        /* 文件删除失败不阻塞元数据更新 */
      }
    }
  }
  const diagnostics = collectAssetDiagnostics(id, readThemeStored(id));
  return { deleted: true, file: fileRel, libraryId: entry.id, warnings: diagnostics.warnings, infos: diagnostics.infos };
}

/**
 * 复制主题为新主题（前端「复制为新主题」可直接用；PUT ?as= 仍然兼容）。
 * 复制主题目录下全部文件（videos/cover/assets），meta.builtin=false，name 可自定义。
 */
export function duplicateTheme(id: string, opts: { name?: string } = {}): HouseThemeDuplicateResult {
  assertThemeId(id);
  if (!themeExists(id)) throw new HouseError('主题不存在', 404, 'not_found');
  const source = readThemeStored(id);
  const customName = String(opts.name ?? '').trim().slice(0, 60);
  const desiredBase = customName ? makeThemeId(customName) : `${id}-copy`;
  const newId = uniqueThemeId(desiredBase === id ? `${id}-copy` : desiredBase);
  const sourceDir = themeDiskPath(id);
  const root = path.resolve(PATHS.houseThemes);
  const staging = path.join(root, `.staging-${uid('dup')}`);
  const finalDir = path.join(root, newId);
  try {
    fs.cpSync(sourceDir, staging, { recursive: true });
    fs.rmSync(path.join(staging, 'theme.json'), { force: true });
    const theme: HouseTheme = structuredClone(source);
    theme.meta = {
      ...theme.meta,
      id: newId,
      name: customName || `${source.meta.name.slice(0, 52)} 副本`,
      builtin: false,
      created_at: Math.floor(Date.now() / 1000),
    };
    writeThemeJsonInto(staging, theme);
    if (fs.existsSync(finalDir)) throw new HouseError('目标主题已存在', 409, 'conflict');
    fs.renameSync(staging, finalDir);
    invalidateThemeCache(newId);
    const stored = readThemeStored(newId);
    const diagnostics = collectAssetDiagnostics(newId, stored);
    return { id: newId, theme: toExternalTheme(newId, stored), warnings: diagnostics.warnings, infos: diagnostics.infos };
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    if (err instanceof HouseError) throw err;
    throw new HouseError('复制主题失败，请检查磁盘权限', 500);
  }
}

/* ==========================================================================
 *  导入（安全解压 fish-house 主题 zip）
 * ========================================================================== */

const JUNK_ENTRY = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/i;

function normalizeEntryName(name: string): string {
  return name.replace(/\\/g, '/').replace(/^\.\//, '');
}

function entryExtension(name: string): string {
  const base = name.split('/').filter(Boolean).pop() ?? name;
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/**
 * 导入 fish-house `.zip` / `.fishtheme` 主题包。
 * 全程先内存校验、再写盘；任何不合法都抛 HouseError(400) 且不留下文件。
 */
export function importThemeZip(
  buffer: Buffer | Uint8Array,
  filename?: string,
  options: { sourceUrl?: string; nameOverride?: string } = {},
): ThemeImportResult {
  const data = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (!data.byteLength) throw new HouseError('上传的文件是空的', 400, 'format');
  const magic = String.fromCharCode(data[0], data[1], data[2], data[3]);
  if (magic !== 'PK\u0003\u0004' && magic !== 'PK\u0005\u0006') {
    throw new HouseError('不是有效的主题压缩包（只接受 fish-house 导出的 .zip / .fishtheme）', 400, 'format');
  }

  const violations: Array<{ message: string; code: HouseErrorCode }> = [];
  let totalBytes = 0;
  let entryCount = 0;
  let junkSkipped = 0;
  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(data, {
      filter: (file: UnzipFileInfo) => {
        const name = normalizeEntryName(file.name);
        if (!name || name.endsWith('/')) return false;
        if (JUNK_ENTRY.test(name) || name.startsWith('__MACOSX/')) {
          junkSkipped += 1;
          return false;
        }
        entryCount += 1;
        if (entryCount > MAX_THEME_FILES) {
          violations.push({ message: `文件数量超过上限（${MAX_THEME_FILES} 个）`, code: 'size' });
          return false;
        }
        const segments = name.split('/');
        if (segments.some((segment) => segment === '..' || segment === '.')) {
          violations.push({ message: `包含路径穿越条目：${file.name}`, code: 'security' });
          return false;
        }
        if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) {
          violations.push({ message: `包含绝对路径条目：${file.name}`, code: 'security' });
          return false;
        }
        const ext = entryExtension(name);
        if (name === 'theme.json') return true;
        if (!ext || !MEDIA_EXT_WHITELIST.has(ext)) {
          violations.push({ message: `包含不支持的文件类型：${file.name}`, code: 'security' });
          return false;
        }
        if (file.originalSize > MAX_FILE_BYTES) {
          violations.push({ message: `单个文件超过 200MB 上限：${file.name}`, code: 'size' });
          return false;
        }
        totalBytes += file.originalSize;
        if (totalBytes > MAX_TOTAL_BYTES) {
          violations.push({ message: '解压后总大小超过 500MB 上限', code: 'size' });
          return false;
        }
        return true;
      },
    });
  } catch {
    throw new HouseError('压缩包损坏，无法解压', 400, 'format');
  }

  if (violations.length) {
    throw new HouseError(`主题包不合法：${violations[0].message}`, 400, violations[0].code);
  }
  const files: Record<string, Uint8Array> = {};
  let themeEntry: Uint8Array | undefined;
  for (const [name, content] of Object.entries(unzipped)) {
    const normalized = normalizeEntryName(name);
    if (!normalized || normalized.endsWith('/')) continue;
    if (normalized === 'theme.json') {
      themeEntry = content;
      continue;
    }
    files[normalized] = content;
  }
  if (!themeEntry) throw new HouseError('主题包缺少根目录 theme.json', 400, 'format');

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(new TextDecoder('utf-8').decode(themeEntry)) as Record<string, unknown>;
  } catch {
    throw new HouseError('theme.json 不是合法的 JSON', 400, 'format');
  }
  if (!isRecord(raw)) throw new HouseError('theme.json 根节点必须是对象', 400, 'format');

  const metaRaw = isRecord(raw.meta) ? raw.meta : {};
  const requested =
    str(metaRaw.id, 80) || String(filename ?? '').replace(/\.(zip|fishtheme)$/i, '').trim() || 'theme';
  const id = uniqueThemeId(requested);

  // 导入主题一律视为用户主题：builtin=false，meta.id 强制为目录 id
  raw.meta = { ...metaRaw, id, builtin: false };
  let normalized: ThemeNormalizeResult;
  try {
    normalized = normalizeTheme(raw, {
      themeId: id,
      builtin: false,
      sourceUrl: options.sourceUrl,
      nameOverride: options.nameOverride,
    });
  } catch (err) {
    if (err instanceof HouseError && !err.code) err.code = 'format';
    throw err;
  }
  const { theme, warnings } = normalized;

  const root = path.resolve(PATHS.houseThemes);
  const staging = path.join(root, `.staging-${uid('imp')}`);
  const finalDir = path.join(root, id);
  try {
    fs.mkdirSync(staging, { recursive: true });
    writeThemeJsonInto(staging, theme);
    for (const [name, content] of Object.entries(files)) {
      const target = resolveInside(staging, name);
      if (!target) throw new HouseError(`主题包含非法路径：${name}`, 400, 'security');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    if (fs.existsSync(finalDir)) throw new HouseError('主题 id 冲突，请稍后重试', 409, 'conflict');
    fs.renameSync(staging, finalDir);
    invalidateThemeCache(id);
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    if (err instanceof HouseError) throw err;
    throw new HouseError('主题写入失败，请检查磁盘权限', 500);
  }

  for (const warning of collectAssetWarnings(id, theme)) warnings.push(warning);
  if (junkSkipped > 0 && warnings.length < 6) warnings.push(`已忽略 ${junkSkipped} 个系统垃圾文件`);

  return { id, theme: toExternalTheme(id, theme), warnings };
}

function writeThemeJsonInto(dir: string, theme: HouseTheme): void {
  fs.writeFileSync(path.join(dir, 'theme.json'), `${JSON.stringify(theme, null, 2)}\n`, 'utf8');
}

/* ==========================================================================
 *  导出
 * ========================================================================== */

function collectThemeFiles(id: string): Record<string, Uint8Array> {
  const files: Record<string, Uint8Array> = {};
  let total = 0;
  const walk = (absDir: string, relDir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(absDir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(abs, rel);
        continue;
      }
      if (!entry.isFile() || rel === 'theme.json') continue;
      let content: Buffer;
      try {
        content = fs.readFileSync(abs);
      } catch {
        continue;
      }
      total += content.byteLength;
      if (total > MAX_TOTAL_BYTES) throw new HouseError('主题素材超过 500MB，无法导出', 400);
      files[rel] = new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
    }
  };
  walk(themeDiskPath(id), '');
  return files;
}

/** 导出主题为 zip（theme.json 在根，素材路径还原成相对路径） */
export function exportThemeZip(id: string): { filename: string; data: Uint8Array } {
  assertThemeId(id);
  if (!themeExists(id)) throw new HouseError('主题不存在', 404);
  const stored = readThemeStored(id);
  const files = collectThemeFiles(id);
  files['theme.json'] = new TextEncoder().encode(`${JSON.stringify(stored, null, 2)}\n`);
  const data = zipSync(files, { level: 6 });
  return { filename: `${id}.zip`, data };
}

/* ==========================================================================
 *  首次启动种子
 * ========================================================================== */

const FALLBACK_THEME: HouseTheme = {
  schema: 1,
  meta: {
    id: 'default',
    name: '空小屋',
    author: 'StarNest',
    description: '内置素材缺失时的兜底主题：只有一个循环等待节点。',
    version: '1.0.0',
    kind: 'video',
    builtin: true,
  },
  config: {
    actions: [{ key: 'rest', label: '休息循环', hint: '啥也不干时循环播放', loop: true }],
    videos: {},
    audio: {},
    durations: { rest: 0 },
    library: [],
    flow: {
      nodes: [{ id: 'rest', label: '休息', role: 'wait', loop: true, duration: 0, x: 420, y: 220 }],
      edges: [],
    },
    settings: { crossfade_ms: 400, show_bubble: true },
  },
};

/** 把随包内置的默认视频主题拷进 data（含 videos + cover），并打上 builtin 标记 */
function seedDefaultTheme(): void {
  const target = themeDiskPath('default');
  if (fs.existsSync(themeJsonPath('default'))) return;
  const source = path.join(PATHS.builtinHouseThemes, 'default');
  const sourceFile = path.join(source, 'theme.json');
  if (fs.existsSync(sourceFile)) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      fs.cpSync(source, target, { recursive: true });
      const theme = JSON.parse(fs.readFileSync(themeJsonPath('default'), 'utf8')) as HouseTheme;
      theme.meta = { ...(theme.meta ?? {}), id: 'default', builtin: true };
      if (!theme.meta.kind) theme.meta.kind = 'video';
      if (!theme.meta.name) theme.meta.name = '大肥鱼的小屋';
      writeThemeJsonInto(target, theme);
      invalidateThemeCache('default');
      return;
    } catch {
      /* 拷贝/解析失败时清掉半成品，落到兜底主题 */
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
  if (!listThemeIds().length) {
    writeThemeJson('default', FALLBACK_THEME);
  }
}

let seededRoot = '';

/**
 * 幂等种子：保证 data/house/themes/default 存在（含视频），并生成 9 套 sprite 主题。
 * 每个进程只完整跑一次；切换 STARNEST_ROOT（测试）会重新播种。
 */
export function ensureHouseStore(): void {
  try {
    fs.mkdirSync(PATHS.house, { recursive: true });
    fs.mkdirSync(PATHS.houseThemes, { recursive: true });
  } catch {
    /* 只读目录交给兜底逻辑 */
  }
  if (seededRoot === PATHS.root) return;
  seedDefaultTheme();
  try {
    ensureSpriteThemes(PATHS.houseThemes);
  } catch {
    /* 桌宠素材缺失时只保留默认主题 */
  }
  invalidateThemeCache();
  seededRoot = PATHS.root;
}

/** 测试/脚本用：强制重新播种（会重建缺失文件，不覆盖已有主题） */
export function resetSeedCache(): void {
  seededRoot = '';
}
