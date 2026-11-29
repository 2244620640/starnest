#!/usr/bin/env node
/**
 * 整合构建：一次产出三端产物
 *
 *   dist/web        网页版（后端直接托管，桌面壳也用它）
 *   dist/pwa     移动端 PWA（可「添加到主屏幕」，后续可作 Capacitor/Tauri 的 webDir）
 *   dist/server     后端单文件 server.mjs（桌面壳 & 绿色版用）
 *
 * 用法：
 *   node scripts/build-all.mjs            # web + mobile + server
 *   node scripts/build-all.mjs --skip-mobile
 *   node scripts/build-all.mjs --desktop  # 追加 electron-builder --dir（需要 electron 已安装）
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const ARGS = new Set(process.argv.slice(2));

function run(label, args, cwd = ROOT) {
  console.log(`\n▶ ${label}`);
  const result = spawnSync(NODE, args, { cwd, stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) {
    console.error(`✗ ${label} 失败（exit=${result.status}）`);
    process.exit(result.status ?? 1);
  }
}

function report(dir, label) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) {
    console.log(`  ! ${label}: 未生成 ${dir}`);
    return;
  }
  let files = 0;
  let bytes = 0;
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) walk(target);
      else {
        files += 1;
        bytes += fs.statSync(target).size;
      }
    }
  };
  walk(full);
  console.log(`  ✓ ${label}: ${dir}（${files} 个文件，${(bytes / 1024 / 1024).toFixed(2)}MB）`);
}

/* 1. 网页版 */
run('构建网页版 dist/web', [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build']);

/* 2. 移动端 PWA */
if (!ARGS.has('--skip-mobile')) {
  run('构建移动端 dist/pwa', [
    path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'),
    'build',
    '--config',
    'apps/pwa/vite.config.ts',
  ]);
}

/* 3. 后端单文件 */
console.log('\n▶ 打包后端 dist/server/server.mjs');
await build({
  entryPoints: [path.join(ROOT, 'src', 'server', 'index.ts')],
  outfile: path.join(ROOT, 'dist', 'server', 'server.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: false,
  minify: false,
  legalComments: 'none',
  logLevel: 'warning',
  external: ['pdfjs-dist', 'pdfjs-dist/*'],
  define: { 'process.env.NODE_ENV': '"production"' },
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
});
console.log(`  ✓ dist/server/server.mjs（${(fs.statSync(path.join(ROOT, 'dist', 'server', 'server.mjs')).size / 1024 / 1024).toFixed(2)}MB）`);

/* 4. 可选：桌面绿色目录 */
if (ARGS.has('--desktop')) {
  run('打包桌面绿色目录', [
    path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js'),
    '--win',
    '--config',
    'apps/desktop/electron-builder.yml',
    '--dir',
  ]);
}

console.log('\n════════ 整合构建完成 ════════');
report('dist/web', '网页版');
report('dist/pwa', '移动端 PWA');
report('dist/server', '后端');
if (ARGS.has('--desktop')) report('dist-desktop/win-unpacked', '桌面绿色目录');
console.log('\n桌面安装包/绿色 zip：pnpm desktop:dist（或 node scripts/build-desktop.mjs --web 后再 electron-builder）');
