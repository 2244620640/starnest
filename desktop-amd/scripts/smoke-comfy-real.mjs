#!/usr/bin/env node
/**
 * 星巢 StarNest — 真实 ComfyUI 协议冒烟（CPU 模式可跑）
 *
 * 作用：不依赖星巢后端，直接对着真实 ComfyUI 跑一遍「协议层」回归，包括：
 *   /system_stats  → /object_info（模型分组）→ /upload/image → /ws 连接 →
 *   /prompt 缺失模型错误摘要 → /history 未知 id → /view 404 → /queue →
 *   /interrupt → LoadImage→SaveImage 真实回环（提交/轮询/下载落盘）
 *
 * 用法：
 *   node scripts/smoke-comfy-real.mjs                      # 自动启动 G:\ComfyUI-CPU 的 ComfyUI（CPU, 8190），跑完杀掉
 *   node scripts/smoke-comfy-real.mjs --reuse              # 复用已经启动的实例（不启动/不杀进程）
 *   node scripts/smoke-comfy-real.mjs --port 8190 --base http://127.0.0.1:8190
 *   node scripts/smoke-comfy-real.mjs --ref progress/comfy/comfy-anime.png --artifact .tmp/comfy-real-smoke.png
 *
 * 退出码：0 全部通过；1 有失败。--keep 可在自动启动模式下保留进程（调试用）。
 */

import { spawn } from 'node:child_process';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const REPO = process.cwd();
const DEFAULT_PYTHON = 'G:\\ComfyUI-CPU\\venv\\Scripts\\python.exe';
const DEFAULT_COMFY_DIR = 'G:\\ComfyUI-CPU\\ComfyUI';

