import { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from '../lib/appContext.tsx';
import { get, post, patch, del, loadLocal, saveLocal, uploadFiles } from '../lib/api.ts';
import { ROOMMATES } from '../../shared/characters.ts';
import { resolvePetDisplayName } from '../lib/petName.ts';
import {
  Button,
  Card,
  Chip,
  Field,
  Switch,
  Segmented,
  Empty,
  Modal,
  copyText,
  useAsync,
  useToast,
} from '../components/ui.tsx';
import { ModelPicker, type ModelSelection } from '../components/ModelPicker.tsx';
import { AgentSettings } from '../components/agent/AgentSettings.tsx';
import { Icon, type IconName } from '../components/icons.tsx';
import type {
  AppSettings,
  Capability,
  ModelDef,
  ModelOption,
  ProviderKind,
  ProviderPreset,
  ProviderStatus,
} from '../../shared/types.ts';
import '../styles/settings.css';
import '../styles/agent.css';

/* ==========================================================================
 *  设置中心 —— owner: settings 模块
 *  分区：模型与厂商 / 默认模型 / 创作引擎 / 外观与称呼 / 桌宠与宿舍 / 数据与目录 / 授权与致谢
 * ========================================================================== */

type SectionKey = 'providers' | 'defaults' | 'engines' | 'local' | 'appearance' | 'pet' | 'data' | 'about';

const SECTION_DEFS: Array<{ key: SectionKey; label: string; icon: IconName; hint: string }> = [
  { key: 'providers', label: '模型与厂商', icon: 'cpu', hint: '内置预设、API Key、连通性测试与模型目录' },
  { key: 'defaults', label: '默认模型', icon: 'bolt', hint: '对话 / 图像 / 视频 / 文档四类任务的默认模型' },
  { key: 'engines', label: '创作引擎', icon: 'terminal', hint: 'Blender、ComfyUI、SD WebUI 与联网创作 Agent 的配置与启动提示' },
  { key: 'local', label: '本地引擎', icon: 'cpu', hint: 'Ollama / ComfyUI 的本地运行状态与版本、模型检测' },
  { key: 'appearance', label: '外观与称呼', icon: 'palette', hint: '怎么称呼你、助手语气与界面主题' },
  { key: 'pet', label: '桌宠与宿舍', icon: 'heart', hint: '桌宠开关、绑定住客、大小与桌面置顶' },
  { key: 'data', label: '数据与目录', icon: 'folder', hint: '本机数据路径、导出设置与恢复默认' },
  { key: 'about', label: '授权与致谢', icon: 'book', hint: '桌宠素材授权、内置立绘与商标说明' },
];

/** 后端 /api/providers 脱敏后的结构（永远拿不到 apiKey 明文） */
type SanitizedProvider = Omit<ProviderConfigLike, 'apiKey'> & { hasKey: boolean; keyPreview: string };
/** 只声明设置页用得到的字段，避免依赖 apiKey 字段（它不会出现在接口里）。 */
interface ProviderConfigLike {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  enabled: boolean;
  models: ModelDef[];
  presetId?: string;
  note?: string;
  headers?: Record<string, string>;
  extra?: Record<string, unknown>;
  createdAt?: number;
  updatedAt?: number;
}

const KIND_META: Record<ProviderKind, { label: string; icon: IconName }> = {
  openai: { label: 'OpenAI 兼容', icon: 'cpu' },
  anthropic: { label: 'Anthropic', icon: 'book' },
  gemini: { label: 'Gemini', icon: 'spark' },
  ollama: { label: 'Ollama', icon: 'terminal' },
  comfyui: { label: 'ComfyUI', icon: 'image' },
  sdwebui: { label: 'SD WebUI', icon: 'image' },
  blender: { label: 'Blender', icon: 'cube' },
  mock: { label: '演示引擎', icon: 'spark' },
};

const KIND_OPTIONS: ProviderKind[] = ['openai', 'anthropic', 'gemini', 'ollama', 'comfyui', 'sdwebui', 'blender'];

const CAP_LABEL: Record<Capability, string> = {
  chat: '对话',
  vision: '视觉',
  reasoning: '推理',
  code: '代码',
  image: '图像',
  video: '视频',
  mesh: '3D',
  embed: '向量',
  audio: '语音',
};

/** 模型编辑器里可勾选的能力（与需求一致：chat, vision, reasoning, code, image, video, mesh） */
const CAP_OPTIONS: Capability[] = ['chat', 'vision', 'reasoning', 'code', 'image', 'video', 'mesh'];

const LOCAL_KINDS = new Set<ProviderKind>(['mock', 'ollama', 'comfyui', 'sdwebui', 'blender']);

/** 删除厂商后默认模型回退到 mock 时，优先选语义最接近的模型 */
const MOCK_PREFERRED_MODELS: Partial<Record<Capability, string>> = {
  chat: 'nest-pro',
  image: 'nest-pixel',
  video: 'nest-motion',
};

/**
 * 与 App.tsx 顶栏主题按钮完全一致的四个标签（明亮 / 深色 / 暖光 / 青竹）。
 * 只在本页复用同名字符串，不改 App.tsx。
 */
const THEME_LABELS: Record<AppSettings['theme'], string> = {
  aurora: '明亮',
  midnight: '深色',
  sakura: '暖光',
  forest: '青竹',
};

const THEMES: Array<{ id: AppSettings['theme']; name: string; desc: string }> = [
  { id: 'aurora', name: THEME_LABELS.aurora, desc: 'Aurora · 纸白底赭色强调，默认' },
  { id: 'midnight', name: THEME_LABELS.midnight, desc: 'Midnight · 墨黑底暖橙强调' },
  { id: 'sakura', name: THEME_LABELS.sakura, desc: 'Sakura · 暖粉底酒红强调' },
  { id: 'forest', name: THEME_LABELS.forest, desc: 'Forest · 浅青底竹绿强调' },
];

const TONE_OPTIONS: Array<{ value: AppSettings['assistantTone']; label: string; desc: string }> = [
  { value: 'warm', label: '温暖', desc: '多接话、给鼓励，适合日常陪伴。' },
  { value: 'concise', label: '简洁', desc: '结论先行、少寒暄，适合推进任务。' },
  { value: 'playful', label: '活泼', desc: '多一点玩笑与语气词，轻松一点。' },
  { value: 'professional', label: '专业', desc: '正式、克制，像在工作文档里对话。' },
];

const SAMPLE_MODELS = JSON.stringify(
  [
    { id: 'my-chat', label: '我的对话模型', capabilities: ['chat'] },
    { id: 'my-image', label: '我的绘图模型', capabilities: ['image'] },
  ],
  null,
  2,
);

interface DefaultTarget {
  key: string;
  label: string;
  hint: string;
  icon: IconName;
  capability: Capability;
  getSaved: (settings: AppSettings) => { providerId?: string; modelId?: string };
  buildPatch: (selection: ModelSelection) => Partial<AppSettings>;
}

const DEFAULT_TARGETS: DefaultTarget[] = [
  {
    key: 'chat',
    label: '对话默认模型',
    hint: '对话工作室新建会话时使用；进入对话后仍可临时切换。',
    icon: 'chat',
    capability: 'chat',
    getSaved: (settings) => ({ providerId: settings.defaultChatProviderId, modelId: settings.defaultChatModel }),
    buildPatch: (selection) => ({ defaultChatProviderId: selection.providerId, defaultChatModel: selection.modelId }),
  },
  {
    key: 'image',
    label: '图像默认模型',
    hint: '图像工作室默认选用；每次生成前也能临时换模型。',
    icon: 'image',
    capability: 'image',
    getSaved: (settings) => ({ providerId: settings.defaultImageProviderId, modelId: settings.defaultImageModel }),
    buildPatch: (selection) => ({ defaultImageProviderId: selection.providerId, defaultImageModel: selection.modelId }),
  },
  {
    key: 'video',
    label: '视频默认模型',
    hint: '视频工作室提交任务时的默认模型；任务面板可临时切换。',
    icon: 'video',
    capability: 'video',
    getSaved: (settings) => ({ providerId: settings.defaultVideoProviderId, modelId: settings.defaultVideoModel }),
    buildPatch: (selection) => ({ defaultVideoProviderId: selection.providerId, defaultVideoModel: selection.modelId }),
  },
  {
    key: 'doc',
    label: '文档默认模型',
    hint: '文档摘要 / 翻译 / 大纲使用；代码与 3D 的脚本生成也会回退到它。',
    icon: 'doc',
    capability: 'chat',
    getSaved: (settings) => ({ providerId: settings.defaultDocProviderId, modelId: settings.defaultDocModel }),
    buildPatch: (selection) => ({ defaultDocProviderId: selection.providerId, defaultDocModel: selection.modelId }),
  },
];

/* ------------------------------------------------------------------ 工具函数 */

function errorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return '操作失败，请稍后重试';
}

function truncateText(text: string | undefined, max: number): string {
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function isLocalUrl(baseUrl: string): boolean {
  const raw = (baseUrl || '').trim();
  if (!raw) return false;
  if (/^(mock|local):\/\//i.test(raw)) return true;
  return /^(https?:\/\/)?(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]|::1)(:|\/|$)/i.test(raw);
}

function isLocalProvider(provider: Pick<ProviderConfigLike, 'kind' | 'baseUrl'>): boolean {
  return LOCAL_KINDS.has(provider.kind) || isLocalUrl(provider.baseUrl);
}

function isLocalPreset(preset: ProviderPreset): boolean {
  return Boolean(preset.local) || isLocalUrl(preset.baseUrl) || LOCAL_KINDS.has(preset.kind);
}

function parseModelsText(text: string): ModelDef[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`模型 JSON 解析失败：${errorText(err)}`);
  }
  if (!Array.isArray(parsed) || !parsed.length) {
    throw new Error('模型列表需要是非空数组，例如 [{ "id": "my-model", "label": "我的模型", "capabilities": ["chat"] }]');
  }
  const seen = new Set<string>();
  return parsed.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`第 ${index + 1} 个模型不是对象`);
    }
    const record = item as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    const label = typeof record.label === 'string' ? record.label.trim() : '';
    if (!id) throw new Error(`第 ${index + 1} 个模型缺少 id`);
    if (seen.has(id)) throw new Error(`模型 id 重复：${id}`);
    seen.add(id);
    const rawCaps = Array.isArray(record.capabilities) ? record.capabilities : ['chat'];
    const capabilities = rawCaps.filter((cap): cap is Capability => typeof cap === 'string' && CAP_OPTIONS.includes(cap as Capability));
    return { id, label: label || id, capabilities: capabilities.length ? capabilities : ['chat'] };
  });
}

function sectionFromParam(value: string | null): SectionKey | null {
  return SECTION_DEFS.some((item) => item.key === value) ? (value as SectionKey) : null;
}

/* ------------------------------------------------------------------ 页面类型 */

interface SystemInfo {
  app: string;
  version: string;
  paths: { data: string; media: string; workspace: string; exports: string };
  node: string;
  platform: string;
  arch: string;
  cwd: string;
  startedAt: number;
}

interface BlenderCheck {
  installed: boolean;
  path?: string;
  version?: string;
  message: string;
  providerReady?: boolean;
}

interface TestEntry {
  loading: boolean;
  ok?: boolean;
  message?: string;
  latencyMs?: number;
}

interface EditDraft {
  name: string;
  baseUrl: string;
  apiKey: string;
  clearKey: boolean;
  enabled: boolean;
  models: ModelDef[];
}

interface CustomProviderDraft {
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  modelsText: string;
}

/** GET /api/media/comfy/status 的返回（只声明设置页用到的字段） */
interface ComfyDeviceInfo {
  name: string;
  vramTotal: number;
  vramFree: number;
  type?: string;
}

/** ComfyUI 推荐参数里单个生成类别的默认值（后端按显存分档给出） */
interface ComfyParamProfile {
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  batch?: number;
  sampler?: string;
  duration?: number;
  fps?: number;
}

interface ComfyRecommendedTier {
  vramGb: number;
  label?: string;
  note?: string;
  image?: ComfyParamProfile;
  anime?: ComfyParamProfile;
  flux?: ComfyParamProfile;
  video?: ComfyParamProfile;
}

interface ComfyRecommended {
  detectedVramGb?: number | null;
  tier?: number;
  profile?: ComfyRecommendedTier;
  tiers?: ComfyRecommendedTier[];
}

interface ComfyStatus {
  online: boolean;
  baseUrl: string;
  checkedAt: number;
  version?: string | null;
  devices?: ComfyDeviceInfo[];
  checkpoints?: string[];
  models?: { checkpoints?: string[] };
  queue?: { running: number; pending: number; total: number };
  templateCount?: number;
  /** 按显存分档的推荐生成参数（8 / 16 / 24 / 32GB） */
  recommended?: ComfyRecommended;
  error?: string;
}

/** 设置页里展示的媒体任务精简结构（GET /api/media/jobs） */
interface MediaJobLite {
  id: string;
  kind: 'image' | 'video' | 'mesh';
  status: string;
  prompt: string;
  createdAt: number;
}

type MediaJobKind = MediaJobLite['kind'];
/** 数据维护清理范围：全部或某个媒体类别 */
type ClearScope = 'all' | MediaJobKind;

/** GET /api/house/stats 的返回（只声明设置页用到的字段） */
interface HouseStats {
  generatedAt?: number;
  themes?: { total?: number; builtin?: number; sprite?: number; video?: number; nodeTotal?: number };
  active?: { themeId?: string; themeName?: string; nodeCount?: number; edgeCount?: number; kind?: string };
  runtime?: {
    node_id?: string;
    node_label?: string;
    node_role?: string;
    node_loop?: boolean;
    seq?: number;
    bubble?: string;
    clients?: number;
    pendingTarget?: string | null;
    loopEndAwait?: boolean;
    /** 被 user_message 叫走后要返回的来源节点 */
    returnTo?: string | null;
    autoActivity?: {
      enabled?: boolean;
      intervalMs?: number;
      lastAt?: number;
      nextAt?: number;
      nextAtIso?: string | null;
      count?: number;
      lastEdgeId?: string;
    };
  };
  cache?: {
    summaryEntries?: number;
    themeEntries?: number;
    listHits?: number;
    listMisses?: number;
    themeHits?: number;
    themeMisses?: number;
    invalidations?: number;
  };
  history?: Array<{ seq: number; node_id: string; node_label?: string; node_role?: string; at: number; source?: string }>;
  historyTotal?: number;
  historyLimit?: number;
  historyOffset?: number;
}

/** GET /api/house/settings（house 模块第 5 轮新增） */
interface HouseActivityPreset {
  minutes: number;
  ms: number;
  label: string;
}

interface HouseSettings {
  autoActivityMs?: number | null;
  effectiveMs?: number;
  enabled?: boolean;
  /** default = 未设置；kv = 设置页写入；env = 环境变量覆盖（只读） */
  source?: 'default' | 'kv' | 'env' | string;
  envMs?: number | null;
  updatedAt?: number;
  presets?: HouseActivityPreset[];
}

const HOUSE_ACTIVITY_FALLBACK_PRESETS: HouseActivityPreset[] = [
  { minutes: 0, ms: 0, label: '关闭' },
  { minutes: 5, ms: 300000, label: '5 分钟' },
  { minutes: 15, ms: 900000, label: '15 分钟' },
  { minutes: 30, ms: 1800000, label: '30 分钟' },
];

const HOUSE_HISTORY_PAGE_SIZE = 8;

const CLEAR_SCOPE_META: Record<ClearScope, { label: string; short: string; icon: IconName }> = {
  all: { label: '全部媒体任务', short: '全部', icon: 'trash' },
  image: { label: '图像任务', short: '图像', icon: 'image' },
  video: { label: '视频任务', short: '视频', icon: 'video' },
  mesh: { label: '3D 渲染任务', short: '3D 渲染', icon: 'cube' },
};

