/**
 * 星巢 StarNest — 前后端共享的领域模型
 * 所有类型必须可 JSON 序列化，方便 SQLite 与 HTTP 传输。
 */

/* ------------------------------------------------------------------ 模型 & 厂商 */

export type Capability =
  | 'chat'
  | 'vision'
  | 'reasoning'
  | 'code'
  | 'image'
  | 'video'
  | 'mesh'
  | 'embed'
  | 'audio';

export type ProviderKind =
  | 'openai' // OpenAI 兼容协议：DeepSeek / Qwen / Kimi / GLM / 豆包 / SiliconFlow / OpenRouter / vLLM / LM Studio ...
  | 'anthropic'
  | 'gemini'
  | 'ollama'
  | 'comfyui' // ComfyUI 本地图像 / 视频工作流
  | 'sdwebui' // Stable Diffusion WebUI (A1111/Forge)
  | 'blender' // Blender 无头渲染
  | 'mock'; // 内置演示引擎（离线可用）

export interface ModelDef {
  id: string;
  label: string;
  capabilities: Capability[];
  contextWindow?: number;
  personaId?: string;
  note?: string;
}

export interface ProviderConfig {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  /** 密钥仅保存在本机 data/starnest.db 中 */
  apiKey?: string;
  enabled: boolean;
  models: ModelDef[];
  presetId?: string;
  headers?: Record<string, string>;
  extra?: Record<string, unknown>;
  note?: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface ProviderPreset {
  presetId: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  docs?: string;
  keyHint?: string;
  local?: boolean;
  description: string;
  models: ModelDef[];
  capabilities: Capability[];
}

export interface ProviderStatus {
  providerId: string;
  ok: boolean;
  latencyMs?: number;
  message: string;
  checkedAt: number;
  models?: string[];
}

/* ------------------------------------------------------------------ 对话 */

export type ChatRole = 'system' | 'user' | 'assistant';

export interface Attachment {
  id: string;
  name: string;
  mime: string;
  kind: 'image' | 'text' | 'file';
  size?: number;
  /** 本地可访问 URL，例如 /api/assets/xxx */
  url?: string;
  /** 纯文本附件抽出的正文（供模型阅读） */
  text?: string;
}

export interface ChatMessage {
  id: string;
  role: ChatRole;
  content: string;
  attachments?: Attachment[];
  providerId?: string;
  model?: string;
  personaId?: string;
  reasoning?: string;
  usage?: TokenUsage;
  error?: string;
  createdAt: number;
}

export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface Conversation {
  id: string;
  title: string;
  providerId: string;
  model: string;
  personaId?: string;
  pinned: boolean;
  messages: ChatMessage[];
  createdAt: number;
  updatedAt: number;
}

export interface ChatRequest {
  conversationId?: string;
  providerId: string;
  model: string;
  personaId?: string;
  messages: Array<Pick<ChatMessage, 'role' | 'content' | 'attachments'>>;
  temperature?: number;
  maxTokens?: number;
  systemPrompt?: string;
  reasoningEffort?: 'off' | 'low' | 'medium' | 'high';
}

export type ChatStreamEvent =
  | { type: 'meta'; conversationId: string; messageId: string; providerId: string; model: string }
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'done'; messageId: string; content: string; usage?: TokenUsage }
  | { type: 'error'; message: string };

/** POST /api/chat/stream 的请求体：服务端持有历史，只提交本轮输入 */
export interface ChatStreamRequest {
  conversationId?: string;
  providerId: string;
  model: string;
  personaId?: string;
  content: string;
  attachments?: Attachment[];
  temperature?: number;
  maxTokens?: number;
  systemPrompt?: string;
  reasoningEffort?: 'off' | 'low' | 'medium' | 'high';
}

/* ------------------------------------------------------------------ 文档 */

export type DocKind = 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'md' | 'txt' | 'csv' | 'code' | 'unknown';

export interface DocRecord {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: DocKind;
  text: string;
  /** 页数 / 表数量 / 字符数等 */
  meta: Record<string, unknown>;
  createdAt: number;
}

