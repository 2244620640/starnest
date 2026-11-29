import { errorMessage } from '../../utils.ts';
import type { AgentConfig, AgentSource } from '../../../shared/types.ts';
import { moegirlSearch } from './wiki.ts';
import { decodeHtmlEntities, fetchText } from './wiki.ts';

/**
 * 搜索源适配：
 * - bing / baidu：抓搜索结果 HTML（正则解析，不引第三方 parser）
 * - moegirl：MediaWiki API
 * - fixture：本地假 wiki（scripts/agent-fixture.mjs，测试专用）
 *
 * 统一返回 AgentSource[]（≤6 条，优先 wiki 站点，其次标题与角色名匹配度）。
 */

export type SearchEngine = AgentConfig['searchEngine'];

export class AgentSearchError extends Error {
  readonly engine: SearchEngine;
  constructor(engine: SearchEngine, message: string) {
    super(message);
    this.name = 'AgentSearchError';
    this.engine = engine;
  }
}

/** 本地假 wiki 地址（测试用；可用 STARNEST_AGENT_FIXTURE 覆盖） */
export function fixtureBaseUrl(): string {
  return (process.env.STARNEST_AGENT_FIXTURE ?? 'http://127.0.0.1:8099').replace(/\/+$/, '');
}

const BING_HOST = 'www.bing.com';
const BAIDU_HOST = 'www.baidu.com';

/** wiki 站点加分（萌娘百科 / 维基 / Fandom / 一般 wiki） */
function wikiScore(source: AgentSource): number {
  let score = 0;
  try {
    const host = new URL(source.url).hostname.toLowerCase();
    if (/moegirl\.org\.cn$|moegirl\.tw$/.test(host)) score += 10;
    else if (/wikipedia\.org$|fandom\.com$|wiki/i.test(host)) score += 6;
    if (/(^|\.)wiki/.test(host) || /wiki/i.test(host)) score += 2;
  } catch {
    /* ignore */
  }
  if (/萌娘百科|moegirl|wiki|维基|百科/i.test(source.title)) score += 2;
  return score;
}

/** 结果标题里命中检索词 / 角色的加分 */
function relevanceScore(source: AgentSource, terms: string[]): number {
  let score = 0;
  const haystack = `${source.title} ${source.url}`.toLowerCase();
  for (const term of terms) {
    const needle = term.trim().toLowerCase();
    if (!needle) continue;
    if (haystack.includes(needle)) score += needle.length >= 2 ? 4 : 1;
  }
  return score;
}

function normalizeUrl(raw: string): string | null {
  if (!raw) return null;
  const trimmed = decodeHtmlEntities(raw).trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (!url.hostname) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function dedupeSources(sources: AgentSource[]): AgentSource[] {
  const seen = new Set<string>();
  const out: AgentSource[] = [];
  for (const source of sources) {
    const url = normalizeUrl(source.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({ title: source.title.trim().slice(0, 200) || url, url, site: source.site });
  }
  return out;
}

/* ------------------------------------------------------------------ Bing */

/** 解码 Bing 的 /ck/a 跳转链接（`u=a1<base64url>`） */
export function decodeBingRedirect(raw: string): string | null {
  try {
    if (!/bing\.com\/ck\/a/i.test(raw)) return null;
    const match = /[?&]u=a1([A-Za-z0-9_-]+)/.exec(raw);
    if (!match) return null;
    let base64 = match[1].replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4) base64 += '=';
    const decoded = Buffer.from(base64, 'base64').toString('utf8');
    return /^https?:\/\//i.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function bingSourceFromLink(rawHref: string, rawTitle: string): AgentSource | null {
  const decoded = decodeBingRedirect(rawHref) ?? rawHref;
  const url = normalizeUrl(decoded);
  if (!url) return null;
  const host = new URL(url).hostname.toLowerCase();
  if (host === BING_HOST || host.endsWith('.bing.com') || host.endsWith('.microsoft.com')) return null;
  const title = decodeHtmlEntities(rawTitle.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
  if (!title) return null;
  return { title, url, site: host };
}

/** 解析 Bing 的 RSS 输出（`format=rss`，URL 干净、结果相关性比 HTML 页稳定） */
export function parseBingRss(xml: string): AgentSource[] {
  const out: AgentSource[] = [];
  for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const block = match[1];
    const link =
      /<link>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/link>/i.exec(block)?.[1] ??
      /<link\s+href="([^"]+)"/i.exec(block)?.[1] ??
      '';
    const title =
      /<title>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/title>/i.exec(block)?.[1] ??
      '';
    const source = bingSourceFromLink(decodeHtmlEntities(link).trim(), decodeHtmlEntities(title).trim());
    if (source) out.push(source);
  }
  return out;
}

