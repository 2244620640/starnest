#!/usr/bin/env node
/**
 * 星巢 StarNest — 联网创作 Agent 的「本地假 wiki」（测试专用，不联网）
 *
 * 用途：在没有稳定外网 / 不想污染真实 data 的自动验收里，模拟一个 wiki 站点，
 * 让 Agent 的 search → browse(CDP) → extract → prompt → generate 全链路可重复跑。
 *
 * 接口：
 *   GET /api/search?q=     → { sources: [{ title, url, site }] }（2 条，指向 /wiki/95）
 *   GET /wiki/95           → 角色页 HTML（长篇中文正文 + 2 张真 PNG 立绘 + 1 张 32px 小图标用于过滤测试）
 *   GET /wiki/95-detail    → 第二来源页面（正文 + 1 张真 PNG）
 *   GET /img/<n>.png       → 真实 PNG（300x300 噪声图，体积 >8KB，满足参考图体积门槛）
 *   GET /img/tiny.png      → 32x32 小 PNG（应被 Agent 的尺寸过滤掉）
 *   GET /api/health        → { ok: true }
 *
 * 启动：node scripts/agent-fixture.mjs            （默认 127.0.0.1:8099）
 *       node scripts/agent-fixture.mjs --port 8100
 *       AGENT_FIXTURE_PORT=8100 node scripts/agent-fixture.mjs
 */

import http from 'node:http';
import zlib from 'node:zlib';

/* ------------------------------------------------------------------ 参数 */

const argv = process.argv.slice(2);
function argValue(name, fallback) {
  const withEquals = argv.find((item) => item.startsWith(`${name}=`));
  if (withEquals) return withEquals.slice(name.length + 1);
  const index = argv.indexOf(name);
  if (index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('-')) return argv[index + 1];
  return fallback;
}

const PORT = Number(argValue('--port', process.env.AGENT_FIXTURE_PORT || 8099));
const HOST = argValue('--host', '127.0.0.1');
const QUIET = argv.includes('--quiet');
const BASE = `http://${HOST}:${PORT}`;

function log(...args) {
  if (!QUIET) console.log('[agent-fixture]', ...args);
}

/* ------------------------------------------------------------------ 真 PNG 生成 */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

/** 生成一张真实可解码的 RGB PNG；噪声 + 渐变保证压缩后 >8KB（满足参考图门槛） */
function makePng(width, height, seed = 1) {
  const rowSize = width * 3 + 1;
  const raw = Buffer.alloc(rowSize * height);
  let s = (seed * 2654435761) >>> 0 || 1;
  const rnd = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * rowSize;
    raw[rowOffset] = 0; // filter: none
    for (let x = 0; x < width; x += 1) {
      const offset = rowOffset + 1 + x * 3;
      raw[offset] = Math.floor(60 + 180 * Math.sin((x + seed * 17) * 0.06));
      raw[offset + 1] = Math.floor(40 + 200 * rnd());
      raw[offset + 2] = Math.floor(255 * ((x + y) / (width + height)));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 4 });
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const imageCache = new Map();
function imageFor(name) {
  if (imageCache.has(name)) return imageCache.get(name);
  let buffer;
  if (name === 'tiny') {
    buffer = makePng(32, 32, 7);
  } else {
    const seed = Number(name.replace(/\D/g, '')) || 1;
    buffer = makePng(520, 520, seed);
  }
  imageCache.set(name, buffer);
  return buffer;
}

/* ------------------------------------------------------------------ 页面 HTML */

const ARTICLE_BODY = `
<h2>角色简介</h2>
<p>95式是手机游戏《少女前线》中的战术人形，制造于中国，原型为95式自动步枪。她隶属于战术人形部队，是性格沉稳、纪律严明的人形之一。</p>
<p>外观设定：银白色长发，蓝色瞳孔，身穿白色军装与深色战术外套，腰间系有战术腰带，手持95式步枪。整体配色以白、银、深蓝为主，立绘强调干练的军人气质。</p>
<p>性格与台词：她说话简洁，重视团队配合，对指挥官保持礼貌而可靠的态度。战斗时冷静判断距离与掩护位置，擅长中距离压制。</p>
<p>背景故事：在格里芬服役期间，95式与同伴一起执行防卫与护送任务。她把「可靠」当作自己的信条，也因此在同僚中拥有不错的口碑。</p>
<p>画风建议：二次元厚涂、柔和打光、官方设定集质感；构图以半身或全身立绘为主，突出角色、军装与武器的细节。</p>
`;

function wikiPage(id) {
  const isDetail = id.includes('detail');
  const title = isDetail ? '95式（少女前线）角色设定补遗' : '95式 - 少女前线 - 萌娘百科（测试镜像）';
  const extra =
    isDetail
      ? '<p>补充设定：她的发饰为银色发夹，战术手套为黑色，靴子为深色长靴；常用站姿为单手持枪、侧身看向镜头。</p>'
      : '';
  const images = isDetail
    ? '<img src="/img/3.png" alt="95式 侧身立绘">'
    : '<img src="/img/1.png" alt="95式 立绘"><img src="/img/2.png" alt="95式 战斗姿态">';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta property="og:title" content="${title}">
  <title>${title}</title>
</head>
<body>
  <header><h1>${title}</h1></header>
  <nav><a href="/wiki/95">95式</a> · <a href="/wiki/95-detail">设定补遗</a></nav>
  <main>
    ${ARTICLE_BODY}
    ${extra}
    <figure>${images}</figure>
    <p>本页面由 StarNest 本地假 wiki 提供，用于自动化测试；图片为程序生成的噪声 PNG，不是真实立绘。</p>
  </main>
  <footer><p>星巢 StarNest · agent fixture</p></footer>
</body>
</html>`;
}

/* ------------------------------------------------------------------ HTTP */

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', BASE);
  const pathname = url.pathname;

  if (pathname === '/api/health') return sendJson(res, 200, { ok: true, module: 'agent-fixture' });

  if (pathname === '/api/search') {
    const query = url.searchParams.get('q') || '';
    return sendJson(res, 200, {
      query,
      sources: [
        { title: '少女前线 95式 - 萌娘百科（测试镜像）', url: `${BASE}/wiki/95`, site: '127.0.0.1' },
        { title: '95式（少女前线）角色设定补遗', url: `${BASE}/wiki/95-detail`, site: '127.0.0.1' },
      ],
    });
  }

  if (pathname.startsWith('/wiki/')) {
    const id = decodeURIComponent(pathname.slice('/wiki/'.length)) || '95';
    return sendHtml(res, 200, wikiPage(id));
  }

  if (pathname.startsWith('/img/')) {
    const name = pathname.slice('/img/'.length).replace(/\.png$/i, '');
    if (!/^[a-z0-9_-]{1,20}$/i.test(name)) return sendJson(res, 400, { error: '非法图片名' });
    const buffer = imageFor(name);
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': buffer.length,
      'Cache-Control': 'public, max-age=60',
    });
    return res.end(buffer);
  }

  return sendJson(res, 404, { error: `agent fixture 不支持的路径：${pathname}` });
});

server.listen(PORT, HOST, () => {
  log(`ready at ${BASE}（sources: 2 · 立绘 PNG: 300x300 · 小图标: 32x32）`);
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
