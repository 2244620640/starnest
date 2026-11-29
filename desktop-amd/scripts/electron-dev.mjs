#!/usr/bin/env node
/** 开发模式启动 Electron 桌面壳（自动找到项目内的 electron 可执行文件）。 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const candidates = [
  path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe'),
  path.join(ROOT, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron'),
  path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron'),
];
const exe = candidates.find((p) => fs.existsSync(p));
if (!exe) {
  console.error('找不到 Electron 可执行文件，请先执行：node <DSH>/pnpm.mjs install 并在 node_modules/electron 里运行 install.js');
  process.exit(1);
}
console.log('启动桌面壳：', exe);
const env = { ...process.env, ELECTRON_DEV: '1' };
// DSH 运行时会把 ELECTRON_RUN_AS_NODE 传给子进程，这会让 electron.exe 退化成纯 Node
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(exe, ['.'], { cwd: ROOT, stdio: 'inherit', env });
child.on('exit', (code) => process.exit(code ?? 0));
