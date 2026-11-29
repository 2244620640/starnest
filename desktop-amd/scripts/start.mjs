#!/usr/bin/env node
/**
 * 生产启动：按需构建前端 → 启动后端 → 打开浏览器。
 * 用法：node scripts/start.mjs [--no-open]
 * 环境变量：STARNEST_PORT / STARNEST_HOST / STARNEST_NO_OPEN
 */
import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const USE_CA = process.platform === 'win32' ? ['--use-system-ca'] : [];
const PORT = Number(process.env.STARNEST_PORT ?? 57301);
const HOST = process.env.STARNEST_HOST ?? '127.0.0.1';
const URL = `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`;
const OPEN = !process.argv.includes('--no-open') && process.env.STARNEST_NO_OPEN !== '1';

console.log('\x1b[36m🌌 星巢 StarNest\x1b[0m 正在启动…');

/** 用系统默认浏览器打开工作台 */
function openBrowser() {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', URL], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [URL], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [URL], { detached: true, stdio: 'ignore' }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

/** 端口上是不是「星巢自己」：是的话不重复启动（用户又双击一次 start.cmd 是常态） */
async function probeStarNest() {
  try {
    const res = await fetch(`${URL}/api/health`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return false;
    const data = await res.json();
    return data?.app === 'StarNest';
  } catch {
    return false;
  }
}

// 1. 依赖
if (!fs.existsSync(path.join(ROOT, 'node_modules', 'fastify'))) {
  console.error('依赖未安装。请先执行：node <DSH运行时>/pnpm.mjs install');
  process.exit(1);
}

// 1.5 已经在跑：直接开浏览器，不当成「端口被占用」的失败
if (await probeStarNest()) {
  console.log(`· 星巢已在运行：${URL}（本次不重复启动）`);
  if (OPEN) {
    console.log(openBrowser() ? '· 已在默认浏览器打开' : `· 请手动打开 ${URL}`);
  }
  process.exit(0);
}

// 2. 前端构建
const indexHtml = path.join(ROOT, 'dist', 'web', 'index.html');
if (!fs.existsSync(indexHtml)) {
  console.log('· 首次启动，正在构建前端…');
  const build = spawnSync(NODE, [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], {
    cwd: ROOT,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (build.status !== 0) {
    console.error('前端构建失败，已退出。');
    process.exit(build.status ?? 1);
  }
}

// 3. 后端
console.log(`· 后端地址：${URL}`);
const server = spawn(NODE, [...USE_CA, '--import', 'tsx', 'src/server/index.ts'], {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env, STARNEST_PORT: String(PORT), STARNEST_HOST: HOST },
  windowsHide: true,
});

// 4. 打开浏览器
if (OPEN) {
  setTimeout(() => {
    if (openBrowser()) console.log('· 已在默认浏览器打开（关闭本窗口即停止服务）');
    else console.log(`· 请手动打开 ${URL}`);
  }, 2200);
}

server.on('exit', (code) => process.exit(code ?? 0));
process.on('SIGINT', () => server.kill('SIGINT'));
process.on('SIGTERM', () => server.kill('SIGTERM'));
