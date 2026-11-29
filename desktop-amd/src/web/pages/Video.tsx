import { useEffect, useMemo, useRef, useState } from 'react';
import { ModelPicker, type ModelSelection } from '../components/ModelPicker.tsx';
import { Button, Chip, Field, Progress, Segmented, useToast } from '../components/ui.tsx';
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
import { del, formatRelative, get, post, uploadFiles } from '../lib/api.ts';
import { useApp } from '../lib/appContext.tsx';
import '../styles/media.css';
import type { Attachment, MediaJob, MediaOutput, ModelOption } from '../../shared/types.ts';

/**
 * 视频工作室 —— owner: media 模块
 * 表单（提示词 / 模型 / 时长 / 画幅 / 参考图）→ 提交任务 → 每 2 秒轮询任务队列 → 结果舞台。
 * 演示引擎产出动画 SVG（mime image/svg+xml），用 <img> 播放并标注「演示模式 · SVG 动画预览」。
 * 视觉：设计系统 v2「Studio」——左参数白卡片、右预览舞台 + 任务队列，只使用主题变量。
 */

type Aspect = '16:9' | '9:16' | '1:1';

const ASPECT_OPTIONS: Array<{ value: Aspect; label: string }> = [
  { value: '16:9', label: '16:9' },
  { value: '9:16', label: '9:16' },
  { value: '1:1', label: '1:1' },
];

const DURATION_OPTIONS = [2, 3, 4, 5, 6, 8, 10];

const STATUS_TEXT: Record<MediaJob['status'], string> = {
  queued: '排队中',
  running: '生成中',
  succeeded: '已完成',
  failed: '失败',
  canceled: '已取消',
};

const TERMINAL_STATUS: MediaJob['status'][] = ['succeeded', 'failed', 'canceled'];

const ENGINE_HINTS: Record<string, string> = {
  mock: '演示引擎：离线生成动画 SVG 预览（mime image/svg+xml），用于验证「提交 → 队列 → 画廊」链路，会明确标注演示模式。',
  comfyui:
    'ComfyUI 本地视频工作流：顶部信息条显示引擎状态；选一个视频模板（如 Wan t2v）或导入自己「Save (API Format)」导出的 JSON，参考图会作为首帧注入 {{IMAGE}}。',
  openai: '厂商异步视频 API 尚未接入：一般流程是「提交任务 → 轮询任务 → 下载成品」，接入建议见 docs/modules/media.md。',
  gemini: '视频适配器尚未接入，当前会返回中文说明。',
  anthropic: 'Anthropic 没有视频生成接口。',
  ollama: 'Ollama 只提供文本生成。',
  blender: 'Blender 属于「建模」工作室。',
};

function isTerminalStatus(status: MediaJob['status']): boolean {
  return TERMINAL_STATUS.includes(status);
}

function jobTone(status: MediaJob['status']): 'default' | 'ok' | 'err' {
  if (status === 'succeeded') return 'ok';
  if (status === 'failed') return 'err';
  return 'default';
}

