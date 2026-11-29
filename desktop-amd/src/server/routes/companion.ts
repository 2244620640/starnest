import { fastChat } from '../services/fastChat.ts';
import { storyChat } from '../services/story.ts';
import { workspaceBrief } from '../services/workspaceBrief.ts';
import { addMemory, buildMemoryBlock, buildMemoryContext, forgetMemory, listMemories, recallMemories, suggestMemoryFromText, touchMemories } from '../services/memory.ts';
import { proactiveText } from '../services/proactive.ts';
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { db, getSettings, listProviders, logActivity } from '../db.ts';
import { DORM_TASK_DEFS, levelFromXp, moodFromState, ROOMMATES, ROOMMATE_BY_ID, roommateSystemPrompt } from '../../shared/characters.ts';
import { complete } from '../gateway.ts';
import { PATHS } from '../env.ts';
import { clamp, now, safeJson, uid } from '../utils.ts';
import type { DormRoom, DormSnapshot, DormTask, Mood, RoommateState } from '../../shared/types.ts';

const DAY_MS = 86_400_000;

/* ==========================================================================
 *  常量：房间可选项 / 送礼 / 心情
 *  这些值同时约束 PATCH 参数与前端选项，新增时必须前后端一起改。
 * ========================================================================== */

export const DORM_WALLPAPERS = ['dusk', 'aurora', 'sakura', 'forest', 'library', 'studio'] as const;
export const DORM_FLOORS = ['oak', 'walnut', 'marble', 'tatami', 'carpet'] as const;
export const DORM_DECOR_ITEMS = ['plant', 'lamp', 'bookshelf', 'desk', 'telescope', 'beanbag', 'poster', 'cat'] as const;

const WALLPAPER_SET = new Set<string>(DORM_WALLPAPERS);
const FLOOR_SET = new Set<string>(DORM_FLOORS);
const DECOR_SET = new Set<string>(DORM_DECOR_ITEMS);
/** 历史数据里出现过的别名 → 现行装饰 id */
const ITEM_ALIASES: Record<string, string> = { 'desk-lamp': 'lamp' };

const MOODS = ['idle', 'happy', 'sleepy', 'focus', 'sad', 'excited'] as const;

/** 小礼物：好感 +1~3、精力 +5，附加 EXP 与一句反馈文案 */
export const DORM_GIFTS = {
  tea: { label: '一杯热茶', icon: '🍵', affinity: 2, energy: 5, xp: 8, line: '捧着热茶，眉眼都柔和了下来' },
  flower: { label: '一枝小花', icon: '🌸', affinity: 3, energy: 5, xp: 10, line: '把花插进窗边的玻璃瓶，看了好一会儿' },
  snack: { label: '一份小点心', icon: '🍪', affinity: 1, energy: 5, xp: 6, line: '小口小口地吃完了，还舔了舔手指' },
  book: { label: '一本旧书', icon: '📖', affinity: 2, energy: 5, xp: 12, line: '翻了两页就忘了时间' },
} as const;

export type DormGiftId = keyof typeof DORM_GIFTS;

/* ==========================================================================
 *  住客状态（roommates.data = { state }）
 * ========================================================================== */

