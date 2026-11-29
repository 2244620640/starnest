import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import fs from 'node:fs';
import type { Dirent, Stats as FsStats } from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { zipSync } from 'fflate';
import { getProvider, getSettings, listProviders, logActivity } from '../db.ts';
import { complete } from '../gateway.ts';
import { decodeTextBuffer } from '../services/office.ts';
import { PATHS } from '../env.ts';
import { errorMessage, extOf, now, resolveInside, safeName, TEXT_EXT } from '../utils.ts';
import type { ProviderConfig } from '../../shared/types.ts';

/**
 * 代码工作室 API（owner: docs-code）
 *
 * 所有文件操作都限制在 workspace/（PATHS.workspace）内：
 * - GET    /api/code/tree      目录列表（目录 + 常见文本文件，隐藏 .git / node_modules 等）
 * - GET    /api/code/file      读取文本文件（>512KB 拒绝）
 * - PUT    /api/code/file      写入文件（自动建目录，写前备份到 data/backup/code/）
 * - DELETE /api/code/file      删除文件；目录需 `?recursive=1`（整目录打 zip 备份后删除）
 * - POST   /api/code/mkdir     新建文件夹（递归、幂等）
 * - POST   /api/code/rename    重命名 / 移动文件或目录（文件先备份）
 * - POST   /api/code/apply-preview  应用 unified diff 的预览（内存合并，不写盘）
 * - POST   /api/code/apply     应用 unified diff 并写盘（先备份，失败/冲突不写）
 * - POST   /api/code/run       运行脚本（.py→python / .js/.mjs/.cjs→node / .ts→node --import tsx，30s 超时）
 * - POST   /api/code/assist    AI 辅助（explain/review/refactor/tests/complete，可选返回补丁）
 * - GET    /api/code/ping      健康检查
 */

const MAX_TREE_ITEMS = 500;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_ASSIST_CHARS = 60_000;
const MAX_OUTPUT_CHARS = 200_000;
const RUN_TIMEOUT_MS = 30_000;
const MAX_WRITE_CHARS = 4_000_000;

/** 目录列表中永久隐藏的目录名（.git / 依赖 / 缓存） */
const HIDDEN_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.venv',
  'venv',
  '.idea',
  '.next',
  '.nuxt',
  '.cache',
  '.parcel-cache',
  '.turbo',
]);

/** 没有扩展名但确实是文本的文件名（小写比较） */
const TEXT_LIKE_NAMES = new Set([
  'dockerfile',
  'makefile',
  'procfile',
  'rakefile',
  'gemfile',
  'license',
  'readme',
  'changelog',
  'authors',
  'contributing',
  'cmakelists',
]);

const RUNNABLE_EXT: Record<string, string> = {
  py: 'python',
  js: 'node',
  mjs: 'node',
  cjs: 'node',
  ts: 'node --import tsx',
  mts: 'node --import tsx',
};

const LANGUAGE_BY_EXT: Record<string, string> = {
  py: 'python',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  json: 'json',
  md: 'markdown',
  html: 'html',
  css: 'css',
  scss: 'scss',
  sql: 'sql',
  sh: 'shell',
  bat: 'batch',
  ps1: 'powershell',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'toml',
  go: 'go',
  rs: 'rust',
  java: 'java',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  php: 'php',
  rb: 'ruby',
  vue: 'vue',
  svelte: 'svelte',
};

function languageOf(ext: string): string {
  return LANGUAGE_BY_EXT[ext] ?? (ext || 'text');
}

function isTextLike(name: string): boolean {
  const ext = extOf(name);
  if (ext) return TEXT_EXT.has(ext);
  return TEXT_LIKE_NAMES.has(name.toLowerCase());
}

function isHiddenName(name: string): boolean {
  return HIDDEN_DIRS.has(name) || name.startsWith('.');
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

type Resolved = { ok: true; abs: string; rel: string } | { ok: false; status: number; error: string };

/** 把用户输入的相对路径规范化并校验必须落在 workspace 内 */
function resolveRel(input: unknown): Resolved {
  if (typeof input !== 'string') {
    return { ok: false, status: 400, error: '请提供 path 参数（相对 workspace 的路径）' };
  }
  const raw = input
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  if (raw.split('/').some((segment) => segment === '..')) {
    return { ok: false, status: 400, error: '路径不合法：不允许包含上级目录（..）' };
  }
  const abs = resolveInside(PATHS.workspace, raw);
  if (!abs) {
    return { ok: false, status: 400, error: '路径越界：只能访问 workspace 工作区内的文件' };
  }
  return { ok: true, abs, rel: toRel(abs) };
}

function toRel(abs: string): string {
  const rel = path.relative(PATHS.workspace, abs).split(path.sep).join('/');
  return rel === '.' ? '' : rel;
}

/**
 * 符号链接防护：已经存在的路径解析真实路径后必须仍在工作区内。
 * 路径不存在（PUT 新文件）时，检查最近的已存在祖先目录。
 */
function realPathInsideWorkspace(abs: string): boolean {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync.native(PATHS.workspace);
  } catch {
    return false;
  }
  try {
    const real = fs.realpathSync.native(abs);
    return real === realRoot || real.startsWith(realRoot + path.sep);
  } catch {
    let dir = path.dirname(abs);
    for (let depth = 0; depth < 40; depth += 1) {
      try {
        const real = fs.realpathSync.native(dir);
        return real === realRoot || real.startsWith(realRoot + path.sep);
      } catch {
        const parent = path.dirname(dir);
        if (parent === dir) return false;
        dir = parent;
      }
    }
    return false;
  }
}

/* ------------------------------------------------------------------ unified diff 预览 */

interface DiffHunk {
  oldStart: number;
  oldLines: string[];
  newLines: string[];
  added: number;
  removed: number;
}

interface DiffApplyResult {
  ok: boolean;
  content: string;
  appliedHunks: number;
  rejectedHunks: number;
  added: number;
  removed: number;
  conflicts: Array<{ hunk: number; reason: string }>;
}

