import fs from 'node:fs';
import path from 'node:path';
import { resolveResource } from '../env.ts';
import { now } from '../utils.ts';
import { listAvatarModels } from './avatarStore.ts';
import { db } from '../db.ts';

/**
 * 皮套商城（来源目录）
 *
 * **重要边界（请勿改动）**：这里只做「元数据 + 官方页面跳转」。
 * 不代理下载、不镜像模型文件、不抓取站点内容 —— 皮套模型版权归原作者，
 * 每个来源的授权条款各不相同（有的禁商用、有的禁再分发），必须由用户到官方页面自行确认并下载。
 *
 * 数据源：`assets/catalog/avatar-sources.json`（热加载，改完刷新即生效）。
 */

export type OpenLicense = 'cc0' | 'cc-by' | 'cc-by-sa' | 'mit' | 'bsd' | 'apache' | 'gpl' | 'lgpl' | 'agpl';

/** 只允许开源许可进入商城（用户明确要求：只做开源皮套商城） */
export const OPEN_LICENSES: OpenLicense[] = ['cc0', 'cc-by', 'cc-by-sa', 'mit', 'bsd', 'apache', 'gpl', 'lgpl', 'agpl'];

export const LICENSE_LABEL: Record<OpenLicense, string> = {
  cc0: 'CC0 公共领域',
  'cc-by': 'CC BY（需署名）',
  'cc-by-sa': 'CC BY-SA（署名+相同方式共享）',
  mit: 'MIT',
  bsd: 'BSD',
  apache: 'Apache-2.0',
  gpl: 'GPL',
  lgpl: 'LGPL',
  agpl: 'AGPL',
};

export interface AvatarSource {
  id: string;
  name: string;
  site: string;
  url: string;
  kind: 'vrm' | 'live2d' | 'glb';
  licenseType: OpenLicense;
  requiresLogin: boolean;
  license: string;
  tags: string[];
  note: string;
  steps?: string[];
}

export interface AvatarSourceWithState extends AvatarSource {
  /** 该来源是否已在本地有导入过的模型（按文件名的宽松匹配，仅供参考） */
  localCount: number;
}

export interface AvatarWorkflow {
  id: string;
  name: string;
  kind: 'image-to-vrm' | 'image-to-mesh' | 'procedural';
  url: string;
  readme?: string;
  comfyNode?: string;
  paper?: string;
  license: string;
  requirements: string;
  vram: string;
  /** ready = 本机现在就能跑；needs-install = 需要装依赖/下权重 */
  status: 'ready' | 'needs-install';
  steps: string[];
  note: string;
}

export interface BilibiliSearch {
  id: string;
  label: string;
  keyword: string;
  /** 官方搜索页链接（服务端用 encodeURIComponent 生成，不抓取内容） */
  url: string;
}

export interface BilibiliProject {
  id: string;
  name: string;
  keyword: string;
  /** 该项目在 B 站搜索页的链接 */
  url: string;
  github: string | null;
  licenseType: OpenLicense;
  license: string;
  note: string;
}

export interface BilibiliSection {
  notice: string;
  searches: BilibiliSearch[];
  projects: BilibiliProject[];
}

/** B 站搜索链接（只生成链接，不请求、不抓取） */
export function buildBilibiliSearch(keyword: string): string {
  return `https://search.bilibili.com/all?keyword=${encodeURIComponent(keyword.trim())}&order=totalrank`;
}

interface CatalogFile {
  version?: number;
  updatedAt?: string;
  notice?: string;
  sources?: AvatarSource[];
  bilibili?: {
    notice?: string;
    searches?: Array<{ id?: string; label?: string; keyword?: string }>;
    projects?: Array<{
      id?: string;
      name?: string;
      bilibiliKeyword?: string;
      github?: string | null;
      licenseType?: string;
      license?: string;
      note?: string;
    }>;
  };
}

const KIND_LABEL: Record<AvatarSource['kind'], string> = { vrm: 'VRM（推荐）', live2d: '2D 皮套', glb: 'GLB' };

let cache: { mtime: number; at: number; sources: AvatarSource[]; bilibili: BilibiliSection; notice: string; updatedAt: string; warnings: string[] } | null = null;

function catalogPath(): string {
  return resolveResource('assets', 'catalog', 'avatar-sources.json');
}

