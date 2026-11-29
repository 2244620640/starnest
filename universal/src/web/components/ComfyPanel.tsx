import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, Chip, Modal, copyText, useToast } from './ui.tsx';
import { Icon } from './icons.tsx';
import { api, get, loadLocal, saveLocal } from '../lib/api.ts';

/**
 * ComfyUI 本地工作流面板 —— owner: media 模块
 * 图像工作室与视频工作室共用：参数区顶部的「本地引擎」信息条、离线启动指引、工作流 JSON 编辑器。
 *
 * 数据来源（严格按后端约定）：
 *   GET    /api/media/comfy/status            → ComfyStatusPayload
 *   GET    /api/media/comfy/templates         → { templates: ComfyTemplateSummary[] }
 *   GET    /api/media/comfy/templates/:id     → ComfyTemplateDetail
 *   PUT    /api/media/comfy/templates/:id     → 保存 / 覆盖自定义模板
 *   DELETE /api/media/comfy/templates/:id     → 删除自定义模板（内置模板后端 400）
 *
 * 视觉：只使用 app.css 的主题变量；卡片 / 细线 / 圆角 / 无阴影，暗色终端块复用 .terminal-out。
 */

export type ComfyKind = 'image' | 'video';

export interface ComfyDeviceInfo {
  name: string;
  /** 显存总量（字节） */
  vramTotal: number;
  /** 可用显存（字节） */
  vramFree: number;
  type: string;
}

export interface ComfyStatusPayload {
  online: boolean;
  baseUrl: string;
  checkedAt?: number;
  version: string | null;
  devices: ComfyDeviceInfo[];
  checkpoints: string[];
  /** 运行中 / 排队中的任务数量与明细（后端 /api/media/comfy/status 扩展字段） */
  queue?: ComfyQueueStatus;
  /** 按显存分档的推荐参数（8 / 16 / 24 / 32GB） */
  recommended?: ComfyRecommendedInfo;
  templateCount: number;
  error: string | null;
}

export interface ComfyQueueItem {
  promptId: string;
  number: number;
  state: 'running' | 'pending';
  nodeCount: number;
}

export interface ComfyQueueStatus {
  running: number;
  pending: number;
  total: number;
  items: ComfyQueueItem[];
}

/** 推荐生成参数：字段名与 POST /api/media/image|video 一致，模板推荐与按显存推荐共用 */
export interface ComfyRecommendedParams {
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  batch?: number;
  duration?: number;
  fps?: number;
  strength?: number;
  denoise?: number;
  sampler?: string;
  scheduler?: string;
}

export interface ComfyTemplateRecommendation {
  vramGb?: number;
  params?: ComfyRecommendedParams;
  note?: string;
}

export interface ComfyRecommendedProfile {
  vramGb: number;
  label: string;
  image: ComfyRecommendedParams;
  anime: ComfyRecommendedParams;
  flux: ComfyRecommendedParams;
  video: ComfyRecommendedParams;
  note: string;
}

export interface ComfyRecommendedInfo {
  detectedVramGb: number | null;
  tier: number;
  profile: ComfyRecommendedProfile;
  tiers: ComfyRecommendedProfile[];
}

/** 引擎条「套用推荐」的数据源：模板自带推荐优先，其次按当前显存档位 */
export interface ComfyRecommendation {
  params: ComfyRecommendedParams;
  note?: string;
  source: 'template' | 'gpu';
  label: string;
}

export interface ComfyTemplateSummary {
  id: string;
  name: string;
  kind: ComfyKind;
  description: string;
  builtIn: boolean;
  /** 模板实际用到的占位符，如 ["{{PROMPT}}", "{{SEED}}"] */
  placeholders: string[];
  hasImageInput: boolean;
  nodeCount: number;
  /** 模板标签（后端扩展字段，旧响应可能没有） */
  tags?: string[];
  /** 模板推荐参数（后端扩展字段，旧响应可能为 null） */
  recommended?: ComfyTemplateRecommendation | null;
}

export interface ComfyTemplateDetail extends ComfyTemplateSummary {
  workflow: Record<string, unknown>;
}

/** PUT /api/media/comfy/templates/:id（含 from 示例库导入）的返回：模板详情 + 安全提示 */
export interface ComfyTemplateImportResult extends ComfyTemplateDetail {
  warnings?: string[];
  importedFrom?: string;
}

/** 示例库（GET /api/media/comfy/examples）：内置示例 + data/comfy-examples/ 文件 */
export interface ComfyExampleSummary {
  id: string;
  name: string;
  kind: ComfyKind;
  description: string;
  tags: string[];
  recommended: ComfyTemplateRecommendation | null;
  placeholders: string[];
  hasImageInput: boolean;
  nodeCount: number;
  source: 'builtin' | 'file';
}

export type ComfyModelGroupKey = 'checkpoints' | 'unets' | 'loras' | 'vae' | 'clip' | 'controlnets';

export interface ComfyModelGroup {
  key: ComfyModelGroupKey;
  label: string;
  items: string[];
}

export interface ComfyModelsStatus {
  online: boolean;
  baseUrl: string;
  checkedAt: number;
  models: Record<ComfyModelGroupKey, string[]>;
  counts: Record<ComfyModelGroupKey, number>;
  groups: ComfyModelGroup[];
  error: string | null;
}

export interface ComfyQueueMutationResult {
  ok: boolean;
  requested: string[] | 'all';
  queue: ComfyQueueStatus;
  error?: string;
}

export interface ComfyPromptPresetWorkflow {
  templateId?: string;
  img2imgTemplateId?: string;
  /** 后端新模板尚未生效时的旧模板回退（前端本地使用） */
  fallbackTemplateId?: string;
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  batch?: number;
  sampler?: string;
  scheduler?: string;
  denoise?: number;
  duration?: number;
  fps?: number;
  aspect?: string;
}

export interface ComfyPromptExample {
  title: string;
  positive: string;
  negative: string;
  note?: string;
}

export interface ComfyPromptPreset {
  id: string;
  name: string;
  category: string;
  description: string;
  tags: string[];
  workflow: ComfyPromptPresetWorkflow;
  positive: string;
  negative: string;
  example?: ComfyPromptExample;
}

export interface ComfyPromptSafety {
  negative: string;
  note: string;
}

interface ComfyPromptPresetsPayload {
  presets: ComfyPromptPreset[];
  safety: ComfyPromptSafety;
}

interface ComfyExamplesPayload {
  examples: ComfyExampleSummary[];
}

interface ComfyTemplatesPayload {
  templates: ComfyTemplateSummary[];
}

