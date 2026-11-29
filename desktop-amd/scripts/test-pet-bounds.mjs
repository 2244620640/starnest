// 桌宠边界/吸附/收纳 纯函数单测（node scripts/test-pet-bounds.mjs）
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pb = require(path.join(ROOT, 'apps', 'desktop', 'petBounds.cjs'));

let pass = 0;
let fail = 0;
function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    pass += 1;
    console.log(`  ✓ ${label}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${label}\n      期望 ${e}\n      实际 ${a}`);
  }
}

const area = { x: 0, y: 0, width: 1920, height: 1040 };
const area2 = { x: 1920, y: 0, width: 1280, height: 720 };

console.log('clampToWorkArea');
eq(pb.clampToWorkArea({ x: 100, y: 200, width: 280, height: 320 }, area), { x: 100, y: 200, width: 280, height: 320 }, '区内不动');
eq(pb.clampToWorkArea({ x: -50, y: -80, width: 280, height: 320 }, area), { x: 0, y: 0, width: 280, height: 320 }, '左上越界夹回');
eq(pb.clampToWorkArea({ x: 1800, y: 1000, width: 280, height: 320 }, area), { x: 1640, y: 720, width: 280, height: 320 }, '右下越界夹回');
eq(pb.clampToWorkArea({ x: 50, y: 50, width: 2200, height: 1200 }, area), { x: 0, y: 0, width: 2200, height: 1200 }, '窗口比屏大时贴左上');
eq(pb.clampToWorkArea({ x: 2000, y: 100, width: 280, height: 320 }, area2), { x: 2000, y: 100, width: 280, height: 320 }, '第二块屏（负坐标无关）不误夹');

console.log('snapToEdge');
eq(pb.snapToEdge({ x: 10, y: 300, width: 280, height: 320 }, area).edge, 'left', '靠左 10px 吸附');
eq(pb.snapToEdge({ x: 10, y: 300, width: 280, height: 320 }, area).bounds.x, 0, '左吸附后 x=0');
eq(pb.snapToEdge({ x: 1620, y: 300, width: 280, height: 320 }, area).edge, 'right', '靠右 20px 吸附');
eq(pb.snapToEdge({ x: 1620, y: 300, width: 280, height: 320 }, area).bounds.x, 1640, '右吸附后贴右边');
eq(pb.snapToEdge({ x: 700, y: 300, width: 280, height: 320 }, area).edge, null, '中间不吸附');
eq(pb.snapToEdge({ x: 700, y: 700, width: 280, height: 320 }, area).edge, 'bottom', '贴底吸附');
eq(pb.snapToEdge({ x: 700, y: 700, width: 280, height: 320 }, area).bounds.y, 720, '底吸附后贴底');
eq(pb.snapToEdge({ x: 700, y: 5, width: 280, height: 320 }, area).edge, 'top', '贴顶吸附');
eq(pb.snapToEdge({ x: 2910, y: 300, width: 280, height: 320 }, area2).edge, 'right', '第二块屏右吸附');
eq(pb.snapToEdge({ x: 2910, y: 300, width: 280, height: 320 }, area2).bounds.x, 2920, '第二块屏右吸附坐标');

console.log('tuck / untuck');
const right = { x: 1640, y: 300, width: 280, height: 320 };
eq(pb.tuckBounds(right, area, 'right').x, 1900, '右收纳只露 20px');
eq(pb.tuckStripBounds({ x: 1900, y: 300, width: 280, height: 320 }, area, 'right'), { x: 1900, y: 300, width: 20, height: 320 }, '右侧露出条位置');
eq(pb.untuckBounds({ x: 1900, y: 300, width: 280, height: 320 }, area, 'right').x, 1640, '右滑出还原');
eq(pb.tuckBounds({ x: 0, y: 300, width: 280, height: 320 }, area, 'left').x, -260, '左收纳只露 20px');
eq(pb.tuckStripBounds({ x: -260, y: 300, width: 280, height: 320 }, area, 'left'), { x: 0, y: 300, width: 20, height: 320 }, '左侧露出条位置');
eq(pb.untuckBounds({ x: -260, y: 300, width: 280, height: 320 }, area, 'left').x, 0, '左滑出还原');
eq(pb.untuckBounds(pb.tuckBounds({ x: 700, y: 600, width: 280, height: 320 }, area, 'bottom'), area, 'bottom').y, 720, '底收纳→还原');

console.log(`\n结果：${pass}/${pass + fail} 通过${fail ? `，${fail} 失败` : ''}`);
process.exit(fail ? 1 : 0);