/** 解析 unified diff（忽略文件头 / 围栏 / “No newline” 标记） */
function parseUnifiedDiff(diff: string): DiffHunk[] {
  const lines = diff.replace(/\r\n?/g, '\n').split('\n');
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | undefined;
  const hunkHeader = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;
  for (const rawLine of lines) {
    const header = hunkHeader.exec(rawLine);
    if (header) {
      current = { oldStart: Number(header[1]), oldLines: [], newLines: [], added: 0, removed: 0 };
      hunks.push(current);
      continue;
    }
    if (!current) continue;
    if (rawLine.startsWith('\\')) continue; // \ No newline at end of file
    // 文件头/围栏出现时结束当前 hunk（避免把 --- / +++ 当成删除/新增）
    if (rawLine.startsWith('diff ') || rawLine.startsWith('--- ') || rawLine.startsWith('+++ ')) {
      current = undefined;
      continue;
    }
    if (rawLine.startsWith('+')) {
      current.newLines.push(rawLine.slice(1));
      current.added += 1;
    } else if (rawLine.startsWith('-')) {
      current.oldLines.push(rawLine.slice(1));
      current.removed += 1;
    } else if (rawLine.startsWith(' ')) {
      current.oldLines.push(rawLine.slice(1));
      current.newLines.push(rawLine.slice(1));
    } else if (rawLine === '') {
      // diff 末尾空行：结束当前 hunk，避免把空行当上下文
      current = undefined;
    } else {
      current = undefined;
    }
  }
  return hunks;
}

function matchAt(source: string[], start: number, expected: string[]): boolean {
  if (start < 0 || start + expected.length > source.length) return false;
  for (let index = 0; index < expected.length; index += 1) {
    if (source[start + index] !== expected[index]) return false;
  }
  return true;
}

/** 在内存里应用 unified diff；上下文不匹配的 hunk 记为冲突，不写盘 */
function applyUnifiedDiff(source: string, diff: string): DiffApplyResult {
  const hunks = parseUnifiedDiff(diff);
  const sourceLines = source.split('\n');
  const out: string[] = [];
  let cursor = 0;
  let applied = 0;
  let added = 0;
  let removed = 0;
  const conflicts: Array<{ hunk: number; reason: string }> = [];

  for (let index = 0; index < hunks.length; index += 1) {
    const hunk = hunks[index];
    added += hunk.added;
    removed += hunk.removed;
    const oldLength = hunk.oldLines.length;
    const expected = Math.max(0, hunk.oldStart - 1);
    let position = -1;
    if (oldLength === 0) {
      position = Math.min(Math.max(cursor, expected), sourceLines.length);
    } else if (matchAt(sourceLines, expected, hunk.oldLines) && expected >= cursor) {
      position = expected;
    } else {
      for (let offset = 1; offset <= 80 && position === -1; offset += 1) {
        for (const candidate of [expected - offset, expected + offset]) {
          if (candidate < cursor || candidate + oldLength > sourceLines.length) continue;
          if (matchAt(sourceLines, candidate, hunk.oldLines)) {
            position = candidate;
            break;
          }
        }
      }
    }
    if (position === -1) {
      conflicts.push({ hunk: index + 1, reason: '上下文未匹配（文件可能已被修改）' });
      continue;
    }
    out.push(...sourceLines.slice(cursor, position));
    out.push(...hunk.newLines);
    cursor = position + oldLength;
    applied += 1;
  }
  out.push(...sourceLines.slice(cursor));

  return {
    ok: hunks.length > 0 && conflicts.length === 0 && applied > 0,
    content: out.join('\n'),
    appliedHunks: applied,
    rejectedHunks: conflicts.length,
    added,
    removed,
    conflicts,
  };
}

/* ------------------------------ 多文件 patch ------------------------------ */

interface PatchSection {
  path: string;
  text: string;
}