function formatTimestamp(ts?: number): string {
  if (!ts || ts <= 0) return '—';
  const date = new Date(ts);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}:${ss}`;
}

/** 本地厂商模型同步时推断能力（Ollama / LM Studio 只返回模型名） */
function inferLocalModelCapabilities(id: string): Capability[] {
  const lower = id.toLowerCase();
  if (/vision|llava|bakllava|minicpm-v|qwen.*vl|gemma3/.test(lower)) return ['chat', 'vision'];
  if (/r1|reason|thinking|qwq|marco-o1/.test(lower)) return ['chat', 'reasoning'];
  if (/coder|code|starcoder|codestral|deepseek-coder/.test(lower)) return ['chat', 'code'];
  if (/embed|bge|gte|nomic/.test(lower)) return ['embed'];
  return ['chat'];
}

/** 本地厂商测试结果（providers 路由对 Ollama 额外返回 version） */
interface LocalTestStatus extends ProviderStatus {
  version?: string;
}

interface ImportPreview {
  fileName: string;
  patch: Partial<AppSettings>;
  keys: string[];
  providerCount: number;
}

/** 桌面壳（Electron）注入的桥；浏览器里不存在 */
interface DesktopBridge {
  openDataDir?: (subdir?: string) => void;
}

const DEFAULT_COMFY_BASE_URL = 'http://127.0.0.1:8188';
const COMFY_BASE_PATTERN = /^(https?|mock|local):\/\//i;

function desktopBridge(): DesktopBridge | undefined {
  return (window as unknown as { starnestDesktop?: DesktopBridge }).starnestDesktop;
}

function formatVram(bytes?: number): string {
  if (!bytes || bytes <= 0) return '未知';
  const gb = bytes / 1024 ** 3;
  return `${gb >= 10 ? gb.toFixed(0) : gb.toFixed(1)} GB`;
}

/** 把一档推荐参数压成一行可读文本：1024×1024 · 28 步 · CFG 7 · batch 4 */
function formatComfyParams(profile?: ComfyParamProfile): string {
  if (!profile) return '';
  const parts: string[] = [];
  if (profile.width && profile.height) parts.push(`${profile.width}×${profile.height}`);
  if (profile.duration) parts.push(`${profile.duration}s`);
  if (profile.fps) parts.push(`${profile.fps}fps`);
  if (profile.steps) parts.push(`${profile.steps} 步`);
  if (profile.cfg != null) parts.push(`CFG ${profile.cfg}`);
  if (profile.batch) parts.push(`batch ${profile.batch}`);
  if (profile.sampler) parts.push(profile.sampler);
  return parts.join(' · ');
}

/** 推荐参数里展示的类别顺序与中文名 */
const COMFY_REC_LABELS: Array<{ key: 'image' | 'anime' | 'flux' | 'video'; label: string }> = [
  { key: 'image', label: '图像' },
  { key: 'anime', label: '动漫' },
  { key: 'flux', label: 'FLUX' },
  { key: 'video', label: '视频' },
];

const IMPORT_TONES = ['warm', 'concise', 'playful', 'professional'];
const IMPORT_THEMES = ['aurora', 'midnight', 'sakura', 'forest'];
const IMPORT_PET_SIZES = ['s', 'm', 'l'];
const DEFAULT_MODEL_STRING_KEYS = [
  'defaultChatProviderId',
  'defaultChatModel',
  'defaultImageProviderId',
  'defaultImageModel',
  'defaultVideoProviderId',
  'defaultVideoModel',
  'defaultDocProviderId',
  'defaultDocModel',
] as const;

/** 导入确认弹窗里把字段名翻成人话 */
const IMPORT_FIELD_LABELS: Record<string, string> = {
  userName: '称呼',
  assistantTone: '助手语气',
  theme: '界面主题',
  defaultChatProviderId: '对话厂商',
  defaultChatModel: '对话模型',
  defaultImageProviderId: '图像厂商',
  defaultImageModel: '图像模型',
  defaultVideoProviderId: '视频厂商',
  defaultVideoModel: '视频模型',
  defaultDocProviderId: '文档厂商',
  defaultDocModel: '文档模型',
  blenderPath: 'Blender 路径',
  workspacePath: '工作区路径',
  petEnabled: '桌宠开关',
  petRoommateId: '桌宠住客',
  petSize: '桌宠大小',
  petAlwaysOnTop: '桌面置顶',
};

/**
 * 解析「导出设置」生成的 JSON（也兼容裸 AppSettings 对象）。
 * 只接受白名单字段与合法枚举；厂商清单只统计数量，不会自动创建/覆盖。
 */
function readImportPayload(text: string, fileName: string): ImportPreview {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`JSON 解析失败：${errorText(err)}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('JSON 根节点必须是对象，请选择由星巢「导出设置」生成的 JSON');
  }
  const root = raw as Record<string, unknown>;
  const settingsSource =
    root.settings && typeof root.settings === 'object' && !Array.isArray(root.settings)
      ? (root.settings as Record<string, unknown>)
      : root;

  const patch: Partial<AppSettings> = {};
  const keys: string[] = [];

  if (typeof settingsSource.userName === 'string' && settingsSource.userName.trim()) {
    patch.userName = settingsSource.userName.trim().slice(0, 24);
    keys.push('userName');
  }
  if (typeof settingsSource.assistantTone === 'string' && IMPORT_TONES.includes(settingsSource.assistantTone)) {
    patch.assistantTone = settingsSource.assistantTone as AppSettings['assistantTone'];
    keys.push('assistantTone');
  }
  if (typeof settingsSource.theme === 'string' && IMPORT_THEMES.includes(settingsSource.theme)) {
    patch.theme = settingsSource.theme as AppSettings['theme'];
    keys.push('theme');
  }
  for (const key of DEFAULT_MODEL_STRING_KEYS) {
    const value = settingsSource[key];
    if (typeof value === 'string' && value.trim()) {
      (patch as Record<string, unknown>)[key] = value.trim().slice(0, 240);
      keys.push(key);
    }
  }
  if (typeof settingsSource.blenderPath === 'string') {
    patch.blenderPath = settingsSource.blenderPath.trim().slice(0, 400);
    keys.push('blenderPath');
  }
  if (typeof settingsSource.workspacePath === 'string') {
    patch.workspacePath = settingsSource.workspacePath.trim().slice(0, 400);
    keys.push('workspacePath');
  }
  if (typeof settingsSource.petEnabled === 'boolean') {
    patch.petEnabled = settingsSource.petEnabled;
    keys.push('petEnabled');
  }
  if (
    typeof settingsSource.petRoommateId === 'string' &&
    ROOMMATES.some((roommate) => roommate.id === settingsSource.petRoommateId)
  ) {
    patch.petRoommateId = settingsSource.petRoommateId;
    keys.push('petRoommateId');
  }
  if (typeof settingsSource.petSize === 'string' && IMPORT_PET_SIZES.includes(settingsSource.petSize)) {
    patch.petSize = settingsSource.petSize as AppSettings['petSize'];
    keys.push('petSize');
  }
  if (typeof settingsSource.petAlwaysOnTop === 'boolean') {
    patch.petAlwaysOnTop = settingsSource.petAlwaysOnTop;
    keys.push('petAlwaysOnTop');
  }
  // telemetry 固定 false，不接受导入；onboarded 属于内部状态，也不导入。

  if (!keys.length) {
    throw new Error('没有识别到任何可导入的设置字段（支持称呼 / 语气 / 主题 / 默认模型 / 引擎路径 / 桌宠偏好）');
  }
  const providerCount = Array.isArray(root.providers) ? root.providers.length : 0;
  return { fileName, patch, keys, providerCount };
}

/* ========================================================================== */

