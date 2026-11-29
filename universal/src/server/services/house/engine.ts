/**
 * 小屋运行时引擎（fish-house core/flow.py 的 TS 同构实现）。
 *
 * 语义对齐（第 2 轮起严格按上游 core_flow.py）：
 *  - 节点 role：wait / action / phone / both / transition；
 *  - 进入节点后：有走动路径 → 按路径逐跳；非 loop 或 phone → 播一轮（duration+0.25s）后自动按出边推进；
 *    both（工作/干活）→ 60s 空闲后自动走下一步；wait → 只等事件，不自走；
 *  - **loop_end 只在「等待切换目标」时消费**（fish-house `_loop_end_await`）：
 *    从 wait/both 这类循环节点切出时先记下目标，等前端在循环衔接点回报 loop_end 再切；
 *    phone 节点按「播一轮就走」，loop_end 不会误推进；
 *  - 多出边时 `gateway.complete` 让模型选一条（2s 超时回落第一条）；
 *  - 0 出边 → 反向 BFS 回退最近的 wait 节点，找不到就留在原地；
 *  - user_message：仅当 personaId 与当前主题 meta.charId 匹配才走动（防止别的角色对话也触发），
 *    BFS 找最近 phone/both，按路径逐节点走；到达或 10s 超时 resolve；
 *  - 气泡：进节点模型现写（3s 有效、最近 8 句去重、失败回落 node.prompt → node.label）；
 *  - 状态持久化 kv `house.state`，所有变化 seq++ 并 SSE 广播；
 *  - GET /api/house/stats：主题/节点/运行时/最近 20 次节点历史，用于诊断。
 *
 * 与 fish-house 的差异（有意为之）：
 *  - 传输层用 SSE 代替 WebSocket（GET /api/house/live/stream）；
 *  - 节点图持久化在主题包里（data/house/themes/<id>/theme.json）；
 *  - sprite 主题没有视频，node_video 为空、由 state.material 驱动前端动画；
 *  - 兜底：前端一直不回报 loop_end 时，等待切换会在「一轮时长 + 1s」后强制执行，避免卡死。
 *
 * 对其它模块只导出一个入口：`notifyUserMessage(personaId?)`（chat.ts 已接线）。
 */

import { db, getSettings, listProviders } from '../../db.ts';
import { complete } from '../../gateway.ts';
import { now, safeJson } from '../../utils.ts';
import { ROOMMATE_BY_ID } from '../../../shared/characters.ts';
import type {
  HouseFlowEdge,
  HouseFlowNode,
  HouseLiveState,
  HouseMaterial,
  HouseNodeRole,
  HouseTheme,
} from '../../../shared/types.ts';
import type { ProviderConfig } from '../../../shared/types.ts';
import { petAvatarForCharId } from './spriteThemes.ts';
import {
  advanceDelayMs,
  ensureHouseStore,
  findNode,
  getThemeCacheStats,
  invalidateThemeCache,
  listThemes,
  mediaUrlFor,
  nodeDuration,
  outgoingEdges,
  readThemeStored,
  startNodeOf,
  themeExists,
  toExternalTheme,
  assertThemeId,
} from './store.ts';
import {
  AUTO_ACTIVITY_DEFAULT_MS,
  AUTO_ACTIVITY_TIER_MINUTES,
  BUBBLE_TIMEOUT_MS,
  BUBBLE_TTL_MS,
  EDGE_CHOICE_TIMEOUT_MS,
  FALLBACK_DURATION_S,
  HISTORY_LIMIT,
  HouseError,
  IDLE_TIMEOUT_MS,
  RECENT_BUBBLES,
  SEAM_FALLBACK_EXTRA_MS,
  USER_MESSAGE_TIMEOUT_MS,
  WALK_MARGIN_MS,
  type HouseAdvanceResult,
  type HouseArrivalResult,
  type HouseArrivalWaiter,
  type HouseAutoActivityState,
  type HouseBubbleBody,
  type HouseEventBody,
  type HouseLiveConfig,
  type HouseNodeHistoryEntry,
  type HouseReportBody,
  type HouseSettings,
  type HouseSettingsPatch,
  type HouseSseClient,
  type HouseStats,
} from './types.ts';

/* ==========================================================================
 *  持久化（kv 表：house.activeThemeId / house.state）
 * ========================================================================== */

const KV_ACTIVE = 'house.activeThemeId';
const KV_STATE = 'house.state';
const KV_AUTO_ACTIVITY = 'house.autoActivityMs';

/** 设置页可选档位（0/5/15/30 分钟）→ ms */
const AUTO_ACTIVITY_ALLOWED_MS = new Set<number>(AUTO_ACTIVITY_TIER_MINUTES.map((minutes) => minutes * 60_000));

interface KvRowMeta {
  value: unknown;
  updatedAt: number;
}

function kvGetWithMeta(key: string): KvRowMeta | null {
  try {
    const row = db.prepare('SELECT value, updated_at FROM kv WHERE key = ?').get(key) as
      | { value: string; updated_at: number }
      | undefined;
    if (!row) return null;
    return { value: safeJson<unknown>(row.value, null), updatedAt: Number(row.updated_at) || 0 };
  } catch {
    return null;
  }
}

function kvDelete(key: string): void {
  try {
    db.prepare('DELETE FROM kv WHERE key = ?').run(key);
  } catch {
    /* ignore */
  }
}

function kvGet<T>(key: string): T | null {
  try {
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? safeJson<T | null>(row.value, null) : null;
  } catch {
    return null;
  }
}

