#!/usr/bin/env node
/**
 * 批量页面截图（CDP，不依赖 --screenshot，轮询页面也不会卡住）。
 * 用法：node scripts/capture-screenshots.mjs [--base=http://127.0.0.1:57301] [--out=docs/screenshots] [--only=docs]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const BASE = (args.find((a) => a.startsWith('--base='))?.slice(7) || 'http://127.0.0.1:57301').replace(/\/$/, '');
const OUT = path.resolve(args.find((a) => a.startsWith('--out='))?.slice(6) || 'progress/pages');
const ONLY = args.find((a) => a.startsWith('--only='))?.slice(7);
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const PAGES = [
  { id: 'dashboard', hash: '#/' },
  { id: 'chat', hash: '#/chat' },
  { id: 'docs', hash: '#/docs' },
  { id: 'code', hash: '#/code' },
  { id: 'image', hash: '#/image' },
  { id: 'video', hash: '#/video' },
  { id: 'studio3d', hash: '#/3d' },
  { id: 'dorm', hash: '#/dorm' },
  { id: 'settings', hash: '#/settings' },
  { id: 'house', hash: '#/house' },
  { id: 'engines', hash: '#/engines' },
  { id: 'deploy', hash: '#/deploy' },
  { id: 'gallery', hash: '#/gallery' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForCdp(port, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return res.json();
    } catch {
      /* not ready */
    }
    await sleep(200);
  }
  throw new Error('CDP 未就绪');
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.events = new Map();
    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(timer);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.events.get(msg.method) ?? []) fn(msg.params);
      }
    });
  }
  send(method, params = {}) {
    this.id += 1;
    const id = this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 超时：${method}`));
      }, 40000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) {
    const arr = this.events.get(method) ?? [];
    arr.push(fn);
    this.events.set(method, arr);
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const port = 9400 + Math.floor(Math.random() * 400);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'starnest-shot-'));
  const edge = spawn(
    EDGE,
    [
      '--headless=new',
        '--mute-audio',
      '--disable-gpu',
      '--hide-scrollbars',
      '--force-prefers-reduced-motion',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true },
  );

  try {
    await waitForCdp(port);
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = targets.find((t) => t.type === 'page');
    const ws = await new Promise((resolve, reject) => {
      const socket = new WebSocket(page.webSocketDebuggerUrl);
      socket.addEventListener('open', () => resolve(socket));
      socket.addEventListener('error', () => reject(new Error('WebSocket 失败')));
    });
    const cdp = new Cdp(ws);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });

    const selected = ONLY ? PAGES.filter((p) => p.id === ONLY) : PAGES;
    for (const item of selected) {
      const loaded = new Promise((resolve) => {
        const timer = setTimeout(resolve, 8000);
        cdp.on('Page.loadEventFired', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      await cdp.send('Page.navigate', { url: `${BASE}/${item.hash}` });
      await loaded;
      await sleep(2600);
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const file = path.join(OUT, `${item.id}.png`);
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      const kb = (fs.statSync(file).size / 1024).toFixed(0);
      console.log(`  ✓ ${item.id.padEnd(10)} ${kb}KB`);
    }
  } finally {
    try {
      edge.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    await sleep(300);
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

main().catch((err) => {
  console.error('\x1b[31m截图失败：\x1b[0m', err.message);
  process.exit(1);
});