const DEFAULT_BASE_URL = 'http://127.0.0.1:8188';
const GIB = 1024 ** 3;
const STORAGE_PREFIX = 'comfy.template.';
/** 与后端 safeName 校验保持一致：路径分隔符与控制字符不允许；点开头会被改成下划线 */
const FORBIDDEN_ID_RE = /[\\/:*?"<>|\u0000-\u001f]/;

function formatGib(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '—';
  const value = bytes / GIB;
  const rounded = Math.round(value);
  return Math.abs(value - rounded) < 0.05 ? String(rounded) : value.toFixed(1);
}

function formatFreeGib(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '—';
  return (bytes / GIB).toFixed(1);
}

/** 后端错误体里的 hint（PUT 400 / DELETE 400 / GET 409 时可能出现） */
function readHint(error: unknown): string | undefined {
  const detail = (error as { detail?: unknown }).detail;
  if (detail && typeof detail === 'object' && !Array.isArray(detail) && 'hint' in detail) {
    const hint = (detail as { hint?: unknown }).hint;
    if (typeof hint === 'string' && hint.trim()) return hint;
  }
  return undefined;
}

function templateIdProblem(rawId: string): string | undefined {
  const id = rawId.trim();
  if (!id) return '请填写模板 id';
  if (id.length > 120) return '模板 id 最多 120 个字符';
  if (id.startsWith('.')) return '模板 id 不能以点开头';
  if (FORBIDDEN_ID_RE.test(id)) return '模板 id 不能包含 \\ / : * ? " < > | 等特殊字符';
  return undefined;
}

function parseWorkflowJson(text: string): { workflow?: Record<string, unknown>; error?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { error: `JSON 解析失败：${(error as Error).message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: '工作流必须是 JSON 对象（ComfyUI「Save (API Format)」的格式）' };
  }
  return { workflow: parsed as Record<string, unknown> };
}

/* ------------------------------------------------------------------ 状态与请求 */

/**
 * 页面级 ComfyUI 状态：引擎探测 + 模板列表 + 当前模板选择（按 kind 过滤、本地持久化）。
 * 探测失败（例如后端尚未注册 /api/media/comfy/*）不会抛错，而是降级为离线态，参数区照常可用。
 */
export function useComfyStudio(kind: ComfyKind) {
  const toast = useToast();
  const [status, setStatus] = useState<ComfyStatusPayload | undefined>(undefined);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState<string | undefined>(undefined);
  const [allTemplates, setAllTemplates] = useState<ComfyTemplateSummary[]>([]);
  const [templatesLoading, setTemplatesLoading] = useState(true);
  const [templatesError, setTemplatesError] = useState<string | undefined>(undefined);
  const [refreshing, setRefreshing] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [modelStatus, setModelStatus] = useState<ComfyModelsStatus | undefined>(undefined);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelsError, setModelsError] = useState<string | undefined>(undefined);
  const [presets, setPresets] = useState<ComfyPromptPreset[]>([]);
  const [safety, setSafety] = useState<ComfyPromptSafety | undefined>(undefined);
  const [presetsLoading, setPresetsLoading] = useState(true);
  const [presetsError, setPresetsError] = useState<string | undefined>(undefined);
  const [selectedCheckpoint, setSelectedCheckpoint] = useState('');
  const [templateId, setTemplateId] = useState<string>(() => {
    const stored = loadLocal<string>(`${STORAGE_PREFIX}${kind}`, '');
    return typeof stored === 'string' ? stored : '';
  });

  const loadStatus = useCallback(async (): Promise<ComfyStatusPayload | undefined> => {
    setStatusLoading(true);
    try {
      const data = await get<ComfyStatusPayload>('/api/media/comfy/status');
      setStatus(data);
      setStatusError(undefined);
      return data;
    } catch (error) {
      setStatus(undefined);
      setStatusError((error as Error).message || '读取 ComfyUI 状态失败');
      return undefined;
    } finally {
      setStatusLoading(false);
    }
  }, []);

  const loadTemplates = useCallback(async (): Promise<ComfyTemplateSummary[]> => {
    setTemplatesLoading(true);
    try {
      const data = await get<ComfyTemplatesPayload>('/api/media/comfy/templates');
      const list = Array.isArray(data?.templates) ? data.templates : [];
      setAllTemplates(list);
      setTemplatesError(undefined);
      return list;
    } catch (error) {
      setAllTemplates([]);
      setTemplatesError((error as Error).message || '读取 ComfyUI 模板列表失败');
      return [];
    } finally {
      setTemplatesLoading(false);
    }
  }, []);

  const loadModels = useCallback(async (): Promise<ComfyModelsStatus | undefined> => {
    setModelsLoading(true);
    try {
      const data = await get<ComfyModelsStatus>('/api/media/comfy/models');
      setModelStatus(data);
      setModelsError(data?.error ?? undefined);
      return data;
    } catch (error) {
      setModelStatus(undefined);
      setModelsError((error as Error).message || '读取 ComfyUI 模型清单失败');
      return undefined;
    } finally {
      setModelsLoading(false);
    }
  }, []);

  const loadPresets = useCallback(async () => {
    setPresetsLoading(true);
    try {
      const data = await get<ComfyPromptPresetsPayload>('/api/media/comfy/prompt-presets');
      setPresets(Array.isArray(data?.presets) ? data.presets : []);
      setSafety(data?.safety);
      setPresetsError(undefined);
    } catch (error) {
      setPresets([]);
      setPresetsError((error as Error).message || '读取提示词模板失败');
    } finally {
      setPresetsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    void loadTemplates();
    void loadModels();
    void loadPresets();
  }, [loadStatus, loadTemplates, loadModels, loadPresets]);

  const refresh = useCallback(
    async (silent = false) => {
      if (refreshing) return;
      setRefreshing(true);
      try {
        const [nextStatus] = await Promise.all([loadStatus(), loadTemplates(), loadModels()]);
        if (silent) return;
        if (nextStatus?.online) {
          toast.push('ok', `ComfyUI 已连接${nextStatus.version ? ` · v${nextStatus.version}` : ''}`);
        } else {
          toast.push('err', 'ComfyUI 未连接：参数区仍可用演示引擎或其它厂商');
        }
      } finally {
        setRefreshing(false);
      }
    },
    [loadStatus, loadTemplates, loadModels, refreshing, toast],
  );

  const selectCheckpoint = useCallback((name: string) => {
    setSelectedCheckpoint((current) => (current === name ? '' : name));
  }, []);

  const selectTemplate = useCallback(
    (id: string) => {
      setTemplateId(id);
      saveLocal(`${STORAGE_PREFIX}${kind}`, id);
    },
    [kind],
  );

  const templates = useMemo(() => allTemplates.filter((item) => item.kind === kind), [allTemplates, kind]);
  const effectiveTemplateId = templates.some((item) => item.id === templateId) ? templateId : '';
  const selectedTemplate = templates.find((item) => item.id === effectiveTemplateId);
  const online = status?.online === true;

  /** 一键推荐参数：优先当前模板的 recommended，其次按 status.recommended 显存档位 */
  const recommendation = useMemo<ComfyRecommendation | undefined>(() => {
    const templateRecommendation = selectedTemplate?.recommended;
    const templateParams = templateRecommendation?.params;
    if (templateParams && Object.keys(templateParams).length) {
      return {
        params: templateParams,
        note: templateRecommendation?.note,
        source: 'template',
        label: templateRecommendation?.vramGb ? `模板推荐 · ${templateRecommendation.vramGb}GB` : '模板推荐',
      };
    }
    const profile = status?.recommended?.profile;
    if (!profile) return undefined;
    const params = kind === 'video' ? profile.video : profile.image;
    const detected = status?.recommended?.detectedVramGb;
    return {
      params,
      note: profile.note,
      source: 'gpu',
      label:
        detected === null || detected === undefined
          ? `保守档 ${profile.label}（未检测到显卡）`
          : `按显存推荐 · ${profile.label}`,
    };
  }, [selectedTemplate, status, kind]);

  return {
    status,
    statusLoading,
    statusError,
    online,
    checkpoints: status?.checkpoints ?? [],
    queue: status?.queue,
    recommendedInfo: status?.recommended,
    recommendation,
    templates,
    allTemplates,
    templatesLoading,
    templatesError,
    templateId: effectiveTemplateId,
    selectedTemplate,
    selectTemplate,
    refresh,
    refreshing,
    modalOpen,
    openWorkflow: () => setModalOpen(true),
    closeWorkflow: () => setModalOpen(false),
    reloadTemplates: loadTemplates,
    modelStatus,
    modelsLoading,
    modelsError,
    reloadModels: loadModels,
    selectedCheckpoint,
    selectCheckpoint,
    presets,
    safety,
    presetsLoading,
    presetsError,
  };
}

/* ------------------------------------------------------------------ 本地引擎信息条 */

/** 把推荐参数格式化成一行中文摘要，用于引擎条 tooltip 与 toast */
export function describeRecommended(params?: ComfyRecommendedParams): string {
  if (!params) return '无推荐参数';
  const parts: string[] = [];
  if (params.width && params.height) parts.push(`${params.width}×${params.height}`);
  if (params.steps) parts.push(`${params.steps} 步`);
  if (params.cfg !== undefined) parts.push(`CFG ${params.cfg}`);
  if (params.batch) parts.push(`batch ${params.batch}`);
  if (params.duration) parts.push(`${params.duration} 秒`);
  if (params.fps) parts.push(`${params.fps} fps`);
  if (params.strength !== undefined) parts.push(`strength ${params.strength}`);
  if (params.denoise !== undefined) parts.push(`denoise ${params.denoise}`);
  if (params.sampler) parts.push(params.sampler);
  return parts.length ? parts.join(' · ') : '无推荐参数';
}

/** 推荐参数短摘要（引擎条选中模板行用，避免挤占宽度） */
function describeRecommendedShort(params?: ComfyRecommendedParams): string {
  if (!params) return '';
  const parts: string[] = [];
  if (params.width && params.height) parts.push(`${params.width}×${params.height}`);
  if (params.steps) parts.push(`${params.steps} 步`);
  if (params.duration) parts.push(`${params.duration} 秒`);
  else if (params.fps) parts.push(`${params.fps} fps`);
  return parts.join(' · ');
}

export function ComfyEngineBar({
  status,
  statusLoading,
  statusError,
  templates,
  templatesLoading,
  templatesError,
  templateId,
  selectedTemplate,
  recommendation,
  templateTotal,
  selectedCheckpoint,
  modelCount,
  onOpenModels,
  onOpenQueue,
  onSelectTemplate,
  onApplyRecommended,
  onOpenWorkflow,
  onRefresh,
  refreshing,
}: {
  status: ComfyStatusPayload | undefined;
  statusLoading: boolean;
  statusError: string | undefined;
  templates: ComfyTemplateSummary[];
  templatesLoading: boolean;
  templatesError: string | undefined;
  templateId: string;
  selectedTemplate?: ComfyTemplateSummary;
  recommendation?: ComfyRecommendation;
  /** 全部模板数量（含另一 kind）；缺省时用 status.templateCount 或当前列表数量 */
  templateTotal?: number;
  selectedCheckpoint?: string;
  /** 模型总数（来自 /api/media/comfy/models 的 counts 之和） */
  modelCount?: number;
  onOpenModels?: () => void;
  onOpenQueue?: () => void;
  onSelectTemplate: (id: string) => void;
  onApplyRecommended?: (params: ComfyRecommendedParams) => void;
  onOpenWorkflow: () => void;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  const [guideOpen, setGuideOpen] = useState(false);
  const toast = useToast();
  const device = status?.devices?.[0];
  const online = status?.online === true;
  const engineLabel = online ? device?.name?.trim() || '未检测到显卡' : '未检测到本地引擎';
  const vramText = online
    ? device && device.vramTotal > 0
      ? `显存 ${formatFreeGib(device.vramFree)}/${formatGib(device.vramTotal)} GB`
      : '显存未知'
    : '显存未知';
  const checkpoints = status?.checkpoints ?? [];
  const checkpointTitle = checkpoints.length
    ? `可用模型（${checkpoints.length}）\n${checkpoints.slice(0, 40).join('\n')}${
        checkpoints.length > 40 ? '\n…' : ''
      }`
    : '未读取到可用模型（ComfyUI /object_info 的 CheckpointLoader 列表为空）';
  const stateTitle = statusError
    ? `状态接口读取失败：${statusError}`
    : status?.error || `探测地址：${status?.baseUrl ?? DEFAULT_BASE_URL}`;
  const templateStateText = templatesLoading
    ? '模板加载中'
    : templatesError
      ? '模板读取失败'
      : `模板 ${templateTotal ?? status?.templateCount ?? templates.length} 套`;
  const templateTitle = templatesError
    ? `模板读取失败：${templatesError}`
    : `工作流模板（${templates.length} 个）${selectedHint(templates, templateId)}`;
  const queue = status?.queue;
  const queueTitle = queue
    ? [
        `运行中 ${queue.running} · 等待 ${queue.pending}`,
        ...queue.items
          .slice(0, 8)
          .map((item) => `${item.state === 'running' ? '运行' : '等待'} #${item.number} · ${item.nodeCount} 节点 · ${item.promptId.slice(0, 8)}`),
      ].join('\n')
    : '尚未读取到 ComfyUI 队列';
  const tags = selectedTemplate?.tags ?? [];
  const recommendedText = recommendation ? describeRecommended(recommendation.params) : '';
  const recommendTitle = recommendation
    ? `${recommendation.label}\n推荐：${recommendedText}${recommendation.note ? `\n${recommendation.note}` : ''}`
    : '当前没有可套用的推荐参数';
  const offlineDetail = statusError
    ? `${statusError}${/404|资源不存在/.test(statusError) ? '（后端可能尚未重启到包含 ComfyUI 路由的版本）' : ''}`
    : status?.error || `尚未读取到 ComfyUI 状态，默认探测 ${DEFAULT_BASE_URL}。`;

  return (
    <div className="comfy-bar" role="group" aria-label="本地引擎">
      <div className="comfy-bar-row">
        <span className={`chip ${online ? 'ok' : 'err'}`} title={stateTitle} aria-label={online ? 'ComfyUI 在线' : 'ComfyUI 离线'}>
          <span className={`dot ${online ? '' : 'off'}`} />
          ComfyUI
        </span>
        <span className="comfy-engine" title={online ? `${engineLabel}（${device?.type ?? '设备'}）· v${status?.version ?? '未知'}` : offlineDetail}>
          {engineLabel}
        </span>
        <span className="comfy-vram" title={device ? `${device.vramFree} / ${device.vramTotal} 字节` : '未检测到显卡'}>
          {vramText}
        </span>
        {online ? (
          <span className="comfy-ckpt" title={checkpointTitle}>
            模型 {checkpoints.length}
          </span>
        ) : null}
        <span className="comfy-tplcount" title={templateTitle}>
          {templateStateText}
        </span>
        {online && status?.version ? (
          <span className="comfy-version" title={`ComfyUI 版本 ${status.version}`}>
            v{status.version}
          </span>
        ) : null}
        {onOpenQueue ? (
          <button
            type="button"
            className={`comfy-queue comfy-queue-btn ${online ? '' : 'offline'} ${
              online && queue && (queue.running > 0 || queue.pending > 0) ? 'busy' : ''
            }`}
            title={online ? `${queueTitle}\n点击查看队列与清空` : 'ComfyUI 离线，启动后可管理队列'}
            aria-label={
              online
                ? `ComfyUI 队列：运行 ${queue?.running ?? 0}，等待 ${queue?.pending ?? 0}`
                : 'ComfyUI 离线，启动后可管理队列'
            }
            aria-disabled={!online}
            onClick={() => {
              if (online) onOpenQueue();
              else toast.push('info', 'ComfyUI 离线，启动后可管理队列');
            }}
          >
            队列 {online ? `${queue?.running ?? 0}/${queue?.pending ?? 0}` : '—'}
          </button>
        ) : (
          <span
            className={`comfy-queue ${queue && (queue.running > 0 || queue.pending > 0) ? 'busy' : ''}`}
            title={queueTitle}
            aria-label={`ComfyUI 队列：运行 ${queue?.running ?? 0}，等待 ${queue?.pending ?? 0}`}
          >
            队列 {queue?.running ?? 0}/{queue?.pending ?? 0}
          </span>
        )}
        {online ? null : (
          <Button
            size="sm"
            variant="ghost"
            icon={guideOpen ? 'close' : 'terminal'}
            className="comfy-guide-btn"
            title="ComfyUI 未连接：查看启动命令与 AMD 三种运行路线"
            onClick={() => setGuideOpen((value) => !value)}
          >
            {guideOpen ? '收起指引' : '启动指引'}
          </Button>
        )}
      </div>

      <div className="comfy-bar-row comfy-bar-controls">
        <select
          className="select comfy-template-select"
          value={templateId}
          aria-label="ComfyUI 工作流模板"
          disabled={templatesLoading || !templates.length}
          title={templateTitle}
          onChange={(event) => onSelectTemplate(event.target.value)}
        >
          <option value="">
            {templatesLoading ? '加载模板…' : templates.length ? '自动选择模板' : '无可用模板'}
          </option>
          {templates.map((template) => (
            <option key={template.id} value={template.id}>
              {template.name}
              {template.builtIn ? '' : '（自定义）'}
            </option>
          ))}
        </select>
        {onOpenModels ? (
          <Button
            size="sm"
            variant="ghost"
            icon="folder"
            className="comfy-models-btn"
            title="查看 ComfyUI 模型分组（Checkpoint / UNET / LoRA / VAE / CLIP / ControlNet）"
            onClick={onOpenModels}
          >
            模型 {modelCount ?? 0}
          </Button>
        ) : null}
        {selectedCheckpoint ? (
          <span className="comfy-tag comfy-ckpt-tag" title={`生成时作为 params.checkpoint 注入模板 {{CHECKPOINT}}：${selectedCheckpoint}`}>
            ckpt {selectedCheckpoint}
          </span>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          icon="bolt"
          className="comfy-reco-btn"
          title={recommendTitle}
          disabled={!recommendation}
          onClick={() => {
            if (recommendation) onApplyRecommended?.(recommendation.params);
          }}
        >
          套用推荐
        </Button>
        <Button
          size="sm"
          variant="ghost"
          icon="refresh"
          className="media-icon-btn comfy-refresh"
          title={statusError ? '刷新（当前状态接口不可用）' : '刷新 ComfyUI 状态与队列'}
          aria-label="刷新本地引擎"
          loading={refreshing || statusLoading || templatesLoading}
          disabled={refreshing}
          onClick={onRefresh}
        />
        <Button size="sm" variant="ghost" icon="terminal" className="comfy-workflow-btn" onClick={onOpenWorkflow}>
          工作流 JSON
        </Button>
      </div>

      {!online && guideOpen ? (
        <div className="comfy-guide">
          <span className="comfy-guide-err">{offlineDetail}</span>
          <span>启动 ComfyUI（默认 8188 端口）后点「刷新」；改过端口时到「设置 → 模型与厂商 → ComfyUI」同步 Base URL。</span>
          <code className="comfy-cmd">python main.py --listen 127.0.0.1 --port 8188</code>
          <ul className="comfy-routes">
            <li>
              <strong>ZLUDA</strong>：Windows 下优先尝试，把 CUDA 调用翻译成 HIP，装整合包即可跑 SDXL。
            </li>
            <li>
              <strong>ROCm</strong>：Linux / 双系统性能最好，需要配套 PyTorch ROCm 轮子与对应显卡驱动。
            </li>
            <li>
              <strong>DirectML</strong>：Windows 兜底方案，torch-directml 安装最省事，但速度明显更慢、显存管理更粗。
            </li>
          </ul>
          <span className="comfy-offline-foot">离线时可用演示引擎或其它厂商生成；接上 ComfyUI 后选择 ComfyUI 模型即可走本地工作流。</span>
        </div>
      ) : null}

      {online && checkpoints.length === 0 ? (
        <div className="comfy-empty-models">
          <Icon name="folder" size={12} />
          <span>在线但未检测到模型：把 .safetensors 放进 ComfyUI/models/checkpoints，或在「工作流 JSON」里改模板 ckpt_name。</span>
        </div>
      ) : null}

      {selectedTemplate ? (
        <div className="comfy-selected" title={selectedTemplate.description || selectedTemplate.name}>
          <Icon name="terminal" size={12} />
          <span className="comfy-selected-text">
            {selectedTemplate.placeholders.length} 个占位符
            {selectedTemplate.hasImageInput ? ' · 参考图' : ' · 纯文生图'}
          </span>
          {tags.length ? (
            <span className="comfy-tags" title={tags.join(' · ')}>
              {tags.slice(0, 3).map((tag) => (
                <span className="comfy-tag" key={tag}>
                  {tag}
                </span>
              ))}
            </span>
          ) : null}
          {recommendation?.source === 'template' ? (
            <span className="comfy-reco-note" title={recommendation.note || recommendedText}>
              推荐 {describeRecommendedShort(recommendation.params)}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function selectedHint(templates: ComfyTemplateSummary[], templateId: string): string {
  const hit = templates.find((template) => template.id === templateId);
  if (!hit) return ' · 当前自动选择';
  return ` · 当前：${hit.name}（${hit.placeholders.length} 个占位符${hit.hasImageInput ? ' · 支持参考图' : ''}）`;
}

/* ------------------------------------------------------------------ 工作流 JSON 编辑器 */

export function ComfyWorkflowModal({
  open,
  onClose,
  templates,
  templatesLoading,
  templatesError,
  initialId,
  defaultKind,
  reloadTemplates,
}: {
  open: boolean;
  onClose: () => void;
  templates: ComfyTemplateSummary[];
  templatesLoading: boolean;
  templatesError: string | undefined;
  initialId?: string;
  defaultKind: ComfyKind;
  reloadTemplates: () => Promise<ComfyTemplateSummary[]>;
}) {
  const toast = useToast();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ComfyTemplateDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | undefined>(undefined);
  const [detailHint, setDetailHint] = useState<string | undefined>(undefined);
  const [detailTick, setDetailTick] = useState(0);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [saveAsOpen, setSaveAsOpen] = useState(false);
  const [saveAsId, setSaveAsId] = useState('');
  const [saveAsName, setSaveAsName] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionError, setActionError] = useState<string | undefined>(undefined);
  const [actionHint, setActionHint] = useState<string | undefined>(undefined);
  const [listMode, setListMode] = useState<'templates' | 'examples'>('templates');
  const [examples, setExamples] = useState<ComfyExampleSummary[]>([]);
  const [examplesLoading, setExamplesLoading] = useState(false);
  const [examplesError, setExamplesError] = useState<string | undefined>(undefined);
  const [importingExampleId, setImportingExampleId] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);

  const loadExamples = useCallback(async () => {
    setExamplesLoading(true);
    try {
      const data = await get<ComfyExamplesPayload>('/api/media/comfy/examples');
      setExamples(Array.isArray(data?.examples) ? data.examples : []);
      setExamplesError(undefined);
    } catch (error) {
      setExamples([]);
      setExamplesError((error as Error).message || '读取示例库失败');
    } finally {
      setExamplesLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void loadExamples();
  }, [open, loadExamples]);

  // 当前页面的模板排前面，保持与顶部下拉一致的心智
  const ordered = useMemo(() => {
    const rank = (template: ComfyTemplateSummary) => (template.kind === defaultKind ? 0 : 1);
    return [...templates].sort((a, b) => rank(a) - rank(b));
  }, [templates, defaultKind]);

  // 关闭时清空临时状态，下次打开从当前页选中模板开始
  useEffect(() => {
    if (open) return;
    setActiveId(null);
    setDetail(null);
    setDraft('');
    setDetailError(undefined);
    setDetailHint(undefined);
    setEditing(false);
    setSaveAsOpen(false);
    setConfirmDelete(false);
    setActionError(undefined);
    setActionHint(undefined);
    setWarnings([]);
    setListMode('templates');
  }, [open]);

  // 打开后或列表从空变有内容时，选一个默认模板
  useEffect(() => {
    if (!open || activeId || !templates.length) return;
    const preferred =
      initialId && templates.some((template) => template.id === initialId)
        ? initialId
        : (ordered[0]?.id ?? null);
    setActiveId(preferred);
  }, [open, activeId, templates, initialId, ordered]);

  // 加载详情（只读预览 + 编辑草稿）
  useEffect(() => {
    if (!open || !activeId) {
      setDetail(null);
      setDraft('');
      return;
    }
    let alive = true;
    setDetailLoading(true);
    setDetailError(undefined);
    setDetailHint(undefined);
    setEditing(false);
    setSaveAsOpen(false);
    setConfirmDelete(false);
    setActionError(undefined);
    setActionHint(undefined);
    setWarnings([]);
    void (async () => {
      try {
        const data = await get<ComfyTemplateDetail>(
          `/api/media/comfy/templates/${encodeURIComponent(activeId)}`,
        );
        if (!alive) return;
        setDetail(data);
        setDraft(JSON.stringify(data.workflow, null, 2));
        setSaveAsId(`${data.id}-copy`.slice(0, 120));
        setSaveAsName(`${data.name} 副本`);
      } catch (error) {
        if (!alive) return;
        setDetail(null);
        setDraft('');
        setDetailError((error as Error).message || '加载模板详情失败');
        setDetailHint(readHint(error));
        toast.push('err', `加载工作流模板失败：${(error as Error).message}`);
      } finally {
        if (alive) setDetailLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [open, activeId, detailTick, toast]);

  const resetDraft = () => {
    setDraft(detail ? JSON.stringify(detail.workflow, null, 2) : '');
    setActionError(undefined);
    setActionHint(undefined);
  };

  const startEditing = () => {
    if (!detail) return;
    setDraft(JSON.stringify(detail.workflow, null, 2));
    setActionError(undefined);
    setActionHint(undefined);
    setEditing(true);
  };

  const cancelEditing = () => {
    setEditing(false);
    resetDraft();
  };

  const readWorkflowDraft = (): Record<string, unknown> | undefined => {
    const parsed = parseWorkflowJson(draft);
    if (!parsed.workflow) {
      const message = parsed.error ?? '工作流 JSON 不合法';
      setActionError(message);
      setActionHint(undefined);
      toast.push('err', message);
      return undefined;
    }
    return parsed.workflow;
  };

  const handleSaveChanges = async () => {
    if (!detail || saving) return;
    const workflow = readWorkflowDraft();
    if (!workflow) return;
    setSaving(true);
    setActionError(undefined);
    setActionHint(undefined);
    setWarnings([]);
    try {
      const saved = await api<ComfyTemplateImportResult>(
        `/api/media/comfy/templates/${encodeURIComponent(detail.id)}`,
        {
          method: 'PUT',
          json: {
            name: detail.name,
            kind: detail.kind,
            description: detail.description,
            workflow,
          },
        },
      );
      setDetail(saved);
      setDraft(JSON.stringify(saved.workflow, null, 2));
      setEditing(false);
      setWarnings(saved.warnings ?? []);
      toast.push('ok', `已保存模板「${saved.name}」`);
      await reloadTemplates();
    } catch (error) {
      const message = (error as Error).message || '保存模板失败';
      setActionError(message);
      setActionHint(readHint(error));
      toast.push('err', message);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAs = async () => {
    if (!detail || saving) return;
    const targetId = saveAsId.trim();
    const idProblem = templateIdProblem(targetId);
    if (idProblem) {
      setActionError(idProblem);
      setActionHint(undefined);
      toast.push('err', idProblem);
      return;
    }
    const workflow = readWorkflowDraft();
    if (!workflow) return;
    setSaving(true);
    setActionError(undefined);
    setActionHint(undefined);
    setWarnings([]);
    try {
      const saved = await api<ComfyTemplateImportResult>(
        `/api/media/comfy/templates/${encodeURIComponent(targetId)}`,
        {
          method: 'PUT',
          json: {
            name: saveAsName.trim() || detail.name,
            kind: detail.kind,
            description: detail.description,
            workflow,
          },
        },
      );
      const list = await reloadTemplates();
      setSaveAsOpen(false);
      setActiveId(saved.id);
      setSaveAsId(`${saved.id}-copy`.slice(0, 120));
      setSaveAsName(`${saved.name} 副本`);
      setWarnings(saved.warnings ?? []);
      toast.push('ok', `已另存为「${saved.name}」（${saved.id}）`);
      if (!list.some((template) => template.id === saved.id) && list.length === 0) {
        toast.push('info', '模板列表暂时为空，点「刷新」可重新读取');
      }
    } catch (error) {
      const message = (error as Error).message || '另存为模板失败';
      setActionError(message);
      setActionHint(readHint(error));
      toast.push('err', message);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!detail || deleting) return;
    setDeleting(true);
    setActionError(undefined);
    setActionHint(undefined);
    try {
      await api(`/api/media/comfy/templates/${encodeURIComponent(detail.id)}`, { method: 'DELETE' });
      toast.push('ok', `已删除自定义模板「${detail.name}」`);
      const list = await reloadTemplates();
      const next = list.find((template) => template.kind === defaultKind) ?? list[0];
      setConfirmDelete(false);
      setActiveId(next?.id ?? null);
    } catch (error) {
      const message = (error as Error).message || '删除模板失败';
      setActionError(message);
      setActionHint(readHint(error));
      toast.push('err', message);
    } finally {
      setDeleting(false);
    }
  };

  /** 从示例库导入：PUT /templates/:id { from: 'example:<id>' }，示例库 = 内置 + data/comfy-examples/ */
  const handleImportExample = async (example: ComfyExampleSummary) => {
    if (importingExampleId) return;
    setImportingExampleId(example.id);
    setActionError(undefined);
    setActionHint(undefined);
    setWarnings([]);
    try {
      const saved = await api<ComfyTemplateImportResult>(
        `/api/media/comfy/templates/${encodeURIComponent(example.id)}`,
        { method: 'PUT', json: { from: `example:${example.id}` } },
      );
      const list = await reloadTemplates();
      setActiveId(saved.id);
      setListMode('templates');
      setWarnings(saved.warnings ?? []);
      toast.push(
        'ok',
        `已从示例库导入「${saved.name}」（${saved.id}）${saved.warnings?.length ? ` · ${saved.warnings.length} 条提示` : ''}`,
      );
      if (!list.some((template) => template.id === saved.id)) {
        toast.push('info', '模板列表已刷新，若未出现请点「刷新」');
      }
    } catch (error) {
      const message = (error as Error).message || '从示例库导入失败';
      setActionError(message);
      setActionHint(readHint(error));
      toast.push('err', message);
    } finally {
      setImportingExampleId(null);
    }
  };

  const reloadDetail = () => {
    setDetailTick((tick) => tick + 1);
  };

  return (
    <Modal
      open={open}
      title="ComfyUI 工作流 JSON"
      onClose={onClose}
      width={920}
      footer={
        <>
          <span className="field-hint comfy-foot-hint" title="GET / PUT / DELETE /api/media/comfy/templates/:id">
            模板可导入、另存为自定义模板或删除自定义模板；内置模板可被同名自定义模板覆盖，删掉覆盖后恢复内置版本。
          </span>
          <span className="spacer" />
          <Button size="sm" variant="ghost" onClick={onClose}>
            关闭
          </Button>
        </>
      }
    >
      <div className="comfy-editor">
        <aside className="comfy-editor-list" aria-label="工作流模板与示例库">
          <div className="comfy-editor-tabs">
            <button
              type="button"
              className={`comfy-editor-tab ${listMode === 'templates' ? 'active' : ''}`}
              onClick={() => setListMode('templates')}
            >
              模板 {templates.length}
            </button>
            <button
              type="button"
              className={`comfy-editor-tab ${listMode === 'examples' ? 'active' : ''}`}
              onClick={() => setListMode('examples')}
            >
              示例库 {examples.length}
            </button>
          </div>

          {listMode === 'templates' ? (
            <>
              {templatesLoading && !templates.length ? (
                <div className="comfy-editor-skeletons">
                  {[0, 1, 2, 3].map((index) => (
                    <div key={index} className="skeleton" style={{ height: 54, borderRadius: 8 }} />
                  ))}
                </div>
              ) : null}
              {templatesError ? <div className="media-error">模板列表读取失败：{templatesError}</div> : null}
              {!templatesLoading && !templates.length ? (
                <div className="comfy-editor-list-empty">
                  还没有工作流模板。切到「示例库」导入一套，或启动 ComfyUI 后导出 API JSON 另存为自定义模板。
                </div>
              ) : null}
              {ordered.map((template) => {
                const tags = template.tags ?? [];
                const recommendation = template.recommended;
                return (
                  <button
                    key={template.id}
                    type="button"
                    className={`comfy-editor-item ${template.id === activeId ? 'active' : ''}`}
                    onClick={() => setActiveId(template.id)}
                  >
                    <span className="comfy-editor-item-top">
                      <strong>{template.name}</strong>
                      <Chip>{template.kind === 'video' ? '视频' : '图像'}</Chip>
                      {template.builtIn ? null : <Chip tone="accent">自定义</Chip>}
                    </span>
                    <span className="comfy-editor-item-desc">{template.description || '（无说明）'}</span>
                    {tags.length ? (
                      <span className="comfy-tags comfy-editor-item-tags" title={tags.join(' · ')}>
                        {tags.slice(0, 4).map((tag) => (
                          <span className="comfy-tag" key={tag}>
                            {tag}
                          </span>
                        ))}
                      </span>
                    ) : null}
                    <span className="comfy-editor-item-meta">
                      {template.placeholders.length} 占位符 · {template.nodeCount} 节点
                      {recommendation?.vramGb ? ` · 推荐 ${recommendation.vramGb}GB` : ''}
                      {recommendation?.params ? ` · ${describeRecommendedShort(recommendation.params)}` : ''}
                    </span>
                  </button>
                );
              })}
            </>
          ) : (
            <>
              {examplesLoading && !examples.length ? (
                <div className="comfy-editor-skeletons">
                  {[0, 1, 2].map((index) => (
                    <div key={index} className="skeleton" style={{ height: 62, borderRadius: 8 }} />
                  ))}
                </div>
              ) : null}
              {examplesError ? <div className="media-error">示例库读取失败：{examplesError}</div> : null}
              {!examplesLoading && !examples.length && !examplesError ? (
                <div className="comfy-editor-list-empty">示例库为空，可把示例 JSON 放进 data/comfy-examples/。</div>
              ) : null}
              {examples.map((example) => (
                <div key={example.id} className="comfy-editor-item comfy-example-item">
                  <span className="comfy-editor-item-top">
                    <strong>{example.name}</strong>
                    <Chip>{example.kind === 'video' ? '视频' : '图像'}</Chip>
                    {example.source === 'file' ? <Chip tone="accent">文件</Chip> : null}
                  </span>
                  <span className="comfy-editor-item-desc">{example.description || '（无说明）'}</span>
                  <span className="comfy-editor-item-meta">
                    {example.tags.length ? example.tags.slice(0, 3).join(' · ') : '无标签'} · {example.placeholders.length} 占位符 · {example.nodeCount} 节点
                  </span>
                  <div className="comfy-example-actions">
                    <span className="comfy-example-id" title={`示例 id：${example.id}`}>
                      {example.id}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="download"
                      loading={importingExampleId === example.id}
                      disabled={Boolean(importingExampleId)}
                      onClick={() => void handleImportExample(example)}
                      title={`导入为模板：PUT /api/media/comfy/templates/${example.id} { from: "example:${example.id}" }`}
                    >
                      导入为模板
                    </Button>
                  </div>
                </div>
              ))}
            </>
          )}
        </aside>

        <div className="comfy-editor-main">
          {!activeId && !templatesLoading ? (
            <div className="empty comfy-editor-empty">
              <Icon name="terminal" size={22} />
              <strong>还没有可管理的工作流</strong>
              <span className="tiny">
                在 ComfyUI 里调好工作流 →「Workflow → Export (API)」→ 另存为自定义模板；模板文件在 data/comfy-workflows/。
              </span>
            </div>
          ) : detailLoading ? (
            <div className="comfy-editor-loading">
              <div className="skeleton" style={{ height: 24, width: '40%', borderRadius: 6 }} />
              <div className="skeleton" style={{ height: 52, borderRadius: 8 }} />
              <div className="skeleton" style={{ height: 264, borderRadius: 8 }} />
            </div>
          ) : detailError ? (
            <div className="comfy-editor-loading">
              <div className="media-error">
                加载模板详情失败：{detailError}
                {detailHint ? <div className="comfy-hint">提示：{detailHint}</div> : null}
              </div>
              <div className="comfy-editor-actions">
                <Button size="sm" variant="ghost" icon="refresh" onClick={reloadDetail}>
                  重新加载
                </Button>
                <Button size="sm" variant="ghost" icon="refresh" onClick={() => void reloadTemplates()}>
                  刷新模板列表
                </Button>
              </div>
            </div>
          ) : detail ? (
            <>
              <header className="comfy-editor-head">
                <div className="comfy-editor-title">
                  <strong>{detail.name}</strong>
                  <Chip>{detail.kind === 'video' ? '视频' : '图像'}</Chip>
                  <Chip tone={detail.builtIn ? 'default' : 'accent'}>{detail.builtIn ? '内置' : '自定义'}</Chip>
                  {detail.hasImageInput ? <Chip tone="ok">支持参考图</Chip> : null}
                </div>
                <p className="comfy-editor-desc">{detail.description || '这个模板没有填写说明。'}</p>
                <div className="comfy-editor-meta">
                  <span>
                    id：<code>{detail.id}</code>
                  </span>
                  <span>{detail.nodeCount} 个节点</span>
                  {detail.placeholders.length ? (
                    detail.placeholders.map((placeholder) => (
                      <code key={placeholder} className="comfy-ph">
                        {placeholder}
                      </code>
                    ))
                  ) : (
                    <span>无占位符</span>
                  )}
                </div>
                {(detail.tags?.length || detail.recommended) ? (
                  <div className="comfy-editor-meta">
                    {detail.tags?.map((tag) => (
                      <span className="comfy-tag" key={tag}>
                        {tag}
                      </span>
                    ))}
                    {detail.recommended?.params ? (
                      <span className="comfy-reco-note" title={detail.recommended.note || describeRecommended(detail.recommended.params)}>
                        推荐 {describeRecommendedShort(detail.recommended.params)}
                        {detail.recommended.vramGb ? ` · ${detail.recommended.vramGb}GB` : ''}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </header>

              <div className="comfy-editor-json">
                {editing ? (
                  <textarea
                    className="comfy-json-input"
                    aria-label="工作流 JSON 编辑"
                    value={draft}
                    spellCheck={false}
                    onChange={(event) => setDraft(event.target.value)}
                  />
                ) : (
                  <pre className="terminal-out comfy-json">{draft}</pre>
                )}
              </div>

              {warnings.length ? (
                <div className="comfy-warn" role="status">
                  <strong>
                    <Icon name="bolt" size={12} /> 后端提示（{warnings.length}）
                  </strong>
                  <ul>
                    {warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {actionError ? (
                <div className="media-error">
                  {actionError}
                  {actionHint ? <div className="comfy-hint">提示：{actionHint}</div> : null}
                </div>
              ) : null}

              <div className="comfy-editor-actions">
                {editing ? (
                  <>
                    {detail.builtIn ? (
                      <span className="field-hint">内置模板不可直接修改，请「另存为自定义模板」。</span>
                    ) : (
                      <Button size="sm" variant="primary" icon="check" loading={saving} onClick={() => void handleSaveChanges()}>
                        保存修改
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={cancelEditing}>
                      取消编辑
                    </Button>
                    <Button size="sm" variant="ghost" icon="refresh" onClick={resetDraft}>
                      还原
                    </Button>
                  </>
                ) : (
                  <Button size="sm" variant="ghost" icon="code" onClick={startEditing}>
                    编辑 JSON
                  </Button>
                )}
                <Button size="sm" variant="ghost" icon="plus" onClick={() => setSaveAsOpen((value) => !value)}>
                  另存为自定义模板
                </Button>
                {detail.builtIn ? null : confirmDelete ? (
                  <Button size="sm" variant="danger" icon="trash" loading={deleting} onClick={() => void handleDelete()}>
                    确认删除「{detail.name}」
                  </Button>
                ) : (
                  <Button size="sm" variant="ghost" icon="trash" onClick={() => setConfirmDelete(true)} title="仅自定义模板可删除">
                    删除自定义模板
                  </Button>
                )}
                {confirmDelete ? (
                  <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                    取消删除
                  </Button>
                ) : null}
              </div>

              {saveAsOpen ? (
                <div className="comfy-saveas">
                  <span className="field-label" title="PUT /api/media/comfy/templates/:id">
                    另存为自定义模板（同名 id 会覆盖已有自定义模板）
                  </span>
                  <div className="comfy-saveas-row">
                    <input
                      className="input"
                      aria-label="新模板 id"
                      value={saveAsId}
                      maxLength={120}
                      placeholder="模板 id，例如 my-sdxl"
                      onChange={(event) => setSaveAsId(event.target.value)}
                    />
                    <input
                      className="input"
                      aria-label="新模板名称"
                      value={saveAsName}
                      maxLength={120}
                      placeholder="模板名称"
                      onChange={(event) => setSaveAsName(event.target.value)}
                    />
                    <Button
                      size="sm"
                      variant="primary"
                      icon="check"
                      loading={saving}
                      disabled={!saveAsId.trim()}
                      onClick={() => void handleSaveAs()}
                    >
                      保存模板
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setSaveAsOpen(false)}>
                      取消
                    </Button>
                  </div>
                  <span className="field-hint">
                    JSON 必须来自 ComfyUI「Save (API Format)」；与内置模板同 id 会覆盖内置模板（删除后恢复内置版）。
                  </span>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ 模型分组选择器 */

const MODEL_GROUP_FALLBACK: Array<{ key: ComfyModelGroupKey; label: string }> = [
  { key: 'checkpoints', label: 'Checkpoint' },
  { key: 'unets', label: 'UNET' },
  { key: 'loras', label: 'LoRA' },
  { key: 'vae', label: 'VAE' },
  { key: 'clip', label: 'CLIP' },
  { key: 'controlnets', label: 'ControlNet' },
];

export function ComfyModelsModal({
  open,
  onClose,
  status,
  loading,
  error,
  selectedCheckpoint,
  onSelectCheckpoint,
  onAppendPrompt,
  onRefresh,
}: {
  open: boolean;
  onClose: () => void;
  status: ComfyModelsStatus | undefined;
  loading: boolean;
  error: string | undefined;
  selectedCheckpoint: string;
  onSelectCheckpoint: (name: string) => void;
  onAppendPrompt: (text: string) => void;
  onRefresh: () => void;
}) {
  const toast = useToast();
  const [tab, setTab] = useState<ComfyModelGroupKey>('checkpoints');
  const groups = status?.groups?.length
    ? status.groups
    : MODEL_GROUP_FALLBACK.map((group) => ({ ...group, items: [] as string[] }));
  const current = groups.find((group) => group.key === tab) ?? groups[0];

  const copyName = async (name: string) => {
    const ok = await copyText(name);
    toast.push(ok ? 'ok' : 'err', ok ? `已复制模型名：${name}` : '复制失败，请手动选择文本');
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="ComfyUI 模型分组"
      width={820}
      footer={
        <>
          <span className="field-hint" title="GET /api/media/comfy/models">
            模型清单只读；可复制名称后填到模板字段或提示词补充里。
          </span>
          <span className="spacer" />
          <Button size="sm" variant="ghost" icon="refresh" loading={loading} onClick={onRefresh}>
            刷新
          </Button>
          <Button size="sm" variant="ghost" onClick={onClose}>
            关闭
          </Button>
        </>
      }
    >
      <div className="comfy-models">
        {error ? <div className="media-error">模型清单读取失败：{error}</div> : null}
        <div className="comfy-model-tabs" role="tablist" aria-label="模型类型">
          {groups.map((group) => (
            <button
              key={group.key}
              type="button"
              role="tab"
              aria-selected={group.key === tab}
              className={`comfy-model-tab ${group.key === tab ? 'active' : ''}`}
              onClick={() => setTab(group.key)}
            >
              {group.label}
              <span className="comfy-model-count">{group.items.length}</span>
            </button>
          ))}
        </div>

        {loading ? (
          <div className="comfy-editor-loading">
            {[0, 1, 2, 3, 4].map((index) => (
              <div key={index} className="skeleton" style={{ height: 30, borderRadius: 7 }} />
            ))}
          </div>
        ) : current && current.items.length ? (
          <div className="comfy-model-list">
            {current.items.map((name) => {
              const active = tab === 'checkpoints' && selectedCheckpoint === name;
              return (
                <div className="comfy-model-item" key={name}>
                  <code className="comfy-model-name" title={name}>
                    {name}
                  </code>
                  {tab === 'checkpoints' ? (
                    <Button
                      size="sm"
                      variant={active ? 'primary' : 'ghost'}
                      icon={active ? 'check' : 'bolt'}
                      onClick={() => {
                        onSelectCheckpoint(name);
                        toast.push('ok', active ? '已取消生成 checkpoint' : '已设为生成 checkpoint');
                      }}
                    >
                      {active ? '已选' : '用此模型'}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="plus"
                      onClick={() => {
                        onAppendPrompt(` (${tab}: ${name})`);
                        toast.push('ok', '已加入提示词补充');
                      }}
                    >
                      加入提示词
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" icon="copy" onClick={() => void copyName(name)}>
                    复制
                  </Button>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="empty comfy-editor-empty">
            <Icon name="folder" size={22} />
            <strong>没有 {current?.label ?? '模型'}</strong>
            <span className="tiny">
              把文件放进 ComfyUI/models/{tab === 'checkpoints' ? 'checkpoints' : tab}/ 后点「刷新」；CPU 版无模型时这里为空是正常的。
            </span>
          </div>
        )}
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ 队列面板 */

export function ComfyQueueModal({
  open,
  onClose,
  queue,
  onRefresh,
}: {
  open: boolean;
  onClose: () => void;
  queue: ComfyQueueStatus | undefined;
  onRefresh: () => void;
}) {
  const toast = useToast();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const items = queue?.items ?? [];
  const running = items.filter((item) => item.state === 'running');
  const pending = items.filter((item) => item.state === 'pending');

  const removeItem = async (promptId: string) => {
    if (busyId) return;
    setBusyId(promptId);
    setError(undefined);
    try {
      const result = await api<ComfyQueueMutationResult>('/api/media/comfy/queue/delete', {
        method: 'POST',
        json: { promptIds: [promptId] },
      });
      if (!result.ok) throw new Error(result.error || 'ComfyUI 未确认删除');
      toast.push('ok', '已从 ComfyUI 队列删除');
      onRefresh();
    } catch (err) {
      const message = (err as Error).message || '删除队列项失败';
      setError(message);
      toast.push('err', message);
    } finally {
      setBusyId(null);
    }
  };

  const clearQueue = async () => {
    if (clearing) return;
    setClearing(true);
    setError(undefined);
    try {
      const result = await api<ComfyQueueMutationResult>('/api/media/comfy/queue/clear', { method: 'POST', json: {} });
      if (!result.ok) throw new Error(result.error || 'ComfyUI 未确认清空');
      toast.push('ok', '已清空 ComfyUI 队列');
      setConfirmClear(false);
      onRefresh();
    } catch (err) {
      const message = (err as Error).message || '清空队列失败';
      setError(message);
      toast.push('err', message);
    } finally {
      setClearing(false);
    }
  };

  const renderList = (list: ComfyQueueItem[], title: string) => (
    <section className="comfy-queue-section">
      <div className="comfy-queue-section-title">
        {title} <span className="media-count">{list.length}</span>
      </div>
      {list.length ? (
        <div className="comfy-queue-list">
          {list.map((item) => (
            <div className="comfy-queue-item" key={item.promptId}>
              <Chip tone={item.state === 'running' ? 'ok' : 'default'}>{item.state === 'running' ? '运行中' : '等待中'}</Chip>
              <span className="comfy-queue-num">#{item.number}</span>
              <code className="comfy-queue-prompt" title={item.promptId}>
                {item.promptId}
              </code>
              <span className="comfy-queue-nodes">{item.nodeCount} 节点</span>
              <Button
                size="sm"
                variant="ghost"
                icon="trash"
                loading={busyId === item.promptId}
                disabled={Boolean(busyId)}
                onClick={() => void removeItem(item.promptId)}
              >
                删除
              </Button>
            </div>
          ))}
        </div>
      ) : (
        <div className="comfy-queue-empty">没有{title}</div>
      )}
    </section>
  );

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        title="ComfyUI 队列"
        width={780}
        footer={
          <>
            <span className="field-hint" title="GET /api/media/comfy/status · POST /api/media/comfy/queue/*">
              队列来自 ComfyUI 当前任务；删除或清空会同步到 ComfyUI。
            </span>
            <span className="spacer" />
            <Button size="sm" variant="ghost" icon="refresh" onClick={onRefresh}>
              刷新
            </Button>
            <Button size="sm" variant="ghost" onClick={onClose}>
              关闭
            </Button>
          </>
        }
      >
        <div className="comfy-queue-panel">
          <div className="comfy-queue-head">
            <Chip tone="ok">运行 {running.length}</Chip>
            <Chip>等待 {pending.length}</Chip>
            <span className="spacer" />
            <Button
              size="sm"
              variant="danger"
              icon="trash"
              disabled={!queue?.total || clearing}
              onClick={() => setConfirmClear(true)}
            >
              清空队列
            </Button>
          </div>
          {error ? <div className="media-error">{error}</div> : null}
          {renderList(running, '运行中')}
          {renderList(pending, '等待中')}
        </div>
      </Modal>

      <div className="comfy-confirm-layer">
        <Modal
          open={open && confirmClear}
          onClose={() => setConfirmClear(false)}
          title="清空 ComfyUI 队列？"
          width={420}
          footer={
            <>
              <Button size="sm" variant="ghost" onClick={() => setConfirmClear(false)}>
                取消
              </Button>
              <Button size="sm" variant="danger" icon="trash" loading={clearing} onClick={() => void clearQueue()}>
                确认清空
              </Button>
            </>
          }
        >
          <div className="comfy-queue-confirm">
            将删除 ComfyUI 队列中的 <strong>{queue?.running ?? 0} 个运行中 + {queue?.pending ?? 0} 个等待中</strong> 任务；
            已开始运行的任务会在 ComfyUI 侧继续执行或中断，需要时可再提交。此操作不可撤销。
          </div>
        </Modal>
      </div>
    </>
  );
}
