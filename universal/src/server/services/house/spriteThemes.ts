/**
 * 由桌宠素材包（assets/pets/index.json）生成 9 套「精灵图（sprite）主题」。
 *
 * 一套 sprite 主题 = 与官方 default 主题相同的 7 节点画布，但节点素材不是 mp4，
 * 而是桌宠 WebP 精灵图：`material = { type: 'sprite', webp, frameWidth, frameHeight, columns, rows, frameCount, fps }`。
 * 因此不需要复制任何素材、不需要视频，也不占用 data 空间。
 *
 * 动作映射（优先按分类，缺分类时退化为位次兜底，保证 7 个节点都有可用素材）：
 *   rest            ← 待机             loop   wait
 *   phone_pickup    ← 点击回应          once   action
 *   phone_loop      ← 点击回应 / 工作状态 loop   phone
 *   phone_putdown   ← 转向 / 移动       once   transition
 *   computer_go     ← 移动             once   transition
 *   computer_loop   ← 工作状态          loop   both
 *   computer_rest   ← 移动             once   transition
 *
 * charId 映射沿用 scripts/fetch-pets.mjs 的 CHAR_MAP。
 */

import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../../env.ts';
import { ROOMMATE_BY_ID } from '../../../shared/characters.ts';
import type { HouseFlowEdge, HouseFlowNode, HouseMaterialSprite, HouseNodeRole, HouseTheme } from '../../../shared/types.ts';
import type { PetAction, PetPack } from '../../../shared/types.ts';

/** 桌宠包 id → 宿舍住客 id（与 scripts/fetch-pets.mjs 保持一致） */
export const CHAR_MAP: Record<string, string> = {
  gpt: 'xingye',
  claude: 'yunlan',
  gemini: 'shuangshuang',
  qwen: 'qianwen',
  glm: 'lingxi',
  kimi: 'yuejian',
  grok: 'doudou',
  dsh: 'shenxue',
  dsh1: 'xiaowo',
};

interface SpriteNodeSpec {
  key: string;
  label: string;
  role: HouseNodeRole;
  loop: boolean;
  prompt: string;
  /** 分类优先链 */
  categories: string[];
  x: number;
  y: number;
}

/** 与默认主题相同的画布骨架 */
const NODE_SPECS: SpriteNodeSpec[] = [
  {
    key: 'rest',
    label: '休息',
    role: 'wait',
    loop: true,
    prompt: '窝在房间里发呆，偶尔看向窗外',
    categories: ['待机'],
    x: 80,
    y: 220,
  },
  {
    key: 'phone_pickup',
    label: '拿起手机',
    role: 'action',
    loop: false,
    prompt: '听到提示音，伸手去拿手机',
    categories: ['点击回应'],
    x: 330,
    y: 80,
  },
  {
    key: 'phone_loop',
    label: '回消息',
    role: 'phone',
    loop: true,
    prompt: '低头看手机，认真回消息',
    categories: ['点击回应', '工作状态'],
    x: 580,
    y: 80,
  },
  {
    key: 'phone_putdown',
    label: '放下手机',
    role: 'transition',
    loop: false,
    prompt: '把手机放回桌上，伸个懒腰',
    categories: ['转向', '移动'],
    x: 830,
    y: 80,
  },
  {
    key: 'computer_go',
    label: '去电脑',
    role: 'transition',
    loop: false,
    prompt: '起身走向电脑桌',
    categories: ['移动'],
    x: 330,
    y: 380,
  },
  {
    key: 'computer_loop',
    label: '玩电脑',
    role: 'both',
    loop: true,
    prompt: '坐在电脑前敲键盘干活',
    categories: ['工作状态'],
    x: 580,
    y: 380,
  },
  {
    key: 'computer_rest',
    label: '电脑回休息',
    role: 'transition',
    loop: false,
    prompt: '从电脑前起身回到休息的地方',
    categories: ['移动'],
    x: 830,
    y: 380,
  },
];