/** 解析 Bing 搜索结果页（`li.b_algo` 里的 h2 > a；兼容 /ck/a 跳转链接） */
export function parseBingHtml(html: string): AgentSource[] {
  const out: AgentSource[] = [];
  const blocks = html.match(/<li[^>]*class="[^"]*\bb_algo\b[^"]*"[\s\S]*?<\/li>/gi) ?? [];
  for (const block of blocks) {
    const match = /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!match) continue;
    const source = bingSourceFromLink(match[1], match[2]);
    if (source) out.push(source);
  }
  // 兜底：有些地区/实验版会把结果换成其它结构，直接抓 h2 > a
  if (!out.length) {
    for (const match of html.matchAll(/<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
      const source = bingSourceFromLink(match[1], match[2]);
      if (source) out.push(source);
    }
  }
  return out;
}

/** Bing 检索：RSS 优先（干净 URL），HTML（ensearch）兜底 */
async function bingSearch(query: string, signal: AbortSignal | undefined): Promise<AgentSource[]> {
  const rssQueries = [`${query} wiki`, `${query} 萌娘百科`, query];
  for (const q of rssQueries) {
    const url = `https://www.bing.com/search?q=${encodeURIComponent(q)}&format=rss&count=15&ensearch=1`;
    try {
      const fetched = await fetchText(url, { signal, timeoutMs: 20_000 });
      const parsed = parseBingRss(fetched.text);
      if (parsed.length) return parsed;
    } catch {
      /* 试下一个查询 / 降级 HTML */
    }
  }
  for (const q of [query, `${query} wiki`]) {
    const url = `https://www.bing.com/search?q=${encodeURIComponent(q)}&count=15&ensearch=1`;
    try {
      const fetched = await fetchText(url, { signal, timeoutMs: 20_000 });
      const parsed = parseBingHtml(fetched.text);
      if (parsed.length) return parsed;
    } catch {
      /* 继续 */
    }
  }
  return [];
}

/* ------------------------------------------------------------------ 百度 */