export interface DocTransformRequest {
  docId: string;
  action: 'summarize' | 'translate' | 'outline' | 'rewrite' | 'extract' | 'ask';
  instruction?: string;
  providerId?: string;
  model?: string;
  targetLang?: string;
}

/* ------------------------------------------------------------------ 图像 / 视频 / 3D */

export type MediaKind = 'image' | 'video' | 'mesh';

export interface MediaOutput {
  id: string;
  kind: 'image' | 'video' | 'mesh' | 'render';
  url: string;
  mime: string;
  width?: number;
  height?: number;
  createdAt: number;
  meta?: Record<string, unknown>;
}

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';

export interface MediaJob {
  id: string;
  kind: MediaKind;
  providerId: string;
  model: string;
  prompt: string;
  negative?: string;
  params: Record<string, unknown>;
  refImages?: string[];
  status: JobStatus;
  progress: number;
  outputs: MediaOutput[];
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ImageGenRequest {
  providerId: string;
  model: string;
  prompt: string;
  negative?: string;
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  seed?: number;
  batch?: number;
  refImages?: string[];
  strength?: number;
}

export interface VideoGenRequest {
  providerId: string;
  model: string;
  prompt: string;
  negative?: string;
  duration?: number;
  aspect?: '16:9' | '9:16' | '1:1';
  imageUrl?: string;
  fps?: number;
}

export interface BlenderStatus {
  installed: boolean;
  path?: string;
  version?: string;
  message: string;
}

export interface Render3DRequest {
  prompt: string;
  /** 由模型生成的 bpy 脚本；留空则用内置模板 */
  script?: string;
  engine?: 'EEVEE' | 'CYCLES';
  resolution?: [number, number];
  samples?: number;
  providerId?: string;
  model?: string;
}

export interface Render3DResult {
  jobId: string;
  status: JobStatus;
  script: string;
  log?: string;
  outputUrl?: string;
  error?: string;
}

/* ------------------------------------------------------------------ 宿舍陪伴 */

export type Mood = 'idle' | 'happy' | 'sleepy' | 'focus' | 'sad' | 'excited';

export interface CharacterSpec {
  id: string;
  hairstyle: 'bob' | 'twintails' | 'ponytail' | 'long' | 'short' | 'bun';
  accessory: 'headphones' | 'glasses' | 'ribbon' | 'ahoge' | 'catEars' | 'none';
  palette: CharacterPalette;
}

export interface CharacterPalette {
  skin: string;
  hair: string;
  hairShade: string;
  eye: string;
  outfit: string;
  outfitShade: string;
  accent: string;
  bg1: string;
  bg2: string;
}

export interface RoommateDef {
  id: string;
  name: string;
  enName: string;
  title: string;
  /** 默认绑定的厂商预设，例如 'deepseek' */
  presetId: string;
  /** 该厂商里优先使用的模型 id */
  preferredModel: string;
  bio: string;
  personality: string[];
  catchphrases: string[];
  likes: string[];
  /** 人格提示词（陪伴 / 协作两种语境共用，可通过 {{task}} 注入任务） */
  systemPrompt: string;
  character: CharacterSpec;
}

export interface RoommateState {
  roommateId: string;
  affinity: number; // 0-100 好感
  energy: number; // 0-100 精力
  focus: number; // 0-100 专注
  level: number;
  xp: number;
  streak: number;
  mood: Mood;
  lastVisitAt: number;
  lastCheckInAt?: number;
  note: string[];
}

export interface DormTaskDef {
  id: string;
  title: string;
  description: string;
  kind: 'chat' | 'image' | 'video' | 'doc' | 'code' | 'mesh' | 'checkin';
  target: number;
  reward: { xp: number; affinity: number; energy: number };
}

export interface DormTask extends DormTaskDef {
  progress: number;
  completedAt?: number;
  resetAt: number;
}

export interface DormRoom {
  id: string;
  name: string;
  roommateId: string;
  wallpaper: string;
  floor: string;
  items: string[];
  unlocked: boolean;
}

export interface DormSnapshot {
  roommateId: string;
  state: RoommateState;
  tasks: DormTask[];
  rooms: DormRoom[];
  log: Array<{ id: string; text: string; at: number }>;
}

/* ------------------------------------------------------------------ 桌宠素材包（aboutme-pets 等外部精灵图） */

export interface PetAction {
  id: string;
  name: string;
  category: string;
  /** 相对 /pet-assets/ 的路径 */
  webp: string;
  frameWidth: number;
  frameHeight: number;
  columns: number;
  rows: number;
  frameCount: number;
  fps: number;
  audio?: string | null;
}

export interface PetSource {
  repo: string;
  author?: string;
  license: string;
  licenseUrl?: string;
  nonCommercial: boolean;
  upstream?: string;
  note?: string;
}

export interface PetPack {
  id: string;
  name: string;
  description?: string;
  /** 绑定到哪位宿舍住客 */
  charId?: string;
  avatar: string;
  source: PetSource;
  actions: PetAction[];
  installedAt: number;
}

export interface PetPacksResponse {
  packs: PetPack[];
  notices: string[];
}

/* ------------------------------------------------------------------ 小屋（fish-house 同构主题包） */

export type HouseNodeRole = 'wait' | 'action' | 'phone' | 'both' | 'transition';

export interface HouseMaterialSprite {
  type: 'sprite';
  /** 精灵图地址：/pet-assets/... 或 /house-media/... */
  webp: string;
  frameWidth: number;
  frameHeight: number;
  columns: number;
  rows: number;
  frameCount: number;
  fps: number;
  audio?: string | null;
}

export interface HouseMaterialVideo {
  type: 'video';
  src: string;
  duration: number;
  audio?: boolean;
}

export type HouseMaterial = HouseMaterialSprite | HouseMaterialVideo;

export interface HouseFlowNode {
  id: string;
  label: string;
  role: HouseNodeRole;
  loop: boolean;
  prompt?: string;
  duration: number;
  /** 兼容 fish-house 原格式：视频相对路径 */
  video?: string;
  audio?: boolean;
  material?: HouseMaterial;
  media_id?: string;
  x: number;
  y: number;
}

export interface HouseFlowEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
}