function argValue(name, fallback) {
  const eq = process.argv.find((item) => item.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const index = process.argv.indexOf(name);
  if (index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith('-')) return process.argv[index + 1];
  return fallback;
}

const PORT = Number(argValue('--port', '8190'));
const BASE = argValue('--base', `http://127.0.0.1:${PORT}`).replace(/\/+$/, '');
const REUSE = process.argv.includes('--reuse');
const KEEP = process.argv.includes('--keep');
const PYTHON = argValue('--python', DEFAULT_PYTHON);
const COMFY_DIR = argValue('--comfy-dir', DEFAULT_COMFY_DIR);
const ARTIFACT = argValue('--artifact', path.join('.tmp', 'comfy-real-smoke.png'));
const REF_IMAGE = argValue('--ref', '');
const START_TIMEOUT_MS = Number(argValue('--start-timeout', '120000'));

/* ------------------------------------------------------------------ 小工具 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}
function makeTestPng(width = 320, height = 320) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const t = y / height;
      const idx = row + 1 + x * 3;
      raw[idx] = Math.round(40 + 180 * t);
      raw[idx + 1] = Math.round(30 + 90 * (x / width));
      raw[idx + 2] = Math.round(90 + 120 * t);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
function pngSize(buffer) {
  if (buffer.length < 24 || buffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { res, data, text };
}

/* ------------------------------------------------------------------ 测试框架 */

const results = [];
async function check(name, fn) {
  const started = Date.now();
  try {
    const note = await fn();
    results.push({ name, ok: true, note, ms: Date.now() - started });
    console.log(`  ✓ ${name}${note ? ` — ${note}` : ''}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    results.push({ name, ok: false, error: message, ms: Date.now() - started });
    console.log(`  ✗ ${name}\n      ${message}`);
  }
}

const child = { proc: null, logs: [] };

async function waitReady(timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const { res, data } = await fetchJson(`${BASE}/system_stats`, { signal: AbortSignal.timeout(3000) });
      if (res.ok && data?.system) return data;
    } catch {
      /* retry */
    }
    await sleep(800);
  }
  throw new Error(`ComfyUI 启动超时（${Math.round(timeoutMs / 1000)}s）\n${child.logs.slice(-15).join('\n')}`);
}

async function startComfy() {
  if (!fs.existsSync(PYTHON)) throw new Error(`找不到 Python：${PYTHON}`);
  if (!fs.existsSync(path.join(COMFY_DIR, 'main.py'))) throw new Error(`找不到 ComfyUI 目录：${COMFY_DIR}`);
  console.log(`[启动] ${PYTHON} main.py --cpu --listen 127.0.0.1 --port ${PORT}`);
  const proc = spawn(PYTHON, ['main.py', '--cpu', '--listen', '127.0.0.1', '--port', String(PORT), '--disable-auto-launch'], {
    cwd: COMFY_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, PYTHONUNBUFFERED: '1' },
  });
  child.proc = proc;
  proc.stdout?.on('data', (chunk) => child.logs.push(chunk.toString('utf8').trim()));
  proc.stderr?.on('data', (chunk) => child.logs.push(chunk.toString('utf8').trim()));
  proc.on('exit', (code) => child.logs.push(`[进程退出 code=${code}]`));
  const stats = await waitReady(START_TIMEOUT_MS);
  return stats;
}

async function stopComfy() {
  if (REUSE || KEEP || !child.proc || child.proc.killed) return;
  child.proc.kill();
  const started = Date.now();
  while (Date.now() - started < 10000) {
    if (child.proc.exitCode !== null) return;
    await sleep(200);
  }
  try {
    child.proc.kill('SIGKILL');
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ 主流程 */

async function main() {
  console.log(`\n=== 星巢 ComfyUI 真实协议冒烟（${BASE}，${REUSE ? '复用现有实例' : '自动启动 CPU 实例'}）===\n`);

  let stats = null;
  if (REUSE) {
    try {
      stats = await waitReady(15000);
    } catch (err) {
      throw new Error(`--reuse 模式下 ComfyUI 不可用：${err.message}`);
    }
  } else {
    stats = await startComfy();
  }
  const version = String(stats.system?.comfyui_version ?? 'unknown');
  console.log(`[就绪] ComfyUI ${version}，设备：${Array.isArray(stats.devices) ? stats.devices.map((d) => `${d.name}(${d.type})`).join(', ') : '未知'}\n`);

  let uploadedName = '';
  let roundtripFile = null;
  let promptIdForInterrupt = '';

  await check('GET /system_stats：版本与设备字段', async () => {
    if (!Array.isArray(stats.devices) || stats.devices.length === 0) throw new Error('devices 为空');
    if (!stats.system?.comfyui_version) throw new Error('缺少 comfyui_version');
    return `version=${version} devices=${stats.devices.length}`;
  });

  await check('GET /object_info：节点数量与模型分组解析', async () => {
    const { res, data } = await fetchJson(`${BASE}/object_info`, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const classes = Object.keys(data ?? {});
    if (classes.length < 100) throw new Error(`节点数量异常：${classes.length}`);
    const comboOptions = (className, inputName) => {
      const node = data?.[className];
      const field = node?.input?.required?.[inputName] ?? node?.input?.optional?.[inputName];
      const list = Array.isArray(field) && Array.isArray(field[0]) ? field[0] : Array.isArray(field) ? field : [];
      return list.filter((item) => typeof item === 'string');
    };
    const groups = {
      checkpoints: comboOptions('CheckpointLoaderSimple', 'ckpt_name'),
      unets: comboOptions('UNETLoader', 'unet_name'),
      loras: comboOptions('LoraLoader', 'lora_name'),
      vae: comboOptions('VAELoader', 'vae_name'),
      clip: [
        ...comboOptions('CLIPLoader', 'clip_name'),
        ...comboOptions('DualCLIPLoader', 'clip_name1'),
        ...comboOptions('DualCLIPLoader', 'clip_name2'),
      ],
      controlnets: comboOptions('ControlNetLoader', 'control_net_name'),
    };
    return `classes=${classes.length} ckpt=${groups.checkpoints.length} unet=${groups.unets.length} lora=${groups.loras.length} vae=${groups.vae.length} clip=${groups.clip.length}`;
  });

  await check('POST /upload/image：multipart 上传（PNG）', async () => {
    const source = REF_IMAGE && fs.existsSync(REF_IMAGE) ? fs.readFileSync(REF_IMAGE) : makeTestPng();
    const form = new FormData();
    form.append('image', new Blob([new Uint8Array(source)], { type: 'image/png' }), `starnest-smoke-${Date.now()}.png`);
    form.append('overwrite', 'true');
    form.append('type', 'input');
    const res = await fetch(`${BASE}/upload/image`, { method: 'POST', body: form, signal: AbortSignal.timeout(30000) });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.name) throw new Error(`上传失败 HTTP ${res.status}：${JSON.stringify(data)}`);
    uploadedName = data.name;
    const size = fs.existsSync(REF_IMAGE) ? fs.statSync(REF_IMAGE).size : makeTestPng().length;
    return `${data.name}（源 ${size} bytes）`;
  });

  await check('GET /ws：WebSocket 可连接并收到消息', async () => {
    const Ctor = globalThis.WebSocket;
    if (typeof Ctor !== 'function') throw new Error('Node 全局 WebSocket 不可用');
    const ws = new Ctor(`ws://${new URL(BASE).host}/ws?clientId=starnest-smoke-${Date.now()}`);
    try {
      const first = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('8s 内没有收到 WS 消息')), 8000);
        ws.addEventListener?.('message', (event) => {
          clearTimeout(timer);
          resolve(typeof event.data === 'string' ? event.data : '');
        });
        ws.addEventListener?.('error', () => {
          clearTimeout(timer);
          reject(new Error('WS 连接失败'));
        });
      });
      let type = '';
      try {
        type = JSON.parse(first)?.type ?? '';
      } catch {
        type = '';
      }
      return `首条消息 type=${type || 'unknown'}`;
    } finally {
      try {
        ws.close?.();
      } catch {
        /* ignore */
      }
    }
  });

  await check('POST /prompt：缺失模型时返回 node_errors 摘要', async () => {
    const workflow = {
      '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'definitely-missing.safetensors' } },
      '2': { class_type: 'CLIPTextEncode', inputs: { text: 'smoke', clip: ['1', 1] } },
      '3': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['1', 1] } },
      '4': { class_type: 'EmptyLatentImage', inputs: { width: 64, height: 64, batch_size: 1 } },
      '5': {
        class_type: 'KSampler',
        inputs: {
          seed: 1, steps: 4, cfg: 7, sampler_name: 'euler', scheduler: 'normal', denoise: 1,
          model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0],
        },
      },
      '6': { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
      '7': { class_type: 'SaveImage', inputs: { filename_prefix: 'smoke', images: ['6', 0] } },
    };
    const res = await fetch(`${BASE}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: workflow, client_id: `starnest-smoke-${Date.now()}` }),
      signal: AbortSignal.timeout(30000),
    });
    const data = await res.json().catch(() => null);
    if (res.status !== 400) throw new Error(`期望 400，实际 ${res.status}`);
    const nodeErrors = data?.node_errors ?? {};
    if (!Object.keys(nodeErrors).length) throw new Error('node_errors 为空');
    const first = Object.values(nodeErrors)[0];
    const message = first?.errors?.[0]?.message ?? '';
    return `HTTP 400，node=${Object.keys(nodeErrors)[0]}，${String(message).slice(0, 60)}`;
  });

  await check('GET /history/<未知>：返回 200 + {}（轮询兼容）', async () => {
    const { res, data } = await fetchJson(`${BASE}/history/starnest-not-exist-${Date.now()}`, {
      signal: AbortSignal.timeout(10000),
    });
    if (res.status !== 200) throw new Error(`期望 200，实际 ${res.status}`);
    if (JSON.stringify(data) !== '{}') throw new Error(`期望 {}，实际 ${JSON.stringify(data)}`);
    return 'HTTP 200 {}';
  });

  await check('GET /view/<不存在>：404 错误行为', async () => {
    const res = await fetch(`${BASE}/view?filename=starnest-not-exist.png&subfolder=&type=output`, {
      signal: AbortSignal.timeout(10000),
    });
    if (res.status !== 404) throw new Error(`期望 404，实际 ${res.status}`);
    return 'HTTP 404';
  });

  await check('POST /queue 与 POST /interrupt：接口可用', async () => {
    const queue = await fetchJson(`${BASE}/queue`, { signal: AbortSignal.timeout(10000) });
    if (!queue.res.ok) throw new Error(`/queue HTTP ${queue.res.status}`);
    const del = await fetch(`${BASE}/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ delete: ['starnest-not-exist'] }),
      signal: AbortSignal.timeout(10000),
    });
    if (!del.ok) throw new Error(`/queue delete HTTP ${del.status}`);
    const interrupt = await fetch(`${BASE}/interrupt`, { method: 'POST', signal: AbortSignal.timeout(10000) });
    if (!interrupt.ok) throw new Error(`/interrupt HTTP ${interrupt.status}`);
    return `queue=${(queue.data?.queue_running ?? []).length}+${(queue.data?.queue_pending ?? []).length}`;
  });

  await check('真实回环：LoadImage→SaveImage 提交/轮询/下载（真实执行）', async () => {
    const workflow = {
      '1': { class_type: 'LoadImage', inputs: { image: uploadedName } },
      '2': { class_type: 'SaveImage', inputs: { filename_prefix: 'starnest-smoke', images: ['1', 0] } },
    };
    const submitted = await fetch(`${BASE}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: workflow, client_id: `starnest-smoke-${Date.now()}` }),
      signal: AbortSignal.timeout(30000),
    });
    const promptData = await submitted.json().catch(() => null);
    if (!submitted.ok || !promptData?.prompt_id) throw new Error(`提交失败 HTTP ${submitted.status}：${JSON.stringify(promptData)}`);
    promptIdForInterrupt = promptData.prompt_id;
    const started = Date.now();
    let imageRef = null;
    while (Date.now() - started < 90000) {
      await sleep(1000);
      const { data } = await fetchJson(`${BASE}/history/${encodeURIComponent(promptIdForInterrupt)}`, {
        signal: AbortSignal.timeout(15000),
      });
      const entry = data?.[promptIdForInterrupt];
      if (!entry) continue;
      if (entry.status?.status_str === 'error') throw new Error(`执行失败：${JSON.stringify(entry.status?.messages ?? {}).slice(0, 300)}`);
      for (const output of Object.values(entry.outputs ?? {})) {
        const list = output?.images ?? [];
        if (list.length) imageRef = list[0];
      }
      if (imageRef) break;
      if (entry.status?.completed) break;
    }
    if (!imageRef) throw new Error('90s 内没有产出');
    const view = await fetch(
      `${BASE}/view?filename=${encodeURIComponent(imageRef.filename)}&subfolder=${encodeURIComponent(imageRef.subfolder ?? '')}&type=${encodeURIComponent(imageRef.type ?? 'output')}`,
      { signal: AbortSignal.timeout(60000) },
    );
    if (!view.ok) throw new Error(`/view HTTP ${view.status}`);
    const buffer = Buffer.from(await view.arrayBuffer());
    const size = pngSize(buffer);
    if (!size) throw new Error('下载内容不是 PNG');
    fs.mkdirSync(path.dirname(ARTIFACT), { recursive: true });
    fs.writeFileSync(ARTIFACT, buffer);
    roundtripFile = ARTIFACT;
    return `${imageRef.filename} → ${size.width}×${size.height} → ${ARTIFACT}`;
  });

  if (promptIdForInterrupt) {
    await check('POST /interrupt（任务已完成时调用也应安全返回）', async () => {
      const res = await fetch(`${BASE}/interrupt`, { method: 'POST', signal: AbortSignal.timeout(10000) });
      return `HTTP ${res.status}`;
    });
  }

  const failed = results.filter((item) => !item.ok);
  console.log(`\n=== 结果：${results.length - failed.length}/${results.length} 通过（ComfyUI ${version}）===`);
  if (roundtripFile) console.log(`回环产出：${roundtripFile}（${fs.statSync(roundtripFile).size} bytes）`);
  if (failed.length) {
    for (const item of failed) console.log(` - 失败：${item.name}\n   ${item.error}`);
    process.exitCode = 1;
  }
}

let exitCode = 0;
try {
  await main();
} catch (err) {
  console.error('冒烟主流程异常：', err instanceof Error ? err.message : err);
  if (child.logs.length) console.error(child.logs.slice(-15).join('\n'));
  exitCode = 1;
} finally {
  await stopComfy();
  if (exitCode === 0 && process.exitCode) exitCode = process.exitCode;
}
process.exitCode = exitCode;
