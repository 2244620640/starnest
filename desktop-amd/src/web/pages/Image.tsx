import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ModelPicker, type ModelSelection } from '../components/ModelPicker.tsx';
import { Button, Chip, Field, Modal, Progress, Segmented, useAsync, useToast } from '../components/ui.tsx';
import { Icon } from '../components/icons.tsx';
import {
  ComfyEngineBar,
  ComfyModelsModal,
  ComfyQueueModal,
  ComfyWorkflowModal,
  describeRecommended,
  useComfyStudio,
  type ComfyPromptPreset,
  type ComfyRecommendedParams,
} from '../components/ComfyPanel.tsx';
import type { SavedPrompt } from '../components/gallery/PromptLibrary.tsx';
import { del, formatRelative, get, loadLocal, post, saveLocal, uploadFiles } from '../lib/api.ts';
import { useApp } from '../lib/appContext.tsx';
import { navigate } from '../lib/router.ts';
import {
  describePromptEnhanceError,
  fetchPromptEnhance,
  fetchPromptEnhanceStatus,
  isEndpointMissing,
  isLocalEngineOnline,
  type PromptEnhanceMode,
  type PromptEnhanceProviderChoice,
} from '../components/engines/engineApi.ts';
import '../styles/media.css';
import type { Attachment, MediaJob, MediaKind, MediaOutput, ModelOption } from '../../shared/types.ts';

/**
 * 图像工作室 —— owner: media 模块
 * 提示词 / 负向词 / 尺寸 / 步数 / CFG / 种子 / 批量 / 模型 / 参考图 → 生成 → 结果舞台 + 历史任务 + 画廊。
 * 后端：POST /api/media/image（按 provider.kind 分派 mock / OpenAI 兼容 / SD WebUI / ComfyUI）。
 * 视觉：设计系统 v2「Studio」——左参数白卡片、右结果舞台 + 历史/画廊，只使用主题变量。
 */

type GalleryItem = MediaOutput & {
  jobId: string;
  kind: MediaKind;
  prompt: string;
  providerId: string;
  model: string;
};

interface EnginesInfo {
  comfyui?: { configured?: boolean; workflowPath?: string };
}

const STATUS_TEXT: Record<MediaJob['status'], string> = {
  queued: '排队中',
  running: '生成中',
  succeeded: '已完成',
  failed: '失败',
  canceled: '已取消',
};

const TERMINAL_STATUS: MediaJob['status'][] = ['succeeded', 'failed', 'canceled'];

const SIZE_PRESETS = [
  { key: '1:1', width: 1024, height: 1024 },
  { key: '4:3', width: 1152, height: 864 },
  { key: '16:9', width: 1344, height: 768 },
  { key: '9:16', width: 768, height: 1344 },
];

const SIZE_OPTIONS: Array<{ value: string; label: string }> = SIZE_PRESETS.map((preset) => ({
  value: preset.key,
  label: preset.key,
}));

/** 角色复刻 / 换场景 / 背景 inpaint 的本地兜底预设：后端新 presets 生效前也能用旧模板跑通 */
const CHAR_REPRO_NEGATIVE =
  'worst quality, low quality, lowres, bad anatomy, bad hands, extra digits, fewer digits, extra limbs, watermark, signature, username, jpeg artifacts, blurry, multiple views, multiple girls, distorted face, bad eyes, mutated hands, extra fingers, text, logo, artist name, nsfw, nude, explicit, sexual content, nipples, cleavage, child, loli, underage, photorealistic, realistic face, celebrity, real person';

const CHAR_PRESET_FALLBACKS: ComfyPromptPreset[] = [
  {
    id: 'official-replica',
    name: '角色复刻（官方立绘）',
    category: 'character-repro',
    description: '官方立绘 → 同角色新图：img2img 保留角色特征，denoise 0.50；模板未生效时回退 sdxl-char-img2img。',
    tags: ['角色复刻', '官方立绘', 'img2img', 'denoise 0.50'],
    workflow: {
      templateId: 'sdxl-char-repro',
      fallbackTemplateId: 'sdxl-char-img2img',
      width: 832,
      height: 1216,
      steps: 28,
      cfg: 6.5,
      denoise: 0.5,
    },
    positive:
      'masterpiece, best quality, amazing quality, 1girl, solo, [角色名/外观 tag], [发型], [瞳色], [服装], looking at viewer, upper body, gentle smile, detailed eyes, anime illustration, soft light, depth of field',
    negative: CHAR_REPRO_NEGATIVE,
  },
  {
    id: 'scene-change',
    name: '角色换场景',
    category: 'character-repro',
    description: '保留角色、替换背景与光效：img2img denoise 0.62；模板未生效时回退 sdxl-char-img2img。',
    tags: ['换场景', '背景', 'img2img', 'denoise 0.62'],
    workflow: {
      templateId: 'sdxl-char-scene',
      fallbackTemplateId: 'sdxl-char-img2img',
      width: 832,
      height: 1216,
      steps: 28,
      cfg: 6.5,
      denoise: 0.62,
    },
    positive:
      'masterpiece, best quality, 1girl, solo, [角色名/外观 tag], [新场景：樱花庭院 / 海边灯塔 / 城市 rooftop], [时间/天气], [服装], full body, dynamic pose, cinematic lighting, volumetric light, depth of field, anime illustration',
    negative: CHAR_REPRO_NEGATIVE,
  },
  {
    id: 'background-inpaint',
    name: '背景重绘（Inpaint）',
    category: 'inpaint',
    description: '保留角色、只重绘背景：需要原图 + mask（白=重绘背景 / 黑=保留角色）；模板未生效时回退 sdxl-img2img。',
    tags: ['背景重绘', 'inpaint', 'mask', '保留角色'],
    workflow: {
      templateId: 'sdxl-bg-inpaint',
      fallbackTemplateId: 'sdxl-img2img',
      width: 832,
      height: 1216,
      steps: 28,
      cfg: 6.5,
      denoise: 0.75,
    },
    positive:
      'masterpiece, best quality, [角色名/外观 tag], same character, [新背景：城市夜景 / 樱花庭院 / 星空], cinematic lighting, detailed background, anime illustration, seamless composition',
    negative: CHAR_REPRO_NEGATIVE,
  },
];

const ENGINE_HINTS: Record<string, string> = {
  mock: '演示引擎完全离线，产出 SVG 占位作品并标注「演示模式」，适合先跑通「生成 → 历史 → 画廊」链路。',
  openai: 'OpenAI 兼容接口：POST {baseUrl}/images/generations，size 按宽高拼成 WxH，兼容 b64_json 与 url 返回。',
  sdwebui: 'SD WebUI / Forge 需以 --api 启动；有参考图时自动走 /sdapi/v1/img2img。',
  comfyui:
    'ComfyUI 本地工作流：顶部信息条实时显示在线状态、显卡与显存；在工作流 JSON 里选择模板或导入自己「Save (API Format)」导出的 JSON，生成时会按模板注入提示词、尺寸、种子与参考图。',
  gemini: 'Gemini 原生出图接口尚未接入，当前会返回中文说明。',
  anthropic: 'Anthropic 没有图像生成接口，请改用 OpenAI 兼容 / SD WebUI / ComfyUI。',
  ollama: 'Ollama 只提供文本生成，不能出图。',
  blender: 'Blender 是无头 3D 渲染，请到「建模」工作室。',
};

function isTerminalStatus(status: MediaJob['status']): boolean {
  return TERMINAL_STATUS.includes(status);
}

function jobTone(status: MediaJob['status']): 'default' | 'ok' | 'err' {
  if (status === 'succeeded') return 'ok';
  if (status === 'failed') return 'err';
  return 'default';
}