export interface HouseThemeMeta {
  id: string;
  name: string;
  author?: string;
  description?: string;
  version?: string;
  created_at?: number;
  cover?: string;
  /** 绑定的 AI 角色（宿舍住客 id），用于聊天联动与气泡人格 */
  charId?: string;
  kind?: 'video' | 'sprite';
  builtin?: boolean;
}

export interface HouseTheme {
  schema: 1;
  meta: HouseThemeMeta;
  config: {
    actions?: Array<{ key: string; label: string; hint?: string; loop: boolean }>;
    videos?: Record<string, string>;
    audio?: Record<string, boolean>;
    durations?: Record<string, number>;
    library?: Array<{ id: string; name: string; video?: string; duration?: number; material?: HouseMaterial }>;
    flow: { nodes: HouseFlowNode[]; edges: HouseFlowEdge[] };
    settings?: { crossfade_ms?: number; show_bubble?: boolean };
  };
}

export interface HouseThemeSummary {
  id: string;
  name: string;
  author?: string;
  description?: string;
  version?: string;
  cover?: string;
  builtin: boolean;
  charId?: string;
  kind: 'video' | 'sprite';
  nodeCount: number;
  updatedAt: number;
}

export interface HouseLiveState {
  seq: number;
  themeId: string;
  themeName: string;
  character?: { name: string; personaId?: string; roommateId?: string; avatar?: string };
  node_id: string;
  node_label: string;
  node_video: string;
  node_loop: boolean;
  node_role: HouseNodeRole;
  material?: HouseMaterial;
  bubble: string;
  bubble_until: number;
  updatedAt: number;
}

/* ------------------------------------------------------------------ 联网创作 Agent（浏览器 + ComfyUI 自动出图） */

export type AgentStepId = 'parse' | 'search' | 'browse' | 'extract' | 'prompt' | 'generate' | 'verify';

