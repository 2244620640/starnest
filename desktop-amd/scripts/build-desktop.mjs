#!/usr/bin/env node
/**
 * 桌面版构建准备：
 * 1) 确保前端已构建（dist/web）
 * 2) esbuild 把后端打包成单文件 dist/server/server.mjs（pdfjs-dist 保持外部，随包拷贝）
 * 3) 生成应用图标（apps/desktop/icon.png / apps/desktop/build/icon.ico）
 *
 * 可选：加 --verify 在打包前先跑 scripts/verify-all.mjs（全绿才继续），--agent 追加 Agent 用例。
 *
 * 之后执行 electron-builder 产出安装包：
 *   node node_modules/electron-builder/cli.js --win --config apps/desktop/electron-builder.yml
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

/* 0. 可选的打包前全量验收（--verify；可加 --agent 追加 Agent 用例） */
if (ARGS.has('--verify')) {
  run('全量验收（verify-all）', ['scripts/verify-all.mjs', ...(ARGS.has('--agent') ? ['--agent'] : [])]);
}

/* 1. 前端 */
if (!fs.existsSync(path.join(ROOT, 'dist', 'web', 'index.html')) || process.argv.includes('--web')) {
  run('构建前端', [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build']);
} else {
  console.log('· 复用已有 dist/web（加 --web 可强制重建）');
}

/* 2. 后端单文件打包 */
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
  // pdfjs-dist 体积大且含 worker/wasm，保持外部依赖，安装包里单独携带
  external: ['pdfjs-dist', 'pdfjs-dist/*'],
  define: { 'process.env.NODE_ENV': '"production"' },
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
});
const size = (fs.statSync(path.join(ROOT, 'dist', 'server', 'server.mjs')).size / 1024 / 1024).toFixed(2);
console.log(`✓ dist/server/server.mjs (${size}MB)`);

/* 3. 图标 */
run('生成图标', [path.join(ROOT, 'scripts', 'make-icon.mjs')]);

console.log('\n✓ 桌面版资源准备完成。下一步：');
console.log('  node node_modules/electron-builder/cli.js --win --config apps/desktop/electron-builder.yml');
