#!/usr/bin/env node
/**
 * 自检脚本：一次性检查运行环境、依赖、端口、外部引擎、数据目录。
 * 用法：node scripts/doctor.mjs
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.STARNEST_PORT ?? 57301);
const results = [];
const ok = (name, detail) => results.push({ level: 'ok', name, detail });
const warn = (name, detail) => results.push({ level: 'warn', name, detail });
const bad = (name, detail) => results.push({ level: 'bad', name, detail });

const exists = (...parts) => fs.existsSync(path.join(ROOT, ...parts));

// Node
const major = Number(process.versions.node.split('.')[0]);
if (major >= 22) ok('Node 版本', `v${process.versions.node}（node:sqlite 可用）`);
else bad('Node 版本', `v${process.versions.node} 太低，需要 >= 22.12`);

// 依赖
if (exists('node_modules', 'fastify')) ok('依赖', '已安装');
else bad('依赖', '未安装：请运行 pnpm install');

// 前端构建
if (exists('dist', 'web', 'index.html')) ok('前端构建', 'dist/web 已生成');
else warn('前端构建', '尚未构建：首次启动会自动构建，或运行 vite build');

// 数据目录
if (exists('data', 'starnest.db')) ok('数据库', 'data/starnest.db 已存在');
else warn('数据库', '首次启动时自动创建');

// 工作区
if (exists('workspace')) ok('代码工作区', 'workspace/ 已就绪');
else warn('代码工作区', 'workspace/ 将在首次启动时创建');

// 桌宠素材
try {
  const index = JSON.parse(fs.readFileSync(path.join(ROOT, 'assets', 'pets', 'index.json'), 'utf8'));
  const actions = (index.packs ?? []).reduce((sum, p) => sum + (p.actions?.length ?? 0), 0);
  if (actions) ok('桌宠素材', `${index.packs.length} 个角色包 / ${actions} 个动作`);
  else warn('桌宠素材', '索引为空：运行 pnpm pet:fetch 下载');
} catch {
  warn('桌宠素材', '未下载（桌宠会使用内置 SVG 立绘）：运行 pnpm pet:fetch');
}

// 独立显卡 / 显存（N 卡走 nvidia-smi；A 卡由引擎页另走 rocm-smi/amd-smi）
function detectNvidia() {
  try {
    const res = spawnSync(
      'nvidia-smi',
      ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'],
      { timeout: 6000, windowsHide: true, encoding: 'utf8' },
    );
    if (res.status !== 0 || !res.stdout?.trim()) return null;
    const [name, total, free] = res.stdout.trim().split(/\r?\n/)[0].split(',').map((s) => s.trim());
    const totalMb = Number(total);
    if (!name || !Number.isFinite(totalMb) || totalMb <= 0) return null;
    return { name, totalMb, freeMb: Number(free) };
  } catch {
    return null;
  }
}
const nv = detectNvidia();
if (nv) {
  const gb = (mb) => (mb / 1024).toFixed(1);
  ok('独立显卡', `${nv.name} · ${gb(nv.totalMb)}GB（空闲 ${gb(nv.freeMb)}GB）· CUDA`);
  if (nv.totalMb / 1024 < 8) warn('显存预算', '显存 < 8GB：SDXL 建议 832×1216 / batch 1，视频模型别跑');
  else if (nv.totalMb / 1024 < 20) ok('显存预算', '16GB 档：建议预算 12GB（「部署与预算」页会自动分档）');
} else {
  warn('独立显卡', '未检测到 nvidia-smi：A 卡请装 rocm-smi；无独显时图像/视频走 CPU 或演示引擎');
}

// 语音环境（TTS）：data/tts-venv 由 scripts/setup-tts.ps1 创建（需要 Python 3.10/3.11）
const ttsVenv = path.join(ROOT, 'data', 'tts-venv', 'Scripts', 'python.exe');
if (fs.existsSync(ttsVenv)) {
  const probe = spawnSync(
    ttsVenv,
    ['-c', 'import sys,torch;print(sys.version.split()[0], torch.__version__, torch.cuda.is_available())'],
    { timeout: 60_000, windowsHide: true, encoding: 'utf8' },
  );
  const detail = probe.status === 0 ? probe.stdout.trim() : '';
  if (detail) ok('语音环境', `data/tts-venv · Python/torch/cuda_available = ${detail}`);
  else warn('语音环境', 'data/tts-venv 存在但 torch 自检失败：重跑 scripts/setup-tts.ps1');
} else {
  warn('语音环境', '未安装：运行 scripts/setup-tts.ps1（需 Python 3.10/3.11；只要快可加 -KokoroOnly）');
}

// 外部引擎
function probeHttp(name, url, hint) {
  try {
    const res = spawnSync(
      process.execPath,
      [
        ...(process.platform === 'win32' ? ['--use-system-ca'] : []),
        '-e',
        `fetch(${JSON.stringify(url)}).then(r=>{console.log(r.status);process.exit(0)}).catch(()=>process.exit(1))`,
      ],
      { timeout: 4000, windowsHide: true, encoding: 'utf8' },
    );
    if (res.status === 0) ok(name, `${url} 可访问`);
    else warn(name, `${url} 未响应（${hint}）`);
  } catch {
    warn(name, `检测失败（${hint}）`);
  }
}
probeHttp('Ollama', 'http://127.0.0.1:11434/api/tags', '安装后自动可用');
probeHttp('ComfyUI', 'http://127.0.0.1:8188/system_stats', '本地出图引擎（N 卡装 CUDA/cu128 版，见 docs/reports/laptop-5080-portability-2026-11-28.md §3）');
probeHttp('SD WebUI', 'http://127.0.0.1:7860/sdapi/v1/options', '需 --api 启动');

const blender = spawnSync('where.exe', ['blender'], { windowsHide: true, encoding: 'utf8' });
if (blender.status === 0 && blender.stdout.trim()) ok('Blender', blender.stdout.split(/\r?\n/)[0]);
else warn('Blender', '未在 PATH 中找到，可在设置里手动指定 blender.exe');

// 端口
await new Promise((resolve) => {
  const socket = net.createConnection({ host: '127.0.0.1', port: PORT });
  socket.setTimeout(800);
  socket.on('connect', () => {
    ok('端口', `${PORT} 已被占用（服务可能已在运行）`);
    socket.destroy();
    resolve();
  });
  socket.on('timeout', () => {
    ok('端口', `${PORT} 空闲`);
    socket.destroy();
    resolve();
  });
  socket.on('error', () => {
    ok('端口', `${PORT} 空闲`);
    resolve();
  });
});

// 输出
const icon = { ok: '\x1b[32m✓\x1b[0m', warn: '\x1b[33m!\x1b[0m', bad: '\x1b[31m✗\x1b[0m' };
console.log('\n\x1b[36m星巢 StarNest · 环境自检\x1b[0m\n');
for (const item of results) {
  console.log(`  ${icon[item.level]} ${item.name.padEnd(12, ' ')} ${item.detail}`);
}
const problems = results.filter((r) => r.level === 'bad');
console.log('');
console.log(problems.length ? `\x1b[31m有 ${problems.length} 项需要修复\x1b[0m` : '\x1b[32m全部就绪，可以启动：start.cmd\x1b[0m');
process.exit(problems.length ? 1 : 0);