export interface AgentStep {
  id: AgentStepId;
  title: string;
  status: 'pending' | 'running' | 'done' | 'error';
  detail?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface AgentSource {
  title: string;
  url: string;
  site?: string;
}

export interface AgentPromptPack {
  positive: string;
  negative: string;
  style: string;
  tags: string[];
  summary: string;
}

export interface AgentIllustrationResult {
  id: string;
  instruction: string;
  parsed: { game?: string; character?: string; extra?: string } | null;
  sources: AgentSource[];
  references: string[];
  prompt: AgentPromptPack | null;
  jobId?: string;
  images: string[];
  demo: boolean;
  steps: AgentStep[];
  error?: string;
  startedAt: number;
  endedAt?: number;
}

export type AgentEvent =
  | { type: 'step'; step: AgentStep }
  | { type: 'log'; text: string; at: number }
  | { type: 'sources'; sources: AgentSource[] }
  | { type: 'references'; references: string[] }
  | { type: 'prompt'; prompt: AgentPromptPack }
  | { type: 'image'; url: string; jobId?: string }
  | { type: 'done'; result: AgentIllustrationResult }
  | { type: 'error'; message: string };

export interface AgentConfig {
  /** true=无头；false=真实打开浏览器窗口（默认 false，用户能看到搜索过程） */
  headless: boolean;
  searchEngine: 'bing' | 'baidu' | 'moegirl' | 'fixture';
  maxRefs: number;
  maxPageChars: number;
  providerId?: string;
  model?: string;
  templateId?: string;
}

/* ------------------------------------------------------------------ 本地程序引擎（ComfyUI / Blender 启动入口） */

export type EngineId = 'comfyui' | 'blender' | 'qwen27b' | 'swift15';

export interface EngineStatus {
  id: EngineId;
  title: string;
  installed: boolean;
  running: boolean;
  pid?: number;
  port?: number;
  baseUrl?: string;
  version?: string;
  path?: string;
  pythonPath?: string;
  startedAt?: number;
  lastError?: string;
  /** 最近 40 行日志（start/stop/崩溃信息） */
  logTail?: string[];
  /** 本地大模型扩展字段 */
  kind?: 'comfyui' | 'blender' | 'llm';
  contextTokens?: number;
  vramGb?: number;
  models?: string[];
  providerId?: string;
  note?: string;
  owned?: boolean;
}

export interface EngineConfig {
  /** ComfyUI 根目录（含 main.py） */
  comfyDir?: string;
  /** ComfyUI 使用的 python.exe（venv） */
  comfyPython?: string;
  /** 启动参数（不含 --listen/--port，由服务端拼接） */
  comfyArgs?: string;
  comfyPort?: number;
  /** 模型存放目录（自定义模型根；留空 = 跟随 ComfyUI 目录下的 models/） */
  modelRoot?: string;
  blenderPath?: string;
  /** 本地模型控制台（控制台/tools/modelctl.cmd）的绝对路径 */
  localModelCtl?: string;
  /** Qwen3.8-27B vLLM 的 OpenAI 兼容地址（默认 http://127.0.0.1:8000/v1） */
  qwenBaseUrl?: string;
  /** Swift-1.5 (Strata) 的 OpenAI 兼容地址（默认 http://127.0.0.1:8080/v1） */
  swiftBaseUrl?: string;
}

export interface EngineStartResult {
  ok: boolean;
  status: EngineStatus;
  error?: string;
}

/* ------------------------------------------------------------------ 系统 */

export interface AppSettings {
  userName: string;
  /** 头像 URL（/api/assets/...；空=用名字首字） */
  userAvatar?: string;
  /** 身份/头衔（显示在侧栏名字下方） */
  userTitle?: string;
  /** 个人签名（个人资料页展示） */
  userBio?: string;
  assistantTone: 'warm' | 'concise' | 'playful' | 'professional';
  theme: 'aurora' | 'midnight' | 'sakura' | 'forest';
  defaultChatProviderId?: string;
  defaultChatModel?: string;
  defaultImageProviderId?: string;
  defaultImageModel?: string;
  defaultVideoProviderId?: string;
  defaultVideoModel?: string;
  defaultDocProviderId?: string;
  defaultDocModel?: string;
  blenderPath?: string;
  workspacePath?: string;
  petEnabled: boolean;
  petRoommateId?: string;
  petSize: 's' | 'm' | 'l';
  /** 桌宠显示名：跟随当前 AI 模型名 / 使用住客名 */
  petNameMode?: 'model' | 'roommate';
  petAlwaysOnTop: boolean;
  telemetry: false;
  onboarded: boolean;
}

export interface DashboardStats {
  conversations: number;
  messages: number;
  docs: number;
  images: number;
  videos: number;
  renders: number;
  providers: number;
  onlineProviders: number;
  dormLevel: number;
  affinityAverage: number;
  activeDays: number;
  activities: Array<{ id: string; kind: string; text: string; at: number }>;
}

export interface ProviderTestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  sample?: string;
}

