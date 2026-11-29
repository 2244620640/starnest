#!/usr/bin/env node
/**
 * 开发模式：同时启动后端（tsx --watch）与前端（Vite dev server）。
 * 用法：node scripts/dev.mjs   （或 pnpm dev）
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const USE_CA = process.platform === 'win32' ? ['--use-system-ca'] : [];

const children = [];

function run(label, args, color) {
  const child = spawn(NODE, args, {
    cwd: ROOT,
    stdio: ['inherit', 'pipe', 'pipe'],
    env: { ...process.env, STARNEST_DEV: '1' },
    windowsHide: true,
  });
  const prefix = `\x1b[${color}m[${label}]\x1b[0m `;
  const pipe = (stream, target) => {
    let buffer = '';
    stream.on('data', (data) => {
      buffer += data.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) target.write(prefix + line + '\n');
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on('exit', (code) => {
    console.log(`${prefix}退出（code=${code}）`);
  });
  children.push(child);
  return child;
}

console.log('\x1b[36m星巢 StarNest · 开发模式\x1b[0m');
console.log('  后端 http://127.0.0.1:57301');
console.log('  前端 http://127.0.0.1:5173  （请打开这个地址，/api 会代理到后端）\n');

run('server', [...USE_CA, '--import', 'tsx', '--watch', 'src/server/index.ts'], '36');
run('web', [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js')], '35');

function shutdown() {
  for (const child of children) {
    if (!child.killed) child.kill('SIGINT');
  }
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