/** 去掉 diff 头里的 a/ b/ 前缀、引号与时间戳；/dev/null → '' */
function normalizePatchPath(raw: string): string {
  const trimmed = raw.trim().replace(/^"|"$/g, '').split('\t')[0].trim();
  if (!trimmed || trimmed === '/dev/null') return '';
  return trimmed.replace(/^[ab]\//, '');
}

/** 把一个 patch 拆成多个文件段落；没有 ---/+++ 头时退化为单文件（用 fallbackPath） */
function splitPatch(diff: string, fallbackPath?: string): { sections: PatchSection[]; hasHeaders: boolean } {
  const lines = diff.replace(/\r\n?/g, '\n').split('\n');
  const sections: PatchSection[] = [];
  let buffer: string[] | null = null;
  let sectionPath = '';
  let pendingOld: string | null = null;
  let sawHeader = false;
  for (const line of lines) {
    const oldMatch = /^---\s+(.+)$/.exec(line);
    if (oldMatch) {
      pendingOld = normalizePatchPath(oldMatch[1]);
      sawHeader = true;
      continue;
    }
    const newMatch = /^\+\+\+\s+(.+)$/.exec(line);
    if (newMatch && pendingOld !== null) {
      if (buffer) sections.push({ path: sectionPath, text: buffer.join('\n') });
      sectionPath = normalizePatchPath(newMatch[1]) || pendingOld;
      buffer = [line];
      pendingOld = null;
      continue;
    }
    if (buffer) buffer.push(line);
  }
  if (buffer) sections.push({ path: sectionPath, text: buffer.join('\n') });
  if (sections.length) return { sections, hasHeaders: true };
  return { sections: [{ path: fallbackPath ?? '', text: diff }], hasHeaders: false };
}

interface PatchFileResult {
  path: string;
  exists: boolean;
  ok: boolean;
  appliedHunks: number;
  rejectedHunks: number;
  added: number;
  removed: number;
  conflicts: Array<{ hunk: number; reason: string }>;
  content: string;
  baseContent: string;
}

interface PatchTotals {
  files: number;
  appliedHunks: number;
  rejectedHunks: number;
  added: number;
  removed: number;
}

/** 把 patch 逐文件在内存里应用（不写盘）；路径全部过 resolveInside + realpath 校验 */
function applyPatchToFiles(
  diff: string,
  fallbackPath?: string,
): { files: PatchFileResult[]; multi: boolean; totals: PatchTotals } | { error: string; status: number } {
  const { sections, hasHeaders } = splitPatch(diff, fallbackPath);
  if (!sections.length || (!hasHeaders && !sections[0]?.path)) {
    return { error: '补丁缺少文件头（---/+++），或请提供 path 指定目标文件', status: 400 };
  }
  const files: PatchFileResult[] = [];
  for (const section of sections) {
    const resolved = resolveRel(section.path);
    if (!resolved.ok) return { error: `补丁里的路径不合法：${section.path}`, status: 400 };
    if (!resolved.rel) return { error: '补丁里存在空文件路径（/dev/null）', status: 400 };
    if (!realPathInsideWorkspace(resolved.abs)) {
      return { error: `拒绝访问：${resolved.rel} 指向工作区之外`, status: 403 };
    }
    let exists = false;
    let baseContent = '';
    if (fs.existsSync(resolved.abs)) {
      const file = readTextFile(resolved.rel);
      if (!file.ok) return { error: file.error, status: file.status };
      exists = true;
      baseContent = file.content;
    }
    if (baseContent.length > 400_000) {
      return { error: `文件过大：${resolved.rel}（>400k 字符）`, status: 413 };
    }
    const result = applyUnifiedDiff(baseContent, section.text);
    files.push({
      path: resolved.rel,
      exists,
      ok: result.ok,
      appliedHunks: result.appliedHunks,
      rejectedHunks: result.rejectedHunks,
      added: result.added,
      removed: result.removed,
      conflicts: result.conflicts,
      content: result.content,
      baseContent,
    });
  }
  const totals: PatchTotals = {
    files: files.length,
    appliedHunks: files.reduce((sum, file) => sum + file.appliedHunks, 0),
    rejectedHunks: files.reduce((sum, file) => sum + file.rejectedHunks, 0),
    added: files.reduce((sum, file) => sum + file.added, 0),
    removed: files.reduce((sum, file) => sum + file.removed, 0),
  };
  return { files, multi: hasHeaders && files.length > 1, totals };
}

/** 预览响应里的文件摘要（不含正文，避免大 payload） */
function patchFileSummary(file: PatchFileResult): Record<string, unknown> {
  return {
    path: file.path,
    exists: file.exists,
    ok: file.ok,
    appliedHunks: file.appliedHunks,
    rejectedHunks: file.rejectedHunks,
    added: file.added,
    removed: file.removed,
    originalChars: file.baseContent.length,
    resultChars: file.content.length,
    conflicts: file.conflicts,
  };
}

function backupFile(abs: string, rel: string): string | undefined {
  try {
    const dir = path.join(PATHS.data, 'backup', 'code');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = `${stamp}-${safeName(rel.replace(/\//g, '__')) || 'file'}`;
    fs.copyFileSync(abs, path.join(dir, name));
    return name;
  } catch {
    return undefined;
  }
}

/** 目录备份上限：超过 50MB 拒绝打包，提示用户手动备份 */
const MAX_DIR_BACKUP_BYTES = 50 * 1024 * 1024;

interface DirBackupResult {
  backup?: string;
  files: number;
  bytes: number;
  error?: string;
}

/** 把目录打包成 zip 备份到 data/backup/code/（符号链接跳过，避免越界/递归） */
function backupDirectory(absDir: string, rel: string): DirBackupResult {
  const entries: Record<string, Uint8Array> = {};
  let files = 0;
  let bytes = 0;
  try {
    const walk = (dir: string): void => {
      for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
        const child = path.join(dir, dirent.name);
        if (dirent.isSymbolicLink()) continue;
        if (dirent.isDirectory()) {
          walk(child);
          continue;
        }
        if (!dirent.isFile()) continue;
        const size = fs.statSync(child).size;
        bytes += size;
        if (bytes > MAX_DIR_BACKUP_BYTES) {
          throw new Error('目录超过 50MB，请先手动备份后再删除');
        }
        const relChild = path.relative(absDir, child).split(path.sep).join('/');
        entries[relChild] = new Uint8Array(fs.readFileSync(child));
        files += 1;
      }
    };
    walk(absDir);
    if (!files) return { files: 0, bytes: 0 };
    const zipped = zipSync(entries, { level: 6 });
    const dir = path.join(PATHS.data, 'backup', 'code');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = `${stamp}-${safeName(rel.replace(/\//g, '__')) || 'dir'}.zip`;
    fs.writeFileSync(path.join(dir, name), zipped);
    return { backup: name, files, bytes };
  } catch (err) {
    return { files, bytes, error: errorMessage(err) };
  }
}

interface ReadFileOk {
  ok: true;
  abs: string;
  rel: string;
  content: string;
  size: number;
  encoding: string;
  mtime: number;
}
type ReadFileResult = ReadFileOk | { ok: false; status: number; error: string };

/** 读取文本文件（GET /file 与 AI assist 共用） */
function readTextFile(input: unknown): ReadFileResult {
  const resolved = resolveRel(input);
  if (!resolved.ok) return resolved;
  if (!resolved.rel) return { ok: false, status: 400, error: '请指定具体文件路径' };
  const { abs, rel } = resolved;
  let stat: FsStats;
  try {
    stat = fs.statSync(abs);
  } catch {
    return { ok: false, status: 404, error: `文件不存在：${rel}` };
  }
  if (stat.isDirectory()) {
    return { ok: false, status: 400, error: `「${rel}」是目录，请指定文件` };
  }
  if (!realPathInsideWorkspace(abs)) {
    return { ok: false, status: 403, error: '拒绝访问：该路径指向工作区之外' };
  }
  if (stat.size > MAX_FILE_BYTES) {
    return {
      ok: false,
      status: 413,
      error: `文件 ${formatSize(stat.size)} 超过 512KB 上限，代码工作室只处理较小的文本文件`,
    };
  }
  const buffer = fs.readFileSync(abs);
  const decoded = decodeTextBuffer(buffer);
  if (decoded.binary) {
    return { ok: false, status: 415, error: `「${rel}」看起来是二进制文件，只能打开文本文件` };
  }
  return {
    ok: true,
    abs,
    rel,
    content: decoded.text,
    size: stat.size,
    encoding: decoded.encoding,
    mtime: stat.mtimeMs,
  };
}

/* ------------------------------------------------------------------ 运行 */

function killTree(child: ChildProcess): void {
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    /* 忽略终止失败 */
  }
}

/** python 解释器：优先环境变量 STARNEST_PYTHON，其次 python / python3 */
function pythonCommand(): string {
  return process.env.STARNEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
}

/** tsx 的 loader 入口（绝对路径 → file URL），供 node --import 使用 */
function tsxImportSpecifier(): string | undefined {
  const candidates = [
    path.join(PATHS.root, 'node_modules', 'tsx', 'dist', 'loader.mjs'),
    path.join(PATHS.root, 'node_modules', 'tsx', 'dist', 'esm', 'index.mjs'),
  ];
  const hit = candidates.find((file) => fs.existsSync(file));
  return hit ? pathToFileURL(hit).href : undefined;
}

