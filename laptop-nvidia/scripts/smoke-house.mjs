#!/usr/bin/env node
/**
 * 小屋（fish-house 同构）端到端验收：主题包导入/导出、状态机、SSE、气泡、聊天联动。
 * 用法：node scripts/smoke-house.mjs [--base=http://127.0.0.1:57301] [--keep]
 * 不产生截图；测试数据默认清理。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const BASE = (args.find((a) => a.startsWith('--base='))?.slice(7) || 'http://127.0.0.1:57301').replace(/\/$/, '');
const KEEP = args.includes('--keep');
/** 桌宠素材缺失时 sprite 主题必然不存在：默认按跳过处理，--require-pets 时改回失败 */
const REQUIRE_PETS = args.includes('--require-pets');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const createdThemes = [];

function ok(name, detail = '') {
  results.push({ ok: true, name, detail });
  console.log(`  \x1b[32m✓\x1b[0m ${name}  \x1b[90m${detail}\x1b[0m`);
}
function fail(name, error) {
  results.push({ ok: false, name, detail: String(error) });
  console.log(`  \x1b[31m✗\x1b[0m ${name}  ${error}`);
}
/** 素材未下载等「合理缺省」：记为跳过，不算失败（加 --require-pets 可改回硬失败） */
class SkipStep extends Error {}
function skip(name, detail = '') {
  results.push({ ok: true, skipped: true, name, detail });
  console.log(`  \x1b[90m–\x1b[0m ${name}  \x1b[90m${detail}\x1b[0m`);
}
async function step(name, fn) {
  try {
    ok(name, (await fn()) ?? '');
  } catch (err) {
    if (err instanceof SkipStep) {
      skip(name, err.message);
      return;
    }
    fail(name, err instanceof Error ? err.message : err);
  }
}
async function json(url, init) {
  const res = await fetch(`${BASE}${url}`, init);
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) throw new Error(`${res.status} ${typeof data === 'object' && data?.error ? data.error : text.slice(0, 140)}`);
  return data;
}
const get = (u) => json(u);
const post = (u, body) => json(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });

/* ---------------------------------------------------------------- 构造测试 zip（复刻 fish-house theme.json + 视频） */

function buildZip(files) {
  // 极简 ZIP writer（store 模式，无压缩），够测试用
  const chunks = [];
  const central = [];
  let offset = 0;
  const dosTime = 0;
  const dosDate = 0x21; // 1980-01-01
  for (const [name, data] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, data);
    const cent = Buffer.alloc(46);
    cent.writeUInt32LE(0x02014b50, 0);
    cent.writeUInt16LE(20, 4);
    cent.writeUInt16LE(20, 6);
    cent.writeUInt16LE(0x0800, 8);
    cent.writeUInt16LE(0, 10);
    cent.writeUInt16LE(dosTime, 12);
    cent.writeUInt16LE(dosDate, 14);
    cent.writeUInt32LE(crc, 16);
    cent.writeUInt32LE(data.length, 20);
    cent.writeUInt32LE(data.length, 24);
    cent.writeUInt16LE(nameBuf.length, 28);
    cent.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cent, nameBuf]));
    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
void zlib;

function miniThemeZip() {
  const theme = {
    schema: 1,
    meta: {
      id: 'smoke_mini',
      name: '冒烟测试主题',
      author: 'starnest',
      description: '自动测试',
      version: '1.0.0',
      created_at: Date.now(),
      cover: 'cover.png',
      // 聊天联动需要 personaId 与主题 charId 匹配
      charId: 'shenxue',
    },
    config: {
      actions: [
        { key: 'rest', label: '休息循环', hint: '待机', loop: true },
        { key: 'reply', label: '回消息', hint: '看手机', loop: true },
      ],
      videos: { rest: 'videos/rest.mp4', reply: 'videos/reply.mp4' },
      audio: { rest: false, reply: false },
      durations: { rest: 0.8, reply: 0.8 },
      library: [
        { id: 'm_rest', name: '休息循环', video: 'videos/rest.mp4', duration: 0.8 },
        { id: 'm_reply', name: '回消息', video: 'videos/reply.mp4', duration: 0.8 },
      ],
      flow: {
        nodes: [
          { id: 'rest', label: '休息', role: 'wait', loop: true, video: 'videos/rest.mp4', duration: 0.8, media_id: 'm_rest', x: 80, y: 200, prompt: '在发呆' },
          { id: 'reply', label: '回消息', role: 'phone', loop: true, video: 'videos/reply.mp4', duration: 0.8, media_id: 'm_reply', x: 360, y: 200, prompt: '拿起手机' },
        ],
        edges: [
          { id: 'e1', from: 'rest', to: 'reply', label: '有人找' },
          { id: 'e2', from: 'reply', to: 'rest', label: '放下手机' },
        ],
      },
      settings: { crossfade_ms: 200 },
    },
  };
  // 合成夹具：1×1 PNG（引擎只校验扩展名；真实主题的视频由用户在 fish-house 里导出）
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  return buildZip({
    'theme.json': Buffer.from(JSON.stringify(theme, null, 2), 'utf8'),
    'cover.png': png,
    'videos/rest.mp4': png,
    'videos/reply.mp4': png,
  });
}

