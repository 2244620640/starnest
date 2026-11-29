/**
 * 桌宠窗口边界计算（纯函数，不依赖 Electron，可单测）
 *
 * 三件事：
 *  1. clampToWorkArea：窗口永远不超出桌面可用区域（多显示器时用光标所在屏的 workArea）
 *  2. snapToEdge：拖到靠近边缘时吸附贴边
 *  3. tuckBounds / untuckBounds：贴边收纳（只露一条）/ 滑出还原
 */

'use strict';

/** 距边缘多少像素内触发吸附 */
const SNAP_THRESHOLD = 24;
/** 收纳后露在外面的宽度 */
const TUCK_VISIBLE = 20;

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

/** 把窗口矩形夹进工作区（workArea 是 Electron screen 的 {x,y,width,height}） */
function clampToWorkArea(bounds, area) {
  const width = Math.max(80, num(bounds && bounds.width, 200));
  const height = Math.max(80, num(bounds && bounds.height, 240));
  const areaX = num(area && area.x);
  const areaY = num(area && area.y);
  const areaW = Math.max(1, num(area && area.width, width));
  const areaH = Math.max(1, num(area && area.height, height));
  const maxX = areaX + Math.max(0, areaW - width);
  const maxY = areaY + Math.max(0, areaH - height);
  return {
    x: Math.min(Math.max(num(bounds && bounds.x, areaX), areaX), maxX),
    y: Math.min(Math.max(num(bounds && bounds.y, areaY), areaY), maxY),
    width,
    height,
  };
}

/** 各边到工作区边缘的距离 */
function edgeDistances(bounds, area) {
  return {
    left: num(bounds.x) - num(area.x),
    right: num(area.x) + num(area.width) - (num(bounds.x) + num(bounds.width)),
    top: num(bounds.y) - num(area.y),
    bottom: num(area.y) + num(area.height) - (num(bounds.y) + num(bounds.height)),
  };
}

/**
 * 拖拽结束后判断是否贴边。
 * @returns {{bounds: {x,y,width,height}, edge: 'left'|'right'|'top'|'bottom'|null}}
 */
function snapToEdge(bounds, area, threshold) {
  const limit = Number.isFinite(threshold) ? Number(threshold) : SNAP_THRESHOLD;
  const clamped = clampToWorkArea(bounds, area);
  const dist = edgeDistances(clamped, area);
  let edge = null;
  let best = limit + 1;
  for (const key of ['left', 'right', 'top', 'bottom']) {
    if (dist[key] <= limit && dist[key] < best) {
      best = dist[key];
      edge = key;
    }
  }
  if (!edge) return { bounds: clamped, edge: null };
  const snapped = { ...clamped };
  if (edge === 'left') snapped.x = num(area.x);
  if (edge === 'right') snapped.x = num(area.x) + num(area.width) - clamped.width;
  if (edge === 'top') snapped.y = num(area.y);
  if (edge === 'bottom') snapped.y = num(area.y) + num(area.height) - clamped.height;
  return { bounds: snapped, edge };
}

/** 贴边收纳：只露出 visible 像素宽的一条（贴着指定边） */
function tuckBounds(bounds, area, edge, visible) {
  const show = Math.max(6, num(visible, TUCK_VISIBLE));
  const b = { ...clampToWorkArea(bounds, area) };
  if (edge === 'left') b.x = num(area.x) - b.width + show;
  else if (edge === 'right') b.x = num(area.x) + num(area.width) - show;
  else if (edge === 'top') b.y = num(area.y) - b.height + show;
  else if (edge === 'bottom') b.y = num(area.y) + num(area.height) - show;
  return b;
}

/** 从收纳态滑出：贴边但完整可见 */
function untuckBounds(bounds, area, edge) {
  const b = { ...clampToWorkArea(bounds, area) };
  if (edge === 'left') b.x = num(area.x);
  else if (edge === 'right') b.x = num(area.x) + num(area.width) - b.width;
  else if (edge === 'top') b.y = num(area.y);
  else if (edge === 'bottom') b.y = num(area.y) + num(area.height) - b.height;
  return clampToWorkArea(b, area);
}

/** 收纳后仍可见的那一条（用于判断光标是否悬停其上） */
function tuckStripBounds(tucked, area, edge, visible) {
  const show = Math.max(6, num(visible, TUCK_VISIBLE));
  const b = { ...tucked };
  if (edge === 'left') return { x: num(area.x), y: b.y, width: show, height: b.height };
  if (edge === 'right') return { x: num(area.x) + num(area.width) - show, y: b.y, width: show, height: b.height };
  if (edge === 'top') return { x: b.x, y: num(area.y), width: b.width, height: show };
  if (edge === 'bottom') return { x: b.x, y: num(area.y) + num(area.height) - show, width: b.width, height: show };
  return { x: b.x, y: b.y, width: b.width, height: b.height };
}

module.exports = {
  SNAP_THRESHOLD,
  TUCK_VISIBLE,
  clampToWorkArea,
  edgeDistances,
  snapToEdge,
  tuckBounds,
  untuckBounds,
  tuckStripBounds,
};
