import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../env.ts';
import { uid } from './../utils.ts';

/**
 * 离线演示美术：把提示词哈希成一张抽象 SVG 作品。
 * 用途：没有接任何绘图后端时，也能完整验证「提交 → 队列 → 画廊」链路。
 */
function hash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rng(seed: number) {
  let s = seed || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 100000) / 100000;
  };
}

const HUE_SETS = [
  [196, 268, 322],
  [12, 38, 190],
  [150, 196, 92],
  [286, 206, 44],
  [340, 12, 260],
];

function esc(text: string): string {
  return text.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);
}

export function placeholderArt(
  prompt: string,
  width: number,
  height: number,
  seed = 0,
  opts: { animated?: boolean; label?: string } = {},
): string {
  const h = hash(`${prompt}|${seed}|${width}x${height}`);
  const rand = rng(h);
  const hues = HUE_SETS[h % HUE_SETS.length];
  const base = hues[0];
  const blobs = Array.from({ length: 7 }, (_, i) => {
    const cx = Math.round(rand() * width);
    const cy = Math.round(rand() * height);
    const r = Math.round((0.12 + rand() * 0.32) * Math.min(width, height));
    const hue = hues[i % hues.length] + Math.round(rand() * 30 - 15);
    const opacity = (0.2 + rand() * 0.45).toFixed(2);
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="hsl(${hue} 85% 62%)" opacity="${opacity}" filter="url(#blur)"/>`;
  }).join('\n      ');

  const rings = Array.from({ length: 3 }, (_, i) => {
    const cx = Math.round(width * (0.25 + rand() * 0.5));
    const cy = Math.round(height * (0.25 + rand() * 0.5));
    const r = Math.round(Math.min(width, height) * (0.18 + i * 0.12));
    const animate = opts.animated
      ? `<animate attributeName="r" values="${r};${r + 18};${r}" dur="${6 + i * 2}s" repeatCount="indefinite"/>`
      : '';
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="hsl(${hues[(i + 1) % hues.length]} 90% 70%)" stroke-width="${1 + i}" opacity="${0.35 - i * 0.08}">${animate}</circle>`;
  }).join('\n      ');

  const sparkles = Array.from({ length: 26 }, () => {
    const x = Math.round(rand() * width);
    const y = Math.round(rand() * height);
    const s = (0.6 + rand() * 2.4).toFixed(1);
    const animate = opts.animated
      ? `<animate attributeName="opacity" values="0.2;0.9;0.2" dur="${(2 + rand() * 4).toFixed(1)}s" repeatCount="indefinite"/>`
      : '';
    return `<circle cx="${x}" cy="${y}" r="${s}" fill="#fff" opacity="${(0.15 + rand() * 0.55).toFixed(2)}">${animate}</circle>`;
  }).join('\n      ');

  const label = esc(opts.label ?? 'NEST PIXEL · OFFLINE DEMO');
  const promptText = esc(prompt.length > 96 ? `${prompt.slice(0, 96)}…` : prompt);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="hsl(${base} 55% 9%)"/>
      <stop offset="55%" stop-color="hsl(${(base + 40) % 360} 62% 14%)"/>
      <stop offset="100%" stop-color="hsl(${hues[2]} 60% 8%)"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.5" cy="0.42" r="0.65">
      <stop offset="0%" stop-color="hsl(${hues[1]} 95% 66%)" stop-opacity="0.5"/>
      <stop offset="100%" stop-color="hsl(${hues[1]} 95% 50%)" stop-opacity="0"/>
    </radialGradient>
    <filter id="blur" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${Math.round(Math.min(width, height) / 16)}"/></filter>
    <filter id="grain"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="3" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/></filter>
  </defs>
  <rect width="100%" height="100%" fill="url(#bg)"/>
  <rect width="100%" height="100%" fill="url(#glow)"/>
  <g>
      ${blobs}
      ${rings}
      ${sparkles}
  </g>
  <rect width="100%" height="100%" filter="url(#grain)" opacity="0.05"/>
  <g font-family="Segoe UI, Microsoft YaHei, sans-serif">
    <rect x="0" y="${height - 132}" width="100%" height="132" fill="url(#fade)" opacity="0.72"/>
    <text x="40" y="${height - 82}" fill="#ffffff" font-size="${Math.round(Math.min(width, height) / 30)}" opacity="0.55" letter-spacing="4">${label}</text>
    <text x="40" y="${height - 40}" fill="#ffffff" font-size="${Math.round(Math.min(width, height) / 24)}" opacity="0.92">${promptText}</text>
  </g>
  <defs>
    <linearGradient id="fade" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#000" stop-opacity="0"/>
      <stop offset="100%" stop-color="#000" stop-opacity="0.85"/>
    </linearGradient>
  </defs>
</svg>`;
}

export function writePlaceholderImage(
  prompt: string,
  width: number,
  height: number,
  seed = 0,
  kind: 'image' | 'video' | 'mesh' = 'image',
): { file: string; url: string; width: number; height: number; mime: string } {
  const dir = kind === 'video' ? PATHS.videos : kind === 'mesh' ? PATHS.renders : PATHS.images;
  fs.mkdirSync(dir, { recursive: true });
  const name = `${uid(kind === 'image' ? 'img' : kind === 'video' ? 'vid' : 'rnd')}.svg`;
  const file = path.join(dir, name);
  const label =
    kind === 'image' ? 'NEST PIXEL · OFFLINE DEMO' : kind === 'video' ? 'NEST MOTION · OFFLINE DEMO' : 'NEST MESH · OFFLINE DEMO';
  const svg = placeholderArt(prompt || '未命名作品', width, height, seed, { animated: kind !== 'image', label });
  fs.writeFileSync(file, svg, 'utf8');
  return {
    file,
    url: `/media/${kind === 'video' ? 'videos' : kind === 'mesh' ? 'renders' : 'images'}/${name}`,
    width,
    height,
    mime: 'image/svg+xml',
  };
}
