import fs from 'node:fs';
import path from 'node:path';

/**
 * 工程目录摘要：给桌宠/对话做「当前在哪个工程」的上下文。
 *
 * 设计原则（照 AIRI 的「索引行 + 正文」思路裁剪）：
 * - 只读、限量：顶层条目 ≤ 40、README 前 800 字、package.json 只取 name/scripts 名称；
 * - 深度固定 1 层，不递归爬树（避免大仓库卡顿）；
 * - 屏蔽敏感文件：.env / .env.* / id_rsa / *.pem / .npmrc / credentials 等一律不读内容，只报「已忽略」；
 * - 输出总长 ≤ 1200 字，作为 system prompt 的一段。
 */

const IGNORE_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', '.cache',
  '__pycache__', 'venv', '.venv', 'target', 'bin', 'obj', '.idea', '.vscode',
]);

const SECRET_PATTERNS = [/^\.env($|\.)/i, /^id_rsa/i, /^id_ed25519/i, /\.pem$/i, /\.key$/i, /^\.npmrc$/i, /credential/i, /secret/i];

function isSecret(name: string): boolean {
  return SECRET_PATTERNS.some((re) => re.test(name));
}

export interface WorkspaceBrief {
  path: string;
  name: string;
  /** 顶层条目（目录带 /） */
  entries: string[];
  /** package.json 的 name / 关键 scripts */
  packageInfo?: { name?: string; scripts?: string[]; deps?: number };
  /** README 摘要 */
  readme?: string;
  /** 给模型的一段文字 */
  text: string;
  /** 跳过的敏感文件数量 */
  skipped: number;
}

function safeRead(file: string, maxBytes: number): string {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > maxBytes * 4) return '';
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(Math.min(maxBytes, stat.size));
      fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/** 读取目录摘要；路径非法/不存在返回 null */
export function workspaceBrief(rawPath: string): WorkspaceBrief | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 500) return null;
  const resolved = path.resolve(trimmed);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return null;

  let skipped = 0;
  const entries: string[] = [];
  let dirCount = 0;
  try {
    const items = fs.readdirSync(resolved, { withFileTypes: true });
    for (const item of items) {
      if (IGNORE_DIRS.has(item.name)) continue;
      if (item.isDirectory()) {
        entries.push(`${item.name}/`);
        dirCount += 1;
      } else {
        if (isSecret(item.name)) {
          skipped += 1;
          continue;
        }
        entries.push(item.name);
      }
      if (entries.length >= 40) break;
    }
  } catch {
    return null;
  }

  let packageInfo: WorkspaceBrief['packageInfo'];
  const pkgRaw = safeRead(path.join(resolved, 'package.json'), 40_000);
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw) as { name?: string; scripts?: Record<string, string>; dependencies?: Record<string, string> };
      packageInfo = {
        name: pkg.name,
        scripts: Object.keys(pkg.scripts ?? {}).slice(0, 12),
        deps: Object.keys(pkg.dependencies ?? {}).length,
      };
    } catch {
      /* package.json 坏了就不管 */
    }
  }

  let readme: string | undefined;
  for (const candidate of ['README.md', 'readme.md', 'README.txt', 'AGENTS.md']) {
    const file = path.join(resolved, candidate);
    if (!isSecret(candidate) && fs.existsSync(file)) {
      const body = safeRead(file, 1600)
        .replace(/```[\s\S]*?```/g, '')
        .replace(/\r/g, '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .join(' ')
        .slice(0, 800);
      if (body) readme = body;
      break;
    }
  }

  const lines: string[] = [];
  lines.push(`当前工程目录：${resolved}`);
  lines.push(`名称：${packageInfo?.name ?? path.basename(resolved)}`);
  lines.push(`顶层条目（${entries.length}${entries.length >= 40 ? '+' : ''}，目录 ${dirCount} 个）：${entries.join('、')}`);
  if (packageInfo) {
    lines.push(
      `package.json：名称 ${packageInfo.name ?? '(未命名)'}；脚本 ${packageInfo.scripts?.length ? packageInfo.scripts.join('/') : '(无)'}；依赖 ${packageInfo.deps ?? 0} 个`,
    );
  }
  if (readme) lines.push(`README 摘要：${readme}`);
  if (skipped) lines.push(`（已忽略 ${skipped} 个疑似敏感文件，未读取内容）`);
  lines.push('回答时可以结合这个工程的实际情况；不要假装读过具体源码，需要细节请直接说要看哪个文件。');

  return {
    path: resolved,
    name: packageInfo?.name ?? path.basename(resolved),
    entries,
    packageInfo,
    readme,
    text: lines.join('\n').slice(0, 1200),
    skipped,
  };
}
