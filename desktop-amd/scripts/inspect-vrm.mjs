#!/usr/bin/env node
/**
 * VRM / GLB 皮套自检（命令行，不需要启动星巢）
 *
 * 用法：
 *   node --import tsx scripts/inspect-vrm.mjs "D:\皮套\model.vrm"
 *   node --import tsx scripts/inspect-vrm.mjs            # 不给参数则自检 data/avatars 下所有模型
 *
 * 输出：VRM 版本、骨骼数、morph target（口型/眨眼/表情分类）、身高包围盒、可疑问题。
 */
import path from 'node:path';
import fs from 'node:fs';
import { inspectVrm } from '../src/server/services/vrmInspect.ts';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const args = process.argv.slice(2);
const targets = args.length
  ? args
  : fs
      .readdirSync(path.join(ROOT, 'data', 'avatars'))
      .filter((name) => /\.(vrm|glb|gltf)$/i.test(name))
      .map((name) => path.join(ROOT, 'data', 'avatars', name));

if (!targets.length) {
  console.log('没有可检查的模型：把 .vrm / .glb 放进 data/avatars/，或直接传文件路径。');
  process.exit(0);
}

let problems = 0;
for (const file of targets) {
  const result = inspectVrm(file);
  console.log('─'.repeat(60));
  console.log(`文件: ${result.name}（${(result.sizeBytes / 1024 / 1024).toFixed(1)}MB）`);
  if (!result.ok) {
    console.log(`  ✗ ${result.error}`);
    problems += 1;
    continue;
  }
  console.log(`  格式: ${result.vrmVersion ? `VRM ${result.vrmVersion}` : '普通 GLB'} ｜ 生成器: ${result.generator ?? '未知'}`);
  console.log(`  结构: 节点 ${result.nodes} / 网格 ${result.meshes} / 材质 ${result.materials} / 骨骼 ${result.boneCount}`);
  if (result.bbox) console.log(`  身高: ${result.bbox.height}m × 宽 ${result.bbox.width}m × 厚 ${result.bbox.depth}m`);
  console.log(`  口型: ${result.guesses.mouth.join(' / ') || '(未找到)'}`);
  console.log(`  眨眼: ${result.guesses.blink.join(' / ') || '(未找到)'}`);
  console.log(`  表情: ${result.guesses.expressions.slice(0, 10).join(' / ') || '(未找到)'}（morph 共 ${result.morphTargets.length} 个）`);
  for (const warning of result.warnings) console.log(`  ! ${warning}`);
  problems += result.warnings.filter((warning) => warning !== '未发现明显问题').length;
}
console.log('─'.repeat(60));
console.log(problems ? `共 ${problems} 处需要注意（不影响加载，但会影响口型/表情效果）` : '全部正常');