function durationOf(job: MediaJob): string {
  const ms = Math.max(0, job.updatedAt - job.createdAt);
  if (ms < 1000) return '<1 秒';
  if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} 秒`;
  const minutes = Math.floor(ms / 60000);
  return `${minutes} 分 ${Math.round((ms % 60000) / 1000)} 秒`;
}

function numberParam(params: Record<string, unknown> | undefined, key: string, fallback: number): number {
  const value = params?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function isDemoOutput(output?: MediaOutput): boolean {
  if (!output) return false;
  return Boolean(output.meta?.demo) || output.url.endsWith('.svg') || output.mime.includes('svg');
}

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** 浮动数值（CFG / 秒数）不做取整 */
function clampFloat(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** 把画廊 / 外链带来的参考图 URL 变成 Attachment（不经过上传，后端支持 /media 与 /api/assets） */
function attachmentFromUrl(url: string): Attachment {
  const clean = url.split('?')[0].split('#')[0];
  const name = decodeURIComponent(clean.split('/').pop() || '参考图');
  const ext = name.includes('.') ? (name.split('.').pop() || '').toLowerCase() : '';
  const mime =
    ext === 'svg'
      ? 'image/svg+xml'
      : ext === 'webp'
        ? 'image/webp'
        : ext === 'gif'
          ? 'image/gif'
          : ext === 'jpg' || ext === 'jpeg'
            ? 'image/jpeg'
            : ext === 'avif'
              ? 'image/avif'
              : 'image/png';
  return {
    id: `ref-${encodeURIComponent(clean).slice(-36)}`,
    name: name.length <= 48 ? name : `${name.slice(0, 45)}…`,
    mime,
    kind: 'image',
    url,
  };
}

/** 历史任务行（纯展示，不持有状态） */
function JobRow({
  job,
  active,
  disabled,
  local,
  onOpen,
  onRetry,
  onDelete,
  onCancel,
}: {
  job: MediaJob;
  active: boolean;
  disabled: boolean;
  /** 是否来自本地 ComfyUI 引擎（历史行标注「本地」） */
  local?: boolean;
  onOpen: () => void;
  onRetry: () => void;
  onDelete: () => void;
  onCancel: () => void;
}) {
  const thumbnail = job.outputs[0]?.url;
  const running = job.status === 'queued' || job.status === 'running';
  const demo = job.outputs.some((output) => isDemoOutput(output));
  return (
    <div
      className={`job-row media-job ${active ? 'active' : ''}`}
      onClick={onOpen}
      role="button"
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') onOpen();
      }}
    >
      {thumbnail ? (
        <img className="job-thumb" src={thumbnail} alt="" loading="lazy" />
      ) : (
        <div className="media-job-thumb-empty">
          <Icon name={job.status === 'failed' ? 'close' : 'image'} size={16} />
        </div>
      )}
      <div className="media-job-main">
        <div className="media-job-prompt" title={job.prompt}>
          {job.prompt || '（无提示词）'}
        </div>
        <div className="media-job-meta">
          <Chip tone={jobTone(job.status)}>
            {running ? <span className={`dot ${job.status === 'running' ? '' : 'off'}`} /> : null}
            {STATUS_TEXT[job.status]}
          </Chip>
          {demo ? <Chip tone="warn">演示</Chip> : null}
          {local ? <Chip>本地</Chip> : null}
          <span>{formatRelative(job.createdAt)}</span>
          <span>· {durationOf(job)}</span>
          {job.outputs.length > 1 ? <span>· {job.outputs.length} 张</span> : null}
        </div>
        {running ? (
          <div className="media-job-progress">
            <Progress value={job.progress} thin />
          </div>
        ) : null}
        {job.error ? <div className="media-job-error">{job.error}</div> : null}
      </div>
      <div className="media-job-actions" onClick={(event) => event.stopPropagation()}>
        {running ? (
          <Button
            size="sm"
            variant="ghost"
            icon="stop"
            className="media-icon-btn"
            title="取消任务"
            aria-label="取消任务"
            onClick={onCancel}
          />
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          icon="refresh"
          className="media-icon-btn"
          title="用同样参数再生成"
          aria-label="重试"
          disabled={disabled}
          onClick={onRetry}
        />
        <Button
          size="sm"
          variant="ghost"
          icon="trash"
          className="media-icon-btn"
          title="删除任务与产出文件"
          aria-label="删除任务"
          onClick={onDelete}
        />
      </div>
    </div>
  );
}

export default function ImagePage(_props: { params: URLSearchParams }) {
  const { models, settings } = useApp();
  const toast = useToast();
  /** 本地 ComfyUI 引擎：状态条 + 模板选择 + 工作流 JSON 编辑器 */
  const comfy = useComfyStudio('image');

  /** 哪些 providerId 属于 ComfyUI（用于给产出标注「本地」） */
  const comfyProviderIds = useMemo(
    () => new Set(models.filter((model) => model.providerKind === 'comfyui').map((model) => model.providerId)),
    [models],
  );
  const isComfyProvider = (providerId: string | undefined): boolean =>
    Boolean(providerId) && (providerId === 'comfyui' || comfyProviderIds.has(providerId as string));

  const [prompt, setPrompt] = useState('');
  const [negative, setNegative] = useState('');
  const [width, setWidth] = useState(1024);
  const [height, setHeight] = useState(1024);
  const [steps, setSteps] = useState(28);
  const [cfg, setCfg] = useState(7);
  const [seed, setSeed] = useState('');
  const [batch, setBatch] = useState(1);
  const [refImages, setRefImages] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [selection, setSelection] = useState<ModelSelection | undefined>(undefined);
  const [generating, setGenerating] = useState(false);
  const [activeJob, setActiveJob] = useState<MediaJob | null>(null);
  const [stageJob, setStageJob] = useState<MediaJob | null>(null);
  const [outputId, setOutputId] = useState<string | null>(null);
  /** 提示词库：与画廊共用 localStorage 键 `starnest.gallery.prompts`（结构 SavedPrompt[]） */
  const [savedPrompts, setSavedPrompts] = useState<SavedPrompt[]>(() => loadLocal<SavedPrompt[]>('gallery.prompts', []));
  const [promptLibOpen, setPromptLibOpen] = useState(false);
  const [interrogating, setInterrogating] = useState(false);
  const [polishing, setPolishing] = useState(false);
  /** 润色模型：自动 / Qwen 27B / Swift-1.5（providerId 传本地别名） */
  const [polishProvider, setPolishProvider] = useState<PromptEnhanceProviderChoice>('auto');
  const [startingEngine, setStartingEngine] = useState(false);
  const [promptLibKeyword, setPromptLibKeyword] = useState('');
  const [modelsOpen, setModelsOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [presetId, setPresetId] = useState('');
  const [denoise, setDenoise] = useState(0.75);
  const [maskImage, setMaskImage] = useState<Attachment | undefined>(undefined);
  const [maskUploading, setMaskUploading] = useState(false);
  const [charUploading, setCharUploading] = useState(false);
  const [charPickOpen, setCharPickOpen] = useState(false);

  const fileRef = useRef<HTMLInputElement | null>(null);
  const maskFileRef = useRef<HTMLInputElement | null>(null);
  const charFileRef = useRef<HTMLInputElement | null>(null);
  const pollTimer = useRef<number | null>(null);

  const jobsState = useAsync(() => get<MediaJob[]>('/api/media/jobs?kind=image&limit=40'), []);
  const galleryState = useAsync(() => get<GalleryItem[]>('/api/media/gallery'), []);
  const enginesState = useAsync(() => get<EnginesInfo>('/api/media/engines'), []);
  /** 本地模型（Qwen / Swift）在线状态：只用于润色按钮的离线提示，接口缺失时为 null */
  const aiStatusState = useAsync(() => fetchPromptEnhanceStatus(), []);
  const qwenOnline = isLocalEngineOnline(aiStatusState.data ?? null, 'qwen27b');
  const swiftOnline = isLocalEngineOnline(aiStatusState.data ?? null, 'swift15');
  /** Ollama 也算可用本地模型（后端优先本地模型，其次 Ollama，最后规则兜底） */
  const ollamaOnline = aiStatusState.data?.ollama?.online === true;
  const polishOffline = !ollamaOnline && qwenOnline === false && swiftOnline === false;

  /* ---------------------------------------------------------------- 模型选择 */

  const defaultSelection = useMemo<ModelSelection | undefined>(() => {
    const preferred =
      models.find(
        (model) =>
          model.capabilities.includes('image') &&
          model.providerId === settings.defaultImageProviderId &&
          model.modelId === settings.defaultImageModel,
      ) ?? models.find((model) => model.capabilities.includes('image'));
    return preferred ? { providerId: preferred.providerId, modelId: preferred.modelId } : undefined;
  }, [models, settings.defaultImageProviderId, settings.defaultImageModel]);

  const selected = selection ?? defaultSelection;
  const selectedOption: ModelOption | undefined = useMemo(
    () => models.find((model) => model.providerId === selected?.providerId && model.modelId === selected?.modelId),
    [models, selected],
  );

  const engineHint = useMemo(() => {
    if (!selectedOption) {
      return '还没有可用的图像模型：到「设置 → 模型与厂商」添加，或直接使用内置「星巢演示引擎」。';
    }
    const base = ENGINE_HINTS[selectedOption.providerKind] ?? `当前厂商 kind = ${selectedOption.providerKind}`;
    if (selectedOption.providerKind === 'comfyui') {
      const info = enginesState.data?.comfyui;
      if (info?.workflowPath) {
        return info.configured
          ? `工作流模板已就绪：${info.workflowPath}`
          : `未找到工作流模板（${info.workflowPath}）：生成时会返回 501 与示例模板说明。`;
      }
    }
    return base;
  }, [selectedOption, enginesState.data]);

  /* ---------------------------------------------------------------- 生命周期 */

  const stopPolling = () => {
    if (pollTimer.current !== null) {
      window.clearInterval(pollTimer.current);
      pollTimer.current = null;
    }
  };

  useEffect(() => stopPolling, []);

  // 有历史但没有选中作品时，默认展示最新一条
  useEffect(() => {
    if (stageJob || activeJob) return;
    const list = jobsState.data;
    if (!list?.length) return;
    const first = list.find((job) => job.outputs.length) ?? list[0];
    setStageJob(first);
    setOutputId(first.outputs[0]?.id ?? null);
  }, [jobsState.data, stageJob, activeJob]);

  const refreshLists = () => {
    jobsState.reload();
    galleryState.reload();
  };

  /* ---------------------------------------------------------------- 任务追踪 */

  const settle = (job: MediaJob) => {
    stopPolling();
    setActiveJob(null);
    setGenerating(false);
    setStageJob(job);
    setOutputId(job.outputs[0]?.id ?? null);
    refreshLists();
    if (job.status === 'succeeded') toast.push('ok', `出图完成：${job.outputs.length} 张`);
    else if (job.status === 'failed') toast.push('err', job.error ? job.error.slice(0, 160) : '出图失败');
    else if (job.status === 'canceled') toast.push('info', '任务已取消');
  };

  const trackJob = (job: MediaJob) => {
    setActiveJob(job);
    setGenerating(true);
    if (isTerminalStatus(job.status)) {
      settle(job);
      return;
    }
    stopPolling();
    pollTimer.current = window.setInterval(() => {
      void (async () => {
        try {
          const latest = await get<MediaJob>(`/api/media/jobs/${job.id}`);
          if (isTerminalStatus(latest.status)) settle(latest);
          else setActiveJob(latest);
        } catch (err) {
          stopPolling();
          setGenerating(false);
          setActiveJob(null);
          toast.push('err', `轮询任务失败：${(err as Error).message}`);
        }
      })();
    }, 1200);
  };

  /** 一键套用「角色设定图/三视图」：优先 charturn 四视图模板（社区 LoRA），否则内置三格参考 img2img */
  const applySheetWorkflow = () => {
    const charturn = comfy.templates.find((item) => item.id === 'sdxl-char-sheet-charturn');
    const sheet = comfy.templates.find((item) => item.id === 'sdxl-char-sheet');
    const target = charturn ?? sheet;
    if (!target) {
      toast.push('err', '未找到角色设定图模板：请到「引擎工作台 → 模板」导入示例 sdxl-char-sheet-charturn');
      return;
    }
    comfy.selectTemplate(target.id);
    const preset = comfy.presets.find((item) => item.id === 'character-sheet-3view');
    if (preset) applyPreset(preset);
    if (sheet && !charturn) setDenoise(0.55);
    toast.push('ok', charturn ? '已套用四视图设定图工作流（charturn LoRA）：直接生成即可，横版 1216×832 最佳' : '已套用三视图工作流：请先加三格参考图再生成');
  };

  /** 参考图 → 提示词：优先「WD14 反推 + 本地 Qwen/Swift 润色」（/api/ai/prompt-from-image），失败退回纯 tag 反推 */
  const interrogatePrompt = async () => {
    const ref = refImages[0]?.url;
    if (!ref) {
      toast.push('err', '先在「参考图」里添加一张图片，再点反推提示词');
      return;
    }
    setInterrogating(true);
    try {
      const refined = await post<{
        tags: string[];
        prompt: string;
        negative?: string;
        model: string;
        providerId: string;
        elapsedMs: number;
        tagModel?: string;
        source?: string;
        note?: string;
      }>('/api/ai/prompt-from-image', { ref, mode: inferPolishMode() });
      if (!refined.prompt) throw new Error('没有拿到提示词');
      setPrompt(refined.prompt);
      if (refined.negative && !negative.trim()) setNegative(refined.negative);
      const rule = refined.providerId === 'rule' || refined.source === 'rule';
      const seconds = Math.round(refined.elapsedMs / 100) / 10;
      toast.push(
        rule ? 'info' : 'ok',
        rule
          ? `已反推 ${refined.tags.length} 个标签并用规则兜底润色（${seconds}s）：启动本地 Qwen/Swift 后效果更好`
          : `已反推 ${refined.tags.length} 个标签并润色（${refined.model}，${seconds}s）`,
      );
    } catch (err) {
      // /api/ai 未就绪、WD14 离线或 ComfyUI 不在线时，退回纯 WD14 反推
      try {
        const result = await post<{ tags: string[]; text: string; model: string; elapsedMs: number }>('/api/media/tag-image', { ref });
        if (!result.text) throw new Error('没有拿到标签');
        setPrompt(result.text);
        toast.push('ok', `已反推 ${result.tags.length} 个标签并填入提示词（${result.model}，${Math.round(result.elapsedMs / 100) / 10}s）`);
      } catch (fallbackErr) {
        toast.push('err', `反推失败：${(fallbackErr as Error).message}`);
      }
    } finally {
      setInterrogating(false);
    }
  };

  /** 从工作台一键启动 ComfyUI（离线时显示） */
  const startComfyEngine = async () => {
    setStartingEngine(true);
    try {
      const result = await post<{ ok?: boolean; status?: { baseUrl?: string } }>('/api/engines/comfyui/start', {});
      toast.push('ok', `ComfyUI 已启动${result.status?.baseUrl ? `（${result.status.baseUrl}）` : ''}`);
      await comfy.refresh();
    } catch (err) {
      toast.push('err', `启动 ComfyUI 失败：${(err as Error).message}`);
    } finally {
      setStartingEngine(false);
    }
  };

  /** 润色模式：按当前模板 / 预设推断（三视图 sheet、换景 scene、ComfyUI 动漫 anime、其它 general） */
  const inferPolishMode = (): PromptEnhanceMode => {
    const templateId = (comfy.selectedTemplate?.id ?? '').toLowerCase();
    const preset = presetId.toLowerCase();
    if (templateId.includes('sheet') || preset.includes('sheet')) return 'sheet';
    if (templateId.includes('inpaint') || preset.includes('inpaint') || preset.includes('scene')) return 'scene';
    if (selectedOption?.providerKind === 'comfyui') return 'anime';
    return 'general';
  };

  /**
   * Qwen 润色提示词：POST /api/ai/prompt-enhance（providerId 传本地别名 qwen27b / swift15）。
   * 本地模型离线时后端会规则兜底并返回 200（source:'rule'），这里用 info toast 说明；
   * 网络 / 404 / 400 才是真失败，提示「先去引擎工作台启动本地模型」。
   */
  const polishPrompt = async () => {
    const text = prompt.trim();
    if (!text) {
      toast.push('err', '先写提示词，再点「Qwen 润色提示词」');
      return;
    }
    setPolishing(true);
    try {
      const result = await fetchPromptEnhance(text, {
        providerId: polishProvider === 'auto' ? undefined : polishProvider,
        mode: inferPolishMode(),
      });
      setPrompt(result.prompt);
      // 后端补的负向词只在用户没写时填入，避免覆盖手写内容
      if (result.negative && !negative.trim()) setNegative(result.negative);
      const seconds = (Math.max(0, result.elapsedMs) / 1000).toFixed(1);
      const modelLabel = result.model || result.providerId || '本机模型';
      if (result.source === 'rule') {
        toast.push(
          'info',
          `未检测到在线的本地模型，已用规则兜底润色（${modelLabel}，${seconds}s）——到「引擎工作台」启动 Qwen 27B 效果更好`,
        );
      } else {
        toast.push('ok', `Qwen 已润色（${modelLabel}，${seconds}s）`);
        if (result.note) toast.push('info', result.note);
      }
      aiStatusState.reload();
    } catch (err) {
      if (isEndpointMissing(err)) {
        toast.push('err', '润色接口尚未就绪（404）：后端 /api/ai 未注册，重启后端即可；本地模型可在「引擎工作台」启动');
      } else {
        toast.push('err', `润色失败：${describePromptEnhanceError(err)}；请先到「引擎工作台」启动 Qwen 27B / Swift-1.5`);
      }
    } finally {
      setPolishing(false);
    }
  };

  /* ---------------------------------------------------------------- 生成 / 重试 */

  const submit = async (body: Record<string, unknown>) => {
    if (generating) return;
    setGenerating(true);
    setActiveJob(null);
    setOutputId(null);
    try {
      const job = await post<MediaJob>('/api/media/image', { ...body, async: true });
      trackJob(job);
    } catch (err) {
      const detail = (err as { detail?: { job?: MediaJob } }).detail;
      if (detail?.job) {
        trackJob(detail.job);
        return;
      }
      setGenerating(false);
      toast.push('err', (err as Error).message || '生成失败');
    }
  };

  const handleGenerate = () => {
    if (!prompt.trim()) {
      toast.push('err', '请先写提示词');
      return;
    }
    if (!selected) {
      toast.push('err', '请选择图像模型（没有配置时可用星巢演示引擎）');
      return;
    }
    const seedNumber = seed.trim() === '' ? undefined : Number(seed);
    const templateId =
      selectedOption?.providerKind === 'comfyui' && comfy.templateId ? comfy.templateId : undefined;
    void submit({
      providerId: selected.providerId,
      model: selected.modelId,
      prompt: prompt.trim(),
      negative: negative.trim() || undefined,
      width,
      height,
      steps,
      cfg,
      seed: seedNumber !== undefined && Number.isFinite(seedNumber) ? Math.trunc(seedNumber) : undefined,
      batch,
      templateId,
      strength: isImg2ImgTemplate ? denoise : undefined,
      params: buildComfyParams(),
      refImages: refImages.map((item) => item.url).filter((url): url is string => Boolean(url)),
    });
  };

  const retryJob = (job: MediaJob) => {
    const params = job.params ?? {};
    void submit({
      providerId: job.providerId,
      model: job.model,
      prompt: job.prompt,
      negative: job.negative,
      width: numberParam(params, 'width', 1024),
      height: numberParam(params, 'height', 1024),
      steps: params.steps,
      cfg: params.cfg,
      seed: params.seed,
      batch: numberParam(params, 'batch', 1),
      templateId: typeof params.templateId === 'string' ? params.templateId : undefined,
      strength: typeof params.strength === 'number' ? params.strength : typeof params.denoise === 'number' ? params.denoise : undefined,
      params: {
        ...(typeof params.checkpoint === 'string' ? { checkpoint: params.checkpoint } : {}),
        ...(typeof params.denoise === 'number' ? { denoise: params.denoise } : {}),
        ...(typeof params.maskUrl === 'string' ? { maskUrl: params.maskUrl } : {}),
      },
      refImages: job.refImages,
    });
  };

  const cancelJob = async (job: MediaJob) => {
    try {
      await post(`/api/media/jobs/${job.id}/cancel`, {});
      toast.push('info', '已请求取消任务');
      if (activeJob?.id === job.id) setActiveJob({ ...job, status: 'canceled' });
      jobsState.reload();
    } catch (err) {
      toast.push('err', `取消失败：${(err as Error).message}`);
    }
  };

  const removeJob = async (job: MediaJob) => {
    try {
      await del(`/api/media/jobs/${job.id}`);
      if (stageJob?.id === job.id) {
        setStageJob(null);
        setOutputId(null);
      }
      if (activeJob?.id === job.id) {
        stopPolling();
        setActiveJob(null);
        setGenerating(false);
      }
      toast.push('ok', '已删除任务与产出文件');
      refreshLists();
    } catch (err) {
      toast.push('err', `删除失败：${(err as Error).message}`);
    }
  };

  /* ---------------------------------------------------------------- 参考图 */

  const pickFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    const images = Array.from(files).filter(
      (file) => file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name),
    );
    if (!images.length) {
      toast.push('err', '请选择图片文件（png / jpg / webp 等）');
      return;
    }
    setUploading(true);
    try {
      const uploaded = await uploadFiles('/api/assets', images.slice(0, 3));
      const usable = uploaded.filter((item) => Boolean(item.url));
      setRefImages((prev) => [...prev, ...usable].slice(0, 3));
      toast.push('ok', `已添加 ${usable.length} 张参考图`);
    } catch (err) {
      toast.push('err', `参考图上传失败：${(err as Error).message}`);
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const useAsReference = (output: MediaOutput) => {
    if (!output.url) return;
    setRefImages((prev) => {
      if (prev.some((item) => item.url === output.url)) return prev;
      const attachment: Attachment = {
        id: output.id,
        name: `生成结果 ${output.id.slice(-4)}`,
        mime: output.mime,
        kind: 'image',
        url: output.url,
      };
      return [...prev, attachment].slice(0, 3);
    });
    toast.push('ok', '已加入参考图，下次生成会带上它');
  };

  /* ---------------------------------------------------------------- 提示词库（与画廊共用同一份 localStorage） */

  const persistSavedPrompts = (next: SavedPrompt[]) => {
    setSavedPrompts(next);
    saveLocal('gallery.prompts', next);
  };

  const openPromptLibrary = () => {
    setSavedPrompts(loadLocal<SavedPrompt[]>('gallery.prompts', []));
    setPromptLibKeyword('');
    setPromptLibOpen(true);
  };

  const savePromptToLibrary = () => {
    const text = prompt.trim();
    if (!text) {
      toast.push('err', '先写提示词再收藏');
      return;
    }
    const current = loadLocal<SavedPrompt[]>('gallery.prompts', []);
    if (current.some((item) => item.text.trim() === text)) {
      toast.push('info', '这条提示词已经在库里了');
      return;
    }
    persistSavedPrompts([{ id: `p_${Date.now().toString(36)}`, text, createdAt: Date.now() }, ...current]);
    toast.push('ok', '已收藏到提示词库（画廊可见）');
  };

  const fillSavedPrompt = (text: string) => {
    setPrompt(text);
    setPromptLibOpen(false);
    toast.push('ok', '已填入提示词');
  };

  const removeSavedPrompt = (id: string) => {
    persistSavedPrompts(savedPrompts.filter((item) => item.id !== id));
    toast.push('ok', '已从提示词库删除');
  };

  const filteredSavedPrompts = useMemo(() => {
    const needle = promptLibKeyword.trim().toLowerCase();
    if (!needle) return savedPrompts;
    return savedPrompts.filter((item) => item.text.toLowerCase().includes(needle));
  }, [savedPrompts, promptLibKeyword]);

  /* ---------------------------------------------------------------- 打开画廊 / 历史 */

  const openJob = (job: MediaJob) => {
    setActiveJob(null);
    setStageJob(job);
    setOutputId(job.outputs[0]?.id ?? null);
  };

  const openGalleryItem = async (item: GalleryItem) => {
    try {
      const job = await get<MediaJob>(`/api/media/jobs/${item.jobId}`);
      setActiveJob(null);
      setStageJob(job);
      setOutputId(item.id);
    } catch (err) {
      toast.push('err', `读取作品失败：${(err as Error).message}`);
    }
  };

  /* ---------------------------------------------------------------- 深链：?ref= / ?job= / ?prompt= */

  /** 同一参数串只消费一次，避免 StrictMode 双执行或无关渲染重复填图 */
  const consumedDeepLink = useRef('');

  useEffect(() => {
    const raw = _props.params.toString();
    if (!raw || consumedDeepLink.current === raw) return;
    const ref = _props.params.get('ref');
    const jobId = _props.params.get('job');
    const promptParam = _props.params.get('prompt');
    if (!ref && !jobId && !promptParam) return;
    consumedDeepLink.current = raw;

    if (promptParam) {
      setPrompt(promptParam);
      toast.push('ok', '已从画廊填入提示词');
    }

    if (ref) {
      const url = ref.trim();
      if (!url) {
        toast.push('err', '参考图链接为空');
      } else {
        setRefImages((prev) => {
          if (prev.some((item) => item.url === url)) return prev;
          return [...prev, attachmentFromUrl(url)].slice(0, 3);
        });
        toast.push('ok', '已从画廊填入参考图');
      }
    }

    if (jobId) {
      void (async () => {
        try {
          const loaded = await get<MediaJob>(`/api/media/jobs/${encodeURIComponent(jobId)}`);
          openJob(loaded);
          toast.push('ok', `已打开历史任务：${loaded.prompt.slice(0, 24) || loaded.id.slice(-6)}`);
        } catch (err) {
          toast.push('err', `打开历史任务失败：${(err as Error).message}`);
        }
      })();
    }
    // 仅按参数串消费；openJob / toast 在组件内稳定使用，不加入依赖避免重复执行
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [_props.params]);

  /* ---------------------------------------------------------------- 一键套用推荐参数 */

  const applyRecommended = (params: ComfyRecommendedParams) => {
    const nextWidth = typeof params.width === 'number' ? clampNumber(params.width, 256, 2048, width) : width;
    const nextHeight = typeof params.height === 'number' ? clampNumber(params.height, 256, 2048, height) : height;
    const nextSteps = typeof params.steps === 'number' ? clampNumber(params.steps, 1, 150, steps) : steps;
    const nextCfg = typeof params.cfg === 'number' ? clampFloat(params.cfg, 0, 30, cfg) : cfg;
    const nextBatch = typeof params.batch === 'number' ? clampNumber(params.batch, 1, 4, batch) : batch;
    setWidth(nextWidth);
    setHeight(nextHeight);
    setSteps(nextSteps);
    setCfg(nextCfg);
    setBatch(nextBatch);
    toast.push(
      'ok',
      `已套用推荐参数：${describeRecommended({
        width: nextWidth,
        height: nextHeight,
        steps: nextSteps,
        cfg: nextCfg,
        batch: nextBatch,
      })}`,
    );
  };

  /* ---------------------------------------------------------------- 提示词模板 / 模型分组 */

  const modelCount = useMemo(() => {
    const counts = comfy.modelStatus?.counts;
    return counts ? Object.values(counts).reduce((sum, value) => sum + value, 0) : 0;
  }, [comfy.modelStatus]);

  /** 后端 presets + 本地兜底（新模板/预设未生效前也能演示角色复刻） */
  const allPresets = useMemo(() => {
    const list = [...comfy.presets];
    for (const fallback of CHAR_PRESET_FALLBACKS) {
      if (!list.some((preset) => preset.id === fallback.id)) list.push(fallback);
    }
    return list;
  }, [comfy.presets]);

  const selectedPreset = allPresets.find((preset) => preset.id === presetId);
  const isImg2ImgTemplate =
    Boolean(comfy.selectedTemplate?.hasImageInput) || Boolean(selectedPreset?.workflow.denoise !== undefined);
  const isInpaintTemplate =
    comfy.selectedTemplate?.id === 'sdxl-bg-inpaint' || selectedPreset?.id === 'background-inpaint';

  const resolvePresetTemplateId = (preset: ComfyPromptPreset): string | undefined => {
    const workflow = preset.workflow ?? {};
    const candidates = [workflow.templateId, workflow.img2imgTemplateId, workflow.fallbackTemplateId].filter(
      (id): id is string => typeof id === 'string' && Boolean(id),
    );
    return candidates.find((id) => comfy.templates.some((template) => template.id === id));
  };

  const appendPromptText = (text: string) => {
    setPrompt((prev) => (prev.trim() ? `${prev.trim()}${text}` : text.trim()));
  };

  const applyPreset = (preset: ComfyPromptPreset, useExample = false) => {
    const positive = useExample && preset.example ? preset.example.positive : preset.positive;
    const negativeText = useExample && preset.example ? preset.example.negative : preset.negative;
    setPrompt(positive);
    setNegative(negativeText);
    const workflow = preset.workflow ?? {};
    if (typeof workflow.width === 'number') setWidth(clampNumber(workflow.width, 256, 2048, width));
    if (typeof workflow.height === 'number') setHeight(clampNumber(workflow.height, 256, 2048, height));
    if (typeof workflow.steps === 'number') setSteps(clampNumber(workflow.steps, 1, 150, steps));
    if (typeof workflow.cfg === 'number') setCfg(clampFloat(workflow.cfg, 0, 30, cfg));
    if (typeof workflow.batch === 'number') setBatch(clampNumber(workflow.batch, 1, 4, batch));
    if (typeof workflow.denoise === 'number') setDenoise(clampFloat(workflow.denoise, 0, 1, denoise));
    const resolvedTemplateId = resolvePresetTemplateId(preset);
    if (resolvedTemplateId) comfy.selectTemplate(resolvedTemplateId);
    setPresetId(preset.id);
    toast.push('ok', `已套用提示词模板「${preset.name}」${useExample ? '（示例）' : ''}`);
    if (workflow.templateId && !comfy.templates.some((template) => template.id === workflow.templateId)) {
      toast.push('info', `模板「${workflow.templateId}」尚未生效，已回退 ${resolvedTemplateId ?? '当前模板'}`);
    }
  };

  /** 生成请求里的 ComfyUI 扩展参数：checkpoint / denoise / inpaint mask */
  const buildComfyParams = (mask: Attachment | undefined = maskImage): Record<string, unknown> | undefined => {
    const params: Record<string, unknown> = {};
    if (comfy.selectedCheckpoint) params.checkpoint = comfy.selectedCheckpoint;
    if (isImg2ImgTemplate) {
      params.denoise = denoise;
      params.strength = denoise;
    }
    if (isInpaintTemplate && mask?.url) params.maskUrl = mask.url;
    return Object.keys(params).length ? params : undefined;
  };

  const pickMaskFile = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/') && !/\.(png|jpe?g|webp|bmp)$/i.test(file.name)) {
      toast.push('err', '掩码需要图片文件（png / jpg / webp）');
      return;
    }
    setMaskUploading(true);
    try {
      const uploaded = await uploadFiles('/api/assets', [file]);
      const usable = uploaded.find((item) => Boolean(item.url));
      if (!usable) throw new Error('上传结果缺少 URL');
      setMaskImage(usable);
      toast.push('ok', '掩码已上传（白=重绘背景 / 黑=保留角色）');
    } catch (err) {
      toast.push('err', `掩码上传失败：${(err as Error).message}`);
    } finally {
      setMaskUploading(false);
      if (maskFileRef.current) maskFileRef.current.value = '';
    }
  };

  const pickCharFile = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/') && !/\.(png|jpe?g|webp|avif)$/i.test(file.name)) {
      toast.push('err', '官方立绘需要图片文件（png / jpg / webp）');
      return;
    }
    setCharUploading(true);
    try {
      const uploaded = await uploadFiles('/api/assets', [file]);
      const usable = uploaded.find((item) => Boolean(item.url));
      if (!usable) throw new Error('上传结果缺少 URL');
      setRefImages([usable]);
      toast.push('ok', '官方立绘已就绪');
    } catch (err) {
      toast.push('err', `官方立绘上传失败：${(err as Error).message}`);
    } finally {
      setCharUploading(false);
      if (charFileRef.current) charFileRef.current.value = '';
    }
  };

  const chooseCharFromGallery = (item: GalleryItem) => {
    if (!item.url) return;
    setRefImages([{ id: item.id, name: `画廊立绘 ${item.id.slice(-4)}`, mime: item.mime, kind: 'image', url: item.url }]);
    setCharPickOpen(false);
    toast.push('ok', '已选画廊作品作为官方立绘');
  };

  const runCharRepro = () => {
    const reference = refImages[0]?.url;
    if (!reference) {
      toast.push('err', '请先选择官方立绘参考图（上传或从画廊选）');
      return;
    }
    const preset = allPresets.find((item) => item.id === 'official-replica');
    if (!preset) {
      toast.push('err', 'official-replica 预设不可用');
      return;
    }
    const workflow = preset.workflow ?? {};
    const denoiseValue = typeof workflow.denoise === 'number' ? workflow.denoise : 0.5;
    const templateId = resolvePresetTemplateId(preset);
    const comfyModel = models.find(
      (model) => model.providerKind === 'comfyui' && model.capabilities.includes('image'),
    );
    const providerId = comfyModel?.providerId ?? selected?.providerId;
    const modelId = comfyModel?.modelId ?? selected?.modelId;
    if (!providerId || !modelId) {
      toast.push('err', '还没有可用的图像模型，请先到设置里添加 ComfyUI');
      return;
    }
    applyPreset(preset);
    setDenoise(denoiseValue);
    if (comfyModel) setSelection({ providerId, modelId });
    const params: Record<string, unknown> = { denoise: denoiseValue };
    if (comfy.selectedCheckpoint) params.checkpoint = comfy.selectedCheckpoint;
    if (maskImage?.url) params.maskUrl = maskImage.url;
    void submit({
      providerId,
      model: modelId,
      prompt: preset.positive,
      negative: preset.negative,
      width: typeof workflow.width === 'number' ? workflow.width : 832,
      height: typeof workflow.height === 'number' ? workflow.height : 1216,
      steps: typeof workflow.steps === 'number' ? workflow.steps : 28,
      cfg: typeof workflow.cfg === 'number' ? workflow.cfg : 6.5,
      batch: 1,
      templateId,
      strength: denoiseValue,
      params,
      refImages: [reference],
    });
    toast.push('ok', '已按「角色复刻」预设提交生成');
  };

  /* ---------------------------------------------------------------- 渲染数据 */

  const jobs = jobsState.data ?? [];
  const galleryItems = (galleryState.data ?? []).filter((item) => item.kind === 'image');
  const shown = activeJob ?? stageJob ?? jobs[0] ?? null;
  const shownOutput = shown?.outputs.find((output) => output.id === outputId) ?? shown?.outputs[0];
  const runningShown = Boolean(shown && (shown.status === 'queued' || shown.status === 'running'));
  const showSkeleton = generating && !shownOutput;
  const activeSize = SIZE_PRESETS.find((preset) => preset.width === width && preset.height === height)?.key;
  const stagePercent = Math.round((activeJob?.progress ?? shown?.progress ?? 0) * 100);
  const shownParams = shown?.params ?? {};
  const shownTemplateId =
    typeof shownParams.templateId === 'string' && shownParams.templateId ? shownParams.templateId : undefined;
  const shownSeed = typeof shownParams.seed === 'number' ? shownParams.seed : undefined;
  const stageMetaParts = shownOutput
    ? [
        `${shownOutput.width ?? '?'} × ${shownOutput.height ?? '?'}`,
        shownOutput.mime,
        shown?.model ?? '',
        shown ? formatRelative(shown.createdAt) : '',
        shown && isTerminalStatus(shown.status) ? `耗时 ${durationOf(shown)}` : '',
        shownTemplateId ? `模板 ${shownTemplateId}` : '',
        shownSeed !== undefined ? `seed ${shownSeed}` : '',
      ]
    : [];
  const stageMeta = shownOutput
    ? stageMetaParts.filter((part) => Boolean(part)).join(' · ')
    : runningShown && shown
      ? `${STATUS_TEXT[shown.status]} · ${stagePercent}%`
      : shown?.status === 'failed'
        ? '生成失败，可重试'
        : '等待生成';

  return (
    <div className="page">
      <div className="media-shell">
        {/* ---------------------------------------------------- 左栏：本地引擎状态 + 生成参数 */}
        <div className="media-left">
          <ComfyEngineBar
            status={comfy.status}
            statusLoading={comfy.statusLoading}
            statusError={comfy.statusError}
            templates={comfy.templates}
            templatesLoading={comfy.templatesLoading}
            templatesError={comfy.templatesError}
            templateId={comfy.templateId}
            selectedTemplate={comfy.selectedTemplate}
            recommendation={comfy.recommendation}
            templateTotal={comfy.allTemplates.length}
            selectedCheckpoint={comfy.selectedCheckpoint}
            modelCount={modelCount}
            onOpenModels={() => setModelsOpen(true)}
            onOpenQueue={() => setQueueOpen(true)}
            onSelectTemplate={comfy.selectTemplate}
            onApplyRecommended={applyRecommended}
            onOpenWorkflow={comfy.openWorkflow}
            onRefresh={() => void comfy.refresh()}
            refreshing={comfy.refreshing}
          />
          <section className="card media-card">
          <header className="media-head">
            <div className="media-head-title">
              <Icon name="spark" size={14} /> 生成参数
            </div>
            <div className="media-head-actions">
              <Chip>{selectedOption ? (selectedOption.providerKind === 'mock' ? '演示引擎' : selectedOption.providerKind) : '未选择'}</Chip>
            </div>
          </header>
          <div className="media-form">
            <div className="comfy-preset-row">
              <select
                className="select"
                aria-label="提示词模板"
                title="来自后端 prompt-presets：自动填正/负提示词、尺寸、步数与模板"
                value={presetId}
                onChange={(event) => {
                  const preset = comfy.presets.find((item) => item.id === event.target.value);
                  if (preset) applyPreset(preset);
                  else setPresetId('');
                }}
              >
                <option value="">
                  {comfy.presetsLoading ? '加载提示词模板…' : comfy.presetsError ? '提示词模板读取失败' : '提示词模板：选择…'}
                </option>
                {comfy.presets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.name}
                  </option>
                ))}
              </select>
              {selectedPreset?.example ? (
                <Button size="sm" variant="ghost" icon="book" className="comfy-preset-example" onClick={() => applyPreset(selectedPreset, true)}>
                  填入示例
                </Button>
              ) : null}
              <span title={comfy.safety?.note || '禁止色情 / 未成年 / 真人化内容；同人仅限本地个人创作。'}>
                <Chip tone="warn">安全词</Chip>
              </span>
              <Button size="sm" variant="ghost" icon="eye" onClick={() => void interrogatePrompt()} disabled={interrogating || !refImages.length} title="参考图 → WD14 反推 → 本地 Qwen/Swift 润色（模型离线时规则兜底；先添加参考图）">
                {interrogating ? '反推中…' : '参考图→提示词'}
              </Button>
              <span className="media-polish-group">
                <select
                  className="select media-polish-model"
                  aria-label="润色模型"
                  title={
                    polishOffline
                      ? '本地模型（Qwen / Swift / Ollama）均未检测到在线：会自动规则兜底；到引擎工作台启动 Qwen 27B 效果最好'
                      : '润色使用的本地模型：自动 = 优先 Qwen，其次 Swift / Ollama，最后规则兜底'
                  }
                  value={polishProvider}
                  onChange={(event) => setPolishProvider(event.target.value as PromptEnhanceProviderChoice)}
                >
                  <option value="auto">润色：自动</option>
                  <option value="qwen27b">Qwen 27B</option>
                  <option value="swift15">Swift-1.5</option>
                </select>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="spark"
                  loading={polishing}
                  disabled={!prompt.trim()}
                  onClick={() => void polishPrompt()}
                  title="用本地 Qwen / Swift 润色提示词（POST /api/ai/prompt-enhance）；成功后替换提示词"
                >
                  Qwen 润色提示词
                </Button>
              </span>
              <Button
              size="sm"
              variant="ghost"
              icon="image"
              onClick={applySheetWorkflow}
              title="一键套用「角色设定图/三视图」工作流：优先社区 charturn 四视图 LoRA 模板（需先在引擎工作台导入示例），否则用内置三格参考 img2img"
            >
              角色设定图
            </Button>
            <Button size="sm" variant="ghost" icon="book" onClick={savePromptToLibrary} title="保存到画廊「提示词库」（localStorage）">
                收藏
              </Button>
              <Button size="sm" variant="ghost" icon="folder" onClick={openPromptLibrary} title="从提示词库填入当前提示词">
                词库（{savedPrompts.length}）
              </Button>
            </div>
            {polishOffline ? (
              <div className="media-hint-line media-polish-hint" role="status">
                <Icon name="terminal" size={12} />
                <span>本地模型（Qwen / Swift / Ollama）都未检测到在线：润色会先用规则兜底，效果有限；启动后可获得模型润色。</span>
                <Button size="sm" variant="ghost" icon="play" onClick={() => navigate('/engines')} title="去引擎工作台启动 Qwen 27B / Swift-1.5">
                  去引擎页启动
                </Button>
              </div>
            ) : null}
            <Field label="提示词" hint="Ctrl + Enter 直接生成">
              <textarea
                className="textarea media-prompt"
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
                  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                    event.preventDefault();
                    handleGenerate();
                  }
                }}
                placeholder="例如：夜晚的赛博朋克城市，霓虹灯倒映在雨后的街道上，电影感，超广角"
              />
            </Field>

            <details className="media-negative-collapse">
              <summary>负向提示词（可选，点击展开）</summary>
              <textarea
                className="textarea media-negative"
                value={negative}
                onChange={(event) => setNegative(event.target.value)}
                placeholder="例如：low quality, blurry, watermark, text"
              />
            </details>

            <Field label="模型">
              <ModelPicker capability="image" value={selected} onChange={setSelection} />
            </Field>

            <div className="media-hint-line media-engine-hint" title={engineHint}>
              <Icon name="bolt" size={12} />
              <span>{engineHint}</span>
              {comfy.status && !comfy.status.online ? (
                <Button size="sm" variant="ghost" icon="play" loading={startingEngine} onClick={() => void startComfyEngine()} title="用工作台引擎启动本地 ComfyUI（GPU 实例）">
                  启动 ComfyUI
                </Button>
              ) : null}
            </div>

            <div className="field">
              <span className="field-label">尺寸</span>
              <div className="media-sizes">
                <Segmented
                  value={activeSize ?? ''}
                  options={SIZE_OPTIONS}
                  onChange={(key) => {
                    const preset = SIZE_PRESETS.find((item) => item.key === key);
                    if (!preset) return;
                    setWidth(preset.width);
                    setHeight(preset.height);
                  }}
                />
              </div>
              <div className="media-params" style={{ marginTop: 8 }}>
                <Field label="宽 (px)">
                  <input
                    className="input"
                    type="number"
                    min={256}
                    max={2048}
                    step={64}
                    value={width}
                    onChange={(event) => setWidth(clampNumber(Number(event.target.value), 256, 2048, 1024))}
                  />
                </Field>
                <Field label="高 (px)">
                  <input
                    className="input"
                    type="number"
                    min={256}
                    max={2048}
                    step={64}
                    value={height}
                    onChange={(event) => setHeight(clampNumber(Number(event.target.value), 256, 2048, 1024))}
                  />
                </Field>
              </div>
            </div>

            <div className="media-params media-params-4">
              <Field label="步数">
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={150}
                  value={steps}
                  onChange={(event) => setSteps(clampNumber(Number(event.target.value), 1, 150, 28))}
                />
              </Field>
              <Field label="CFG">
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={30}
                  step={0.5}
                  value={cfg}
                  onChange={(event) => setCfg(clampFloat(Number(event.target.value), 0, 30, 7))}
                />
              </Field>
              <Field label="批量">
                <select className="select" value={batch} onChange={(event) => setBatch(Number(event.target.value))}>
                  {[1, 2, 3, 4].map((count) => (
                    <option key={count} value={count}>
                      {count} 张
                    </option>
                  ))}
                </select>
              </Field>
              <Field
                label={
                  <>
                    种子 <span className="muted tiny">留空随机</span>
                  </>
                }
              >
                <input
                  className="input"
                  type="number"
                  value={seed}
                  placeholder="随机"
                  onChange={(event) => setSeed(event.target.value)}
                />
              </Field>
            </div>

            {isImg2ImgTemplate ? (
              <div className="field comfy-denoise">
                <span className="field-label">
                  Denoise 重绘强度
                  <span className="muted tiny">角色复刻建议 0.45–0.55</span>
                </span>
                <div className="comfy-denoise-row">
                  <input
                    className="range"
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    value={denoise}
                    aria-label="denoise 重绘强度"
                    onChange={(event) => setDenoise(clampFloat(Number(event.target.value), 0, 1, 0.75))}
                  />
                  <input
                    className="input comfy-denoise-num"
                    type="number"
                    min={0}
                    max={1}
                    step={0.01}
                    value={denoise}
                    onChange={(event) => setDenoise(clampFloat(Number(event.target.value), 0, 1, 0.75))}
                  />
                </div>
                <span className="field-hint">越高越偏离原图：0.50 保留角色换细节，0.62 换场景，0.75 更大重绘。</span>
              </div>
            ) : null}

            <div className="field">
              <div className="media-inline media-ref-head">
                <span className="field-label">
                  参考图 <span className="muted tiny">可选 · 最多 3 张</span>
                </span>
                <span className="spacer" />
                <Button
                  size="sm"
                  icon="upload"
                  loading={uploading}
                  disabled={refImages.length >= 3}
                  title="SD WebUI 走 img2img；ComfyUI 需模板里带 {{IMAGE}} 占位符"
                  onClick={() => fileRef.current?.click()}
                >
                  上传参考图
                </Button>
                {refImages.length ? (
                  <Button size="sm" variant="ghost" icon="trash" onClick={() => setRefImages([])}>
                    清空
                  </Button>
                ) : null}
              </div>
              {refImages.length ? (
                <div className="media-refs">
                  {refImages.map((item, index) => (
                    <div className="media-ref" key={`${item.id}-${index}`}>
                      {item.url ? <img src={item.url} alt={item.name} /> : null}
                      <button
                        type="button"
                        className="media-ref-remove"
                        aria-label="移除参考图"
                        onClick={() => setRefImages((prev) => prev.filter((_, cursor) => cursor !== index))}
                      >
                        <Icon name="close" size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                multiple
                hidden
                onChange={(event) => void pickFiles(event.target.files)}
              />
            </div>

            <div className="comfy-char-row">
              <Icon name="heart" size={12} />
              <strong>角色复刻</strong>
              <span className="field-hint">官方立绘 → denoise 0.50</span>
              <span className="spacer" />
              <Button size="sm" icon="upload" loading={charUploading} onClick={() => charFileRef.current?.click()}>
                立绘
              </Button>
              <Button size="sm" variant="ghost" icon="folder" onClick={() => setCharPickOpen(true)}>
                画廊选
              </Button>
              <Button
                size="sm"
                variant="primary"
                icon="spark"
                loading={generating}
                onClick={runCharRepro}
                title="套用 official-replica 预设并立即生成（需先选官方立绘参考图）"
              >
                一键复刻
              </Button>
              <input
                ref={charFileRef}
                type="file"
                accept="image/*"
                hidden
                onChange={(event) => void pickCharFile(event.target.files)}
              />
            </div>

            {isInpaintTemplate ? (
              <div className="field comfy-mask">
                <span className="field-label">
                  Inpaint 掩码 <span className="muted tiny">白=重绘背景 / 黑=保留角色</span>
                </span>
                <div className="media-inline">
                  <Button size="sm" icon="upload" loading={maskUploading} onClick={() => maskFileRef.current?.click()}>
                    {maskImage ? '更换 mask' : '上传 mask'}
                  </Button>
                  {maskImage ? (
                    <>
                      <code className="comfy-mask-name" title={maskImage.name}>
                        {maskImage.name}
                      </code>
                      <Button size="sm" variant="ghost" icon="trash" onClick={() => setMaskImage(undefined)}>
                        移除
                      </Button>
                    </>
                  ) : (
                    <span className="field-hint">先在上方选原图（参考图），再上传同尺寸 mask（共两个文件）。</span>
                  )}
                </div>
                <input
                  ref={maskFileRef}
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={(event) => void pickMaskFile(event.target.files)}
                />
              </div>
            ) : null}

            <div className="media-submit-bar">
              <Button
                variant="primary"
                block
                icon="spark"
                loading={generating}
                onClick={handleGenerate}
                className="media-submit"
              >
                {generating ? '生成中…' : '生成图像'}
              </Button>
            </div>
          </div>
          </section>
        </div>

        {/* ---------------------------------------------------- 右栏：结果 / 历史 / 画廊 */}
        <div className="media-pane">
          <section className="card media-card media-stage-card">
            <header className="media-head">
              <div className="media-head-title">
                <Icon name="image" size={14} /> 结果舞台
              </div>
              <div className="media-head-actions">
                <Chip tone={shown ? jobTone(shown.status) : 'default'}>
                  {runningShown ? <span className={`dot ${shown?.status === 'running' ? '' : 'off'}`} /> : null}
                  {shown ? STATUS_TEXT[shown.status] : '待生成'}
                </Chip>
                {shown && isComfyProvider(shown.providerId) ? <Chip>本地</Chip> : null}
                {isDemoOutput(shownOutput) ? <Chip tone="warn">演示模式</Chip> : null}
              </div>
            </header>

            <div className="media-stage-wrap">
              <div className="stage media-stage">
                {showSkeleton || runningShown ? (
                  <div className="media-progress">
                    <div className="skeleton media-skeleton-stage" />
                    <div className="media-progress-label">
                      <span>
                        {activeJob
                          ? `${STATUS_TEXT[activeJob.status]} · ${Math.round(activeJob.progress * 100)}%`
                          : shown
                            ? `${STATUS_TEXT[shown.status]} · ${Math.round(shown.progress * 100)}%`
                            : '正在提交任务…'}
                      </span>
                      {activeJob && !isTerminalStatus(activeJob.status) ? (
                        <Button size="sm" variant="ghost" icon="stop" onClick={() => void cancelJob(activeJob)}>
                          取消
                        </Button>
                      ) : null}
                    </div>
                    <Progress value={activeJob?.progress ?? shown?.progress ?? 0.06} />
                  </div>
                ) : shownOutput ? (
                  <div className="media-stage-media">
                    <img src={shownOutput.url} alt={shown?.prompt ?? '生成结果'} />
                  </div>
                ) : shown?.status === 'failed' ? (
                  <div className="stage-empty">
                    <Icon name="close" size={24} />
                    <strong>这次没有出图</strong>
                    <div className="media-error">{shown.error ?? '未知错误'}</div>
                    <Button size="sm" variant="ghost" icon="refresh" onClick={() => retryJob(shown)}>
                      用同样参数重试
                    </Button>
                  </div>
                ) : (
                  <div className="stage-empty">
                    <Icon name="image" size={26} />
                    <strong>还没有作品</strong>
                    <span className="tiny">左侧写好提示词后点「生成图像」，或从下方画廊里挑一张继续创作。</span>
                  </div>
                )}
              </div>

              {shown && shown.outputs.length > 1 ? (
                <div className="media-thumbs">
                  {shown.outputs.map((output, index) => (
                    <button
                      key={output.id}
                      type="button"
                      className={`media-thumb ${output.id === shownOutput?.id ? 'active' : ''}`}
                      title={`第 ${index + 1} 张`}
                      onClick={() => setOutputId(output.id)}
                    >
                      <img src={output.url} alt={`第 ${index + 1} 张`} loading="lazy" />
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <footer className="media-actions">
              <div className="media-meta">{stageMeta}</div>
              <span className="spacer" />
              {shownOutput ? (
                <>
                  <a className="btn btn-sm btn-ghost" href={shownOutput.url} download title="下载原图">
                    <Icon name="download" size={14} /> 保存
                  </a>
                  <Button size="sm" variant="ghost" icon="image" onClick={() => useAsReference(shownOutput)}>
                    参考图
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="refresh"
                    disabled={generating}
                    onClick={() => shown && retryJob(shown)}
                  >
                    再来一次
                  </Button>
                </>
              ) : null}
            </footer>
          </section>

          <div className="media-lower">
            {/* 历史任务 */}
            <section className="card media-card">
              <header className="media-head">
                <div className="media-head-title">
                  <Icon name="refresh" size={14} /> 历史任务
                </div>
                <div className="media-head-actions">
                  <span className="media-count">{jobs.length} 条</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="refresh"
                    className="media-icon-btn"
                    title="刷新历史任务"
                    aria-label="刷新历史任务"
                    loading={jobsState.loading}
                    onClick={() => jobsState.reload()}
                  />
                </div>
              </header>
              <div className="media-body">
                {jobsState.error ? (
                  <div className="media-error">任务列表加载失败：{jobsState.error}</div>
                ) : jobsState.loading && !jobs.length ? (
                  <div className="media-list">
                    {[0, 1, 2].map((index) => (
                      <div key={index} className="skeleton" style={{ height: 48, borderRadius: 8 }} />
                    ))}
                  </div>
                ) : !jobs.length ? (
                  <div className="media-empty">
                    <Icon name="image" size={22} />
                    <strong>还没有任务</strong>
                    <span>生成一次后，历史任务会出现在这里，可重试或删除。</span>
                  </div>
                ) : (
                  <div className="media-list media-scroll">
                    {jobs.map((job) => (
                      <JobRow
                        key={job.id}
                        job={job}
                        active={shown?.id === job.id}
                        disabled={generating}
                        local={isComfyProvider(job.providerId)}
                        onOpen={() => openJob(job)}
                        onRetry={() => retryJob(job)}
                        onDelete={() => void removeJob(job)}
                        onCancel={() => void cancelJob(job)}
                      />
                    ))}
                  </div>
                )}
              </div>
            </section>

            {/* 画廊 */}
            <section className="card media-card">
              <header className="media-head">
                <div className="media-head-title">
                  <Icon name="folder" size={14} /> 画廊
                </div>
                <div className="media-head-actions">
                  <span className="media-count">{galleryItems.length} 张</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="refresh"
                    className="media-icon-btn"
                    title="刷新画廊"
                    aria-label="刷新画廊"
                    loading={galleryState.loading}
                    onClick={() => galleryState.reload()}
                  />
                </div>
              </header>
              <div className="media-body">
                {galleryState.error ? (
                  <div className="media-error">画廊加载失败：{galleryState.error}</div>
                ) : galleryState.loading && !galleryState.data ? (
                  <div className="media-gallery">
                    {[0, 1, 2, 3, 4, 5].map((index) => (
                      <div key={index} className="skeleton" style={{ aspectRatio: '1', borderRadius: 8 }} />
                    ))}
                  </div>
                ) : !galleryItems.length ? (
                  <div className="media-empty">
                    <Icon name="image" size={22} />
                    <strong>画廊还是空的</strong>
                    <span>成功生成的图片会自动收进画廊，点开可继续放大与复用。</span>
                  </div>
                ) : (
                  <div className="gallery media-gallery media-scroll">
                    {galleryItems.map((item) => (
                      <div
                        key={item.id}
                        className="tile"
                        title={item.prompt}
                        role="button"
                        tabIndex={0}
                        onClick={() => void openGalleryItem(item)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') void openGalleryItem(item);
                        }}
                      >
                        <img src={item.url} alt={item.prompt} loading="lazy" />
                        {isComfyProvider(item.providerId) ? (
                          <span className="tile-badge">
                            <Chip tone="ok">本地</Chip>
                          </span>
                        ) : isDemoOutput(item) ? (
                          <span className="tile-badge">
                            <Chip tone="warn">演示</Chip>
                          </span>
                        ) : null}
                        <div className="tile-meta">
                          <span className="nowrap">
                            {item.width ?? '?'}×{item.height ?? '?'}
                          </span>
                          <span className="spacer" />
                          <span className="nowrap">{formatRelative(item.createdAt)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          </div>
        </div>
      </div>

      <Modal
        open={promptLibOpen}
        onClose={() => setPromptLibOpen(false)}
        title={
          <span className="comfy-editor-title">
            <Icon name="book" size={16} /> 提示词库
            <Chip tone="accent">{savedPrompts.length}</Chip>
          </span>
        }
        width={760}
        footer={
          <>
            <span className="field-hint">与画廊「提示词库」共用本机 localStorage（starnest.gallery.prompts），不上传服务器。</span>
            <span className="spacer" />
            <Button size="sm" variant="ghost" onClick={() => setPromptLibOpen(false)}>
              关闭
            </Button>
          </>
        }
      >
        <div className="comfy-promptlib">
          <input
            className="input"
            value={promptLibKeyword}
            placeholder="搜索提示词…"
            aria-label="搜索提示词库"
            onChange={(event) => setPromptLibKeyword(event.target.value)}
          />
          {filteredSavedPrompts.length ? (
            <div className="comfy-promptlib-list">
              {filteredSavedPrompts.map((item) => (
                <div className="comfy-promptlib-item" key={item.id}>
                  <button
                    type="button"
                    className="comfy-promptlib-text"
                    title="点击填入提示词"
                    onClick={() => fillSavedPrompt(item.text)}
                  >
                    {item.text}
                  </button>
                  <span className="comfy-promptlib-time">{formatRelative(item.createdAt)}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="trash"
                    className="media-icon-btn"
                    aria-label="从提示词库删除"
                    title="从提示词库删除"
                    onClick={() => removeSavedPrompt(item.id)}
                  />
                </div>
              ))}
            </div>
          ) : (
            <div className="empty comfy-editor-empty">
              <Icon name="book" size={22} />
              <strong>{savedPrompts.length ? '没有匹配的提示词' : '提示词库还是空的'}</strong>
              <span className="tiny">
                {savedPrompts.length ? '换个关键词试试。' : '先把提示词写好，点「收藏到提示词库」；画廊的提示词库也会同步显示。'}
              </span>
            </div>
          )}
        </div>
      </Modal>

      <Modal
        open={charPickOpen}
        onClose={() => setCharPickOpen(false)}
        title="从画廊选择官方立绘"
        width={820}
        footer={
          <>
            <span className="field-hint">选择一张图像作品作为角色复刻参考图；也可直接上传本地官方立绘。</span>
            <span className="spacer" />
            <Button size="sm" variant="ghost" onClick={() => setCharPickOpen(false)}>
              关闭
            </Button>
          </>
        }
      >
        {galleryItems.length ? (
          <div className="comfy-charpick-grid">
            {galleryItems.map((item) => (
              <button
                key={item.id}
                type="button"
                className="comfy-charpick-tile"
                title={item.prompt}
                onClick={() => chooseCharFromGallery(item)}
              >
                <img src={item.url} alt={item.prompt} loading="lazy" />
                <span>{item.prompt || '未命名作品'}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="empty comfy-editor-empty">
            <Icon name="image" size={22} />
            <strong>画廊里还没有图像产出</strong>
            <span className="tiny">先去生成一张，或直接上传本地官方立绘。</span>
          </div>
        )}
      </Modal>

      <ComfyModelsModal
        open={modelsOpen}
        onClose={() => setModelsOpen(false)}
        status={comfy.modelStatus}
        loading={comfy.modelsLoading}
        error={comfy.modelsError}
        selectedCheckpoint={comfy.selectedCheckpoint}
        onSelectCheckpoint={comfy.selectCheckpoint}
        onAppendPrompt={appendPromptText}
        onRefresh={() => void comfy.reloadModels()}
      />

      <ComfyQueueModal
        open={queueOpen}
        onClose={() => setQueueOpen(false)}
        queue={comfy.queue}
        onRefresh={() => void comfy.refresh(true)}
      />

      <ComfyWorkflowModal
        open={comfy.modalOpen}
        onClose={comfy.closeWorkflow}
        templates={comfy.allTemplates}
        templatesLoading={comfy.templatesLoading}
        templatesError={comfy.templatesError}
        initialId={comfy.templateId || undefined}
        defaultKind="image"
        reloadTemplates={comfy.reloadTemplates}
      />
    </div>
  );
}