function validate(source: unknown, index: number, warnings: string[]): AvatarSource | null {
  const item = source as Partial<AvatarSource>;
  const okUrl = typeof item.url === 'string' && /^https?:\/\//.test(item.url);
  if (!item.id || !item.name || !okUrl) {
    warnings.push(`第 ${index + 1} 条缺少 id/name/url 或 URL 不合法，已跳过`);
    return null;
  }
  const licenseType = String(item.licenseType ?? '').toLowerCase() as OpenLicense;
  if (!OPEN_LICENSES.includes(licenseType)) {
    warnings.push(`已过滤非开源来源「${item.name ?? item.id}」：许可类型 ${licenseType || '未标注'} 不在开源白名单内`);
    return null;
  }
  const kind: AvatarSource['kind'] = item.kind === 'live2d' || item.kind === 'glb' ? item.kind : 'vrm';
  return {
    id: String(item.id),
    name: String(item.name),
    site: String(item.site ?? ''),
    url: String(item.url),
    kind,
    licenseType,
    requiresLogin: Boolean(item.requiresLogin),
    license: String(item.license ?? '以官方页面为准'),
    tags: Array.isArray(item.tags) ? item.tags.map(String).slice(0, 8) : [],
    note: String(item.note ?? ''),
    steps: Array.isArray(item.steps) ? item.steps.map(String).slice(0, 6) : undefined,
  };
}

/** 读取 AI 图生皮套工作流目录（assets/catalog/avatar-workflows.json） */
export function loadAvatarWorkflows(force = false): { workflows: AvatarWorkflow[]; notice: string; updatedAt: string; warnings: string[]; path: string } {
  const file = resolveResource('assets', 'catalog', 'avatar-workflows.json');
  const warnings: string[] = [];
  let raw: { notice?: string; updatedAt?: string; workflows?: unknown[] } = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof raw;
  } catch (err) {
    warnings.push(`工作流目录解析失败（${(err as Error).message}）`);
  }
  const workflows: AvatarWorkflow[] = [];
  for (const [index, item] of (raw.workflows ?? []).entries()) {
    const w = item as Partial<AvatarWorkflow>;
    if (!w.id || !w.name || !w.url || !w.license) {
      warnings.push(`第 ${index + 1} 条工作流缺少 id/name/url/license，已跳过`);
      continue;
    }
    workflows.push({
      id: String(w.id),
      name: String(w.name),
      kind: w.kind === 'image-to-vrm' || w.kind === 'image-to-mesh' ? w.kind : 'procedural',
      url: String(w.url),
      readme: w.readme ? String(w.readme) : undefined,
      comfyNode: w.comfyNode ? String(w.comfyNode) : undefined,
      paper: w.paper ? String(w.paper) : undefined,
      license: String(w.license),
      requirements: String(w.requirements ?? '见官方仓库'),
      vram: String(w.vram ?? '未知'),
      status: w.status === 'ready' ? 'ready' : 'needs-install',
      steps: Array.isArray(w.steps) ? w.steps.map(String).slice(0, 8) : [],
      note: String(w.note ?? ''),
    });
  }
  return { workflows, notice: raw.notice ?? '', updatedAt: raw.updatedAt ?? '', warnings, path: file };
}

export function loadAvatarSources(force = false): {
  sources: AvatarSource[];
  bilibili: BilibiliSection;
  notice: string;
  updatedAt: string;
  warnings: string[];
  path: string;
} {
  const file = catalogPath();
  let mtime = 0;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    mtime = 0;
  }
  if (!force && cache && cache.mtime === mtime && now() - cache.at < 60_000) {
    return {
      sources: cache.sources,
      bilibili: cache.bilibili,
      notice: cache.notice,
      updatedAt: cache.updatedAt,
      warnings: cache.warnings,
      path: file,
    };
  }
  const warnings: string[] = [];
  let raw: CatalogFile = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8')) as CatalogFile;
  } catch (err) {
    warnings.push(`皮套来源清单解析失败（${(err as Error).message}），使用内置空目录`);
  }
  const sources: AvatarSource[] = [];
  for (const [index, item] of (raw.sources ?? []).entries()) {
    const valid = validate(item, index, warnings);
    if (valid) sources.push(valid);
  }
  if (!sources.length) warnings.push('皮套来源清单为空：可编辑 assets/catalog/avatar-sources.json 添加');

  // B 站区块：搜索入口 + 开源项目索引（只生成官方搜索链接，不抓取）
  const rawSearch = raw.bilibili?.searches ?? [];
  const searches: BilibiliSearch[] = rawSearch
    .filter((item) => item?.label && item?.keyword)
    .map((item) => ({
      id: String(item.id ?? item.keyword),
      label: String(item.label),
      keyword: String(item.keyword),
      url: buildBilibiliSearch(String(item.keyword)),
    }));
  const projects: BilibiliProject[] = (raw.bilibili?.projects ?? [])
    .filter((item) => item?.name && item?.licenseType && OPEN_LICENSES.includes(String(item.licenseType).toLowerCase() as OpenLicense))
    .map((item) => ({
      id: String(item.id ?? item.name),
      name: String(item.name),
      keyword: String(item.bilibiliKeyword ?? item.name),
      url: buildBilibiliSearch(String(item.bilibiliKeyword ?? item.name)),
      github: item.github ? String(item.github) : null,
      licenseType: String(item.licenseType).toLowerCase() as OpenLicense,
      license: String(item.license ?? '以项目仓库为准'),
      note: String(item.note ?? ''),
    }));
  const bilibili: BilibiliSection = {
    notice: raw.bilibili?.notice ?? 'B 站只是发现渠道：视频里分享的模型请在简介/评论区核对授权，星巢不抓取、不代下载。',
    searches,
    projects,
  };
  const result = {
    sources,
    bilibili,
    notice: raw.notice ?? '模型版权归原作者；请到官方页面确认授权后下载，星巢不代下载、不镜像。',
    updatedAt: raw.updatedAt ?? '',
    warnings,
    path: file,
  };
  cache = { mtime, at: now(), sources, bilibili, notice: result.notice, updatedAt: result.updatedAt, warnings };
  return result;
}

