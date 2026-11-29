import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../../env.ts';
import { errorMessage, now, resolveInside, safeName, sleep, uid } from '../../utils.ts';
import { ensureBrowserDirs, MATERIALS_DIR } from './config.ts';
import {
  extractHtmlImages,
  extractHtmlTitle,
  fetchJson,
  fetchText,
  htmlToText,
  moegirlPage,
  moegirlSearch,
  type FetchedText,
} from './wiki.ts';
import { fixtureBaseUrl, searchSources } from './search.ts';
import { extractPromptExcerpt, summarizePage } from './prompt.ts';
import type { AgentSource } from '../../../shared/types.ts';

/**
 * 角色素材包（Material Pack）：多来源收集角色官方插画/立绘 + 设定资料。
 *
 * - 来源：萌娘百科（角色页 + 图片列表直链）、GFWiki、百度百科、官网/角色介绍页、Bing 图片搜索、fixture（测试）；
 * - 图片：并发 4、单图 ≤12MB、宽高 ≥400px、sha1 去重、过滤 logo/图标/二维码；保存到
 *   data/browser/materials/<game>/<character>/，写 manifest.json + profile.md；
 * - 设定：从正文提取身高/年龄/服装/发色/瞳色/武器/性格/外貌等，生成结构化 profile；
 * - SSE 事件：step/log/source/image/warning/done/error（供前端实时展示）。
 */

export type MaterialStepId = 'search' | 'browse' | 'profile' | 'download' | 'finish';
export const MATERIAL_STEP_TITLES: Record<MaterialStepId, string> = {
  search: '搜索素材来源',
  browse: '打开来源页面',
  profile: '提取角色设定',
  download: '下载并筛选图片',
  finish: '写入素材包',
};