/** 与默认主题相同的连线（含「放下手机→去电脑」这条捷径） */
const EDGE_SPECS: Array<{ id: string; from: string; to: string; label: string }> = [
  { id: 'e_rest_phone', from: 'rest', to: 'phone_pickup', label: '有人找、要回消息' },
  { id: 'e_rest_comp', from: 'rest', to: 'computer_go', label: '要干活、查资料、刷抖音' },
  { id: 'e_pick_loop', from: 'phone_pickup', to: 'phone_loop', label: '' },
  { id: 'e_loop_put', from: 'phone_loop', to: 'phone_putdown', label: '' },
  { id: 'e_put_rest', from: 'phone_putdown', to: 'rest', label: '' },
  { id: 'e_go_loop', from: 'computer_go', to: 'computer_loop', label: '' },
  { id: 'e_loop_rest', from: 'computer_loop', to: 'computer_rest', label: '活干完了' },
  { id: 'e_crest_rest', from: 'computer_rest', to: 'rest', label: '' },
  { id: 'e_put_computer', from: 'phone_putdown', to: 'computer_go', label: '去电脑干活' },
];

/** 与默认主题相同的动作清单（画布面板的「动作库」） */
const ACTIONS: NonNullable<HouseTheme['config']['actions']> = [
  { key: 'rest', label: '休息循环', hint: '啥也不干时循环播放', loop: true },
  { key: 'phone_pickup', label: '拿起手机', hint: '收到消息，伸手拿手机', loop: false },
  { key: 'phone_loop', label: '玩手机 / 回消息', hint: '看手机、回消息时循环', loop: true },
  { key: 'phone_putdown', label: '放下手机', hint: '回复完，把手机放回去', loop: false },
  { key: 'computer_go', label: '去电脑', hint: '从休息处走到电脑前', loop: false },
  { key: 'computer_loop', label: '玩电脑 / 干活', hint: '干活时循环', loop: true },
  { key: 'computer_rest', label: '电脑回休息', hint: '干完活，从电脑回到休息', loop: false },
];

/* ------------------------------------------------------------------ 读取桌宠索引 */

interface PetsIndexFile {
  packs?: PetPack[];
}

let indexCache: { mtimeMs: number; packs: PetPack[] } | null = null;

/** 读取 assets/pets/index.json（带 mtime 缓存，下载素材后自动失效） */
export function readPetPacks(): PetPack[] {
  const indexFile = path.join(PATHS.pets, 'index.json');
  try {
    const stat = fs.statSync(indexFile);
    if (indexCache && indexCache.mtimeMs === stat.mtimeMs) return indexCache.packs;
    const raw = JSON.parse(fs.readFileSync(indexFile, 'utf8')) as PetsIndexFile;
    const packs = Array.isArray(raw.packs) ? raw.packs.filter((p) => p && typeof p === 'object' && p.id) : [];
    indexCache = { mtimeMs: stat.mtimeMs, packs };
    return packs;
  } catch {
    return [];
  }
}

export function getPetPackByCharId(charId?: string): PetPack | undefined {
  if (!charId) return undefined;
  return readPetPacks().find((pack) => (pack.charId || CHAR_MAP[pack.id]) === charId);
}