function runCommand(rel: string, abs: string): { command: string; args: string[] } | { error: string } {
  const ext = extOf(rel);
  if (ext === 'py') return { command: pythonCommand(), args: [abs] };
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs') return { command: process.execPath, args: [abs] };
  if (ext === 'ts' || ext === 'mts') {
    const spec = tsxImportSpecifier();
    if (!spec) return { error: '没有找到 tsx：请先安装依赖（项目自带的 node_modules 里应该有 tsx）' };
    return { command: process.execPath, args: ['--import', spec, abs] };
  }
  return {
    error: `不支持运行 .${ext || '无扩展名'} 文件：只支持 .py（python）、.js/.mjs/.cjs（node）、.ts（node --import tsx）`,
  };
}

interface RunOutcome {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  durationMs: number;
  timedOut: boolean;
  command: string;
}

async function executeScript(rel: string, abs: string): Promise<RunOutcome> {
  const resolved = runCommand(rel, abs);
  if ('error' in resolved) {
    return { ok: false, stdout: '', stderr: resolved.error, code: null, durationMs: 0, timedOut: false, command: '' };
  }
  const { command, args } = resolved;
  const startedAt = now();
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let spawnError: string | undefined;

  const cap = (value: string): string =>
    value.length > MAX_OUTPUT_CHARS ? `${value.slice(0, MAX_OUTPUT_CHARS)}\n…（输出过长，已截断）` : value;

  let child: ChildProcess;
  try {
    child = spawn(command, args, {
      cwd: path.dirname(abs),
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        PYTHONUNBUFFERED: '1',
        FORCE_COLOR: '0',
        NO_COLOR: '1',
      },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return {
      ok: false,
      stdout: '',
      stderr: `启动进程失败：${errorMessage(err)}`,
      code: null,
      durationMs: now() - startedAt,
      timedOut: false,
      command,
    };
  }

  child.stdout?.on('data', (chunk: Buffer) => {
    stdout = cap(stdout + chunk.toString('utf8'));
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = cap(stderr + chunk.toString('utf8'));
  });

  const exit = await new Promise<number | null>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, RUN_TIMEOUT_MS);
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code);
    };
    child.once('error', (err) => {
      spawnError = errorMessage(err);
      finish(null);
    });
    child.once('close', (code) => finish(code));
  });

  if (spawnError) {
    const hint =
      command === 'python' || command === 'python3'
        ? '（没有找到 python 解释器：安装 Python 后重试，或用环境变量 STARNEST_PYTHON 指定路径）'
        : command === process.execPath
          ? '（Node 解释器启动失败）'
          : '';
    stderr = `${stderr}${stderr ? '\n' : ''}进程启动失败：${spawnError}${hint}`;
  }

  const ok = exit === 0 && !timedOut && !spawnError;
  logActivity('code', `运行 ${rel} → ${timedOut ? '超时终止' : ok ? '成功' : `失败（退出码 ${exit ?? '无'}）`}`, {
    path: rel,
    durationMs: now() - startedAt,
  });

  return {
    ok,
    stdout,
    stderr,
    code: exit,
    durationMs: now() - startedAt,
    timedOut,
    command: `${path.basename(command)} ${args.map((arg) => (arg === abs ? rel : arg)).join(' ')}`,
  };
}

/* ------------------------------------------------------------------ AI 辅助 */

const ASSIST_ACTIONS = ['explain', 'review', 'refactor', 'tests', 'complete'] as const;
type AssistAction = (typeof ASSIST_ACTIONS)[number];

const ASSIST_LABELS: Record<AssistAction, string> = {
  explain: '解释',
  review: '审查',
  refactor: '重构',
  tests: '测试',
  complete: '补全',
};

const ASSIST_PROMPTS: Record<AssistAction, string> = {
  explain:
    '请解释这个文件：1) 它做什么（一句话总结）；2) 关键函数 / 数据流；3) 复杂度与性能注意点；4) 潜在的坑与改进建议。用中文 Markdown，不要逐行复述代码。',
  review:
    '请对这个文件做 code review：按「严重 / 中等 / 建议」三级列出问题，每条写明所在函数（或行号）、为什么是问题、怎么改；最后给一段总体评价。全部用中文 Markdown。',
  refactor:
    '请重构这个文件：先列 3-6 条重构要点；然后输出 unified diff 补丁（放在 ```diff 代码块里，a/<路径> 与 b/<路径> 格式），补丁要能直接 apply，不要省略上下文。',
  tests:
    '请为这个文件生成可运行的测试：说明测试框架与运行命令，然后给出完整测试文件内容（用代码块），覆盖正常路径、边界条件与错误分支。',
  complete:
    '请补全这个文件里未完成的部分（TODO、空函数、被截断的逻辑）。如果需要给出整文件替换：先写「完整文件如下」，再用一个代码块给出完整新文件；否则只给需要改动的片段并解释原因。',
};

interface ParsedPatch {
  type: 'diff' | 'replace';
  content: string;
  path: string;
}

function extractPatch(text: string, rel: string): ParsedPatch | undefined {
  const diff = /```diff\s*\r?\n([\s\S]*?)```/i.exec(text);
  if (diff && diff[1].trim()) return { type: 'diff', content: diff[1].replace(/\s+$/, ''), path: rel };
  const replace = /(?:完整文件如下|完整文件|whole file|full file)[^\n]*\r?\n+\s*```[^\n]*\r?\n([\s\S]*?)```/i.exec(text);
  if (replace && replace[1].trim()) return { type: 'replace', content: replace[1].replace(/\s+$/, ''), path: rel };
  return undefined;
}

interface AssistTarget {
  provider: ProviderConfig;
  modelId: string;
  modelLabel: string;
  demo: boolean;
}