export interface ModelOption {
  providerId: string;
  providerName: string;
  providerKind: ProviderKind;
  modelId: string;
  label: string;
  capabilities: Capability[];
  local: boolean;
}


/* ------------------------------------------------------------------ 硬件预算与部署（deploy 模块） */

/** 本机硬件探测结果 */
export interface HardwareReport {
  /** 总显存 GB（拿不到为 null） */
  vramTotalGb: number | null;
  /** 当前空闲显存 GB */
  vramFreeGb: number | null;
  /** 显卡名 */
  gpuName: string | null;
  /** 显存来源：厂商工具 / comfyui / 注册表(WMI) / unknown */
  vramSource: 'nvidia-smi' | 'rocm-smi' | 'amd-smi' | 'comfyui' | 'wmi' | 'unknown';
  /** 系统平台（如 Windows (x64)） */
  platform: string;
  /** 操作系统名称与版本（如 Windows 11 专业工作站版 build 26300） */
  osLabel: string;
  /** 主机名 */
  hostName: string;
  /** CPU 型号 */
  cpuModel: string;
  /** CPU 物理核心数 */
  cpuCores: number;
  /** CPU 逻辑线程数 */
  cpuThreads: number;
  /** 显卡列表（按显存降序；虚拟显示器已过滤） */
  gpus: Array<{ name: string; vramGb: number | null; driver?: string; vendor: string }>;
  /** 开机时长（分钟） */
  uptimeMinutes: number;
  /** 后端 Node 版本 */
  nodeVersion: string;
  /** 物理内存总量 GB */
  ramTotalGb: number;
  /** 物理内存空闲 GB */
  ramFreeGb: number;
  /** 磁盘：数据盘剩余 GB（模型默认装这里） */
  diskFreeGb: number | null;
  /** 模型根目录 */
  modelRoot: string;
  /** 是否找到 aria2c（多线程下载） */
  aria2c: boolean;
  detectedAt: number;
}

/** 资源预算：用户给星巢划的"最多能占多少" */
export interface DeployBudget {
  /** 星巢整体可用显存上限 GB（例：12） */
  vramGb: number;
  /** 星巢整体可用内存上限 GB */
  ramGb: number;
  /** 预算档位标签，仅展示用 */
  profile: 'light' | 'balanced' | 'max';
  /** 同一时间允许常驻的重引擎数（1 最稳） */
  concurrentEngines: number;
  updatedAt?: number;
}

export type DeployKind = 'checkpoint' | 'lora' | 'controlnet' | 'upscale' | 'vae' | 'video' | 'tts' | 'asr' | 'llm' | 'workflow';

/** 部署项在方案里承担的角色（用于「按目标组合」与冲突判断） */
export type DeployRole = 'image' | 'video' | 'tts' | 'asr' | 'agent' | 'workflow' | 'tool';

