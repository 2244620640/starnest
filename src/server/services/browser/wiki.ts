import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureBrowserDirs, nextRefFileName, REFS_DIR } from './config.ts';
import { BROWSER_UA, cleanPageText } from './cdp.ts';
import { errorMessage } from '../../utils.ts';
import type { AgentSource } from '../../../shared/types.ts';

/**
 * 网页 / wiki 抓取工具：
 * - 通用 HTTP 抓取（CDP 不可用时的降级通道）
 * - HTML → 正文 / 图片候选（正则清洗，不引第三方解析库）
 * - 萌娘百科 MediaWiki API（搜索 / 正文 extracts / 图片 imageinfo）
 * - 参考图下载：校验类型、体积、落盘到 data/browser/refs
 *
 * 所有网络请求都带超时与 UA；调用方传入 AbortSignal 以支持流程取消。
 */

export class AgentWebError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentWebError';
  }
}

/** 网页抓取 UA（部分 wiki 会按 UA 拦截 curl / node 默认 UA） */
const PAGE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0 StarNestAgent/1.0';

const MAX_PAGE_BYTES = 6 * 1024 * 1024;

function timeoutSignal(ms: number): AbortSignal {
  return AbortSignal.timeout(Math.max(1000, ms));
}

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = timeoutSignal(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/* ------------------------------------------------------------------ 通用 HTTP */

export interface FetchedText {
  text: string;
  finalUrl: string;
  contentType: string;
  bytes: number;
}

/**
 * 抓取一个文本页面（HTML / JSON）。失败抛 AgentWebError，信息带地址与原因。
 * 只允许 http(s)，避免 file:// 之类的本地读取。
 */
export async function fetchText(
  url: string,
  opts: { signal?: AbortSignal; timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<FetchedText> {
  if (!/^https?:\/\//i.test(url)) throw new AgentWebError(`不支持的抓取地址：${url.slice(0, 120)}`);
  let res: Response;
  try {
    res = await fetch(url, {
      redirect: 'follow',
      headers: {
        'User-Agent': PAGE_UA,
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
        ...(opts.headers ?? {}),
      },
      signal: combineSignals(opts.signal, opts.timeoutMs ?? 20_000),
    });
  } catch (err) {
    throw new AgentWebError(`无法访问 ${url}：${errorMessage(err)}`);
  }
  if (!res.ok) throw new AgentWebError(`页面返回 HTTP ${res.status}：${url}`);
  const contentLength = Number(res.headers.get('content-length') ?? 0);
  if (contentLength > MAX_PAGE_BYTES) {
    throw new AgentWebError(`页面过大（${(contentLength / 1024 / 1024).toFixed(1)}MB），已跳过：${url}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > MAX_PAGE_BYTES) throw new AgentWebError(`页面过大（${buffer.length} 字节），已跳过：${url}`);
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  const charset = /charset=([\w-]+)/i.exec(contentType)?.[1]?.toLowerCase() ?? 'utf-8';
  let text: string;
  try {
    text = new TextDecoder(charset === 'gb2312' ? 'gbk' : charset).decode(buffer);
  } catch {
    text = buffer.toString('utf8');
  }
  return { text, finalUrl: res.url || url, contentType, bytes: buffer.length };
}

/** 抓 JSON（失败抛 AgentWebError） */
export async function fetchJson<T>(
  url: string,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<T> {
  const fetched = await fetchText(url, {
    ...opts,
    timeoutMs: opts.timeoutMs ?? 20_000,
    headers: { Accept: 'application/json,text/plain;q=0.9,*/*;q=0.8' },
  });
  try {
    return JSON.parse(fetched.text) as T;
  } catch (err) {
    throw new AgentWebError(`接口返回的不是 JSON：${errorMessage(err)}`);
  }
}

/* ------------------------------------------------------------------ HTML 清洗 */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  middot: '·',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  times: '×',
  bull: '•',
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  plusmn: '±',
};

export function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&([a-z][a-z0-9]+);/gi, (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

/** HTML → 可读正文（去脚本/样式/导航噪声，保留段落换行） */
export function htmlToText(html: string, maxChars = 400_000): string {
  let working = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<template\b[\s\S]*?<\/template>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<iframe\b[\s\S]*?<\/iframe>/gi, ' ');
  // 块级元素换行
  working = working.replace(/<\/?(p|div|section|article|header|footer|li|ul|ol|tr|table|h[1-6]|blockquote|pre|dd|dt)\b[^>]*>/gi, '\n');
  working = working.replace(/<br\s*\/?>/gi, '\n');
  working = working.replace(/<[^>]+>/g, ' ');
  return cleanPageText(decodeHtmlEntities(working)).slice(0, maxChars);
}

/** 从 HTML 里取标题（<title> / og:title） */
export function extractHtmlTitle(html: string): string {
  const og = /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(html);
  if (og) return decodeHtmlEntities(og[1]).trim().slice(0, 200);
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return title ? decodeHtmlEntities(title[1]).trim().slice(0, 200) : '';
}

export interface HtmlPageInfo {
  title: string;
  text: string;
  images: string[];
}

/** 从 HTML 里提取图片候选（img src/data-src/srcset + og:image），过滤 data:/svg/小图标 */
export function extractHtmlImages(html: string, baseUrl: string, max = 40): string[] {
  const rawCandidates: string[] = [];
  const ogMatches = html.matchAll(
    /<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/gi,
  );
  for (const match of ogMatches) rawCandidates.push(match[1]);
  const imgMatches = html.matchAll(/<img\b[^>]*>/gi);
  for (const match of imgMatches) {
    const tag = match[0];
    const attr = (name: string): string => {
      const m = new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tag);
      return m ? decodeHtmlEntities(m[1]) : '';
    };
    const srcset = attr('srcset') || attr('data-srcset');
    if (srcset) {
      const first = srcset.split(',')[0]?.trim().split(/\s+/)[0];
      if (first) rawCandidates.push(first);
    }
    const src = attr('src') || attr('data-src') || attr('data-original') || attr('data-lazy-src');
    if (src) rawCandidates.push(src);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawCandidates) {
    if (!raw || raw.startsWith('data:')) continue;
    if (/\.svg(\?|$)/i.test(raw)) continue;
    let absolute: string;
    try {
      absolute = new URL(raw, baseUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:\/\//i.test(absolute)) continue;
    if (/(^|[/_.-])(logo|icon|avatar|sprite|favicon|blank|pixel)([/_.-]|$)/i.test(absolute)) continue;
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    out.push(absolute);
    if (out.length >= max) break;
  }
  return out;
}

/** 抓一个普通网页并提取标题 / 正文 / 图片（CDP 降级通道） */
export async function fetchHtmlPage(
  url: string,
  opts: { signal?: AbortSignal; timeoutMs?: number; maxChars?: number } = {},
): Promise<HtmlPageInfo> {
  const fetched = await fetchText(url, opts);
  const html = fetched.text;
  return {
    title: extractHtmlTitle(html),
    text: htmlToText(html, opts.maxChars ?? 400_000),
    images: extractHtmlImages(html, fetched.finalUrl || url),
  };
}

/* ------------------------------------------------------------------ 萌娘百科 API */

export const MOEGIRL_HOST = 'zh.moegirl.org.cn';
const MOEGIRL_BASE = `https://${MOEGIRL_HOST}`;
const MOEGIRL_API = `${MOEGIRL_BASE}/api.php`;

function moegirlPageUrl(title: string): string {
  return `${MOEGIRL_BASE}/${encodeURIComponent(title.replace(/\s+/g, '_'))}`;
}

/** 直接构造萌娘百科页面 URL（搜索被风控/失败时的兜底入口） */
export function moegirlPageUrlOf(title: string): string {
  return moegirlPageUrl(title);
}

/** 是否萌娘百科（含 .tw 镜像域） */
export function isMoegirlUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'moegirl.org.cn' || host.endsWith('.moegirl.org.cn') || host === 'moegirl.tw' || host.endsWith('.moegirl.tw');
  } catch {
    return false;
  }
}

/** 解析萌娘百科搜索页 HTML（`index.php?search=` 的 .mw-search-result-heading 结构） */
export function parseMoegirlSearchHtml(html: string): AgentSource[] {
  const out: AgentSource[] = [];
  const seen = new Set<string>();
  const push = (href: string, title: string): void => {
    const cleanTitle = decodeHtmlEntities(title).trim();
    if (!cleanTitle) return;
    if (/^(分类|模板|文件|帮助|用户|讨论|MediaWiki|Widget|模块|特殊|萌娘百科):/i.test(cleanTitle)) return;
    let absolute: string;
    try {
      absolute = new URL(href, `${MOEGIRL_BASE}/`).toString();
    } catch {
      return;
    }
    if (!/^https?:\/\//i.test(absolute) || seen.has(absolute)) return;
    seen.add(absolute);
    out.push({ title: cleanTitle, url: absolute, site: new URL(absolute).hostname });
  };
  for (const match of html.matchAll(
    /<div[^>]*class="[^"]*mw-search-result-heading[^"]*"[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*title="([^"]*)"[^>]*>/gi,
  )) {
    push(match[1], match[2]);
    if (out.length >= 12) return out;
  }
  // 结构变化兜底：结果列表里的主链接
  for (const match of html.matchAll(/<li[^>]*class="[^"]*mw-search-result[^"]*"[\s\S]*?<a[^>]*href="([^"]+)"[^>]*title="([^"]*)"[^>]*>/gi)) {
    push(match[1], match[2]);
    if (out.length >= 12) break;
  }
  return out;
}

interface MoegirlSearchResponse {
  query?: { search?: Array<{ title?: string; snippet?: string }> };
  error?: { info?: string };
}

/**
 * 萌娘百科搜索：优先抓站内搜索页 HTML（MediaWiki `list=search` API 对无认证客户端返回
 * Unauthorized API call），API 作为兜底。返回标题 + 页面 URL（角色页通常形如「少女前线:95式」）。
 */
export async function moegirlSearch(
  query: string,
  opts: { signal?: AbortSignal; limit?: number } = {},
): Promise<AgentSource[]> {
  const limit = Math.min(10, Math.max(1, opts.limit ?? 6));
  try {
    const searchUrl = `${MOEGIRL_BASE}/index.php?search=${encodeURIComponent(query)}&fulltext=1&ns0=1`;
    const fetched = await fetchText(searchUrl, { signal: opts.signal, timeoutMs: 15_000 });
    const fromHtml = parseMoegirlSearchHtml(fetched.text);
    if (fromHtml.length) return fromHtml.slice(0, limit);
  } catch {
    /* 搜索页也可能被风控，继续试 API */
  }

  const params = new URLSearchParams({
    action: 'query',
    list: 'search',
    srsearch: query,
    srlimit: String(limit),
    srprop: 'snippet',
    format: 'json',
    formatversion: '2',
  });
  let data: MoegirlSearchResponse;
  try {
    data = await fetchJson<MoegirlSearchResponse>(`${MOEGIRL_API}?${params.toString()}`, {
      signal: opts.signal,
      timeoutMs: 15_000,
    });
  } catch (err) {
    throw new AgentWebError(`萌娘百科搜索失败：${errorMessage(err)}`);
  }
  if (data.error?.info) throw new AgentWebError(`萌娘百科搜索失败：${data.error.info}`);
  const results = data.query?.search ?? [];
  const out: AgentSource[] = [];
  for (const item of results) {
    const title = (item.title ?? '').trim();
    if (!title) continue;
    if (/^(分类|模板|文件|帮助|用户|讨论|MediaWiki|Widget|模块|特殊):/i.test(title)) continue;
    out.push({ title, url: moegirlPageUrl(title), site: MOEGIRL_HOST });
  }
  return out;
}

interface MoegirlPageInfo {
  title?: string;
  missing?: boolean;
  extract?: string;
  images?: Array<{ title?: string }>;
  pageimage?: string;
  thumbnail?: { source?: string; width?: number; height?: number };
  original?: { source?: string; width?: number; height?: number };
}

interface MoegirlPageResponse {
  query?: {
    pages?: MoegirlPageInfo[];
  };
  error?: { info?: string };
}

export interface WikiPageContent {
  title: string;
  url: string;
  text: string;
  images: string[];
}

/** 图片名/URL 是否像「立绘 / 角色图」而不是 wiki 图标 */
function looksLikeCharacterArt(name: string): boolean {
  return /(立绘|illustration|character|official|art|全身|设定|人设|q版|chibi|95)/i.test(name);
}

function isIgnoredWikiImage(name: string): boolean {
  return /(icon|logo|favicon|symbol|flag|signature|stub|disambig|edit-clear|question|ambox|nuvola|commons-logo|wiki\.png|site-logo|banner|missionselect|operation|loading|background|活动|公告|标题|界面|图标|模板)/i.test(
    name,
  );
}

/** 分页拉取一个页面引用的全部 File: 标题（imlimit 最大 500，可能还有 continue） */
async function moegirlFileTitles(title: string, opts: { signal?: AbortSignal }): Promise<string[]> {
  const titles: string[] = [];
  let cont: Record<string, string> = {};
  for (let round = 0; round < 4; round += 1) {
    const params = new URLSearchParams({
      action: 'query',
      prop: 'images',
      titles: title,
      imlimit: '500',
      format: 'json',
      formatversion: '2',
      ...cont,
    });
    let data: {
      query?: { pages?: Array<{ images?: Array<{ title?: string }> }> };
      continue?: Record<string, string>;
      error?: { info?: string };
    };
    try {
      data = await fetchJson<typeof data>(`${MOEGIRL_API}?${params.toString()}`, {
        signal: opts.signal,
        timeoutMs: 15_000,
      });
    } catch {
      break;
    }
    if (data.error) break;
    for (const image of data.query?.pages?.[0]?.images ?? []) {
      const imageTitle = (image.title ?? '').trim();
      if (imageTitle) titles.push(imageTitle);
    }
    if (!data.continue) break;
    cont = data.continue;
  }
  return titles;
}

/**
 * 把 File: 标题换算成 moegirl storage 的原始文件 URL。
 * 萌娘百科的 imageinfo API 对无认证客户端返回 Unauthorized，但 storage 目录规则是标准 MediaWiki：
 *   storage.moegirl.org.cn/moegirl/commons/<md5[0]>/<md5[0:2]>/<文件名（空格→下划线）>
 * 用 md5 计算路径后直接下载原图（实测 Pic_95type_*.png 等立绘 URL 全部可用）。
 */
function moegirlStorageUrl(fileTitle: string): string {
  const name = fileTitle.replace(/^File:/i, '').replace(/ /g, '_');
  const hash = crypto.createHash('md5').update(name, 'utf8').digest('hex');
  return `https://storage.moegirl.org.cn/moegirl/commons/${hash[0]}/${hash.slice(0, 2)}/${encodeURIComponent(name)}`;
}

/** 按角色相关度排序后构造 storage 直链（限制数量，避免一次探测过多文件） */
function moegirlStorageUrls(fileTitles: string[], limit = 14): string[] {
  const scored = fileTitles
    .map((title) => {
      let score = 0;
      if (/立绘|character|pic_|95式|95与|95姐/i.test(title)) score += 3;
      if (/95/i.test(title)) score += 2;
      if (/ D\.(png|jpe?g|webp)$/i.test(title)) score -= 1; // 大破立绘排后面，优先普通立绘
      return { title, score };
    })
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((item) => moegirlStorageUrl(item.title));
}

/**
 * 读取萌娘百科页面：正文（extracts）+ 图片候选（pageimages + images → imageinfo）。
 * API 不可用或没有正文时，降级为直接抓 HTML 页面。
 */
export async function moegirlPage(
  title: string,
  url: string,
  opts: { signal?: AbortSignal; maxChars?: number; imageLimit?: number } = {},
): Promise<WikiPageContent> {
  const params = new URLSearchParams({
    action: 'query',
    prop: 'extracts|pageimages',
    titles: title,
    explaintext: '1',
    exlimit: '1',
    piprop: 'thumbnail|original',
    pithumbsize: '1024',
    format: 'json',
    formatversion: '2',
  });
  let page: MoegirlPageInfo | undefined;
  let text = '';
  const imageCandidates: string[] = [];
  try {
    const data = await fetchJson<MoegirlPageResponse>(`${MOEGIRL_API}?${params.toString()}`, {
      signal: opts.signal,
      timeoutMs: 20_000,
    });
    page = data.query?.pages?.[0];
    text = (page?.extract ?? '').trim();
    if (page?.original?.source) imageCandidates.push(page.original.source);
    else if (page?.thumbnail?.source) imageCandidates.push(page.thumbnail.source);
    const allFileTitles = await moegirlFileTitles(title, opts);
    const fileTitles: string[] = [];
    for (const imageTitle of allFileTitles) {
      if (!/\.(png|jpe?g|webp)$/i.test(imageTitle)) continue;
      if (isIgnoredWikiImage(imageTitle)) continue;
      if (fileTitles.includes(imageTitle)) continue;
      fileTitles.push(imageTitle);
    }
    // 与角色相关的图优先（立绘 / 角色名 / 95 等）
    fileTitles.sort((a, b) => Number(looksLikeCharacterArt(b)) - Number(looksLikeCharacterArt(a)));
    imageCandidates.push(...moegirlStorageUrls(fileTitles, opts.imageLimit ?? 16));
  } catch {
    /* 下面统一走 HTML 降级 */
  }

  if (!text) {
    try {
      const pageHtml = await fetchHtmlPage(url, { signal: opts.signal, maxChars: 400_000 });
      if (!text) text = pageHtml.text;
      if (!imageCandidates.length) imageCandidates.push(...pageHtml.images);
    } catch (err) {
      if (!text) throw new AgentWebError(`读取萌娘百科页面失败：${errorMessage(err)}`);
    }
  }

  const cleanedText = cleanPageText(text).slice(0, opts.maxChars ?? 60_000);
  const images: string[] = [];
  const seen = new Set<string>();
  for (const candidate of imageCandidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    images.push(candidate);
  }
  if (!cleanedText) throw new AgentWebError(`萌娘百科页面「${title}」没有可读正文`);
  return { title, url, text: cleanedText, images };
}

/* ------------------------------------------------------------------ 参考图下载 */

export interface DownloadRefsOptions {
  maxRefs: number;
  /** 来源页面地址，用于设置 Referer（部分图床防盗链） */
  referer?: string;
  signal?: AbortSignal;
}

export interface DownloadedRef {
  file: string;
  bytes: number;
  mime: string;
  sourceUrl: string;
  /** true=从 data/browser/refs 的 URL hash 缓存复用（24h 内），未重新下载 */
  cached?: boolean;
}

export interface DownloadRefsResult {
  refs: DownloadedRef[];
  failures: string[];
  attempted: number;
  /** 本次复用的参考图数量（URL hash 缓存命中） */
  cacheHits: number;
}

/* ------------------------------------------------------------------ 参考图 URL hash 缓存 */

/** data/browser/refs/.cache.json：URL hash → 已下载文件（24h 有效） */
const REF_INDEX_FILE = path.join(REFS_DIR, '.cache.json');
const REF_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

interface RefIndexEntry {
  url: string;
  file: string;
  bytes: number;
  mime: string;
  at: number;
}

type RefIndex = Record<string, RefIndexEntry>;

function refUrlHash(url: string): string {
  return crypto.createHash('sha1').update(url, 'utf8').digest('hex').slice(0, 16);
}

function loadRefIndex(): RefIndex {
  try {
    const parsed = JSON.parse(fs.readFileSync(REF_INDEX_FILE, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: RefIndex = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const entry = value as Partial<RefIndexEntry>;
      if (typeof entry.url !== 'string' || typeof entry.file !== 'string') continue;
      if (!REF_EXT_ONLY.has(path.extname(entry.file).slice(1).toLowerCase())) continue;
      if (entry.file !== path.basename(entry.file)) continue;
      out[key] = {
        url: entry.url,
        file: entry.file,
        bytes: Number(entry.bytes) || 0,
        mime: typeof entry.mime === 'string' ? entry.mime : 'image/png',
        at: Number(entry.at) || 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function saveRefIndex(index: RefIndex): void {
  try {
    const cutoff = Date.now() - 7 * REF_CACHE_TTL_MS; // 索引保留 7 天；24h 之外只是不再复用
    const pruned: RefIndex = {};
    for (const [key, entry] of Object.entries(index)) {
      if (entry.at >= cutoff) pruned[key] = entry;
    }
    fs.writeFileSync(REF_INDEX_FILE, JSON.stringify(pruned), 'utf8');
  } catch {
    /* 缓存索引写失败不影响下载结果 */
  }
}

const REF_EXT_ONLY = new Set(['png', 'jpg', 'jpeg', 'webp']);

/** 检查索引条目是否仍可复用：文件存在、非旧图、24h 内 */
function reusableRef(entry: RefIndexEntry | undefined): entry is RefIndexEntry {
  if (!entry) return false;
  if (Date.now() - entry.at > REF_CACHE_TTL_MS) return false;
  const target = path.join(REFS_DIR, entry.file);
  try {
    const stat = fs.statSync(target);
    return stat.isFile() && stat.size > 8 * 1024;
  } catch {
    return false;
  }
}

function sniffImageType(buffer: Buffer): { ext: 'png' | 'jpg' | 'webp'; mime: string } | null {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

async function fetchImageBuffer(
  url: string,
  referer: string | undefined,
  signal: AbortSignal | undefined,
): Promise<{ buffer: Buffer; contentType: string }> {
  const tryFetch = async (withReferer: boolean): Promise<{ buffer: Buffer; contentType: string } | null> => {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8,*/*;q=0.5',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
        ...(withReferer && referer ? { Referer: referer } : {}),
      },
      signal: combineSignals(signal, 12_000),
    });
    if (!res.ok) {
      if (!withReferer && (res.status === 403 || res.status === 401)) return tryFetch(true);
      throw new AgentWebError(`HTTP ${res.status}`);
    }
    const contentLength = Number(res.headers.get('content-length') ?? 0);
    if (contentLength > 12 * 1024 * 1024) throw new AgentWebError(`图片过大（${(contentLength / 1024 / 1024).toFixed(1)}MB）`);
    const buffer = Buffer.from(await res.arrayBuffer());
    return { buffer, contentType: (res.headers.get('content-type') ?? '').toLowerCase() };
  };
  let found: { buffer: Buffer; contentType: string } | null = null;
  try {
    found = await tryFetch(Boolean(referer));
  } catch (err) {
    // 首次带 Referer 失败时，再不带走一次（少数图床反过来拦 Referer）
    if (referer && !(err instanceof AgentWebError && /^HTTP (401|403)/.test(err.message))) throw err;
    found = await tryFetch(false);
  }
  if (!found) throw new AgentWebError('下载图片失败');
  return found;
}

/**
 * 下载参考图：只接受真实 png/jpg/webp，单张 >8KB，最多 maxRefs 张。
 * 失败不影响主流程（返回 failures 供日志展示）。
 */
export async function downloadReferenceImages(
  urls: string[],
  options: DownloadRefsOptions,
): Promise<DownloadRefsResult> {
  ensureBrowserDirs();
  const maxRefs = Math.max(1, Math.min(8, Math.trunc(options.maxRefs) || 4));
  let referer = options.referer;
  if (referer) {
    try {
      referer = new URL(referer).origin + '/';
    } catch {
      referer = undefined;
    }
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    const url = raw.trim();
    if (!/^https?:\/\//i.test(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    unique.push(url);
  }

  const refs: DownloadedRef[] = [];
  const failures: string[] = [];
  const refIndex = loadRefIndex();
  let indexDirty = false;
  let cacheHits = 0;
  let attempted = 0;
  // 候选里可能混入失效图床/被风控的图，多给几次机会（maxRefs+8，最少 14 次）
  const attemptCap = Math.max(maxRefs + 8, 14);
  for (const url of unique) {
    if (refs.length >= maxRefs) break;
    // URL hash 缓存：24h 内同 URL 直接复用 data/browser/refs 里的文件，不再下载
    const hash = refUrlHash(url);
    const cachedEntry = refIndex[hash];
    if (cachedEntry && cachedEntry.url === url && reusableRef(cachedEntry)) {
      refs.push({
        file: cachedEntry.file,
        bytes: cachedEntry.bytes,
        mime: cachedEntry.mime,
        sourceUrl: url,
        cached: true,
      });
      cacheHits += 1;
      continue;
    }
    if (attempted >= attemptCap) break;
    attempted += 1;
    try {
      const { buffer } = await fetchImageBuffer(url, referer, options.signal);
      if (buffer.length < 8 * 1024) {
        failures.push(`${url.slice(0, 100)}（太小：${buffer.length} 字节）`);
        continue;
      }
      if (buffer.length > 12 * 1024 * 1024) {
        failures.push(`${url.slice(0, 100)}（太大：${(buffer.length / 1024 / 1024).toFixed(1)}MB）`);
        continue;
      }
      const sniffed = sniffImageType(buffer);
      if (!sniffed) {
        failures.push(`${url.slice(0, 100)}（不是 png/jpg/webp）`);
        continue;
      }
      // 文件名用 URL hash（固定），便于复用与排查
      const file = `ref_${hash}.${sniffed.ext}`;
      fs.writeFileSync(path.join(REFS_DIR, file), buffer);
      refIndex[hash] = {
        url,
        file,
        bytes: buffer.length,
        mime: sniffed.mime,
        at: Date.now(),
      };
      indexDirty = true;
      refs.push({ file, bytes: buffer.length, mime: sniffed.mime, sourceUrl: url });
    } catch (err) {
      failures.push(`${url.slice(0, 100)}（${errorMessage(err)}）`);
    }
  }
  if (indexDirty) saveRefIndex(refIndex);
  return { refs, failures, attempted, cacheHits };
}
