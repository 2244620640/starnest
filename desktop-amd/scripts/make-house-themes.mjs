#!/usr/bin/env node
/**
 * 小屋 sprite 主题生成器（可选工具）。
 *
 * 后端首次启动时会自动把 9 套 sprite 主题补进 data/house/themes/<charId>/；
 * 这个脚本用于「手动重跑 / 强制刷新 / 排查桌宠素材映射」。
 *
 * 用法（本机 node 不在 PATH，用 DSH 运行时里的 node 执行即可）：
 *   node scripts/make-house-themes.mjs            # 只补缺失的主题（不覆盖手改）
 *   node scripts/make-house-themes.mjs --force    # 覆盖重建全部 9 套
 *   node scripts/make-house-themes.mjs --dry-run  # 只打印映射，不写盘
 *
 * 生成逻辑复用 src/server/services/house/spriteThemes.ts（单一事实来源），
 * 因此脚本会在非 tsx 环境下自动用 `node --import tsx` 重新拉起自己。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const ARGS = process.argv.slice(2);
const FORCE = ARGS.includes('--force');
const DRY = ARGS.includes('--dry-run');

// 首次启动（普通 node）→ 用 tsx 重新执行自己；子进程通过环境变量识别
if (!process.env.STARNEST_HOUSE_THEMES_CHILD) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', ...process.argv.slice(1)], {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, STARNEST_HOUSE_THEMES_CHILD: '1' },
  });
  process.exit(result.status ?? 0);
}

function loadTs(relative) {
  return import(pathToFileURL(path.join(ROOT, relative)).href);
}

const [{ buildSpriteThemes }, { PATHS }] = await Promise.all([
  loadTs('src/server/services/house/spriteThemes.ts'),
  loadTs('src/server/env.ts'),
]);

const entries = buildSpriteThemes();
if (!entries.length) {
  console.error('[house] 没有读到可用的桌宠素材：请先执行 `pnpm pet:fetch` 生成 assets/pets/index.json');
  process.exit(1);
}

console.log(`[house] 桌宠素材：${entries.length} 个角色 → 输出目录 ${PATHS.houseThemes}`);
let written = 0;
let skipped = 0;
for (const { id, theme } of entries) {
  const dir = path.join(PATHS.houseThemes, id);
  const file = path.join(dir, 'theme.json');
  const exists = fs.existsSync(file);
  const frames = theme.config.flow.nodes
    .map((node) => {
      const material = node.material;
      return material && material.type === 'sprite'
        ? `${node.id}=${material.frameCount}f@${material.fps}fps/${node.role}${node.loop ? '·loop' : ''}`
        : `${node.id}=?`;
    })
    .join('  ');
  if (DRY) {
    console.log(`[house] (预览) ${id} → ${theme.meta.name}\n         ${frames}`);
    continue;
  }
  if (exists && !FORCE) {
    skipped += 1;
    console.log(`[house] 跳过已存在：${id}（用 --force 覆盖）`);
    continue;
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(theme, null, 2)}\n`, 'utf8');
  written += 1;
  console.log(`[house] ✓ ${id} → ${theme.meta.name}\n         ${frames}`);
}

if (!DRY) {
  console.log(`[house] 完成：写入 ${written} 套，跳过 ${skipped} 套（--force 可覆盖）。重启后端或刷新页面即可看到。`);
}