function pickAssistTarget(
  bodyProviderId?: string,
  bodyModel?: string,
): { target?: AssistTarget; error?: { status: number; message: string } } {
  const settings = getSettings();
  if (bodyProviderId && !getProvider(bodyProviderId)) {
    return { error: { status: 404, message: `指定的模型厂商不存在：${bodyProviderId}` } };
  }
  const candidates = [bodyProviderId, settings.defaultDocProviderId, settings.defaultChatProviderId].filter(
    (id): id is string => Boolean(id),
  );
  let provider: ProviderConfig | undefined;
  for (const id of new Set(candidates)) {
    const found = getProvider(id);
    if (found && found.enabled) {
      provider = found;
      break;
    }
  }
  if (!provider) {
    provider =
      listProviders().find(
        (p) => p.enabled && (p.kind === 'mock' || p.models.some((m) => m.capabilities.includes('chat'))),
      ) ?? undefined;
  }
  if (!provider) {
    return {
      error: {
        status: 503,
        message: '还没有可用的模型厂商：请到「设置 → 模型与厂商」启用一个厂商（内置演示引擎也可以）',
      },
    };
  }
  const wanted = bodyModel ?? settings.defaultDocModel ?? settings.defaultChatModel ?? '';
  const model =
    provider.models.find((m) => m.id === wanted) ??
    provider.models.find((m) => m.capabilities.includes('chat')) ??
    provider.models[0];
  if (!model) return { error: { status: 503, message: `厂商「${provider.name}」还没有配置可用模型` } };
  return { target: { provider, modelId: model.id, modelLabel: model.label, demo: provider.kind === 'mock' } };
}

/* ------------------------------------------------------------------ 路由 */

