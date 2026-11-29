#!/usr/bin/env node
/**
 * 生成应用图标：apps/desktop/icon.png（256×256）与 apps/desktop/build/icon.ico（Windows）。
 * 纯 Node 实现，不依赖图形库：手写 PNG 编码 + ICO 封装。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIZE = 256;
const SS = 3; // 超采样倍数（抗锯齿）

const INK = [29, 28, 26];
const PAPER = [247, 246, 244];
const ACCENT = [180, 83, 47];

const pixels = new Uint8Array(SIZE * SIZE * 4);

function blend(x, y, color, alpha) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE || alpha <= 0) return;
  const i = (y * SIZE + x) * 4;
  const a = Math.min(1, alpha);
  const src = color;
  const dstA = pixels[i + 3] / 255;
  const outA = a + dstA * (1 - a);
  if (outA <= 0) return;
  for (let c = 0; c < 3; c++) {
    const dst = pixels[i + c];
    pixels[i + c] = Math.round((src[c] * a + dst * dstA * (1 - a)) / outA);
  }
  pixels[i + 3] = Math.round(outA * 255);
}

function roundedRectCoverage(px, py, x0, y0, x1, y1, radius) {
  // 判断点是否在圆角矩形内（px,py 为像素中心坐标）
  const cx = Math.min(Math.max(px, x0 + radius), x1 - radius);
  const cy = Math.min(Math.max(py, y0 + radius), y1 - radius);
  if (px >= x0 && px <= x1 && py >= y0 + radius && py <= y1 - radius) return true;
  if (py >= y0 && py <= y1 && px >= x0 + radius && px <= x1 - radius) return true;
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function inPolygon(px, py, points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

// 四角星（sparkle）
const CX = 128;
const CY = 128;
const R_OUT = 92;
const R_IN = 17;
const STAR = [];
for (let i = 0; i < 8; i++) {
  const angle = (Math.PI / 4) * i - Math.PI / 2;
  const r = i % 2 === 0 ? R_OUT : R_IN;
  STAR.push([CX + Math.cos(angle) * r, CY + Math.sin(angle) * r]);
}

// 背景圆角方块
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let cover = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const px = x + (sx + 0.5) / SS;
        const py = y + (sy + 0.5) / SS;
        if (roundedRectCoverage(px, py, 8, 8, SIZE - 8, SIZE - 8, 56)) cover += 1;
      }
    }
    if (cover) blend(x, y, INK, cover / (SS * SS));
  }
}

// 星星
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let cover = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        if (inPolygon(x + (sx + 0.5) / SS, y + (sy + 0.5) / SS, STAR)) cover += 1;
      }
    }
    if (cover) blend(x, y, PAPER, cover / (SS * SS));
  }
}

// 右下角赭色小点
const DOT = { cx: 196, cy: 196, r: 15 };
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let cover = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const dx = x + (sx + 0.5) / SS - DOT.cx;
        const dy = y + (sy + 0.5) / SS - DOT.cy;
        if (dx * dx + dy * dy <= DOT.r * DOT.r) cover += 1;
      }
    }
    if (cover) blend(x, y, ACCENT, cover / (SS * SS));
  }
}

/* ---------------------------------------------------------------- PNG 编码 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

const png = encodePng(SIZE, SIZE, pixels);

/* ---------------------------------------------------------------- ICO 封装 */

function encodeIco(pngBuffer, size) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(1, 4); // count
  const entry = Buffer.alloc(16);
  entry[0] = size >= 256 ? 0 : size;
  entry[1] = size >= 256 ? 0 : size;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4); // planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(pngBuffer.length, 8);
  entry.writeUInt32LE(22, 12);
  return Buffer.concat([header, entry, pngBuffer]);
}

const iconPng = path.join(ROOT, 'apps', 'desktop', 'icon.png');
const iconIco = path.join(ROOT, 'apps', 'desktop', 'build', 'icon.ico');
fs.mkdirSync(path.dirname(iconIco), { recursive: true });
fs.writeFileSync(iconPng, png);
fs.writeFileSync(iconIco, encodeIco(png, SIZE));
console.log(`[icon] 已生成 ${iconPng} (${(png.length / 1024).toFixed(1)}KB)`);
console.log(`[icon] 已生成 ${iconIco} (${(fs.statSync(iconIco).size / 1024).toFixed(1)}KB)`);
