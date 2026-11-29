/**
 * 小屋主题「URL 导入 / 远程市场目录」抓取层。
 *
 * 设计取舍：
 *  - 只允许 http(s)（本地 8099 模拟服务也能用），拒绝 file:/javascript:/data:；
 *  - 下载 60s 超时、200MB 上限（测试可用 STARNEST_HOUSE_IMPORT_TIMEOUT_MS / _MAX_BYTES 缩小）；
 *  - 错误通过 HouseError.code 分类：url / network / http / timeout / size / format / security；
 *  - 市场目录格式未知，做启发式解析（pets.json 式 {pets:[...]}、{themes:[...]}、{items:[]}、纯数组），
 *    字段兼容 url/download/zip/package、name/title、author、cover/thumb/image 等常见命名，解析不了就跳过并给 warnings。
 *
 * 注意：这是本机私人工作台，请求由用户显式触发；不做 SSRF 白名单（允许 127.0.0.1 / 局域网），
 * 但仅在用户点「从 URL 导入」时发生，文档里已写明风险边界。
 */

import { errorMessage } from '../../utils.ts';
import { HouseError } from './types.ts';
import type { HouseMarketItem, HouseMarketResult } from './types.ts';

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;
const MARKET_TIMEOUT_MS = 15_000;
const MARKET_MAX_BYTES = 5 * 1024 * 1024;
const MAX_MARKET_ITEMS = 200;

function envNumber(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function str(value: unknown, max = 300): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** 校验并规范化 http(s) 地址 */
export function normalizeHttpUrl(raw: unknown, field = 'url'): URL {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) throw new HouseError(`${field} 不能为空`, 400, 'url');
  if (value.length > 2000) throw new HouseError(`${field} 过长`, 400, 'url');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HouseError(`${field} 不是合法地址：${value.slice(0, 120)}`, 400, 'url');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HouseError(`只支持 http/https 地址（收到 ${url.protocol}）`, 400, 'url');
  }
  return url;
}

function classifyFetchError(err: unknown, what: string): HouseError {
  if (err instanceof HouseError) return err;
  const name = (err as { name?: string } | null)?.name;
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new HouseError(`${what}超时（超过 ${Math.round(envNumber('STARNEST_HOUSE_IMPORT_TIMEOUT_MS', DEFAULT_TIMEOUT_MS) / 1000)}s）`, 504, 'timeout');
  }
  return new HouseError(`${what}网络请求失败：${errorMessage(err)}`, 502, 'network');
}

interface LimitedFetchOptions {
  timeoutMs: number;
  maxBytes: number;
  what: string;
}

async function fetchLimited(url: URL, options: LimitedFetchOptions): Promise<{ buffer: Buffer; finalUrl: string }> {
  let response: Response;
  try {
    response = await fetch(url.href, {
      redirect: 'follow',
      signal: AbortSignal.timeout(options.timeoutMs),
      headers: { 'User-Agent': 'StarNest-house-importer' },
    });
  } catch (err) {
    throw classifyFetchError(err, options.what);
  }
  if (!response.ok) {
    throw new HouseError(`${options.what}失败：HTTP ${response.status} ${response.statusText}`.trim(), 502, 'http');
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > options.maxBytes) {
    throw new HouseError(
      `${options.what}文件过大：${(declared / 1048576).toFixed(1)}MB，超过上限 ${(options.maxBytes / 1048576).toFixed(1)}MB`,
      413,
      'size',
    );
  }
  const finalUrl = normalizeHttpUrl(response.url || url.href, '最终地址');
  const chunks: Buffer[] = [];
  let total = 0;
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > options.maxBytes) {
      throw new HouseError(`${options.what}文件过大，超过上限 ${(options.maxBytes / 1048576).toFixed(1)}MB`, 413, 'size');
    }
    return { buffer, finalUrl: finalUrl.href };
  }
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > options.maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new HouseError(
          `${options.what}文件过大，超过上限 ${(options.maxBytes / 1048576).toFixed(1)}MB`,
          413,
          'size',
        );
      }
      chunks.push(Buffer.from(value));
    }
  } catch (err) {
    if (err instanceof HouseError) throw err;
    throw classifyFetchError(err, options.what);
  }
  return { buffer: Buffer.concat(chunks, total), finalUrl: finalUrl.href };
}

function filenameFromUrl(url: URL, fallback = 'theme.zip'): string {
  const last = url.pathname.split('/').filter(Boolean).pop() ?? '';
  let decoded = last;
  try {
    decoded = decodeURIComponent(last);
  } catch {
    decoded = last;
  }
  return decoded || fallback;
}

/**
 * 下载主题 zip：只做「URL → Buffer + 文件名 + 最终 URL」，
 * 真正的 schema/安全校验交给 store.importThemeZip（单一口径）。
 */
export async function fetchThemeZipFromUrl(rawUrl: unknown): Promise<{
  buffer: Buffer;
  filename: string;
  sourceUrl: string;
  size: number;
}> {
  const url = normalizeHttpUrl(rawUrl, 'url');
  const timeoutMs = envNumber('STARNEST_HOUSE_IMPORT_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
  const maxBytes = envNumber('STARNEST_HOUSE_IMPORT_MAX_BYTES', DEFAULT_MAX_BYTES);
  const { buffer, finalUrl } = await fetchLimited(url, { timeoutMs, maxBytes, what: '主题包下载' });
  if (!buffer.byteLength) throw new HouseError('下载到的文件是空的', 400, 'format');
  if (buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new HouseError('下载内容不是 zip 主题包（缺少 PK 文件头）', 400, 'format');
  }
  return {
    buffer,
    filename: filenameFromUrl(new URL(finalUrl), 'theme.zip'),
    sourceUrl: finalUrl,
    size: buffer.byteLength,
  };
}

function firstString(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = str(record[key]);
    if (value) return value;
  }
  return '';
}

