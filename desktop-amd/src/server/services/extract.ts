import fs from 'node:fs';
import { PATHS } from '../env.ts';
import { extOf, errorMessage, safeName, TEXT_EXT } from '../utils.ts';
import type { DocKind } from '../../shared/types.ts';
import {
  extractDocx,
  extractPdf,
  extractPlainText,
  extractPptx,
  extractXlsx,
  tidyText,
  type OfficeExtractResult,
} from './office.ts';

export interface ExtractResult extends OfficeExtractResult {
  kind: DocKind;
}

/** 老版 Office 二进制格式：无法用 docx/xlsx/pptx 解析器读，给出可读建议 */
const LEGACY_OFFICE: Record<string, string> = {
  doc: '老版 Word（.doc）二进制格式',
  xls: '老版 Excel（.xls）二进制格式',
  ppt: '老版 PowerPoint（.ppt）二进制格式',
  rtf: 'RTF 富文本',
  wps: 'WPS 文字格式',
};

export function detectKind(name: string, mime: string): DocKind {
  const ext = extOf(name);
  if (ext === 'pdf') return 'pdf';
  if (ext === 'docx' || ext === 'doc') return 'docx';
  if (ext === 'xlsx' || ext === 'xls') return 'xlsx';
  if (ext === 'pptx' || ext === 'ppt') return 'pptx';
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'md';
  if (ext === 'csv' || ext === 'tsv') return 'csv';
  if (ext === 'txt' || ext === 'text' || ext === 'log') return 'txt';
  if (TEXT_EXT.has(ext)) return 'code';
  if (mime.startsWith('text/')) return 'txt';
  return 'unknown';
}

/** 该扩展名是否属于本模块可解析的格式（用于前端提示） */
export function isSupportedExt(ext: string): boolean {
  return (
    ext === 'pdf' ||
    ext === 'docx' ||
    ext === 'xlsx' ||
    ext === 'pptx' ||
    ext === 'md' ||
    ext === 'markdown' ||
    ext === 'csv' ||
    ext === 'tsv' ||
    ext === 'txt' ||
    TEXT_EXT.has(ext) ||
    ext === 'log'
  );
}

/**
 * 正文抽取入口：根据 kind 分派到 office.ts 的适配器。
 * 永不抛异常 —— 解析失败时返回 text='' + warning，由路由写入 meta.warning。
 */
export async function extractText(
  filePath: string,
  name: string,
  mime: string,
  kind: DocKind,
): Promise<ExtractResult> {
  const ext = extOf(name);
  try {
    if (LEGACY_OFFICE[ext]) {
      const reason = LEGACY_OFFICE[ext];
      return {
        kind,
        text: '',
        meta: { bytes: fileSizeSafe(filePath) },
        warning: `${reason}暂不支持直接解析，请在 Office/WPS 里另存为 .docx / .xlsx / .pptx 后重新上传，或在下方粘贴正文。`,
      };
    }

    const buffer = fs.readFileSync(filePath);
    if (!buffer.length) {
      return { kind, text: '', meta: { bytes: 0 }, warning: '文件是空的' };
    }

    let result: OfficeExtractResult;
    switch (kind) {
      case 'docx':
        result = await extractDocx(buffer);
        break;
      case 'xlsx':
        result = await extractXlsx(buffer);
        break;
      case 'pptx':
        result = await extractPptx(buffer);
        break;
      case 'pdf':
        result = await extractPdf(buffer);
        break;
      case 'txt':
      case 'md':
      case 'csv':
      case 'code':
        result = extractPlainText(buffer, ext);
        break;
      default: {
        if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml') {
          result = extractPlainText(buffer, ext);
        } else {
          result = {
            text: '',
            meta: { bytes: buffer.length },
            warning: `暂不支持解析「${ext || mime || '未知'}」格式，可粘贴正文后使用。`,
          };
        }
        break;
      }
    }

    // 兜底清洗：适配器之间可能留下 CRLF / 控制字符
    const text = tidyText(result.text);
    return {
      kind,
      text,
      meta: { ...result.meta, kind, ext, mime },
      warning: result.warning ?? (text ? undefined : '没有抽取到正文，可粘贴正文后使用。'),
    };
  } catch (err) {
    return {
      kind,
      text: '',
      meta: { ext, mime },
      warning: `正文抽取失败：${errorMessage(err)}；可粘贴正文后使用。`,
    };
  }
}

function fileSizeSafe(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

/** 把超长正文切成适合模型上下文的分块（按段落边界，保留原有行为） */
export function chunkText(text: string, maxChars = 6000): string[] {
  const paragraphs = text.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = '';
  for (const paragraph of paragraphs) {
    // 单段本身就超过 maxChars 时按硬长度切开，避免某个超大段落撑爆上下文
    if (paragraph.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      for (let index = 0; index < paragraph.length; index += maxChars) {
        chunks.push(paragraph.slice(index, index + maxChars));
      }
      continue;
    }
    if (current.length + paragraph.length + 2 > maxChars && current) {
      chunks.push(current);
      current = '';
    }
    current += (current ? '\n\n' : '') + paragraph;
  }
  if (current) chunks.push(current);
  return chunks.length ? chunks : [text];
}

/** 把导出内容写到 data/exports，返回文件名（前端拼 /api/exports/<文件名>） */
export function saveExport(name: string, content: string): string {
  fs.mkdirSync(PATHS.exports, { recursive: true });
  const file = `${PATHS.exports}\\${Date.now()}-${safeName(name)}`;
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

export { errorMessage };
