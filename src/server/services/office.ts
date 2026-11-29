import fs from 'node:fs';
import { errorMessage } from '../utils.ts';

/**
 * Office / PDF 解析适配层（文档工作室专用，owner: docs-code）。
 *
 * 设计原则：
 * 1. 任何解析失败都不抛异常，返回 `{ text: '', warning: '中文原因' }`，
 *    路由层把 warning 写进 documents.meta.warning，前端提示「可粘贴正文」。
 * 2. 依赖全部按需动态 import：服务启动时不加载 mammoth/xlsx/pdfjs，
 *    只有真的上传了对应文件才付出解析成本。
 * 3. 所有文本做统一清洗（换行归一、控制字符剔除、空白压缩）并限制最大长度，
 *    避免超长文档把 SQLite 与模型上下文撑爆。
 */

export interface OfficeExtractResult {
  text: string;
  meta: Record<string, unknown>;
  warning?: string;
}

/** 单份文档最多保留的正文长度（字符），超出部分截断并在 meta 里标记 */
export const MAX_EXTRACT_CHARS = 400_000;
/** PDF 最多解析页数，防止超大 PDF 卡死请求线程 */
const MAX_PDF_PAGES = 300;

const XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&([a-zA-Z]+);/g, (match, name: string) => XML_ENTITIES[name] ?? match);
}