export interface MaterialStep {
  id: MaterialStepId;
  title: string;
  status: 'pending' | 'running' | 'done' | 'error';
  detail?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface MaterialImage {
  file: string;
  /** 原始外链 URL */
  url: string;
  source: string;
  width: number;
  height: number;
  sha1: string;
  bytes: number;
  mime: string;
}

export interface MaterialSourceStat {
  id: string;
  label: string;
  status: 'hit' | 'warning' | 'skipped';
  candidateCount: number;
  imageCount: number;
  detail?: string;
  url?: string;
}

export interface MaterialProfileField {
  label: string;
  value: string;
}

export interface MaterialProfile {
  name: string;
  game: string;
  summary: string;
  height?: string;
  age?: string;
  birthday?: string;
  hair?: string;
  eyes?: string;
  outfit?: string;
  weapon?: string;
  personality?: string;
  appearance?: string;
  cv?: string;
  affiliation?: string;
  fields: MaterialProfileField[];
  textChars: number;
}

export interface MaterialPack {
  id: string;
  game: string;
  character: string;
  createdAt: number;
  profile: MaterialProfile;
  sources: AgentSource[];
  sourceStats: MaterialSourceStat[];
  images: MaterialImage[];
  warnings: string[];
  stats: {
    candidateCount: number;
    downloaded: number;
    usable: number;
    profileChars: number;
    sourceHit: number;
    sourceTotal: number;
    elapsedMs: number;
  };
  profileMd: string;
}

export type MaterialEvent =
  | { type: 'step'; step: MaterialStep }
  | { type: 'log'; text: string; at: number }
  | { type: 'source'; source: AgentSource; stat: MaterialSourceStat }
  | { type: 'image'; image: MaterialImage; index: number; total: number }
  | { type: 'warning'; message: string }
  | { type: 'done'; material: MaterialPack }
  | { type: 'error'; message: string };

export class MaterialError extends Error {
  readonly httpStatus: number;
  constructor(message: string, httpStatus = 400) {
    super(message);
    this.name = 'MaterialError';
    this.httpStatus = httpStatus;
  }
}

export interface CollectMaterialInput {
  game: string;
  character: string;
  maxImages?: number;
  includeSettings?: boolean;
  sources?: string[];
}

interface ImageCandidate {
  url: string;
  thumbUrl?: string;
  source: string;
  pageUrl?: string;
}

const SOURCE_LABELS: Record<string, string> = {
  moegirl: '萌娘百科',
  gfwiki: 'GFWiki',
  baidu: '百度百科',
  official: '官网/角色介绍',
  'bing-images': 'Bing 图片搜索',
  fixture: '本地 fixture',
  'bad-source': '模拟坏来源',
};

const DEFAULT_SOURCES = ['moegirl', 'gfwiki', 'baidu', 'official', 'bing-images'];
const IMAGE_URL_SKIP = /(logo|icon|favicon|qrcode|qr_|二维码|banner|sprite|missionselect|activity|loading|blank|pixel)/i;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function asSource(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/* ------------------------------------------------------------------ 路径与 manifest */

function materialDirOf(game: string, character: string): string {
  return path.join(MATERIALS_DIR, safeName(game || 'unknown-game'), safeName(character || 'unknown-character'));
}

function readManifest(dir: string): MaterialPack | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as MaterialPack;
    return parsed && typeof parsed === 'object' && typeof parsed.id === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function scanManifests(): Array<{ dir: string; pack: MaterialPack }> {
  ensureBrowserDirs();
  const out: Array<{ dir: string; pack: MaterialPack }> = [];
  let games: fs.Dirent[] = [];
  try {
    games = fs.readdirSync(MATERIALS_DIR, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const game of games) {
    if (!game.isDirectory()) continue;
    const gameDir = path.join(MATERIALS_DIR, game.name);
    let chars: fs.Dirent[] = [];
    try {
      chars = fs.readdirSync(gameDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const character of chars) {
      if (!character.isDirectory()) continue;
      const dir = path.join(gameDir, character.name);
      const pack = readManifest(dir);
      if (pack) out.push({ dir, pack });
    }
  }
  return out.sort((a, b) => b.pack.createdAt - a.pack.createdAt);
}

export function listMaterials(limit = 30): Array<{
  id: string;
  game: string;
  character: string;
  createdAt: number;
  imageCount: number;
  usable: number;
  profileSummary: string;
  sourceCount: number;
}> {
  return scanManifests()
    .slice(0, Math.max(1, Math.min(100, limit)))
    .map(({ pack }) => ({
      id: pack.id,
      game: pack.game,
      character: pack.character,
      createdAt: pack.createdAt,
      imageCount: pack.images.length,
      usable: pack.stats?.usable ?? pack.images.length,
      profileSummary: pack.profile?.summary ?? '',
      sourceCount: pack.sources?.length ?? 0,
    }));
}

function findMaterialDir(id: string): { dir: string; pack: MaterialPack } | null {
  const found = scanManifests().find((item) => item.pack.id === id);
  return found ?? null;
}

export function getMaterial(id: string): MaterialPack | null {
  return findMaterialDir(id)?.pack ?? null;
}

export function deleteMaterial(id: string): boolean {
  const found = findMaterialDir(id);
  if (!found) return false;
  try {
    fs.rmSync(found.dir, { recursive: true, force: true });
    try {
      const parent = path.dirname(found.dir);
      if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
    } catch {
      /* ignore */
    }
    return true;
  } catch {
    return false;
  }
}

/** 素材包文件对外 URL */
export function materialFileUrl(id: string, file: string): string {
  return `/api/agent/materials/${encodeURIComponent(id)}/file/${encodeURIComponent(file)}`;
}

/** 安全读取素材包文件（GET /api/agent/materials/:id/file/:name） */
export function resolveMaterialFile(id: string, name: string): string | null {
  if (!name || name !== safeName(name)) return null;
  if (name !== path.basename(name)) return null;
  const ext = path.extname(name).slice(1).toLowerCase();
  if (!['png', 'jpg', 'jpeg', 'webp', 'md'].includes(ext)) return null;
  const found = findMaterialDir(id);
  if (!found) return null;
  const target = resolveInside(found.dir, name);
  if (!target) return null;
  try {
    return fs.statSync(target).isFile() ? target : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ 图片尺寸 / 嗅探 */

export function sniffMaterialImage(buffer: Buffer): { ext: 'png' | 'jpg' | 'webp'; mime: string } | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

/** 解析图片宽高（png/jpeg/webp），无法解析返回 null */
export function imageSizeOf(buffer: Buffer): { width: number; height: number } | null {
  try {
    if (buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50) {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = buffer[offset + 1];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        const length = buffer.readUInt16BE(offset + 2);
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
        }
        offset += 2 + Math.max(2, length);
      }
      return null;
    }
    if (buffer.length >= 30 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
      const fourCC = buffer.toString('ascii', 12, 16);
      if (fourCC === 'VP8X') {
        return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
      }
      if (fourCC === 'VP8 ') {
        const start = buffer.indexOf(Buffer.from([0x9d, 0x01, 0x2a]));
        if (start >= 0 && start + 7 < buffer.length) {
          return { width: buffer.readUInt16LE(start + 3) & 0x3fff, height: buffer.readUInt16LE(start + 5) & 0x3fff };
        }
      }
      if (fourCC === 'VP8L' && buffer.length >= 25) {
        const bits = buffer.readUInt32LE(21);
        return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
      }
    }
  } catch {
    /* 损坏图片 */
  }
  return null;
}

/* ------------------------------------------------------------------ 来源收集 */

interface SourceCollectResult {
  id: string;
  text: string;
  title?: string;
  url?: string;
  candidates: ImageCandidate[];
  stat: MaterialSourceStat;
}

function candidate(name: string, url: string, source: string, pageUrl?: string, thumbUrl?: string): ImageCandidate | null {
  const trimmed = (url || '').trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  if (IMAGE_URL_SKIP.test(trimmed)) return null;
  return { url: trimmed, source, pageUrl, ...(thumbUrl ? { thumbUrl } : {}) };
}

async function collectMoegirl(game: string, character: string): Promise<SourceCollectResult> {
  const sources = await moegirlSearch(`${game} ${character}`, { limit: 6 });
  const characterName = character.replace(/\s+/g, '');
  const page =
    sources.find((item) => item.title.includes(characterName)) ??
    sources.find((item) => item.title.includes(game)) ??
    sources[0];
  if (!page) throw new Error('萌娘百科没有搜索到角色页');
  const content = await moegirlPage(page.title, page.url, { maxChars: 60_000, imageLimit: 60 });
  const candidates = content.images
    .map((url) => candidate(page.title, url, 'moegirl', page.url))
    .filter((item): item is ImageCandidate => Boolean(item));
  return {
    id: 'moegirl',
    text: content.text,
    title: page.title,
    url: page.url,
    candidates,
    stat: {
      id: 'moegirl',
      label: SOURCE_LABELS.moegirl,
      status: 'hit',
      candidateCount: candidates.length,
      imageCount: 0,
      url: page.url,
      detail: `角色页「${page.title}」：正文 ${content.text.length} 字 / 图片候选 ${candidates.length}`,
    },
  };
}

async function collectGfwiki(character: string): Promise<SourceCollectResult> {
  const data = await fetchJson<{ query?: { search?: Array<{ title?: string }> } }>(
    `https://www.gfwiki.org/api.php?action=query&list=search&srsearch=${encodeURIComponent(character)}&srlimit=8&format=json&formatversion=2`,
    { timeoutMs: 20_000 },
  );
  const titles = (data.query?.search ?? []).map((item) => item.title ?? '').filter(Boolean);
  const characterKey = character.replace(/\s+/g, '');
  const title =
    titles.find((item) => item === characterKey) ??
    titles.find((item) => item.startsWith(characterKey) && !item.includes('/')) ??
    titles.find((item) => item.includes(characterKey)) ??
    titles[0];
  if (!title) throw new Error('GFWiki 没有搜索到角色页');
  const pageUrl = `https://www.gfwiki.org/w/${encodeURIComponent(title.replace(/\s+/g, '_'))}`;
  const fetched = await fetchText(pageUrl, { timeoutMs: 25_000 });
  const text = htmlToText(fetched.text, 120_000);
  const images = extractHtmlImages(fetched.text, fetched.finalUrl || pageUrl, 60);
  const candidates = images
    .filter((url) => !/\/images\/wiki\//.test(url))
    .map((url) => candidate(title, url, 'gfwiki', pageUrl))
    .filter((item): item is ImageCandidate => Boolean(item));
  return {
    id: 'gfwiki',
    text,
    title,
    url: pageUrl,
    candidates,
    stat: {
      id: 'gfwiki',
      label: SOURCE_LABELS.gfwiki,
      status: 'hit',
      candidateCount: candidates.length,
      imageCount: 0,
      url: pageUrl,
      detail: `页面「${title}」：正文 ${text.length} 字 / 图片候选 ${candidates.length}`,
    },
  };
}

async function collectBaidu(character: string): Promise<SourceCollectResult> {
  const pageUrl = `https://baike.baidu.com/item/${encodeURIComponent(character)}`;
  const fetched = await fetchText(pageUrl, { timeoutMs: 20_000 });
  const text = htmlToText(fetched.text, 120_000);
  const images = extractHtmlImages(fetched.text, fetched.finalUrl || pageUrl, 40);
  const candidates = images
    .map((url) => candidate(character, url, 'baidu', pageUrl))
    .filter((item): item is ImageCandidate => Boolean(item));
  return {
    id: 'baidu',
    text,
    title: extractHtmlTitle(fetched.text),
    url: fetched.finalUrl || pageUrl,
    candidates,
    stat: {
      id: 'baidu',
      label: SOURCE_LABELS.baidu,
      status: 'hit',
      candidateCount: candidates.length,
      imageCount: 0,
      url: fetched.finalUrl || pageUrl,
      detail: `正文 ${text.length} 字 / 图片候选 ${candidates.length}`,
    },
  };
}

async function collectOfficial(game: string, character: string): Promise<SourceCollectResult> {
  const sources = await searchSources({
    engine: 'bing',
    query: `${game} ${character} 官网 角色介绍`,
    terms: [game, character],
    maxSources: 8,
  });
  const page =
    sources.find((source) => !/moegirl|wikipedia|fandom|baike|gfwiki|wiki/i.test(source.url)) ??
    sources[0];
  if (!page) throw new Error('没有找到官网/角色介绍页');
  const fetched = await fetchText(page.url, { timeoutMs: 20_000 });
  const text = htmlToText(fetched.text, 120_000);
  const images = extractHtmlImages(fetched.text, fetched.finalUrl || page.url, 40);
  const candidates = images
    .map((url) => candidate(page.title, url, 'official', page.url))
    .filter((item): item is ImageCandidate => Boolean(item));
  return {
    id: 'official',
    text,
    title: page.title,
    url: fetched.finalUrl || page.url,
    candidates,
    stat: {
      id: 'official',
      label: SOURCE_LABELS.official,
      status: 'hit',
      candidateCount: candidates.length,
      imageCount: 0,
      url: fetched.finalUrl || page.url,
      detail: `页面「${page.title}」：正文 ${text.length} 字 / 图片候选 ${candidates.length}`,
    },
  };
}

/** 解析 Bing 图片搜索 HTML 里的 `m="{...murl/turl...}"` 元数据 */
export function parseBingImageHtml(html: string): Array<{ url: string; thumbUrl?: string; pageUrl?: string }> {
  const out: Array<{ url: string; thumbUrl?: string; pageUrl?: string }> = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/\bm="([^"]+)"/g)) {
    let raw = match[1]
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&')
      .replace(/&#39;/g, "'")
      .replace(/\\u002f/gi, '/');
    try {
      const meta = JSON.parse(raw) as { murl?: string; turl?: string; purl?: string };
      const url = (meta.murl || '').trim();
      if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url);
      out.push({
        url,
        ...(meta.turl && /^https?:\/\//i.test(meta.turl) ? { thumbUrl: meta.turl } : {}),
        ...(meta.purl && /^https?:\/\//i.test(meta.purl) ? { pageUrl: meta.purl } : {}),
      });
    } catch {
      /* 单条元数据损坏忽略 */
    }
  }
  return out;
}

async function collectBingImages(game: string, character: string): Promise<SourceCollectResult> {
  const queries = [
    `${game} ${character} 立绘`,
    `${game} ${character} 插画`,
    `${game} ${character} 官图 设定`,
    `${character} 官方 立绘 壁纸`,
  ];
  const candidates: ImageCandidate[] = [];
  const seen = new Set<string>();
  const warnings: string[] = [];
  for (const query of queries) {
    try {
      const url = `https://www.bing.com/images/search?q=${encodeURIComponent(query)}&first=1&count=35&form=HDRSC2`;
      const fetched = await fetchText(url, { timeoutMs: 20_000 });
      for (const item of parseBingImageHtml(fetched.text)) {
        if (seen.has(item.url)) continue;
        seen.add(item.url);
        const cand = candidate(character, item.url, 'bing-images', item.pageUrl, item.thumbUrl);
        if (cand) candidates.push(cand);
      }
    } catch (err) {
      warnings.push(`Bing 图片「${query}」失败：${errorMessage(err).slice(0, 100)}`);
    }
  }
  if (!candidates.length) throw new Error(warnings[0] ?? 'Bing 图片搜索没有解析到图片');
  return {
    id: 'bing-images',
    text: '',
    title: 'Bing 图片搜索',
    url: `https://www.bing.com/images/search?q=${encodeURIComponent(`${game} ${character}`)}`,
    candidates,
    stat: {
      id: 'bing-images',
      label: SOURCE_LABELS['bing-images'],
      status: 'hit',
      candidateCount: candidates.length,
      imageCount: 0,
      detail: `${queries.length} 组查询 / 图片候选 ${candidates.length}${warnings.length ? ` / ${warnings.length} 组失败` : ''}`,
      url: `https://www.bing.com/images/search?q=${encodeURIComponent(`${game} ${character}`)}`,
    },
  };
}

async function collectFixture(game: string, character: string): Promise<SourceCollectResult> {
  const base = fixtureBaseUrl();
  const res = await fetch(`${base}/api/search?q=${encodeURIComponent(`${game} ${character}`)}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`fixture 返回 HTTP ${res.status}`);
  const data = (await res.json()) as { sources?: Array<{ title?: string; url?: string }> };
  const page = data.sources?.[0];
  if (!page?.url) throw new Error('fixture 没有返回来源');
  const fetched = await fetchText(page.url, { timeoutMs: 8000 });
  const text = htmlToText(fetched.text, 60_000);
  const images = extractHtmlImages(fetched.text, fetched.finalUrl || page.url, 20);
  const candidates = images
    .map((url) => candidate(page.title ?? character, url, 'fixture', page.url))
    .filter((item): item is ImageCandidate => Boolean(item));
  return {
    id: 'fixture',
    text,
    title: page.title,
    url: page.url,
    candidates,
    stat: {
      id: 'fixture',
      label: SOURCE_LABELS.fixture,
      status: 'hit',
      candidateCount: candidates.length,
      imageCount: 0,
      url: page.url,
      detail: `页面「${page.title ?? 'fixture'}」：正文 ${text.length} 字 / 图片候选 ${candidates.length}`,
    },
  };
}

/* ------------------------------------------------------------------ 设定提取 */

function grab(regex: RegExp, text: string): string | undefined {
  const match = regex.exec(text);
  const value = match?.[1] ?? match?.[2];
  return value ? value.replace(/\s+/g, ' ').trim().slice(0, 160) : undefined;
}

const NAV_VALUE =
  /^(分类|目录|导航|首页|编辑|模板|讨论|登录|跳转|展开|收起|参考文献|外部链接|正文|历史|语音|画廊|\d+)$/;

function cleanFieldValue(value: string | undefined, label: string, keyword?: RegExp): string | undefined {
  if (!value) return undefined;
  const trimmed = value.replace(/\s+/g, ' ').replace(/^[，,。；;、:：\s]+|[，,。；;、:：\s]+$/g, '').trim();
  if (trimmed.length < 2 || trimmed.length > 120) return undefined;
  if (NAV_VALUE.test(trimmed)) return undefined;
  if (/^[的地得了在是与和及]/.test(trimmed)) return undefined;
  if (keyword && !keyword.test(trimmed)) return undefined;
  if (label === '声优' && !/^[\u4e00-\u9fff·A-Za-z0-9 ]{2,30}$/.test(trimmed)) return undefined;
  return trimmed;
}

function buildMaterialSummary(game: string, character: string, text: string): string {
  const flat = (text || '')
    .replace(/={2,}/g, ' ')
    .replace(/\[[^\]]{0,40}\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return `${game} 的 ${character}：素材包已收集资料，但暂未解析到摘要。`;
  const sentences = flat
    .split(/(?<=[。！？!?])/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 8 && sentence.length <= 260);
  const scored = sentences.map((sentence, index) => {
    let score = 0;
    if (index < 4) score += 2;
    if (sentence.includes(character)) score += 3;
    if (sentence.includes(game)) score += 2;
    if (/(外观|形象|发色|发型|瞳色|服装|服饰|军装|制服|外套|连衣裙)/.test(sentence)) score += 6;
    if (/(性格|个性|沉稳|内敛|开朗|冷静|温柔|认真)/.test(sentence)) score += 4;
    if (/(官方设定|角色设定|外观设定|角色简介|人形|战术人形)/.test(sentence)) score += 5;
    if (sentence.includes(character) && /(是|为).*(游戏|作品|角色|人形)/.test(sentence)) score += 8;
    if (/(泳装|皮肤|夏季|同人|玩家|指挥官|微博|大奈子|黑丝|高跟鞋|活动)/.test(sentence)) score -= 12;
    if (/(历史原型|口径|毫米|研制|设计定型|部队试用|班用枪族|世界完全枪械手册|以下摘自|背景资料|跳转|画师|设定集|创作灵感|配色)/.test(sentence)) score -= 8;
    if (/^[=：:，,。；;\s]+$/.test(sentence)) score -= 10;
    return { sentence, index, score };
  });
  const definition = sentences.find(
    (sentence) =>
      sentence.includes(character) &&
      /(是|为).*(游戏|作品|角色|人形)/.test(sentence) &&
      !/(背景资料|枪械相关|以下摘自)/.test(sentence),
  );
  const chosen = [...scored]
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .filter((item) => item.score > 0 && item.sentence !== definition)
    .slice(0, 2)
    .sort((a, b) => a.index - b.index);
  const pieces = [...(definition ? [definition] : []), ...chosen.map((item) => item.sentence)];
  const summary = (pieces.length ? pieces.join('') : sentences.slice(0, 2).join('')).slice(0, 360);
  return summary || `${game} 的 ${character}：素材包已收集 ${text.length} 字资料。`;
}

export function extractMaterialProfile(game: string, character: string, texts: string[]): MaterialProfile {
  const merged = texts.join('\n').replace(/\r\n?/g, '\n');
  const height = cleanFieldValue(grab(/身高[：:\s]*([0-9]{2,3}\s*(?:cm|CM|厘米)?)/, merged), '身高', /\d/);
  const age = cleanFieldValue(grab(/年龄[：:\s]*([0-9]{1,3}\s*岁?)/, merged) ?? grab(/([0-9]{1,3})\s*岁/, merged), '年龄', /\d/);
  const birthday = cleanFieldValue(grab(/生日[：:\s]*([0-9]{1,2}\s*月\s*[0-9]{1,2}\s*日)/, merged), '生日', /\d/);
  const hair = cleanFieldValue(
    grab(/(?:发色|头发)[：:\s]*([^\n。；;]{2,40})/, merged) ??
      grab(/([白黑银金棕蓝红粉紫灰][色]?\s*(?:长发|短发|中长发|双马尾|马尾|卷发|直发))/, merged),
    '发色/发型',
    /(发|发色|长发|短发|马尾|卷发)/,
  );
  const eyes = cleanFieldValue(grab(/(?:瞳色|瞳孔|眼睛)[：:\s]*([^\n。；;]{2,40})/, merged), '瞳色', /(瞳|眼|色)/);
  const outfit = cleanFieldValue(
    grab(/(?:服装|服饰|穿着)[：:\s]*([^\n。；;]{2,100})/, merged) ??
      grab(/([^\n。；;]{0,24}(?:军装|制服|连衣裙|水手服|旗袍|女仆装|礼服|作战服|外套)[^\n。；;]{0,40})/, merged),
    '服装',
    /(军装|制服|连衣裙|水手服|旗袍|女仆装|礼服|作战服|外套|服装|裙)/,
  );
  const weapon = cleanFieldValue(
    grab(/(?:武器|枪械|装备)[：:\s]*([^\n。；;]{2,80})/, merged) ??
      grab(/([^\n。；;]{0,24}(?:95式|QBZ-?95|步枪|狙击枪|手枪|机枪|冲锋枪)[^\n。；;]{0,30})/i, merged),
    '武器',
    /(枪|炮|刀|剑|弓|式|武器)/i,
  );
  const personality = cleanFieldValue(grab(/(?:性格|个性)[：:\s]*([^\n。；;]{2,120})/, merged), '性格', /(性格|个性|沉稳|内敛|开朗|冷静|温柔|认真|活泼)/);
  const appearance = cleanFieldValue(grab(/(?:外貌|外观|形象)[：:\s]*([^\n。；;]{2,160})/, merged), '外貌', /(外貌|外观|形象|发|瞳|服装|身高)/);
  const cv = cleanFieldValue(grab(/(?:CV|声优|配音)[：:\s]*([^\n。；;]{2,40})/, merged), '声优');
  const affiliation = cleanFieldValue(
    grab(/(?:所属|阵营|部队)[：:\s]*([^\n。；;]{2,60})/, merged),
    '所属',
    /(部队|阵营|所属|格里芬|小队|公司|集团|军|组织)/,
  );

  const fields: MaterialProfileField[] = [];
  const push = (label: string, value?: string): void => {
    if (value) fields.push({ label, value });
  };
  push('身高', height);
  push('年龄', age);
  push('生日', birthday);
  push('发色/发型', hair);
  push('瞳色', eyes);
  push('服装', outfit);
  push('武器', weapon);
  push('性格', personality);
  push('外貌', appearance);
  push('声优', cv);
  push('所属', affiliation);

  const excerpt = extractPromptExcerpt(merged, 1800);
  const summary =
    buildMaterialSummary(game, character, merged) ||
    `${game} 的 ${character}：素材包已收集 ${texts.filter(Boolean).length} 个来源，暂未解析到结构化设定。`;
  return {
    name: character,
    game,
    summary,
    ...(height ? { height } : {}),
    ...(age ? { age } : {}),
    ...(birthday ? { birthday } : {}),
    ...(hair ? { hair } : {}),
    ...(eyes ? { eyes } : {}),
    ...(outfit ? { outfit } : {}),
    ...(weapon ? { weapon } : {}),
    ...(personality ? { personality } : {}),
    ...(appearance ? { appearance } : {}),
    ...(cv ? { cv } : {}),
    ...(affiliation ? { affiliation } : {}),
    fields,
    textChars: merged.length,
  };
}

/** 给 Agent 提示词用的素材包设定摘要（≤600 字） */
export function materialProfilePromptText(profile: MaterialProfile): string {
  const parts: string[] = [];
  if (profile.game) parts.push(`游戏：${profile.game}`);
  if (profile.name) parts.push(`角色：${profile.name}`);
  for (const field of profile.fields) {
    if (['性格', '外貌'].includes(field.label)) continue;
    parts.push(`${field.label}：${field.value}`);
  }
  if (profile.appearance) parts.push(`外貌：${profile.appearance}`);
  if (profile.personality) parts.push(`性格：${profile.personality}`);
  if (profile.summary) parts.push(`设定摘要：${profile.summary}`);
  const text = parts.join('；');
  return text.slice(0, 600);
}

export function materialProfileMarkdown(pack: MaterialPack): string {
  const lines: string[] = [];
  lines.push(`# ${pack.game} · ${pack.character} 角色素材包`, '');
  lines.push(`> 采集时间：${new Date(pack.createdAt).toLocaleString('zh-CN')} · 素材包 id：\`${pack.id}\``);
  lines.push(`> 图片：${pack.images.length} 张（候选 ${pack.stats.candidateCount}） · 文本 ${pack.profile.textChars} 字 · 来源 ${pack.sources.length} 个`, '');
  lines.push('## 设定摘要', '', pack.profile.summary || '（未提取到摘要）', '');
  const fieldRows = pack.profile.fields;
  if (fieldRows.length) {
    lines.push('## 结构化设定', '', '| 字段 | 内容 |', '| --- | --- |');
    for (const field of fieldRows) lines.push(`| ${field.label} | ${field.value.replace(/\|/g, '\\|')} |`);
    lines.push('');
  }
  lines.push('## 来源', '');
  for (const source of pack.sources) lines.push(`- [${source.title}](${source.url})${source.site ? ` · ${source.site}` : ''}`);
  lines.push('', '## 来源统计', '', '| 来源 | 状态 | 候选图 | 采用图 | 说明 |', '| --- | --- | --- | --- | --- |');
  for (const stat of pack.sourceStats) {
    lines.push(`| ${stat.label} | ${stat.status} | ${stat.candidateCount} | ${stat.imageCount} | ${(stat.detail ?? '').replace(/\|/g, '\\|')} |`);
  }
  lines.push('', '## 图片清单', '', '| 文件 | 尺寸 | 来源 | sha1 |', '| --- | --- | --- | --- |');
  for (const image of pack.images) {
    lines.push(`| ${image.file} | ${image.width}×${image.height} | ${image.source} | ${image.sha1.slice(0, 12)} |`);
  }
  if (pack.warnings.length) {
    lines.push('', '## Warnings', '');
    for (const warning of pack.warnings) lines.push(`- ${warning}`);
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ 图片下载 */

async function fetchImage(url: string, referer?: string): Promise<Buffer> {
  // 外链里可能带中文/非 ASCII 字符：统一 new URL 规范化，避免 undici 的 ByteString/header 报错
  const safeUrl = new URL(url).toString();
  let safeReferer: string | undefined;
  if (referer) {
    try {
      safeReferer = new URL(referer).toString();
    } catch {
      safeReferer = undefined;
    }
  }
  const res = await fetch(safeUrl, {
    redirect: 'follow',
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8,*/*;q=0.5',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
      ...(safeReferer ? { Referer: safeReferer } : {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const contentLength = Number(res.headers.get('content-length') ?? 0);
  if (contentLength > 12 * 1024 * 1024) throw new Error(`图片过大（${(contentLength / 1024 / 1024).toFixed(1)}MB）`);
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > 12 * 1024 * 1024) throw new Error('图片超过 12MB');
  return buffer;
}

interface DownloadStats {
  attempted: number;
  failures: string[];
  bySource: Map<string, number>;
}

/** 并发 4 下载候选图：宽高≥400、≤12MB、sha1 去重、过滤 logo/图标 */
async function downloadMaterialImages(
  candidates: ImageCandidate[],
  dir: string,
  maxImages: number,
  onImage: (image: MaterialImage, index: number) => void,
  onLog: (text: string) => void,
): Promise<{ images: MaterialImage[]; stats: DownloadStats }> {
  const images: MaterialImage[] = [];
  const shaSeen = new Set<string>();
  const urlSeen = new Set<string>();
  const stats: DownloadStats = { attempted: 0, failures: [], bySource: new Map() };
  const queue = candidates.filter((item) => {
    if (!item.url || urlSeen.has(item.url)) return false;
    urlSeen.add(item.url);
    return true;
  });
  let cursor = 0;
  const maxAttempts = Math.max(maxImages * 4, 40);
  const worker = async (): Promise<void> => {
    while (cursor < queue.length && images.length < maxImages && stats.attempted < maxAttempts) {
      const item = queue[cursor];
      cursor += 1;
      if (!item) break;
      stats.attempted += 1;
      try {
        let buffer: Buffer;
        try {
          buffer = await fetchImage(item.url, item.pageUrl);
        } catch (err) {
          if (!item.thumbUrl) throw err;
          buffer = await fetchImage(item.thumbUrl, item.pageUrl);
        }
        const sniff = sniffMaterialImage(buffer);
        if (!sniff) throw new Error('不是 png/jpg/webp');
        const size = imageSizeOf(buffer);
        if (!size) throw new Error('无法解析图片尺寸');
        if (size.width < 400 || size.height < 400) throw new Error(`尺寸过小（${size.width}×${size.height}）`);
        const sha1 = crypto.createHash('sha1').update(buffer).digest('hex');
        if (shaSeen.has(sha1)) throw new Error('重复图片（sha1）');
        shaSeen.add(sha1);
        if (images.length >= maxImages) break;
        const file = `img_${sha1.slice(0, 12)}.${sniff.ext}`;
        fs.writeFileSync(path.join(dir, file), buffer);
        const image: MaterialImage = {
          file,
          url: item.url,
          source: item.source,
          width: size.width,
          height: size.height,
          sha1,
          bytes: buffer.length,
          mime: sniff.mime,
        };
        images.push(image);
        stats.bySource.set(item.source, (stats.bySource.get(item.source) ?? 0) + 1);
        onImage(image, images.length);
        if (images.length % 5 === 0) onLog(`已下载并筛选 ${images.length} 张可用图片（候选尝试 ${stats.attempted}）`);
      } catch (err) {
        if (stats.failures.length < 30) stats.failures.push(`${item.source}: ${errorMessage(err).slice(0, 100)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, () => worker()));
  return { images: images.slice(0, maxImages), stats };
}

/* ------------------------------------------------------------------ 主流程 */

export async function collectMaterial(
  input: CollectMaterialInput,
  emit: (event: MaterialEvent) => void = () => {},
): Promise<MaterialPack> {
  ensureBrowserDirs();
  const game = asSource(input.game).slice(0, 80);
  const character = asSource(input.character).slice(0, 80);
  if (!game || !character) throw new MaterialError('game 和 character 必填', 400);
  const maxImages = clampInt(input.maxImages, 30, 1, 60);
  const includeSettings = input.includeSettings !== false;
  const requested = Array.isArray(input.sources) && input.sources.length
    ? input.sources.map((item) => asSource(item)).filter(Boolean)
    : DEFAULT_SOURCES.slice();
  const startedAt = now();
  const steps: MaterialStep[] = (Object.keys(MATERIAL_STEP_TITLES) as MaterialStepId[]).map((id) => ({
    id,
    title: MATERIAL_STEP_TITLES[id],
    status: 'pending' as const,
  }));
  const setStep = (id: MaterialStepId, status: MaterialStep['status'], detail?: string): void => {
    const step = steps.find((item) => item.id === id);
    if (!step) return;
    step.status = status;
    if (detail !== undefined) step.detail = detail.slice(0, 600);
    if (status === 'running') step.startedAt = step.startedAt ?? now();
    if (status === 'done' || status === 'error') step.endedAt = now();
    emit({ type: 'step', step: { ...step } });
  };
  const log = (text: string): void => emit({ type: 'log', text, at: now() });
  const warnings: string[] = [];
  const warn = (message: string): void => {
    if (warnings.length < 40) warnings.push(message);
    emit({ type: 'warning', message });
  };
  const sources: AgentSource[] = [];
  const candidates: ImageCandidate[] = [];
  const texts: string[] = [];
  const stats: MaterialSourceStat[] = [];

  try {
    setStep('search', 'running');
    const collectors: Record<string, () => Promise<SourceCollectResult>> = {
      moegirl: () => collectMoegirl(game, character),
      gfwiki: () => collectGfwiki(character),
      baidu: () => collectBaidu(character),
      official: () => collectOfficial(game, character),
      'bing-images': () => collectBingImages(game, character),
      fixture: () => collectFixture(game, character),
    };
    setStep('browse', 'running');
    for (const id of requested) {
      if (id === 'bad-source') {
        const stat: MaterialSourceStat = {
          id,
          label: SOURCE_LABELS[id] ?? id,
          status: 'warning',
          candidateCount: 0,
          imageCount: 0,
          detail: '模拟坏来源：连接失败（测试用）',
        };
        stats.push(stat);
        warn(`来源「${SOURCE_LABELS[id] ?? id}」失败：模拟连接失败（测试用）`);
        continue;
      }
      const collector = collectors[id];
      if (!collector) {
        stats.push({ id, label: id, status: 'warning', candidateCount: 0, imageCount: 0, detail: '未知来源，已跳过' });
        warn(`未知素材来源「${id}」，已跳过`);
        continue;
      }
      try {
        const result = await collector();
        sources.push({ title: result.title || result.stat.label, url: result.url || '', site: result.url ? new URL(result.url).hostname : undefined });
        if (result.text.trim()) texts.push(`【${result.stat.label}】\n${result.text.trim()}`);
        candidates.push(...result.candidates);
        stats.push(result.stat);
        emit({ type: 'source', source: sources[sources.length - 1]!, stat: result.stat });
        log(`来源命中：${result.stat.label} · ${result.stat.detail ?? ''}`);
      } catch (err) {
        const message = `${SOURCE_LABELS[id] ?? id} 失败：${errorMessage(err).slice(0, 160)}`;
        stats.push({
          id,
          label: SOURCE_LABELS[id] ?? id,
          status: 'warning',
          candidateCount: 0,
          imageCount: 0,
          detail: errorMessage(err).slice(0, 240),
        });
        warn(message);
      }
    }
    setStep(
      'search',
      'done',
      `${sources.length}/${requested.length} 个来源可用 · 图片候选 ${candidates.length} · 正文 ${texts.join('').length} 字`,
    );
    setStep('browse', 'done', `已打开/读取 ${sources.length} 个来源页面`);
    if (!sources.length) throw new MaterialError('所有素材来源都失败了，请检查网络或换一个来源', 502);

    setStep('profile', 'running');
    const profile = includeSettings
      ? extractMaterialProfile(game, character, texts)
      : extractMaterialProfile(game, character, []);
    setStep('profile', 'done', `设定 ${profile.textChars} 字 · 字段 ${profile.fields.length} 个 · 摘要 ${profile.summary.length} 字`);

    setStep('download', 'running');
    const dir = materialDirOf(game, character);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const { images, stats: downloadStats } = await downloadMaterialImages(
      candidates,
      dir,
      maxImages,
      (image, index) => emit({ type: 'image', image, index, total: maxImages }),
      log,
    );
    for (const warning of downloadStats.failures.slice(0, 10)) warn(`图片未采用：${warning}`);
    for (const stat of stats) {
      stat.imageCount = downloadStats.bySource.get(stat.id) ?? 0;
    }
    setStep(
      'download',
      'done',
      `下载尝试 ${downloadStats.attempted} 次 · 可用 ${images.length} 张（≥400px、png/jpg/webp、sha1 去重）`,
    );

    setStep('finish', 'running');
    const id = uid('mat');
    const sourceHit = stats.filter((stat) => stat.status === 'hit').length;
    const pack: MaterialPack = {
      id,
      game,
      character,
      createdAt: now(),
      profile,
      sources,
      sourceStats: stats,
      images,
      warnings,
      stats: {
        candidateCount: candidates.length,
        downloaded: downloadStats.attempted,
        usable: images.length,
        profileChars: profile.textChars,
        sourceHit,
        sourceTotal: requested.length,
        elapsedMs: now() - startedAt,
      },
      profileMd: '',
    };
    pack.profileMd = materialProfileMarkdown(pack);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(pack, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, 'profile.md'), pack.profileMd, 'utf8');
    setStep('finish', 'done', `素材包 ${id} 已写入 ${path.relative(PATHS.root, dir)}`);
    emit({ type: 'done', material: pack });
    return pack;
  } catch (err) {
    const message = err instanceof MaterialError ? err.message : errorMessage(err);
    const running = steps.find((step) => step.status === 'running');
    if (running) setStep(running.id, 'error', message);
    emit({ type: 'error', message });
    throw err instanceof MaterialError ? err : new MaterialError(message, 500);
  }
}

/** 素材包中按「清晰度 + 来源优先级」排序的参考图（用于 Agent 生成） */
export function materialRefImages(pack: MaterialPack, limit = 6): Array<{ file: string; url: string; width: number; height: number; source: string; mime: string }> {
  const sourceScore: Record<string, number> = { moegirl: 5, gfwiki: 4, official: 4, baidu: 3, 'bing-images': 3, fixture: 1 };
  return [...pack.images]
    .sort((a, b) => {
      const scoreA = (sourceScore[a.source] ?? 0) * 1_000_000 + a.width * a.height;
      const scoreB = (sourceScore[b.source] ?? 0) * 1_000_000 + b.width * b.height;
      return scoreB - scoreA;
    })
    .slice(0, limit)
    .map((image) => ({
      file: image.file,
      url: materialFileUrl(pack.id, image.file),
      width: image.width,
      height: image.height,
      source: image.source,
      mime: image.mime,
    }));
}

/** 读取素材包图片为 data URL（ComfyUI/SD 参考图） */
export function materialImageDataUrls(pack: MaterialPack, limit = 6): string[] {
  const dir = materialDirOf(pack.game, pack.character);
  const out: string[] = [];
  for (const ref of materialRefImages(pack, limit)) {
    try {
      const buffer = fs.readFileSync(path.join(dir, ref.file));
      out.push(`data:${ref.mime};base64,${buffer.toString('base64')}`);
    } catch {
      /* 文件缺失则跳过 */
    }
  }
  return out;
}

export const MATERIAL_SOURCE_IDS = ['moegirl', 'gfwiki', 'baidu', 'official', 'bing-images', 'fixture', 'bad-source'];
export const MATERIAL_MAX_IMAGES = 60;
