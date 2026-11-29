#!/usr/bin/env node
/**
 * 星巢 · 一键全量验收
 *
 * 顺序执行（任一失败仍继续跑完，最后汇总）：
 *   1) tsc --noEmit
 *   2) vite build
 *   3) verify-ui（13 页 UI 冒烟，需后端 57301 在线）
 *   4) smoke（接口/对话/文档/图像/视频/3D/宿舍/桌宠）
 *   5) smoke-house（fish-house 主题/SSE/画布）
 *   6) smoke-prompt（提示词润色/反推/规则兜底）
 *   7) smoke-local-provider（mock 8000/8080 验证本地模型 provider 自动同步）
 *
 * 用法：
 *   node scripts/verify-all.mjs                # 默认全部（不含 agent 网络用例）
 *   node scripts/verify-all.mjs --agent        # 追加 smoke-agent --no-network
 *   node scripts/verify-all.mjs --skip=build   # 跳过某一步（可重复，如 --skip=build --skip=ui）
 *
 * 注意：跑 UI/冒烟会开无头浏览器，32GB 低内存机器建议先停 ComfyUI/大模型再执行。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';

const root = path.resolve(import.meta.dirname, '..');
const node = process.execPath;
const args = process.argv.slice(2);
const skip = new Set(
  args
    .filter((item) => item.startsWith('--skip='))
    .map((item) => item.slice('--skip='.length).trim())
    .filter(Boolean),
);
const withAgent = args.includes('--agent');

const steps = [
  { id: 'typecheck', name: '类型检查', args: ['node_modules/typescript/bin/tsc', '--noEmit'] },
  { id: 'build', name: '前端构建', args: ['node_modules/vite/bin/vite.js', 'build'] },
  { id: 'ui', name: 'UI 页面（13 页）', args: ['scripts/verify-ui.mjs'] },
  { id: 'smoke', name: '接口冒烟', args: ['scripts/smoke.mjs', '--clean'] },
  { id: 'house', name: '小屋冒烟', args: ['scripts/smoke-house.mjs'] },
  { id: 'prompt', name: '提示词链路', args: ['scripts/smoke-prompt.mjs'] },
  { id: 'deploy', name: '部署与预算（清单/方案/下载）', args: ['scripts/verify-deploy.mjs'] },
  { id: 'local-provider', name: '本地模型 provider 同步（Qwen）', args: ['scripts/smoke-local-provider.mjs'] },
  { id: 'local-provider-swift', name: '本地模型 provider 同步（Swift）', args: ['scripts/smoke-local-provider.mjs', '--port', '8080', '--id', 'swift15'] },
  ...(withAgent ? [{ id: 'agent', name: '联网创作 Agent', args: ['scripts/smoke-agent.mjs', '--no-network'] }] : []),
];

function runStep(step) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(node, step.args, {
      cwd: root,
      stdio: 'inherit',
      // 静默验收：子进程一律不弹窗、不出声（Electron 隐藏 / TTS 静音 / 浏览器 --mute-audio）
    env: { ...process.env, FORCE_COLOR: '1', STARNEST_HIDDEN: '1', STARNEST_MUTE: '1' },
      windowsHide: true,
    });
    child.once('error', (error) => {
      console.error(`\n[${step.name}] 启动失败：${error.message}`);
      resolve({ step, ok: false, ms: Date.now() - startedAt });
    });
    child.once('exit', (code, signal) => {
      const ok = code === 0;
      if (!ok) console.error(`\n[${step.name}] 退出码 ${code ?? signal}`);
      resolve({ step, ok, ms: Date.now() - startedAt });
    });
  });
}

function fmt(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

console.log('\n\x1b[36m星巢 StarNest · 一键全量验收\x1b[0m');
console.log(`仓库：${root}`);
console.log(`步骤：${steps.map((item) => item.id).join(' → ')}${withAgent ? '' : '（不含 agent，可加 --agent）'}\n`);

const results = [];
for (const step of steps) {
  if (skip.has(step.id)) {
    console.log(`\n\x1b[90m[${step.name}] 跳过（--skip=${step.id}）\x1b[0m`);
    results.push({ step, skipped: true, ok: true, ms: 0 });
    continue;
  }
  console.log(`\n\x1b[1m▶ ${step.name}\x1b[0m  \x1b[90m(${step.args.join(' ')})\x1b[0m`);
  const result = await runStep(step);
  results.push(result);
  if (result.ok) console.log(`\x1b[32m✓ ${step.name}  ${fmt(result.ms)}\x1b[0m`);
  else console.log(`\x1b[31m✗ ${step.name}  ${fmt(result.ms)}\x1b[0m`);
}

const failed = results.filter((item) => !item.ok);
console.log('\n\x1b[36m──────── 汇总 ────────\x1b[0m');
for (const item of results) {
  const mark = item.skipped ? '\x1b[90m–\x1b[0m' : item.ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m';
  console.log(`  ${mark} ${item.step.name}${item.skipped ? '（跳过）' : `  ${fmt(item.ms)}`}`);
}
if (failed.length) {
  console.log(`\n\x1b[31m${failed.length} 步失败\x1b[0m · ${results.length - failed.length}/${results.length} 通过\n`);
  process.exit(1);
}
console.log(`\n\x1b[32m全部通过\x1b[0m · ${results.filter((item) => !item.skipped).length}/${results.filter((item) => !item.skipped).length}\n`);
