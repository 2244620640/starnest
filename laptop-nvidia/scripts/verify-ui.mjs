#!/usr/bin/env node
/**
 * 无截图 UI 校验：用 Chrome DevTools Protocol 打开各页面，读取 DOM 文本做断言。
 * 不产生图片，适合自动化迭代与 CI。
 *
 * 用法：node scripts/verify-ui.mjs             # 校验全部页面
 *       node scripts/verify-ui.mjs --only=docs # 只校验某个页面
 *       node scripts/verify-ui.mjs --base=http://127.0.0.1:57301
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const BASE = (args.find((a) => a.startsWith('--base='))?.slice(7) || 'http://127.0.0.1:57301').replace(/\/$/, '');
const ONLY = args.find((a) => a.startsWith('--only='))?.slice(7);
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const PAGES = [
  { id: 'dashboard', hash: '#/', expect: ['StarNest', '今日', '快捷开始'] },
  { id: 'chat', hash: '#/chat', expect: ['对话', '新对话'] },
  { id: 'docs', hash: '#/docs', expect: ['文档', '上传文档', '文档动作'] },
  { id: 'code', hash: '#/code', expect: ['代码', '工作区', '运行'] },
  { id: 'image', hash: '#/image', expect: ['图像', '提示词', '画廊'] },
  { id: 'video', hash: '#/video', expect: ['视频', '任务', '生成'] },
  { id: 'studio3d', hash: '#/3d', expect: ['3D', '脚本', '渲染'] },
  { id: 'dorm', hash: '#/dorm', expect: ['宿舍', '住客', '日常'] },
  { id: 'settings', hash: '#/settings', expect: ['设置', '厂商', '模型'] },
  { id: 'deploy', hash: '#/deploy', expect: ['部署与预算', '资源预算', '本机硬件'] },
  { id: 'avatar', hash: '#/avatar', expect: ['虚拟形象', '皮套', '口型'] },
  { id: 'memory', hash: '#/memory', expect: ['记忆', '手动记一条', '记忆列表'] },
  { id: 'house', hash: '#/house', expect: ['小屋', '主题'] },
  { id: 'gallery', hash: '#/gallery', expect: ['画廊', '创作'] },
  { id: 'engines', hash: '#/engines', expect: ['引擎', 'ComfyUI'] },
  { id: 'companion', hash: '#/companion', expect: ['智能陪伴', '看一眼', '独立输入'] },
  { id: 'pet', hash: '#/pet', expect: [] },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pickPort() {
  return 9400 + Math.floor(Math.random() * 400);
}

async function waitForCdp(port, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return await res.json();
    } catch {
      /* not ready */
    }
    await sleep(200);
  }
  throw new Error('CDP 端口未就绪');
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
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        const listeners = this.events.get(msg.method) ?? [];
        for (const listener of listeners) listener(msg.params);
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
      }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, listener) {
    const arr = this.events.get(method) ?? [];
    arr.push(listener);
    this.events.set(method, arr);
  }
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener('open', () => resolve(new Cdp(ws)));
    ws.addEventListener('error', (e) => reject(new Error(`WebSocket 连接失败：${e.message ?? ''}`)));
  });
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text ?? '页面脚本异常');
  return result.result?.value;
}

async function main() {
  if (!fs.existsSync(EDGE)) {
    console.error('找不到 Edge：' + EDGE);
    process.exit(2);
  }
  const port = pickPort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'starnest-cdp-'));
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

  const results = [];
  try {
    await waitForCdp(port);
    const targetsRes = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = await targetsRes.json();
    const page = targets.find((t) => t.type === 'page');
    if (!page) throw new Error('没有可用的页面目标');
    const cdp = await connect(page.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    // 桌面尺寸，避免触发移动端折叠导致侧栏文案消失
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1600,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const selected = ONLY ? PAGES.filter((p) => p.id === ONLY) : PAGES;
    for (const item of selected) {
      const url = `${BASE}/${item.hash}`;
      const loaded = new Promise((resolve) => {
        const timer = setTimeout(resolve, 6000);
        cdp.on('Page.loadEventFired', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      await cdp.send('Page.navigate', { url });
      await loaded;
      await sleep(1800);

      const text = (await evaluate(cdp, 'document.body ? document.body.innerText : ""')) || '';
      const cardCount = (await evaluate(cdp, 'document.querySelectorAll(".card").length')) ?? 0;
      const bootError = await evaluate(cdp, 'document.getElementById("boot-error") ? document.getElementById("boot-error").innerText : ""');
      const missing = item.expect.filter((keyword) => !text.includes(keyword));
      const ok = missing.length === 0 && !bootError;
      results.push({ id: item.id, ok, missing, cardCount, textLength: text.length, bootError: bootError || null });
      const status = ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m';
      console.log(
        `  ${status} ${item.id.padEnd(10)} dom=${String(text.length).padStart(5)}  chars  card=${String(cardCount).padStart(2)}` +
          (missing.length ? `  缺少: ${missing.join(' / ')}` : '') +
          (bootError ? `  启动错误: ${String(bootError).slice(0, 120)}` : ''),
      );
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

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${failed.length ? `\x1b[31m${failed.length} 页失败\x1b[0m` : '\x1b[32m全部页面通过\x1b[0m'} · ${results.length - failed.length}/${results.length}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error('\x1b[31mUI 校验异常：\x1b[0m', err.message);
  process.exit(1);
});