async function importZip(buffer, filename) {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'application/zip' }), filename);
  return json('/api/house/themes/import', { method: 'POST', body: form });
}

async function state() {
  return get('/api/house/live/state.json');
}

async function main() {
  console.log(`\n\x1b[36m星巢小屋 · fish-house 同构验收\x1b[0m  ${BASE}\n`);

  await step('主题列表（内置 default + AI 角色主题）', async () => {
    const data = await get('/api/house/themes');
    if (!data.themes?.length) throw new Error('没有主题');
    const sprite = data.themes.filter((t) => t.kind === 'sprite');
    if (!data.activeId) throw new Error('缺少 activeId');
    return `${data.themes.length} 个主题（sprite ${sprite.length}）· active=${data.activeId}`;
  });

  await step('live config / state / stats', async () => {
    const config = await get('/api/house/live/config.json');
    const live = await state();
    if (!live.node_id) throw new Error('state 缺少 node_id');
    const stats = await get('/api/house/stats');
    if (!stats.themes?.total || !Array.isArray(stats.history)) throw new Error('stats 字段不完整');
    if (stats.runtime?.node_id !== live.node_id) throw new Error('stats 与 state 的节点不一致');
    return `theme=${live.themeName} node=${live.node_id}(${live.node_role}) seq=${live.seq} crossfade=${config.crossfade_ms} · stats ${stats.themes.total}主题/${stats.themes.nodeTotal}节点/history ${stats.history.length}`;
  });

  await step('SSE 状态流（读 2 帧）', async () => {
    const controller = new AbortController();
    const res = await fetch(`${BASE}/api/house/live/stream`, { signal: controller.signal });
    if (!res.ok || !res.body) throw new Error(`SSE ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const frames = [];
    const started = Date.now();
    while (frames.length < 2 && Date.now() - started < 8000) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const chunk = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const line = chunk.split('\n').find((l) => l.startsWith('data:'));
        if (line) frames.push(JSON.parse(line.slice(5).trim()));
        if (frames.length >= 2) break;
      }
    }
    controller.abort();
    if (frames.length < 2) throw new Error(`只收到 ${frames.length} 帧`);
    return frames.map((f) => f.type).join(' + ');
  });

  await step('主题包导入（fish-house zip）', async () => {
    const res = await importZip(miniThemeZip(), 'smoke-mini.zip');
    if (!res.theme?.meta?.id) throw new Error('导入返回缺少 theme');
    createdThemes.push(res.theme.meta.id);
    return `id=${res.theme.meta.id} nodes=${res.theme.config.flow.nodes.length}`;
  });

  await step('导入主题可激活、activity 选路并在 loop_end 切换', async () => {
    const id = createdThemes[0];
    if (!id) throw new Error('没有可激活的测试主题');
    await post(`/api/house/themes/${id}/activate`, {});
    await sleep(300);
    const before = await state();
    // fish-house 语义：循环节点不直接跳，先记下目标，等前端在循环衔接点回报 loop_end
    const activity = await post('/api/house/live/event', { type: 'activity' });
    const ignored = await post('/api/house/live/report', { type: 'loop_end' });
    await sleep(300);
    const after = await state();
    if (after.node_id === before.node_id) throw new Error('activity + loop_end 后状态未推进');
    if (!activity.pending && !ignored.advanced) throw new Error('activity 未进入等待衔接点状态');
    return `${before.node_id} → ${after.node_id} (activity=${String(activity.pending)} edge=${activity.edgeId ?? '-'})`;
  });

  await step('聊天联动：persona 匹配才走向回消息节点', async () => {
    const id = createdThemes[0];
    if (!id) throw new Error('没有测试主题');
    await post(`/api/house/themes/${id}/activate`, {});
    const before = await state();
    // 不匹配的 persona 不应触发走动
    const mismatch = await fetch(`${BASE}/api/house/live/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'user_message', personaId: 'yunlan' }),
    });
    if (!mismatch.ok) throw new Error(`user_message 事件 ${mismatch.status}`);
    await sleep(200);
    const still = await state();
    if (still.node_id !== before.node_id) throw new Error('persona 不匹配却走动了');
    // 匹配的 persona：预约切到回复节点 → 回报循环衔接点 → 走到 phone
    await post('/api/house/live/event', { type: 'user_message', personaId: 'shenxue' });
    await sleep(100);
    await post('/api/house/live/report', { type: 'loop_end' });
    const started = Date.now();
    let live;
    while (Date.now() - started < 12000) {
      live = await state();
      if (live.node_role === 'phone' || live.node_role === 'both') break;
      await sleep(200);
    }
    if (!(live.node_role === 'phone' || live.node_role === 'both')) throw new Error(`仍停在 ${live.node_id}(${live.node_role})`);
    return `${live.node_id} · bubble=${live.bubble ? '有' : '无'}（不匹配被拒绝）`;
  });

  await step('气泡设置与过期时间', async () => {
    await post('/api/house/live/bubble', { text: '冒烟测试气泡' });
    const live = await state();
    if (!live.bubble) throw new Error('气泡未写入');
    if (!(live.bubble_until > Date.now())) throw new Error('bubble_until 未设置在未来');
    return `${live.bubble} · ${Math.round((live.bubble_until - Date.now()) / 1000)}s`;
  });

  await step('切换到 AI 角色 sprite 主题并校验 material', async () => {
    const data = await get('/api/house/themes');
    const sprite = data.themes.find((t) => t.kind === 'sprite');
    if (!sprite) {
      if (REQUIRE_PETS) throw new Error('没有 sprite 主题');
      throw new SkipStep('没有 sprite 主题（桌宠素材未下载，运行 pnpm pet:fetch 后重跑本项）');
    }
    await post(`/api/house/themes/${sprite.id}/activate`, {});
    await sleep(400);
    const theme = await get(`/api/house/themes/${sprite.id}`);
    const live = await state();
    if (live.themeId !== sprite.id) throw new Error('activeId 未切换');
    const node = theme.config.flow.nodes.find((n) => n.id === live.node_id) ?? theme.config.flow.nodes[0];
    const material = node.material ?? live.material;
    if (!material || material.type !== 'sprite') throw new Error(`节点 material 不是 sprite：${JSON.stringify(material)?.slice(0, 120)}`);
    return `${sprite.name} · ${node.label} · ${material.webp.slice(0, 60)}`;
  });

  await step('导出主题 zip 可下载', async () => {
    const id = createdThemes[0];
    const res = await fetch(`${BASE}/api/house/themes/${id}/export`);
    if (!res.ok) throw new Error(`导出 ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf[0] !== 0x50 || buf[1] !== 0x4b) throw new Error('导出不是 zip');
    return `${(buf.length / 1024).toFixed(1)}KB`;
  });

  await step('切回默认主题 + 清理导入的测试主题', async () => {
    const data = await get('/api/house/themes');
    const fallback = data.themes.find((t) => t.id === 'default') ?? data.themes.find((t) => t.builtin) ?? data.themes[0];
    await post(`/api/house/themes/${fallback.id}/activate`, {});
    if (!KEEP) {
      for (const id of createdThemes) {
        const res = await fetch(`${BASE}/api/house/themes/${id}`, { method: 'DELETE' });
        if (!res.ok && res.status !== 404) throw new Error(`删除 ${id} 失败 ${res.status}`);
      }
    }
    await post('/api/house/live/bubble', { text: '' });
    return `active=${fallback.id}，已清理 ${createdThemes.length} 个测试主题`;
  });

  const failed = results.filter((r) => !r.ok);
  const skipped = results.filter((r) => r.skipped);
  const passed = results.filter((r) => r.ok && !r.skipped).length;
  console.log(`\n${failed.length ? `\x1b[31m${failed.length} 项失败\x1b[0m` : '\x1b[32m全部通过\x1b[0m'} · ${passed}/${results.length - skipped.length}${skipped.length ? `（跳过 ${skipped.length} 项）` : ''}\n`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error('\x1b[31m小屋验收异常：\x1b[0m', err);
  process.exit(1);
});