/** 统一清洗：换行归一 + 去控制字符 + 收尾压缩空白 */
export function tidyText(raw: string): string {
  return (raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

function capText(text: string, meta: Record<string, unknown> = {}): OfficeExtractResult {
  if (text.length <= MAX_EXTRACT_CHARS) {
    return { text, meta: { ...meta, chars: text.length } };
  }
  return {
    text: text.slice(0, MAX_EXTRACT_CHARS),
    meta: { ...meta, chars: MAX_EXTRACT_CHARS, fullChars: text.length, truncated: true },
    warning: `正文超过 ${MAX_EXTRACT_CHARS} 字，已截断保存（原文 ${text.length} 字）`,
  };
}

/* ------------------------------------------------------------------ docx */

interface MammothLib {
  extractRawText: (input: { buffer: Buffer }) => Promise<{
    value: string;
    messages?: Array<{ type?: string; message?: string }>;
  }>;
}

async function loadMammoth(): Promise<MammothLib> {
  const mod = (await import('mammoth')) as unknown as { default?: MammothLib } & MammothLib;
  const lib = mod.default ?? mod;
  if (typeof lib.extractRawText !== 'function') throw new Error('mammoth 加载异常：缺少 extractRawText');
  return lib;
}

export async function extractDocx(buffer: Buffer): Promise<OfficeExtractResult> {
  let mammoth: MammothLib;
  try {
    mammoth = await loadMammoth();
  } catch (err) {
    return { text: '', meta: {}, warning: `Word 解析器加载失败：${errorMessage(err)}` };
  }
  try {
    const result = await mammoth.extractRawText({ buffer });
    const text = tidyText(result.value ?? '');
    const warnings = (result.messages ?? [])
      .filter((m) => m?.type === 'warning' && m.message)
      .map((m) => String(m.message))
      .slice(0, 5);
    if (!text) {
      return {
        text: '',
        meta: { paragraphs: 0, messages: warnings },
        warning: '这份 Word 文档里没有可抽取的文字（可能是纯图片 / 扫描件），可粘贴正文后使用。',
      };
    }
    const paragraphs = text.split(/\n\s*\n/).filter((p) => p.trim()).length;
    const capped = capText(text, { paragraphs, lines: text.split('\n').length });
    if (warnings.length) capped.meta.messages = warnings;
    return capped;
  } catch (err) {
    return { text: '', meta: {}, warning: `Word 解析失败：${errorMessage(err)}` };
  }
}

/* ------------------------------------------------------------------ xlsx */

interface XlsxLib {
  read: (data: Buffer, opts?: Record<string, unknown>) => {
    SheetNames?: string[];
    Sheets?: Record<string, unknown>;
  };
  utils: {
    sheet_to_csv: (sheet: unknown, opts?: Record<string, unknown>) => string;
    decode_range: (ref: string) => { s: { r: number; c: number }; e: { r: number; c: number } };
  };
}

async function loadXlsx(): Promise<XlsxLib> {
  const mod = (await import('xlsx')) as unknown as { default?: XlsxLib } & XlsxLib;
  const lib = mod.default ?? mod;
  if (typeof lib.read !== 'function' || !lib.utils) throw new Error('xlsx 加载异常');
  return lib;
}

export async function extractXlsx(buffer: Buffer): Promise<OfficeExtractResult> {
  let xlsx: XlsxLib;
  try {
    xlsx = await loadXlsx();
  } catch (err) {
    return { text: '', meta: {}, warning: `Excel 解析器加载失败：${errorMessage(err)}` };
  }
  try {
    const workbook = xlsx.read(buffer, { type: 'buffer', cellDates: true, cellNF: false, cellText: false });
    const names = Array.isArray(workbook.SheetNames) ? workbook.SheetNames : [];
    if (!names.length) return { text: '', meta: {}, warning: '工作簿里没有工作表' };

    const sheets: Array<{ name: string; rows: number; cols?: number; empty?: boolean }> = [];
    const blocks: string[] = [];
    let totalRows = 0;
    for (const name of names) {
      const sheet = (workbook.Sheets ?? {})[name];
      let rows = 0;
      let cols: number | undefined;
      let block = '';
      if (sheet) {
        const ref = (sheet as { '!ref'?: string })['!ref'];
        if (ref) {
          try {
            const range = xlsx.utils.decode_range(ref);
            rows = Math.max(0, range.e.r - range.s.r + 1);
            cols = Math.max(0, range.e.c - range.s.c + 1);
          } catch {
            rows = 0;
          }
        }
        try {
          block = tidyText(xlsx.utils.sheet_to_csv(sheet, { blankrows: false, forceQuotes: false }));
        } catch {
          block = '';
        }
      }
      totalRows += rows;
      sheets.push({ name, rows, cols, empty: !block.trim() });
      blocks.push(`## 工作表：${name}${rows ? `（${rows} 行）` : ''}\n${block || '（空表）'}`);
    }

    const meta = {
      sheetCount: names.length,
      sheets,
      totalRows,
      totalCols: sheets.reduce((sum, sheet) => sum + (sheet.cols ?? 0), 0),
      emptySheets: sheets.filter((s) => s.empty).map((s) => s.name),
    };
    const text = blocks.join('\n\n');
    if (!text.replace(/^## .*$/gm, '').trim()) {
      return { text: '', meta, warning: '工作簿的单元格都是空的' };
    }
    return capText(text, meta);
  } catch (err) {
    return { text: '', meta: {}, warning: `Excel 解析失败：${errorMessage(err)}` };
  }
}

/* ------------------------------------------------------------------ pptx */

interface Unzipped {
  [key: string]: Uint8Array;
}

export async function extractPptx(buffer: Buffer): Promise<OfficeExtractResult> {
  let fflate: typeof import('fflate');
  try {
    fflate = await import('fflate');
  } catch (err) {
    return { text: '', meta: {}, warning: `PPT 解析器加载失败：${errorMessage(err)}` };
  }
  try {
    const files = fflate.unzipSync(new Uint8Array(buffer)) as Unzipped;
    const slideKeys = Object.keys(files)
      .map((key) => ({ key, match: /^ppt\/slides\/slide(\d+)\.xml$/.exec(key) }))
      .filter((item) => item.match)
      .sort((a, b) => Number(a.match![1]) - Number(b.match![1]));

    if (!slideKeys.length) {
      return { text: '', meta: {}, warning: '没有在 PPT 里找到幻灯片（可能是老版 .ppt 或文件损坏）' };
    }

    const slides: Array<{ index: number; paragraphs: number; chars: number }> = [];
    const blocks: string[] = [];
    for (const { key, match } of slideKeys) {
      const xml = fflate.strFromU8(files[key]);
      const paragraphs: string[] = [];
      // 按段落 <a:p> 拆，段内多个 <a:t> 片段拼成一行，保证还原阅读顺序
      const paraMatches = xml.match(/<a:p(?:\s[^>]*)?>[\s\S]*?<\/a:p>/g) ?? [];
      for (const para of paraMatches) {
        const texts: string[] = [];
        const textMatches = para.match(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g) ?? [];
        for (const node of textMatches) {
          const inner = /^<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>$/.exec(node);
          if (inner) texts.push(decodeXmlEntities(inner[1]));
        }
        const line = texts.join('').replace(/\s+$/g, '');
        if (line.trim()) paragraphs.push(line);
      }
      if (!paragraphs.length) {
        // 兜底：没有 <a:p> 结构时直接抓全部 <a:t>
        const loose = xml.match(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g) ?? [];
        for (const node of loose) {
          const inner = /^<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>$/.exec(node);
          if (inner) {
            const line = decodeXmlEntities(inner[1]);
            if (line.trim()) paragraphs.push(line);
          }
        }
      }
      const index = Number(match![1]);
      slides.push({ index, paragraphs: paragraphs.length, chars: paragraphs.join('').length });
      blocks.push(`## 幻灯片 ${index}\n${paragraphs.join('\n') || '（无文字）'}`);
    }

    const text = tidyText(blocks.join('\n\n'));
    const meta = { slides: slides.length, slideDetails: slides };
    if (!text.replace(/^## 幻灯片 .*$/gm, '').trim()) {
      return { text: '', meta, warning: '幻灯片里没有文字（可能全是图片），可粘贴正文后使用' };
    }
    return capText(text, meta);
  } catch (err) {
    return { text: '', meta: {}, warning: `PPT 解析失败：${errorMessage(err)}` };
  }
}

/* ------------------------------------------------------------------ pdf */

interface PdfTextItem {
  str?: string;
  hasEOL?: boolean;
}

interface PdfPageLike {
  getTextContent: () => Promise<{ items?: unknown[] }>;
}

interface PdfDocumentLike {
  numPages: number;
  getPage: (index: number) => Promise<PdfPageLike>;
  destroy: () => Promise<void>;
}

interface PdfLoadingTaskLike {
  promise: Promise<PdfDocumentLike>;
}

interface PdfJsLike {
  getDocument: (opts: Record<string, unknown>) => PdfLoadingTaskLike;
}

export async function extractPdf(buffer: Buffer): Promise<OfficeExtractResult> {
  let pdfjs: PdfJsLike;
  try {
    const mod = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as {
      default?: unknown;
      getDocument?: unknown;
    };
    const lib = (mod.getDocument ? mod : (mod.default as typeof mod)) as unknown as PdfJsLike;
    if (typeof lib?.getDocument !== 'function') throw new Error('pdfjs 加载异常：缺少 getDocument');
    pdfjs = lib;
  } catch (err) {
    return { text: '', meta: {}, warning: `PDF 解析器加载失败：${errorMessage(err)}` };
  }

  let doc: PdfDocumentLike | undefined;
  try {
    const task = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      verbosity: 0,
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
    });
    doc = await task.promise;
    const totalPages = doc.numPages;
    const pages = Math.min(totalPages, MAX_PDF_PAGES);
    const blocks: string[] = [];
    let pagesWithText = 0;
    for (let index = 1; index <= pages; index += 1) {
      const page = await doc.getPage(index);
      const content = await page.getTextContent();
      const items = (content.items ?? []) as PdfTextItem[];
      const lines: string[] = [];
      let current = '';
      for (const item of items) {
        if (typeof item?.str !== 'string') continue;
        current += item.str;
        if (item.hasEOL) {
          if (current.trim()) lines.push(current.replace(/\s+$/g, ''));
          current = '';
        }
      }
      if (current.trim()) lines.push(current.replace(/\s+$/g, ''));
      if (lines.length) pagesWithText += 1;
      blocks.push(`## 第 ${index} 页\n${lines.join('\n') || '（本页无可抽取文字）'}`);
    }

    const text = tidyText(blocks.join('\n\n'));
    const needsOcr = pagesWithText === 0;
    const emptyPages = pages - pagesWithText;
    const meta: Record<string, unknown> = {
      pages: totalPages,
      parsedPages: pages,
      pagesWithText,
      emptyPages,
      needsOcr,
      ...(totalPages > pages ? { truncatedPages: totalPages - pages } : {}),
      ...(needsOcr ? { ocrHint: '扫描版 / 图片型 PDF：需要 OCR 才能识别文字，或直接粘贴正文。' } : {}),
    };
    if (needsOcr) {
      return {
        text: '',
        meta,
        warning: '这份 PDF 没有文本层（扫描版 / 图片型）：需要 OCR 才能识别文字，也可以直接粘贴正文后使用。',
      };
    }
    const capped = capText(text, meta);
    const notes: string[] = [];
    if (emptyPages > 0) notes.push(`有 ${emptyPages} 页没有文本（可能是图片页）`);
    if (totalPages > pages) notes.push(`PDF 共 ${totalPages} 页，只解析了前 ${pages} 页`);
    if (notes.length) capped.warning = notes.join('；');
    return capped;
  } catch (err) {
    return { text: '', meta: {}, warning: `PDF 解析失败：${errorMessage(err)}` };
  } finally {
    try {
      if (doc) await doc.destroy();
    } catch {
      /* 忽略销毁异常 */
    }
  }
}

/* ------------------------------------------------------------------ 文本类 */

/** UTF-8 解码；失败时回退 GBK（Windows 中文 txt 常见） */
export function decodeTextBuffer(buffer: Buffer): { text: string; encoding: string; binary?: boolean } {
  const sample = buffer.subarray(0, Math.min(buffer.length, 65_536));
  const nul = sample.includes(0);
  if (nul && buffer.length > 64) {
    // 少量 \0 可能出现在 UTF-16 文本里，先尝试 UTF-16LE
    const even = buffer.length - (buffer.length % 2);
    const utf16 = buffer.subarray(0, even).toString('utf16le');
    if (utf16 && !utf16.includes('\uFFFD') && utf16.replace(/[\u0000-\u0008\u000e-\u001f]/g, '').length > 32) {
      return { text: utf16.replace(/^\uFEFF/, ''), encoding: 'utf16le' };
    }
    return { text: '', encoding: 'binary', binary: true };
  }
  const raw = buffer.toString('utf8');
  const bad = (raw.match(/\uFFFD/g) ?? []).length;
  if (bad > 0 && bad / Math.max(1, raw.length) > 0.002) {
    try {
      const gbk = new TextDecoder('gbk', { fatal: false }).decode(buffer);
      if (gbk && (gbk.match(/\uFFFD/g) ?? []).length < bad) return { text: gbk, encoding: 'gbk' };
    } catch {
      /* 平台不支持 GBK 时保持 UTF-8 */
    }
  }
  return { text: raw.replace(/^\uFEFF/, ''), encoding: 'utf8' };
}

export function extractPlainText(buffer: Buffer, ext: string): OfficeExtractResult {
  const decoded = decodeTextBuffer(buffer);
  if (decoded.binary) {
    return {
      text: '',
      meta: { bytes: buffer.length },
      warning: `「${ext || '未知'}」看起来是二进制文件，无法作为文本读取；可以粘贴正文后使用。`,
    };
  }
  const text = tidyText(decoded.text);
  if (!text) {
    return { text: '', meta: { bytes: buffer.length, encoding: decoded.encoding }, warning: '文件是空的' };
  }
  const lines = text.split('\n').length;
  return capText(text, { bytes: buffer.length, lines, encoding: decoded.encoding });
}

/* ------------------------------------------------------------------ 调试小工具 */

/** 供路由 / 前端展示：本模块支持的格式与解析能力 */
export const OFFICE_CAPABILITIES = {
  docx: 'Word 正文（mammoth，不含图片文字）',
  xlsx: '所有工作表转 CSV 文本（SheetJS，含单元格值）',
  pptx: '幻灯片文字（fflate 解 XML，含备注页除外）',
  pdf: '文本层逐页抽取（pdfjs，扫描版无文字）',
  text: 'UTF-8 / GBK 自动识别（txt/md/csv/json/代码）',
};

/** 仅用于测试/自检：从文件路径抽取（不经过数据库） */
export async function probeFile(filePath: string, ext: string): Promise<OfficeExtractResult> {
  const buffer = fs.readFileSync(filePath);
  switch (ext) {
    case 'docx':
      return extractDocx(buffer);
    case 'xlsx':
      return extractXlsx(buffer);
    case 'pptx':
      return extractPptx(buffer);
    case 'pdf':
      return extractPdf(buffer);
    default:
      return extractPlainText(buffer, ext);
  }
}