export default async function codeRoutes(app: FastifyInstance) {
  /** 健康检查（index.ts 已注册本路由文件） */
  app.get('/api/code/ping', async () => ({ ok: true, module: 'code', implemented: true }));

  /** 目录列表 */
  app.get('/api/code/tree', async (req, reply) => {
    const query = (req.query ?? {}) as { path?: string };
    const resolved = resolveRel(query.path ?? '');
    if (!resolved.ok) return reply.code(resolved.status).send({ error: resolved.error });
    const { abs, rel } = resolved;
    let stat: FsStats;
    try {
      stat = fs.statSync(abs);
    } catch {
      return reply.code(404).send({ error: rel ? `目录不存在：${rel}` : '工作区目录不存在' });
    }
    if (!stat.isDirectory()) return reply.code(400).send({ error: `「${rel}」是文件，不是目录` });
    if (!realPathInsideWorkspace(abs)) return reply.code(403).send({ error: '拒绝访问：该路径指向工作区之外' });

    const dirs: Array<{ name: string; path: string; type: 'dir' }> = [];
    const files: Array<{ name: string; path: string; type: 'file'; size: number; ext: string; mtime: number }> = [];
    let omitted = 0;
    let dirents: Dirent[];
    try {
      dirents = fs.readdirSync(abs, { withFileTypes: true });
    } catch (err) {
      return reply.code(500).send({ error: `读取目录失败：${errorMessage(err)}` });
    }
    for (const dirent of dirents) {
      const name = dirent.name;
      if (isHiddenName(name)) {
        omitted += 1;
        continue;
      }
      const childAbs = path.join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      let isDir = dirent.isDirectory();
      let isFile = dirent.isFile();
      if (dirent.isSymbolicLink()) {
        try {
          const linked = fs.statSync(childAbs);
          isDir = linked.isDirectory();
          isFile = linked.isFile();
          if (!realPathInsideWorkspace(childAbs)) {
            omitted += 1;
            continue;
          }
        } catch {
          omitted += 1;
          continue;
        }
      }
      if (isDir) {
        dirs.push({ name, path: childRel, type: 'dir' });
      } else if (isFile && isTextLike(name)) {
        let size = 0;
        let mtime = 0;
        try {
          const childStat = fs.statSync(childAbs);
          size = childStat.size;
          mtime = childStat.mtimeMs;
        } catch {
          /* 读取失败时保留 0 */
        }
        files.push({ name, path: childRel, type: 'file', size, ext: extOf(name), mtime });
      } else {
        omitted += 1;
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
    files.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
    const all = [...dirs, ...files];
    const total = all.length;
    const entries = all.slice(0, MAX_TREE_ITEMS);
    const parent = rel ? (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '') : null;

    return {
      path: rel,
      parent,
      workspace: 'workspace',
      entries,
      total,
      truncated: total > entries.length,
      hidden: omitted,
    };
  });

  /** 读取文本文件 */
  app.get('/api/code/file', async (req, reply) => {
    const query = (req.query ?? {}) as { path?: string };
    const result = readTextFile(query.path);
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    const ext = extOf(result.rel);
    return {
      path: result.rel,
      name: path.basename(result.rel),
      size: result.size,
      ext,
      language: languageOf(ext),
      encoding: result.encoding,
      content: result.content,
      mtime: result.mtime,
      runnable: Boolean(RUNNABLE_EXT[ext]),
      runner: RUNNABLE_EXT[ext] ?? null,
    };
  });

  /** 写入文件（自动建目录 + 备份旧内容） */
  app.put('/api/code/file', async (req, reply) => {
    const parsed = z
      .object({
        path: z.string().min(1, '请提供文件路径').max(600),
        content: z.string().max(MAX_WRITE_CHARS, '内容过大（单文件最多 400 万字符）'),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '参数不合法' });
    const resolved = resolveRel(parsed.data.path);
    if (!resolved.ok) return reply.code(resolved.status).send({ error: resolved.error });
    if (!resolved.rel) return reply.code(400).send({ error: '请提供具体文件路径（例如 hello.py 或 src/demo.ts）' });
    const { abs, rel } = resolved;
    if (!realPathInsideWorkspace(abs)) return reply.code(403).send({ error: '拒绝访问：该路径指向工作区之外' });

    let exists = false;
    try {
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) return reply.code(400).send({ error: `「${rel}」是目录，不能当作文件写入` });
      exists = true;
    } catch {
      exists = false;
    }

    const backup = exists ? backupFile(abs, rel) : undefined;
    try {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, parsed.data.content, 'utf8');
    } catch (err) {
      return reply.code(500).send({ error: `写入文件失败：${errorMessage(err)}` });
    }
    logActivity('code', `${exists ? '保存' : '新建'}文件 ${rel}`, {
      path: rel,
      bytes: Buffer.byteLength(parsed.data.content, 'utf8'),
      backup,
    });
    return {
      ok: true,
      path: rel,
      size: Buffer.byteLength(parsed.data.content, 'utf8'),
      chars: parsed.data.content.length,
      created: !exists,
      backup,
    };
  });

  /** 删除文件（先备份） */
  app.delete('/api/code/file', async (req, reply) => {
    const query = (req.query ?? {}) as { path?: string; recursive?: string };
    const resolved = resolveRel(query.path);
    if (!resolved.ok) return reply.code(resolved.status).send({ error: resolved.error });
    if (!resolved.rel) return reply.code(400).send({ error: '请指定要删除的文件路径' });
    const { abs, rel } = resolved;
    let stat: FsStats;
    try {
      stat = fs.statSync(abs);
    } catch {
      return reply.code(404).send({ error: `文件不存在：${rel}` });
    }
    if (!realPathInsideWorkspace(abs)) return reply.code(403).send({ error: '拒绝访问：该路径指向工作区之外' });

    // 目录：必须显式 recursive=1（前端确认弹窗后传），整目录打 zip 备份再删
    if (stat.isDirectory()) {
      if (query.recursive !== '1' && query.recursive !== 'true') {
        return reply.code(400).send({ error: '删除目录需要确认：请带上 recursive=1' });
      }
      if (!rel) return reply.code(400).send({ error: '不能删除工作区根目录' });
      const backup = backupDirectory(abs, rel);
      if (backup.error) return reply.code(413).send({ error: backup.error });
      try {
        fs.rmSync(abs, { recursive: true, force: true });
      } catch (err) {
        return reply.code(500).send({ error: `删除目录失败：${errorMessage(err)}` });
      }
      logActivity('code', `删除目录 ${rel}（${backup.files} 个文件已打包备份）`, {
        path: rel,
        type: 'dir',
        files: backup.files,
        bytes: backup.bytes,
        backup: backup.backup,
      });
      return { ok: true, path: rel, type: 'dir', backup: backup.backup, files: backup.files, bytes: backup.bytes };
    }

    const backup = backupFile(abs, rel);
    try {
      fs.unlinkSync(abs);
    } catch (err) {
      return reply.code(500).send({ error: `删除失败：${errorMessage(err)}` });
    }
    logActivity('code', `删除文件 ${rel}`, { path: rel, type: 'file', backup });
    return { ok: true, path: rel, type: 'file', backup };
  });

  /** 新建文件夹（递归创建；已存在且是目录时视为成功） */
  app.post('/api/code/mkdir', async (req, reply) => {
    const parsed = z.object({ path: z.string().min(1, '请提供目录路径').max(600) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '参数不合法' });
    const resolved = resolveRel(parsed.data.path);
    if (!resolved.ok) return reply.code(resolved.status).send({ error: resolved.error });
    if (!resolved.rel) return reply.code(400).send({ error: '请提供具体目录路径，例如 src/utils' });
    const { abs, rel } = resolved;
    if (!realPathInsideWorkspace(abs)) return reply.code(403).send({ error: '拒绝访问：该路径指向工作区之外' });
    if (fs.existsSync(abs)) {
      const stat = fs.statSync(abs);
      if (!stat.isDirectory()) return reply.code(400).send({ error: `同名文件已存在：${rel}` });
      return { ok: true, path: rel, created: false };
    }
    try {
      fs.mkdirSync(abs, { recursive: true });
    } catch (err) {
      return reply.code(500).send({ error: `新建文件夹失败：${errorMessage(err)}` });
    }
    logActivity('code', `新建文件夹 ${rel}`, { path: rel });
    return { ok: true, path: rel, created: true };
  });

  /** 重命名 / 移动文件或目录（文件先备份到 data/backup/code/；目录不做整目录备份） */
  app.post('/api/code/rename', async (req, reply) => {
    const parsed = z
      .object({
        from: z.string().min(1, '请提供原路径').max(600),
        to: z.string().min(1, '请提供新路径').max(600),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '参数不合法' });
    const fromResolved = resolveRel(parsed.data.from);
    if (!fromResolved.ok) return reply.code(fromResolved.status).send({ error: fromResolved.error });
    const toResolved = resolveRel(parsed.data.to);
    if (!toResolved.ok) return reply.code(toResolved.status).send({ error: toResolved.error });
    if (!fromResolved.rel || !toResolved.rel) {
      return reply.code(400).send({ error: '原路径与新路径都必须是工作区内的具体路径' });
    }
    const { abs: fromAbs, rel: fromRel } = fromResolved;
    const { abs: toAbs, rel: toRel } = toResolved;
    if (fromRel === toRel) return reply.code(400).send({ error: '新路径与原路径相同' });
    let stat: FsStats;
    try {
      stat = fs.statSync(fromAbs);
    } catch {
      return reply.code(404).send({ error: `路径不存在：${fromRel}` });
    }
    if (!realPathInsideWorkspace(fromAbs)) return reply.code(403).send({ error: '拒绝访问：原路径指向工作区之外' });
    if (!realPathInsideWorkspace(toAbs)) return reply.code(403).send({ error: '拒绝访问：目标路径指向工作区之外' });
    if (stat.isDirectory() && (toRel === fromRel || toRel.startsWith(`${fromRel}/`))) {
      return reply.code(400).send({ error: '不能把目录移动到它自己内部' });
    }
    if (fs.existsSync(toAbs)) return reply.code(409).send({ error: `目标已存在：${toRel}` });

    const isDir = stat.isDirectory();
    const backup = isDir ? undefined : backupFile(fromAbs, fromRel);
    try {
      fs.mkdirSync(path.dirname(toAbs), { recursive: true });
      fs.renameSync(fromAbs, toAbs);
    } catch (err) {
      return reply.code(500).send({ error: `重命名失败：${errorMessage(err)}` });
    }
    logActivity('code', `重命名 ${fromRel} → ${toRel}`, { from: fromRel, to: toRel, type: isDir ? 'dir' : 'file', backup });
    return { ok: true, from: fromRel, to: toRel, type: isDir ? 'dir' : 'file', backup };
  });

  /**
   * 应用 unified diff 的「预览」：只在内存里合并，返回结果给前端确认，绝不写盘。
   * 支持一个 patch 内含多个 `---/+++` 文件段落；没有文件头时用 `path` 指定单文件。
   */
  app.post('/api/code/apply-preview', async (req, reply) => {
    const parsed = z
      .object({
        path: z.string().max(600).optional(),
        diff: z.string().min(1, '请提供 diff 内容').max(400_000),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '参数不合法' });
    const patch = applyPatchToFiles(parsed.data.diff, parsed.data.path);
    if ('error' in patch) return reply.code(patch.status).send({ error: patch.error });
    logActivity('code', `预览 diff（${patch.files.length} 个文件，应用 ${patch.totals.appliedHunks} / 冲突 ${patch.totals.rejectedHunks}）`, {
      files: patch.files.map((file) => file.path),
      applied: patch.totals.appliedHunks,
      rejected: patch.totals.rejectedHunks,
    });
    const fileSummaries = patch.files.map(patchFileSummary);
    if (!patch.multi) {
      const only = patch.files[0];
      return {
        path: only.path,
        ok: only.ok,
        content: only.content,
        appliedHunks: only.appliedHunks,
        rejectedHunks: only.rejectedHunks,
        added: only.added,
        removed: only.removed,
        conflicts: only.conflicts,
        originalChars: only.baseContent.length,
        resultChars: only.content.length,
        multi: false,
        files: fileSummaries,
        totals: patch.totals,
      };
    }
    return { ok: patch.files.every((file) => file.ok), multi: true, files: fileSummaries, totals: patch.totals };
  });

  /**
   * 应用 unified diff 并真实写盘：支持多文件（逐文件备份/写盘，任一文件冲突则全部不写）。
   * 写入过程中若某个文件失败，会把已写文件回滚到原内容。
   */
  app.post('/api/code/apply', async (req, reply) => {
    const parsed = z
      .object({
        path: z.string().max(600).optional(),
        diff: z.string().min(1, '请提供 diff 内容').max(400_000),
        /** 预览时的文件内容；仅单文件时用于检测陈旧内容 */
        baseContent: z.string().max(400_000).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '参数不合法' });
    const patch = applyPatchToFiles(parsed.data.diff, parsed.data.path);
    if ('error' in patch) return reply.code(patch.status).send({ error: patch.error });

    if (typeof parsed.data.baseContent === 'string' && patch.files.length === 1 && patch.files[0].baseContent !== parsed.data.baseContent) {
      return reply.code(409).send({ error: '文件内容已变化（可能在预览后被修改），请重新生成/预览补丁' });
    }
    const blocked = patch.files.filter((file) => !file.ok);
    if (blocked.length) {
      return reply.code(409).send({
        error: `${blocked.length} 个文件有冲突或无可应用 hunk，未写入任何文件`,
        files: patch.files.map(patchFileSummary),
        totals: patch.totals,
      });
    }

    // 写盘：先计算绝对路径并保存原内容用于失败回滚
    const plans = patch.files.map((file) => {
      const abs = resolveInside(PATHS.workspace, file.path);
      if (!abs) throw new Error(`路径越界：${file.path}`);
      return { file, abs, existed: file.exists, original: file.exists ? file.baseContent : null, backup: undefined as string | undefined };
    });
    const written: Array<{ path: string; backup?: string; added: number; removed: number; bytes: number }> = [];
    try {
      for (const plan of plans) {
        plan.backup = plan.existed ? backupFile(plan.abs, plan.file.path) : undefined;
        fs.mkdirSync(path.dirname(plan.abs), { recursive: true });
        fs.writeFileSync(plan.abs, plan.file.content, 'utf8');
        written.push({
          path: plan.file.path,
          backup: plan.backup,
          added: plan.file.added,
          removed: plan.file.removed,
          bytes: Buffer.byteLength(plan.file.content, 'utf8'),
        });
      }
    } catch (err) {
      // 回滚：已写文件恢复原内容，新建文件删除
      for (const plan of plans) {
        try {
          if (plan.existed && plan.original !== null) fs.writeFileSync(plan.abs, plan.original, 'utf8');
          else if (!plan.existed && fs.existsSync(plan.abs)) fs.unlinkSync(plan.abs);
        } catch {
          /* 回滚尽力而为 */
        }
      }
      return reply.code(500).send({ error: `写入失败（已回滚）：${errorMessage(err)}` });
    }

    for (const item of written) {
      logActivity('code', `应用 diff ${item.path}（+${item.added} / -${item.removed}）`, { path: item.path, backup: item.backup });
    }
    const single = patch.files.length === 1 ? patch.files[0] : undefined;
    return {
      ok: true,
      multi: patch.multi,
      files: written,
      totals: patch.totals,
      ...(single
        ? {
            path: single.path,
            backup: written[0]?.backup,
            appliedHunks: single.appliedHunks,
            added: single.added,
            removed: single.removed,
            bytes: written[0]?.bytes,
            chars: single.content.length,
            content: single.content,
          }
        : {}),
    };
  });

  /** 复制文件 / 目录（目标必须不存在；目录递归复制，跳过符号链接，>50MB 拒绝） */
  app.post('/api/code/copy', async (req, reply) => {
    const parsed = z
      .object({
        from: z.string().min(1, '请提供原路径').max(600),
        to: z.string().min(1, '请提供目标路径').max(600),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '参数不合法' });
    const fromResolved = resolveRel(parsed.data.from);
    if (!fromResolved.ok) return reply.code(fromResolved.status).send({ error: fromResolved.error });
    const toResolved = resolveRel(parsed.data.to);
    if (!toResolved.ok) return reply.code(toResolved.status).send({ error: toResolved.error });
    if (!fromResolved.rel || !toResolved.rel) {
      return reply.code(400).send({ error: '原路径与目标路径都必须是工作区内的具体路径' });
    }
    const { abs: fromAbs, rel: fromRel } = fromResolved;
    const { abs: toAbs, rel: toRel } = toResolved;
    if (fromRel === toRel) return reply.code(400).send({ error: '目标路径与原路径相同' });
    let stat: FsStats;
    try {
      stat = fs.statSync(fromAbs);
    } catch {
      return reply.code(404).send({ error: `路径不存在：${fromRel}` });
    }
    if (!realPathInsideWorkspace(fromAbs)) return reply.code(403).send({ error: '拒绝访问：原路径指向工作区之外' });
    if (!realPathInsideWorkspace(toAbs)) return reply.code(403).send({ error: '拒绝访问：目标路径指向工作区之外' });
    if (stat.isDirectory() && (toRel === fromRel || toRel.startsWith(`${fromRel}/`))) {
      return reply.code(400).send({ error: '不能把目录复制到它自己内部' });
    }
    if (fs.existsSync(toAbs)) return reply.code(409).send({ error: `目标已存在：${toRel}` });

    let files = 0;
    let bytes = 0;
    let totalBytes = 0;
    const copyTree = (src: string, dest: string): void => {
      for (const dirent of fs.readdirSync(src, { withFileTypes: true })) {
        const srcChild = path.join(src, dirent.name);
        const destChild = path.join(dest, dirent.name);
        if (dirent.isSymbolicLink()) continue;
        if (dirent.isDirectory()) {
          fs.mkdirSync(destChild, { recursive: true });
          copyTree(srcChild, destChild);
          continue;
        }
        if (!dirent.isFile()) continue;
        const size = fs.statSync(srcChild).size;
        totalBytes += size;
        if (totalBytes > MAX_DIR_BACKUP_BYTES) throw new Error('复制的目录超过 50MB，已中止');
        fs.mkdirSync(path.dirname(destChild), { recursive: true });
        fs.copyFileSync(srcChild, destChild);
        files += 1;
        bytes += size;
      }
    };
    try {
      if (stat.isDirectory()) {
        fs.mkdirSync(toAbs, { recursive: true });
        copyTree(fromAbs, toAbs);
      } else {
        fs.mkdirSync(path.dirname(toAbs), { recursive: true });
        fs.copyFileSync(fromAbs, toAbs);
        files = 1;
        bytes = stat.size;
      }
    } catch (err) {
      try {
        fs.rmSync(toAbs, { recursive: true, force: true });
      } catch {
        /* 清理尽力而为 */
      }
      return reply.code(500).send({ error: `复制失败：${errorMessage(err)}` });
    }
    logActivity('code', `复制 ${fromRel} → ${toRel}（${files} 个文件）`, { from: fromRel, to: toRel, type: stat.isDirectory() ? 'dir' : 'file', files });
    return { ok: true, from: fromRel, to: toRel, type: stat.isDirectory() ? 'dir' : 'file', files, bytes };
  });

  /** 运行脚本（捕获 stdout/stderr，30 秒超时） */

  /** 运行脚本（捕获 stdout/stderr，30 秒超时） */
  app.post('/api/code/run', async (req, reply) => {
    const parsed = z.object({ path: z.string().min(1, '请提供要运行的脚本路径').max(600) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '参数不合法' });
    const resolved = resolveRel(parsed.data.path);
    if (!resolved.ok) return reply.code(resolved.status).send({ error: resolved.error });
    if (!resolved.rel) return reply.code(400).send({ error: '请指定要运行的脚本路径' });
    const { abs, rel } = resolved;
    let stat: FsStats;
    try {
      stat = fs.statSync(abs);
    } catch {
      return reply.code(404).send({ error: `脚本不存在：${rel}` });
    }
    if (stat.isDirectory()) return reply.code(400).send({ error: '目标是目录，不能运行' });
    if (!realPathInsideWorkspace(abs)) return reply.code(403).send({ error: '拒绝访问：该路径指向工作区之外' });
    const ext = extOf(rel);
    if (!RUNNABLE_EXT[ext]) {
      return reply.code(400).send({
        error: `不支持运行 .${ext || '无扩展名'} 文件：只支持 .py（python）、.js/.mjs/.cjs（node）、.ts（node --import tsx）`,
        supported: Object.keys(RUNNABLE_EXT),
      });
    }
    const outcome = await executeScript(rel, abs);
    return { ...outcome, path: rel, runner: RUNNABLE_EXT[ext], timeoutMs: RUN_TIMEOUT_MS };
  });

  /** AI 辅助：解释 / 审查 / 重构 / 生成测试 / 补全（可选返回补丁） */
  app.post('/api/code/assist', async (req, reply) => {
    const parsed = z
      .object({
        path: z.string().min(1).max(600),
        action: z.enum(ASSIST_ACTIONS),
        instruction: z.string().max(2000).optional(),
        providerId: z.string().max(80).optional(),
        model: z.string().max(120).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '参数不合法' });
    const { action, instruction } = parsed.data;

    const file = readTextFile(parsed.data.path);
    if (!file.ok) return reply.code(file.status).send({ error: file.error });
    const trimmed = file.content.length > MAX_ASSIST_CHARS;
    const code = trimmed ? file.content.slice(0, MAX_ASSIST_CHARS) : file.content;
    if (!code.trim()) return reply.code(422).send({ error: '文件是空的，没有可分析的代码' });

    const picked = pickAssistTarget(parsed.data.providerId, parsed.data.model);
    if (picked.error) return reply.code(picked.error.status).send({ error: picked.error.message });
    const { provider, modelId, modelLabel, demo } = picked.target!;

    const ext = extOf(file.rel);
    const userPrompt = [
      `文件路径：${file.rel}`,
      `语言：${languageOf(ext)}`,
      `动作：${ASSIST_LABELS[action]}（${action}）`,
      instruction?.trim() ? `用户补充要求：${instruction.trim()}` : '',
      trimmed ? `（注：文件过长，只提供了前 ${MAX_ASSIST_CHARS} 字，共 ${file.content.length} 字）` : '',
      '',
      '===== 文件内容开始 =====',
      code,
      '===== 文件内容结束 =====',
      '',
      ASSIST_PROMPTS[action],
    ]
      .filter(Boolean)
      .join('\n');

    try {
      const result = await complete(
        provider,
        modelId,
        [
          {
            role: 'system',
            content:
              '你是星巢代码工作室的工程助手。输出中文 Markdown，代码块必须标注语言，不要编造不存在的依赖或文件。',
          },
          { role: 'user', content: userPrompt },
        ],
        { temperature: 0.2, maxTokens: 4000 },
      );
      const patch = extractPatch(result.text, file.rel);
      logActivity('code', `AI ${ASSIST_LABELS[action]} ${file.rel}`, {
        path: file.rel,
        model: `${provider.name} / ${modelLabel}`,
        patch: patch?.type ?? null,
      });
      return {
        text: result.text,
        action,
        path: file.rel,
        patch,
        usage: result.usage,
        provider: { id: provider.id, name: provider.name, model: modelId, label: modelLabel, demo },
        truncated: trimmed,
      };
    } catch (err) {
      return reply.code(502).send({
        error: `AI 辅助失败：${errorMessage(err)}`,
        hint: demo ? '内置演示引擎异常，可到设置里切换厂商' : '检查厂商密钥与网络，或换一个模型重试',
      });
    }
  });
}
