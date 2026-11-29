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

console.log('edgeOffset（贴边时桌宠滑到屏幕边）');
eq(pb.edgeOffset('left', { width: 280, height: 300 }, { left: 64, top: 140, width: 152, height: 152 }), { dx: -64, dy: 0 }, '左边：桌宠左移 64 触边');
eq(pb.edgeOffset('right', { width: 280, height: 300 }, { left: 64, top: 140, width: 152, height: 152 }), { dx: 64, dy: 0 }, '右边：桌宠右移 64 触边');
eq(pb.edgeOffset('bottom', { width: 280, height: 300 }, { left: 64, top: 140, width: 152, height: 152 }), { dx: 0, dy: 8 }, '下边：桌宠下移 8 触底');
eq(pb.edgeOffset('top', { width: 280, height: 300 }, { left: 64, top: 140, width: 152, height: 152 }), { dx: 0, dy: -140 }, '上边：桌宠上移到底');
eq(pb.edgeOffset(null, { width: 280, height: 300 }, { left: 64, top: 140, width: 152, height: 152 }), { dx: 0, dy: 0 }, '无贴边：不偏移');

console.log('slidePetTo（气泡/桌宠解耦）');
const winSize = { width: 280, height: 292 };
const petBox = { left: 64, top: 132, width: 152, height: 152 };
{
  const r = pb.slidePetTo({ x: 800, y: 500 }, area, winSize, petBox);
  eq(r.dx, 0, '中间拖动：桌宠不偏移');
  eq(r.winX, 736, '中间拖动：窗口跟着桌宠');
}
{
  const r = pb.slidePetTo({ x: -200, y: 500 }, area, winSize, petBox);
  eq(r.winX, 0, '左边：窗口贴住屏幕左边');
  eq(r.dx, -64, '左边：桌宠在窗口内继续左移到底');
  eq(r.winX + petBox.left + r.dx, 0, '左边：桌宠屏幕左边缘 = 0（真正触边）');
}
{
  const r = pb.slidePetTo({ x: 5000, y: 500 }, area, winSize, petBox);
  eq(r.winX, 1640, '右边：窗口贴住屏幕右边');
  eq(r.dx, 64, '右边：桌宠继续右移到边');
  eq(r.winX + petBox.left + r.dx + petBox.width, 1920, '右边：桌宠右边缘 = 屏幕右边');
}
{
  const r = pb.slidePetTo({ x: 800, y: 5000 }, area, winSize, petBox);
  eq(r.winY, 748, '下边：窗口贴住屏幕下边');
  eq(r.dy, 8, '下边：桌宠在窗口内继续下移 8px');
  eq(r.winY + petBox.top + r.dy + petBox.height, 1040, '下边：桌宠底边 = 屏幕下边');
}
{
  const r = pb.slidePetTo({ x: 800, y: 500 }, area, winSize, petBox);
  eq(r.dy, 0, '中间：垂直不偏移');
}

console.log(`\n结果：${pass}/${pass + fail} 通过${fail ? `，${fail} 失败` : ''}`);
process.exit(fail ? 1 : 0);