export default function SettingsPage({ params }: { params: URLSearchParams }) {
  const { settings, models, modelsLoading, updateSettings, refreshModels } = useApp();
  const { push } = useToast();

  const [section, setSection] = useState<SectionKey>(() => sectionFromParam(params.get('s')) ?? 'providers');
  const [pending, setPending] = useState<string[]>([]);

  const providersState = useAsync(() => get<SanitizedProvider[]>('/api/providers'), []);
  const presetsState = useAsync(() => get<ProviderPreset[]>('/api/providers/presets'), []);
  const systemState = useAsync(() => get<SystemInfo>('/api/system/info'), []);

  /* ---------------------------------------------------------------- 通用小工具 */

  const isPending = (key: string) => pending.includes(key);

  const withPending = useCallback(
    async (key: string, task: () => Promise<void>) => {
      setPending((prev) => (prev.includes(key) ? prev : [...prev, key]));
      try {
        await task();
      } catch (err) {
        push('err', errorText(err));
      } finally {
        setPending((prev) => prev.filter((item) => item !== key));
      }
    },
    [push],
  );

  const saveSettings = useCallback(
    async (body: Partial<AppSettings>, okMessage: string) => {
      await updateSettings(body);
      push('ok', okMessage);
    },
    [push, updateSettings],
  );

  const copyToClipboard = useCallback(
    async (text: string, label: string) => {
      const ok = await copyText(text);
      push(ok ? 'ok' : 'err', ok ? `${label}已复制` : '复制失败，请手动选择文本');
    },
    [push],
  );

  useEffect(() => {
    const target = sectionFromParam(params.get('s'));
    if (target) setSection(target);
  }, [params]);

  useEffect(() => {
    document.title = '设置 · 星巢 StarNest';
    return () => {
      document.title = '星巢 StarNest';
    };
  }, []);

  /* ---------------------------------------------------------------- 厂商：测试 */

  const [tests, setTests] = useState<Record<string, TestEntry>>({});
  const [testingAll, setTestingAll] = useState(false);
  /** 厂商列表：搜索 + 本地/云端分组折叠（折叠状态持久化到 localStorage） */
  const [providerQuery, setProviderQuery] = useState('');
  const [providerGroupCollapsed, setProviderGroupCollapsed] = useState<Record<string, boolean>>(() =>
    loadLocal<Record<string, boolean>>('settings.providerGroups', {}),
  );

  const toggleProviderGroup = (key: string) => {
    setProviderGroupCollapsed((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      saveLocal('settings.providerGroups', next);
      return next;
    });
  };

  const runTest = useCallback(
    async (provider: SanitizedProvider, silent = false): Promise<boolean> => {
      setTests((prev) => ({ ...prev, [provider.id]: { loading: true } }));
      try {
        // 带一个空 JSON body：Fastify 对没有 Content-Type 的 POST 会返回 415
        const result = await post<ProviderStatus>(`/api/providers/${provider.id}/test`, {});
        setTests((prev) => ({
          ...prev,
          [provider.id]: { loading: false, ok: result.ok, message: result.message, latencyMs: result.latencyMs },
        }));
        if (!silent) push(result.ok ? 'ok' : 'err', `${provider.name}：${result.message}`);
        return result.ok;
      } catch (err) {
        const message = errorText(err);
        setTests((prev) => ({ ...prev, [provider.id]: { loading: false, ok: false, message } }));
        if (!silent) push('err', `${provider.name}：${message}`);
        return false;
      }
    },
    [push],
  );

  const testAllProviders = useCallback(async () => {
    const list = providersState.data ?? [];
    if (!list.length || testingAll) return;
    setTestingAll(true);
    try {
      const results = await Promise.all(list.map((provider) => runTest(provider, true)));
      const okCount = results.filter(Boolean).length;
      push(
        okCount === results.length ? 'ok' : 'info',
        `测试完成：${okCount}/${results.length} 个厂商连接正常${okCount === results.length ? '' : '，其余可查看各行的红色提示'}`,
      );
    } finally {
      setTestingAll(false);
    }
  }, [providersState.data, testingAll, runTest, push]);

  const toggleProvider = (provider: SanitizedProvider, next: boolean) => {
    void withPending(`toggle:${provider.id}`, async () => {
      await patch(`/api/providers/${provider.id}`, { enabled: next });
      providersState.reload();
      refreshModels();
      push('ok', `已${next ? '启用' : '停用'}「${provider.name}」`);
    });
  };

  /* ---------------------------------------------------------------- 本地引擎：模型同步 / Ollama 状态 */

  const [syncingProviderId, setSyncingProviderId] = useState<string | null>(null);
  const [ollamaCheck, setOllamaCheck] = useState<{ loading: boolean; status?: LocalTestStatus; error?: string } | null>(null);

  /** 可同步本地模型的厂商：Ollama，或指向本机端点的 OpenAI 兼容服务（LM Studio / vLLM） */
  const canSyncLocalModels = (provider: SanitizedProvider): boolean =>
    provider.kind === 'ollama' || (provider.kind === 'openai' && isLocalUrl(provider.baseUrl));

  /**
   * 同步本地模型：POST test 拿到实际已安装模型列表 → 合并进现有 models（保留已有自定义、按 id 去重、label 用模型名）
   * → PATCH 写回 → refreshModels。
   */
  const syncLocalModels = async (provider: SanitizedProvider) => {
    if (syncingProviderId) return;
    setSyncingProviderId(provider.id);
    try {
      const status = await post<LocalTestStatus>(`/api/providers/${provider.id}/test`, {});
      setTests((prev) => ({
        ...prev,
        [provider.id]: { loading: false, ok: status.ok, message: status.message, latencyMs: status.latencyMs },
      }));
      if (!status.ok) {
        push('err', `同步本地模型失败：${status.message}`);
        return;
      }
      const remoteIds = Array.from(new Set((status.models ?? []).map((model) => model.trim()).filter(Boolean)));
      if (!remoteIds.length) {
        push('info', `${provider.name} 没有返回本地模型列表（请确认服务已启动、已 pull / load 模型）`);
        return;
      }
      const existing = provider.models;
      const merged = new Map(existing.map((model) => [model.id, { ...model, capabilities: [...model.capabilities] }]));
      let added = 0;
      let updated = 0;
      for (const id of remoteIds) {
        const current = merged.get(id);
        if (current) {
          current.label = id;
          updated += 1;
        } else {
          merged.set(id, { id, label: id, capabilities: inferLocalModelCapabilities(id) });
          added += 1;
        }
      }
      const models = [...merged.values()];
      await patch(`/api/providers/${provider.id}`, { models });
      providersState.reload();
      refreshModels();
      push(
        'ok',
        `已同步 ${remoteIds.length} 个本地模型（新增 ${added} / 更新 ${updated}，保留已有自定义 ${Math.max(0, existing.length - updated)} 个）`,
      );
    } catch (err) {
      push('err', `同步本地模型失败：${errorText(err)}`);
    } finally {
      setSyncingProviderId(null);
    }
  };

  const ollamaProvider = (providersState.data ?? []).find((provider) => provider.kind === 'ollama');

  const checkOllama = async () => {
    if (!ollamaProvider) {
      setOllamaCheck({ loading: false, error: '还没有 Ollama 厂商：请到「模型与厂商 → 添加厂商」选择 Ollama 预设（无需密钥）' });
      return;
    }
    setOllamaCheck({ loading: true });
    try {
      const status = await post<LocalTestStatus>(`/api/providers/${ollamaProvider.id}/test`, {});
      setOllamaCheck({ loading: false, status });
      push(status.ok ? 'ok' : 'err', status.message);
    } catch (err) {
      const message = errorText(err);
      setOllamaCheck({ loading: false, error: message });
      push('err', `Ollama 检测失败：${message}`);
    }
  };

  /* ---------------------------------------------------------------- 厂商：添加 */

  const [addOpen, setAddOpen] = useState(false);
  const [addTab, setAddTab] = useState<'preset' | 'custom'>('preset');
  const [addPresetId, setAddPresetId] = useState<string | null>(null);
  const [addApiKey, setAddApiKey] = useState('');
  const [addShowKey, setAddShowKey] = useState(false);
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [customDraft, setCustomDraft] = useState<CustomProviderDraft>({
    name: '',
    kind: 'openai',
    baseUrl: '',
    apiKey: '',
    modelsText: SAMPLE_MODELS,
  });
  const [customShowKey, setCustomShowKey] = useState(false);

  const openAddModal = () => {
    setAddOpen(true);
    setAddTab('preset');
    setAddPresetId(null);
    setAddApiKey('');
    setAddShowKey(false);
    setAddError(null);
    setCustomDraft({ name: '', kind: 'openai', baseUrl: '', apiKey: '', modelsText: SAMPLE_MODELS });
    setCustomShowKey(false);
  };

  const closeAddModal = () => {
    if (addBusy) return;
    setAddOpen(false);
  };

  const selectPreset = (preset: ProviderPreset) => {
    setAddPresetId(preset.presetId);
    setAddApiKey('');
    setAddError(null);
  };

  const createFromPreset = async (preset: ProviderPreset) => {
    if (addBusy) return;
    setAddBusy(true);
    setAddError(null);
    try {
      const key = preset.kind === 'mock' ? '' : addApiKey.trim();
      // 显式带上名称 / Base URL：既保证重名时编号（与后端 createProviderFromPreset 规则一致），
      // 也兼容旧版后端在 overrides 里把名称覆盖成 undefined 的问题。
      const existing = (providersState.data ?? []).filter((provider) => provider.presetId === preset.presetId);
      const name = existing.length ? `${preset.name} ${existing.length + 1}` : preset.name;
      await post<SanitizedProvider>('/api/providers', {
        presetId: preset.presetId,
        name,
        baseUrl: preset.baseUrl,
        apiKey: key || undefined,
      });
      push('ok', `已添加「${name}」${key ? '，密钥已保存到本机' : '；还没有密钥，可在「编辑」里补填'}`);
      setAddOpen(false);
      providersState.reload();
      refreshModels();
    } catch (err) {
      setAddError(errorText(err));
    } finally {
      setAddBusy(false);
    }
  };

  const createCustomProvider = async () => {
    if (addBusy) return;
    const name = customDraft.name.trim();
    const baseUrl = customDraft.baseUrl.trim();
    if (!name) {
      setAddError('请填写厂商名称');
      return;
    }
    if (!baseUrl) {
      setAddError('请填写 Base URL');
      return;
    }
    let parsedModels: ModelDef[];
    try {
      parsedModels = parseModelsText(customDraft.modelsText);
    } catch (err) {
      setAddError(errorText(err));
      return;
    }
    setAddBusy(true);
    setAddError(null);
    try {
      await post<SanitizedProvider>('/api/providers', {
        name,
        kind: customDraft.kind,
        baseUrl,
        apiKey: customDraft.apiKey.trim() || undefined,
        models: parsedModels,
      });
      push('ok', `已添加「${name}」，共 ${parsedModels.length} 个模型`);
      setAddOpen(false);
      providersState.reload();
      refreshModels();
    } catch (err) {
      setAddError(errorText(err));
    } finally {
      setAddBusy(false);
    }
  };

  /* ---------------------------------------------------------------- 厂商：编辑 */

  const [editing, setEditing] = useState<SanitizedProvider | null>(null);
  const [editDraft, setEditDraft] = useState<EditDraft | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [editBusy, setEditBusy] = useState(false);
  const [editShowKey, setEditShowKey] = useState(false);

  const openEditModal = (provider: SanitizedProvider) => {
    setEditing(provider);
    setEditDraft({
      name: provider.name,
      baseUrl: provider.baseUrl,
      apiKey: '',
      clearKey: false,
      enabled: provider.enabled,
      models: provider.models.map((model) => ({ ...model, capabilities: [...model.capabilities] })),
    });
    setEditError(null);
    setEditShowKey(false);
  };

  const closeEditModal = () => {
    if (editBusy) return;
    setEditing(null);
    setEditDraft(null);
    setEditError(null);
  };

  const updateDraftModel = (index: number, patchBody: Partial<ModelDef>) => {
    setEditDraft((draft) =>
      draft ? { ...draft, models: draft.models.map((model, i) => (i === index ? { ...model, ...patchBody } : model)) } : draft,
    );
  };

  const toggleDraftCapability = (index: number, capability: Capability) => {
    setEditDraft((draft) => {
      if (!draft) return draft;
      return {
        ...draft,
        models: draft.models.map((model, i) => {
          if (i !== index) return model;
          const has = model.capabilities.includes(capability);
          return {
            ...model,
            capabilities: has ? model.capabilities.filter((cap) => cap !== capability) : [...model.capabilities, capability],
          };
        }),
      };
    });
  };

  const addDraftModel = () => {
    setEditDraft((draft) => (draft ? { ...draft, models: [...draft.models, { id: '', label: '', capabilities: ['chat'] }] } : draft));
  };

  const removeDraftModel = (index: number) => {
    setEditDraft((draft) => (draft ? { ...draft, models: draft.models.filter((_, i) => i !== index) } : draft));
  };

  const restorePresetModels = () => {
    if (!editing?.presetId) return;
    const preset = (presetsState.data ?? []).find((item) => item.presetId === editing.presetId);
    if (!preset) {
      push('info', '没有找到这个厂商的内置预设');
      return;
    }
    setEditDraft((draft) =>
      draft ? { ...draft, models: preset.models.map((model) => ({ ...model, capabilities: [...model.capabilities] })) } : draft,
    );
    push('info', `已恢复「${preset.name}」的 ${preset.models.length} 个预设模型，保存后生效`);
  };

  const saveEditChanges = async () => {
    if (!editing || !editDraft || editBusy) return;
    const name = editDraft.name.trim();
    const baseUrl = editDraft.baseUrl.trim();
    if (!name) {
      setEditError('厂商名称不能为空');
      return;
    }
    if (!baseUrl) {
      setEditError('Base URL 不能为空');
      return;
    }
    if (!editDraft.models.length) {
      setEditError('模型列表不能为空，至少保留一个模型');
      return;
    }
    const seen = new Set<string>();
    const normalizedModels: ModelDef[] = [];
    for (const [index, model] of editDraft.models.entries()) {
      const id = model.id.trim();
      const label = model.label.trim();
      if (!id) {
        setEditError(`第 ${index + 1} 个模型缺少模型 id`);
        return;
      }
      if (seen.has(id)) {
        setEditError(`模型 id 重复：${id}`);
        return;
      }
      if (!model.capabilities.length) {
        setEditError(`模型「${id}」至少选择一个能力`);
        return;
      }
      seen.add(id);
      normalizedModels.push({ ...model, id, label: label || id });
    }

    setEditBusy(true);
    setEditError(null);
    const providerId = editing.id;
    try {
      await patch<SanitizedProvider>(`/api/providers/${providerId}`, {
        name,
        baseUrl,
        enabled: editDraft.enabled,
        models: normalizedModels,
        // 留空 = 不修改；点过「清除」才发送空字符串清空密钥
        apiKey: editDraft.clearKey ? '' : editDraft.apiKey.trim() || undefined,
      });
      push('ok', `已保存「${name}」`);
      setEditing(null);
      setEditDraft(null);
      setTests((prev) => {
        const next = { ...prev };
        delete next[providerId];
        return next;
      });
      providersState.reload();
      refreshModels();
    } catch (err) {
      setEditError(errorText(err));
    } finally {
      setEditBusy(false);
    }
  };

  /* ---------------------------------------------------------------- 厂商：删除 */

  const [deleteTarget, setDeleteTarget] = useState<SanitizedProvider | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const defaultUsesOf = (provider: SanitizedProvider): string[] => {
    const uses: string[] = [];
    if (settings.defaultChatProviderId === provider.id) uses.push('对话');
    if (settings.defaultImageProviderId === provider.id) uses.push('图像');
    if (settings.defaultVideoProviderId === provider.id) uses.push('视频');
    if (settings.defaultDocProviderId === provider.id) uses.push('文档');
    return uses;
  };

  /** 删除厂商后，把指向它的默认模型回退到演示引擎（mock），mock 不可用时取第一个可用模型 */
  const pickFallbackDefaults = (removedId: string, uses: string[]) => {
    const remaining = (providersState.data ?? []).filter((provider) => provider.id !== removedId);
    const mock = remaining.find((provider) => provider.kind === 'mock');
    const ordered = mock ? [mock, ...remaining.filter((provider) => provider.id !== mock.id)] : remaining;
    const pick = (capability: Capability) => {
      const preferredMockModel = MOCK_PREFERRED_MODELS[capability];
      for (const provider of ordered) {
        if (!provider.enabled) continue;
        const preferred = provider.kind === 'mock' && preferredMockModel ? provider.models.find((item) => item.id === preferredMockModel) : undefined;
        const model = preferred ?? provider.models.find((item) => item.capabilities.includes(capability));
        if (model) return { providerId: provider.id, modelId: model.id, providerName: provider.name };
      }
      return null;
    };
    const patch: Partial<AppSettings> = {};
    const notes: string[] = [];
    const apply = (label: string, capability: Capability, providerKey: keyof AppSettings, modelKey: keyof AppSettings) => {
      const picked = pick(capability);
      if (!picked) return;
      (patch as Record<string, unknown>)[providerKey as string] = picked.providerId;
      (patch as Record<string, unknown>)[modelKey as string] = picked.modelId;
      notes.push(`${label} → ${picked.providerName}`);
    };
    if (uses.includes('对话')) apply('对话', 'chat', 'defaultChatProviderId', 'defaultChatModel');
    if (uses.includes('图像')) apply('图像', 'image', 'defaultImageProviderId', 'defaultImageModel');
    if (uses.includes('视频')) apply('视频', 'video', 'defaultVideoProviderId', 'defaultVideoModel');
    if (uses.includes('文档')) apply('文档', 'chat', 'defaultDocProviderId', 'defaultDocModel');
    return { patch, notes };
  };

  const confirmDeleteProvider = async () => {
    if (!deleteTarget || deleteBusy) return;
    const target = deleteTarget;
    const uses = defaultUsesOf(target);
    setDeleteBusy(true);
    try {
      await del<{ ok: boolean }>(`/api/providers/${target.id}`);
      const fallback = uses.length ? pickFallbackDefaults(target.id, uses) : { patch: {}, notes: [] as string[] };
      if (Object.keys(fallback.patch).length) {
        try {
          await updateSettings(fallback.patch);
        } catch (err) {
          push('err', `默认模型自动回退失败：${errorText(err)}`);
        }
      }
      push('ok', `已删除「${target.name}」${fallback.notes.length ? `；默认模型已回退：${fallback.notes.join('、')}` : ''}`);
      setDeleteTarget(null);
      setTests((prev) => {
        const next = { ...prev };
        delete next[target.id];
        return next;
      });
      providersState.reload();
      refreshModels();
    } catch (err) {
      push('err', `删除失败：${errorText(err)}`);
    } finally {
      setDeleteBusy(false);
    }
  };

  /* ---------------------------------------------------------------- 默认模型 */

  const resolveDefault = (target: DefaultTarget) => {
    const saved = target.getSaved(settings);
    const exact = models.find(
      (model) => model.providerId === saved.providerId && model.modelId === saved.modelId && model.capabilities.includes(target.capability),
    );
    if (exact) return { selection: { providerId: exact.providerId, modelId: exact.modelId }, model: exact, fallback: false };
    const first = models.find((model) => model.capabilities.includes(target.capability));
    if (first) return { selection: { providerId: first.providerId, modelId: first.modelId }, model: first, fallback: true };
    return { selection: undefined as ModelSelection | undefined, model: undefined as ModelOption | undefined, fallback: true };
  };

  const changeDefaultModel = (target: DefaultTarget, selection: ModelSelection) => {
    void withPending(`default:${target.key}`, async () => {
      await saveSettings(target.buildPatch(selection), `${target.label}已保存`);
    });
  };

  /* ---------------------------------------------------------------- 外观与称呼 */

  const [userNameDraft, setUserNameDraft] = useState(settings.userName ?? '');
  const [userTitleDraft, setUserTitleDraft] = useState(settings.userTitle ?? '');
  const [userBioDraft, setUserBioDraft] = useState(settings.userBio ?? '');
  const [userAvatarUploading, setUserAvatarUploading] = useState(false);
  const [blenderDraft, setBlenderDraft] = useState(settings.blenderPath ?? '');

  useEffect(() => {
    setUserNameDraft(settings.userName ?? '');
  }, [settings.userName]);

  useEffect(() => {
    setUserTitleDraft(settings.userTitle ?? '');
    setUserBioDraft(settings.userBio ?? '');
  }, [settings.userTitle, settings.userBio]);

  useEffect(() => {
    setBlenderDraft(settings.blenderPath ?? '');
  }, [settings.blenderPath]);

  const saveUserName = () => {
    const name = userNameDraft.trim();
    if (!name) {
      push('err', '称呼不能为空');
      return;
    }
    if (name === (settings.userName ?? '') && settings.onboarded) {
      push('info', '称呼没有变化');
      return;
    }
    void withPending('userName', async () => {
      await saveSettings({ userName: name, onboarded: true }, `好的，以后叫你「${name}」`);
    });
  };

  const saveProfile = () => {
    const title = userTitleDraft.trim().slice(0, 32);
    const bio = userBioDraft.trim().slice(0, 200);
    void withPending('profile', async () => {
      await saveSettings({ userTitle: title, userBio: bio }, '个人资料已保存');
    });
  };

  const uploadUserAvatar = async (file: File) => {
    if (!file.type.startsWith('image/')) {
      push('err', '请选择图片文件（PNG/JPG/WebP）');
      return;
    }
    if (file.size > 4 * 1024 * 1024) {
      push('err', '头像不能超过 4MB');
      return;
    }
    setUserAvatarUploading(true);
    try {
      const uploaded = await uploadFiles('/api/assets', [file]);
      const url = uploaded[0]?.url;
      if (!url) throw new Error('上传失败：没有返回文件地址');
      await saveSettings({ userAvatar: url }, '头像已更新');
    } catch (err) {
      push('err', `头像上传失败：${errorText(err)}`);
    } finally {
      setUserAvatarUploading(false);
    }
  };

  const clearUserAvatar = () => {
    void withPending('profile:avatar', async () => {
      await saveSettings({ userAvatar: '' }, '已移除头像（恢复名字首字）');
    });
  };

  const changeTone = (next: AppSettings['assistantTone']) => {
    if (next === settings.assistantTone) return;
    const option = TONE_OPTIONS.find((item) => item.value === next);
    void withPending('tone', async () => {
      await saveSettings({ assistantTone: next }, `助手语气已切换为「${option?.label ?? next}」`);
    });
  };

  const changeTheme = (themeId: AppSettings['theme']) => {
    if (themeId === settings.theme) return;
    const theme = THEMES.find((item) => item.id === themeId);
    void withPending(`theme:${themeId}`, async () => {
      await saveSettings({ theme: themeId }, `已切换到「${theme?.name ?? themeId}」主题`);
    });
  };

  /* ---------------------------------------------------------------- 创作引擎 */

  const [blenderCheck, setBlenderCheck] = useState<{ loading: boolean; data?: BlenderCheck; error?: string } | null>(null);

  const checkBlender = async () => {
    setBlenderCheck({ loading: true });
    try {
      const data = await get<BlenderCheck>('/api/3d/status');
      setBlenderCheck({ loading: false, data });
      push(data.installed ? 'ok' : 'info', data.installed ? `Blender 已就绪${data.version ? ` · ${data.version}` : ''}` : data.message);
    } catch (err) {
      const message = errorText(err);
      setBlenderCheck({ loading: false, error: message });
      push('err', `Blender 检测失败：${message}`);
    }
  };

  const saveBlenderPath = () => {
    const path = blenderDraft.trim();
    void withPending('blenderPath', async () => {
      await saveSettings({ blenderPath: path }, path ? 'Blender 路径已保存' : '已清空 Blender 路径（改为自动检测）');
      setBlenderCheck(null);
    });
  };

  /* ---------------------------------------------------------------- 创作引擎：ComfyUI */

  const comfyProvider = (providersState.data ?? []).find((provider) => provider.kind === 'comfyui');
  const comfyBaseUrl = comfyProvider?.baseUrl ?? DEFAULT_COMFY_BASE_URL;
  const [comfyBaseDraft, setComfyBaseDraft] = useState(comfyBaseUrl);
  const [comfyStatus, setComfyStatus] = useState<{ loading: boolean; data?: ComfyStatus; error?: string } | null>(null);
  /** 用户手动预览的显存档位（null = 跟随后端检测结果） */
  const [comfyTier, setComfyTier] = useState<number | null>(null);

  useEffect(() => {
    setComfyBaseDraft(comfyBaseUrl);
  }, [comfyBaseUrl]);

  const saveComfyBaseUrl = () => {
    const baseUrl = comfyBaseDraft.trim();
    if (!COMFY_BASE_PATTERN.test(baseUrl)) {
      push('err', 'ComfyUI 地址需要以 http:// 或 https:// 开头');
      return;
    }
    void withPending('comfyBaseUrl', async () => {
      if (comfyProvider) {
        await patch(`/api/providers/${comfyProvider.id}`, { baseUrl });
        push('ok', `ComfyUI 地址已保存：${baseUrl}`);
      } else {
        await post('/api/providers', { presetId: 'comfyui', name: 'ComfyUI（本地）', baseUrl });
        push('ok', `已添加 ComfyUI 厂商并保存地址：${baseUrl}`);
      }
      providersState.reload();
      refreshModels();
      setComfyStatus(null);
    });
  };

  const checkComfy = async () => {
    const baseUrl = comfyBaseDraft.trim() || DEFAULT_COMFY_BASE_URL;
    setComfyStatus({ loading: true });
    try {
      const data = await get<ComfyStatus>(`/api/media/comfy/status?baseUrl=${encodeURIComponent(baseUrl)}`);
      setComfyStatus({ loading: false, data });
      if (data.online) {
        const device = data.devices?.[0];
        push('ok', `ComfyUI 在线${data.version ? ` · v${data.version}` : ''}${device ? ` · ${device.name}` : ''}`);
      } else {
        push('err', data.error || 'ComfyUI 未启动或地址不可达');
      }
    } catch (err) {
      const message = errorText(err);
      setComfyStatus({ loading: false, error: message });
      push('err', `ComfyUI 检测失败：${message}`);
    }
  };

  // 进入「本地引擎」小节时自动检测一次（Ollama / ComfyUI），避免空白
  useEffect(() => {
    if (section !== 'local') return;
    if (!ollamaCheck) void checkOllama();
    if (!comfyStatus) void checkComfy();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section]);

  const comfyWorkflowDir = systemState.data ? `${systemState.data.paths.data}\\comfy-workflows` : 'data\\comfy-workflows';
  const dataDir = systemState.data?.paths.data ?? 'data';

  /**
   * 打开数据目录（Electron 桌面壳优先，浏览器降级为复制路径）。
   * subdir 省略时打开 data 根目录；桌面壳未注入 window.starnestDesktop 时走复制兜底。
   */
  const openDataDir = (subdir?: string) => {
    const bridge = desktopBridge();
    if (bridge?.openDataDir) {
      try {
        bridge.openDataDir(subdir);
        push('ok', subdir ? `已请求桌面壳打开 ${subdir} 目录` : '已请求桌面壳打开数据目录');
        return;
      } catch {
        /* 桌面壳调用失败时回落到复制路径 */
      }
    }
    const target = subdir ? `${dataDir}\\${subdir}` : dataDir;
    void copyToClipboard(target, subdir ? '工作流目录路径' : '数据目录路径');
  };

  const openComfyWorkflowsDir = () => openDataDir('comfy-workflows');

  /* ---------------------------------------------------------------- 数据与目录 */

  const [importBusy, setImportBusy] = useState(false);
  const [importPreview, setImportPreview] = useState<ImportPreview | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const handleImportFile = async (file: File) => {
    setImportBusy(true);
    try {
      const text = await file.text();
      setImportPreview(readImportPayload(text, file.name));
    } catch (err) {
      push('err', `导入失败：${errorText(err)}`);
    } finally {
      setImportBusy(false);
    }
  };

  const applyImport = async () => {
    if (!importPreview || importBusy) return;
    const preview = importPreview;
    setImportBusy(true);
    try {
      await updateSettings(preview.patch);
      setImportPreview(null);
      refreshModels();
      push('ok', `已导入 ${preview.keys.length} 项设置${preview.providerCount ? `；${preview.providerCount} 个厂商配置未自动创建` : ''}`);
    } catch (err) {
      push('err', `导入失败：${errorText(err)}`);
    } finally {
      setImportBusy(false);
    }
  };

  /* ---------------------------------------------------------------- 数据维护：媒体任务清理 + 小屋运行时 */

  const mediaJobsState = useAsync(() => get<MediaJobLite[]>('/api/media/jobs?limit=200'), []);
  const [houseHistoryOffset, setHouseHistoryOffset] = useState(0);
  const [houseHistoryPageSize, setHouseHistoryPageSize] = useState(HOUSE_HISTORY_PAGE_SIZE);
  const houseStatsState = useAsync(
    () => get<HouseStats>(`/api/house/stats?limit=${houseHistoryPageSize}&offset=${houseHistoryOffset}`),
    [houseHistoryOffset, houseHistoryPageSize],
  );
  const houseSettingsState = useAsync(() => get<HouseSettings>('/api/house/settings'), []);
  const [houseActivityBusy, setHouseActivityBusy] = useState(false);

  /** 保存小屋自动活动设置（kv house.autoActivityMs，后端热生效）；env 覆盖时只读 */
  const saveHouseActivity = async (ms: number | null) => {
    if (houseActivityBusy) return;
    const current = houseSettingsState.data;
    if (current?.source === 'env') {
      push('info', '当前由环境变量 STARNEST_HOUSE_AUTO_ACTIVITY_MS 控制，设置页不可改');
      return;
    }
    setHouseActivityBusy(true);
    try {
      await patch<HouseSettings>('/api/house/settings', { autoActivityMs: ms });
      const effective = ms ?? (current?.envMs ?? 0);
      const message =
        ms === null
          ? '已清除小屋自动活动设置（恢复继承环境/默认）'
          : ms === 0
            ? '已关闭小屋自动找事做'
            : `保存成功：小鱼将每 ${Math.round(ms / 60000)} 分钟自己找事做（生效 ${Math.round((effective || ms) / 60000)} 分钟档）`;
      push('ok', message);
      houseSettingsState.reload();
      houseStatsState.reload();
    } catch (err) {
      push('err', `保存小屋设置失败：${errorText(err)}`);
    } finally {
      setHouseActivityBusy(false);
    }
  };
  const [clearJobsOpen, setClearJobsOpen] = useState(false);
  const [clearJobsScope, setClearJobsScope] = useState<ClearScope>('all');
  const [clearJobsBusy, setClearJobsBusy] = useState(false);
  const [clearJobsProgress, setClearJobsProgress] = useState<{ done: number; total: number } | null>(null);

  const openClearJobs = (scope: ClearScope) => {
    if (clearJobsBusy) return;
    setClearJobsScope(scope);
    setClearJobsOpen(true);
  };

  const clearMediaJobs = async () => {
    if (clearJobsBusy) return;
    const scope = clearJobsScope;
    const scopeLabel = CLEAR_SCOPE_META[scope].label;
    const kindQuery = scope === 'all' ? '' : `&kind=${scope}`;
    setClearJobsBusy(true);
    setClearJobsProgress({ done: 0, total: 0 });
    let removed = 0;
    let failed = 0;
    try {
      // 后端 GET 最多返回 200 条；分批循环直到该范围清空（最多 10 批，防止异常情况下无限循环）
      for (let round = 0; round < 10; round += 1) {
        const jobs = await get<MediaJobLite[]>(`/api/media/jobs?limit=200${kindQuery}`);
        if (!jobs.length) break;
        setClearJobsProgress({ done: removed, total: removed + jobs.length });
        for (const job of jobs) {
          try {
            await del(`/api/media/jobs/${job.id}`);
            removed += 1;
          } catch {
            failed += 1;
          }
          setClearJobsProgress((prev) => (prev ? { ...prev, done: removed } : prev));
        }
        if (jobs.length < 200) break;
      }
      mediaJobsState.reload();
      setClearJobsOpen(false);
      push(
        failed ? 'err' : 'ok',
        `已清理${scopeLabel} ${removed} 个${failed ? `，${failed} 个失败（可重试）` : ''}；对应生成物文件已一并删除`,
      );
    } catch (err) {
      push('err', `清理${scopeLabel}失败：${errorText(err)}`);
    } finally {
      setClearJobsBusy(false);
      setClearJobsProgress(null);
    }
  };

  /* ---------------------------------------------------------------- 数据与目录 */

  const [resetOpen, setResetOpen] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);

  const buildExportPayload = () => {
    const providers = (providersState.data ?? []).map((provider) => ({
      name: provider.name,
      kind: provider.kind,
      baseUrl: provider.baseUrl,
      enabled: provider.enabled,
      presetId: provider.presetId,
      models: provider.models,
      hasKey: provider.hasKey,
    }));
    return {
      app: systemState.data?.app ?? 'StarNest',
      version: systemState.data?.version,
      exportedAt: new Date().toISOString(),
      note: '不含 API Key。密钥只保存在本机 data/starnest.db，请另行备份。',
      settings,
      providers,
    };
  };

  const exportSettings = () => {
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(
      now.getHours(),
    ).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
    const blob = new Blob([JSON.stringify(buildExportPayload(), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `starnest-settings-${stamp}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    push('ok', '设置已导出为 JSON（不含 API Key）');
  };

  /** 复制导出 JSON 到剪贴板（导入/备份时比下载文件更顺手） */
  const copyExportJson = () => {
    void copyToClipboard(JSON.stringify(buildExportPayload(), null, 2), '设置 JSON');
  };

  const resetToDefaults = async () => {
    if (resetBusy) return;
    const mockProvider = (providersState.data ?? []).find((provider) => provider.kind === 'mock');
    const defaults: Partial<AppSettings> = {
      userName: '旅行者',
      assistantTone: 'warm',
      theme: 'aurora',
      petEnabled: true,
      petRoommateId: ROOMMATES[0]?.id ?? 'shenxue',
      petSize: 'm',
      petAlwaysOnTop: true,
      blenderPath: '',
      workspacePath: '',
      telemetry: false,
      onboarded: false,
      ...(mockProvider
        ? {
            defaultChatProviderId: mockProvider.id,
            defaultChatModel: 'nest-pro',
            defaultImageProviderId: mockProvider.id,
            defaultImageModel: 'nest-pixel',
            defaultVideoProviderId: mockProvider.id,
            defaultVideoModel: 'nest-motion',
            defaultDocProviderId: mockProvider.id,
            defaultDocModel: 'nest-pro',
          }
        : {}),
    };
    setResetBusy(true);
    try {
      const next = await updateSettings(defaults);
      setUserNameDraft(next.userName ?? '');
      setBlenderDraft(next.blenderPath ?? '');
      setResetOpen(false);
      push('ok', '已恢复默认设置');
    } catch (err) {
      push('err', `恢复默认失败：${errorText(err)}`);
    } finally {
      setResetBusy(false);
    }
  };

  /* ================================================================ 渲染：导航 */

  const renderNav = () => (
    <nav className="settings-nav" aria-label="设置分区">
      <div className="settings-nav-heading">设置分区</div>
      {SECTION_DEFS.map((item) => (
        <button
          key={item.key}
          type="button"
          className={section === item.key ? 'active' : ''}
          onClick={() => setSection(item.key)}
          aria-current={section === item.key ? 'page' : undefined}
        >
          <Icon name={item.icon} size={15} />
          <span>{item.label}</span>
          {item.key === 'providers' ? <span className="settings-nav-count">{providersState.data?.length ?? 0}</span> : null}
        </button>
      ))}
      <div className="settings-nav-foot">
        密钥只存本机 · 无遥测
        <br />
        不填密钥也能用演示引擎
      </div>
    </nav>
  );

  /* ================================================================ 渲染：厂商列表 */

  const renderProviderRow = (provider: SanitizedProvider) => {
    const meta = KIND_META[provider.kind];
    const local = isLocalProvider(provider);
    const test = tests[provider.id];
    const showKeyChip = provider.kind !== 'mock';
    const modelSummary = provider.models
      .slice(0, 3)
      .map((model) => model.label || model.id)
      .join('、');
    return (
      <div key={provider.id} className={`provider-row ${provider.enabled ? '' : 'is-off'}`}>
        <div className="provider-logo" title={`${meta.label}${local ? ' · 本地' : ' · 云端'}`}>
          <Icon name={meta.icon} size={17} />
        </div>
        <div className="provider-main">
          <div className="provider-name">
            <span>{provider.name}</span>
            <Chip>{meta.label}</Chip>
            <Chip tone={local ? 'ok' : 'default'}>{local ? '本地 · 免密钥' : '云端'}</Chip>
            {provider.kind === 'mock' ? (
              <Chip tone="accent" icon="spark">
                常驻可用
              </Chip>
            ) : null}
            {provider.enabled ? null : <Chip tone="warn">已停用</Chip>}
          </div>
          <div className="provider-url" title={provider.baseUrl}>
            {provider.baseUrl}
          </div>
          <div className="provider-models" title={provider.models.map((model) => `${model.id} · ${model.label}`).join('\n')}>
            {provider.models.length} 个模型
            {modelSummary ? ` · ${modelSummary}${provider.models.length > 3 ? ' 等' : ''}` : ''}
          </div>
          <div className="provider-badges">
            {provider.kind === 'mock' ? (
              <Chip tone="ok" icon="check">
                无需密钥
              </Chip>
            ) : showKeyChip ? (
              provider.hasKey ? (
                <span title="只显示脱敏预览，接口不会返回明文">
                  <Chip tone="ok" icon="check">
                    密钥 {provider.keyPreview || '已保存'}
                  </Chip>
                </span>
              ) : (
                <Chip tone="warn">未填密钥</Chip>
              )
            ) : null}
            {test?.loading ? (
              <Chip>
                <span className="spinner" /> 测试中…
              </Chip>
            ) : test && test.ok !== undefined ? (
              <span className="provider-status-chip" title={test.message}>
                <Chip tone={test.ok ? 'ok' : 'err'} icon={test.ok ? 'check' : 'close'}>
                  {test.ok ? `连接正常 · ${test.latencyMs ?? 0}ms` : truncateText(test.message ?? '连接失败', 56)}
                </Chip>
              </span>
            ) : null}
            {test?.ok && local && test.message ? (
              <span className="provider-status-chip" title={test.message}>
                <Chip tone="accent" icon="cpu">
                  {truncateText(test.message, 48)}
                </Chip>
              </span>
            ) : null}
          </div>
        </div>
        <div className="provider-actions">
          <span className={isPending(`toggle:${provider.id}`) ? 'busy-wrap' : ''} title={provider.enabled ? '停用该厂商' : '启用该厂商'}>
            <Switch on={provider.enabled} onChange={(next) => toggleProvider(provider, next)} />
          </span>
          <Button
            size="sm"
            icon="play"
            loading={Boolean(test?.loading)}
            disabled={Boolean(test?.loading)}
            onClick={() => void runTest(provider)}
            title="调用 POST /api/providers/:id/test 检测连通性"
          >
            测试
          </Button>
          {canSyncLocalModels(provider) ? (
            <Button
              size="sm"
              icon="refresh"
              loading={syncingProviderId === provider.id}
              disabled={Boolean(syncingProviderId)}
              onClick={() => void syncLocalModels(provider)}
              aria-label={`同步 ${provider.name} 的本地模型`}
              title="测试连接并读取本机已安装模型，合并进当前模型列表（保留自定义项）"
            >
              同步本地模型
            </Button>
          ) : null}
          <Button size="sm" icon="gear" onClick={() => openEditModal(provider)}>
            编辑
          </Button>
          <Button
            size="sm"
            variant="danger"
            icon="trash"
            className="btn-icon"
            aria-label="删除该厂商"
            title="删除该厂商"
            onClick={() => setDeleteTarget(provider)}
          />
        </div>
      </div>
    );
  };

  const renderProvidersSection = () => {
    const providers = providersState.data ?? [];
    const keyedCount = providers.filter((provider) => provider.hasKey).length;
    const query = providerQuery.trim().toLowerCase();
    const matches = (provider: SanitizedProvider) => {
      if (!query) return true;
      return [provider.name, provider.kind, provider.baseUrl, provider.note ?? '', ...provider.models.map((model) => `${model.id} ${model.label}`)]
        .join(' ')
        .toLowerCase()
        .includes(query);
    };
    const filteredProviders = providers.filter(matches);
    const providerGroups = [
      {
        key: 'local',
        title: '本地引擎',
        hint: '本地 · 免密钥（Ollama / LM Studio / 自建端点）',
        icon: 'terminal' as IconName,
        items: filteredProviders.filter(isLocalProvider),
      },
      {
        key: 'cloud',
        title: '云端 API',
        hint: '需要网络与 API Key',
        icon: 'bolt' as IconName,
        items: filteredProviders.filter((provider) => !isLocalProvider(provider)),
      },
    ];
    return (
      <>
        <div className="settings-bar">
          <div className="settings-bar-stats">
            <div className="settings-bar-stat">
              <b>{models.length}</b>
              <span>个可用模型</span>
            </div>
            <span className="settings-bar-divider" aria-hidden />
            <div className="settings-bar-stat">
              <b>{providers.length}</b>
              <span>个厂商</span>
            </div>
          </div>
          <div className="settings-bar-note">
            演示引擎常驻：不填任何密钥也能跑通对话 / 文档 / 图像 / 视频 / 3D 全流程。
            {keyedCount ? ` 已有 ${keyedCount} 个厂商填好密钥。` : ''}
          </div>
          <div className="settings-bar-actions">
            <Button icon="play" loading={testingAll} disabled={!providers.length || testingAll} onClick={() => void testAllProviders()}>
              测试全部
            </Button>
            <Button variant="primary" icon="plus" onClick={openAddModal}>
              添加厂商
            </Button>
          </div>
        </div>

        <Card
          title={
            <>
              <Icon name="cpu" size={15} /> 已添加厂商
            </>
          }
          extra={
            <span className="row" style={{ gap: 6 }}>
              <Chip>{providers.length} 个</Chip>
              <Button size="sm" variant="ghost" icon="refresh" onClick={() => providersState.reload()} title="重新读取厂商列表">
                刷新
              </Button>
            </span>
          }
        >
          {providersState.loading && !providers.length ? (
            <div className="settings-loading">
              <span className="spinner" /> 正在读取厂商列表…
            </div>
          ) : providersState.error ? (
            <Empty
              icon="cpu"
              title="厂商列表读取失败"
              description={providersState.error}
              action={
                <Button size="sm" icon="refresh" onClick={() => providersState.reload()}>
                  重试
                </Button>
              }
            />
          ) : providers.length ? (
            <>
              <div className="provider-toolbar">
                <input
                  className="input provider-search"
                  value={providerQuery}
                  placeholder="搜索厂商 / 模型 / 地址…"
                  aria-label="搜索厂商"
                  onChange={(event) => setProviderQuery(event.target.value)}
                />
                <Chip>
                  {filteredProviders.length}/{providers.length}
                </Chip>
                {providerQuery ? (
                  <Button size="sm" variant="ghost" icon="close" onClick={() => setProviderQuery('')}>
                    清空
                  </Button>
                ) : null}
              </div>
              {filteredProviders.length ? (
                <div className="provider-groups">
                  {providerGroups.map((group) => {
                    const collapsed = providerGroupCollapsed[group.key] === true;
                    if (!group.items.length && query) return null;
                    return (
                      <div className="provider-group" key={group.key}>
                        <button
                          type="button"
                          className="provider-group-head"
                          onClick={() => toggleProviderGroup(group.key)}
                          aria-expanded={!collapsed}
                        >
                          <Icon name={group.icon} size={13} />
                          <strong>{group.title}</strong>
                          <Chip>{group.items.length} 个</Chip>
                          <span className="tiny muted">{group.hint}</span>
                          <span className="spacer" />
                          <span className="tiny muted">{collapsed ? '展开' : '收起'}</span>
                        </button>
                        {collapsed ? null : <div className="settings-providers">{group.items.map(renderProviderRow)}</div>}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <Empty
                  icon="cpu"
                  title="没有匹配的厂商"
                  description={`没有找到包含「${providerQuery.trim()}」的厂商或模型`}
                  action={
                    <Button size="sm" icon="close" onClick={() => setProviderQuery('')}>
                      清空搜索
                    </Button>
                  }
                />
              )}
            </>
          ) : (
            <Empty
              icon="cpu"
              title="还没有添加厂商"
              description="从内置预设挑一个，或接入自定义 OpenAI 兼容端点；也可以直接用演示引擎。"
              action={
                <Button icon="plus" onClick={openAddModal}>
                  添加厂商
                </Button>
              }
            />
          )}
        </Card>

        <div className="settings-note">
          <Icon name="bolt" size={14} />
          <div>
            密钥只保存在本机 <code>data/starnest.db</code>，接口永远只返回 <code>hasKey</code> / 脱敏后的{' '}
            <code>keyPreview</code>，页面不回显明文。删掉厂商会一并删除它的密钥；「测试全部」会真的向每个厂商发一次请求，远程厂商没有密钥时会直接返回提示。
          </div>
        </div>
      </>
    );
  };

  /* ================================================================ 渲染：默认模型 */

  const renderDefaultsSection = () => (
    <>
      <Card title={<><Icon name="bolt" size={15} /> 四类任务的默认模型</>}>
        <div className="settings-split">
          {DEFAULT_TARGETS.map((target) => {
            const resolved = resolveDefault(target);
            const pendingKey = `default:${target.key}`;
            return (
              <div key={target.key} className="default-model-block">
                <div className="default-model-head">
                  <Icon name={target.icon} size={14} />
                  <span>{target.label}</span>
                  <span className="spacer" />
                  {resolved.fallback && resolved.model ? <Chip tone="warn">自动回退</Chip> : <Chip tone="ok">已固定</Chip>}
                </div>
                <div className={isPending(pendingKey) ? 'busy-wrap' : ''}>
                  <ModelPicker
                    capability={target.capability}
                    value={resolved.selection}
                    onChange={(selection) => changeDefaultModel(target, selection)}
                  />
                </div>
                <div className="default-model-effective" title={resolved.model ? `${resolved.model.providerName} · ${resolved.model.label}` : '暂无可用模型'}>
                  {resolved.model ? `当前生效：${resolved.model.providerName} · ${resolved.model.label}` : '暂无支持该能力的模型'}
                  {resolved.fallback && resolved.model ? '（原值不可用，已自动回退）' : ''}
                </div>
                <div className="tiny muted">{target.hint}</div>
              </div>
            );
          })}
        </div>
      </Card>
      <div className="settings-note">
        <Icon name="spark" size={14} />
        <div>
          默认模型只是「新建任务时的初始选择」——工作室里仍可临时切换，不会改动这里的设置。保存后会立即写入 <code>PATCH /api/settings</code>，无需刷新页面。
          不填厂商密钥时，默认使用演示引擎的模型。
        </div>
      </div>
    </>
  );

  /* ================================================================ 渲染：创作引擎 */

  const renderEnginesSection = () => {
    const comfy = comfyStatus?.data;
    const comfyDevices = comfy?.devices ?? [];
    const comfyCheckpoints = comfy?.checkpoints ?? comfy?.models?.checkpoints ?? [];
    const recommended = comfy?.recommended;
    const recTiers = recommended?.tiers ?? [];
    const detectedTier = recommended?.tier ?? 0;
    const activeTier =
      recTiers.find((tier) => tier.vramGb === (comfyTier ?? detectedTier)) ?? recommended?.profile ?? recTiers[0];
    const recCopyPayload = activeTier
      ? {
          vramGb: activeTier.vramGb,
          label: activeTier.label,
          note: activeTier.note,
          image: activeTier.image,
          anime: activeTier.anime,
          flux: activeTier.flux,
          video: activeTier.video,
        }
      : null;
    return (
      <>
        <Card
          title={
            <>
              <Icon name="cube" size={15} /> Blender 渲染
            </>
          }
          extra={
            <Button size="sm" icon="refresh" loading={Boolean(blenderCheck?.loading)} onClick={() => void checkBlender()}>
              检测
            </Button>
          }
        >
          <div className="engine-block">
            <Field
              label="Blender 可执行文件路径（blenderPath）"
              hint="Windows 一般是 C:\Program Files\Blender Foundation\Blender 4.2\blender.exe；留空则尝试从 PATH 检测。"
            >
              <div className="settings-key-row">
                <input
                  className="input mono"
                  value={blenderDraft}
                  onChange={(event) => setBlenderDraft(event.target.value)}
                  placeholder="C:\Program Files\Blender Foundation\Blender 4.2\blender.exe"
                  spellCheck={false}
                />
                <Button
                  icon="check"
                  loading={isPending('blenderPath')}
                  disabled={blenderDraft.trim() === (settings.blenderPath ?? '')}
                  onClick={saveBlenderPath}
                >
                  保存路径
                </Button>
              </div>
            </Field>
            {blenderCheck?.loading ? (
              <div className="settings-loading" style={{ padding: '4px 0' }}>
                <span className="spinner" /> 正在检测 Blender…
              </div>
            ) : null}
            {blenderCheck?.data ? (
              <>
                <div className="engine-status">
                  <Chip tone={blenderCheck.data.installed ? 'ok' : 'warn'} icon={blenderCheck.data.installed ? 'check' : 'close'}>
                    {blenderCheck.data.installed ? '已安装' : '未检测到'}
                  </Chip>
                  {blenderCheck.data.version ? <Chip>{blenderCheck.data.version}</Chip> : null}
                  {blenderCheck.data.providerReady ? <Chip tone="accent">渲染就绪</Chip> : null}
                  {blenderCheck.data.path ? (
                    <>
                      <span className="mono">{blenderCheck.data.path}</span>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="copy"
                        aria-label="复制 Blender 路径"
                        title="复制 Blender 路径"
                        onClick={() => void copyToClipboard(blenderCheck.data?.path ?? '', 'Blender 路径')}
                      />
                    </>
                  ) : null}
                </div>
                <div className="tiny muted">{blenderCheck.data.message}</div>
              </>
            ) : null}
            {blenderCheck?.error ? <div className="settings-form-error">{blenderCheck.error}</div> : null}
            {!blenderCheck ? (
              <div className="tiny muted">
                保存路径后点「检测」，会调用 <code>GET /api/3d/status</code> 实际验证；没装 Blender 时 3D 工作室会回退到演示预览图，流程照样能走通。
              </div>
            ) : null}
          </div>
        </Card>

        <div className="engine-grid">
          <Card
            title={
              <>
                <Icon name="image" size={15} /> ComfyUI（本地图像 / 视频）
              </>
            }
            extra={
              <Button size="sm" icon="refresh" loading={Boolean(comfyStatus?.loading)} onClick={() => void checkComfy()}>
                检测连接
              </Button>
            }
          >
            <div className="engine-block">
              <Field
                label="ComfyUI Base URL"
                hint="默认 http://127.0.0.1:8188。保存会写入 ComfyUI 厂商配置；NVIDIA（CUDA）或 AMD（ROCm）本地显卡都建议与星巢跑在同一台机器。"
              >
                <div className="settings-key-row">
                  <input
                    className="input mono"
                    value={comfyBaseDraft}
                    spellCheck={false}
                    placeholder={DEFAULT_COMFY_BASE_URL}
                    onChange={(event) => setComfyBaseDraft(event.target.value)}
                  />
                  <Button
                    icon="check"
                    loading={isPending('comfyBaseUrl')}
                    disabled={comfyBaseDraft.trim() === comfyBaseUrl}
                    onClick={saveComfyBaseUrl}
                  >
                    保存地址
                  </Button>
                </div>
              </Field>

              {comfyStatus?.loading ? (
                <div className="settings-loading" style={{ padding: '4px 0' }}>
                  <span className="spinner" /> 正在探测 ComfyUI（system_stats / object_info / queue）…
                </div>
              ) : null}
              {comfy ? (
                <>
                  <div className="engine-status">
                    <Chip tone={comfy.online ? 'ok' : 'warn'} icon={comfy.online ? 'check' : 'close'}>
                      {comfy.online ? '在线' : '离线'}
                    </Chip>
                    {comfy.version ? <Chip>ComfyUI {comfy.version}</Chip> : null}
                    <Chip tone={comfyCheckpoints.length ? 'ok' : 'warn'}>{comfyCheckpoints.length} 个 checkpoint</Chip>
                    <Chip>{comfy.templateCount ?? 0} 个工作流模板</Chip>
                    {comfy.queue ? (
                      <Chip>
                        队列 {comfy.queue.running} 运行 / {comfy.queue.pending} 排队
                      </Chip>
                    ) : null}
                    <span className="tiny muted mono">{comfy.baseUrl}</span>
                  </div>
                  {comfyDevices.length ? (
                    <div className="comfy-device-list">
                      {comfyDevices.map((device, index) => (
                        <div className="comfy-device" key={`${device.name}-${index}`}>
                          <span className="comfy-device-name">
                            <Icon name="cpu" size={13} /> {device.name || `GPU ${index + 1}`}
                          </span>
                          <span className="comfy-device-meta">
                            显存 {formatVram(device.vramTotal)}
                            {device.vramFree ? ` · 空闲 ${formatVram(device.vramFree)}` : ''}
                            {device.type ? ` · ${device.type}` : ''}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : comfy.online ? (
                    <div className="tiny muted">ComfyUI 没有返回显卡信息（/system_stats 为空）。</div>
                  ) : null}
                  {comfyCheckpoints.length ? (
                    <div className="comfy-chips">
                      <span className="tiny muted">checkpoint：</span>
                      {comfyCheckpoints.slice(0, 4).map((name) => (
                        <span className="comfy-chip" key={name} title={name}>
                          {name}
                        </span>
                      ))}
                      {comfyCheckpoints.length > 4 ? <span className="tiny muted">等 {comfyCheckpoints.length} 个</span> : null}
                    </div>
                  ) : comfy.online ? (
                    <div className="settings-note warn">
                      <Icon name="bolt" size={14} />
                      <div>
                        没有检测到 checkpoint。把模型放进 <code>ComfyUI/models/checkpoints</code> 后重新检测。
                      </div>
                    </div>
                  ) : null}
                  {recommended && activeTier ? (
                    <div className="comfy-rec" data-testid="comfy-recommended">
                      <div className="settings-subhead">
                        <span>
                          推荐参数 <span className="tiny muted">按显存自动分档，可直接复制</span>
                        </span>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="copy"
                          aria-label="复制推荐参数 JSON"
                          title="复制当前档位的生成参数 JSON"
                          onClick={() => void copyToClipboard(JSON.stringify(recCopyPayload, null, 2), '推荐参数 JSON')}
                        >
                          复制 JSON
                        </Button>
                      </div>
                      <div className="comfy-chips">
                        {recTiers.map((tier) => {
                          const active = activeTier.vramGb === tier.vramGb;
                          return (
                            <button
                              key={tier.vramGb}
                              type="button"
                              className={`comfy-tier ${active ? 'active' : ''}`}
                              aria-pressed={active}
                              title={tier.note ?? `${tier.vramGb}GB 推荐参数`}
                              onClick={() => setComfyTier(tier.vramGb)}
                            >
                              {tier.label ?? `${tier.vramGb}GB`}
                              {recommended.detectedVramGb && detectedTier === tier.vramGb ? ' · 本机' : ''}
                            </button>
                          );
                        })}
                        {recommended.detectedVramGb ? (
                          <span className="tiny muted">检测到 {recommended.detectedVramGb}GB 显存</span>
                        ) : (
                          <span className="tiny muted">未检测到显卡，先按最低档展示</span>
                        )}
                      </div>
                      {activeTier.note ? <div className="tiny muted">{activeTier.note}</div> : null}
                      <div className="comfy-rec-lines">
                        {COMFY_REC_LABELS.map(({ key, label }) => {
                          const line = formatComfyParams(activeTier[key]);
                          return line ? (
                            <div className="comfy-rec-line" key={key}>
                              <span className="comfy-rec-label">{label}</span>
                              <span title={line}>{line}</span>
                            </div>
                          ) : null;
                        })}
                      </div>
                      <div className="tiny muted">
                        这些参数可直接填进图像 / 视频工作室；「复制 JSON」得到{' '}
                        <code>{'{ vramGb, image, anime, flux, video }'}</code> 结构（32GB 卡走 32GB 档，16GB 笔记本建议 12GB 档）。
                      </div>
                    </div>
                  ) : null}
                  {comfy.error ? (
                    <div className="settings-note warn">
                      <Icon name="bolt" size={14} />
                      <div>{comfy.error}</div>
                    </div>
                  ) : null}
                </>
              ) : null}
              {comfyStatus?.error ? <div className="settings-form-error">{comfyStatus.error}</div> : null}
              {!comfyStatus ? (
                <div className="tiny muted">
                  点「检测连接」会调用 <code>GET /api/media/comfy/status</code>，读取显卡 / 显存 / checkpoint 与队列；ComfyUI 还没启动也可以先「保存地址」。
                </div>
              ) : null}

              <hr className="settings-divider" />
              <div className="settings-subhead">
                <span>
                  工作流模板目录 <span className="tiny muted">data/comfy-workflows/&lt;id&gt;.json</span>
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="folder"
                  onClick={openComfyWorkflowsDir}
                  aria-label="打开 ComfyUI 工作流目录"
                  title="桌面壳会直接打开 data/comfy-workflows；浏览器版点击复制路径"
                >
                  打开目录
                </Button>
              </div>
              <div className="engine-code">
                <code>{comfyWorkflowDir}</code>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="copy"
                  aria-label="复制 ComfyUI 工作流目录路径"
                  title="复制工作流目录路径"
                  onClick={() => void copyToClipboard(comfyWorkflowDir, '工作流目录路径')}
                />
              </div>
              <ol className="engine-steps">
                <li>
                  启动 ComfyUI：<code>python main.py --listen 127.0.0.1 --port 8188</code>（NVIDIA 用 cu128 版 torch，AMD 用 ROCm / ZLUDA 版，命令相同）。
                </li>
                <li>
                  在 ComfyUI 里调好工作流 →「Save (API Format)」导出 JSON → 放进上面的目录（<code>data/comfy-workflows/&lt;id&gt;.json</code>）。
                </li>
                <li>
                  图像 / 视频工作室会自动读取模板并注入提示词；也可以用 <code>PUT /api/media/comfy/templates/&lt;id&gt;</code> 导入或覆盖。
                </li>
                <li>
                  旧版单模板 <code>data/comfy-workflow.json</code> 仍兼容（只读，识别为 <code>custom</code> 模板）。
                </li>
              </ol>
              <div className="settings-note">
                <Icon name="bolt" size={14} />
                <div>
                  <strong>当前模板 {comfy?.templateCount ?? 4} 个</strong>
                  （内置兜底模板无需文件即可用）。本地引擎不需要 API Key；在「默认模型」里把图像默认模型指向 ComfyUI，图像 / 视频工作室就会优先使用它。
                </div>
              </div>
            </div>
          </Card>

          <Card title={<><Icon name="image" size={15} /> Stable Diffusion WebUI（本地）</>}>
            <div className="engine-block">
              <ol className="engine-steps">
                <li>启动时带 <code>--api</code> 参数：在 <code>webui-user.bat</code> 里设置 <code>set COMMANDLINE_ARGS=--api</code>。</li>
                <li>默认端口 <code>7860</code>，地址 <code>http://127.0.0.1:7860</code>（A1111 / Forge 通用）。</li>
                <li>内置预设已提供该厂商；启用后在「模型与厂商」里测试连接即可。</li>
                <li>WebUI 的模型切换仍在 WebUI 界面里做，星巢只负责提交生成请求。</li>
              </ol>
              <div className="settings-note">
                <Icon name="bolt" size={14} />
                <div>本地引擎都不需要 API Key；请在「默认模型」里把图像默认模型指向 ComfyUI / SD WebUI，图像工作室会优先使用它。</div>
              </div>
            </div>
          </Card>
        </div>

        <AgentSettings />
      </>
    );
  };

  /* ================================================================ 渲染：本地引擎 */

  const renderLocalEnginesSection = () => {
    const ollamaStatus = ollamaCheck?.status;
    const comfy = comfyStatus?.data;
    return (
      <>
        <div className="engine-grid">
          <Card
            title={
              <>
                <Icon name="cpu" size={15} /> Ollama（本地大模型）
              </>
            }
            extra={
              <Button size="sm" icon="refresh" loading={Boolean(ollamaCheck?.loading)} onClick={() => void checkOllama()}>
                重新检测
              </Button>
            }
          >
            <div className="engine-block">
              {ollamaCheck?.loading ? (
                <div className="settings-loading" style={{ padding: '4px 0' }}>
                  <span className="spinner" /> 正在检测 Ollama…
                </div>
              ) : null}
              {ollamaStatus ? (
                <>
                  <div className="engine-status">
                    <Chip tone={ollamaStatus.ok ? 'ok' : 'warn'} icon={ollamaStatus.ok ? 'check' : 'close'}>
                      {ollamaStatus.ok ? '在线' : '离线'}
                    </Chip>
                    {ollamaStatus.version ? <Chip>v{ollamaStatus.version}</Chip> : null}
                    <Chip tone={(ollamaStatus.models?.length ?? 0) ? 'ok' : 'warn'}>{ollamaStatus.models?.length ?? 0} 个模型</Chip>
                    <span className="tiny muted mono">{ollamaProvider?.baseUrl ?? 'http://127.0.0.1:11434'}</span>
                  </div>
                  <div className="tiny muted">{ollamaStatus.message}</div>
                  {ollamaStatus.models?.length ? (
                    <div className="comfy-chips">
                      <span className="tiny muted">已安装：</span>
                      {ollamaStatus.models.slice(0, 8).map((name) => (
                        <span className="comfy-chip" key={name} title={name}>
                          {name}
                        </span>
                      ))}
                      {ollamaStatus.models.length > 8 ? <span className="tiny muted">等 {ollamaStatus.models.length} 个</span> : null}
                    </div>
                  ) : null}
                  {ollamaStatus.ok && ollamaProvider ? (
                    <div className="row wrap">
                      <Button
                        size="sm"
                        icon="refresh"
                        loading={syncingProviderId === ollamaProvider.id}
                        disabled={Boolean(syncingProviderId)}
                        onClick={() => void syncLocalModels(ollamaProvider)}
                      >
                        同步本地模型
                      </Button>
                      <span className="tiny muted">把已安装模型合并进「模型与厂商 → Ollama」，保留已有自定义项</span>
                    </div>
                  ) : null}
                </>
              ) : null}
              {ollamaCheck?.error ? <div className="settings-form-error">{ollamaCheck.error}</div> : null}
              {!ollamaCheck ? <div className="tiny muted">进入本小节会自动检测一次，也可以点「重新检测」。</div> : null}
              <div className="settings-note">
                <Icon name="bolt" size={14} />
                <div>
                  启动服务：<code>ollama serve</code>（默认 <code>127.0.0.1:11434</code>）；拉取模型：<code>ollama pull qwen3:0.6b</code>；
                  GPU 加速由 Ollama 自动选择（NVIDIA 走 CUDA，AMD 走 ROCm / Vulkan）。检测成功后点「同步本地模型」即可把实际模型写入配置，再到「默认模型」选用。
                </div>
              </div>
            </div>
          </Card>

          <Card
            title={
              <>
                <Icon name="image" size={15} /> ComfyUI（本地图像 / 视频）
              </>
            }
            extra={
              <Button size="sm" icon="refresh" loading={Boolean(comfyStatus?.loading)} onClick={() => void checkComfy()}>
                重新检测
              </Button>
            }
          >
            <div className="engine-block">
              {comfyStatus?.loading ? (
                <div className="settings-loading" style={{ padding: '4px 0' }}>
                  <span className="spinner" /> 正在探测 ComfyUI…
                </div>
              ) : null}
              {comfy ? (
                <>
                  <div className="engine-status">
                    <Chip tone={comfy.online ? 'ok' : 'warn'} icon={comfy.online ? 'check' : 'close'}>
                      {comfy.online ? '在线' : '离线'}
                    </Chip>
                    {comfy.version ? <Chip>v{comfy.version}</Chip> : null}
                    <Chip>{comfy.templateCount ?? 0} 个模板</Chip>
                    <Chip>{comfy.checkpoints?.length ?? 0} 个 checkpoint</Chip>
                    {comfy.queue ? <Chip>队列 {comfy.queue.running} 运行 / {comfy.queue.pending} 排队</Chip> : null}
                    <span className="tiny muted mono">{comfy.baseUrl ?? comfyBaseUrl}</span>
                  </div>
                  {comfy.devices?.length ? (
                    <div className="comfy-device-list">
                      {comfy.devices.map((device, index) => (
                        <div className="comfy-device" key={`${device.name}-${index}`}>
                          <span className="comfy-device-name">
                            <Icon name="cpu" size={13} /> {device.name || `GPU ${index + 1}`}
                          </span>
                          <span className="comfy-device-meta">
                            显存 {formatVram(device.vramTotal)}
                            {device.vramFree ? ` · 空闲 ${formatVram(device.vramFree)}` : ''}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {comfy.error ? (
                    <div className="settings-note warn">
                      <Icon name="bolt" size={14} />
                      <div>{comfy.error}</div>
                    </div>
                  ) : null}
                </>
              ) : null}
              {comfyStatus?.error ? <div className="settings-form-error">{comfyStatus.error}</div> : null}
              {!comfyStatus ? <div className="tiny muted">进入本小节会自动检测一次，也可以点「重新检测」。</div> : null}
              <div className="settings-note">
                <Icon name="image" size={14} />
                <div>
                  完整配置（Base URL / 推荐参数 / 工作流模板目录）在「创作引擎 → ComfyUI」；本小节只做状态概览。
                </div>
              </div>
            </div>
          </Card>
        </div>
        <div className="settings-note">
          <Icon name="cpu" size={14} />
          <div>两个本地引擎都可以与星巢并行运行；Ollama 检测与 ComfyUI 探测只访问本机，不会上传数据。</div>
        </div>
      </>
    );
  };

  /* ================================================================ 渲染：外观 */

  const toneOption = TONE_OPTIONS.find((item) => item.value === settings.assistantTone) ?? TONE_OPTIONS[0];

  const renderAppearanceSection = () => (
    <>
      <Card title={<><Icon name="palette" size={15} /> 称呼与语气</>}>
        <div className="appearance-form">
          <div className="stack">
            <div className="profile-editor">
              <div className="profile-avatar-block">
                {settings.userAvatar ? (
                  <img className="profile-avatar" src={settings.userAvatar} alt="头像预览" />
                ) : (
                  <div className="profile-avatar profile-avatar-fallback">{(settings.userName || '旅')[0]}</div>
                )}
                <div className="profile-avatar-actions">
                  <label className="btn btn-ghost btn-sm profile-upload">
                    {userAvatarUploading ? '上传中…' : settings.userAvatar ? '更换头像' : '上传头像'}
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      disabled={userAvatarUploading}
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (file) void uploadUserAvatar(file);
                        event.target.value = '';
                      }}
                    />
                  </label>
                  {settings.userAvatar ? (
                    <Button size="sm" variant="ghost" icon="trash" onClick={clearUserAvatar} loading={isPending('profile:avatar')}>
                      移除
                    </Button>
                  ) : null}
                </div>
                <div className="tiny muted">PNG/JPG/WebP，≤4MB，建议正方形</div>
              </div>
              <div className="profile-fields">
                <Field label="身份 / 头衔" hint="显示在左侧栏名字下方，例如「创作者 · R9700」。">
                  <input
                    className="input"
                    value={userTitleDraft}
                    maxLength={32}
                    placeholder="创作者 / 独立开发者 / 旅行者…"
                    onChange={(event) => setUserTitleDraft(event.target.value)}
                  />
                </Field>
                <Field label="个人签名" hint="显示在个人资料区，最多 200 字。">
                  <textarea
                    className="textarea"
                    rows={3}
                    value={userBioDraft}
                    maxLength={200}
                    placeholder="写一句关于你 / 这个工作台的签名"
                    onChange={(event) => setUserBioDraft(event.target.value)}
                  />
                </Field>
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <Button variant="primary" icon="check" loading={isPending('profile')} onClick={saveProfile}>
                    保存资料
                  </Button>
                </div>
              </div>
            </div>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                saveUserName();
              }}
            >
              <Field label="怎么称呼你" hint="会出现在顶栏、对话气泡与欢迎语里；保存后不再显示「初次使用」提示。">
                <div className="settings-key-row">
                  <input
                    className="input"
                    value={userNameDraft}
                    maxLength={24}
                    placeholder="例如：旅行者"
                    onChange={(event) => setUserNameDraft(event.target.value)}
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    icon="check"
                    loading={isPending('userName')}
                    disabled={!userNameDraft.trim() || (userNameDraft.trim() === (settings.userName ?? '') && Boolean(settings.onboarded))}
                  >
                    保存
                  </Button>
                </div>
              </Field>
            </form>
            <Field label="助手语气" hint={toneOption.desc}>
              <div className={isPending('tone') ? 'busy-wrap' : ''}>
                <Segmented
                  value={settings.assistantTone}
                  options={TONE_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
                  onChange={changeTone}
                />
              </div>
            </Field>
          </div>
          <div className="settings-note" style={{ alignItems: 'flex-start' }}>
            <Icon name="book" size={14} />
            <div>
              语气与称呼会写进对话的系统提示（<code>src/server/routes/chat.ts</code>），对真实模型和演示引擎都生效。宿舍住客仍保留各自人格，这里的设置是「你」的偏好。
            </div>
          </div>
        </div>
      </Card>

      <Card title={<><Icon name="palette" size={15} /> 界面主题</>} extra={<Chip>{THEMES.find((item) => item.id === settings.theme)?.name ?? settings.theme}</Chip>}>
        <div className="theme-grid">
          {THEMES.map((theme) => {
            const active = settings.theme === theme.id;
            return (
              <button
                key={theme.id}
                type="button"
                className={`theme-card ${active ? 'active' : ''} ${isPending(`theme:${theme.id}`) ? 'busy-wrap' : ''}`}
                onClick={() => changeTheme(theme.id)}
                aria-pressed={active}
              >
                <span className="theme-dots" data-theme={theme.id} aria-hidden>
                  <span className="theme-dot" />
                  <span className="theme-dot" />
                  <span className="theme-dot" />
                </span>
                <span className="theme-card-name">
                  {active ? <Icon name="check" size={12} /> : null}
                  {theme.name}
                </span>
                <span className="theme-card-desc">{theme.desc}</span>
              </button>
            );
          })}
        </div>
        <div className="tiny muted" style={{ marginTop: 10 }}>
          点击立即保存并生效（由 <code>AppProvider</code> 写入 <code>document.documentElement.dataset.theme</code>），不需要重启应用。
        </div>
      </Card>
    </>
  );

  /* ================================================================ 渲染：桌宠 */

  const currentRoommate = ROOMMATES.find((roommate) => roommate.id === settings.petRoommateId);

  const renderPetSection = () => (
    <>
      <Card title={<><Icon name="heart" size={15} /> 桌宠形态</>}>
        <div className="settings-toggle-list">
          <div className="settings-toggle-row">
            <div className="settings-toggle-text">
              <strong>显示桌宠</strong>
              <span className="tiny muted">右下角常驻，点一下会说话、可以拖动换位置；关闭后不占屏幕，宿舍页面不受影响。</span>
            </div>
            <span className={isPending('pet:enabled') ? 'busy-wrap' : ''}>
              <Switch
                on={settings.petEnabled}
                onChange={(next) =>
                  void withPending('pet:enabled', async () => {
                    await saveSettings({ petEnabled: next }, next ? '桌宠已开启' : '桌宠已收起');
                  })
                }
              />
            </span>
          </div>
          <div className="settings-toggle-row">
            <div className="settings-toggle-text">
              <strong>桌宠名字</strong>
              <span className="tiny muted">
                默认跟随当前 AI 模型名（如 Qwen3.8-27B / DeepSeek），也可切回宿舍住客名；当前显示：
                {resolvePetDisplayName(settings, models, settings.petRoommateId || 'shenxue')}
              </span>
            </div>
            <Segmented
              value={settings.petNameMode ?? 'model'}
              options={[
                { value: 'model', label: '跟随 AI 模型' },
                { value: 'roommate', label: '住客名' },
              ]}
              onChange={(next) =>
                void withPending('pet:name', async () => {
                  await saveSettings({ petNameMode: next as 'model' | 'roommate' }, next === 'model' ? '桌宠名字已改为跟随 AI 模型' : '桌宠名字已切回住客名');
                })
              }
            />
          </div>
          <div className="settings-toggle-row">
            <div className="settings-toggle-text">
              <strong>桌面置顶</strong>
              <span className="tiny muted">
                浏览器里只是工作台内浮层；接入桌面壳（Electron / Tauri）后会真正置顶，不被其它窗口遮挡。
              </span>
            </div>
            <span className={isPending('pet:top') ? 'busy-wrap' : ''}>
              <Switch on={settings.petAlwaysOnTop} onChange={(next) => void withPending('pet:top', async () => { await saveSettings({ petAlwaysOnTop: next }, next ? '已记录置顶偏好（桌面壳生效）' : '已关闭桌面置顶偏好'); })} />
            </span>
          </div>
        </div>
      </Card>

      <Card title={<><Icon name="door" size={15} /> 绑定住客与尺寸</>}>
        <div className="pet-form-grid">
          <Field label="桌宠形象" hint={currentRoommate ? `${currentRoommate.title} · ${currentRoommate.bio}` : '选择一位宿舍住客作为桌宠形象'}>
            <div className={isPending('pet:roommate') ? 'busy-wrap' : ''}>
              <select
                className="select"
                value={settings.petRoommateId ?? ROOMMATES[0]?.id ?? ''}
                onChange={(event) => {
                  const roommateId = event.target.value;
                  const roommate = ROOMMATES.find((item) => item.id === roommateId);
                  void withPending('pet:roommate', async () => {
                    await saveSettings({ petRoommateId: roommateId }, `桌宠已换为「${roommate?.name ?? roommateId}」`);
                  });
                }}
              >
                {ROOMMATES.map((roommate) => (
                  <option key={roommate.id} value={roommate.id}>
                    {roommate.name} · {roommate.title}
                  </option>
                ))}
              </select>
            </div>
          </Field>
          <Field label="桌宠大小" hint="s / m / l 三档分别约 132 / 180 / 240 px 宽；素材包与内置立绘都会跟着缩放。">
            <div className={isPending('pet:size') ? 'busy-wrap' : ''}>
              <Segmented
                value={settings.petSize}
                options={[
                  { value: 's', label: '小 S' },
                  { value: 'm', label: '中 M' },
                  { value: 'l', label: '大 L' },
                ]}
                onChange={(next) =>
                  void withPending('pet:size', async () => {
                    await saveSettings({ petSize: next }, '桌宠尺寸已更新');
                  })
                }
              />
            </div>
          </Field>
        </div>
        <div className="settings-note">
          <Icon name="spark" size={14} />
          <div>
            住客名册来自 <code>src/shared/characters.ts</code> 的 <code>ROOMMATES</code>；下载了 aboutme-pets 素材包会播放精灵动画，否则回落到代码生成的 SVG 立绘。素材授权见「授权与致谢」。
          </div>
        </div>
      </Card>
    </>
  );

  /* ================================================================ 渲染：数据 */

  const pathRows: Array<{ label: string; icon: IconName; value?: string; hint: string; openSubdir?: string }> = [
    {
      label: '数据目录',
      icon: 'folder',
      value: systemState.data?.paths.data,
      hint: 'SQLite 数据库、上传与运行时数据',
      openSubdir: '',
    },
    { label: '生成物', icon: 'image', value: systemState.data?.paths.media, hint: '图像 / 视频 / 3D 渲染，对外 /media/…' },
    { label: '工作区', icon: 'code', value: systemState.data?.paths.workspace, hint: '代码工作室沙箱目录' },
    { label: '导出目录', icon: 'download', value: systemState.data?.paths.exports, hint: '文档导出的 Markdown，对外 /api/exports/…' },
    {
      label: 'ComfyUI 工作流',
      icon: 'image',
      value: systemState.data ? `${systemState.data.paths.data}\\comfy-workflows` : undefined,
      hint: '自定义 ComfyUI 模板目录（<id>.json）',
      openSubdir: 'comfy-workflows',
    },
  ];

  const renderDataSection = () => {
    const jobs = mediaJobsState.data ?? [];
    const jobCounts = jobs.reduce<Record<string, number>>((acc, job) => {
      acc[job.kind] = (acc[job.kind] ?? 0) + 1;
      return acc;
    }, {});
    const house = houseStatsState.data;
    const houseRuntime = house?.runtime;
    const houseCache = house?.cache;
    const autoActivity = houseRuntime?.autoActivity;
    const houseSettings = houseSettingsState.data;
    const housePresets = houseSettings?.presets?.length ? houseSettings.presets : HOUSE_ACTIVITY_FALLBACK_PRESETS;
    const configuredMs = houseSettings?.autoActivityMs ?? null;
    const effectiveMs = houseSettings?.effectiveMs ?? autoActivity?.intervalMs ?? 0;
    const envLocked = houseSettings?.source === 'env';
    const sourceLabel = envLocked
      ? '环境变量 STARNEST_HOUSE_AUTO_ACTIVITY_MS'
      : houseSettings?.source === 'kv'
        ? '设置页（kv house.autoActivityMs）'
        : '默认（未设置）';
    const effectiveMinutes = effectiveMs > 0 ? Math.round(effectiveMs / 60000) : 0;
    const activePresetMs = envLocked ? effectiveMs : configuredMs ?? effectiveMs;
    const historyTotal = house?.historyTotal ?? house?.history?.length ?? 0;
    const historyLimit = house?.historyLimit ?? HOUSE_HISTORY_PAGE_SIZE;
    const historyOffset = house?.historyOffset ?? houseHistoryOffset;
    const historyPage = Math.floor(historyOffset / Math.max(1, historyLimit)) + 1;
    const historyPages = Math.max(1, Math.ceil(historyTotal / Math.max(1, historyLimit)));
    const canPrevPage = historyOffset > 0;
    const canNextPage = historyOffset + historyLimit < historyTotal;
    const cacheHits = (houseCache?.listHits ?? 0) + (houseCache?.themeHits ?? 0);
    const cacheMisses = (houseCache?.listMisses ?? 0) + (houseCache?.themeMisses ?? 0);
    const cacheRate = cacheHits + cacheMisses ? Math.round((cacheHits / (cacheHits + cacheMisses)) * 100) : 0;
    return (
    <>
      <Card
        title={<><Icon name="folder" size={15} /> 本机目录</>}
        extra={
          <div className="settings-actions">
            <Chip>{systemState.data ? `Node ${systemState.data.node}` : '读取环境…'}</Chip>
            <Button size="sm" variant="ghost" icon="refresh" onClick={() => systemState.reload()}>
              刷新
            </Button>
          </div>
        }
      >
        {systemState.loading && !systemState.data ? (
          <div className="settings-loading">
            <span className="spinner" /> 正在读取系统信息…
          </div>
        ) : systemState.error ? (
          <Empty
            icon="folder"
            title="系统信息读取失败"
            description={systemState.error}
            action={
              <Button size="sm" icon="refresh" onClick={() => systemState.reload()}>
                重试
              </Button>
            }
          />
        ) : (
          <div className="path-list">
            {pathRows.map((row) => (
              <div key={row.label} className="path-row">
                <div className="path-label">
                  <Icon name={row.icon} size={14} />
                  {row.label}
                </div>
                <div className="path-value" title={row.value ?? ''}>
                  {row.value ?? '（未知）'}
                </div>
                <span className="path-actions">
                  {row.openSubdir !== undefined ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="folder"
                      disabled={!row.value}
                      onClick={() => openDataDir(row.openSubdir || undefined)}
                      aria-label={`打开${row.label}`}
                      title="桌面壳直接打开目录；浏览器版复制路径"
                    >
                      打开
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="copy"
                    disabled={!row.value}
                    onClick={() => void copyToClipboard(row.value ?? '', `${row.label}路径`)}
                    title={`复制${row.label}路径`}
                  >
                    复制
                  </Button>
                </span>
              </div>
            ))}
          </div>
        )}
        <div className="data-meta" style={{ marginTop: 12 }}>
          {systemState.data ? (
            <>
              <Chip icon="cpu">
                {systemState.data.app} v{systemState.data.version}
              </Chip>
              <Chip>
                {systemState.data.platform} / {systemState.data.arch}
              </Chip>
              <span className="tiny muted mono" title={systemState.data.cwd}>
                cwd: {systemState.data.cwd}
              </span>
            </>
          ) : (
            <span className="tiny muted">目录信息来自 GET /api/system/info</span>
          )}
        </div>
        <div className="settings-note" style={{ marginTop: 12 }}>
          <Icon name="bolt" size={14} />
          <div>
            <strong>所有数据都在本机，不上传。</strong>
            对话、文档、生成物、工作区与密钥全部在 <code>data/</code> 与 <code>workspace/</code> 里；除你主动配置的厂商 API 调用外没有网络请求，
            <code>settings.telemetry</code> 固定为 false。
          </div>
        </div>
      </Card>

      <Card
        title={<><Icon name="spark" size={15} /> 小屋运行时</>}
        extra={
          <div className="settings-actions">
            <Chip tone={houseStatsState.error ? 'err' : house ? 'ok' : 'warn'}>
              {houseStatsState.error ? '读取失败' : house ? '诊断在线' : '读取中…'}
            </Chip>
            <Button size="sm" variant="ghost" icon="refresh" loading={houseStatsState.loading} onClick={() => houseStatsState.reload()}>
              刷新
            </Button>
          </div>
        }
      >
        {houseStatsState.loading && !house ? (
          <div className="settings-loading">
            <span className="spinner" /> 正在读取 GET /api/house/stats…
          </div>
        ) : houseStatsState.error ? (
          <Empty
            icon="spark"
            title="小屋诊断读取失败"
            description={houseStatsState.error}
            action={
              <Button size="sm" icon="refresh" onClick={() => houseStatsState.reload()}>
                重试
              </Button>
            }
          />
        ) : house ? (
          <div className="stack">
            <div className="data-meta">
              <Chip tone="accent" icon="spark">
                主题 {house.themes?.total ?? '—'}（内置 {house.themes?.builtin ?? '—'} · 精灵图 {house.themes?.sprite ?? '—'} ·
                视频 {house.themes?.video ?? '—'} · 节点 {house.themes?.nodeTotal ?? '—'}）
              </Chip>
              <Chip>当前主题 {house.active?.themeName ?? '—'}</Chip>
              <Chip tone={houseRuntime?.loopEndAwait ? 'warn' : 'default'}>
                loopEndAwait {houseRuntime?.loopEndAwait ? 'true（等衔接点）' : 'false'}
              </Chip>
              <Chip>pendingTarget {houseRuntime?.pendingTarget ?? 'null'}</Chip>
              <Chip tone={houseRuntime?.returnTo ? 'warn' : 'default'}>returnTo {houseRuntime?.returnTo ?? 'null'}</Chip>
              <Chip>SSE clients {houseRuntime?.clients ?? 0}</Chip>
              <Chip tone={cacheMisses && cacheRate < 60 ? 'warn' : 'ok'}>缓存命中 {cacheRate}%</Chip>
            </div>
            <div className="house-runtime-grid">
              <div className="house-runtime-block">
                <span className="tiny muted">当前节点</span>
                <strong>
                  {houseRuntime?.node_label ?? '—'}
                  {houseRuntime?.node_id ? `（${houseRuntime.node_id}）` : ''}
                </strong>
                <span className="tiny muted">
                  role {houseRuntime?.node_role ?? '—'} · loop {houseRuntime?.node_loop ? '是' : '否'} · seq{' '}
                  {houseRuntime?.seq ?? '—'}
                </span>
              </div>
              <div className="house-runtime-block">
                <span className="tiny muted">主题缓存</span>
                <strong>
                  {cacheHits} 命中 / {cacheMisses} 未命中
                </strong>
                <span className="tiny muted mono">
                  list {houseCache?.listHits ?? 0}/{houseCache?.listMisses ?? 0} · theme {houseCache?.themeHits ?? 0}/
                  {houseCache?.themeMisses ?? 0} · entries {houseCache?.summaryEntries ?? 0}/{houseCache?.themeEntries ?? 0} · 失效{' '}
                  {houseCache?.invalidations ?? 0}
                </span>
              </div>
              <div className="house-runtime-block">
                <span className="tiny muted">自动活动（autoActivity）</span>
                <strong>{effectiveMinutes > 0 ? `每 ${effectiveMinutes} 分钟` : '关闭'}</strong>
                <span className="tiny muted">
                  已触发 {autoActivity?.count ?? 0} 次 · 下次{' '}
                  {autoActivity?.nextAtIso ? formatTimestamp(Date.parse(autoActivity.nextAtIso)) : formatTimestamp(autoActivity?.nextAt)} ·
                  上次 {formatTimestamp(autoActivity?.lastAt)}
                </span>
              </div>
            </div>
            <Field
              label="小鱼多久自己找事做（house.autoActivityMs）"
              hint="选择后立即写入 kv 并热生效；来源 default/kv/env，env 覆盖时只读。"
            >
              <div className="house-activity">
                <div className="house-activity-options" role="group" aria-label="小屋自动活动间隔">
                  {housePresets.map((preset) => {
                    const active = activePresetMs === preset.ms;
                    return (
                      <button
                        key={preset.ms}
                        type="button"
                        className={`house-activity-chip ${active ? 'active' : ''}`}
                        aria-pressed={active}
                        disabled={envLocked || houseActivityBusy}
                        onClick={() => void saveHouseActivity(preset.ms)}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                  {houseActivityBusy ? <span className="spinner" /> : null}
                </div>
                <div className="row wrap">
                  <Chip tone={envLocked ? 'warn' : houseSettings?.source === 'kv' ? 'ok' : 'default'} icon={envLocked ? 'bolt' : 'check'}>
                    来源：{sourceLabel}
                  </Chip>
                  <Chip>
                    生效：{effectiveMinutes > 0 ? `每 ${effectiveMinutes} 分钟` : '关闭'}
                    {houseSettings?.envMs ? `（环境变量 ${houseSettings.envMs}ms）` : ''}
                  </Chip>
                  <Chip>{autoActivity?.enabled ? '自动活动运行中' : '自动活动未启用'}</Chip>
                  {configuredMs !== null && !envLocked ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="refresh"
                      loading={houseActivityBusy}
                      onClick={() => void saveHouseActivity(null)}
                      title="清除 kv 设置，恢复继承环境变量/默认"
                    >
                      清除（继承默认）
                    </Button>
                  ) : null}
                </div>
                {envLocked ? (
                  <div className="settings-note warn">
                    <Icon name="bolt" size={14} />
                    <div>
                      当前由环境变量 <code>STARNEST_HOUSE_AUTO_ACTIVITY_MS</code>（{houseSettings?.envMs ?? '—'}ms）覆盖，设置页只读；
                      清除环境变量并重启后端后可在此修改。
                    </div>
                  </div>
                ) : (
                  <div className="tiny muted">
                    立即写入 kv 并热生效（无需重启）；预设 {housePresets.map((preset) => preset.label).join(' / ')}。
                    「清除」会删除 kv 值、继承环境变量或默认关闭。
                  </div>
                )}
              </div>
            </Field>
            <details className="house-history-details">
              <summary className="house-history-summary">
                <span>
                  最近节点历史
                  <span className="tiny muted">最近 {historyTotal} 条 · 展开</span>
                </span>
                <span className="spacer" />
                <span className="tiny muted">
                  第 {historyPage}/{historyPages} 页 · 共 {historyTotal} 条（每页 {historyLimit}）
                </span>
              </summary>
              <div className="house-history-toolbar">
                <select
                  className="select"
                  style={{ width: 118 }}
                  value={houseHistoryPageSize}
                  aria-label="历史每页条数"
                  onChange={(event) => {
                    setHouseHistoryPageSize(Number(event.target.value));
                    setHouseHistoryOffset(0);
                  }}
                >
                  {[5, 8, 15].map((size) => (
                    <option key={size} value={size}>
                      每页 {size} 条
                    </option>
                  ))}
                </select>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!canPrevPage || houseStatsState.loading}
                  onClick={() => setHouseHistoryOffset(Math.max(0, historyOffset - historyLimit))}
                  aria-label="上一页节点历史"
                >
                  ← 上一页
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!canNextPage || houseStatsState.loading}
                  onClick={() => setHouseHistoryOffset(historyOffset + historyLimit)}
                  aria-label="下一页节点历史"
                >
                  下一页 →
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={historyOffset === 0 || houseStatsState.loading}
                  onClick={() => setHouseHistoryOffset(0)}
                  aria-label="回到最新节点历史"
                >
                  最新
                </Button>
              </div>
              <div className="house-history">
                {(house.history ?? []).map((entry) => (
                  <div className="house-history-row" key={`${entry.seq}-${entry.at}`}>
                    <span className="mono">#{entry.seq}</span>
                    <span>{entry.node_label ?? entry.node_id}</span>
                    <span className="tiny muted">
                      {entry.node_role ?? '—'} · {entry.source ?? '—'}
                    </span>
                    <span className="spacer" />
                    <span className="tiny muted mono">{formatTimestamp(entry.at)}</span>
                  </div>
                ))}
                {!house.history?.length ? <span className="tiny muted">暂无节点历史（打开小屋页后会有事件）。</span> : null}
              </div>
            </details>
            <div className="settings-note">
              <Icon name="bolt" size={14} />
              <div>
                诊断数据来自 <code>GET /api/house/stats?limit=&amp;offset=</code>（house 模块，只读，历史分页）；自动活动设置写入{' '}
                <code>PATCH /api/house/settings</code>（kv，热生效；环境变量 <code>STARNEST_HOUSE_AUTO_ACTIVITY_MS</code> 优先，覆盖时只读）。小屋本身在「宿舍 / 小屋」页操作。
              </div>
            </div>
          </div>
        ) : null}
      </Card>

      <Card title={<><Icon name="download" size={15} /> 备份与重置</>}>
        <div className="settings-split">
          <div className="default-model-block">
            <div className="settings-subhead">
              导出设置
              <Chip>JSON</Chip>
            </div>
            <div className="tiny muted">
              导出称呼、语气、主题、默认模型、桌宠偏好与厂商清单（含模型目录，<strong>不含 API Key</strong>），换机器时可以用来对照恢复。
            </div>
            <div className="row wrap">
              <Button icon="download" onClick={exportSettings}>
                下载设置 JSON
              </Button>
              <Button icon="copy" onClick={copyExportJson}>
                复制 JSON
              </Button>
            </div>
          </div>
          <div className="default-model-block">
            <div className="settings-subhead">
              导入设置
              <Chip>JSON</Chip>
            </div>
            <div className="tiny muted">
              读取「导出设置」生成的 JSON，校验后只写回称呼 / 语气 / 主题 / 默认模型 / 引擎路径 / 桌宠偏好；
              <strong>不会导入 API Key，也不会自动创建厂商</strong>。
            </div>
            <div>
              <input
                ref={importInputRef}
                type="file"
                accept="application/json,.json"
                hidden
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) void handleImportFile(file);
                }}
              />
              <Button icon="upload" loading={importBusy} onClick={() => importInputRef.current?.click()}>
                选择 JSON 导入
              </Button>
            </div>
          </div>
          <div className="default-model-block">
            <div className="settings-subhead">恢复默认设置</div>
            <div className="tiny muted">
              把称呼、语气、主题、默认模型、创作引擎路径与桌宠偏好恢复为初始值；<strong>不会删除</strong>厂商配置、对话、文档或工作区文件。
            </div>
            <div>
              <Button variant="danger" icon="refresh" onClick={() => setResetOpen(true)}>
                恢复默认
              </Button>
            </div>
          </div>
        </div>
      </Card>

      <Card
        title={<><Icon name="trash" size={15} /> 数据维护</>}
        extra={<Chip tone={jobs.length ? 'warn' : 'ok'}>{jobs.length} 个媒体任务</Chip>}
      >
        <div className="settings-split">
          <div className="default-model-block">
            <div className="settings-subhead">
              媒体任务与生成物
              <Chip>{jobs.length} 个</Chip>
            </div>
            <div className="tiny muted">
              逐个调用 <code>DELETE /api/media/jobs/:id</code> 清理任务记录（图像 / 视频 / 3D）并删除对应生成物文件，释放{' '}
              <code>data/media</code> 空间。<strong>删除后不可恢复</strong>，不影响对话、文档与工作区。
            </div>
            <div className="media-scope-list">
              {(['image', 'video', 'mesh'] as MediaJobKind[]).map((kind) => (
                <div className="media-scope-row" key={kind}>
                  <span className="media-scope-name">
                    <Icon name={CLEAR_SCOPE_META[kind].icon} size={13} /> {CLEAR_SCOPE_META[kind].label}
                  </span>
                  <Chip tone={jobCounts[kind] ? 'warn' : 'ok'}>{jobCounts[kind] ?? 0} 个</Chip>
                  <span className="spacer" />
                  <Button
                    size="sm"
                    variant="danger"
                    icon="trash"
                    disabled={!jobCounts[kind] || clearJobsBusy}
                    onClick={() => openClearJobs(kind)}
                  >
                    清理{CLEAR_SCOPE_META[kind].short}
                  </Button>
                </div>
              ))}
            </div>
            <div className="row wrap">
              <Button
                variant="danger"
                icon="trash"
                loading={clearJobsBusy}
                disabled={!jobs.length || clearJobsBusy}
                onClick={() => openClearJobs('all')}
              >
                清空全部媒体任务
              </Button>
              <Button icon="refresh" loading={mediaJobsState.loading} onClick={() => mediaJobsState.reload()}>
                刷新数量
              </Button>
            </div>
            {mediaJobsState.error ? <div className="settings-form-error">{mediaJobsState.error}</div> : null}
          </div>
          <div className="default-model-block">
            <div className="settings-subhead">ComfyUI 工作流目录</div>
            <div className="tiny muted">
              自定义模板放在 <code>data/comfy-workflows/&lt;id&gt;.json</code>；桌面壳会直接打开目录，浏览器版点击会复制路径。
            </div>
            <div className="engine-code">
              <code>{comfyWorkflowDir}</code>
              <Button
                size="sm"
                variant="ghost"
                icon="copy"
                aria-label="复制 ComfyUI 工作流目录路径"
                title="复制工作流目录路径"
                onClick={() => void copyToClipboard(comfyWorkflowDir, '工作流目录路径')}
              />
            </div>
            <div className="row wrap">
              <Button icon="folder" onClick={openComfyWorkflowsDir} aria-label="打开 data/comfy-workflows 目录">
                打开 data/comfy-workflows
              </Button>
            </div>
            <div className="tiny muted">
              当前模板 {comfyStatus?.data?.templateCount ?? 4} 个（内置兜底模板无需文件；可在「创作引擎 → ComfyUI」里检测 ComfyUI 并查看推荐参数）。
            </div>
          </div>
        </div>
      </Card>
    </>
    );
  };

  /* ================================================================ 渲染：授权 */

  const renderAboutSection = () => (
    <>
      <Card title={<><Icon name="heart" size={15} /> 桌宠素材与授权</>}>
        <div className="stack">
          <div className="settings-note warn">
            <Icon name="book" size={14} />
            <div>
              <strong>桌宠素材禁止商用。</strong>
              素材以 <strong>CC BY-NC-SA 4.0</strong>（署名 · 非商业性使用 · 相同方式共享）授权；公开使用（视频 / 表情包 / 开源 demo）必须署名
              aboutme-pets 与 crosspet / dsh-pet，二创需以相同协议共享。素材不随代码仓库分发，需本机按需下载。
            </div>
          </div>
          <div className="credit-grid">
            <div className="credit-card">
              <div className="credit-title">
                <Icon name="spark" size={14} /> 动作素材 · aboutme-pets
              </div>
              <div className="credit-desc">9 个 AI 角色动作包（精灵图动画，1040 个动作），桌宠最主要的素材来源。</div>
              <div className="credit-links">
                <a href="https://github.com/hunmer/aboutme-pets" target="_blank" rel="noreferrer">
                  github.com/hunmer/aboutme-pets ↗
                </a>
              </div>
            </div>
            <div className="credit-card">
              <div className="credit-title">
                <Icon name="palette" size={14} /> 基础立绘 · crosspet
              </div>
              <div className="credit-desc">桌宠基础立绘来源之一，与 aboutme-pets 动作包配合使用。</div>
              <div className="credit-links">
                <a href="https://github.com/lokicorvus/crosspet" target="_blank" rel="noreferrer">
                  github.com/lokicorvus/crosspet ↗
                </a>
              </div>
            </div>
            <div className="credit-card">
              <div className="credit-title">
                <Icon name="spark" size={14} /> dsh / dsh1 角色包
              </div>
              <div className="credit-desc">深雪与小窝使用的动作包；代码部分 MIT，素材另有非商用限制。</div>
              <div className="credit-links">
                <a href="https://github.com/PC2005-cloud/dsh-pet" target="_blank" rel="noreferrer">
                  github.com/PC2005-cloud/dsh-pet ↗
                </a>
              </div>
            </div>
            <div className="credit-card">
              <div className="credit-title">
                <Icon name="book" size={14} /> 授权协议全文
              </div>
              <div className="credit-desc">Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International。</div>
              <div className="credit-links">
                <a href="https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh" target="_blank" rel="noreferrer">
                  CC BY-NC-SA 4.0（中文） ↗
                </a>
              </div>
            </div>
          </div>
          <div className="license-line">
            <Chip tone="warn" icon="book">
              CC BY-NC-SA 4.0
            </Chip>
            <span>署名 · 非商业性使用 · 相同方式共享</span>
            <span className="tiny muted">素材管线文档：<code>docs/pets.md</code></span>
          </div>
        </div>
      </Card>

      <Card title={<><Icon name="spark" size={15} /> 内置内容与商标</>}>
        <div className="credit-grid">
          <div className="credit-card">
            <div className="credit-title">
              <Icon name="palette" size={14} /> 内置立绘由代码生成
            </div>
            <div className="credit-desc">
              9 位宿舍住客的 Q 版立绘由 <code>chibiSvg()</code>（<code>src/shared/characters.ts</code>）实时生成，没有使用第三方图片素材，可自由修改。
            </div>
          </div>
          <div className="credit-card">
            <div className="credit-title">
              <Icon name="cpu" size={14} /> 模型厂商商标
            </div>
            <div className="credit-desc">
              DeepSeek、通义千问、Kimi、GLM、豆包、OpenAI、Claude、Gemini、Ollama、ComfyUI、Blender 等名称与商标归各自所有者；星巢只做本地接口适配，不代表官方合作。
            </div>
          </div>
          <div className="credit-card">
            <div className="credit-title">
              <Icon name="code" size={14} /> 开源依赖
            </div>
            <div className="credit-desc">
              React 19、Vite 7、Fastify 5、zod、three.js、pdf.js、mammoth、SheetJS 等，遵循各自 MIT / Apache-2.0 等开源协议。
            </div>
          </div>
          <div className="credit-card">
            <div className="credit-title">
              <Icon name="bolt" size={14} /> 隐私边界
            </div>
            <div className="credit-desc">
              完全本地运行、无遥测；唯一外发请求是你配置的模型厂商 API 调用。密钥只保存在本机数据库，界面只显示脱敏预览。
            </div>
          </div>
        </div>
      </Card>
    </>
  );

  /* ================================================================ 渲染：弹窗 */

  const renderPresetCard = (preset: ProviderPreset) => {
    const addedCount = (providersState.data ?? []).filter((provider) => provider.presetId === preset.presetId).length;
    return (
      <button
        key={preset.presetId}
        type="button"
        className={`preset-card ${addPresetId === preset.presetId ? 'selected' : ''}`}
        onClick={() => selectPreset(preset)}
      >
        <span className="preset-card-head">
          <Icon name={KIND_META[preset.kind].icon} size={13} />
          <span>{preset.name}</span>
          {addedCount ? <span className="preset-added">已添加{addedCount > 1 ? ` ×${addedCount}` : ''}</span> : null}
        </span>
        <span className="preset-desc">{preset.description}</span>
        <span className="preset-meta">
          {preset.capabilities.slice(0, 5).map((capability) => (
            <span key={capability} className="preset-tag">
              {CAP_LABEL[capability] ?? capability}
            </span>
          ))}
          <span className={`preset-tag ${isLocalPreset(preset) ? 'local' : ''}`}>{isLocalPreset(preset) ? '本地' : '云端'}</span>
          <span className="preset-tag">{preset.models.length} 模型</span>
        </span>
      </button>
    );
  };

  const renderAddModal = () => {
    const presets = presetsState.data ?? [];
    const localPresets = presets.filter((preset) => isLocalPreset(preset));
    const cloudPresets = presets.filter((preset) => !isLocalPreset(preset));
    const selected = presets.find((preset) => preset.presetId === addPresetId) ?? null;
    return (
      <Modal
        open={addOpen}
        title="添加厂商"
        width={900}
        onClose={closeAddModal}
        footer={
          <>
            <span className="tiny muted" style={{ marginRight: 'auto' }}>
              {addTab === 'preset' ? '密钥可跳过，之后在「编辑」里补填' : '模型列表创建后仍可继续编辑'}
            </span>
            <Button variant="ghost" onClick={closeAddModal} disabled={addBusy}>
              取消
            </Button>
            {addTab === 'preset' ? (
              <Button
                variant="primary"
                icon="plus"
                loading={addBusy}
                disabled={!selected || addBusy}
                onClick={() => selected && void createFromPreset(selected)}
              >
                {selected ? `添加「${selected.name}」` : '先选择一个预设'}
              </Button>
            ) : (
              <Button variant="primary" icon="plus" loading={addBusy} disabled={addBusy} onClick={() => void createCustomProvider()}>
                创建厂商
              </Button>
            )}
          </>
        }
      >
        <div className="settings-modal-tabs">
          <Segmented
            value={addTab}
            options={[
              { value: 'preset', label: '从内置预设添加' },
              { value: 'custom', label: '自定义 OpenAI 兼容端点' },
            ]}
            onChange={(next) => {
              setAddTab(next);
              setAddError(null);
            }}
          />
        </div>

        {addError ? (
          <div className="settings-form-error" style={{ marginBottom: 12 }}>
            {addError}
          </div>
        ) : null}

        {addTab === 'preset' ? (
          presetsState.loading && !presets.length ? (
            <div className="settings-loading">
              <span className="spinner" /> 正在读取内置预设目录…
            </div>
          ) : presetsState.error ? (
            <Empty
              icon="cpu"
              title="预设目录读取失败"
              description={presetsState.error}
              action={
                <Button size="sm" icon="refresh" onClick={() => presetsState.reload()}>
                  重试
                </Button>
              }
            />
          ) : (
            <div className="preset-groups">
              <div>
                <div className="preset-group-title">本地引擎 · 通常无需密钥（{localPresets.length}）</div>
                <div className="preset-grid">{localPresets.map(renderPresetCard)}</div>
              </div>
              <div>
                <div className="preset-group-title">云端 API · 需要密钥（{cloudPresets.length}）</div>
                <div className="preset-grid">{cloudPresets.map(renderPresetCard)}</div>
              </div>
              {selected ? (
                <div className="preset-selected-panel">
                  <div className="preset-selected-head">
                    <Icon name={KIND_META[selected.kind].icon} size={15} />
                    <strong>{selected.name}</strong>
                    <Chip>{KIND_META[selected.kind].label}</Chip>
                    <Chip tone={isLocalPreset(selected) ? 'ok' : 'default'}>{isLocalPreset(selected) ? '本地' : '云端'}</Chip>
                    <span className="spacer" />
                    {selected.docs ? (
                      <a href={selected.docs} target="_blank" rel="noreferrer">
                        获取 API Key ↗
                      </a>
                    ) : null}
                  </div>
                  <div className="tiny muted">{selected.description}</div>
                  <Field
                    label={
                      <span>
                        API Key{' '}
                        <span className="tiny muted">
                          {selected.kind === 'mock' ? '（演示引擎无需密钥）' : isLocalPreset(selected) ? '（本地引擎通常可留空）' : '（可跳过，稍后再填）'}
                        </span>
                      </span>
                    }
                    hint={
                      selected.keyHint
                        ? `格式参考：${selected.keyHint} · 密钥只保存在本机 data/starnest.db，页面不回显明文。`
                        : '密钥只保存在本机 data/starnest.db，页面不回显明文。'
                    }
                  >
                    <div className="settings-key-row">
                      <input
                        className="input mono"
                        type={addShowKey ? 'text' : 'password'}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={selected.kind === 'mock'}
                        placeholder={selected.kind === 'mock' ? '演示引擎无需密钥' : selected.keyHint ?? '粘贴 API Key（可跳过）'}
                        value={addApiKey}
                        onChange={(event) => setAddApiKey(event.target.value)}
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="eye"
                        aria-label={addShowKey ? '隐藏密钥输入' : '显示密钥输入'}
                        title={addShowKey ? '隐藏输入' : '显示输入'}
                        disabled={selected.kind === 'mock'}
                        onClick={() => setAddShowKey((value) => !value)}
                      />
                    </div>
                  </Field>
                  <div className="tiny muted">
                    {selected.models.length} 个模型 · <span className="mono">{selected.baseUrl}</span>
                  </div>
                </div>
              ) : (
                <div className="preset-empty">选择上面的一个预设，接着填写 API Key（可跳过）。已添加过的预设也可以再添加一份。</div>
              )}
            </div>
          )
        ) : (
          <div className="stack">
            <div className="settings-form-grid">
              <Field label="名称">
                <input
                  className="input"
                  value={customDraft.name}
                  placeholder="例如：内网模型网关"
                  onChange={(event) => setCustomDraft((draft) => ({ ...draft, name: event.target.value }))}
                />
              </Field>
              <Field label="协议类型" hint="OpenAI 兼容选 openai；Ollama / ComfyUI / Blender 有独立适配">
                <select
                  className="select"
                  value={customDraft.kind}
                  onChange={(event) => setCustomDraft((draft) => ({ ...draft, kind: event.target.value as ProviderKind }))}
                >
                  {KIND_OPTIONS.map((kind) => (
                    <option key={kind} value={kind}>
                      {KIND_META[kind].label}
                    </option>
                  ))}
                </select>
              </Field>
              <div className="full">
                <Field label="Base URL" hint="OpenAI 兼容地址通常以 /v1 结尾，例如 https://api.example.com/v1">
                  <input
                    className="input mono"
                    value={customDraft.baseUrl}
                    spellCheck={false}
                    placeholder="https://api.example.com/v1"
                    onChange={(event) => setCustomDraft((draft) => ({ ...draft, baseUrl: event.target.value }))}
                  />
                </Field>
              </div>
              <div className="full">
                <Field label="API Key（可选）" hint="本地或无需鉴权的端点可以留空；保存后只显示脱敏预览。">
                  <div className="settings-key-row">
                    <input
                      className="input mono"
                      type={customShowKey ? 'text' : 'password'}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="粘贴 API Key（可留空）"
                      value={customDraft.apiKey}
                      onChange={(event) => setCustomDraft((draft) => ({ ...draft, apiKey: event.target.value }))}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="eye"
                      aria-label={customShowKey ? '隐藏密钥输入' : '显示密钥输入'}
                      title={customShowKey ? '隐藏输入' : '显示输入'}
                      onClick={() => setCustomShowKey((value) => !value)}
                    />
                  </div>
                </Field>
              </div>
              <div className="full">
                <Field
                  label="模型列表（JSON）"
                  hint="数组元素：id / label / capabilities（chat, vision, reasoning, code, image, video, mesh）；capabilities 缺省为 chat。"
                >
                  <textarea
                    className="textarea settings-code"
                    rows={7}
                    spellCheck={false}
                    value={customDraft.modelsText}
                    onChange={(event) => setCustomDraft((draft) => ({ ...draft, modelsText: event.target.value }))}
                  />
                </Field>
              </div>
            </div>
            <div className="settings-note">
              <Icon name="spark" size={14} />
              <div>创建后仍可在「编辑」里增删模型、改显示名与能力。模型 id 必须与厂商 API 一致（豆包类接入点要填 ep-...）。</div>
            </div>
          </div>
        )}
      </Modal>
    );
  };

  const renderEditModal = () => {
    if (!editing || !editDraft) return null;
    return (
      <Modal
        open
        title={`编辑厂商 · ${editing.name}`}
        width={820}
        onClose={closeEditModal}
        footer={
          <>
            <Button variant="ghost" onClick={closeEditModal} disabled={editBusy}>
              取消
            </Button>
            <Button variant="primary" icon="check" loading={editBusy} disabled={editBusy} onClick={() => void saveEditChanges()}>
              保存修改
            </Button>
          </>
        }
      >
        <div className="stack">
          {editError ? <div className="settings-form-error">{editError}</div> : null}
          <div className="settings-form-grid">
            <Field label="名称">
              <input
                className="input"
                value={editDraft.name}
                onChange={(event) => setEditDraft({ ...editDraft, name: event.target.value })}
              />
            </Field>
            <Field label="协议类型" hint="类型创建后不可修改；需要换协议请新增厂商。">
              <div className="row" style={{ paddingTop: 6 }}>
                <Chip>{KIND_META[editing.kind].label}</Chip>
                <span className="tiny muted">该厂商的协议适配由后端网关决定</span>
              </div>
            </Field>
            <div className="full">
              <Field label="Base URL" hint="OpenAI 兼容地址通常以 /v1 结尾；本地端点一般为 http://127.0.0.1:端口">
                <input
                  className="input mono"
                  value={editDraft.baseUrl}
                  spellCheck={false}
                  onChange={(event) => setEditDraft({ ...editDraft, baseUrl: event.target.value })}
                />
              </Field>
            </div>
          </div>

          <Field
            label={
              <span>
                API Key{' '}
                {editing.hasKey && !editDraft.clearKey ? (
                  <span className="tiny muted">（已保存：{editing.keyPreview || '••••'}）</span>
                ) : null}
              </span>
            }
            hint="留空表示不修改；点「清除」后保存会删除本机保存的密钥。输入框不会回显已保存的明文。"
          >
            <div className="settings-key-row">
              <input
                className="input mono"
                type={editShowKey ? 'text' : 'password'}
                autoComplete="new-password"
                spellCheck={false}
                disabled={editDraft.clearKey}
                placeholder={editing.hasKey ? `已保存：${editing.keyPreview || '••••'}（留空不修改）` : '粘贴 API Key（可留空）'}
                value={editDraft.apiKey}
                onChange={(event) => setEditDraft({ ...editDraft, apiKey: event.target.value })}
              />
              <Button
                size="sm"
                variant="ghost"
                icon="eye"
                aria-label={editShowKey ? '隐藏密钥输入' : '显示密钥输入'}
                title={editShowKey ? '隐藏输入' : '显示输入'}
                disabled={editDraft.clearKey}
                onClick={() => setEditShowKey((value) => !value)}
              />
              {editing.hasKey ? (
                <Button
                  size="sm"
                  variant={editDraft.clearKey ? 'ghost' : 'danger'}
                  icon={editDraft.clearKey ? 'refresh' : 'trash'}
                  onClick={() => setEditDraft({ ...editDraft, clearKey: !editDraft.clearKey })}
                >
                  {editDraft.clearKey ? '撤销清除' : '清除'}
                </Button>
              ) : null}
            </div>
            {editDraft.clearKey ? <Chip tone="warn">保存后将清除已存密钥</Chip> : null}
          </Field>

          <div className="settings-toggle-row">
            <div className="settings-toggle-text">
              <strong>启用该厂商</strong>
              <span className="tiny muted">停用后它提供的模型不会出现在任何选择器里，但仍保留配置与密钥。</span>
            </div>
            <Switch on={editDraft.enabled} onChange={(next) => setEditDraft({ ...editDraft, enabled: next })} />
          </div>

          <hr className="settings-divider" />

          <div className="settings-subhead">
            <span>
              模型列表 <span className="tiny muted">（{editDraft.models.length} 个）</span>
            </span>
            <div className="settings-actions">
              {editing.presetId ? (
                <Button size="sm" icon="refresh" onClick={restorePresetModels}>
                  从预设恢复
                </Button>
              ) : null}
              <Button size="sm" icon="plus" onClick={addDraftModel}>
                添加模型
              </Button>
            </div>
          </div>

          <div className="model-editor">
            {editDraft.models.map((model, index) => (
              <div className="model-row" key={index}>
                <div className="model-row-top">
                  <Field label="模型 ID">
                    <input
                      className="input mono"
                      value={model.id}
                      placeholder="deepseek-chat"
                      spellCheck={false}
                      onChange={(event) => updateDraftModel(index, { id: event.target.value })}
                    />
                  </Field>
                  <Field label="显示名">
                    <input
                      className="input"
                      value={model.label}
                      placeholder={model.id || '给用户看的名字'}
                      onChange={(event) => updateDraftModel(index, { label: event.target.value })}
                    />
                  </Field>
                  <Button
                    size="sm"
                    variant="danger"
                    icon="trash"
                    className="btn-icon"
                    aria-label="删除这个模型"
                    title="删除这个模型"
                    onClick={() => removeDraftModel(index)}
                  />
                </div>
                <div className="model-row-foot">
                  <span className="model-caps-label">能力</span>
                  {CAP_OPTIONS.map((capability) => (
                    <button
                      key={capability}
                      type="button"
                      className={`cap-toggle ${model.capabilities.includes(capability) ? 'on' : ''}`}
                      onClick={() => toggleDraftCapability(index, capability)}
                      aria-pressed={model.capabilities.includes(capability)}
                    >
                      {CAP_LABEL[capability]}
                    </button>
                  ))}
                </div>
              </div>
            ))}
            {!editDraft.models.length ? <div className="model-empty">模型列表为空，点「添加模型」至少加一个。</div> : null}
          </div>

          <div className="settings-note">
            <Icon name="bolt" size={14} />
            <div>
              模型 id 必须与厂商 API 完全一致；能力决定它出现在哪些工作室（对话 / 视觉 / 图像 / 视频 / 3D）。保存后会自动刷新全局模型列表。
            </div>
          </div>
        </div>
      </Modal>
    );
  };

  const renderDeleteModal = () => {
    if (!deleteTarget) return null;
    const uses = defaultUsesOf(deleteTarget);
    return (
      <Modal
        open
        title="删除厂商"
        width={470}
        onClose={() => {
          if (!deleteBusy) setDeleteTarget(null);
        }}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteTarget(null)} disabled={deleteBusy}>
              取消
            </Button>
            <Button variant="danger" icon="trash" loading={deleteBusy} disabled={deleteBusy} onClick={() => void confirmDeleteProvider()}>
              确认删除
            </Button>
          </>
        }
      >
        <div className="stack">
          <p>
            确定删除「<strong>{deleteTarget.name}</strong>」及其 {deleteTarget.models.length} 个模型配置吗？
          </p>
          {uses.length ? (
            <div className="settings-note warn">
              <Icon name="bolt" size={14} />
              <div>
                它正被设为 <strong>{uses.join(' / ')}</strong> 的默认模型；删除后会自动回退到演示引擎（mock），mock
                不可用时取第一个可用模型，并同步更新默认模型设置。
              </div>
            </div>
          ) : null}
          <p className="tiny muted">已生成的对话、文档与作品不受影响；保存在本机的该厂商 API Key 会一起删除，且无法恢复。</p>
        </div>
      </Modal>
    );
  };

  const renderImportModal = () => {
    if (!importPreview) return null;
    const providerNameById = (id?: string) =>
      (providersState.data ?? []).find((provider) => provider.id === id)?.name ?? id;
    const describe = (key: string, source: Partial<AppSettings>): string => {
      const value = (source as Record<string, unknown>)[key];
      if (value === undefined || value === null || value === '') return '（空）';
      if (typeof value === 'boolean') return value ? '开' : '关';
      if (typeof value === 'string') {
        if (key.endsWith('ProviderId')) return providerNameById(value) ?? value;
        return value.length > 44 ? `${value.slice(0, 44)}…` : value;
      }
      return String(value);
    };
    const diffRows = importPreview.keys.map((key) => {
      const oldText = describe(key, settings);
      const newText = describe(key, importPreview.patch);
      return { key, label: IMPORT_FIELD_LABELS[key] ?? key, oldText, newText, changed: oldText !== newText };
    });
    const changedCount = diffRows.filter((row) => row.changed).length;
    return (
      <Modal
        open
        title="确认导入设置"
        width={640}
        onClose={() => {
          if (!importBusy) setImportPreview(null);
        }}
        footer={
          <>
            <Button variant="ghost" onClick={() => setImportPreview(null)} disabled={importBusy}>
              取消
            </Button>
            <Button variant="primary" icon="check" loading={importBusy} disabled={importBusy} onClick={() => void applyImport()}>
              确认导入（{changedCount} 项覆盖）
            </Button>
          </>
        }
      >
        <div className="stack">
          <p>
            即将从「<strong>{importPreview.fileName}</strong>」导入：文件含 {importPreview.keys.length} 项，其中{' '}
            <strong>将覆盖 {changedCount} 项</strong>（其余与当前值相同）。
          </p>
          <div className="import-diff">
            {diffRows.map((row) => (
              <div className={`import-diff-row ${row.changed ? 'changed' : ''}`} key={row.key}>
                <span className="import-diff-field">{row.label}</span>
                <span className="import-diff-old" title={row.oldText}>
                  {row.oldText}
                </span>
                <span className="import-diff-arrow">→</span>
                <span className="import-diff-new" title={row.newText}>
                  {row.newText}
                </span>
                <Chip tone={row.changed ? 'warn' : 'default'}>{row.changed ? '覆盖' : '相同'}</Chip>
              </div>
            ))}
          </div>
          {importPreview.providerCount ? (
            <div className="settings-note">
              <Icon name="bolt" size={14} />
              <div>
                文件里还有 {importPreview.providerCount} 个厂商配置：本次只导入偏好设置，<strong>不会创建或覆盖厂商与 API Key</strong>。
              </div>
            </div>
          ) : null}
          <div className="settings-note">
            <Icon name="bolt" size={14} />
            <div>
              确认后通过 <code>PATCH /api/settings</code> 写入，未出现在文件里的字段保持原值，<code>telemetry</code> 固定 false；
              API Key 不会随设置导入导出。
            </div>
          </div>
        </div>
      </Modal>
    );
  };

  const renderClearJobsModal = () => {
    const allJobs = mediaJobsState.data ?? [];
    const scopeJobs = clearJobsScope === 'all' ? allJobs : allJobs.filter((job) => job.kind === clearJobsScope);
    const scopeMeta = CLEAR_SCOPE_META[clearJobsScope];
    return (
      <Modal
        open={clearJobsOpen}
        title={`清理${scopeMeta.label}`}
        width={500}
        onClose={() => {
          if (!clearJobsBusy) setClearJobsOpen(false);
        }}
        footer={
          <>
            <Button variant="ghost" onClick={() => setClearJobsOpen(false)} disabled={clearJobsBusy}>
              取消
            </Button>
            <Button variant="danger" icon="trash" loading={clearJobsBusy} disabled={clearJobsBusy} onClick={() => void clearMediaJobs()}>
              确认清理
            </Button>
          </>
        }
      >
        <div className="stack">
          <p>
            将删除 <strong>{scopeJobs.length}</strong> 个{scopeMeta.label}
            {clearJobsScope === 'all' ? '' : `（仅 ${scopeMeta.short} 类别，其它类别保留）`}及其生成物文件，并逐个调用{' '}
            <code>DELETE /api/media/jobs/:id</code>。
          </p>
          <div className="settings-note warn">
            <Icon name="bolt" size={14} />
            <div>
              生成物文件会从 <code>data/media</code> 中删除，<strong>无法恢复</strong>；对话、文档、工作区文件不受影响。
            </div>
          </div>
          {clearJobsProgress ? (
            <div className="settings-loading" style={{ padding: '4px 0' }}>
              <span className="spinner" /> 正在清理 {clearJobsProgress.done}/{clearJobsProgress.total || '…'} 个任务…
            </div>
          ) : null}
        </div>
      </Modal>
    );
  };

  const renderResetModal = () => (
    <Modal
      open={resetOpen}
      title="恢复默认设置"
      width={480}
      onClose={() => {
        if (!resetBusy) setResetOpen(false);
      }}
      footer={
        <>
          <Button variant="ghost" onClick={() => setResetOpen(false)} disabled={resetBusy}>
            取消
          </Button>
          <Button variant="danger" icon="refresh" loading={resetBusy} disabled={resetBusy} onClick={() => void resetToDefaults()}>
            确认恢复
          </Button>
        </>
      }
    >
      <div className="stack">
        <p>把称呼、语气、主题、默认模型、创作引擎路径与桌宠偏好恢复为初始值（通过 PATCH /api/settings 写回）。</p>
        <div className="settings-note">
          <Icon name="bolt" size={14} />
          <div>不会删除任何厂商配置、对话、文档、生成物或工作区文件；已填的 API Key 也不会被清除。</div>
        </div>
      </div>
    </Modal>
  );

  /* ================================================================ 组装 */

  const activeDef = SECTION_DEFS.find((item) => item.key === section) ?? SECTION_DEFS[0];

  return (
    <div className="page">
      <div className="settings-grid">
        {renderNav()}
        <div className="settings-content settings-section" key={section}>
          <div className="card-title settings-section-head">
            <Icon name={activeDef.icon} size={15} />
            {activeDef.label}
            <span className="dim">{activeDef.hint}</span>
          </div>
          {section === 'providers' ? (
            renderProvidersSection()
          ) : section === 'defaults' ? (
            renderDefaultsSection()
          ) : section === 'engines' ? (
            renderEnginesSection()
          ) : section === 'local' ? (
            renderLocalEnginesSection()
          ) : section === 'appearance' ? (
            renderAppearanceSection()
          ) : section === 'pet' ? (
            renderPetSection()
          ) : section === 'data' ? (
            renderDataSection()
          ) : (
            renderAboutSection()
          )}
        </div>
      </div>

      {renderAddModal()}
      {renderEditModal()}
      {renderDeleteModal()}
      {renderImportModal()}
      {renderClearJobsModal()}
      {renderResetModal()}
    </div>
  );
}