function kvSet(key: string, value: unknown): void {
  try {
    db.prepare(
      `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(key, JSON.stringify(value ?? null), now());
  } catch {
    /* 持久化失败不影响运行时 */
  }
}

/* ==========================================================================
 *  运行时
 * ========================================================================== */

interface HouseRuntime {
  themeId: string;
  /** 磁盘内部格式（素材相对路径） */
  theme: HouseTheme;
  /** 对外格式（素材绝对 URL） */
  state: HouseLiveState;
  clients: Set<HouseSseClient>;
  /** 非循环 / phone 节点「播一轮后推进」 */
  advanceTimer: NodeJS.Timeout | null;
  /** both/work 循环节点的 60s 空闲推进 */
  idleTimer: NodeJS.Timeout | null;
  idleDeadline: number;
  /** 等待循环衔接点（或兜底）的切换定时器 */
  switchTimer: NodeJS.Timeout | null;
  /** 自动 idle activity（模拟小鱼自己找事做） */
  autoActivityTimer: NodeJS.Timeout | null;
  autoActivityNextAt: number;
  autoActivityLastAt: number;
  autoActivityCount: number;
  autoActivityLastEdgeId: string;
  lastInteractionAt: number;
  /** 气泡生成令牌：节点切换 / 手动气泡后旧结果作废 */
  bubbleToken: number;
  /** 节点进入令牌：本节点挂的定时器只认自己那次进入 */
  nodeToken: number;
  /** 等到循环衔接点后要切去的目标节点（fish-house `_loop_end_target`） */
  pendingTarget: string | null;
  /** 是否在等 loop_end（fish-house `_loop_end_await`；false 时 loop_end 直接忽略） */
  loopEndAwait: boolean;
  /** 聊天联动的逐节点走动路径（不含当前节点） */
  walkPath: string[];
  /** 被 user_message 叫走后要返回的来源节点（fish-house `_return_to`） */
  returnTo: string | null;
  waiter: HouseArrivalWaiter | null;
  recentBubbles: string[];
  lastPlaying: { node_id: string; at: number } | null;
  sseId: number;
  /** 最近 20 次进入的节点（stats 用） */
  history: HouseNodeHistoryEntry[];
}

let runtime: HouseRuntime | null = null;

function messageTimeoutMs(): number {
  const raw = Number(process.env.STARNEST_HOUSE_MSG_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : USER_MESSAGE_TIMEOUT_MS;
}

/** 测试可用 STARNEST_HOUSE_IDLE_TIMEOUT_MS 缩短 60s 空闲；生产默认 60s */
function idleTimeoutMs(): number {
  const raw = Number(process.env.STARNEST_HOUSE_IDLE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : IDLE_TIMEOUT_MS;
}

/** 环境变量里的自动 idle 覆盖值（null=未设置） */
function envAutoActivityMs(): number | null {
  const raw = Number(process.env.STARNEST_HOUSE_AUTO_ACTIVITY_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.max(50, raw) : null;
}

/** kv 里的自动 idle 值（null=未设置；0=明确关闭） */
function kvAutoActivityMs(): { value: number | null; updatedAt: number } {
  const row = kvGetWithMeta(KV_AUTO_ACTIVITY);
  if (!row) return { value: null, updatedAt: 0 };
  const parsed = Number(row.value);
  return { value: Number.isFinite(parsed) && parsed >= 0 ? parsed : null, updatedAt: row.updatedAt };
}

/** 自动 idle 的「环境变量 > kv > 默认关闭」优先级与来源 */
function autoActivitySituation(): {
  envMs: number | null;
  kvMs: number | null;
  effectiveMs: number;
  source: 'env' | 'kv' | 'default';
  updatedAt: number;
} {
  const envMs = envAutoActivityMs();
  const kv = kvAutoActivityMs();
  if (envMs != null) return { envMs, kvMs: kv.value, effectiveMs: envMs, source: 'env', updatedAt: kv.updatedAt };
  if (kv.value != null) return { envMs: null, kvMs: kv.value, effectiveMs: kv.value, source: 'kv', updatedAt: kv.updatedAt };
  return { envMs: null, kvMs: null, effectiveMs: AUTO_ACTIVITY_DEFAULT_MS, source: 'default', updatedAt: kv.updatedAt };
}

/** 自动 idle activity 间隔（0=关闭） */
function autoActivityIntervalMs(): number {
  return autoActivitySituation().effectiveMs;
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

/* ------------------------------------------------------------------ 状态组装 */

function externalNodeVideo(themeId: string, theme: HouseTheme, node: HouseFlowNode): string {
  let video = node.video ?? '';
  if (!video && node.media_id) {
    const item = theme.config.library?.find((entry) => entry.id === node.media_id);
    video = item?.video ?? '';
    if (!video && item?.material?.type === 'video') video = item.material.src;
  }
  return video ? mediaUrlFor(themeId, video) : '';
}

function externalMaterial(themeId: string, theme: HouseTheme, node: HouseFlowNode): HouseMaterial | undefined {
  if (node.material) {
    if (node.material.type === 'video') {
      return { ...node.material, src: mediaUrlFor(themeId, node.material.src) };
    }
    return {
      ...node.material,
      webp: mediaUrlFor(themeId, node.material.webp),
      audio: node.material.audio ? mediaUrlFor(themeId, node.material.audio) : null,
    };
  }
  const video = externalNodeVideo(themeId, theme, node);
  if (!video) return undefined;
  return {
    type: 'video',
    src: video,
    duration: nodeDuration(theme, node),
    audio: node.audio === true,
  };
}

function composeState(
  themeId: string,
  theme: HouseTheme,
  node: HouseFlowNode,
  opts: { seq: number; bubble?: string; bubbleUntil?: number; personaId?: string },
): HouseLiveState {
  const material = externalMaterial(themeId, theme, node);
  const nodeVideo = material?.type === 'video' ? material.src : '';
  const personaId = (opts.personaId || theme.meta.charId || '').trim();
  const state: HouseLiveState = {
    seq: Math.max(1, Math.floor(opts.seq)),
    themeId,
    themeName: theme.meta.name,
    node_id: node.id,
    node_label: node.label,
    node_video: nodeVideo,
    node_loop: node.loop,
    node_role: node.role,
    bubble: opts.bubble ?? '',
    bubble_until: opts.bubbleUntil ?? 0,
    updatedAt: now(),
  };
  if (material) state.material = material;
  if (personaId) {
    const roommate = ROOMMATE_BY_ID.get(personaId);
    const character: HouseLiveState['character'] = {
      name: roommate?.name ?? personaId,
      personaId,
      roommateId: personaId,
    };
    const avatar = petAvatarForCharId(personaId);
    if (avatar) character.avatar = avatar;
    state.character = character;
  }
  return state;
}

/* ------------------------------------------------------------------ 广播 / 持久化 */

function persist(rt: HouseRuntime): void {
  kvSet(KV_STATE, rt.state);
}

function broadcast(rt: HouseRuntime, payload: unknown): void {
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const client of [...rt.clients]) {
    try {
      client.write(line);
    } catch {
      removeClient(rt, client);
    }
  }
}

function broadcastState(rt: HouseRuntime): void {
  broadcast(rt, { type: 'state', state: rt.state });
}

function broadcastConfig(rt: HouseRuntime): void {
  broadcast(rt, { type: 'config', config: liveConfigOf(rt) });
}

function liveConfigOf(rt: HouseRuntime): HouseLiveConfig {
  const settings = rt.theme.config.settings ?? {};
  return {
    crossfade_ms: Math.min(5000, Math.max(0, Number(settings.crossfade_ms ?? 400) || 0)),
    show_bubble: settings.show_bubble !== false,
    themeId: rt.themeId,
    themeName: rt.theme.meta.name,
  };
}

function removeClient(rt: HouseRuntime, client: HouseSseClient): void {
  if (!rt.clients.delete(client)) return;
  clearInterval(client.heartbeat);
  try {
    client.close();
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ 定时器 / 等待者 */

function clearAdvanceTimer(rt: HouseRuntime): void {
  if (!rt.advanceTimer) return;
  clearTimeout(rt.advanceTimer);
  rt.advanceTimer = null;
}

function clearIdleTimer(rt: HouseRuntime): void {
  if (rt.idleTimer) clearTimeout(rt.idleTimer);
  rt.idleTimer = null;
  rt.idleDeadline = 0;
}

function clearSwitchTimer(rt: HouseRuntime): void {
  if (rt.switchTimer) clearTimeout(rt.switchTimer);
  rt.switchTimer = null;
}

/** 清掉当前节点挂的所有「自动推进」定时器（不影响循环衔接等待的开关位） */
function clearNodeTimers(rt: HouseRuntime): void {
  clearAdvanceTimer(rt);
  clearIdleTimer(rt);
}

function clearScheduling(rt: HouseRuntime): void {
  clearNodeTimers(rt);
  clearSwitchTimer(rt);
}

function clearAutoActivityTimer(rt: HouseRuntime): void {
  if (rt.autoActivityTimer) clearTimeout(rt.autoActivityTimer);
  rt.autoActivityTimer = null;
  rt.autoActivityNextAt = 0;
}

/** 重新排自动 idle activity（无用户事件 N 分钟后触发一次） */
function scheduleAutoActivity(rt: HouseRuntime): void {
  clearAutoActivityTimer(rt);
  const interval = autoActivityIntervalMs();
  if (!interval) return;
  rt.autoActivityNextAt = now() + interval;
  rt.autoActivityTimer = setTimeout(() => {
    rt.autoActivityTimer = null;
    if (!runtime || rt !== runtime) return;
    void fireAutoActivity(rt).catch(() => undefined);
  }, interval);
  rt.autoActivityTimer.unref?.();
}

/** 记录一次用户/外部交互，重置自动 idle 计时 */
function touchInteraction(rt: HouseRuntime): void {
  rt.lastInteractionAt = now();
  scheduleAutoActivity(rt);
}

/**
 * 自动 idle activity：像「小鱼自己找事做」——选一条出边并走，
 * 结果写入节点历史（source=auto_activity，带 edgeId）并计数。
 */
async function fireAutoActivity(rt: HouseRuntime): Promise<void> {
  if (!autoActivityIntervalMs()) {
    rt.autoActivityNextAt = 0;
    return;
  }
  // 正在等循环衔接点 / 聊天走动 / 回场 / 已预约切换时跳过这一轮，稍后再试
  if (rt.loopEndAwait || rt.pendingTarget || rt.waiter || rt.walkPath.length || rt.returnTo) {
    scheduleAutoActivity(rt);
    return;
  }
  const currentId = rt.state.node_id;
  const node = findNode(rt.theme, currentId);
  if (!node) {
    scheduleAutoActivity(rt);
    return;
  }
  const edges = outgoingEdges(rt.theme, currentId);
  if (!edges.length) {
    scheduleAutoActivity(rt);
    return;
  }
  const chosen = edges.length > 1 ? await chooseEdge(rt.theme, node, edges) : edges[0];
  if (rt.state.node_id !== currentId) {
    scheduleAutoActivity(rt);
    return;
  }
  rt.autoActivityLastAt = now();
  rt.autoActivityCount += 1;
  rt.autoActivityLastEdgeId = chosen.id;
  rt.lastInteractionAt = now();
  recordHistory(rt, node, rt.state.seq, { source: 'auto_activity', edgeId: chosen.id });
  switchTo(rt, chosen.to, 'activity');
  scheduleAutoActivity(rt);
}

function settleWaiter(rt: HouseRuntime, nodeId: string): void {
  const waiter = rt.waiter;
  if (!waiter || waiter.targetId !== nodeId) return;
  rt.waiter = null;
  clearTimeout(waiter.timer);
  rt.walkPath = [];
  waiter.resolve({ arrived: true, node_id: nodeId, timedOut: false });
}

function failWaiter(rt: HouseRuntime, reason: 'timeout' | 'superseded'): void {
  const waiter = rt.waiter;
  if (!waiter) return;
  rt.waiter = null;
  clearTimeout(waiter.timer);
  waiter.resolve({
    arrived: false,
    node_id: rt.state.node_id,
    timedOut: reason === 'timeout',
    reason,
  });
}

function recordHistory(
  rt: HouseRuntime,
  node: HouseFlowNode,
  seq: number,
  extra: { source?: 'enter' | 'auto_activity' | 'return'; edgeId?: string; returnedTo?: string } = {},
): void {
  const source = extra.source ?? 'enter';
  const last = rt.history[rt.history.length - 1];
  if (source === 'enter' && last && last.node_id === node.id && last.seq === seq && last.source !== 'auto_activity') return;
  const entry: HouseNodeHistoryEntry = {
    seq,
    node_id: node.id,
    node_label: node.label,
    node_role: node.role,
    at: now(),
    source,
  };
  if (extra.edgeId) entry.edgeId = extra.edgeId;
  if (extra.returnedTo) entry.returnedTo = extra.returnedTo;
  rt.history.push(entry);
  if (rt.history.length > HISTORY_LIMIT) rt.history = rt.history.slice(-HISTORY_LIMIT);
}

/* ------------------------------------------------------------------ 气泡 */

function normalizeBubbleText(raw: string, maxChars: number): string {
  const firstLine = raw.split(/\r?\n/).find((line) => line.trim()) ?? '';
  let text = firstLine
    .replace(/^[\s*#>`~\-]+/, '')
    .replace(/^["'“”‘’「」『』《》]+/, '')
    .replace(/["'“”‘’「」『』《》]+$/, '')
    .replace(/[*_`~]/g, '')
    .trim();
  text = text.replace(/\s+/g, ' ');
  return Array.from(text).slice(0, maxChars).join('');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** 离线 / 模型失败时的兜底气泡：node.prompt → 角色通用句 → node.label */
function fallbackBubblePool(node: HouseFlowNode): string[] {
  const roleLines: Record<HouseNodeRole, string> = {
    wait: '发会儿呆…',
    phone: '看看手机…',
    both: '手头这点活…',
    action: '动一下…',
    transition: '换个地方…',
  };
  const pool: string[] = [];
  const push = (value?: string) => {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (text && !pool.includes(text)) pool.push(text);
  };
  push(node.prompt);
  push(roleLines[node.role]);
  push(node.label);
  push(`${node.label}……`);
  return pool;
}

/**
 * 识别「模型没写成气泡、返回了模板/自我介绍」的情况：
 * 离线 mock、被代理网关注入的说明文案、以及回答里带「演示/接入模型」等套话，
 * 都视为生成失败，回落到节点文案，避免壁纸页出现一句像系统提示的气泡。
 */
const CANNED_BUBBLE_RE = /(演示引擎|离线演示|你刚才说的是|当前运行在|接入模型|星巢\s*StarNest|我是.{0,6}在线)/;

function isCannedBubble(text: string): boolean {
  return Boolean(text) && CANNED_BUBBLE_RE.test(text);
}

function pickUniqueBubble(rt: HouseRuntime, generated: string, node: HouseFlowNode): string {
  const clean = normalizeBubbleText(generated, 12);
  if (clean && !isCannedBubble(clean) && !rt.recentBubbles.includes(clean)) return clean;
  for (const candidate of fallbackBubblePool(node)) {
    const text = normalizeBubbleText(candidate, 40);
    if (text && !rt.recentBubbles.includes(text)) return text;
  }
  return normalizeBubbleText(fallbackBubblePool(node).pop() ?? node.label, 40) || '……';
}

function rememberBubble(rt: HouseRuntime, text: string): void {
  rt.recentBubbles.push(text);
  if (rt.recentBubbles.length > RECENT_BUBBLES) rt.recentBubbles = rt.recentBubbles.slice(-RECENT_BUBBLES);
}

function resolveChatTarget(): { provider: ProviderConfig; model: string } | null {
  try {
    const settings = getSettings();
    const providers = listProviders();
    const chatKinds = new Set(['mock', 'openai', 'anthropic', 'gemini', 'ollama']);
    const pickModel = (provider: ProviderConfig, preferred?: string): string => {
      const models = provider.models ?? [];
      if (preferred && models.some((model) => model.id === preferred)) return preferred;
      const chat = models.find((model) => model.capabilities?.includes('chat')) ?? models[0];
      return chat?.id ?? '';
    };
    if (settings.defaultChatProviderId) {
      const provider = providers.find((item) => item.id === settings.defaultChatProviderId && item.enabled);
      if (provider) {
        const model = pickModel(provider, settings.defaultChatModel);
        if (model) return { provider, model };
      }
    }
    for (const provider of providers) {
      if (!provider.enabled || !chatKinds.has(provider.kind)) continue;
      const model = pickModel(provider);
      if (model) return { provider, model };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 进入节点后异步生成一句气泡（失败则回落节点文案），并广播。
 * 语气人格优先用主题 meta.charId 对应的住客。
 */
async function generateBubble(
  rt: HouseRuntime,
  node: HouseFlowNode,
  token: number,
  personaId?: string,
): Promise<void> {
  const chat = resolveChatTarget();
  if (!chat) {
    applyBubble(rt, node, token, '');
    return;
  }
  const charId = personaId || rt.theme.meta.charId;
  const roommate = charId ? ROOMMATE_BY_ID.get(charId) : undefined;
  const styleList = ['写正在做的小动作', '写当下的心情', '写一句小声吐槽', '写一句期待或打算', '写一句对主人的招呼'];
  const style = styleList[Math.floor(Math.random() * styleList.length)];
  const recent = rt.recentBubbles.slice(-RECENT_BUBBLES);
  const ask = [
    `当前动作：${node.label}`,
    node.prompt ? `动作说明：${node.prompt}` : '',
    `这次请${style}。用第一人称，不超过 12 个字，口语化。`,
    recent.length ? `不要和下面这些已用过的句子重复或近似：\n${recent.map((text) => `- ${text}`).join('\n')}` : '',
    '只输出这一句话。',
  ]
    .filter(Boolean)
    .join('\n');
  const system = `你在扮演桌面壁纸里的小角色${roommate ? `「${roommate.name}」` : ''}。用第一人称，像在自言自语，不超过 12 个字。只输出一句中文气泡，不要引号、不要解释。`;
  try {
    const result = await withTimeout(
      complete(
        chat.provider,
        chat.model,
        [
          { role: 'system', content: system },
          { role: 'user', content: ask },
        ],
        {
          temperature: 0.9,
          maxTokens: 48,
          personaId: roommate?.id ?? charId,
          signal: AbortSignal.timeout(BUBBLE_TIMEOUT_MS),
        },
      ),
      BUBBLE_TIMEOUT_MS,
      null,
    );
    applyBubble(rt, node, token, result?.text ?? '');
  } catch {
    applyBubble(rt, node, token, '');
  }
}

function applyBubble(rt: HouseRuntime, node: HouseFlowNode, token: number, generated: string): void {
  if (!runtime || token !== rt.bubbleToken) return;
  if (rt.state.node_id !== node.id) return;
  const text = pickUniqueBubble(rt, generated, node);
  rememberBubble(rt, text);
  const until = now() + BUBBLE_TTL_MS;
  rt.state = { ...rt.state, bubble: text, bubble_until: until, seq: rt.state.seq + 1, updatedAt: now() };
  persist(rt);
  broadcastState(rt);
}

function scheduleBubble(rt: HouseRuntime, node: HouseFlowNode, personaId?: string): void {
  const token = rt.bubbleToken;
  void generateBubble(rt, node, token, personaId);
}

/* ------------------------------------------------------------------ 节点调度（fish-house flow_goto / _schedule_idle） */

/**
 * 非循环 / phone 节点（或有走动路径时）挂「播一轮后推进」定时器。
 * 说明：phone 角色即使 loop=true 也只播一轮，然后按出边继续（fish-house 同款）。
 */
function scheduleAdvance(rt: HouseRuntime, node: HouseFlowNode, delayMs: number, via: HouseAdvanceResult['via']): void {
  clearAdvanceTimer(rt);
  const enteredId = node.id;
  const nodeToken = rt.nodeToken;
  rt.advanceTimer = setTimeout(() => {
    rt.advanceTimer = null;
    if (!runtime || rt !== runtime) return;
    if (rt.state.node_id !== enteredId) return;
    if (nodeToken !== rt.nodeToken) return;
    void advanceAfter(rt, { via }).catch(() => undefined);
  }, Math.max(50, delayMs));
  rt.advanceTimer.unref?.();
}

/** both 循环节点：空闲 60s 自动走下一步（新消息 / 进入节点会重置） */
function scheduleIdle(rt: HouseRuntime, node: HouseFlowNode): void {
  clearIdleTimer(rt);
  const enteredId = node.id;
  const nodeToken = rt.nodeToken;
  const timeout = Math.max(50, idleTimeoutMs());
  rt.idleDeadline = now() + timeout;
  rt.idleTimer = setTimeout(() => {
    rt.idleTimer = null;
    rt.idleDeadline = 0;
    if (!runtime || rt !== runtime) return;
    if (rt.state.node_id !== enteredId) return;
    if (nodeToken !== rt.nodeToken) return;
    void advanceAfter(rt, { via: 'idle' }).catch(() => undefined);
  }, timeout);
  rt.idleTimer.unref?.();
}

/** 进入节点后按 fish-house flow_goto 的规则挂定时器 */
function scheduleForNode(rt: HouseRuntime, node: HouseFlowNode): void {
  clearNodeTimers(rt);
  if (rt.walkPath.length) {
    // 走动中：中间经过的每个节点都播一轮就走下一跳
    scheduleAdvance(rt, node, nodeDuration(rt.theme, node) * 1000 + WALK_MARGIN_MS, 'walk');
    return;
  }
  if (!node.loop || node.role === 'phone') {
    scheduleAdvance(rt, node, advanceDelayMs(rt.theme, node), 'timer');
    return;
  }
  if (node.role === 'both') {
    scheduleIdle(rt, node);
    return;
  }
  // wait：只等事件，不自走
}

/**
 * 记下「等循环衔接点再切到 target」：先清掉本节点的自动推进，等 loop_end；
 * 前端一直不回报时按「一轮 + 1s」兜底切换，避免死等。
 */
function awaitLoopSeam(rt: HouseRuntime, target: string, via: HouseAdvanceResult['via']): void {
  clearScheduling(rt);
  rt.loopEndAwait = true;
  rt.pendingTarget = target;
  const enteredId = rt.state.node_id;
  const node = findNode(rt.theme, enteredId);
  const delay = (node ? nodeDuration(rt.theme, node) * 1000 : FALLBACK_DURATION_S * 1000) + SEAM_FALLBACK_EXTRA_MS;
  rt.switchTimer = setTimeout(() => {
    rt.switchTimer = null;
    if (!runtime || rt !== runtime) return;
    if (!rt.loopEndAwait || rt.pendingTarget !== target) return;
    if (rt.state.node_id !== enteredId) return;
    rt.loopEndAwait = false;
    rt.pendingTarget = null;
    enterNode(rt, target, { via });
  }, Math.max(100, delay));
  rt.switchTimer.unref?.();
}

/** 当前节点不是循环节点（或 phone）时，播完一轮直接切到 target */
function scheduleImmediateSwitch(rt: HouseRuntime, target: string, via: HouseAdvanceResult['via']): void {
  clearScheduling(rt);
  rt.loopEndAwait = false;
  rt.pendingTarget = target;
  const enteredId = rt.state.node_id;
  const node = findNode(rt.theme, enteredId);
  const delay = (node ? nodeDuration(rt.theme, node) * 1000 : 0) + WALK_MARGIN_MS;
  rt.switchTimer = setTimeout(() => {
    rt.switchTimer = null;
    if (!runtime || rt !== runtime) return;
    if (rt.pendingTarget !== target) return;
    if (rt.state.node_id !== enteredId) return;
    rt.pendingTarget = null;
    enterNode(rt, target, { via });
  }, Math.max(50, delay));
  rt.switchTimer.unref?.();
}

/**
 * 切到目标节点（fish-house goto_after_loop）：
 *  - 当前是「非 phone 的循环节点」→ 记下目标，等循环衔接点 loop_end 再切；
 *  - 其他（一次性 / phone）→ 播完当前这轮后直接切。
 */
function switchTo(
  rt: HouseRuntime,
  target: string,
  via: HouseAdvanceResult['via'],
): { pending: boolean } {
  const current = findNode(rt.theme, rt.state.node_id);
  if (current && current.loop && current.role !== 'phone') {
    awaitLoopSeam(rt, target, via);
    return { pending: true };
  }
  scheduleImmediateSwitch(rt, target, via);
  return { pending: false };
}

/* ------------------------------------------------------------------ 进入节点 / 推进 */

function enterNode(
  rt: HouseRuntime,
  nodeId: string,
  opts: { via?: HouseAdvanceResult['via']; bubbleText?: string; personaId?: string } = {},
): HouseLiveState {
  const node = findNode(rt.theme, nodeId);
  if (!node) throw new HouseError('节点不存在', 404);
  clearScheduling(rt);
  rt.loopEndAwait = false;
  rt.pendingTarget = null;
  rt.bubbleToken += 1;
  rt.nodeToken += 1;
  const bubbleText = String(opts.bubbleText ?? '').trim();
  const personaId = opts.personaId || undefined;
  rt.state = composeState(rt.themeId, rt.theme, node, {
    seq: rt.state.seq + 1,
    bubble: bubbleText,
    bubbleUntil: bubbleText ? now() + BUBBLE_TTL_MS : 0,
    personaId,
  });
  persist(rt);
  broadcastState(rt);
  settleWaiter(rt, node.id);
  const returnedTo = rt.returnTo && rt.returnTo === node.id ? rt.returnTo : null;
  if (returnedTo) {
    recordHistory(rt, node, rt.state.seq, { source: 'return', returnedTo });
    rt.returnTo = null;
  } else {
    recordHistory(rt, node, rt.state.seq);
  }
  scheduleBubble(rt, node, personaId);
  scheduleForNode(rt, node);
  return rt.state;
}

/** 反向 BFS：最近的 wait 节点（回退用） */
function nearestWaitNode(theme: HouseTheme, fromId: string): string | null {
  const incoming = new Map<string, string[]>();
  for (const edge of theme.config.flow.edges) {
    const list = incoming.get(edge.to) ?? [];
    list.push(edge.from);
    incoming.set(edge.to, list);
  }
  const seen = new Set<string>([fromId]);
  const queue: string[] = [fromId];
  while (queue.length) {
    const current = queue.shift()!;
    for (const previous of incoming.get(current) ?? []) {
      if (seen.has(previous)) continue;
      seen.add(previous);
      const node = findNode(theme, previous);
      if (node && node.role === 'wait') return node.id;
      queue.push(previous);
    }
  }
  return null;
}

/** 从 node 出发沿边找第一个满足条件的最短路径（含终点） */
function shortestPathTo(theme: HouseTheme, fromId: string, isGoal: (node: HouseFlowNode) => boolean): string[] | null {
  const start = findNode(theme, fromId);
  if (start && isGoal(start)) return [fromId];
  const previous = new Map<string, string>();
  const seen = new Set<string>([fromId]);
  const queue: string[] = [fromId];
  while (queue.length) {
    const current = queue.shift()!;
    for (const edge of outgoingEdges(theme, current)) {
      if (seen.has(edge.to)) continue;
      seen.add(edge.to);
      previous.set(edge.to, current);
      const node = findNode(theme, edge.to);
      if (node && isGoal(node)) {
        const path = [edge.to];
        let cursor = current;
        while (cursor !== fromId) {
          path.unshift(cursor);
          const next = previous.get(cursor);
          if (next == null) return null;
          cursor = next;
        }
        path.unshift(fromId);
        return path;
      }
      queue.push(edge.to);
    }
  }
  return null;
}

function parseEdgeChoice(text: string, edges: HouseFlowEdge[]): HouseFlowEdge | null {
  const clean = String(text ?? '')
    .trim()
    .replace(/^[`'"“”‘’\s]+|[`'"“”‘’\s。.!！,，]+$/g, '')
    .split(/\r?\n/)[0]
    .trim();
  if (!clean) return null;
  const exact = edges.find((edge) => edge.id === clean);
  if (exact) return exact;
  if (clean.length <= 40) return edges.find((edge) => clean.includes(edge.id)) ?? null;
  return null;
}

/** 多出边时让模型选一条；2s 超时或失败回落第一条 */
async function chooseEdge(theme: HouseTheme, node: HouseFlowNode, edges: HouseFlowEdge[]): Promise<HouseFlowEdge> {
  if (edges.length <= 1) return edges[0];
  const chat = resolveChatTarget();
  if (!chat) return edges[0];
  const lines = edges
    .map((edge) => {
      const target = findNode(theme, edge.to);
      const label = edge.label || target?.label || edge.to;
      return `- ${edge.id}：${label}`;
    })
    .join('\n');
  const prompt = [
    `当前节点：${node.label}（角色 ${node.role}）`,
    node.prompt ? `节点说明：${node.prompt}` : '',
    '可选去路：',
    lines,
    '只回复一个边 id，不要解释。',
  ]
    .filter(Boolean)
    .join('\n');
  const result = await withTimeout(
    complete(
      chat.provider,
      chat.model,
      [
        { role: 'system', content: '你是桌面小屋的状态机调度器，只输出给定的边 id，不要任何解释。' },
        { role: 'user', content: prompt },
      ],
      { temperature: 0.2, maxTokens: 24, signal: AbortSignal.timeout(EDGE_CHOICE_TIMEOUT_MS) },
    ),
    EDGE_CHOICE_TIMEOUT_MS,
    null,
  );
  if (!result?.text) return edges[0];
  return parseEdgeChoice(result.text, edges) ?? edges[0];
}

function isReplyNode(node: HouseFlowNode): boolean {
  return node.role === 'phone' || node.role === 'both';
}

/** 定时器 / 空闲触发：按「走动路径 → 回场 → 出边」推进（fish-house `_flow_advance_after`） */
async function advanceAfter(rt: HouseRuntime, opts: { via: HouseAdvanceResult['via'] }): Promise<HouseAdvanceResult> {
  const currentId = rt.state.node_id;
  const node = findNode(rt.theme, currentId);
  if (!node) return { advanced: false, node_id: currentId, via: opts.via };
  // 聊天联动：按走动路径走下一跳
  if (rt.walkPath.length) {
    const next = rt.walkPath.shift()!;
    enterNode(rt, next, { via: opts.via });
    return { advanced: true, node_id: next, via: opts.via };
  }
  // _return_to：回完消息后按出边走回来源节点（有路径才回，没有就清掉标记按普通出边走）
  if (rt.returnTo && rt.returnTo !== currentId && isReplyNode(node)) {
    const target = rt.returnTo;
    const path = shortestPathTo(rt.theme, currentId, (item) => item.id === target);
    if (path && path.length >= 2) {
      const hops = path.slice(1);
      rt.walkPath = hops.slice(1);
      enterNode(rt, hops[0], { via: 'return' });
      return { advanced: true, node_id: hops[0], via: 'return' };
    }
    rt.returnTo = null;
  }
  const edges = outgoingEdges(rt.theme, currentId);
  if (!edges.length) {
    const fallback = nearestWaitNode(rt.theme, currentId);
    if (fallback && fallback !== currentId) {
      enterNode(rt, fallback, { via: 'fallback' });
      return { advanced: true, node_id: fallback, via: 'fallback' };
    }
    return { advanced: false, node_id: currentId, via: 'fallback' };
  }
  if (edges.length === 1) {
    enterNode(rt, edges[0].to, { via: opts.via });
    return { advanced: true, edgeId: edges[0].id, node_id: edges[0].to, via: opts.via };
  }
  const chosen = await chooseEdge(rt.theme, node, edges);
  if (rt.state.node_id !== currentId) {
    // 模型思考期间节点已经被别的路径推进了，丢弃这次结果
    return { advanced: false, node_id: rt.state.node_id, via: opts.via };
  }
  enterNode(rt, chosen.to, { via: opts.via });
  return { advanced: true, edgeId: chosen.id, node_id: chosen.to, via: opts.via };
}

/**
 * 消费一次 loop_end：只有「正在等待切换目标」才生效（fish-house note_loop_end）。
 * @returns advanced=false + ignored=true 表示这次回报被忽略（没有待切目标 / 节点不匹配）
 */
function consumeLoopEnd(rt: HouseRuntime): { advanced: boolean; ignored: boolean; node_id: string } {
  if (!rt.loopEndAwait) {
    return { advanced: false, ignored: true, node_id: rt.state.node_id };
  }
  const target = rt.pendingTarget ?? (rt.walkPath.length ? rt.walkPath.shift()! : null);
  rt.loopEndAwait = false;
  rt.pendingTarget = null;
  clearSwitchTimer(rt);
  if (!target) return { advanced: false, ignored: true, node_id: rt.state.node_id };
  enterNode(rt, target, { via: 'loop_end' });
  return { advanced: true, ignored: false, node_id: target };
}

/* ------------------------------------------------------------------ 引擎生命周期 */

function createRuntime(themeId: string, theme: HouseTheme): HouseRuntime {
  const rt: HouseRuntime = {
    themeId,
    theme,
    state: {} as HouseLiveState,
    clients: new Set(),
    advanceTimer: null,
    idleTimer: null,
    idleDeadline: 0,
    switchTimer: null,
    autoActivityTimer: null,
    autoActivityNextAt: 0,
    autoActivityLastAt: 0,
    autoActivityCount: 0,
    autoActivityLastEdgeId: '',
    lastInteractionAt: now(),
    bubbleToken: 0,
    nodeToken: 0,
    pendingTarget: null,
    loopEndAwait: false,
    walkPath: [],
    returnTo: null,
    waiter: null,
    recentBubbles: [],
    lastPlaying: null,
    sseId: 0,
    history: [],
  };
  const start = startNodeOf(theme);
  if (!start) throw new HouseError('主题里没有可用节点', 500);
  const saved = kvGet<Partial<HouseLiveState>>(KV_STATE);
  if (saved && saved.themeId === themeId) {
    const node = typeof saved.node_id === 'string' ? findNode(theme, saved.node_id) : null;
    if (node) {
      const bubbleAlive = Number(saved.bubble_until ?? 0) > now();
      rt.state = composeState(themeId, theme, node, {
        seq: Math.max(1, Number(saved.seq) || 1),
        bubble: bubbleAlive ? String(saved.bubble ?? '') : '',
        bubbleUntil: bubbleAlive ? Number(saved.bubble_until) : 0,
      });
      persist(rt);
      recordHistory(rt, node, rt.state.seq);
      if (!bubbleAlive) scheduleBubble(rt, node);
      scheduleForNode(rt, node);
      touchInteraction(rt);
      return rt;
    }
  }
  rt.state = composeState(themeId, theme, start, { seq: 1, bubble: '', bubbleUntil: 0 });
  persist(rt);
  recordHistory(rt, start, rt.state.seq);
  scheduleBubble(rt, start);
  scheduleForNode(rt, start);
  touchInteraction(rt);
  return rt;
}

function pickInitialThemeId(): string {
  const stored = kvGet<string>(KV_ACTIVE);
  if (typeof stored === 'string' && themeExists(stored)) return stored;
  if (themeExists('default')) return 'default';
  const first = listThemes()[0];
  if (first) return first.id;
  throw new HouseError('还没有可用的小屋主题', 500);
}

/** 幂等初始化：播种主题、恢复激活主题与上次状态 */
export function ensureHouseEngine(): HouseRuntime {
  ensureHouseStore();
  if (runtime) return runtime;
  const themeId = pickInitialThemeId();
  let theme: HouseTheme;
  try {
    theme = readThemeStored(themeId);
  } catch {
    theme = readThemeStored('default');
  }
  runtime = createRuntime(themeId, theme);
  kvSet(KV_ACTIVE, themeId);
  return runtime;
}

/* ==========================================================================
 *  对外 API（route 层调用）
 * ========================================================================== */

export function getLiveConfig(): HouseLiveConfig {
  return liveConfigOf(ensureHouseEngine());
}

export function getLiveState(): HouseLiveState {
  return ensureHouseEngine().state;
}

export function getActiveThemeId(): string {
  return ensureHouseEngine().themeId;
}

/** GET /api/house/settings：自动 idle 设置（环境变量 > kv > 默认关闭） */
export function getHouseSettings(): HouseSettings {
  const situation = autoActivitySituation();
  return {
    autoActivityMs: situation.kvMs,
    effectiveMs: situation.effectiveMs,
    enabled: situation.effectiveMs > 0,
    source: situation.source,
    envMs: situation.envMs,
    updatedAt: situation.updatedAt,
    presets: AUTO_ACTIVITY_TIER_MINUTES.map((minutes) => ({
      minutes,
      ms: minutes * 60_000,
      label: minutes === 0 ? '关闭' : `${minutes} 分钟`,
    })),
  };
}

/**
 * PATCH /api/house/settings：只允许设置页的 0/5/15/30 分钟档（或 null 清除 kv 继承默认）。
 * 写入后立即重排自动 idle 计时（热生效）。
 */
export function patchHouseSettings(body: HouseSettingsPatch): HouseSettings {
  if (!body || typeof body !== 'object') throw new HouseError('请求体必须是 JSON 对象', 400);
  if (!('autoActivityMs' in body)) {
    throw new HouseError('缺少 autoActivityMs（可选 0 / 300000 / 900000 / 1800000，或 null）', 400);
  }
  const value = body.autoActivityMs;
  if (value === null) {
    kvDelete(KV_AUTO_ACTIVITY);
  } else if (typeof value === 'number' && AUTO_ACTIVITY_ALLOWED_MS.has(value)) {
    kvSet(KV_AUTO_ACTIVITY, value);
  } else {
    throw new HouseError('autoActivityMs 只支持 0 / 300000 / 900000 / 1800000（对应 0/5/15/30 分钟档）或 null', 400);
  }
  const rt = ensureHouseEngine();
  touchInteraction(rt); // 立即按新间隔重排自动 idle
  return getHouseSettings();
}

/** 设置变更后热生效（PATCH 已内置；单独导出便于测试或其它模块调用） */
export function applyAutoActivitySetting(): HouseSettings {
  const rt = ensureHouseEngine();
  touchInteraction(rt);
  return getHouseSettings();
}

/** 主题 / 节点 / 运行时 / 最近 20 次节点历史（诊断用） */
export function getHouseStats(opts: { historyLimit?: number; historyOffset?: number } = {}): HouseStats {
  const rt = ensureHouseEngine();
  const summaries = listThemes();
  const theme = rt.theme;
  const nodes = theme.config.flow.nodes;
  const edges = theme.config.flow.edges;
  const kind: 'video' | 'sprite' =
    theme.meta.kind === 'sprite' || theme.meta.kind === 'video'
      ? theme.meta.kind
      : nodes.some((node) => node.material?.type === 'sprite')
        ? 'sprite'
        : 'video';
  const autoInterval = autoActivityIntervalMs();
  const autoActivity: HouseAutoActivityState = {
    enabled: autoInterval > 0,
    intervalMs: autoInterval,
    lastAt: rt.autoActivityLastAt,
    nextAt: rt.autoActivityNextAt,
    nextAtIso: rt.autoActivityNextAt > 0 ? new Date(rt.autoActivityNextAt).toISOString() : null,
    count: rt.autoActivityCount,
  };
  if (rt.autoActivityLastEdgeId) autoActivity.lastEdgeId = rt.autoActivityLastEdgeId;
  // 历史分页：offset 从最新往回跳过，返回页内仍按时间正序（最后一条=最新）
  const historyTotal = rt.history.length;
  const historyLimit = Math.min(100, Math.max(1, Math.floor(opts.historyLimit ?? HISTORY_LIMIT)));
  const historyOffset = Math.max(0, Math.floor(opts.historyOffset ?? 0));
  const historyEnd = Math.max(0, historyTotal - historyOffset);
  const historyStart = Math.max(0, historyEnd - historyLimit);
  const history = rt.history.slice(historyStart, historyEnd);
  const stats: HouseStats = {
    generatedAt: now(),
    themes: {
      total: summaries.length,
      builtin: summaries.filter((item) => item.builtin).length,
      sprite: summaries.filter((item) => item.kind === 'sprite').length,
      video: summaries.filter((item) => item.kind === 'video').length,
      nodeTotal: summaries.reduce((sum, item) => sum + item.nodeCount, 0),
    },
    active: {
      themeId: rt.themeId,
      themeName: theme.meta.name,
      nodeCount: nodes.length,
      edgeCount: edges.length,
      kind,
    },
    runtime: {
      node_id: rt.state.node_id,
      node_label: rt.state.node_label,
      node_role: rt.state.node_role,
      node_loop: rt.state.node_loop,
      seq: rt.state.seq,
      bubble: rt.state.bubble,
      bubble_until: rt.state.bubble_until,
      updatedAt: rt.state.updatedAt,
      clients: rt.clients.size,
      pendingTarget: rt.pendingTarget,
      loopEndAwait: rt.loopEndAwait,
      walkPath: [...rt.walkPath],
      scheduledAdvance: Boolean(rt.advanceTimer || rt.idleTimer || rt.switchTimer),
      idleDeadline: rt.idleDeadline,
      returnTo: rt.returnTo,
      autoActivity,
    },
    cache: getThemeCacheStats(),
    history,
    historyTotal,
    historyLimit,
    historyOffset,
  };
  if (theme.meta.charId) stats.active.charId = theme.meta.charId;
  if (rt.lastPlaying) stats.runtime.lastPlaying = { ...rt.lastPlaying };
  return stats;
}

/** 订阅实时状态：立刻推当前 state + config，之后每次变化推送；返回退订函数 */
export function subscribeLive(write: (chunk: string) => void, close: () => void): () => void {
  const rt = ensureHouseEngine();
  let client: HouseSseClient;
  const heartbeat = setInterval(() => {
    try {
      write(': keep-alive\n\n');
    } catch {
      removeClient(rt, client);
    }
  }, 15_000);
  heartbeat.unref?.();
  client = {
    id: (rt.sseId += 1),
    write,
    heartbeat,
    close,
  };
  rt.clients.add(client);
  // 新客户端先补齐当前状态与配置（顺序：state → config）
  try {
    write(`data: ${JSON.stringify({ type: 'state', state: rt.state })}\n\n`);
    write(`data: ${JSON.stringify({ type: 'config', config: liveConfigOf(rt) })}\n\n`);
  } catch {
    removeClient(rt, client);
  }
  return () => removeClient(rt, client);
}

/** 激活主题：设 kv、重置到起点节点、广播 config+state */
export function activateTheme(id: string): { config: HouseLiveConfig; state: HouseLiveState } {
  assertThemeId(id);
  if (!themeExists(id)) throw new HouseError('主题不存在', 404);
  const rt = ensureHouseEngine();
  // 激活时强制刷新主题缓存，保证外部脚本刚改过的 theme.json 立刻生效
  invalidateThemeCache(id);
  const theme = readThemeStored(id);
  const start = startNodeOf(theme);
  if (!start) throw new HouseError('主题里没有可用节点', 400);
  clearScheduling(rt);
  failWaiter(rt, 'superseded');
  rt.walkPath = [];
  rt.returnTo = null;
  rt.loopEndAwait = false;
  rt.pendingTarget = null;
  rt.bubbleToken += 1;
  rt.themeId = id;
  rt.theme = theme;
  kvSet(KV_ACTIVE, id);
  enterNode(rt, start.id, { via: 'manual' });
  touchInteraction(rt);
  broadcastConfig(rt);
  return { config: liveConfigOf(rt), state: rt.state };
}

/** 画布保存后同步运行中的主题（当前节点被删则回退到起点） */
export function onThemeSaved(id: string): void {
  const rt = ensureHouseEngine();
  if (id !== rt.themeId) return;
  let theme: HouseTheme;
  try {
    theme = readThemeStored(id);
  } catch {
    return;
  }
  rt.theme = theme;
  const node = findNode(theme, rt.state.node_id);
  if (node) {
    clearScheduling(rt);
    rt.walkPath = [];
    rt.returnTo = null;
    rt.loopEndAwait = false;
    rt.pendingTarget = null;
    rt.bubbleToken += 1;
    rt.state = composeState(rt.themeId, theme, node, {
      seq: rt.state.seq + 1,
      bubble: rt.state.bubble,
      bubbleUntil: rt.state.bubble_until,
      personaId: rt.state.character?.personaId,
    });
    persist(rt);
    broadcastState(rt);
    broadcastConfig(rt);
    scheduleForNode(rt, node);
    touchInteraction(rt);
    return;
  }
  const start = startNodeOf(theme);
  if (start) enterNode(rt, start.id, { via: 'manual' });
  touchInteraction(rt);
  broadcastConfig(rt);
}

/** 前端回报：playing 仅记录；loop_end 只在等待切换目标时消费 */
export async function reportLive(body: HouseReportBody): Promise<{
  ok: true;
  advanced: boolean;
  ignored?: boolean;
  edgeId?: string;
  state: HouseLiveState;
}> {
  const rt = ensureHouseEngine();
  const type = body?.type;
  if (type === 'playing') {
    if (body.node_id) rt.lastPlaying = { node_id: String(body.node_id), at: now() };
    return { ok: true, advanced: false, state: rt.state };
  }
  if (type !== 'loop_end') throw new HouseError('type 只能是 playing 或 loop_end', 400);
  const reported = String(body.node_id ?? '').trim();
  if (reported && reported !== rt.state.node_id) {
    return { ok: true, advanced: false, ignored: true, state: rt.state };
  }
  const result = consumeLoopEnd(rt);
  return { ok: true, advanced: result.advanced, ignored: result.ignored, state: rt.state };
}

/** 事件：activity（模型选路）/ goto（直接跳）/ user_message（聊天联动） */
export async function fireLiveEvent(body: HouseEventBody): Promise<{
  ok: true;
  accepted: boolean;
  advanced?: boolean;
  pending?: boolean;
  edgeId?: string;
  state: HouseLiveState;
}> {
  const rt = ensureHouseEngine();
  switch (body?.type) {
    case 'goto': {
      const target = String(body.targetNodeId ?? '').trim();
      if (!target) throw new HouseError('goto 需要 targetNodeId', 400);
      if (!findNode(rt.theme, target)) throw new HouseError('目标节点不存在', 404);
      failWaiter(rt, 'superseded');
      rt.walkPath = [];
      rt.returnTo = null;
      clearScheduling(rt);
      rt.loopEndAwait = false;
      rt.pendingTarget = null;
      enterNode(rt, target, { via: 'goto' });
      touchInteraction(rt);
      return { ok: true, accepted: true, advanced: true, state: rt.state };
    }
    case 'activity': {
      const currentId = rt.state.node_id;
      const node = findNode(rt.theme, currentId);
      if (!node) throw new HouseError('当前节点不存在', 404);
      const edges = outgoingEdges(rt.theme, currentId);
      if (!edges.length) {
        touchInteraction(rt);
        return { ok: true, accepted: true, advanced: false, state: rt.state };
      }
      const chosen = edges.length > 1 ? await chooseEdge(rt.theme, node, edges) : edges[0];
      if (rt.state.node_id !== currentId) {
        return { ok: true, accepted: true, advanced: false, edgeId: chosen.id, state: rt.state };
      }
      failWaiter(rt, 'superseded');
      const { pending } = switchTo(rt, chosen.to, 'activity');
      touchInteraction(rt);
      return { ok: true, accepted: true, advanced: !pending, pending, edgeId: chosen.id, state: rt.state };
    }
    case 'user_message': {
      // 聊天联动：不阻塞 HTTP，交给 notifyUserMessage 的 Promise
      void notifyUserMessage(body.personaId).catch(() => undefined);
      return { ok: true, accepted: true, state: rt.state };
    }
    default:
      throw new HouseError('type 只能是 user_message / activity / goto', 400);
  }
}

/** 手动设置 / 清空气泡 */
export function setManualBubble(body: HouseBubbleBody): HouseLiveState {
  const rt = ensureHouseEngine();
  const nodeId = String(body?.nodeId ?? '').trim();
  if (nodeId) {
    if (!findNode(rt.theme, nodeId)) throw new HouseError('节点不存在', 404);
    if (nodeId !== rt.state.node_id) throw new HouseError('当前不在该节点上', 409);
  }
  rt.bubbleToken += 1;
  const text = normalizeBubbleText(String(body?.text ?? ''), 40);
  rt.state = {
    ...rt.state,
    bubble: text,
    bubble_until: text ? now() + BUBBLE_TTL_MS : 0,
    seq: rt.state.seq + 1,
    updatedAt: now(),
  };
  persist(rt);
  broadcastState(rt);
  touchInteraction(rt);
  return rt.state;
}

/**
 * 聊天联动入口（chat.ts 已接线）：
 *  - 仅当 personaId 与当前主题 `meta.charId` 完全一致时才走动，否则立即 resolve(false)，
 *    避免「和深雪聊天却让云岚的小屋走动」；
 *  - 从当前节点沿边 BFS 到最近 phone/both：当前是循环节点时先等本轮循环衔接点再切，
 *    之后逐节点走过去；到达 resolve(true)，超时 resolve(timedOut)。
 */
export function notifyUserMessage(personaId?: string): Promise<HouseArrivalResult> {
  let rt: HouseRuntime;
  try {
    rt = ensureHouseEngine();
  } catch {
    return Promise.resolve({ arrived: false, node_id: '', timedOut: false, reason: 'no_engine' });
  }
  touchInteraction(rt);
  const currentId = rt.state.node_id;
  const persona = String(personaId ?? '').trim();
  const themeCharId = String(rt.theme.meta.charId ?? '').trim();
  if (!themeCharId || !persona || themeCharId !== persona) {
    return Promise.resolve({
      arrived: false,
      node_id: currentId,
      timedOut: false,
      reason: 'persona_mismatch',
    });
  }
  const currentNode = findNode(rt.theme, currentId);
  if (!currentNode) return Promise.resolve({ arrived: false, node_id: currentId, timedOut: false, reason: 'no_reply_node' });
  if (isReplyNode(currentNode)) {
    enterNode(rt, currentId, { via: 'user_message', personaId: persona });
    return Promise.resolve({ arrived: true, node_id: currentId, timedOut: false, reason: 'already_reply' });
  }
  const path = shortestPathTo(rt.theme, currentId, isReplyNode);
  if (!path || path.length < 2) {
    return Promise.resolve({ arrived: false, node_id: currentId, timedOut: false, reason: 'no_reply_node' });
  }
  // _return_to：记住来源节点，回完消息后按出边走回这里
  rt.returnTo = currentId;
  // 只会有一次未完成的等待：旧等待者直接判被替代
  failWaiter(rt, 'superseded');
  const targetId = path[path.length - 1];
  const hops = path.slice(1);
  const firstHop = hops[0];
  return new Promise<HouseArrivalResult>((resolve) => {
    const timer = setTimeout(() => {
      if (rt.waiter?.targetId !== targetId) return;
      failWaiter(rt, 'timeout');
    }, messageTimeoutMs());
    timer.unref?.();
    rt.waiter = { targetId, resolve, timer, personaId: persona };
    rt.walkPath = hops.slice(1);
    if (currentNode.loop && currentNode.role !== 'phone') {
      // 循环节点：等本轮播到首尾衔接点，再由 loop_end 切到第一跳
      awaitLoopSeam(rt, firstHop, 'user_message');
    } else {
      // 一次性 / phone 节点：播完当前这轮就切
      scheduleImmediateSwitch(rt, firstHop, 'user_message');
    }
  });
}

/* ------------------------------------------------------------------ 调试辅助 */

/** 供测试 / 直播页调试：当前是否还有未完成的自动推进 */
export function hasPendingAdvance(): boolean {
  const rt = ensureHouseEngine();
  return Boolean(rt.advanceTimer || rt.idleTimer || rt.switchTimer || rt.loopEndAwait);
}

/** 供测试：等待若干毫秒（不引入额外依赖） */
export function waitMs(ms: number): Promise<void> {
  return sleep(ms);
}

/** 供测试 / 文档：主题的节点时长 */
export function themeNodeDuration(themeId: string, nodeId: string): number {
  const theme = readThemeStored(themeId);
  const node = findNode(theme, nodeId);
  return node ? nodeDuration(theme, node) : FALLBACK_DURATION_S;
}

/** 供测试：当前激活主题 id */
export function debugActiveThemeId(): string {
  return ensureHouseEngine().themeId;
}

/** 对外版本主题（测试用） */
export function debugReadTheme(themeId: string): HouseTheme {
  return toExternalTheme(themeId, readThemeStored(themeId));
}

/** 供测试：直接读节点角色（避免重复读盘） */
export function debugNodeRole(nodeId: string): HouseNodeRole | null {
  const theme = ensureHouseEngine().theme;
  return findNode(theme, nodeId)?.role ?? null;
}