/** 商城列表：带「本地已导入」提示 + 搜索/筛选 */
export function listAvatarMarket(options: { query?: string; kind?: string; license?: string } = {}): {
  sources: AvatarSourceWithState[];
  total: number;
  notice: string;
  updatedAt: string;
  warnings: string[];
  path: string;
  bilibili: BilibiliSection;
  workflows: AvatarWorkflow[];
  workflowNotice: string;
  labels: { kinds: Record<string, string>; licenses: Record<string, string> };
  openLicenses: OpenLicense[];
  localModels: ReturnType<typeof listAvatarModels>;
} {
  const loaded = loadAvatarSources();
  const local = listAvatarModels();
  const query = (options.query ?? '').trim().toLowerCase();
  const kind = (options.kind ?? '').trim().toLowerCase();
  const license = (options.license ?? '').trim().toLowerCase();

  const withState: AvatarSourceWithState[] = loaded.sources.map((source) => {
    const haystack = [source.name, source.site, source.license, source.note, ...source.tags].join(' ').toLowerCase();
    // 本地文件与该来源的关联只能靠文件名/标签猜测（不解析内容），够用即可
    const localCount = local.filter((model) => {
      const lower = model.name.toLowerCase();
      return source.tags.some((tag) => lower.includes(tag.toLowerCase())) || lower.includes(source.id.replace(/-/g, ''));
    }).length;
    return { ...source, localCount, _haystack: haystack } as AvatarSourceWithState & { _haystack: string };
  });

  const filtered = withState.filter((source) => {
    const item = source as AvatarSourceWithState & { _haystack: string };
    if (query && !item._haystack.includes(query)) return false;
    if (kind && source.kind !== kind) return false;
    if (license && source.licenseType !== license) return false;
    return true;
  });

  return {
    sources: filtered.map(({ ...rest }) => {
      const clean = { ...rest } as AvatarSourceWithState & { _haystack?: string };
      delete clean._haystack;
      return clean;
    }),
    total: loaded.sources.length,
    bilibili: loaded.bilibili,
    workflows: loadAvatarWorkflows().workflows,
    workflowNotice: loadAvatarWorkflows().notice,
    notice: loaded.notice,
    updatedAt: loaded.updatedAt,
    warnings: loaded.warnings,
    path: loaded.path,
    labels: { kinds: KIND_LABEL, licenses: LICENSE_LABEL },
    openLicenses: OPEN_LICENSES,
    localModels: local,
  };
}

/* ------------------------------------------------------------------ 默认皮套（一条龙：导入 → 自检 → 挂载） */

const KV_DEFAULT_AVATAR = 'avatar.default';

export function readDefaultAvatar(): string | null {
  try {
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(KV_DEFAULT_AVATAR) as { value?: string } | undefined;
    if (!row?.value) return null;
    const parsed = JSON.parse(row.value) as { name?: string };
    return parsed.name ?? null;
  } catch {
    return null;
  }
}

export function writeDefaultAvatar(name: string | null): void {
  try {
    if (!name) {
      db.prepare('DELETE FROM kv WHERE key = ?').run(KV_DEFAULT_AVATAR);
    } else {
      db.prepare(
        `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(KV_DEFAULT_AVATAR, JSON.stringify({ name, at: now() }), now());
    }
  } catch {
    /* ignore */
  }
}