/** 住客在桌宠素材里的头像 URL（没有素材包时返回 undefined） */
export function petAvatarForCharId(charId?: string): string | undefined {
  const pack = getPetPackByCharId(charId);
  if (!pack?.avatar) return undefined;
  // index.json 里 avatar 已是 /pet-assets/... URL；只有文件真的存在才返回
  const rel = pack.avatar.replace(/^\/pet-assets\//, '');
  const abs = path.resolve(PATHS.pets, rel);
  return fs.existsSync(abs) ? pack.avatar : undefined;
}

/* ------------------------------------------------------------------ 动作挑选 */

function findAction(actions: PetAction[], categories: string[], used: Set<number>): number {
  // 1) 分类命中且没用过
  for (const category of categories) {
    const hit = actions.findIndex((a, i) => !used.has(i) && String(a.category ?? '').includes(category));
    if (hit >= 0) return hit;
  }
  // 2) 分类命中但已经用过（同分类动作少时复用）
  for (const category of categories) {
    const hit = actions.findIndex((a) => String(a.category ?? '').includes(category));
    if (hit >= 0) return hit;
  }
  // 3) 任意没用过的动作
  const spare = actions.findIndex((_, i) => !used.has(i));
  if (spare >= 0) return spare;
  // 4) 全用过了，按位次循环
  return 0;
}

function toSpriteMaterial(action: PetAction): HouseMaterialSprite {
  const columns = positiveInt(action.columns, 8);
  const rows = positiveInt(action.rows, 0) || Math.max(1, Math.ceil(positiveInt(action.frameCount, columns) / columns));
  const frameCount = positiveInt(action.frameCount, columns * rows);
  const fps = positiveInt(action.fps, 12);
  return {
    type: 'sprite',
    webp: action.webp,
    frameWidth: positiveInt(action.frameWidth, 640),
    frameHeight: positiveInt(action.frameHeight, 360),
    columns,
    rows,
    frameCount,
    fps,
    audio: action.audio ?? null,
  };
}

function positiveInt(value: unknown, fallback: number): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function spriteDuration(action: PetAction): number {
  const material = toSpriteMaterial(action);
  const seconds = material.frameCount / material.fps;
  return Math.round(seconds * 100) / 100;
}

/* ------------------------------------------------------------------ 生成主题 */

export interface SpriteThemeEntry {
  id: string;
  theme: HouseTheme;
}

/** 根据一个桌宠素材包生成一套 sprite 主题（不做 IO） */
export function buildSpriteTheme(pack: PetPack): SpriteThemeEntry | null {
  const charId = (pack.charId || CHAR_MAP[pack.id] || '').trim();
  if (!/^[a-z0-9_-]{1,32}$/.test(charId)) return null;
  const actions = Array.isArray(pack.actions) ? pack.actions.filter((a) => a && typeof a.webp === 'string') : [];
  if (!actions.length) return null;

  const used = new Set<number>();
  const nodes: HouseFlowNode[] = [];
  const durations: Record<string, number> = {};

  NODE_SPECS.forEach((spec) => {
    const index = findAction(actions, spec.categories, used);
    used.add(index);
    const action = actions[index];
    const material = toSpriteMaterial(action);
    const duration = spriteDuration(action);
    durations[spec.key] = duration;
    nodes.push({
      id: spec.key,
      label: spec.label,
      role: spec.role,
      loop: spec.loop,
      prompt: spec.prompt,
      duration,
      material,
      x: spec.x,
      y: spec.y,
    });
  });

  const edges: HouseFlowEdge[] = EDGE_SPECS.map((edge) => ({ ...edge }));

  const roommate = ROOMMATE_BY_ID.get(charId);
  const createdAt = Math.floor(Date.now() / 1000);
  const theme: HouseTheme = {
    schema: 1,
    meta: {
      id: charId,
      name: roommate ? `${roommate.name}的小屋` : `${pack.name}的小屋`,
      author: 'StarNest · fish-house 同构',
      description: `由桌宠素材包「${pack.name}」生成的精灵图主题：无需视频，桌面挂件按 7 节点画布循环播放。`,
      version: '1.0.0',
      created_at: createdAt,
      cover: petAvatarForCharId(charId),
      charId,
      kind: 'sprite',
      builtin: true,
    },
    config: {
      actions: ACTIONS.map((action) => ({ ...action })),
      videos: {},
      audio: {},
      durations,
      library: [],
      flow: { nodes, edges },
      settings: { crossfade_ms: 400, show_bubble: true },
    },
  };
  return { id: charId, theme };
}

/** 生成全部 sprite 主题（读不到桌宠索引时返回空数组） */
export function buildSpriteThemes(): SpriteThemeEntry[] {
  const entries: SpriteThemeEntry[] = [];
  const seen = new Set<string>();
  for (const pack of readPetPacks()) {
    const entry = buildSpriteTheme(pack);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
  }
  return entries;
}

/**
 * 把 sprite 主题补进主题目录：只补缺失的，不覆盖用户已编辑过的同名主题。
 * @returns 本次新写入的主题 id 列表
 */
export function ensureSpriteThemes(themesRoot = PATHS.houseThemes): string[] {
  const written: string[] = [];
  for (const { id, theme } of buildSpriteThemes()) {
    const file = path.join(themesRoot, id, 'theme.json');
    if (fs.existsSync(file)) continue;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(theme, null, 2), 'utf8');
      written.push(id);
    } catch {
      /* 主题目录不可写时忽略，运行时仍可用内置 fallback */
    }
  }
  return written;
}

/** 供 docs / 测试使用的主题 id 列表 */
export function spriteThemeIds(): string[] {
  return buildSpriteThemes().map((entry) => entry.id);
}
