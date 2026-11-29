#!/usr/bin/env node
/**
 * 开源优秀方案检索汇报 CLI（可定时跑）
 *
 * 用法：
 *   node scripts/oss-report.mjs --topic "text-to-image 本地部署" [--max 8] [--out docs/research] [--provider ollama] [--model qwen3:8b]
 *
 * 说明：脚本会自动用 `--use-system-ca --import tsx` 重新执行（GitHub/HuggingFace 在本机需要系统 CA）；
 * 报告默认写到 docs/research/<topic>-YYYYMMDD.md，同时打印 JSON 摘要。
 */

import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (process.env.__OSSR_TSX !== '1') {
  const result = spawnSync(
    process.execPath,
    ['--use-system-ca', '--import', 'tsx', fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { cwd: ROOT, stdio: 'inherit', env: { ...process.env, __OSSR_TSX: '1' }, windowsHide: true },
  );
  process.exit(result.status ?? 1);
}

function argValue(name, fallback) {
  const argv = process.argv.slice(2);
  const withEquals = argv.find((item) => item.startsWith(`${name}=`));
  if (withEquals) return withEquals.slice(name.length + 1);
  const index = argv.indexOf(name);
  if (index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('-')) return argv[index + 1];
  return fallback;
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log('用法: node scripts/oss-report.mjs --topic "..." [--max 8] [--out docs/research] [--provider <id>] [--model <id>]');
  process.exit(0);
}

const topic = argValue('--topic', '').trim();
if (!topic) {
  console.error('缺少 --topic。示例：node scripts/oss-report.mjs --topic "text-to-image 本地部署"');
  process.exit(1);
}
const maxResults = Number(argValue('--max', '8')) || 8;
const outDir = path.resolve(ROOT, argValue('--out', 'docs/research'));
const providerId = argValue('--provider', '') || undefined;
const model = argValue('--model', '') || undefined;

const { generateResearchReport } = await import('../src/server/services/browser/research.ts');
try {
  const report = await generateResearchReport({ topic, maxResults, providerId, model, outDir });
  console.log(`\n📄 报告已保存：${report.path}`);
  console.log(`   主题：${report.topic} · 候选：${report.candidateCount} · 模型：${report.provider}/${report.model} · 耗时：${(report.elapsedMs / 1000).toFixed(1)}s`);
  console.log('\nFindings:');
  for (const [index, finding] of report.findings.entries()) {
    console.log(`  ${index + 1}. ${finding.name}${finding.stars !== undefined ? ` ★${finding.stars}` : ''}`);
    console.log(`     ${finding.url}`);
    console.log(`     ${finding.why}`);
    console.log(`     适用：${finding.applicable} · license：${finding.license}`);
  }
  if (report.warnings.length) {
    console.log('\nWarnings:');
    for (const warning of report.warnings) console.log(`  - ${warning}`);
  }
  console.log(`\nJSON: ${JSON.stringify({ path: report.path, findings: report.findings.length, suggestions: report.suggestions.length, risks: report.risks.length, provider: report.provider, model: report.model })}`);
  process.exit(report.findings.length >= 3 ? 0 : 2);
} catch (err) {
  console.error('调研失败：', err instanceof Error ? err.message : err);
  process.exit(1);
}