/** 解析百度搜索结果页（h3 里的跳转链接） */
export function parseBaiduHtml(html: string): AgentSource[] {
  const out: AgentSource[] = [];
  const blocks = html.match(/<h3[^>]*>[\s\S]*?<\/h3>/gi) ?? [];
  for (const block of blocks) {
    const link = /<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!link) continue;
    const url = normalizeUrl(link[1]);
    if (!url) continue;
    const host = new URL(url).hostname.toLowerCase();
    if (host === BAIDU_HOST || host.endsWith('.baidu.com')) {
      // 百度跳转链接（www.baidu.com/link?url=...）保留，浏览器会 302 到真实页面
      if (!host.startsWith('www.baidu.com')) continue;
    }
    const title = decodeHtmlEntities(link[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    if (!title) continue;
    out.push({ title, url, site: host });
  }
  return Array.from(out).slice(0, 12);
}

/* ------------------------------------------------------------------ fixture */

interface FixtureSearchResponse {
  sources?: Array<{ title?: string; url?: string; site?: string }>;
}

async function fixtureSearch(query: string, signal: AbortSignal | undefined): Promise<AgentSource[]> {
  const base = fixtureBaseUrl();
  let res: Response;
  try {
    res = await fetch(`${base}/api/search?q=${encodeURIComponent(query)}`, {
      headers: { Accept: 'application/json' },
      signal: signal ?? AbortSignal.timeout(8000),
    });
  } catch (err) {
    throw new AgentSearchError(
      'fixture',
      `无法连接本地假 wiki（${base}）：${errorMessage(err)}。请先运行 node scripts/agent-fixture.mjs，或在设置里换一个搜索源。`,
    );
  }
  if (!res.ok) {
    throw new AgentSearchError('fixture', `本地假 wiki 返回 HTTP ${res.status}（${base}）`);
  }
  let data: FixtureSearchResponse;
  try {
    data = (await res.json()) as FixtureSearchResponse;
  } catch {
    throw new AgentSearchError('fixture', '本地假 wiki 返回的不是 JSON');
  }
  const out: AgentSource[] = [];
  for (const item of data.sources ?? []) {
    const url = normalizeUrl(item.url ?? '') ?? normalizeUrl(`${base}${item.url ?? ''}`);
    if (!url) continue;
    out.push({ title: (item.title ?? '').trim() || url, url, site: new URL(url).hostname });
  }
  return out;
}

/* ------------------------------------------------------------------ 角色页质量过滤 */

/** 明显不是「角色页」的标题/URL 特征（时间线、活动、首页、下载、攻略等） */
const NON_CHARACTER_TITLE =
  /时间线|首页|主页|活动|公告|新闻|攻略|图鉴|图集|下载|登录|注册|商店|商城|社区|论坛|贴吧|视频|直播|壁纸|图片大全|漫画|小说|招聘|隐私|广告|专题|合集|排行|充值|礼包|news|event|download|gallery|video|forum|shop|category/i;
const NON_CHARACTER_PATH =
  /\/(timeline|category|special|tag|news|event|download|gallery|video|forum|search|list|activity|shop)(\/|$)/i;

function hostPriority(host: string): number {
  if (/moegirl\.org\.cn$|moegirl\.tw$/.test(host)) return 12;
  if (/wikipedia\.org$|fandom\.com$|gfwiki\.org$/.test(host)) return 9;
  if (/baike\.baidu\.com$|baike\.so\.com$|wiki/i.test(host)) return 6;
  if (/(^|\.)(wiki|baike)/.test(host)) return 5;
  return 0;
}

export interface CharacterSourceFilterInput {
  game?: string;
  character?: string;
  max?: number;
}

export interface CharacterSourceFilterResult {
  sources: AgentSource[];
  dropped: AgentSource[];
}

/**
 * 搜索来源质量过滤：优先萌娘百科 / 维基 / GFwiki / 百科 / 游戏官网，
 * 过滤时间线、活动、首页、攻略、下载等非角色页；标题或 URL 命中角色名的排最前。
 */
export function filterCharacterSources(
  sources: AgentSource[],
  input: CharacterSourceFilterInput = {},
): CharacterSourceFilterResult {
  const game = (input.game ?? '').trim();
  const character = (input.character ?? '').trim();
  const characterTokens = new Set<string>();
  if (character) {
    characterTokens.add(character);
    const stripped = character.replace(/(式|号|型)$/g, '');
    if (stripped.length >= 2) characterTokens.add(stripped);
  }
  const scored: Array<{ source: AgentSource; score: number; index: number }> = [];
  const dropped: AgentSource[] = [];

  for (const [index, source] of sources.entries()) {
    let host = '';
    try {
      host = new URL(source.url).hostname.toLowerCase();
    } catch {
      /* ignore */
    }
    const haystack = `${source.title} ${source.url}`.toLowerCase();
    const isJunk = NON_CHARACTER_TITLE.test(source.title) || NON_CHARACTER_PATH.test(source.url);
    const characterHit = [...characterTokens].some((token) => token && haystack.includes(token.toLowerCase()));
    if (isJunk && !characterHit) {
      dropped.push(source);
      continue;
    }
    let score = hostPriority(host);
    if (characterHit) score += 10;
    if (game && haystack.includes(game.toLowerCase())) score += 4;
    // 完全无关的第三方站点（既没角色也没游戏、也不是 wiki）直接丢掉
    if (!characterHit && !(game && haystack.includes(game.toLowerCase())) && score < 5) {
      dropped.push(source);
      continue;
    }
    scored.push({ source, score, index });
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  let picked = scored.map((item) => item.source);
  if (!picked.length && sources.length) {
    // 全部被判成非角色页时，保留前 2 条避免整条流水线失败（并在 step detail 提示）
    picked = sources.slice(0, 2);
  }
  const max = Math.max(1, Math.min(6, input.max ?? 6));
  return { sources: picked.slice(0, max), dropped };
}

export interface SearchOptions {
  engine: SearchEngine;
  /** 检索短语（游戏 + 角色 + 额外要求） */
  query: string;
  /** 排序用关键词（角色 / 游戏 / 95 之类） */
  terms?: string[];
  maxSources?: number;
  signal?: AbortSignal;
}

/** 按引擎检索；结果排序（wiki 优先 + 关键词匹配）后截断 */
export async function searchSources(options: SearchOptions): Promise<AgentSource[]> {
  const engine = options.engine;
  const maxSources = Math.max(1, Math.min(6, Math.trunc(options.maxSources ?? 6)));
  const terms = (options.terms ?? []).map((t) => t.trim()).filter(Boolean);
  let raw: AgentSource[] = [];

  if (engine === 'fixture') {
    raw = await fixtureSearch(options.query, options.signal);
  } else if (engine === 'moegirl') {
    const query = [options.query, ...terms].filter(Boolean).join(' ').slice(0, 120);
    raw = await moegirlSearch(query, { signal: options.signal, limit: 8 });
  } else if (engine === 'bing') {
    raw = await bingSearch(options.query, options.signal);
    if (!raw.length) {
      throw new AgentSearchError(
        'bing',
        'Bing 没有解析到搜索结果（可能返回了人机验证页或地区跳转页），请换 baidu / moegirl 搜索源。',
      );
    }
  } else if (engine === 'baidu') {
    const url = `https://www.baidu.com/s?wd=${encodeURIComponent(options.query)}&rn=15`;
    let html: string;
    try {
      const fetched = await fetchText(url, {
        signal: options.signal,
        timeoutMs: 20_000,
        headers: { Cookie: 'BDUSS=; BAIDUID=' },
      });
      html = fetched.text;
    } catch (err) {
      throw new AgentSearchError('baidu', `百度搜索失败：${errorMessage(err)}`);
    }
    raw = parseBaiduHtml(html);
    if (!raw.length) {
      throw new AgentSearchError('baidu', '百度没有解析到搜索结果（可能触发了验证页），请换 bing / moegirl 搜索源。');
    }
  } else {
    throw new AgentSearchError(engine, `未知搜索源：${String(engine)}`);
  }

  const deduped = dedupeSources(raw);
  const scored = deduped
    .map((source) => ({ source, score: wikiScore(source) + relevanceScore(source, terms) }))
    .sort((a, b) => b.score - a.score)
    .map((item) => item.source);
  const picked = scored.slice(0, maxSources);
  if (!picked.length) {
    throw new AgentSearchError(engine, `搜索源（${engine}）没有返回可用结果，请检查网络或换一个搜索源。`);
  }
  return picked;
}