function numberParam(params: Record<string, unknown> | undefined, key: string, fallback: number): number {
  const value = params?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function aspectOf(job: MediaJob): Aspect {
  const raw = job.params?.aspect;
  return raw === '9:16' || raw === '1:1' ? raw : '16:9';
}

const VIDEO_FILE_RE = /\.(mp4|webm|mov|m4v|mkv|ogv)(\?|#|$)/i;

/**
 * 真实视频容器（mp4 / webm / mov…）→ <video controls>。
 * gif / webp / svg 等动图按 <img> 渲染（浏览器原生播放动画，不需要 video 解码器）。
 */
function isVideoFile(output?: MediaOutput): boolean {
  if (!output) return false;
  const mime = (output.mime ?? '').toLowerCase();
  if (mime.startsWith('video/')) return true;
  if (mime.startsWith('image/')) return false;
  return VIDEO_FILE_RE.test(output.url ?? '');
}

function isAnimatedSvg(output?: MediaOutput): boolean {
  if (!output) return false;
  return output.mime.includes('svg') || output.url.endsWith('.svg');
}

function isDemoOutput(output?: MediaOutput): boolean {
  if (!output) return false;
  return Boolean(output.meta?.demo) || isAnimatedSvg(output);
}

function durationOf(job: MediaJob): string {
  const ms = Math.max(0, job.updatedAt - job.createdAt);
  if (ms < 1000) return '<1 秒';
  if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} 秒`;
  const minutes = Math.floor(ms / 60000);
  return `${minutes} 分 ${Math.round((ms % 60000) / 1000)} 秒`;
}

/** 视频任务行（纯展示，不持有状态） */
function VideoJobRow({
  job,
  active,
  local,
  onOpen,
  onRetry,
  onDelete,
  onCancel,
}: {
  job: MediaJob;
  active: boolean;
  /** 是否来自本地 ComfyUI 引擎（队列行标注「本地」） */
  local?: boolean;
  onOpen: () => void;
  onRetry: () => void;
  onDelete: () => void;
  onCancel: () => void;
}) {
  const output = job.outputs[0];
  const running = job.status === 'queued' || job.status === 'running';
  return (
    <div
      className={`job-row media-job ${active ? 'active' : ''}`}
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') onOpen();
      }}
    >
      {output && !isVideoFile(output) ? (
        <img className="job-thumb" src={output.url} alt="" loading="lazy" />
      ) : output ? (
        <div className="media-job-thumb-empty">
          <Icon name="play" size={16} />
        </div>
      ) : (
        <div className="media-job-thumb-empty">
          <Icon name={job.status === 'failed' ? 'close' : 'video'} size={16} />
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
          <Chip>{aspectOf(job)}</Chip>
          <span>{numberParam(job.params, 'duration', 4)} 秒</span>
          <span>· {formatRelative(job.createdAt)}</span>
          {local ? <Chip>本地</Chip> : null}
          {isDemoOutput(output) ? <Chip tone="warn">演示</Chip> : null}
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
          title="用同样参数再来一次"
          aria-label="重试"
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

export default function VideoPage(_props: { params: URLSearchParams }) {
  const { models, settings } = useApp();
  const toast = useToast();
  /** 本地 ComfyUI 引擎：状态条 + 模板选择 + 工作流 JSON 编辑器 */
  const comfy = useComfyStudio('video');

  /** 哪些 providerId 属于 ComfyUI（用于给产出标注「本地」） */
  const comfyProviderIds = useMemo(
    () => new Set(models.filter((model) => model.providerKind === 'comfyui').map((model) => model.providerId)),
    [models],
  );
  const isComfyProvider = (providerId: string | undefined): boolean =>
    Boolean(providerId) && (providerId === 'comfyui' || comfyProviderIds.has(providerId as string));

  const [prompt, setPrompt] = useState('');
  const [negative, setNegative] = useState('');
  const [duration, setDuration] = useState(4);
  const [fps, setFps] = useState(24);
  const [aspect, setAspect] = useState<Aspect>('16:9');
  const [refImage, setRefImage] = useState<Attachment | undefined>(undefined);
  const [uploading, setUploading] = useState(false);
  const [selection, setSelection] = useState<ModelSelection | undefined>(undefined);
  const [generating, setGenerating] = useState(false);
  const [trackingId, setTrackingId] = useState<string | null>(null);
  const [activeJob, setActiveJob] = useState<MediaJob | null>(null);
  const [stageJob, setStageJob] = useState<MediaJob | null>(null);
  const [outputId, setOutputId] = useState<string | null>(null);

  const [jobs, setJobs] = useState<MediaJob[]>([]);
  const [jobsLoading, setJobsLoading] = useState(true);
  const [jobsError, setJobsError] = useState<string | undefined>(undefined);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [presetId, setPresetId] = useState('');

  const fileRef = useRef<HTMLInputElement | null>(null);

  /* ---------------------------------------------------------------- 模型选择 */

  const defaultSelection = useMemo<ModelSelection | undefined>(() => {
    const preferred =
      models.find(
        (model) =>
          model.capabilities.includes('video') &&
          model.providerId === settings.defaultVideoProviderId &&
          model.modelId === settings.defaultVideoModel,
      ) ?? models.find((model) => model.capabilities.includes('video'));
    return preferred ? { providerId: preferred.providerId, modelId: preferred.modelId } : undefined;
  }, [models, settings.defaultVideoProviderId, settings.defaultVideoModel]);

  const selected = selection ?? defaultSelection;
  const selectedOption: ModelOption | undefined = useMemo(
    () => models.find((model) => model.providerId === selected?.providerId && model.modelId === selected?.modelId),
    [models, selected],
  );

  const engineHint = useMemo(() => {
    if (!selectedOption) {
      return '还没有可用的视频模型：到「设置 → 模型与厂商」添加，或直接使用内置「星巢演示引擎」。';
    }
    return ENGINE_HINTS[selectedOption.providerKind] ?? `当前厂商 kind = ${selectedOption.providerKind}，视频适配器尚未接入。`;
  }, [selectedOption]);

  /* ---------------------------------------------------------------- 任务列表 */

  const loadJobs = async (showError = true) => {
    try {
      const list = await get<MediaJob[]>('/api/media/jobs?kind=video&limit=30');
      setJobs(list);
      setJobsError(undefined);
      return list;
    } catch (err) {
      if (showError) toast.push('err', `刷新视频任务失败：${(err as Error).message}`);
      setJobsError((err as Error).message);
      return null;
    } finally {
      setJobsLoading(false);
    }
  };

  useEffect(() => {
    void loadJobs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 默认把最新一条任务放到舞台上
  useEffect(() => {
    if (stageJob || activeJob) return;
    const first = jobs.find((job) => job.outputs.length) ?? jobs[0];
    if (!first) return;
    setStageJob(first);
    setOutputId(first.outputs[0]?.id ?? null);
  }, [jobs, stageJob, activeJob]);

  const finishJob = (job: MediaJob) => {
    setTrackingId(null);
    setActiveJob(null);
    setGenerating(false);
    setStageJob(job);
    setOutputId(job.outputs[0]?.id ?? null);
    if (job.status === 'succeeded') toast.push('ok', '视频预览生成完成');
    else if (job.status === 'failed') toast.push('err', job.error ? job.error.slice(0, 160) : '视频生成失败');
    else if (job.status === 'canceled') toast.push('info', '任务已取消');
  };

  /* ---------------------------------------------------------------- 队列轮询（每 2 秒） */

  useEffect(() => {
    if (!trackingId) return;
    let alive = true;
    const tick = async () => {
      try {
        const list = await get<MediaJob[]>('/api/media/jobs?kind=video&limit=30');
        if (!alive) return;
        setJobs(list);
        setJobsLoading(false);
        setJobsError(undefined);
        const current = list.find((job) => job.id === trackingId);
        if (!current) {
          // 任务被删除或列表里查不到：停止轮询
          setTrackingId(null);
          setActiveJob(null);
          setGenerating(false);
          return;
        }
        setActiveJob(current);
        if (isTerminalStatus(current.status)) finishJob(current);
      } catch (err) {
        if (!alive) return;
        setTrackingId(null);
        setGenerating(false);
        toast.push('err', `轮询任务队列失败：${(err as Error).message}`);
      }
    };
    void tick();
    const timer = window.setInterval(() => {
      void tick();
    }, 2000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackingId]);

  /* ---------------------------------------------------------------- 提交 / 重试 */

  const submit = async (body: Record<string, unknown>) => {
    if (generating) return;
    setGenerating(true);
    setActiveJob(null);
    setOutputId(null);
    try {
      const job = await post<MediaJob>('/api/media/video', { ...body, async: true });
      setActiveJob(job);
      if (isTerminalStatus(job.status)) finishJob(job);
      else setTrackingId(job.id);
      void loadJobs(false);
    } catch (err) {
      setGenerating(false);
      toast.push('err', (err as Error).message || '提交视频任务失败');
    }
  };

  const handleGenerate = () => {
    if (!prompt.trim()) {
      toast.push('err', '请先写提示词');
      return;
    }
    if (!selected) {
      toast.push('err', '请选择视频模型（没有配置时可用星巢演示引擎）');
      return;
    }
    const templateId =
      selectedOption?.providerKind === 'comfyui' && comfy.templateId ? comfy.templateId : undefined;
    void submit({
      providerId: selected.providerId,
      model: selected.modelId,
      prompt: prompt.trim(),
      negative: negative.trim() || undefined,
      duration,
      aspect,
      fps,
      imageUrl: refImage?.url,
      templateId,
      params: comfy.selectedCheckpoint ? { checkpoint: comfy.selectedCheckpoint } : undefined,
    });
  };

  const retryJob = (job: MediaJob) => {
    void submit({
      providerId: job.providerId,
      model: job.model,
      prompt: job.prompt,
      negative: job.negative,
      duration: numberParam(job.params, 'duration', 4),
      aspect: aspectOf(job),
      fps: numberParam(job.params, 'fps', 24),
      imageUrl: typeof job.params?.imageUrl === 'string' ? job.params.imageUrl : job.refImages?.[0],
      templateId: typeof job.params?.templateId === 'string' ? job.params.templateId : undefined,
    });
  };

  /** 一键套用推荐：尺寸映射到画幅（视频页只有 16:9 / 9:16 / 1:1），再填时长与帧率 */
  const applyRecommended = (params: ComfyRecommendedParams) => {
    let nextAspect = aspect;
    if (typeof params.width === 'number' && typeof params.height === 'number' && params.width > 0 && params.height > 0) {
      const ratio = params.width / params.height;
      nextAspect = ratio > 1.2 ? '16:9' : ratio < 0.83 ? '9:16' : '1:1';
    }
    const nextDuration =
      typeof params.duration === 'number'
        ? DURATION_OPTIONS.reduce((closest, option) =>
            Math.abs(option - params.duration!) < Math.abs(closest - params.duration!) ? option : closest,
          DURATION_OPTIONS[0])
        : duration;
    const nextFps = typeof params.fps === 'number' ? Math.min(60, Math.max(1, Math.round(params.fps))) : fps;
    setAspect(nextAspect);
    setDuration(nextDuration);
    setFps(nextFps);
    toast.push('ok', `已套用推荐参数：${describeRecommended({ width: params.width, height: params.height, duration: nextDuration, fps: nextFps })}`);
  };

  /* ---------------------------------------------------------------- 提示词模板 / 模型分组 */

  const modelCount = useMemo(() => {
    const counts = comfy.modelStatus?.counts;
    return counts ? Object.values(counts).reduce((sum, value) => sum + value, 0) : 0;
  }, [comfy.modelStatus]);

  const selectedPreset = comfy.presets.find((preset) => preset.id === presetId);

  const appendPromptText = (text: string) => {
    setPrompt((prev) => (prev.trim() ? `${prev.trim()}${text}` : text.trim()));
  };

  const applyPreset = (preset: ComfyPromptPreset, useExample = false) => {
    const positive = useExample && preset.example ? preset.example.positive : preset.positive;
    const negativeText = useExample && preset.example ? preset.example.negative : preset.negative;
    setPrompt(positive);
    setNegative(negativeText);
    const workflow = preset.workflow ?? {};
    if (typeof workflow.width === 'number' && typeof workflow.height === 'number' && workflow.width > 0 && workflow.height > 0) {
      const ratio = workflow.width / workflow.height;
      setAspect(ratio > 1.2 ? '16:9' : ratio < 0.83 ? '9:16' : '1:1');
    }
    if (typeof workflow.duration === 'number') {
      const target = workflow.duration;
      setDuration(
        DURATION_OPTIONS.reduce((closest, option) => (Math.abs(option - target) < Math.abs(closest - target) ? option : closest), DURATION_OPTIONS[0]),
      );
    }
    if (typeof workflow.fps === 'number') setFps(Math.min(60, Math.max(1, Math.round(workflow.fps))));
    if (workflow.templateId && comfy.templates.some((template) => template.id === workflow.templateId)) {
      comfy.selectTemplate(workflow.templateId);
    }
    setPresetId(preset.id);
    toast.push('ok', `已套用提示词模板「${preset.name}」${useExample ? '（示例）' : ''}`);
  };

  const cancelJob = async (job: MediaJob) => {    try {
      await post(`/api/media/jobs/${job.id}/cancel`, {});
      toast.push('info', '已请求取消任务');
      void loadJobs(false);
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
      if (trackingId === job.id) {
        setTrackingId(null);
        setActiveJob(null);
        setGenerating(false);
      }
      toast.push('ok', '已删除任务与产出文件');
      void loadJobs(false);
    } catch (err) {
      toast.push('err', `删除失败：${(err as Error).message}`);
    }
  };

  /* ---------------------------------------------------------------- 参考图 */

  const pickFile = async (files: FileList | null) => {
    if (!files?.length) return;
    const file = files[0];
    if (!file.type.startsWith('image/') && !/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name)) {
      toast.push('err', '参考图需要图片文件（png / jpg / webp 等）');
      return;
    }
    setUploading(true);
    try {
      const uploaded = await uploadFiles('/api/assets', [file]);
      const usable = uploaded.find((item) => Boolean(item.url));
      if (!usable) throw new Error('上传结果缺少 URL');
      setRefImage(usable);
      toast.push('ok', '参考图已就绪');
    } catch (err) {
      toast.push('err', `参考图上传失败：${(err as Error).message}`);
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const openJob = (job: MediaJob) => {
    setActiveJob(null);
    setStageJob(job);
    setOutputId(job.outputs[0]?.id ?? null);
  };

  /* ---------------------------------------------------------------- 渲染数据 */

  const shown = activeJob ?? stageJob ?? jobs[0] ?? null;
  const shownOutput = shown?.outputs.find((output) => output.id === outputId) ?? shown?.outputs[0];
  const runningShown = Boolean(shown && (shown.status === 'queued' || shown.status === 'running'));
  const showSkeleton = generating && !shownOutput;
  const stagePercent = Math.round((activeJob?.progress ?? shown?.progress ?? 0) * 100);
  const shownParams = shown?.params ?? {};
  const shownTemplateId =
    typeof shownParams.templateId === 'string' && shownParams.templateId ? shownParams.templateId : undefined;
  const stageMeta = shownOutput
    ? [
        aspectOf(shown!),
        `${numberParam(shown?.params, 'duration', 4)} 秒`,
        `${shownOutput.width ?? '?'} × ${shownOutput.height ?? '?'}`,
        shownOutput.mime,
        shown?.model ?? '',
        shown ? formatRelative(shown.createdAt) : '',
        shown && isTerminalStatus(shown.status) ? `耗时 ${durationOf(shown)}` : '',
        shownTemplateId ? `模板 ${shownTemplateId}` : '',
      ]
        .filter((part) => Boolean(part))
        .join(' · ')
    : runningShown && shown
      ? `${STATUS_TEXT[shown.status]} · ${stagePercent}%`
      : shown?.status === 'failed'
        ? '生成失败，可重试'
        : '等待生成';
  const svgPreview = isAnimatedSvg(shownOutput);
  const demoPreview = isDemoOutput(shownOutput);

  return (
    <div className="page">
      <div className="media-shell">
        {/* ---------------------------------------------------- 左栏：本地引擎状态 + 提交表单 */}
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
              <Icon name="video" size={14} /> 视频生成
            </div>
            <div className="media-head-actions">
              <Chip>{selectedOption ? (selectedOption.providerKind === 'mock' ? '演示引擎' : selectedOption.providerKind) : '未选择'}</Chip>
            </div>
          </header>
          <div className="media-form">
            <div className="comfy-preset-row comfy-preset-row-compact">
              <select
                className="select"
                aria-label="提示词模板"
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
            </div>
            <Field label="提示词" hint="Ctrl + Enter 直接提交">
              <textarea
                className="textarea media-prompt"
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                onKeyDown={(event) => {
                  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                    event.preventDefault();
                    handleGenerate();
                  }
                }}
                placeholder="例如：一只发光的鲸鱼缓缓游过星空，镜头缓慢推进，梦幻氛围"
              />
            </Field>

            <Field label="负向词（可选）">
              <input
                className="input"
                value={negative}
                placeholder="例如：worst quality, blurry, watermark"
                onChange={(event) => setNegative(event.target.value)}
              />
            </Field>

            <Field label="模型" hint="只有支持 video 能力的模型会出现在这里">
              <ModelPicker capability="video" value={selected} onChange={setSelection} />
            </Field>

            <div className="media-hint-line media-engine-hint" title={engineHint}>
              <Icon name="bolt" size={12} />
              <span>{engineHint}</span>
            </div>

            <div className="media-params">
              <Field label="时长">
                <select className="select" value={duration} onChange={(event) => setDuration(Number(event.target.value))}>
                  {DURATION_OPTIONS.map((seconds) => (
                    <option key={seconds} value={seconds}>
                      {seconds} 秒
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="帧率">
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={60}
                  value={fps}
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    if (!Number.isFinite(next)) return;
                    setFps(Math.min(60, Math.max(1, Math.round(next))));
                  }}
                  title="视频帧率 1–60；演示引擎按 24fps 标注，ComfyUI 会注入模板 {{FPS}}"
                />
              </Field>
            </div>

            <div className="media-hint-line media-reco-map">
              <Icon name="bolt" size={12} />
              <span>
                帧率 1–60，ComfyUI 模板 {"{{FPS}}"} 会用它。「套用推荐」会把推荐尺寸映射为画幅、时长取最近档位并填入帧率；
                steps / CFG 由模板占位符默认值控制。
              </span>
            </div>

            <div className="field">
              <span className="field-label">画幅</span>
              <div className="media-sizes">
                <Segmented value={aspect} options={ASPECT_OPTIONS} onChange={setAspect} />
              </div>
              <span className="field-hint">
                16:9 → 1280×720 · 9:16 → 720×1280 · 1:1 → 960×960（演示引擎预览尺寸）
              </span>
            </div>

            <div className="field">
              <span className="field-label">参考图（可选）</span>
              {refImage?.url ? (
                <div className="media-refs">
                  <div className="media-ref">
                    <img src={refImage.url} alt={refImage.name} />
                    <button
                      type="button"
                      className="media-ref-remove"
                      aria-label="移除参考图"
                      onClick={() => setRefImage(undefined)}
                    >
                      <Icon name="close" size={12} />
                    </button>
                  </div>
                </div>
              ) : null}
              <div className="media-inline">
                <Button size="sm" icon="upload" loading={uploading} onClick={() => fileRef.current?.click()}>
                  {refImage ? '更换参考图' : '上传参考图'}
                </Button>
                {refImage ? (
                  <Button size="sm" variant="ghost" icon="trash" onClick={() => setRefImage(undefined)}>
                    移除
                  </Button>
                ) : null}
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={(event) => void pickFile(event.target.files)}
                />
              </div>
              <span className="field-hint">传给后端 imageUrl；演示引擎会写进任务参数，ComfyUI 会先上传并注入 {"{{IMAGE}}"} 作为首帧参考。</span>
            </div>

            <Button
              variant="primary"
              block
              icon="spark"
              loading={generating}
              onClick={handleGenerate}
              className="media-submit"
            >
              {generating ? '生成中…' : '生成视频'}
            </Button>
            <div className="media-hint-line">
              提交后每 2 秒轮询任务队列；演示引擎产出的是 SVG 动画预览，不是真实视频文件。
            </div>
          </div>
          </section>
        </div>

        {/* ---------------------------------------------------- 右栏：舞台 + 队列 */}
        <div className="media-pane">
          <section className="card media-card media-stage-card">
            <header className="media-head">
              <div className="media-head-title">
                <Icon name="play" size={14} /> 预览舞台
              </div>
              <div className="media-head-actions">
                <Chip tone={shown ? jobTone(shown.status) : 'default'}>
                  {runningShown ? <span className={`dot ${shown?.status === 'running' ? '' : 'off'}`} /> : null}
                  {shown ? STATUS_TEXT[shown.status] : '待生成'}
                </Chip>
                {shown && isComfyProvider(shown.providerId) ? <Chip>本地</Chip> : null}
                {demoPreview ? (
                  <Chip tone="warn">{svgPreview ? '演示模式 · SVG 动画预览' : '演示模式'}</Chip>
                ) : null}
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
                ) : shownOutput && isVideoFile(shownOutput) ? (
                  <div className="media-stage-media">
                    <video src={shownOutput.url} controls playsInline preload="metadata" />
                  </div>
                ) : shownOutput ? (
                  <div className="media-stage-media">
                    <img src={shownOutput.url} alt={shown?.prompt ?? '视频预览'} />
                  </div>
                ) : shown?.status === 'failed' ? (
                  <div className="stage-empty">
                    <Icon name="close" size={24} />
                    <strong>这次没有生成视频</strong>
                    <div className="media-error">{shown.error ?? '未知错误'}</div>
                    <Button size="sm" variant="ghost" icon="refresh" onClick={() => retryJob(shown)}>
                      用同样参数重试
                    </Button>
                  </div>
                ) : (
                  <div className="stage-empty">
                    <Icon name="video" size={26} />
                    <strong>还没有视频任务</strong>
                    <span className="tiny">左侧写好提示词后点「生成视频」，任务会进入下方队列。</span>
                  </div>
                )}
              </div>
            </div>

            <footer className="media-actions">
              <div className="media-meta">{stageMeta}</div>
              <span className="spacer" />
              {shownOutput ? (
                <>
                  <a className="btn btn-sm btn-ghost" href={shownOutput.url} download title="下载产出文件">
                    <Icon name="download" size={14} /> 保存
                  </a>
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

          <section className="card media-card">
            <header className="media-head">
              <div className="media-head-title">
                <Icon name="refresh" size={14} /> 任务队列
              </div>
              <div className="media-head-actions">
                <Chip tone={trackingId ? 'ok' : 'default'}>
                  <span className={`dot ${trackingId ? '' : 'off'}`} />
                  {trackingId ? '轮询中 · 每 2 秒' : '空闲'}
                </Chip>
                <span className="media-count">{jobs.length} 条</span>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="refresh"
                  className="media-icon-btn"
                  title="刷新任务队列"
                  aria-label="刷新任务队列"
                  loading={jobsLoading}
                  onClick={() => void loadJobs()}
                />
              </div>
            </header>

            {trackingId && activeJob ? (
              <div className="media-queue-track">
                <div className="media-progress-label">
                  <span>
                    {STATUS_TEXT[activeJob.status]} · {Math.round(activeJob.progress * 100)}%
                  </span>
                  <span>{formatRelative(activeJob.createdAt)}</span>
                </div>
                <Progress value={activeJob.progress} thin />
              </div>
            ) : null}

            <div className="media-body">
              {jobsError ? (
                <div className="media-error">任务队列加载失败：{jobsError}</div>
              ) : jobsLoading && !jobs.length ? (
                <div className="media-list">
                  {[0, 1, 2].map((index) => (
                    <div key={index} className="skeleton" style={{ height: 48, borderRadius: 8 }} />
                  ))}
                </div>
              ) : !jobs.length ? (
                <div className="media-empty">
                  <Icon name="video" size={22} />
                  <strong>队列为空</strong>
                  <span>提交一次视频任务后，会在这里看到排队、进度与结果。</span>
                </div>
              ) : (
                <div className="media-list media-scroll">
                  {jobs.map((job) => (
                    <VideoJobRow
                      key={job.id}
                      job={job}
                      active={shown?.id === job.id}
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
        </div>
      </div>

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
        defaultKind="video"
        reloadTemplates={comfy.reloadTemplates}
      />
    </div>
  );
}