function todayStart(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function defaultState(roommateId: string): RoommateState {
  return {
    roommateId,
    affinity: 18,
    energy: 84,
    focus: 62,
    level: 1,
    xp: 0,
    streak: 0,
    mood: 'idle',
    lastVisitAt: 0,
    note: [],
  };
}

interface RoommateRow {
  id: string;
  data: string;
  updated_at: number;
}

function loadState(roommateId: string): RoommateState {
  const row = db.prepare('SELECT * FROM roommates WHERE id = ?').get(roommateId) as RoommateRow | undefined;
  if (!row) {
    const state = defaultState(roommateId);
    saveState(state);
    return state;
  }
  const parsed = safeJson<{ state?: RoommateState }>(row.data, {});
  return parsed.state ? { ...defaultState(roommateId), ...parsed.state } : defaultState(roommateId);
}

function saveState(state: RoommateState): RoommateState {
  const levelInfo = levelFromXp(state.xp);
  const next: RoommateState = {
    ...state,
    level: levelInfo.level,
    mood: moodFromState(state.energy, state.affinity, state.focus),
    lastVisitAt: now(),
  };
  db.prepare(
    `INSERT INTO roommates (id, data, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
  ).run(state.roommateId, JSON.stringify({ state: next }), now());
  return next;
}

/* ==========================================================================
 *  住客自定义档案（kv dorm.profiles）—— 昵称 / 自定义称呼 / 便签
 *  与 RoommateState.note（字符串数组，保留原有语义）互不影响。
 * ========================================================================== */

export interface RoommateProfile {
  /** 自定义显示名，空则回落到 ROOMMATES 里的默认名字 */
  name?: string;
  /** 昵称 / 爱称，用于打招呼与卡片副标题 */
  nickname?: string;
  /** 一句话便签（我喜欢的东西 / 相处备忘） */
  note?: string;
  updatedAt?: number;
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

function loadProfiles(): Record<string, RoommateProfile> {
  const row = db.prepare("SELECT value FROM kv WHERE key = 'dorm.profiles'").get() as { value: string } | undefined;
  if (!row) return {};
  const parsed = safeJson<Record<string, RoommateProfile>>(row.value, {});
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function saveProfiles(profiles: Record<string, RoommateProfile>): void {
  db.prepare(
    "INSERT INTO kv (key, value, updated_at) VALUES ('dorm.profiles', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(JSON.stringify(profiles), now());
}

function profileOf(roommateId: string): RoommateProfile {
  return loadProfiles()[roommateId] ?? {};
}

function patchProfile(roommateId: string, patch: { name?: string | null; nickname?: string | null; note?: string | null }): RoommateProfile {
  const profiles = loadProfiles();
  const current: RoommateProfile = { ...(profiles[roommateId] ?? {}) };
  for (const key of ['name', 'nickname', 'note'] as const) {
    if (!(key in patch)) continue;
    const cleaned = cleanText(patch[key], key === 'note' ? 300 : 24);
    if (cleaned) current[key] = cleaned;
    else delete current[key];
  }
  current.updatedAt = now();
  if (Object.keys(current).length <= 1) delete profiles[roommateId];
  else profiles[roommateId] = current;
  saveProfiles(profiles);
  return profileOf(roommateId);
}

function displayNameOf(def: (typeof ROOMMATES)[number]): string {
  const profile = profileOf(def.id);
  return profile.name || def.name;
}

/* ==========================================================================
 *  桌宠皮肤映射（kv dorm.skins = { roommateId: packId }）
 * ========================================================================== */

function loadSkins(): Record<string, string> {
  const row = db.prepare("SELECT value FROM kv WHERE key = 'dorm.skins'").get() as { value: string } | undefined;
  if (!row) return {};
  const parsed = safeJson<Record<string, string>>(row.value, {});
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [roommateId, packId] of Object.entries(parsed)) {
    if (!ROOMMATE_BY_ID.has(roommateId)) continue;
    const normalized = normalizePackId(packId);
    if (normalized) out[roommateId] = normalized;
  }
  return out;
}

function saveSkins(skins: Record<string, string>): void {
  db.prepare(
    "INSERT INTO kv (key, value, updated_at) VALUES ('dorm.skins', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(JSON.stringify(skins), now());
}

function normalizePackId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const id = raw.trim();
  if (!id) return null;
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
}

/* ==========================================================================
 *  每日日常任务（dorm_tasks）
 * ========================================================================== */

function ensureTasks(): DormTask[] {
  const start = todayStart();
  const rows = db.prepare('SELECT * FROM dorm_tasks ORDER BY id').all() as Array<{
    id: string;
    data: string;
    progress: number;
    reset_at: number;
    completed_at: number | null;
  }>;
  const stale = rows.some((r) => r.reset_at < start);
  if (!rows.length || stale) {
    db.prepare('DELETE FROM dorm_tasks').run();
    for (const def of DORM_TASK_DEFS) {
      const task: DormTask = { ...def, progress: 0, resetAt: start + DAY_MS };
      db.prepare('INSERT INTO dorm_tasks (id, data, progress, reset_at, completed_at, updated_at) VALUES (?, ?, 0, ?, NULL, ?)').run(
        def.id,
        JSON.stringify(task),
        task.resetAt,
        now(),
      );
    }
    return DORM_TASK_DEFS.map((def) => ({ ...def, progress: 0, resetAt: start + DAY_MS }));
  }
  return rows.map((row) => {
    const data = safeJson<DormTask>(row.data, { ...DORM_TASK_DEFS[0], progress: 0, resetAt: row.reset_at });
    return { ...data, progress: row.progress, completedAt: row.completed_at ?? undefined };
  });
}

/* ==========================================================================
 *  房间（kv dorm.rooms）
 *  共 9 间：基础 6 间（一人一房、始终开放）+ 扩容 3 间（按宿舍等级解锁，空房可邀请入住）。
 *  宿舍等级 = 全体住客中的最高 Lv（见 levelFromXp）。
 * ========================================================================== */

/** 房间 id → 解锁所需宿舍等级（不在表里的房间视为始终开放） */
export const DORM_ROOM_UNLOCK_LEVELS: Record<string, number> = {
  'room-7': 3,
  'room-8': 5,
  'room-9': 8,
};

export type DormRoomView = DormRoom & { unlockLevel: number };

const BASE_ROOM_DEFS: Array<{ id: string; name: string; wallpaper: string; floor: string; items: string[] }> = [
  { id: 'room-1', name: '观星台', wallpaper: 'dusk', floor: 'oak', items: ['telescope', 'beanbag'] },
  { id: 'room-2', name: '资料室', wallpaper: 'aurora', floor: 'oak', items: ['bookshelf', 'lamp'] },
  { id: 'room-3', name: '写作间', wallpaper: 'sakura', floor: 'oak', items: ['desk', 'plant'] },
  { id: 'room-4', name: '实验室', wallpaper: 'forest', floor: 'oak', items: [] },
  { id: 'room-5', name: '暖房', wallpaper: 'library', floor: 'oak', items: [] },
  { id: 'room-6', name: '影音角', wallpaper: 'studio', floor: 'oak', items: [] },
  { id: 'room-7', name: '琴房', wallpaper: 'sakura', floor: 'oak', items: ['desk', 'poster'] },
  { id: 'room-8', name: '花房', wallpaper: 'forest', floor: 'tatami', items: ['plant', 'cat'] },
  { id: 'room-9', name: '阁楼', wallpaper: 'library', floor: 'walnut', items: ['bookshelf', 'lamp'] },
];

/** 宿舍等级：全体住客最高等级（决定房间 7/8/9 是否解锁） */
function dormLevel(): number {
  let level = 1;
  for (const roommate of ROOMMATES) {
    const info = levelFromXp(loadState(roommate.id).xp);
    if (info.level > level) level = info.level;
  }
  return level;
}

/** 叠加解锁状态：基础 6 间始终开放，扩容房间按宿舍等级 */
function withUnlock(room: DormRoom, level = dormLevel()): DormRoomView {
  const need = DORM_ROOM_UNLOCK_LEVELS[room.id] ?? 0;
  return { ...room, unlocked: need === 0 ? true : level >= need, unlockLevel: need };
}

function defaultRooms(): DormRoom[] {
  return BASE_ROOM_DEFS.map((def, index) => ({
    ...def,
    items: [...def.items],
    roommateId: ROOMMATES[index]?.id ?? '',
    unlocked: index < 6,
  }));
}

/** 归一化房间数据：不合法的壁纸/地板回落到默认值，装饰去重、过滤未知项 */
function sanitizeRoom(room: DormRoom): DormRoom {
  const items = [
    ...new Set((Array.isArray(room.items) ? room.items : []).map((item) => ITEM_ALIASES[item] ?? item)),
  ]
    .filter((item) => DECOR_SET.has(item))
    .slice(0, 12);
  return {
    ...room,
    name: cleanText(room.name, 20) || '未命名房间',
    wallpaper: WALLPAPER_SET.has(room.wallpaper) ? room.wallpaper : 'dusk',
    floor: FLOOR_SET.has(room.floor) ? room.floor : 'oak',
    items,
    unlocked: room.unlocked !== false,
    roommateId: typeof room.roommateId === 'string' ? room.roommateId : '',
  };
}

function loadRooms(): DormRoomView[] {
  const row = db.prepare("SELECT value FROM kv WHERE key = 'dorm.rooms'").get() as { value: string } | undefined;
  const parsed = row ? safeJson<DormRoom[]>(row.value, defaultRooms()) : defaultRooms();
  const stored = (Array.isArray(parsed) ? parsed : defaultRooms()).map(sanitizeRoom);
  const byId = new Map(stored.map((room) => [room.id, room]));
  const level = dormLevel();
  /** 单人单间：同一个住客只保留第一间房 */
  const seen = new Set<string>();

  const rooms = BASE_ROOM_DEFS.map((def) => {
    const existing = byId.get(def.id);
    const merged: DormRoom = existing
      ? { ...existing, id: def.id }
      : { ...def, items: [...def.items], roommateId: '', unlocked: false };
    if (merged.roommateId) {
      if (!ROOMMATE_BY_ID.has(merged.roommateId) || seen.has(merged.roommateId)) merged.roommateId = '';
      else seen.add(merged.roommateId);
    }
    return withUnlock(merged, level);
  });

  // 旧数据只有 6 间（且 room-5/6 被标成未开放）→ 一次性迁移成 9 间结构
  const needsMigration = !row || stored.length !== BASE_ROOM_DEFS.length || stored.some((room) => !BASE_ROOM_DEFS.some((def) => def.id === room.id));
  if (needsMigration) saveRooms(rooms);
  return rooms;
}

/** 便于返回给前端的附加信息 */
function roomInfo(rooms: DormRoomView[]) {
  return {
    rooms,
    dormLevel: dormLevel(),
    assignedCount: rooms.filter((room) => room.roommateId).length,
    vacantCount: rooms.filter((room) => !room.roommateId).length,
  };
}

function saveRooms(rooms: DormRoom[]): void {
  db.prepare(
    "INSERT INTO kv (key, value, updated_at) VALUES ('dorm.rooms', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(JSON.stringify(rooms), now());
}

/* ==========================================================================
 *  会动的小屋：数据模型与状态机工具
 *  - 场景固定 9 个站位（spot），角色在 spot 之间 walk，到达后进入该位置的动作
 *  - 同时最多 4 位在场，其余「在房间里」；深夜多数角色在 bed 睡
 *  - 气泡由 /house/bubble 现写（模型优先，失败回落台词）
 * ========================================================================== */

export type TimePhase = 'morning' | 'day' | 'dusk' | 'night';
export type HouseAction = 'idle' | 'walk' | 'talk' | 'sleep' | 'read' | 'tea' | 'stretch' | 'phone' | 'window';
export type HouseSpotKind = 'floor' | 'sofa' | 'window' | 'desk' | 'bed' | 'counter' | 'shelf';

export interface HouseSpot {
  id: string;
  name: string;
  /** 相对场景的百分比坐标（角色脚底锚点） */
  xPercent: number;
  yPercent: number;
  scale: number;
  zIndex: number;
  kind: HouseSpotKind;
}

export interface HouseBubble {
  text: string;
  until: number;
}

export interface HouseCharacterState {
  roommateId: string;
  spotId: string;
  action: HouseAction;
  facing: 'left' | 'right';
  bubble: HouseBubble | null;
  since: number;
}

export interface HouseStyle {
  wallpaper: string;
  floor: string;
  items: string[];
}

export interface HouseState {
  timePhase: TimePhase;
  present: HouseCharacterState[];
  spots: HouseSpot[];
  roomStyle: HouseStyle;
  updatedAt: number;
}

const HOUSE_ACTIONS: HouseAction[] = ['idle', 'walk', 'talk', 'sleep', 'read', 'tea', 'stretch', 'phone', 'window'];
const PRESENT_TARGET = 4;
const BUBBLE_MS = 6500;

export const HOUSE_SPOTS: HouseSpot[] = [
  { id: 'sofa', name: '沙发', xPercent: 21, yPercent: 79, scale: 1.04, zIndex: 3, kind: 'sofa' },
  { id: 'rug', name: '地毯', xPercent: 37, yPercent: 84, scale: 1, zIndex: 2, kind: 'floor' },
  { id: 'center', name: '客厅中间', xPercent: 43, yPercent: 71, scale: 1, zIndex: 2, kind: 'floor' },
  { id: 'shelf', name: '书架前', xPercent: 57, yPercent: 73, scale: 0.98, zIndex: 3, kind: 'shelf' },
  { id: 'desk', name: '书桌前', xPercent: 69, yPercent: 77, scale: 1, zIndex: 4, kind: 'desk' },
  { id: 'window', name: '窗边', xPercent: 82, yPercent: 70, scale: 1, zIndex: 3, kind: 'window' },
  { id: 'window-side', name: '窗光里', xPercent: 89, yPercent: 83, scale: 1, zIndex: 2, kind: 'window' },
  { id: 'bed', name: '床边', xPercent: 47, yPercent: 89, scale: 1.06, zIndex: 2, kind: 'bed' },
  { id: 'counter', name: '吧台', xPercent: 12, yPercent: 66, scale: 0.96, zIndex: 3, kind: 'counter' },
];
const SPOT_BY_ID = new Map(HOUSE_SPOTS.map((spot) => [spot.id, spot]));
const DEFAULT_HOUSE_STYLE: HouseStyle = { wallpaper: 'library', floor: 'oak', items: ['plant', 'lamp', 'bookshelf', 'cat', 'poster'] };

function pickOne<T>(list: T[]): T {
  return list[Math.floor(Math.random() * list.length)] as T;
}

/* ---------------------------------------------------------------- 桌宠绑定工程 */

const PET_WORKSPACE_KEY = 'dorm.pet.workspaces';

/** 最近绑定的工程目录（最多 8 个，最新的在前） */
function loadPetWorkspaceRecent(): Array<{ path: string; name: string; at: number }> {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(PET_WORKSPACE_KEY) as { value: string } | undefined;
  if (!row) return [];
  const parsed = safeJson<Array<{ path: string; name: string; at: number }>>(row.value, []);
  if (!Array.isArray(parsed)) return [];
  // 过滤掉已经不存在的目录，避免死链
  return parsed.filter((item) => {
    if (!item || typeof item.path !== 'string') return false;
    try {
      return fs.statSync(item.path).isDirectory();
    } catch {
      return false;
    }
  }).slice(0, 8);
}

function rememberPetWorkspace(dirPath: string): void {
  const name = path.basename(dirPath) || dirPath;
  const next = [{ path: dirPath, name, at: now() }, ...loadPetWorkspaceRecent().filter((item) => item.path !== dirPath)].slice(0, 8);
  db.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(PET_WORKSPACE_KEY, JSON.stringify(next), now());
}

function chance(probability: number): boolean {
  return Math.random() < probability;
}

/** 时间相位：按服务器本地时间 */
function timePhase(date = new Date()): TimePhase {
  const hour = date.getHours() + date.getMinutes() / 60;
  if (hour >= 6 && hour < 10) return 'morning';
  if (hour >= 10 && hour < 16.5) return 'day';
  if (hour >= 16.5 && hour < 19.5) return 'dusk';
  return 'night';
}

/** 深夜（22:30–07:00）：多数角色在床上睡觉 */
function isLateNight(date = new Date()): boolean {
  const hour = date.getHours() + date.getMinutes() / 60;
  return hour >= 22.5 || hour < 7;
}

function kvGet<T>(key: string, fallback: T): T {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return fallback;
  return safeJson<T>(row.value, fallback);
}

function kvSet(key: string, value: unknown): void {
  db.prepare(
    "INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(key, JSON.stringify(value ?? null), now());
}

function shortBubble(text: unknown, max = 18): string {
  const clean = String(text ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/^["'「『（(]+|["'」』）)]+$/g, '')
    .trim();
  if (!clean) return '……';
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function catchphraseOf(roommateId: string): string {
  const def = ROOMMATE_BY_ID.get(roommateId);
  if (!def?.catchphrases.length) return '……';
  return shortBubble(pickOne(def.catchphrases));
}

function sanitizeHouseChar(raw: Partial<HouseCharacterState> | null | undefined): HouseCharacterState | null {
  if (!raw || typeof raw !== 'object') return null;
  const roommateId = typeof raw.roommateId === 'string' ? raw.roommateId : '';
  if (!ROOMMATE_BY_ID.has(roommateId)) return null;
  const spotId = typeof raw.spotId === 'string' && SPOT_BY_ID.has(raw.spotId) ? raw.spotId : 'rug';
  const action = HOUSE_ACTIONS.includes(raw.action as HouseAction) ? (raw.action as HouseAction) : 'idle';
  const facing: 'left' | 'right' = raw.facing === 'left' ? 'left' : 'right';
  const bubble =
    raw.bubble && typeof raw.bubble.text === 'string' && Number(raw.bubble.until) > now()
      ? { text: String(raw.bubble.text).slice(0, 40), until: Number(raw.bubble.until) }
      : null;
  return {
    roommateId,
    spotId,
    action,
    facing,
    bubble,
    since: Number(raw.since) > 0 ? Number(raw.since) : now(),
  };
}

function loadHouse(): { present: HouseCharacterState[]; updatedAt: number } {
  const stored = kvGet<{ present?: Array<Partial<HouseCharacterState>>; updatedAt?: number }>('dorm.house', {});
  const seen = new Set<string>();
  const present: HouseCharacterState[] = [];
  for (const raw of Array.isArray(stored.present) ? stored.present : []) {
    const char = sanitizeHouseChar(raw);
    if (!char || seen.has(char.roommateId)) continue;
    seen.add(char.roommateId);
    present.push(char);
  }
  return { present, updatedAt: Number(stored.updatedAt) || 0 };
}

function saveHouse(present: HouseCharacterState[]): void {
  kvSet('dorm.house', { present, updatedAt: now() });
}

function loadHouseStyle(): HouseStyle {
  const style = kvGet<HouseStyle>('dorm.houseStyle', DEFAULT_HOUSE_STYLE);
  const items = (Array.isArray(style.items) ? style.items : [])
    .map((item) => ITEM_ALIASES[item] ?? item)
    .filter((item) => DECOR_SET.has(item))
    .slice(0, 10);
  return {
    wallpaper: WALLPAPER_SET.has(style.wallpaper) ? style.wallpaper : DEFAULT_HOUSE_STYLE.wallpaper,
    floor: FLOOR_SET.has(style.floor) ? style.floor : DEFAULT_HOUSE_STYLE.floor,
    items,
  };
}

function spotOf(spotId: string): HouseSpot {
  return SPOT_BY_ID.get(spotId) ?? HOUSE_SPOTS[0];
}

/** 到达某个站位后自然进入的动作 */
function arrivalAction(spot: HouseSpot): HouseAction {
  const late = isLateNight();
  switch (spot.kind) {
    case 'bed':
      return late || chance(0.55) ? 'sleep' : 'read';
    case 'desk':
      return chance(0.7) ? 'read' : 'phone';
    case 'window':
      return 'window';
    case 'counter':
      return 'tea';
    case 'shelf':
      return 'read';
    case 'sofa':
      return pickOne<HouseAction>(['idle', 'phone', 'tea', 'read']);
    default:
      return pickOne<HouseAction>(['idle', 'stretch', 'idle']);
  }
}

/** 补足在场人数（3-4 人），深夜少一些 */
function ensurePresence(present: HouseCharacterState[], phase: TimePhase): HouseCharacterState[] {
  const list = present.filter((char) => Boolean(char.roommateId));
  const ids = new Set(list.map((char) => char.roommateId));
  const absent = ROOMMATES.filter((def) => !ids.has(def.id));
  const target = phase === 'night' && isLateNight() ? 3 : PRESENT_TARGET;
  while (list.length < target && absent.length) {
    const def = absent.shift();
    if (!def) break;
    const spot = pickOne(HOUSE_SPOTS.filter((item) => item.kind !== 'bed'));
    list.push({
      roommateId: def.id,
      spotId: spot.id,
      action: arrivalAction(spot),
      facing: chance(0.5) ? 'left' : 'right',
      bubble: null,
      since: now(),
    });
  }
  return list.slice(0, PRESENT_TARGET);
}

function housePayload(present: HouseCharacterState[], phase = timePhase()): HouseState {
  return { timePhase: phase, present, spots: HOUSE_SPOTS, roomStyle: loadHouseStyle(), updatedAt: now() };
}

function setCharBubble(char: HouseCharacterState, text: string, ttl = BUBBLE_MS): HouseBubble {
  char.bubble = { text: shortBubble(text), until: now() + ttl };
  return char.bubble;
}

function attachBubble(roommateId: string, text: string): HouseState {
  const phase = timePhase();
  let { present } = loadHouse();
  present = ensurePresence(present, phase);
  let char = present.find((item) => item.roommateId === roommateId);
  if (!char) {
    const spot = pickOne(HOUSE_SPOTS.filter((item) => item.kind !== 'bed'));
    char = { roommateId, spotId: spot.id, action: 'idle', facing: 'right', bubble: null, since: now() };
    present.push(char);
    present = present.slice(-PRESENT_TARGET);
  }
  setCharBubble(char, text);
  saveHouse(present);
  return housePayload(present, phase);
}

/** 服务端权威推进：每次至少会有一个角色发生变化 */
function tickHouse(): HouseState {
  const phase = timePhase();
  const nowTs = now();
  let { present } = loadHouse();
  present = ensurePresence(present, phase);
  let changed = false;

  for (const char of present) {
    if (char.bubble && char.bubble.until <= nowTs) char.bubble = null;

    if (isLateNight() && char.action !== 'sleep' && char.action !== 'talk' && chance(0.55)) {
      char.action = 'sleep';
      char.spotId = 'bed';
      char.facing = 'right';
      char.since = nowTs;
      changed = true;
      continue;
    }

    if (char.action === 'walk') {
      const spot = spotOf(char.spotId);
      char.action = arrivalAction(spot);
      char.since = nowTs;
      changed = true;
      continue;
    }

    if (char.action !== 'idle' && char.action !== 'sleep' && chance(0.45)) {
      char.action = 'idle';
      char.since = nowTs;
      changed = true;
    }

    if (char.action === 'idle' && chance(0.62)) {
      const target = pickOne(HOUSE_SPOTS.filter((spot) => spot.id !== char.spotId));
      const from = spotOf(char.spotId);
      char.spotId = target.id;
      char.action = 'walk';
      char.facing = target.xPercent >= from.xPercent ? 'right' : 'left';
      char.since = nowTs;
      changed = true;
    }
  }

  if (!changed && present.length) {
    const char = present[Math.floor(Math.random() * present.length)] as HouseCharacterState;
    const target = pickOne(HOUSE_SPOTS.filter((spot) => spot.id !== char.spotId));
    const from = spotOf(char.spotId);
    char.spotId = target.id;
    char.action = 'walk';
    char.facing = target.xPercent >= from.xPercent ? 'right' : 'left';
    char.since = nowTs;
  }

  // 偶尔自言自语（让场景"活着"，不依赖模型）
  if (chance(0.4) && present.length) {
    const char = pickOne(present);
    if (!char.bubble) setCharBubble(char, catchphraseOf(char.roommateId));
  }

  saveHouse(present);
  return housePayload(present, phase);
}

function ensureChar(present: HouseCharacterState[], roommateId: string): HouseCharacterState {
  let char = present.find((item) => item.roommateId === roommateId);
  if (!char) {
    const spot = pickOne(HOUSE_SPOTS.filter((item) => item.kind !== 'bed'));
    char = { roommateId, spotId: spot.id, action: 'idle', facing: 'right', bubble: null, since: now() };
    present.push(char);
    if (present.length > PRESENT_TARGET) {
      const index = present.indexOf(char);
      present.splice(0, Math.max(0, index - PRESENT_TARGET + 1));
    }
  }
  return char;
}

function applyInteraction(
  roommateId: string,
  action: 'pat' | 'tea' | 'snack' | 'talk' | 'move' | 'sleep' | 'wake',
): { state: HouseCharacterState; house: HouseState } {
  const phase = timePhase();
  const nowTs = now();
  const { present } = loadHouse();
  const list = ensurePresence(present, phase);
  const char = ensureChar(list, roommateId);

  switch (action) {
    case 'pat': {
      char.action = 'talk';
      char.facing = char.facing === 'left' ? 'right' : 'left';
      setCharBubble(char, chance(0.5) ? '嘿嘿…有点痒。' : catchphraseOf(roommateId));
      break;
    }
    case 'tea': {
      char.action = 'tea';
      char.spotId = 'counter';
      setCharBubble(char, pickOne(['谢谢，正好想喝点热的。', '热茶…好香。', '捧一会儿再喝。']));
      break;
    }
    case 'snack': {
      char.action = 'tea';
      char.spotId = 'sofa';
      setCharBubble(char, pickOne(['一口就好。', '这个我喜欢。', '谢谢，慢慢吃。']));
      break;
    }
    case 'talk': {
      char.action = 'talk';
      setCharBubble(char, '在听你说呢。');
      break;
    }
    case 'move': {
      const from = spotOf(char.spotId);
      const target = pickOne(HOUSE_SPOTS.filter((spot) => spot.id !== char.spotId));
      char.spotId = target.id;
      char.action = 'walk';
      char.facing = target.xPercent >= from.xPercent ? 'right' : 'left';
      break;
    }
    case 'sleep': {
      char.action = 'sleep';
      char.spotId = 'bed';
      char.facing = 'right';
      setCharBubble(char, '晚安…');
      break;
    }
    case 'wake': {
      char.action = 'idle';
      char.spotId = 'rug';
      setCharBubble(char, '唔…醒了。');
      break;
    }
  }
  char.since = nowTs;
  saveHouse(list);
  return { state: char, house: housePayload(list, phase) };
}

/**
 * 为气泡/桌宠对话选一个能真的回话的厂商：
 * 1) 住客绑定厂商，且真的有 Key / 本地；
 * 2) 任意「真的有 Key」的对话厂商（用户装了什么就用什么）；
 * 3) 本地 Ollama（无需 Key，服务在线即可）；
 * 4) 最后才回落演示引擎（只吐角色台词，不代表模型能力）。
 */
function bubbleProvider(def: (typeof ROOMMATES)[number]) {
  const providers = listProviders().filter((provider) => provider.enabled !== false && provider.kind !== 'comfyui');
  const isChat = (provider: (typeof providers)[number]) =>
    provider.kind === 'mock' || provider.kind === 'ollama' || provider.kind === 'openai' || provider.kind === 'anthropic' || provider.kind === 'gemini';
  const usable = (provider: (typeof providers)[number]) =>
    isChat(provider) &&
    (provider.kind === 'mock' || provider.kind === 'ollama' || Boolean(provider.apiKey));

  const preferred = providers.find((provider) => provider.presetId === def.presetId && usable(provider));
  const chosen =
    preferred ??
    providers.find((provider) => provider.kind === 'openai' && provider.apiKey) ??
    providers.find((provider) => provider.kind === 'anthropic' && provider.apiKey) ??
    providers.find((provider) => provider.kind === 'gemini' && provider.apiKey) ??
    providers.find((provider) => provider.kind === 'ollama') ??
    providers.find((provider) => provider.kind === 'mock');
  if (!chosen) return null;
  const model = chosen.models.find((item) => item.id === def.preferredModel) ?? chosen.models[0];
  return model ? { provider: chosen, modelId: model.id } : null;
}

async function generateBubble(roommateId: string, context?: string) {
  const def = ROOMMATE_BY_ID.get(roommateId);
  if (!def) throw new Error('住客不存在');
  const cache = kvGet<Record<string, { at: number; text: string }>>('dorm.bubbleCache', {});
  const cached = cache[roommateId];
  if (cached && now() - cached.at < 30_000 && cached.text) {
    return { bubble: { text: cached.text, until: now() + BUBBLE_MS }, source: 'cache' as const, text: cached.text, house: attachBubble(roommateId, cached.text) };
  }

  const recentMap = kvGet<Record<string, string[]>>('dorm.bubbleRecent', {});
  const recent = new Set(recentMap[roommateId] ?? []);
  let text = '';
  let source: 'model' | 'fallback' = 'fallback';
  const target = bubbleProvider(def);
  if (target) {
    try {
      const result = await complete(
        target.provider,
        target.modelId,
        [
          {
            role: 'system',
            content: `${roommateSystemPrompt(def.id)}\n\n现在你在宿舍客厅里，正在被用户看着。只输出一句第一人称的中文生活化短句，不超过 18 个汉字，不要引号、不要解释、不要换行。`,
          },
          { role: 'user', content: context ? `刚才的场景：${context}\n说一句你现在想说的话。` : '说一句你现在想说的话。' },
        ],
        { maxTokens: 60, temperature: 0.9 },
      );
      const cleaned = shortBubble(result.text);
      if (cleaned && cleaned !== '……' && !recent.has(cleaned)) {
        text = cleaned;
        source = 'model';
      }
    } catch {
      /* 模型不可用时回落台词 */
    }
  }
  if (!text) {
    const phrases = def.catchphrases.length ? def.catchphrases : ['……'];
    for (let i = 0; i < 6; i += 1) {
      const candidate = shortBubble(pickOne(phrases));
      if (!recent.has(candidate)) {
        text = candidate;
        break;
      }
    }
    text = text || shortBubble(pickOne(phrases));
  }

  recent.add(text);
  recentMap[roommateId] = [...recent].slice(-8);
  kvSet('dorm.bubbleRecent', recentMap);
  cache[roommateId] = { at: now(), text };
  kvSet('dorm.bubbleCache', cache);
  const house = attachBubble(roommateId, text);
  return { bubble: { text, until: now() + BUBBLE_MS }, source, text, house };
}

/* -------------------------------------------------------------- 回忆 */

export interface DormMemory {
  at: number;
  text: string;
  /** 回忆类型：chat / housemate / moment / random，旧数据可缺省 */
  type?: string;
}

function cleanMemoryType(raw: unknown): string | undefined {
  const text = cleanText(raw, 24);
  return text || undefined;
}

function loadMemories(): Record<string, DormMemory[]> {
  const raw = kvGet<Record<string, unknown>>('dorm.memories', {});
  const out: Record<string, DormMemory[]> = {};
  for (const [roommateId, list] of Object.entries(raw)) {
    if (!ROOMMATE_BY_ID.has(roommateId) || !Array.isArray(list)) continue;
    out[roommateId] = list
      .filter((item): item is DormMemory => Boolean(item) && typeof (item as DormMemory).text === 'string')
      .map((item) => ({
        at: Number(item.at) || 0,
        text: cleanText(item.text, 140),
        ...(cleanMemoryType((item as DormMemory).type) ? { type: cleanMemoryType((item as DormMemory).type) } : {}),
      }))
      .filter((item) => Boolean(item.text))
      .slice(0, 30);
  }
  return out;
}

/** 追加一条回忆（自动去重 + 30 条上限），供聊天/同居人事件/保存此刻共用 */
function appendMemory(roommateId: string, text: string, type?: string): DormMemory[] {
  const all = loadMemories();
  const list = all[roommateId] ?? [];
  const normalizedType = cleanMemoryType(type);
  const head = list[0];
  if (!head || head.text !== text || head.type !== normalizedType) {
    list.unshift({ at: now(), text, ...(normalizedType ? { type: normalizedType } : {}) });
  }
  all[roommateId] = list.slice(0, 30);
  saveMemories(all);
  return all[roommateId];
}

function saveMemories(memories: Record<string, DormMemory[]>): void {
  kvSet('dorm.memories', memories);
}

function memoriesOf(roommateId: string): DormMemory[] {
  return loadMemories()[roommateId] ?? [];
}

/* -------------------------------------------------------------- 小屋气泡历史 / 室友互动 */

export interface DormHouseBubbleItem {
  at: number;
  text: string;
  roommateId?: string;
  /** bubble=单个气泡；housemate=两位住客互动台词 */
  source: 'bubble' | 'housemate';
  themeName?: string;
  nodeLabel?: string;
  pairId?: string;
}

function loadHouseBubbles(): DormHouseBubbleItem[] {
  const raw = kvGet<unknown>('dorm.houseBubbles', []);
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is DormHouseBubbleItem => Boolean(item) && typeof (item as DormHouseBubbleItem).text === 'string')
    .map((item) => ({
      at: Number(item.at) || 0,
      text: cleanText(item.text, 80),
      roommateId: ROOMMATE_BY_ID.has(String(item.roommateId ?? '')) ? String(item.roommateId) : undefined,
      source: item.source === 'housemate' ? ('housemate' as const) : ('bubble' as const),
      themeName: cleanText(item.themeName, 40) || undefined,
      nodeLabel: cleanText(item.nodeLabel, 40) || undefined,
      pairId: cleanText(item.pairId, 32) || undefined,
    }))
    .filter((item) => Boolean(item.text))
    .slice(0, 24);
}

function appendHouseBubbles(items: DormHouseBubbleItem[]): DormHouseBubbleItem[] {
  const next = [...items, ...loadHouseBubbles()].slice(0, 24);
  kvSet('dorm.houseBubbles', next);
  return next;
}

/* ==========================================================================
 *  动态日志（activities kind='dorm'）
 * ========================================================================== */

function dormLog(limit = 20): Array<{ id: string; text: string; at: number }> {
  const rows = db
    .prepare("SELECT id, text, created_at FROM activities WHERE kind = 'dorm' ORDER BY id DESC LIMIT ?")
    .all(limit) as Array<{ id: number; text: string; created_at: number }>;
  return rows.map((r) => ({ id: String(r.id), text: r.text, at: r.created_at }));
}

function pushDormLog(text: string): void {
  logActivity('dorm', text);
}

/* ==========================================================================
 *  日常任务推进 & 奖励
 * ========================================================================== */

/** 推进每日任务，返回被完成的任务（供前端弹奖励） */
export function progressTask(kind: string, amount = 1): DormTask[] {
  const tasks = ensureTasks();
  const completed: DormTask[] = [];
  for (const task of tasks) {
    if (task.completedAt) continue;
    if (task.kind !== kind) continue;
    const nextProgress = Math.min(task.target, task.progress + amount);
    const done = nextProgress >= task.target;
    db.prepare('UPDATE dorm_tasks SET progress = ?, completed_at = ?, updated_at = ? WHERE id = ?').run(
      nextProgress,
      done ? now() : null,
      now(),
      task.id,
    );
    if (done) {
      completed.push({ ...task, progress: nextProgress, completedAt: now() });
      grantReward(task.reward);
      pushDormLog(`完成任务「${task.title}」，+${task.reward.xp} EXP`);
    }
  }
  return completed;
}

function grantReward(reward: { xp: number; affinity: number; energy: number }): void {
  for (const roommate of ROOMMATES) {
    const state = loadState(roommate.id);
    saveState({
      ...state,
      xp: state.xp + reward.xp,
      affinity: clamp(state.affinity + reward.affinity, 0, 100),
      energy: clamp(state.energy + reward.energy, 0, 100),
    });
  }
}

function liveState(roommateId: string) {
  const state = loadState(roommateId);
  return { state, levelInfo: levelFromXp(state.xp) };
}

function avgOf(values: number[]): number {
  if (!values.length) return 0;
  return Math.round(values.reduce((sum, v) => sum + v, 0) / values.length);
}

/* ==========================================================================
 *  路由
 * ========================================================================== */

export default async function companionRoutes(app: FastifyInstance) {
  /* ---------------------------------------------------------------- 总览 */

  app.get('/api/dorm/overview', async () => {
    const rooms = loadRooms();
    const skins = loadSkins();
    const profiles = loadProfiles();
    const tasks = ensureTasks();
    const roommates = ROOMMATES.map((def) => {
      const state = loadState(def.id);
      const levelInfo = levelFromXp(state.xp);
      const profile = profiles[def.id] ?? {};
      return {
        id: def.id,
        name: def.name,
        displayName: profile.name || def.name,
        nickname: profile.nickname,
        enName: def.enName,
        title: def.title,
        presetId: def.presetId,
        preferredModel: def.preferredModel,
        palette: def.character.palette,
        mood: state.mood,
        affinity: state.affinity,
        energy: state.energy,
        focus: state.focus,
        streak: state.streak,
        level: levelInfo.level,
        xp: state.xp,
        progress: levelInfo.progress,
        next: levelInfo.next,
        roomId: rooms.find((r) => r.roommateId === def.id)?.id,
        skin: skins[def.id] ?? null,
      };
    });
    const info = roomInfo(rooms);
    return {
      roommates,
      rooms,
      tasks,
      log: dormLog(12),
      skins,
      stats: {
        roommateCount: roommates.length,
        avgAffinity: avgOf(roommates.map((r) => r.affinity)),
        avgEnergy: avgOf(roommates.map((r) => r.energy)),
        doneTasks: tasks.filter((t) => t.completedAt).length,
        totalTasks: tasks.length,
        totalRooms: rooms.length,
        dormLevel: info.dormLevel,
        assignedCount: info.assignedCount,
        vacantCount: info.vacantCount,
        unassigned: roommates.filter((r) => !r.roomId).map((r) => r.id),
      },
    };
  });

  app.get('/api/dorm/roommates', async () => {
    const profiles = loadProfiles();
    const skins = loadSkins();
    return ROOMMATES.map((def) => {
      const { state, levelInfo } = liveState(def.id);
      return { def, state, levelInfo, profile: profiles[def.id] ?? {}, skin: skins[def.id] ?? null };
    });
  });

  app.get('/api/dorm/roommate/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const def = ROOMMATE_BY_ID.get(id);
    if (!def) return reply.code(404).send({ error: '住客不存在' });
    const { state, levelInfo } = liveState(id);
    const skins = loadSkins();
    const room = loadRooms().find((r) => r.roommateId === id);
    return {
      def,
      state,
      levelInfo,
      profile: profileOf(id),
      displayName: displayNameOf(def),
      skin: skins[id] ?? null,
      room,
      log: dormLog(30),
      memories: memoriesOf(id),
    };
  });

  app.get('/api/dorm/snapshot', async (req) => {
    const { roommateId, presetId } = req.query as { roommateId?: string; presetId?: string };
    const roommate =
      (roommateId ? ROOMMATE_BY_ID.get(roommateId) : undefined) ??
      ROOMMATES.find((r) => r.presetId === presetId) ??
      ROOMMATES[0];
    const state = loadState(roommate.id);
    const snapshot: DormSnapshot = {
      roommateId: roommate.id,
      state,
      tasks: ensureTasks(),
      rooms: loadRooms(),
      log: dormLog(24),
    };
    return { snapshot, def: roommate, levelInfo: levelFromXp(state.xp), profile: profileOf(roommate.id) };
  });

  /* ---------------------------------------------------------------- 打卡 / 休息 / 送礼 */

  app.post('/api/dorm/checkin', async (req, reply) => {
    const parsed = z.object({ roommateId: z.string().min(1).max(64) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：缺少 roommateId' });
    const { roommateId } = parsed.data;
    const def = ROOMMATE_BY_ID.get(roommateId);
    if (!def) return reply.code(404).send({ error: '住客不存在' });
    const state = loadState(roommateId);
    const yesterday = new Date(now() - DAY_MS).toDateString();
    const last = state.lastCheckInAt ? new Date(state.lastCheckInAt).toDateString() : '';
    const streak = last === yesterday ? state.streak + 1 : last === new Date().toDateString() ? state.streak : 1;
    const next = saveState({
      ...state,
      affinity: clamp(state.affinity + 2, 0, 100),
      energy: clamp(state.energy + 6, 0, 100),
      xp: state.xp + 12,
      streak,
      lastCheckInAt: now(),
    });
    const name = displayNameOf(def);
    pushDormLog(`你和「${name}」打了个招呼（连续 ${streak} 天）`);
    const completed = progressTask('checkin');
    return {
      ok: true,
      state: next,
      levelInfo: levelFromXp(next.xp),
      greeting: def.catchphrases[0],
      completed,
      tasks: ensureTasks(),
    };
  });

  app.post('/api/dorm/rest', async (req, reply) => {
    const parsed = z.object({ roommateId: z.string().min(1).max(64) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：缺少 roommateId' });
    const def = ROOMMATE_BY_ID.get(parsed.data.roommateId);
    if (!def) return reply.code(404).send({ error: '住客不存在' });
    const state = loadState(def.id);
    const next = saveState({
      ...state,
      energy: clamp(state.energy + 18, 0, 100),
      focus: clamp(state.focus - 8, 0, 100),
    });
    pushDormLog(`让「${displayNameOf(def)}」休息了一会儿，精力恢复了`);
    return { ok: true, state: next, levelInfo: levelFromXp(next.xp) };
  });

  app.post('/api/dorm/gift', async (req, reply) => {
    const parsed = z
      .object({ roommateId: z.string().min(1).max(64), gift: z.enum(['tea', 'flower', 'snack', 'book']) })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：roommateId 与 gift（tea/flower/snack/book）必填' });
    const { roommateId, gift } = parsed.data;
    const def = ROOMMATE_BY_ID.get(roommateId);
    if (!def) return reply.code(404).send({ error: '住客不存在' });
    const reward = DORM_GIFTS[gift];
    const state = loadState(roommateId);
    const next = saveState({
      ...state,
      affinity: clamp(state.affinity + reward.affinity, 0, 100),
      energy: clamp(state.energy + reward.energy, 0, 100),
      xp: state.xp + reward.xp,
    });
    const name = displayNameOf(def);
    pushDormLog(`你送给「${name}」${reward.label}，好感 +${reward.affinity}`);
    return {
      ok: true,
      gift,
      message: `${name}${reward.line}`,
      reward: { affinity: reward.affinity, energy: reward.energy, xp: reward.xp, label: reward.label, icon: reward.icon },
      state: next,
      levelInfo: levelFromXp(next.xp),
    };
  });

  /* ---------------------------------------------------------------- 日常任务 */

  app.post('/api/dorm/progress', async (req, reply) => {
    const parsed = z
      .object({ kind: z.string().min(1).max(32), amount: z.number().int().min(1).max(10).optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：kind 必填' });
    const completed = progressTask(parsed.data.kind, parsed.data.amount ?? 1);
    return { ok: true, completed, tasks: ensureTasks() };
  });

  /* ---------------------------------------------------------------- 住客自定义 */

  app.patch('/api/dorm/roommate/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!ROOMMATE_BY_ID.has(id)) return reply.code(404).send({ error: '住客不存在' });
    const parsed = z
      .object({
        energy: z.number().min(0).max(100).optional(),
        focus: z.number().min(0).max(100).optional(),
        affinity: z.number().min(0).max(100).optional(),
        /** 兼容旧语义：字符串数组写入 state.note */
        note: z.union([z.array(z.string().max(200)).max(20), z.string().max(300)]).optional(),
        mood: z.enum(MOODS).optional(),
        /** 新增：自定义显示名 / 昵称，传空字符串表示清除 */
        name: z.string().max(60).nullable().optional(),
        nickname: z.string().max(60).nullable().optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法', detail: parsed.error.issues });
    const body = parsed.data;
    const state = loadState(id);
    const statePatch: Partial<RoommateState> = {};
    if (body.energy !== undefined) statePatch.energy = body.energy;
    if (body.focus !== undefined) statePatch.focus = body.focus;
    if (body.affinity !== undefined) statePatch.affinity = body.affinity;
    if (body.mood !== undefined) statePatch.mood = body.mood as Mood;
    if (Array.isArray(body.note)) statePatch.note = body.note;
    const hasStatePatch = Object.keys(statePatch).length > 0;
    if (hasStatePatch) saveState({ ...state, ...statePatch });

    let profile = profileOf(id);
    if (typeof body.note === 'string' || body.name !== undefined || body.nickname !== undefined) {
      profile = patchProfile(id, {
        name: body.name,
        nickname: body.nickname,
        ...(typeof body.note === 'string' ? { note: body.note } : {}),
      });
      if (body.name !== undefined || body.nickname !== undefined) {
        const def = ROOMMATE_BY_ID.get(id)!;
        pushDormLog(`住客档案更新：「${def.name}」→「${profile.name || def.name}」`);
      }
    }
    const next = hasStatePatch ? loadState(id) : state;
    return { ok: true, state: next, levelInfo: levelFromXp(next.xp), profile };
  });

  /* ---------------------------------------------------------------- 房间布置 / 入住分配 */

  app.patch('/api/dorm/room/:roomId', async (req, reply) => {
    const { roomId } = req.params as { roomId: string };
    const parsed = z
      .object({
        wallpaper: z.enum(DORM_WALLPAPERS).optional(),
        floor: z.enum(DORM_FLOORS).optional(),
        items: z.array(z.enum(DORM_DECOR_ITEMS)).max(12).optional(),
        name: z.string().max(40).optional(),
        /** 入住住客：'' 表示搬出（空房），传住客 id 表示入住 / 搬家（单人单间） */
        roommateId: z.string().max(64).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：壁纸 / 地板 / 装饰 / 入住住客校验失败', detail: parsed.error.issues });
    const rooms = loadRooms();
    const level = dormLevel();
    const room = rooms.find((r) => r.id === roomId);
    if (!room) return reply.code(404).send({ error: '房间不存在' });
    if (!room.unlocked) {
      return reply.code(400).send({ error: `「${room.name}」尚未解锁：宿舍等级达到 Lv.${DORM_ROOM_UNLOCK_LEVELS[room.id] ?? '?'} 后可入住（当前 Lv.${level}）` });
    }
    if (parsed.data.wallpaper) room.wallpaper = parsed.data.wallpaper;
    if (parsed.data.floor) room.floor = parsed.data.floor;
    if (parsed.data.items) room.items = [...new Set(parsed.data.items)];
    const name = cleanText(parsed.data.name, 20);
    if (name) room.name = name;

    let moved: { id: string; name: string } | null = null;
    if (parsed.data.roommateId !== undefined) {
      const targetId = cleanText(parsed.data.roommateId, 64);
      if (targetId) {
        const def = ROOMMATE_BY_ID.get(targetId);
        if (!def) return reply.code(404).send({ error: '住客不存在' });
        // 单人单间：先把 TA 从原来的房间搬出来；同房间换人要记录原住客搬出
        for (const other of rooms) {
          if (other.id !== room.id && other.roommateId === targetId) {
            other.roommateId = '';
            pushDormLog(`「${displayNameOf(def)}」搬出了「${other.name}」`);
          }
        }
        if (room.roommateId && room.roommateId !== targetId) {
          const previous = ROOMMATE_BY_ID.get(room.roommateId);
          if (previous) pushDormLog(`「${displayNameOf(previous)}」搬出了「${room.name}」`);
        }
        room.roommateId = targetId;
        moved = { id: targetId, name: displayNameOf(def) };
        pushDormLog(`「${moved.name}」住进了「${room.name}」`);
      } else if (room.roommateId) {
        const previous = ROOMMATE_BY_ID.get(room.roommateId);
        const previousName = previous ? displayNameOf(previous) : '住客';
        room.roommateId = '';
        pushDormLog(`「${previousName}」搬出了「${room.name}」，房间变回空房`);
      }
    }

    saveRooms(rooms);
    if (moved) {
      progressTask('checkin');
    } else {
      const occupant = room.roommateId ? ROOMMATE_BY_ID.get(room.roommateId) : undefined;
      pushDormLog(`重新布置了「${occupant ? displayNameOf(occupant) : room.name}」的房间`);
      progressTask('checkin');
    }
    return {
      ok: true,
      room: withUnlock(room, level),
      ...roomInfo(rooms),
      moved,
      tasks: ensureTasks(),
    };
  });

  /* ---------------------------------------------------------------- 桌宠皮肤映射 */

  app.get('/api/dorm/skins', async () => ({ ok: true, skins: loadSkins() }));

  app.put('/api/dorm/skins', async (req, reply) => {
    const parsed = z
      .object({ roommateId: z.string().min(1).max(64), packId: z.string().max(64).nullable().optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：缺少 roommateId' });
    const { roommateId } = parsed.data;
    const def = ROOMMATE_BY_ID.get(roommateId);
    if (!def) return reply.code(404).send({ error: '住客不存在' });
    const raw = parsed.data.packId;
    const packId = raw === null || raw === undefined || String(raw).trim() === '' ? null : normalizePackId(raw);
    if (raw !== null && raw !== undefined && String(raw).trim() !== '' && !packId) {
      return reply.code(400).send({ error: '素材包 ID 不合法（只允许字母、数字、下划线与短横线）' });
    }
    const skins = loadSkins();
    if (packId) skins[roommateId] = packId;
    else delete skins[roommateId];
    saveSkins(skins);
    pushDormLog(packId ? `给「${displayNameOf(def)}」换上了桌宠皮肤「${packId}」` : `「${displayNameOf(def)}」换回了默认立绘`);
    return { ok: true, skins, skin: skins[roommateId] ?? null };
  });

  /* ==========================================================================
   *  会动的小屋（Living House）
   *  设计参考 fish-house：角色在场 → 循环待机/走动/小动作 → 事件（互动/聊天）驱动切换，
   *  气泡由模型现写（失败回落台词），场景随时间相位变化。服务端是唯一权威状态。
   * ========================================================================== */

  app.get('/api/dorm/house', async () => {
    const phase = timePhase();
    let { present } = loadHouse();
    present = ensurePresence(present, phase);
    if (isLateNight()) {
      for (const char of present) {
        if (char.action !== 'sleep' && chance(0.65)) {
          char.action = 'sleep';
          char.spotId = 'bed';
          char.since = now();
        }
      }
      saveHouse(present);
    } else if (!present.some((char) => char.action !== 'idle')) {
      saveHouse(present);
    }
    return housePayload(present, phase);
  });

  app.post('/api/dorm/house/tick', async () => tickHouse());

  app.post('/api/dorm/house/interact', async (req, reply) => {
    const parsed = z
      .object({
        roommateId: z.string().min(1).max(64),
        action: z.enum(['pat', 'tea', 'snack', 'talk', 'move', 'sleep', 'wake']),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：roommateId 与 action(pat/tea/snack/talk/move/sleep/wake) 必填' });
    const { roommateId, action } = parsed.data;
    if (!ROOMMATE_BY_ID.has(roommateId)) return reply.code(404).send({ error: '住客不存在' });
    return applyInteraction(roommateId, action);
  });

  app.post('/api/dorm/house/bubble', async (req, reply) => {
    const parsed = z
      .object({
        roommateId: z.string().min(1).max(64),
        context: z.string().max(200).optional(),
        themeName: z.string().max(40).optional(),
        nodeLabel: z.string().max(40).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：roommateId 必填' });
    if (!ROOMMATE_BY_ID.has(parsed.data.roommateId)) return reply.code(404).send({ error: '住客不存在' });
    const roommateId = parsed.data.roommateId;
    const themeName = cleanText(parsed.data.themeName, 40) || undefined;
    const nodeLabel = cleanText(parsed.data.nodeLabel, 40) || undefined;
    const record = (text: string) => {
      appendHouseBubbles([{ at: now(), text, roommateId, source: 'bubble', themeName, nodeLabel }]);
    };
    try {
      const result = await generateBubble(roommateId, cleanText(parsed.data.context, 200) || undefined);
      record(result.text);
      return result;
    } catch {
      // 气泡永远不该把页面打挂：任何异常都回落台词
      const text = catchphraseOf(roommateId);
      const house = attachBubble(roommateId, text);
      record(text);
      return { bubble: { text, until: now() + BUBBLE_MS }, source: 'fallback' as const, text, house };
    }
  });

  /** 桌宠对话：漫画式气泡里的输入 → 角色第一人称回复（本地模型优先，失败回落台词） */
  app.post('/api/dorm/pet/chat', async (req, reply) => {
    const parsed = z
      .object({
        roommateId: z.string().min(1).max(64),
        message: z.string().trim().min(1).max(1000),
        history: z
          .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(1000) }))
          .max(10)
          .optional(),
        /** 用户选中的工程目录（可选）：后端只取目录结构摘要注入提示词 */
        workspace: z.string().max(500).optional(),
        /** 游戏模式走本地小模型快线（预热常驻，50–90ms） */
        fast: z.boolean().optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：roommateId 与 message 必填' });
    if (!ROOMMATE_BY_ID.has(parsed.data.roommateId)) return reply.code(404).send({ error: '住客不存在' });
    const roommateId = parsed.data.roommateId;
    const def = ROOMMATE_BY_ID.get(roommateId)!;
    const fallback = () => {
      const recentAssistant = new Set((parsed.data.history ?? []).filter((item) => item.role === 'assistant').map((item) => item.content));
      const pool = def.catchphrases.filter((phrase) => !recentAssistant.has(phrase));
      const text = pickOne(pool.length ? pool : def.catchphrases) ?? catchphraseOf(roommateId);
      return { text, source: 'fallback' as const, roommateId };
    };
      // 剧情模式：桌宠聊天走剧情记忆（懂上下文、能推理、记住猜过什么）
  if (parsed.data.fast) {
    const storyOn = (() => {
      try {
        const row = db.prepare('SELECT value FROM kv WHERE key = ?').get('story.enabled') as { value?: string } | undefined;
        return row?.value === 'true';
      } catch {
        return false;
      }
    })();
    if (storyOn) {
      const r = await storyChat(parsed.data.message);
      if (r.ok) return { text: r.reply, source: 'story-memory', roommateId, ms: r.ms, savedGuess: r.savedGuess };
    }
  }
  // 快线：游戏模式用本地小模型（预热后 50–90ms 整句）
  if (parsed.data.fast) {
    const mem = buildMemoryBlock(roommateId, parsed.data.message);
    const system =
      `你是「${def.name}」，${def.title}。用口语化中文回一句（≤40字），有性格、像真人朋友，不复述用户的话，不解释自己是AI。` +
      `\n示例：\n用户：我在打排位好紧张\n你：别怕，先稳住呼吸，当平常打。\n用户：刚被偷了\n你：哎呀，小心点，下次先看小地图。` +
      (mem.text ? `\n你记得：${mem.text.slice(0, 260)}` : '');
    const quick = await fastChat(system, parsed.data.message);
    if (quick.ok) return { text: quick.text, source: 'fast-local', roommateId, ms: quick.ms };
    req.log.warn({ err: quick.error }, '快线失败，回退普通链路');
  }

const target = bubbleProvider(def);
    // 演示引擎（mock）的回复是通用演示文案，不适合桌宠角色语气：直接回落台词
    if (!target || target.provider.id === 'mock') return fallback();
    // 工程上下文：用户可从桌宠面板选一个工程目录，这里只取结构摘要（≤1200 字），不读源码
    const workspaceText = (() => {
      const rawPath = parsed.data.workspace?.trim();
      if (!rawPath) return '';
      const brief = workspaceBrief(rawPath);
      if (!brief) return `（用户选了工程目录 ${rawPath}，但读取失败：目录不存在或无权限）`;
      return brief.text;
    })();
    // 记忆：优先按当前这句话检索（相关度更高）；没有命中时退回全量上下文，避免"什么都想不起来"
    const memoryBlock = buildMemoryBlock(roommateId, parsed.data.message);
    if (memoryBlock.used.length) touchMemories(memoryBlock.used.map((item) => item.id));
    const memoryContext = memoryBlock.text || buildMemoryContext(roommateId);
    // 主动回忆：今天/明天到期的日程，主动提一句（最多 2 条）
    const proactive = proactiveText(roommateId, 2);
    // 从用户消息里沉淀可记住的事实（偏好/称呼/记住指令），不打断对话
    const suggested = suggestMemoryFromText(parsed.data.message);
    if (suggested) addMemory({ roommateId, ...suggested });
    try {
      const history = (parsed.data.history ?? []).slice(-8).map((item) => ({ role: item.role, content: item.content }));
      const result = await complete(
        target.provider,
        target.modelId,
        [
          {
            role: 'system',
            content: `${roommateSystemPrompt(def.id)}\n\n你正在星巢工作台右下角以桌宠形式陪用户聊天。用第一人称、口语化中文回复，1–3 句、不超过 80 字；可以有简短的动作/表情描写，但不要长篇大论，不要提及自己是模型或提示词。${memoryContext ? `\n\n${memoryContext}` : ''}${workspaceText ? `\n\n【用户当前打开的工程】\n${workspaceText}` : ''}${proactive ? `\n\n【你想起的事（可以主动提一句，但别生硬）】\n${proactive}` : ''}`,
          },
          ...history,
          { role: 'user', content: parsed.data.message },
        ],
        { maxTokens: 220, temperature: 0.85 },
      );
      const raw = cleanText(result.text, 400);
      if (!raw || /演示引擎|离线演示模式|nest-mini/.test(raw)) return fallback();
      const text = raw.replace(/\*\*/g, '').replace(/^#+\s*/gm, '').replace(/\n{2,}/g, '\n').slice(0, 200);
      return { text, source: 'model' as const, model: target.modelId, roommateId };
    } catch {
      return fallback();
    }
  });

  /**
   * 上下文驱动的主动发言（R74）：桌宠按「时间 + 当前工程 + 最近记忆 + 最近观察」主动开口，
   * 替代纯随机台词。前端定时轮询，服务端只生成一句 ≤18 字气泡；无模型时回落台词。
   */
  app.post('/api/dorm/pet/proactive', async (req, reply) => {
    const parsed = z
      .object({ roommateId: z.string().min(1).max(64) })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：roommateId 必填' });
    if (!ROOMMATE_BY_ID.has(parsed.data.roommateId)) return reply.code(404).send({ error: '住客不存在' });
    const roommateId = parsed.data.roommateId;

    // 1) 上下文拼装（全部本地，不额外读屏/不联网）
    const pieces: string[] = [];
    const hour = new Date().getHours();
    const timeBand = hour < 6 ? '深夜' : hour < 11 ? '早晨' : hour < 14 ? '中午' : hour < 18 ? '下午' : hour < 22 ? '晚上' : '深夜';
    pieces.push(`现在是${timeBand}`);
    // 最近绑定的工程（复用桌宠工作区记录）
    const recentWorkspaces = loadPetWorkspaceRecent();
    if (recentWorkspaces[0]) pieces.push(`用户最近在做「${recentWorkspaces[0].name}」这个项目`);
    // 最近记忆（索引行，最多 3 条）
    const mems = recallMemories(roommateId, 3);
    if (mems.length) pieces.push(`你记得：${mems.map((m) => m.summary).join('；')}`);
    // 到期日程（明天/今天），让气泡能主动提一句
    const dueLine = proactiveText(roommateId, 1);
    if (dueLine) pieces.push(dueLine.replace(/^-\s*/, '').replace(/，别忘了$/, ''));
    // 最近一次真看图观察（kv 里没有，用长期记忆里 type=observation 的摘要代替）
    const observation = mems.find((m) => m.kind === 'observation');
    if (observation) pieces.push(`你刚看到用户屏幕：${observation.summary.replace(/^屏幕观察：/, '')}`);

    const context = pieces.join('。').slice(0, 200);
    try {
      const result = await generateBubble(roommateId, context);
      return { ok: true, ...result, context };
    } catch {
      return { ok: true, text: catchphraseOf(roommateId), source: 'fallback' as const, context };
    }
  });

  /**
   * 桌宠「绑定工程」：列出可选目录并校验路径。
   * 只做只读探测，不读源码正文；路径必须存在且是目录。
   */
  app.get('/api/dorm/pet/workspaces', async (req) => {
    const { recent } = req.query as { recent?: string };
    const remembered = loadPetWorkspaceRecent();
    const list = remembered.slice(0, 8);
    return { ok: true, recent: list, current: list[0] ?? null, home: PATHS.root, workspace: PATHS.workspace };
  });

  app.post('/api/dorm/pet/workspace', async (req, reply) => {
    const parsed = z.object({ path: z.string().trim().max(500) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 path' });
    const brief = workspaceBrief(parsed.data.path);
    if (!brief) return reply.code(400).send({ error: '目录不存在或不可读' });
    rememberPetWorkspace(brief.path);
    return {
      ok: true,
      workspace: {
        path: brief.path,
        name: brief.name,
        entries: brief.entries.slice(0, 12),
        hasReadme: Boolean(brief.readme),
        skipped: brief.skipped,
      },
    };
  });

  /** 今日小屋卡片：最近的小屋气泡（含室友互动台词） */
  app.get('/api/dorm/house/bubbles', async (req) => {
    const { limit } = req.query as { limit?: string };
    const size = Math.min(12, Math.max(1, Number(limit) || 3));
    const bubbles = loadHouseBubbles().slice(0, size);
    return { ok: true, bubbles };
  });

  /** 室友互动事件：两位在场住客各说一句 ≤12 字，写入回忆 + 宿舍动态 + 气泡历史 */
  app.post('/api/dorm/housemate/event', async (req, reply) => {
    const parsed = z
      .object({
        roommateIds: z.array(z.string().min(1).max(64)).length(2),
        lines: z.array(z.string().max(40)).length(2),
        themeName: z.string().max(40).optional(),
        nodeLabel: z.string().max(40).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要两位住客（roommateIds）和两句台词（lines）' });
    const [idA, idB] = parsed.data.roommateIds;
    if (idA === idB) return reply.code(400).send({ error: '室友互动需要两位不同的住客' });
    const defA = ROOMMATE_BY_ID.get(idA);
    const defB = ROOMMATE_BY_ID.get(idB);
    if (!defA || !defB) return reply.code(404).send({ error: '住客不存在' });
    const lines = parsed.data.lines.map((line) => cleanText(line, 12));
    if (!lines[0] || !lines[1]) return reply.code(400).send({ error: '两句台词不能为空（每句 ≤12 字）' });
    const themeName = cleanText(parsed.data.themeName, 40) || undefined;
    const nodeLabel = cleanText(parsed.data.nodeLabel, 40) || undefined;
    const at = now();
    const pairId = `hm_${at.toString(36)}`;
    appendMemory(idA, `和${displayNameOf(defB)}聊了几句：${lines[0]}`, 'housemate');
    appendMemory(idB, `和${displayNameOf(defA)}聊了几句：${lines[1]}`, 'housemate');
    appendHouseBubbles([
      { at, text: lines[0], roommateId: idA, source: 'housemate', themeName, nodeLabel, pairId },
      { at: at + 1, text: lines[1], roommateId: idB, source: 'housemate', themeName, nodeLabel, pairId },
    ]);
    pushDormLog(`「${displayNameOf(defA)}」和「${displayNameOf(defB)}」聊了几句`);
    return {
      ok: true,
      moment: {
        at,
        pairId,
        participants: [idA, idB],
        lines: [
          { roommateId: idA, name: displayNameOf(defA), text: lines[0] },
          { roommateId: idB, name: displayNameOf(defB), text: lines[1] },
        ],
        themeName,
        nodeLabel,
      },
      bubbles: loadHouseBubbles().slice(0, 6),
    };
  });

  app.post('/api/dorm/house/presence', async (req, reply) => {
    const parsed = z.object({ roommateId: z.string().min(1).max(64), present: z.boolean() }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：roommateId 与 present 必填' });
    const def = ROOMMATE_BY_ID.get(parsed.data.roommateId);
    if (!def) return reply.code(404).send({ error: '住客不存在' });
    const phase = timePhase();
    let { present } = loadHouse();
    present = present.filter((char) => char.roommateId !== def.id);
    if (parsed.data.present) {
      const spot = pickOne(HOUSE_SPOTS.filter((item) => item.kind !== 'bed'));
      const char: HouseCharacterState = {
        roommateId: def.id,
        spotId: spot.id,
        action: isLateNight() ? 'sleep' : 'idle',
        facing: chance(0.5) ? 'left' : 'right',
        bubble: { text: isLateNight() ? '我有点困了…' : `${displayNameOf(def)}来了。`, until: now() + BUBBLE_MS },
        since: now(),
      };
      present.push(char);
      if (present.length > PRESENT_TARGET) present = present.slice(present.length - PRESENT_TARGET);
      pushDormLog(`「${displayNameOf(def)}」来到了客厅`);
    } else {
      pushDormLog(`「${displayNameOf(def)}」回房间去了`);
    }
    saveHouse(present);
    return { ok: true, house: housePayload(present, phase) };
  });

  app.patch('/api/dorm/house/style', async (req, reply) => {
    const parsed = z
      .object({
        wallpaper: z.enum(DORM_WALLPAPERS).optional(),
        floor: z.enum(DORM_FLOORS).optional(),
        items: z.array(z.enum(DORM_DECOR_ITEMS)).max(10).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：壁纸 / 地板 / 装饰不在允许列表内', detail: parsed.error.issues });
    const style = loadHouseStyle();
    if (parsed.data.wallpaper) style.wallpaper = parsed.data.wallpaper;
    if (parsed.data.floor) style.floor = parsed.data.floor;
    if (parsed.data.items) style.items = [...new Set(parsed.data.items)];
    kvSet('dorm.houseStyle', style);
    pushDormLog('重新布置了宿舍客厅');
    return { ok: true, roomStyle: style };
  });

  /* ---------------------------------------------------------------- 回忆 */

  app.get('/api/dorm/memories', async (req) => {
    const { roommateId } = req.query as { roommateId?: string };
    const all = loadMemories();
    if (roommateId) {
      if (!ROOMMATE_BY_ID.has(roommateId)) return { roommateId, memories: [] };
      return { roommateId, memories: all[roommateId] ?? [] };
    }
    return { memories: all };
  });

  app.post('/api/dorm/memories', async (req, reply) => {
    const parsed = z
      .object({
        roommateId: z.string().min(1).max(64),
        text: z.string().min(1).max(160),
        type: z.string().max(24).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：roommateId 与 text 必填' });
    const def = ROOMMATE_BY_ID.get(parsed.data.roommateId);
    if (!def) return reply.code(404).send({ error: '住客不存在' });
    const text = cleanText(parsed.data.text, 120);
    if (!text) return reply.code(400).send({ error: '回忆内容不能为空' });
    const memories = appendMemory(def.id, text, parsed.data.type);
    return { ok: true, roommateId: def.id, memories };
  });

  /** 删除单条回忆（按 at 时间戳精确匹配）；不传 at 则清空该住客全部回忆 */
  app.delete('/api/dorm/memories', async (req, reply) => {
    const parsed = z
      .object({ roommateId: z.string().min(1).max(64), at: z.number().int().nonnegative().optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：roommateId 必填' });
    const def = ROOMMATE_BY_ID.get(parsed.data.roommateId);
    if (!def) return reply.code(404).send({ error: '住客不存在' });
    const all = loadMemories();
    if (parsed.data.at === undefined) {
      all[def.id] = [];
    } else {
      all[def.id] = (all[def.id] ?? []).filter((memory) => memory.at !== parsed.data.at);
    }
    saveMemories(all);
    return { ok: true, roommateId: def.id, memories: all[def.id] ?? [] };
  });

  /* ---- 长期记忆（模型真正会读的那份，与上面的 UI 回忆分开） ---- */
  app.get('/api/dorm/long-memories', async (req) => {
    const { roommateId, limit } = req.query as { roommateId?: string; limit?: string };
    const items = listMemories(roommateId || 'all', Number(limit) || 100);
    return { ok: true, memories: items };
  });

  app.post('/api/dorm/long-memories', async (req, reply) => {
    const parsed = z
      .object({
        roommateId: z.string().max(64).optional(),
        kind: z.enum(['preference', 'fact', 'event', 'milestone', 'correction', 'observation']).optional(),
        summary: z.string().min(1).max(60),
        body: z.string().max(500).optional(),
        importance: z.number().int().min(1).max(5).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：summary 必填（≤60 字）' });
    const memory = addMemory(parsed.data);
    return { ok: true, memory, memories: listMemories(parsed.data.roommateId || 'all') };
  });

  app.delete('/api/dorm/long-memories', async (req, reply) => {
    const parsed = z.object({ id: z.string().min(1) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：id 必填' });
    const ok = forgetMemory(parsed.data.id);
    return { ok, memories: listMemories('all') };
  });

  /** 最近的小屋时刻（含截图 URL），供宿舍页/验收查询 */
  app.get('/api/dorm/moments', async (req) => {
    const { roommateId, limit } = req.query as { roommateId?: string; limit?: string };
    const all = loadMemories();
    const moments: Array<{ roommateId: string; at: number; text: string; url?: string; exists?: boolean }> = [];
    for (const [id, list] of Object.entries(all)) {
      if (roommateId && id !== roommateId) continue;
      for (const memory of list) {
        if (memory.type !== 'moment') continue;
        const match = /\/media\/moments\/[^\s)）]+/.exec(memory.text);
        const url = match?.[0];
        moments.push({
          roommateId: id,
          at: memory.at,
          text: memory.text,
          url,
          exists: url ? fs.existsSync(path.join(PATHS.media, url.replace('/media/', ''))) : undefined,
        });
      }
    }
    moments.sort((a, b) => b.at - a.at);
    const size = Math.min(20, Math.max(1, Number(limit) || 8));
    return { ok: true, moments: moments.slice(0, size) };
  });

  /**
   * 保存此刻：前端有 html2canvas 时上传截图（dataUrl），保存到 data/media/moments 并记一条 moment 回忆；
   * 无截图时（dataUrl 缺省）只记录文字回忆，保持旧降级行为。
   */
  app.post('/api/dorm/moment', async (req, reply) => {
    const parsed = z
      .object({
        roommateId: z.string().min(1).max(64),
        dataUrl: z.string().min(32).max(4_000_000).optional(),
        text: z.string().max(160).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：roommateId 必填' });
    const def = ROOMMATE_BY_ID.get(parsed.data.roommateId);
    if (!def) return reply.code(404).send({ error: '住客不存在' });
    let url: string | undefined;
    if (parsed.data.dataUrl) {
      const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(parsed.data.dataUrl);
      if (!match) return reply.code(400).send({ error: '截图数据格式不正确（仅支持 png/jpeg/webp 的 base64 dataUrl）' });
      let buffer: Buffer;
      try {
        buffer = Buffer.from(match[2], 'base64');
      } catch {
        return reply.code(400).send({ error: '截图数据无法解码' });
      }
      if (!buffer.length) return reply.code(400).send({ error: '截图内容为空' });
      if (buffer.length > 2.5 * 1024 * 1024) return reply.code(413).send({ error: '截图过大（上限 2.5MB）' });
      const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
      const fileName = `moment-${now()}-${uid('m')}.${ext}`;
      const dir = path.join(PATHS.media, 'moments');
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, fileName), buffer);
      } catch {
        return reply.code(500).send({ error: '截图保存失败，请稍后重试' });
      }
      url = `/media/moments/${fileName}`;
    }
    const text = cleanText(parsed.data.text, 120) || `此刻：${new Date().toLocaleString('zh-CN')}`;
    const memories = appendMemory(def.id, url ? `${text}（截图 ${url}）` : text, 'moment');
    return { ok: true, url, roommateId: def.id, memories };
  });

  /* ---------------------------------------------------------------- 桌宠显示设置 */

  app.get('/api/dorm/settings', async () => {
    const settings = getSettings();
    return { petEnabled: settings.petEnabled, petRoommateId: settings.petRoommateId, petSize: settings.petSize };
  });
}
