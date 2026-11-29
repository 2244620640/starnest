#!/usr/bin/env node
/**
 * 从「黑底角色图」生成 inpaint 背景蒙版（Pillow 阈值 + 连通判定 + 膨胀）。
 *
 * 约定（与 sdxl-bg-inpaint 模板一致）：
 *   - 白色（255）= 要重绘的区域（背景）
 *   - 黑色（0）  = 保留的区域（角色）
 *
 * 用法：
 *   node scripts/make-bg-mask.mjs <角色图> [输出.png] [--threshold 40] [--dilate 6] [--simple] [--invert]
 *
 * 参数：
 *   --threshold N  亮度阈值（0–255，默认 40；像素 max(R,G,B) <= N 视为背景候选）
 *   --dilate N     膨胀半径（像素，默认 6；避免角色边缘漏色）
 *   --simple       只按阈值、不做「与画面边缘连通」判定（保留官方 mask 的简单算法）
 *   --invert       反转（浅底角色图：背景白、角色黑时使用）
 *   --python PATH  指定 Python（默认 DSH 自带解释器，含 Pillow）
 *
 * 默认使用「阈值 + 从画面边缘 flood fill 的连通背景」：只把与边缘相连的暗色区域当背景，
 * 被角色围住的白色衣服/白手套不会被误判成背景。角色是白裙黑底时建议用默认模式。
 *
 * 依赖：Pillow（DSH 自带 python 已包含）。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_PYTHON =
  process.env.DSH_PYTHON ??
  path.join(
    process.env.USERPROFILE || '',
    '.dsh',
    'dsh-runtimes',
    'dsh-primary-runtime',
    'dependencies',
    'python',
    'python.exe',
  );

function usage() {
  console.log(
    '用法: node scripts/make-bg-mask.mjs <角色图> [输出.png] [--threshold 40] [--dilate 6] [--simple] [--invert] [--python PATH]',
  );
}

const args = process.argv.slice(2);
if (!args.length || args.includes('--help') || args.includes('-h')) {
  usage();
  process.exit(args.length ? 0 : 1);
}

const positional = [];
let threshold = 40;
let dilate = 6;
let invert = false;
let simple = false;
let python = DEFAULT_PYTHON;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--threshold') threshold = Number(args[++i]);
  else if (arg === '--dilate') dilate = Number(args[++i]);
  else if (arg === '--invert') invert = true;
  else if (arg === '--simple') simple = true;
  else if (arg === '--python') python = args[++i];
  else if (arg.startsWith('--')) {
    console.error(`未知参数：${arg}`);
    usage();
    process.exit(1);
  } else positional.push(arg);
}
if (!positional[0]) {
  usage();
  process.exit(1);
}
const input = path.resolve(positional[0]);
const output = path.resolve(
  positional[1] ?? path.join(path.dirname(input), `${path.basename(input, path.extname(input))}-mask.png`),
);
if (!fs.existsSync(input)) {
  console.error(`输入文件不存在：${input}`);
  process.exit(1);
}
if (!Number.isFinite(threshold) || threshold < 0 || threshold > 255) {
  console.error('threshold 必须在 0–255 之间');
  process.exit(1);
}
if (!Number.isFinite(dilate) || dilate < 0 || dilate > 64) {
  console.error('dilate 必须在 0–64 之间');
  process.exit(1);
}

const pyCode = String.raw`
import sys
from collections import deque
from PIL import Image, ImageFilter

src, out, threshold, dilate, invert, simple = (
    sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), sys.argv[5] == "1", sys.argv[6] == "1"
)
im = Image.open(src).convert("RGB")
w, h = im.size
px = im.load()
total = w * h

# 1) 阈值候选：max(R,G,B) <= threshold 视为「暗色背景候选」
candidate = bytearray(total)
for y in range(h):
    row = y * w
    for x in range(w):
        r, g, b = px[x, y]
        dark = max(r, g, b) <= threshold
        candidate[row + x] = 1 if (dark != invert) else 0

# 2) 默认只保留「与画面边缘连通」的背景候选（白裙/白手套在角色内部，不会被误判）
bg = bytearray(total)
if simple:
    bg[:] = candidate
else:
    q = deque()
    for x in range(w):
        for y in (0, h - 1):
            idx = y * w + x
            if candidate[idx] and not bg[idx]:
                bg[idx] = 1
                q.append(idx)
    for y in range(h):
        for x in (0, w - 1):
            idx = y * w + x
            if candidate[idx] and not bg[idx]:
                bg[idx] = 1
                q.append(idx)
    while q:
        idx = q.popleft()
        y, x = divmod(idx, w)
        for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
            if 0 <= nx < w and 0 <= ny < h:
                nidx = ny * w + nx
                if candidate[nidx] and not bg[nidx]:
                    bg[nidx] = 1
                    q.append(nidx)

# 3) 生成 mask（白=重绘背景，黑=保留角色），再膨胀白色区域
mask = Image.new("L", (w, h), 0)
mpx = mask.load()
white = 0
for y in range(h):
    row = y * w
    for x in range(w):
        if bg[row + x]:
            mpx[x, y] = 255
            white += 1
if dilate > 0:
    mask = mask.filter(ImageFilter.MaxFilter(dilate * 2 + 1))
mask.save(out, "PNG")
print(f"mask saved: {out} ({w}x{h}, 背景白色区域 {white / total * 100:.1f}% -> 膨胀 {dilate}px)")
`;

const result = spawnSync(
  python,
  ['-c', pyCode, input, output, String(Math.trunc(threshold)), String(Math.trunc(dilate)), invert ? '1' : '0', simple ? '1' : '0'],
  { encoding: 'utf8' },
);
if (result.error) {
  console.error(`调用 Python 失败：${result.error.message}`);
  console.error('可用 --python 指定含 Pillow 的解释器。');
  process.exit(1);
}
if (result.stdout) process.stdout.write(result.stdout);
if (result.status !== 0) {
  console.error(result.stderr || `Python 退出码 ${result.status}`);
  process.exit(result.status ?? 1);
}
console.log(`完成：${output}`);