function normalizeMarketUrl(value: string, sourceUrl: string): string {
  if (!value) return '';
  try {
    const resolved = new URL(value, sourceUrl);
    return resolved.protocol === 'http:' || resolved.protocol === 'https:' ? resolved.href : '';
  } catch {
    return '';
  }
}

function parseMarketItem(raw: unknown, sourceUrl: string, warnings: string[]): HouseMarketItem | null {
  if (typeof raw === 'string') {
    const url = normalizeMarketUrl(raw, sourceUrl);
    if (!url) {
      warnings.push(`已跳过无法解析的条目：${raw.slice(0, 80)}`);
      return null;
    }
    return { name: filenameFromUrl(new URL(url), '主题包'), url };
  }
  if (!isRecord(raw)) return null;
  const download = firstString(raw, ['url', 'download', 'downloadUrl', 'download_url', 'zip', 'package', 'file', 'href', 'theme']);
  const url = normalizeMarketUrl(download, sourceUrl);
  if (!url) {
    const name = firstString(raw, ['name', 'title', 'label', 'id']);
    warnings.push(`已跳过缺少下载地址的条目${name ? `：${name}` : ''}`);
    return null;
  }
  const id = firstString(raw, ['id', 'slug', 'key']) || filenameFromUrl(new URL(url), 'theme').replace(/\.(zip|fishtheme)$/i, '');
  const name = firstString(raw, ['name', 'title', 'label', 'displayName']) || id;
  const author = firstString(raw, ['author', 'artist', 'owner', 'uploader']);
  const description = firstString(raw, ['description', 'desc', 'intro', 'summary']);
  const version = firstString(raw, ['version', 'ver']);
  const coverRaw = firstString(raw, ['cover', 'coverUrl', 'cover_url', 'thumb', 'thumbnail', 'image', 'icon', 'avatar', 'preview']);
  const cover = normalizeMarketUrl(coverRaw, sourceUrl);
  const tagsRaw = Array.isArray(raw.tags) ? raw.tags : [];
  const tags = tagsRaw.map((tag) => str(tag, 24)).filter(Boolean).slice(0, 8);
  const category = firstString(raw, ['category', 'kind', 'type']);
  if (category && !tags.includes(category)) tags.push(category);

  const item: HouseMarketItem = { name, url };
  if (id) item.id = id;
  if (author) item.author = author;
  if (description) item.description = description.slice(0, 500);
  if (version) item.version = version;
  if (cover) item.cover = cover;
  if (tags.length) item.tags = tags;
  return item;
}

/**
 * 拉取远程市场目录（启发式兼容 pets.json / themes.json / 纯数组）。
 * 返回候选列表 + 解析 warnings；不负责下载/安装。
 */
export async function fetchHouseMarket(rawUrl: unknown): Promise<HouseMarketResult> {
  const url = normalizeHttpUrl(rawUrl, 'url');
  const { buffer, finalUrl } = await fetchLimited(url, {
    timeoutMs: envNumber('STARNEST_HOUSE_MARKET_TIMEOUT_MS', MARKET_TIMEOUT_MS),
    maxBytes: envNumber('STARNEST_HOUSE_MARKET_MAX_BYTES', MARKET_MAX_BYTES),
    what: '市场目录下载',
  });
  let payload: unknown;
  try {
    payload = JSON.parse(buffer.toString('utf8'));
  } catch {
    throw new HouseError('市场目录不是合法 JSON', 400, 'format');
  }
  const warnings: string[] = [];
  let rawItems: unknown[] = [];
  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (isRecord(payload)) {
    for (const key of ['themes', 'pets', 'items', 'data', 'packages', 'list', 'entries']) {
      const value = payload[key];
      if (Array.isArray(value)) {
        rawItems = value;
        break;
      }
    }
    if (!rawItems.length && isRecord(payload.themes)) {
      // 兼容 { themes: { id: {...} } } 的字典形式
      rawItems = Object.entries(payload.themes).map(([id, value]) =>
        isRecord(value) ? { id, ...value } : { id, name: String(value) },
      );
    }
  }
  if (!rawItems.length) {
    throw new HouseError('无法识别的市场目录格式（需要数组或 themes/pets/items 列表）', 400, 'format');
  }
  const items: HouseMarketItem[] = [];
  for (const raw of rawItems.slice(0, MAX_MARKET_ITEMS * 3)) {
    if (items.length >= MAX_MARKET_ITEMS) {
      warnings.push(`目录条目超过 ${MAX_MARKET_ITEMS} 个，其余已截断`);
      break;
    }
    const item = parseMarketItem(raw, finalUrl, warnings);
    if (item) items.push(item);
  }
  if (!items.length) {
    warnings.push('目录里没有可直接下载的主题包（需要 http(s) 下载地址）');
  }
  return { sourceUrl: finalUrl, fetchedAt: Date.now(), count: items.length, items, warnings };
}