/** 可部署项（模型 / 工作流 / 语音件） */
export interface DeployItem {
  id: string;
  name: string;
  kind: DeployKind;
  /** 一句话说明 */
  description: string;
  /** 需要多少显存 GB（运行时常驻峰值估算） */
  vramGb: number;
  /** 需要多少内存 GB */
  ramGb: number;
  /** 下载体积 MB（0 = 无需下载/已内置） */
  sizeMb: number;
  license: string;
  /** 来源页 */
  homepage?: string;
  /** 下载地址（多文件用 files） */
  files: Array<{ url: string; /** 相对模型根的落盘路径 */ target: string; sizeMb?: number }>;
  /** 依赖的其他项 id */
  requires?: string[];
  /** 与其他项互斥（同时选中时报错），值为互斥的 id */
  conflicts?: string[];
  /** 角色：图像 / 视频 / 语音合成 / 语音识别 / Agent / 工作流 / 工具 */
  role?: DeployRole;
  /** 优先级（越小越先装） */
  priority: number;
  /** 是否已安装 */
  installed: boolean;
  /** 已安装时实际路径/大小 */
  installedDetail?: string;
  /** 不适合当前硬件的原因（null=适合） */
  blocked?: string | null;
  /** 是否被当前预算方案选中 */
  selected?: boolean;
  /** 内置项（随程序自带，无需下载） */
  builtin?: boolean;
}

/** 部署方案：预算内选出来的组合 */
export interface DeployPlan {
  budget: DeployBudget;
  hardware: HardwareReport;
  /** 已选中的项 */
  selectedIds: string[];
  /** auto = 系统按优先级推荐；scheme = 用户自选（含自动补齐的依赖） */
  mode: 'auto' | 'scheme';
  /** 为了满足依赖被自动加进来的项 */
  autoAddedIds: string[];
  /** 合计占用 */
  totalVramGb: number;
  totalRamGb: number;
  totalSizeMb: number;
  /** 剩余可用 */
  remainingVramGb: number;
  remainingRamGb: number;
  /** 建议（中文，一条一句） */
  notes: string[];
  /** 硬错误：超预算 / 缺依赖 / 互斥 / 磁盘不足（有值即不能安装） */
  errors: string[];
  /** 软提醒：接近上限 / 并发引擎冲突等 */
  warnings: string[];
  /** 是否超预算 */
  overBudget: boolean;
}

/** 用户自选方案（持久化在 kv['deploy.scheme']） */
export interface DeployScheme {
  /** 方案 id（多方案切换用） */
  id: string;
  /** 用户勾选的项（不含自动补齐的依赖） */
  selectedIds: string[];
  /** 方案名（可选，便于以后多套方案） */
  name?: string;
  updatedAt?: number;
}

export interface DeployJob {
  id: string;
  itemId: string;
  name: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'canceled';
  /** 0-100 */
  progress: number;
  /** 已下载 MB / 总 MB */
  downloadedMb: number;
  sizeMb: number;
  speedMbps?: number;
  error?: string;
  startedAt: number;
  endedAt?: number;
  /** 当前正在下的文件 */
  currentFile?: string;
  /** 当前文件已重试次数（用于展示与排障） */
  attempts?: number;
}

export interface DeployState {
  hardware: HardwareReport;
  budget: DeployBudget;
  /** 用户自选方案（没有则用系统推荐） */
  scheme?: DeployScheme;
  /** 全部方案与当前激活项（多方案切换） */
  schemes?: { activeId: string | null; list: DeployScheme[] };
  /** 设备档案（台式机 / 笔记本）与判定理由 */
  device?: {
    /** 生效档案：台式 A 卡端 / 笔记本 N 卡端（三个版本目录独立，单平台版本不可在 UI 切换） */
    id: 'amd-desktop' | 'nvidia-laptop';
    /** 当前版本：amd-desktop / nvidia-laptop / universal（整合版会按显卡自动选档案） */
    version: 'desktop-amd' | 'laptop-nvidia' | 'universal';
    label: string;
    source: 'file' | 'fallback' | 'auto';
    reason: string;
    notes: string[];
  };
  /** 清单来源（JSON 数据源 / 代码内置）与解析告警 */
  catalog?: { path: string; source: 'file' | 'builtin'; count: number; warnings: string[] };
  items: DeployItem[];
  plan: DeployPlan;
  jobs: DeployJob[];
}
