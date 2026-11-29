import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useApp } from '../lib/appContext.tsx';
import { navigate } from '../lib/router.ts';
import { formatBytes, formatRelative, get, post, del } from '../lib/api.ts';
import {
  Button,
  Card,
  Chip,
  Empty,
  Field,
  Modal,
  Segmented,
  copyText,
  useAsync,
  useToast,
} from '../components/ui.tsx';
import { Icon } from '../components/icons.tsx';
import { PrintPanel } from '../components/PrintPanel.tsx';
import { ModelPicker, type ModelSelection } from '../components/ModelPicker.tsx';
import type { JobStatus, MediaJob, Render3DResult } from '../../shared/types.ts';
import '../styles/studio3d.css';

/* ------------------------------------------------------------------ 类型 */

type BlenderState = 'ready' | 'not-installed' | 'path-unrecognized' | 'version-too-old' | 'launch-failed';

interface ThreeStatus {
  installed: boolean;
  /** 检测状态（旧后端没有该字段时前端会按 installed/message 推断） */
  state?: BlenderState;
  /** 可执行文件来源：settings / path / scan */
  source?: 'settings' | 'path' | 'scan';
  /** 建议的最低 Blender 版本 */
  minSupportedVersion?: string;
  /** 当前 Blender 能否导出 GLB（>=3.0 且可用） */
  canExportGlb?: boolean;
  path?: string;
  version?: string;
  message: string;
  gpu: { name: string; memoryMb?: number; driver?: string } | null;
  gpuHint: string;
  defaultModel: {
    providerId: string;
    providerName: string;
    modelId: string;
    modelLabel: string;
    kind: string;
    demo: boolean;
  } | null;
  configuredPath: string | null;
  downloadUrl: string;
  checkedAt: number;
  cached: boolean;
  ageMs: number;
}

interface Script3DResponse {
  script: string;
  source: string;
  note: string;
  raw: string;
  demo: boolean;
  fallback?: boolean;
  /** 本次使用的内置风格模板 id */
  templateId?: string;
  error?: string;
}

interface Render3DResponse extends Render3DResult {
  demo?: boolean;
  note?: string;
  tookMs?: number;
  engine?: string;
  resolution?: [number, number];
  samples?: number;
  paramsNote?: string;
  templateId?: string;
  rerunOf?: string;
  /** 真实渲染同时导出的 GLB 模型 URL */
  glbUrl?: string;
}

interface ScriptTemplate {
  id: string;
  name: string;
  description: string;
  script: string;
}

interface TemplatesResponse {
  templates: ScriptTemplate[];
  defaultId?: string;
}

/** 提交渲染所需的最小参数集合（历史重跑直接复用） */
interface RenderPayload {
  prompt: string;
  script: string;
  engine: Engine;
  resolution: Resolution;
  samples: number;
  templateId?: string;
}

interface RenderDiagnosis {
  code?: string;
  title: string;
  advice: string;
}

interface RenderErrorBody {
  error?: string;
  log?: string;
  jobId?: string;
  job?: MediaJob;
  note?: string;
  diagnosis?: RenderDiagnosis[];
}

type RenderErrorState = {
  message: string;
  log?: string;
  jobId?: string;
  note?: string;
  diagnosis?: RenderDiagnosis[];
};

type JobListItem = MediaJob & { hasScript?: boolean; hasLog?: boolean; demo?: boolean };

interface ScriptListEntry {
  name: string;
  size: number;
  updatedAt: number;
}

interface SavedScriptDetail {
  name: string;
  script: string;
  size: number;
  updatedAt: number;
}

interface SaveResult {
  ok: boolean;
  name: string;
  size: number;
  updatedAt: number;
  hasOutputPlaceholder: boolean;
  hint?: string;
}

interface BatchJobState {
  jobId: string;
  prompt: string;
  status: JobStatus;
  outputUrl?: string;
  error?: string;
  demo?: boolean;
}

interface BatchResponse {
  batchId: string;
  demo: boolean;
  jobs: Array<{ jobId: string; prompt: string; status: JobStatus; demo?: boolean }>;
  note: string;
}

interface ModelFile {
  name: string;
  url: string;
  ext: string;
  size: number;
  updatedAt: number;
  /** 本地临时上传（blob URL），不来自服务端 */
  local?: boolean;
}

interface BatchHistoryEntry {
  batchId: string;
  demo: boolean;
  createdAt: number;
  canceled: boolean;
  jobs: Array<{ jobId: string; prompt: string; status: JobStatus; outputUrl?: string; error?: string }>;
}

/* ------------------------------------------------------------------ 常量 */

const STYLES = [
  {
    value: 'product',
    label: '产品渲染',
    prompt: '产品级工作室灯光，干净深色背景，金属与玻璃材质细节清晰，柔和反射',
  },
  {
    value: 'clay',
    label: '黏土风格',
    prompt: '黏土玩具质感，柔和粉彩配色，圆润造型，柔和阴影，微距可爱风',
  },
  {
    value: 'neon',
    label: '霓虹夜景',
    prompt: '赛博霓虹夜景，蓝紫与洋红发光边缘，湿润地面反射，体积光与薄雾',
  },
  {
    value: 'lowpoly',
    label: '低多边形',
    prompt: '低多边形几何风格，扁平色块，清晰棱面，极简构图，等距视角',
  },
] as const;

type StyleKey = (typeof STYLES)[number]['value'];

const RESOLUTIONS = [1024, 1280, 1920] as const;
type Resolution = (typeof RESOLUTIONS)[number];

type Engine = 'EEVEE' | 'CYCLES';

const STATUS_LABEL: Record<JobStatus, string> = {
  queued: '排队中',
  running: '渲染中',
  succeeded: '已成功',
  failed: '失败',
  canceled: '已取消',
};

const RENDER_SUGGESTIONS = [
  '展开运行日志，看 Python Traceback 的最后一行；常见原因是脚本 API 与 Blender 版本不匹配。',
  '确认设置里 blender.exe 路径指向安装目录下的 blender.exe，并且双击能直接启动。',
  'EEVEE 无头渲染依赖显卡 / OpenGL 驱动；没有独显或驱动过旧时，改用 CYCLES（CPU）并降低分辨率。',
  '1920 分辨率与 256+ 采样会显著拉长渲染时间，超时请先降到 1024 / 64 采样重试。',
];

/* ------------------------------------------------------------------ 工具 */

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * 带超时的 JSON 请求（QA-3DH-17）：默认 8s 中止，避免 /api/3d/status 偶发卡住时
 * 页面一直停在「正在检测…」。Abort 会转成可读的中文错误。
 */
async function fetchJsonWithTimeout<T>(path: string, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(path, { signal: controller.signal });
    if (!res.ok) {
      let message = `${res.status} ${res.statusText}`;
      try {
        const data = (await res.json()) as { error?: unknown } | null;
        if (data && typeof data === 'object' && typeof data.error === 'string') message = data.error;
      } catch {
        /* 非 JSON 错误体 */
      }
      throw new Error(message);
    }
    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error(`状态请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

function clampSamples(raw: string): number {
  const value = Number.parseInt(raw.replace(/[^\d]/g, ''), 10);
  if (!Number.isFinite(value)) return 64;
  return Math.min(512, Math.max(8, value));
}

function suggestionList(): string[] {
  return RENDER_SUGGESTIONS;
}

function jobTone(status: JobStatus): 'ok' | 'err' | 'warn' | 'default' {
  if (status === 'succeeded') return 'ok';
  if (status === 'failed') return 'err';
  if (status === 'running' || status === 'queued') return 'warn';
  return 'default';
}

function jobIcon(status: JobStatus): 'check' | 'close' | 'refresh' | 'cube' {
  if (status === 'succeeded') return 'check';
  if (status === 'failed') return 'close';
  if (status === 'running' || status === 'queued') return 'refresh';
  return 'cube';
}

/** 演示模式 / 历史记录里取任务参数 */
function paramOf<T>(job: MediaJob, key: string): T | undefined {
  const value = job.params?.[key] as T | undefined;
  return value;
}

/* ------------------------------------------------------------------ 页面 */

export default function Studio3DPage(_props: { params: URLSearchParams }) {
  const { push } = useToast();
  const [startingBlender, setStartingBlender] = useState(false);
  const startBlender = async () => {
    setStartingBlender(true);
    try {
      await post('/api/engines/blender/start', {});
      push('ok', 'Blender 已启动（查看桌面窗口）');
    } catch (err) {
      push('err', `启动 Blender 失败：${(err as Error).message}`);
    } finally {
      setStartingBlender(false);
    }
  };
  const { settings, models } = useApp();

  /* 状态 / 模板 / 历史 */
  const [statusNonce, setStatusNonce] = useState(0);
  // QA-3DH-17：8s 超时 + 自动重试 1 次，避免首次进入一直停在「正在检测…」
  const status = useAsync<ThreeStatus>(async () => {
    const path = `/api/3d/status${statusNonce ? '?refresh=1' : ''}`;
    try {
      return await fetchJsonWithTimeout<ThreeStatus>(path, 8000);
    } catch {
      await new Promise((resolve) => window.setTimeout(resolve, 500));
      return await fetchJsonWithTimeout<ThreeStatus>(path, 8000);
    }
  }, [statusNonce]);
  // 模板库：新后端走 /api/3d/templates；旧后端（未重启）自动回落到 /api/3d/template，页面不白屏
  const templates = useAsync<TemplatesResponse>(async () => {
    try {
      return await get<TemplatesResponse>('/api/3d/templates');
    } catch {
      const legacy = await get<{ template: string; id?: string; name?: string }>('/api/3d/template');
      return {
        templates: [
          {
            id: legacy.id ?? 'product',
            name: legacy.name ?? '产品渲染',
            description: '内置基础模板（旧后端兼容）',
            script: legacy.template,
          },
        ],
        defaultId: legacy.id ?? 'product',
      };
    }
  }, []);
  const [jobsNonce, setJobsNonce] = useState(0);
  const jobs = useAsync(() => get<JobListItem[]>('/api/3d/jobs?limit=24'), [jobsNonce]);

  /* 构思 */
  const [prompt, setPrompt] = useState('');
  const [style, setStyle] = useState<StyleKey>('product');
  const [selection, setSelection] = useState<ModelSelection | undefined>(undefined);
  const preferredSelection = useMemo<ModelSelection | undefined>(() => {
    const providerId = settings.defaultDocProviderId ?? settings.defaultChatProviderId ?? 'mock';
    const modelId = settings.defaultDocModel ?? settings.defaultChatModel ?? 'nest-pro';
    const exact = models.find((item) => item.providerId === providerId && item.modelId === modelId);
    const firstChat = models.find((item) => item.capabilities.includes('chat'));
    const picked = exact ?? firstChat;
    return picked ? { providerId: picked.providerId, modelId: picked.modelId } : undefined;
  }, [models, settings.defaultChatModel, settings.defaultChatProviderId, settings.defaultDocModel, settings.defaultDocProviderId]);
  const selectedModel = selection ?? preferredSelection;
  const styleLabel = STYLES.find((item) => item.value === style)?.label ?? '产品渲染';
  const stylePrompt = STYLES.find((item) => item.value === style)?.prompt ?? '';
  const templateList = templates.data?.templates ?? [];
  const activeTemplate = useMemo(
    () => templateList.find((item) => item.id === style) ?? templateList[0],
    [style, templateList],
  );

  /* 脚本 */
  const [script, setScript] = useState('');
  const [scriptTouched, setScriptTouched] = useState(false);
  const [scriptSource, setScriptSource] = useState('内置模板');
  const [scriptNote, setScriptNote] = useState('');
  const [genLoading, setGenLoading] = useState(false);

  /** 仅在脚本未被手改时，切换风格自动套用对应内置模板 */
  useEffect(() => {
    if (!activeTemplate) return;
    if (scriptTouched) return;
    setScript(activeTemplate.script);
    setScriptSource(`内置模板 · ${activeTemplate.name}`);
  }, [activeTemplate, scriptTouched]);

  /* 渲染参数与结果 */
  const [engine, setEngine] = useState<Engine>('EEVEE');
  const [resolution, setResolution] = useState<Resolution>(1280);
  const [samplesText, setSamplesText] = useState('64');
  const [rendering, setRendering] = useState(false);
  const [rendered, setRendered] = useState<Render3DResponse | null>(null);
  const [renderError, setRenderError] = useState<RenderErrorState | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [logOpen, setLogOpen] = useState(false);
  const [rerunLoadingId, setRerunLoadingId] = useState<string | null>(null);

  /* 脚本库 / 保存 */
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [saving, setSaving] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [library, setLibrary] = useState<ScriptListEntry[]>([]);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryNonce, setLibraryNonce] = useState(0);

  /* 引导 checklist 折叠 / 批量渲染 / 历史批量选择 */
  const [checklistOpen, setChecklistOpen] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchInput, setBatchInput] = useState('');
  const [batch, setBatch] = useState<{ batchId: string; demo: boolean; jobs: BatchJobState[] } | null>(null);
  const [batchSubmitting, setBatchSubmitting] = useState(false);
  const [batchSelected, setBatchSelected] = useState<string[]>([]);
  const [batchHistory, setBatchHistory] = useState<BatchHistoryEntry[]>([]);
  const [historySelectMode, setHistorySelectMode] = useState(false);
  const [historySelected, setHistorySelected] = useState<string[]>([]);

  /* 模型预览（GLB / GLTF / OBJ；three 按需动态 import） */
  const [modelsNonce, setModelsNonce] = useState(0);
  const renderModelFiles = useAsync<{ models: ModelFile[] }>(async () => {
    try {
      return await get<{ models: ModelFile[] }>('/api/3d/models');
    } catch {
      // 旧后端没有该路由时静默为空，不影响页面
      return { models: [] };
    }
  }, [modelsNonce]);
  const [localModels, setLocalModels] = useState<ModelFile[]>([]);
  const [previewUrl, setPreviewUrl] = useState<string | undefined>(undefined);
  const [previewNonce, setPreviewNonce] = useState(0);
  const previewHostRef = useRef<HTMLDivElement | null>(null);
  const previewObjectUrlsRef = useRef<string[]>([]);
  const [previewState, setPreviewState] = useState<{ status: 'idle' | 'loading' | 'ready' | 'error'; message?: string }>({
    status: 'idle',
  });
  const serverModels = renderModelFiles.data?.models ?? [];
  const modelList = useMemo(() => [...localModels, ...serverModels], [localModels, serverModels]);
  const previewModel = modelList.find((item) => item.url === previewUrl);

  /* 渲染计时 */
  useEffect(() => {
    if (!rendering) return undefined;
    const startedAt = Date.now();
    setElapsed(0);
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [rendering]);

  /* 脚本库列表 */
  useEffect(() => {
    if (!libraryOpen) return undefined;
    let alive = true;
    setLibraryLoading(true);
    get<ScriptListEntry[]>('/api/3d/scripts')
      .then((list) => {
        if (alive) setLibrary(list);
      })
      .catch((err: unknown) => push('err', `脚本库读取失败：${errText(err)}`))
      .finally(() => {
        if (alive) setLibraryLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [libraryOpen, libraryNonce, push]);

  const refreshStatus = useCallback(() => {
    setStatusNonce((value) => value + 1);
    push('info', '正在重新检测 Blender…');
  }, [push]);

  /* ---------------------------------------------------------- 生成脚本 */

  const generateScript = useCallback(async () => {
    if (!prompt.trim()) {
      push('info', '先用一句话描述你想要的 3D 场景');
      return;
    }
    setGenLoading(true);
    setRenderError(null);
    try {
      const result = await post<Script3DResponse>('/api/3d/script', {
        prompt: prompt.trim(),
        style: stylePrompt || styleLabel,
        styleId: style,
        ...(selectedModel ? { providerId: selectedModel.providerId, model: selectedModel.modelId } : {}),
      });
      const matched = templateList.find((item) => item.id === result.templateId);
      setScript(result.script);
      setScriptTouched(true);
      setScriptNote(result.note);
      setScriptSource(matched ? `内置模板 · ${matched.name}` : result.source);
      setLogOpen(false);
      setRendered(null);
      if (result.fallback) push('info', '模型脚本不可用，已回落到内置模板');
      else if (result.demo) push('ok', `演示模式：已载入「${matched?.name ?? '内置'}」模板脚本`);
      else push('ok', 'bpy 脚本已生成，可先检查再渲染');
    } catch (err) {
      push('err', `脚本生成失败：${errText(err)}`);
    } finally {
      setGenLoading(false);
    }
  }, [prompt, push, selectedModel, style, styleLabel, stylePrompt, templateList]);

  const resetToTemplate = useCallback(() => {
    if (!activeTemplate) {
      push('info', '模板还在加载，请稍候');
      return;
    }
    setScript(activeTemplate.script);
    setScriptTouched(true);
    setScriptSource(`内置模板 · ${activeTemplate.name}`);
    setScriptNote(`已套用「${activeTemplate.name}」模板（${activeTemplate.description}）；手改后切换风格不会覆盖，可再点这里重置。`);
    push('ok', `已套用「${activeTemplate.name}」模板`);
  }, [activeTemplate, push]);

  /* ---------------------------------------------------------- 渲染 */

  const executeRender = useCallback(
    async (payload: RenderPayload, opts: { rerunOf?: string } = {}) => {
      setRendering(true);
      setRenderError(null);
      setRendered(null);
      setLogOpen(false);
      setSamplesText(String(payload.samples));
      try {
        const result = await post<Render3DResponse>('/api/3d/render', {
          prompt: payload.prompt,
          script: payload.script,
          engine: payload.engine,
          resolution: [payload.resolution, payload.resolution],
          samples: payload.samples,
          ...(payload.templateId ? { templateId: payload.templateId } : {}),
          ...(opts.rerunOf ? { rerunOf: opts.rerunOf } : {}),
          ...(selectedModel ? { providerId: selectedModel.providerId, model: selectedModel.modelId } : {}),
        });
        setRendered(result);
        if (result.script && result.script !== payload.script) setScript(result.script);
        if (result.script) setScriptTouched(true);
        setJobsNonce((value) => value + 1);
        push(
          'ok',
          opts.rerunOf
            ? '已用历史脚本重新渲染完成'
            : result.demo
              ? '演示渲染完成（未安装 Blender）'
              : `渲染完成，用时 ${((result.tookMs ?? 0) / 1000).toFixed(1)} 秒`,
        );
      } catch (err) {
        const detail = (err as { detail?: RenderErrorBody }).detail;
        setRenderError({
          message: detail?.error ?? errText(err),
          log: detail?.log,
          jobId: detail?.jobId ?? detail?.job?.id,
          note: detail?.note,
          diagnosis: detail?.diagnosis,
        });
        setLogOpen(true);
        setJobsNonce((value) => value + 1);
        push('err', '渲染失败，下方日志里有原因');
      } finally {
        setRendering(false);
      }
    },
    [push, selectedModel],
  );

  const startRender = useCallback(async () => {
    if (!prompt.trim()) {
      push('info', '请先填写场景描述');
      return;
    }
    if (!script.trim()) {
      push('info', '脚本为空，请先生成或用内置模板');
      return;
    }
    await executeRender({
      prompt: prompt.trim(),
      script,
      engine,
      resolution,
      samples: clampSamples(samplesText),
      templateId: scriptTouched ? undefined : style,
    });
  }, [engine, executeRender, prompt, push, resolution, samplesText, script, scriptTouched, style]);

  const rerunJob = useCallback(
    async (job: JobListItem) => {
      setRerunLoadingId(job.id);
      try {
        const detail = await get<MediaJob>(`/api/3d/jobs/${encodeURIComponent(job.id)}`);
        const storedScript = paramOf<string>(detail, 'script');
        if (!storedScript) {
          push('info', '这条任务没有存脚本，无法直接重跑；可以先回看这次结果。');
          return;
        }
        const storedEngine: Engine = paramOf<string>(detail, 'engine') === 'CYCLES' ? 'CYCLES' : 'EEVEE';
        const storedResolutionRaw = paramOf<number[]>(detail, 'resolution');
        const storedResolution: Resolution =
          storedResolutionRaw && RESOLUTIONS.includes(storedResolutionRaw[0] as Resolution)
            ? (storedResolutionRaw[0] as Resolution)
            : 1280;
        const storedSamples = clampSamples(String(paramOf<number>(detail, 'samples') ?? 64));
        setPrompt(detail.prompt);
        setScript(storedScript);
        setScriptTouched(true);
        setScriptSource('历史脚本');
        setEngine(storedEngine);
        setResolution(storedResolution);
        setSamplesText(String(storedSamples));
        await executeRender(
          {
            prompt: detail.prompt,
            script: storedScript,
            engine: storedEngine,
            resolution: storedResolution,
            samples: storedSamples,
            templateId: paramOf<string>(detail, 'templateId'),
          },
          { rerunOf: job.id },
        );
      } catch (err) {
        push('err', `重跑失败：${errText(err)}`);
      } finally {
        setRerunLoadingId(null);
      }
    },
    [executeRender, push],
  );

  const openAsReference = useCallback(
    (url?: string) => {
      if (!url) return;
      navigate(`/image?ref=${encodeURIComponent(url)}`);
      push('info', '已带着参考图 URL 跳到图像工作室（?ref=）');
    },
    [push],
  );

  const modelCardRef = useRef<HTMLDivElement | null>(null);
  const openGlbPreview = useCallback(
    (url?: string) => {
      if (!url) return;
      setPreviewUrl(url);
      setPreviewNonce((value) => value + 1);
      setModelsNonce((value) => value + 1);
      window.setTimeout(() => modelCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
      push('info', '已把 GLB 载入模型预览');
    },
    [push],
  );

  /* ---------------------------------------------------------- 批量渲染 */

  const batchFinished = Boolean(batch && batch.jobs.every((job) => ['succeeded', 'failed', 'canceled'].includes(job.status)));

  useEffect(() => {
    if (!batchOpen || !batch || batchFinished) return undefined;
    let alive = true;
    const ids = batch.jobs.map((job) => job.jobId).join(',');
    const timer = window.setInterval(() => {
      get<JobListItem[]>(`/api/3d/jobs?ids=${ids}`)
        .then((list) => {
          if (!alive) return;
          setBatch((prev) => {
            if (!prev) return prev;
            const next = prev.jobs.map((job) => {
              const found = list.find((item) => item.id === job.jobId);
              return found
                ? { ...job, status: found.status, outputUrl: found.outputs[0]?.url, error: found.error, demo: found.demo }
                : job;
            });
            return { ...prev, jobs: next };
          });
        })
        .catch(() => {
          /* 轮询失败下一轮重试 */
        });
      setJobsNonce((value) => value + 1);
    }, 1500);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [batchOpen, batch?.batchId, batchFinished]);

  useEffect(() => {
    if (!batchFinished || !batch) return;
    const succeeded = batch.jobs.filter((job) => job.status === 'succeeded').length;
    push(succeeded ? 'ok' : 'err', `批量渲染结束：成功 ${succeeded} / ${batch.jobs.length}`);
    setJobsNonce((value) => value + 1);
    // 只在该批次完成时提示一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batchFinished, batch?.batchId]);

  const submitBatch = useCallback(async () => {
    const prompts = batchInput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 8);
    if (!prompts.length) {
      push('info', '请每行写一个场景描述（最多 8 条）');
      return;
    }
    setBatchSubmitting(true);
    try {
      const result = await post<BatchResponse>('/api/3d/render/batch', {
        items: prompts.map((prompt) => ({
          prompt,
          script: script || undefined,
          engine,
          resolution: [resolution, resolution],
          samples: clampSamples(samplesText),
          templateId: scriptTouched ? undefined : style,
        })),
      });
      setBatch({
        batchId: result.batchId,
        demo: result.demo,
        jobs: result.jobs.map((job) => ({ jobId: job.jobId, prompt: job.prompt, status: job.status, demo: job.demo })),
      });
      setBatchSelected([]);
      setJobsNonce((value) => value + 1);
      push('ok', `已提交 ${prompts.length} 个批量任务${result.demo ? '（演示模式）' : ''}`);
    } catch (err) {
      push('err', `批量提交失败：${errText(err)}`);
    } finally {
      setBatchSubmitting(false);
    }
  }, [batchInput, engine, push, resolution, samplesText, script, scriptTouched, style]);

  const cancelBatch = useCallback(async () => {
    if (!batch) return;
    try {
      const result = await post<{ canceled: number }>(`/api/3d/render/batch/${encodeURIComponent(batch.batchId)}/cancel`);
      push('info', `已取消后续 ${result.canceled} 个任务（正在渲染的那个会继续完成）`);
      setJobsNonce((value) => value + 1);
    } catch (err) {
      push('err', `取消失败：${errText(err)}`);
    }
  }, [batch, push]);

  const toggleBatchSelect = useCallback((jobId: string) => {
    setBatchSelected((prev) => (prev.includes(jobId) ? prev.filter((id) => id !== jobId) : [...prev, jobId]));
  }, []);

  const referenceBatchSelected = useCallback(() => {
    const urls = (batch?.jobs ?? [])
      .filter((job) => batchSelected.includes(job.jobId) && job.outputUrl)
      .map((job) => job.outputUrl!);
    if (!urls.length) {
      push('info', '先勾选已完成的渲染图');
      return;
    }
    if (urls.length === 1) {
      openAsReference(urls[0]);
      return;
    }
    void copyText(urls.join('\n')).then((ok) => {
      push(ok ? 'ok' : 'err', ok ? `已复制 ${urls.length} 张参考图 URL；图像页一次接收一张，将打开第一张` : '批量复制失败');
    });
    navigate(`/image?ref=${encodeURIComponent(urls[0])}`);
  }, [batch, batchSelected, openAsReference, push]);

  const toggleHistorySelect = useCallback((jobId: string) => {
    setHistorySelected((prev) => (prev.includes(jobId) ? prev.filter((id) => id !== jobId) : [...prev, jobId]));
  }, []);

  const referenceHistorySelected = useCallback(() => {
    const jobsById = new Map((jobs.data ?? []).map((job) => [job.id, job]));
    const urls = historySelected
      .map((id) => jobsById.get(id)?.outputs[0]?.url)
      .filter((url): url is string => Boolean(url));
    if (!urls.length) {
      push('info', '先勾选有渲染结果的历史任务');
      return;
    }
    if (urls.length === 1) {
      openAsReference(urls[0]);
      return;
    }
    void copyText(urls.join('\n')).then((ok) => {
      push(ok ? 'ok' : 'err', ok ? `已复制 ${urls.length} 张参考图 URL；图像页一次接收一张，将打开第一张` : '批量复制失败');
    });
    navigate(`/image?ref=${encodeURIComponent(urls[0])}`);
  }, [historySelected, jobs.data, openAsReference, push]);

  /* ---------------------------------------------------------- 批次历史（内存最近 10 批） */

  const loadBatchHistory = useCallback(async () => {
    try {
      const data = await get<{ batches: BatchHistoryEntry[] }>('/api/3d/batches');
      setBatchHistory(data.batches ?? []);
    } catch {
      /* 旧后端没有该路由时静默为空 */
    }
  }, []);

  useEffect(() => {
    if (batchOpen) void loadBatchHistory();
  }, [batchOpen, loadBatchHistory]);

  useEffect(() => {
    if (batchFinished) void loadBatchHistory();
    // 批次完成时刷新一次历史
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batchFinished, batch?.batchId]);

  const viewBatchHistory = useCallback((entry: BatchHistoryEntry) => {
    setBatch({
      batchId: entry.batchId,
      demo: entry.demo,
      jobs: entry.jobs.map((job) => ({
        jobId: job.jobId,
        prompt: job.prompt,
        status: job.status,
        outputUrl: job.outputUrl,
        error: job.error,
      })),
    });
    setBatchSelected([]);
  }, []);

  const cancelBatchById = useCallback(
    async (batchId: string) => {
      try {
        const result = await post<{ canceled: number }>(`/api/3d/render/batch/${encodeURIComponent(batchId)}/cancel`);
        push('info', `已取消后续 ${result.canceled} 个任务（正在渲染的那个会继续完成）`);
        setJobsNonce((value) => value + 1);
        await loadBatchHistory();
      } catch (err) {
        push('err', `取消失败：${errText(err)}`);
      }
    },
    [loadBatchHistory, push],
  );

  const deleteBatchHistory = useCallback(
    async (batchId: string) => {
      try {
        await del(`/api/3d/batches/${encodeURIComponent(batchId)}`);
        push('info', '已从列表删除该批次历史（任务记录仍保留）');
        if (batch?.batchId === batchId) setBatch(null);
        await loadBatchHistory();
      } catch (err) {
        push('err', `删除批次历史失败：${errText(err)}`);
      }
    },
    [batch?.batchId, loadBatchHistory, push],
  );

  /* ---------------------------------------------------------- 模型预览（three 动态加载） */

  useEffect(() => {
    if (previewUrl) return;
    if (!modelList.length) return;
    setPreviewUrl(modelList[0].url);
  }, [modelList, previewUrl]);

  useEffect(
    () => () => {
      for (const url of previewObjectUrlsRef.current) URL.revokeObjectURL(url);
    },
    [],
  );

  useEffect(() => {
    const host = previewHostRef.current;
    if (!previewUrl || !host) return undefined;
    let disposed = false;
    let cleanup: (() => void) | undefined;
    setPreviewState({ status: 'loading' });
    void (async () => {
      try {
        const THREE = await import('three');
        const { OrbitControls } = await import('three/examples/jsm/controls/OrbitControls.js');
        // QA-3DH-21：blob: URL 没有扩展名，必须优先用模型条目里记录的 ext（上传时保留原文件名后缀）
        const extFromUrl = previewUrl.split('?')[0].split('.').pop()?.toLowerCase() ?? '';
        const ext = (previewModel?.ext || extFromUrl).toLowerCase();
        if (!['glb', 'gltf', 'obj'].includes(ext)) {
          throw new Error(`无法识别模型格式（${ext || '未知'}），只支持 .glb / .gltf / .obj`);
        }
        let object: import('three').Object3D;
        if (ext === 'obj') {
          const { OBJLoader } = await import('three/examples/jsm/loaders/OBJLoader.js');
          object = await new OBJLoader().loadAsync(previewUrl);
        } else {
          const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
          const gltf = await new GLTFLoader().loadAsync(previewUrl);
          object = gltf.scene;
        }
        if (disposed) return;
        const scene = new THREE.Scene();
        scene.background = new THREE.Color('#ece9e2');
        const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 1000);
        const renderer = new THREE.WebGLRenderer({ antialias: true });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        host.appendChild(renderer.domElement);
        const controls = new OrbitControls(camera, renderer.domElement);
        controls.enableDamping = true;
        controls.dampingFactor = 0.08;
        scene.add(object);
        const box = new THREE.Box3().setFromObject(object);
        const size = box.getSize(new THREE.Vector3());
        const center = box.getCenter(new THREE.Vector3());
        object.position.sub(center);
        const radius = Math.max(size.x, size.y, size.z, 0.001);
        camera.position.set(radius * 2.2, radius * 1.7, radius * 2.7);
        camera.near = radius / 100;
        camera.far = radius * 100;
        camera.lookAt(0, 0, 0);
        camera.updateProjectionMatrix();
        controls.target.set(0, 0, 0);
        controls.update();
        scene.add(new THREE.HemisphereLight(0xffffff, 0x554433, 1.4));
        const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
        keyLight.position.set(3, 5, 4);
        scene.add(keyLight);
        const resize = () => {
          const width = host.clientWidth || 640;
          const height = host.clientHeight || 360;
          renderer.setSize(width, height, false);
          camera.aspect = width / height;
          camera.updateProjectionMatrix();
        };
        resize();
        const observer = new ResizeObserver(resize);
        observer.observe(host);
        let raf = 0;
        const animate = () => {
          raf = window.requestAnimationFrame(animate);
          controls.update();
          renderer.render(scene, camera);
        };
        animate();
        cleanup = () => {
          window.cancelAnimationFrame(raf);
          observer.disconnect();
          controls.dispose();
          object.traverse((child) => {
            const mesh = child as unknown as {
              geometry?: { dispose: () => void };
              material?: { dispose?: () => void } | Array<{ dispose?: () => void }>;
            };
            mesh.geometry?.dispose();
            if (Array.isArray(mesh.material)) mesh.material.forEach((item) => item.dispose?.());
            else mesh.material?.dispose?.();
          });
          renderer.dispose();
          renderer.domElement.remove();
        };
        setPreviewState({ status: 'ready' });
      } catch (err) {
        if (!disposed) setPreviewState({ status: 'error', message: errText(err) });
      }
    })();
    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [previewModel?.ext, previewNonce, previewUrl]);

  const pickModelFile = useCallback(
    (file?: File) => {
      if (!file) return;
      const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
      if (!['glb', 'gltf', 'obj'].includes(ext)) {
        push('info', '只支持 .glb / .gltf / .obj 模型文件');
        return;
      }
      const url = URL.createObjectURL(file);
      previewObjectUrlsRef.current.push(url);
      const entry: ModelFile = { name: file.name, url, ext, size: file.size, updatedAt: Date.now(), local: true };
      setLocalModels((prev) => [entry, ...prev]);
      setPreviewUrl(url);
      setPreviewState({ status: 'loading' });
      push('ok', `已载入本地模型 ${file.name}`);
    },
    [push],
  );

  const resetPreview = useCallback(() => {
    setPreviewNonce((value) => value + 1);
  }, []);

  /* ---------------------------------------------------------- 历史行：复制脚本 / 下载 */

  const [copyingScriptId, setCopyingScriptId] = useState<string | null>(null);
  const copyJobScript = useCallback(
    async (job: JobListItem) => {
      if (!job.hasScript) {
        push('info', '这条任务没有保存脚本');
        return;
      }
      setCopyingScriptId(job.id);
      try {
        const detail = await get<MediaJob>(`/api/3d/jobs/${encodeURIComponent(job.id)}`);
        const storedScript = paramOf<string>(detail, 'script');
        if (!storedScript) {
          push('info', '脚本内容为空');
          return;
        }
        const ok = await copyText(storedScript);
        push(ok ? 'ok' : 'err', ok ? '脚本已复制到剪贴板' : '复制失败，请回看后手动复制');
      } catch (err) {
        push('err', `脚本读取失败：${errText(err)}`);
      } finally {
        setCopyingScriptId(null);
      }
    },
    [push],
  );

  /* ---------------------------------------------------------- 历史回看 */

  const loadJobDetail = useCallback(
    async (jobId: string) => {
      try {
        const job = await get<MediaJob>(`/api/3d/jobs/${encodeURIComponent(jobId)}`);
        const storedScript = paramOf<string>(job, 'script');
        const storedLog = paramOf<string>(job, 'log');
        const storedEngine = paramOf<string>(job, 'engine');
        const storedResolution = paramOf<number[]>(job, 'resolution');
        const storedSamples = paramOf<number>(job, 'samples');
        const demo = paramOf<boolean>(job, 'demo') === true;
        const tookMs = paramOf<number>(job, 'tookMs');
        const glbOutput = job.outputs.find(
          (output) =>
            output.mime === 'model/gltf-binary' ||
            String(output.meta?.format ?? '') === 'glb' ||
            (output as { type?: string }).type === 'model',
        );

        setPrompt(job.prompt);
        if (storedScript) {
          setScript(storedScript);
          setScriptTouched(true);
          setScriptSource(demo ? '演示渲染脚本' : '历史脚本');
        }
        setEngine(storedEngine === 'CYCLES' ? 'CYCLES' : 'EEVEE');
        if (storedResolution?.length === 2) {
          const next = storedResolution[0] as Resolution;
          if (RESOLUTIONS.includes(next)) setResolution(next);
        }
        if (typeof storedSamples === 'number') setSamplesText(String(clampSamples(String(storedSamples))));
        setRenderError(job.error ? { message: job.error, log: storedLog, jobId: job.id } : null);
        setLogOpen(job.status === 'failed');
        setRendered({
          jobId: job.id,
          status: job.status,
          script: storedScript ?? '',
          log: storedLog,
          outputUrl: job.outputs[0]?.url,
          error: job.error,
          demo,
          tookMs,
          engine: storedEngine,
          resolution: storedResolution?.length === 2 ? [storedResolution[0], storedResolution[1]] : undefined,
          samples: storedSamples,
          templateId: paramOf<string>(job, 'templateId'),
          rerunOf: paramOf<string>(job, 'rerunOf'),
          glbUrl: glbOutput?.url ?? paramOf<string>(job, 'glbUrl'),
        });
        push('info', '已从历史记录载入这次渲染');
      } catch (err) {
        push('err', `历史任务读取失败：${errText(err)}`);
      }
    },
    [push],
  );

  useEffect(() => {
    const jobId = _props.params.get('job');
    if (jobId) void loadJobDetail(jobId);
    // 只在首次进入页面时按 ?job= 回看一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---------------------------------------------------------- 保存 / 脚本库 */

  const openSave = useCallback(() => {
    if (!script.trim()) {
      push('info', '脚本为空，暂时没有可保存的内容');
      return;
    }
    const base = prompt.trim().slice(0, 32) || `studio3d_${new Date().toISOString().slice(0, 10)}`;
    setSaveName(base.replace(/[\\/:*?"<>|]/g, ' ').trim());
    setSaveOpen(true);
  }, [prompt, push, script]);

  const confirmSave = useCallback(async () => {
    setSaving(true);
    try {
      const result = await post<SaveResult>('/api/3d/script/save', {
        name: saveName.trim() || undefined,
        script,
        prompt: prompt.trim() || undefined,
      });
      push('ok', `脚本已保存：${result.name}`);
      setSaveOpen(false);
      setLibraryNonce((value) => value + 1);
    } catch (err) {
      push('err', `保存失败：${errText(err)}`);
    } finally {
      setSaving(false);
    }
  }, [prompt, push, saveName, script]);

  const loadSavedScript = useCallback(
    async (name: string) => {
      try {
        const detail = await get<SavedScriptDetail>(`/api/3d/scripts/${encodeURIComponent(name)}`);
        setScript(detail.script);
        setScriptTouched(true);
        setScriptSource(`脚本库 · ${detail.name}`);
        setScriptNote(
          detail.script.includes('{{OUTPUT}}')
            ? '已从 data/scripts 载入；脚本包含 {{OUTPUT}} 占位，可直接渲染。'
            : '已从 data/scripts 载入；脚本缺少 {{OUTPUT}} 占位，渲染时会自动补兜底输出。',
        );
        setLibraryOpen(false);
        push('ok', `已载入 ${detail.name}`);
      } catch (err) {
        push('err', `脚本载入失败：${errText(err)}`);
      }
    },
    [push],
  );

  /* ---------------------------------------------------------- 复制 */

  const copyScript = useCallback(async () => {
    const ok = await copyText(script);
    push(ok ? 'ok' : 'err', ok ? '脚本已复制到剪贴板' : '复制失败，请手动选择文本');
  }, [push, script]);

  /* ---------------------------------------------------------- 渲染视图 */

  const installed = Boolean(status.data?.installed);
  const logText = renderError?.log || rendered?.log || '';
  const samples = clampSamples(samplesText);
  const downloadUrl = status.data?.downloadUrl ?? 'https://www.blender.org/download/';

  /* ---------------------------------------------------------- 顶部状态条文案 */

  /** 后端新字段优先；旧后端没有 state 时按 installed / message 推断，保证页面可用 */
  const blenderState: BlenderState =
    status.data?.state ??
    (installed
      ? 'ready'
      : /启动失败/.test(status.data?.message ?? '')
        ? 'launch-failed'
        : status.data?.configuredPath
          ? 'path-unrecognized'
          : 'not-installed');
  const showBlenderGuide = status.data !== undefined && blenderState !== 'ready';
  const guideTitle =
    blenderState === 'path-unrecognized'
      ? 'Blender 路径没对上'
      : blenderState === 'launch-failed'
        ? 'Blender 装好了但启动不了'
        : blenderState === 'version-too-old'
          ? '升级 Blender'
          : '让真实 Blender 跑起来';
  const guideHint =
    blenderState === 'path-unrecognized'
      ? '路径修正前会继续用演示模式出 SVG 预览；改好后点「重新检测」即可切到真实渲染。'
      : blenderState === 'launch-failed'
        ? '启动失败时仍走演示模式；确认安装完整、未被安全软件拦截后再点「重新检测」。'
        : blenderState === 'version-too-old'
          ? `低于 ${status.data?.minSupportedVersion ?? '3.0'} 版本的内置模板与 bpy API 不兼容；升级前会继续用演示模式输出预览图，建议升级到 4.2 LTS+。`
          : '演示模式会生成 SVG 预览图并写入历史，用来先验证「脚本 → 渲染 → 归档」链路。';
  const guideSteps: Array<{ title: string; body: ReactNode }> =
    blenderState === 'path-unrecognized'
      ? [
          {
            title: '检查已填写的路径',
            body: (
              <>
                设置里填的 <code>{status.data?.configuredPath ?? '（空）'}</code> 不存在或不可读。
              </>
            ),
          },
          {
            title: '改选可执行文件',
            body: <>到「设置 → 创作引擎」重新选择 blender.exe，或清空路径让星巢自动扫描常见安装目录。</>,
          },
          {
            title: '重新检测',
            body: <>回到本页点「重新检测」强制刷新状态缓存，检测到后即可输出真实 PNG。</>,
          },
        ]
      : blenderState === 'launch-failed'
        ? [
            {
              title: '确认安装完整',
              body: (
                <>
                  在资源管理器里双击 <code>blender.exe</code>，能正常打开界面说明安装没问题。
                </>
              ),
            },
            { title: '排查拦截', body: <>检查安全软件 / 组策略是否拦截了命令行启动；必要时重装或换一个安装目录。</> },
            { title: '重新检测', body: <>回到本页点「重新检测」；仍失败时展开运行日志查看具体报错。</> },
          ]
        : blenderState === 'version-too-old'
          ? [
              {
                title: '下载新版',
                body: (
                  <>
                    从{' '}
                    <a href={downloadUrl} target="_blank" rel="noreferrer">
                      blender.org/download
                    </a>{' '}
                    安装 4.2 LTS 或更新版本。
                  </>
                ),
              },
              {
                title: '指向新版本',
                body: <>到「设置 → 创作引擎」把路径改成新版本的 blender.exe；旧版可保留但不会再被使用。</>,
              },
              { title: '重新检测', body: <>回到本页点「重新检测」；状态条变为「Blender x.x 已就绪」后即可真实渲染。</> },
            ]
          : [
              {
                title: '安装 Blender',
                body: (
                  <>
                    从{' '}
                    <a href={downloadUrl} target="_blank" rel="noreferrer">
                      blender.org/download
                    </a>{' '}
                    下载安装，建议 4.2 LTS 及以上；安装包约 300MB，无需登录。
                  </>
                ),
              },
              {
                title: '指定可执行文件',
                body: (
                  <>
                    到「设置 → 创作引擎」填 <code>C:\Program Files\Blender Foundation\Blender 4.x\blender.exe</code>
                    ；也可以加入 PATH，或放进常见安装目录让本页自动扫描。
                  </>
                ),
              },
              {
                title: '重新检测并渲染',
                body: (
                  <>
                    回到本页点「重新检测」，检测到后会真实调用 <code>blender -b --python</code> 出图；未安装时演示流程照常可用。
                  </>
                ),
              },
            ];

  const blenderChip = status.loading
    ? { tone: 'default' as const, icon: undefined, label: '正在检测 Blender…' }
    : status.error
      ? { tone: 'err' as const, icon: 'close' as const, label: 'Blender 状态检测失败' }
      : blenderState === 'ready'
        ? {
            tone: 'ok' as const,
            icon: 'check' as const,
            label: status.data?.version ? `Blender ${status.data.version} 已就绪` : 'Blender 已就绪',
          }
        : blenderState === 'version-too-old'
          ? {
              tone: 'warn' as const,
              icon: 'close' as const,
              label: `Blender ${status.data?.version ?? ''} 版本过低 · 演示模式`.replace(/\s+/g, ' ').trim(),
            }
          : blenderState === 'path-unrecognized'
            ? { tone: 'warn' as const, icon: 'close' as const, label: '路径未识别 · 演示模式' }
            : blenderState === 'launch-failed'
              ? { tone: 'err' as const, icon: 'close' as const, label: 'Blender 启动失败 · 演示模式' }
              : { tone: 'warn' as const, icon: 'close' as const, label: '演示模式 · 未安装 Blender' };

  const gpuText = status.data?.gpu
    ? `${status.data.gpu.name}${status.data.gpu.memoryMb ? ` · ${Math.round(status.data.gpu.memoryMb / 1024)}GB` : ''}`
    : 'GPU 未探测到';
  const modelText = status.data?.defaultModel ? `脚本模型 · ${status.data.defaultModel.modelLabel}` : '脚本模型 · 跟随默认';
  const statusPath = installed ? status.data?.path : status.data?.configuredPath ?? undefined;
  const statusTitle = status.error
    ? `状态检测失败：${status.error}`
    : status.data
      ? `${status.data.message}${status.data.gpuHint ? ` ${status.data.gpuHint}` : ''}${
          status.data.cached ? `（缓存结果，${Math.max(1, Math.round(status.data.ageMs / 1000))} 秒前检测；点刷新可强制重探）` : ''
        }`
      : '正在读取 Blender 与 GPU 状态…';

  return (
    <div className="page s3d-page">
      {/* ------------------------------------------------ 顶部状态细条 */}
      <div className="s3d-statusbar" title={statusTitle}>
        <Chip tone={blenderChip.tone} icon={blenderChip.icon}>
          {blenderChip.label}
        </Chip>
        <span className="s3d-sep" aria-hidden />
        <span className="s3d-meta">
          <Icon name="cpu" size={13} />
          {gpuText}
        </span>
        <span className="s3d-sep" aria-hidden />
        <span className="s3d-meta">
          <Icon name="spark" size={13} />
          {modelText}
        </span>
        {status.data?.canExportGlb ? (
          <span className="s3d-meta" title="Blender >= 3.0：真实渲染时会同时导出 GLB 模型">
            <Icon name="cube" size={13} />
            GLB 导出可用
          </span>
        ) : null}
        {statusPath ? (
          <>
            <span className="s3d-sep" aria-hidden />
            <span className="s3d-meta s3d-path mono" title={statusPath}>
              {statusPath}
            </span>
          </>
        ) : null}
        {status.data?.cached ? (
          <span className="tiny muted s3d-cache-hint" title="Blender 探测结果默认缓存 30 秒；点重新检测可强制刷新">
            缓存 · {Math.max(1, Math.round(status.data.ageMs / 1000))}s 前
          </span>
        ) : null}
        <span className="spacer" />
        <div className="s3d-status-actions">
          {status.error ? (
            <Button size="sm" icon="refresh" loading={status.loading} onClick={refreshStatus} title="重新检测 Blender（8s 超时，失败会自动重试一次）">
              重试检测
            </Button>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              icon="refresh"
              loading={status.loading}
              onClick={refreshStatus}
              title="重新检测 Blender"
              aria-label="重新检测 Blender"
            />
          )}
          <Button size="sm" icon="play" loading={startingBlender} onClick={() => void startBlender()} title="启动本机 Blender GUI（可在桌面直接建模）">
            打开 Blender
          </Button>
          <Button size="sm" variant="ghost" icon="cpu" onClick={() => navigate('/engines')} title="打开引擎工作台（启动/停止 ComfyUI 与 Blender）">
            引擎
          </Button>
                    <Button size="sm" variant="ghost" icon="gear" onClick={() => navigate('/settings')}>
            去设置
          </Button>
        </div>
      </div>
      {status.error ? (
        <div className="s3d-status-error tiny" role="alert">
          <Icon name="close" size={12} />
          <span>状态检测失败：{status.error}。已自动重试一次；可点「重试检测」再试，或先检查 57301 后端是否在线。</span>
        </div>
      ) : null}

      {/* ------------------------------------------------ Blender 未就绪引导（按检测状态分支） */}
      {showBlenderGuide ? (
        <Card
          className="s3d-guide"
          title={
            <>
              <Icon name="book" size={14} /> {guideTitle}
            </>
          }
        >
          <div className="s3d-steps">
            {guideSteps.map((step, index) => (
              <div className="s3d-step" key={step.title}>
                <span className="s3d-step-num">{index + 1}</span>
                <div>
                  <div className="s3d-step-title">{step.title}</div>
                  <p className="s3d-step-text">{step.body}</p>
                </div>
              </div>
            ))}
          </div>
          <div className="s3d-checklist">
            <button
              type="button"
              className="s3d-checklist-toggle"
              aria-expanded={checklistOpen}
              onClick={() => setChecklistOpen((value) => !value)}
            >
              <Icon name="check" size={13} />
              <span>安装后如何验证（4 步）</span>
              <span className="spacer" />
              <span className="tiny muted">{checklistOpen ? '收起' : '展开'}</span>
              <Icon name={checklistOpen ? 'close' : 'play'} size={11} />
            </button>
            {checklistOpen ? (
              <ol>
                <li>
                  点「重新检测」，状态条应显示 <strong>Blender x.x 已就绪</strong>，并出现安装路径。
                </li>
                <li>
                  保持 EEVEE / 1280² / 64 采样点「开始渲染」；结果应为 <strong>PNG 真实渲染</strong>，而不是 SVG 演示图。
                </li>
                <li>
                  展开运行日志，应看到 <code>NEST_RENDER_START</code> 与 <code>NEST_RENDER_DONE</code>；
                  <code>data/media/renders</code> 会出现新的 PNG。
                </li>
                <li>
                  若失败：先看结果区的「可能原因与建议」；无独显时改用 CYCLES，并把分辨率降到 1024、采样降到 32 后重试。
                </li>
              </ol>
            ) : null}
          </div>
          <div className="s3d-guide-actions">
            <a className="btn btn-sm" href={downloadUrl} target="_blank" rel="noreferrer">
              <Icon name="download" size={14} /> 打开下载页
            </a>
            <Button size="sm" variant="ghost" icon="gear" onClick={() => navigate('/settings')}>
              去设置填写路径
            </Button>
            <Button size="sm" variant="ghost" icon="refresh" loading={status.loading} onClick={refreshStatus}>
              重新检测
            </Button>
            <span className="tiny muted">{guideHint}</span>
          </div>
        </Card>
      ) : null}

      {/* ------------------------------------------------ 构思 / 脚本与渲染 */}
      <div className="s3d-main">
        <Card
          className="s3d-card"
          title={
            <>
              <Icon name="spark" size={14} /> 构思
            </>
          }
          extra={<Chip tone="accent">自然语言 → bpy</Chip>}
        >
          <div className="s3d-form">
            <Field label="描述你想渲染的 3D 场景" hint="主体、材质、灯光、构图都可以写，越具体越好。">
              <textarea
                className="textarea s3d-prompt"
                rows={6}
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                placeholder="例如：一个漂浮在深空中的蓝色玻璃星环，周围环绕发光小球，工作室级三点布光，产品渲染质感，构图居中"
              />
            </Field>

            <Field
              label="风格预设 · 内置模板"
              hint={
                scriptTouched
                  ? '脚本已手改：切换风格不会覆盖当前脚本；需要套用模板时点下方「用内置模板」。'
                  : '脚本未手改时，切换风格会自动套用对应的内置 bpy 模板。'
              }
            >
              <div className="s3d-style-block">
                <Segmented
                  value={style}
                  options={STYLES.map((item) => ({ value: item.value, label: item.label }))}
                  onChange={(next) => setStyle(next as StyleKey)}
                />
                <div className="s3d-template-strip">
                  <Chip tone="accent" icon="book">
                    模板 · {activeTemplate?.name ?? '加载中'}
                  </Chip>
                  <span className="tiny muted">{activeTemplate?.description ?? '正在读取内置模板库…'}</span>
                  {scriptTouched ? <span className="tiny muted">（已手改，不自动套用）</span> : null}
                </div>
              </div>
            </Field>

            <Field label="脚本生成模型" hint="用于把描述翻译成 bpy 脚本；演示引擎会直接返回内置模板。">
              <ModelPicker capability="chat" value={selectedModel} onChange={setSelection} />
            </Field>

            <div className="s3d-actions">
              <Button
                variant="primary"
                icon="spark"
                loading={genLoading}
                disabled={!prompt.trim() || rendering}
                onClick={() => void generateScript()}
              >
                生成脚本
              </Button>
              <Button icon="refresh" variant="ghost" size="sm" disabled={rendering} onClick={resetToTemplate}>
                用内置模板
              </Button>
              <Button icon="folder" variant="ghost" size="sm" onClick={() => setLibraryOpen(true)}>
                脚本库
              </Button>
            </div>

            {scriptNote ? (
              <div className="s3d-inline-note">
                <Icon name="spark" size={13} />
                <span>{scriptNote}</span>
              </div>
            ) : null}
          </div>
        </Card>

        <Card
          className="s3d-card"
          title={
            <>
              <Icon name="code" size={14} /> 脚本与渲染
            </>
          }
          extra={
            <div className="s3d-tools">
              {script.trim() ? (
                <Chip tone={script.includes('{{OUTPUT}}') ? 'ok' : 'warn'}>
                  {script.includes('{{OUTPUT}}') ? 'OUTPUT 就位' : '缺少 OUTPUT'}
                </Chip>
              ) : null}
              <Button size="sm" variant="ghost" icon="copy" disabled={!script.trim()} onClick={() => void copyScript()}>
                复制
              </Button>
            </div>
          }
        >
          <div className="s3d-form">
            <div className="s3d-field-head">
              <span className="s3d-field-label">bpy 脚本</span>
              <Chip tone={scriptTouched ? 'default' : 'accent'}>
                {scriptTouched ? '脚本已手改' : `自动模板 · ${activeTemplate?.name ?? '内置'}`}
              </Chip>
              <span className="tiny muted">可手改 · 服务端会替换 {'{{OUTPUT}}'} 并注入引擎 / 分辨率 / 采样</span>
              <span className="spacer" />
              <span className="tiny muted nowrap">来源 · {scriptSource}</span>
            </div>

            <textarea
              className="code-editor s3d-editor"
              value={script}
              rows={15}
              spellCheck={false}
              onChange={(event) => {
                setScript(event.target.value);
                setScriptTouched(true);
              }}
              placeholder={templates.loading ? '正在载入内置模板库…' : 'bpy 脚本会显示在这里'}
            />

            <div className="s3d-params">
              <Field label="引擎" hint="EEVEE 更快，CYCLES 质感更好但更慢">
                <Segmented
                  value={engine}
                  options={[
                    { value: 'EEVEE', label: 'EEVEE' },
                    { value: 'CYCLES', label: 'CYCLES' },
                  ]}
                  onChange={(next) => setEngine(next as Engine)}
                />
              </Field>
              <Field label="分辨率" hint="方形构图，1920 耗时最长">
                <Segmented
                  value={String(resolution)}
                  options={RESOLUTIONS.map((item) => ({ value: String(item), label: `${item}²` }))}
                  onChange={(next) => setResolution(Number(next) as Resolution)}
                />
              </Field>
              <Field label="采样数" hint="8–512；越高噪声越少、越慢">
                <input
                  className="input"
                  type="number"
                  min={8}
                  max={512}
                  step={8}
                  value={samplesText}
                  onChange={(event) => setSamplesText(event.target.value.replace(/[^\d]/g, '').slice(0, 3))}
                  onBlur={() => setSamplesText(String(clampSamples(samplesText)))}
                />
              </Field>
            </div>

            <div className="s3d-actions between">
              <div className="s3d-actions">
                <Button
                  variant="primary"
                  icon="play"
                  loading={rendering}
                  disabled={!prompt.trim() || !script.trim()}
                  onClick={() => void startRender()}
                >
                  {rendering ? `渲染中 ${elapsed}s` : '开始渲染'}
                </Button>
                <Button icon="download" variant="ghost" size="sm" disabled={!script.trim() || saving} onClick={openSave}>
                  保存脚本
                </Button>
                <Button
                  icon="plus"
                  variant="ghost"
                  size="sm"
                  disabled={rendering}
                  title="批量渲染：每行一个场景描述，顺序执行并轮询队列"
                  onClick={() => setBatchOpen(true)}
                >
                  批量
                </Button>
              </div>
              <span className="tiny muted">输出到 data/media/renders，任务自动进历史</span>
            </div>
          </div>
        </Card>
      </div>

      {/* ------------------------------------------------ 渲染结果 */}
      <Card
        className="s3d-result"
        title={
          <>
            <Icon name="cube" size={14} /> 渲染结果
          </>
        }
        extra={
          logText ? (
            <Button size="sm" variant="ghost" icon="terminal" onClick={() => setLogOpen((value) => !value)}>
              {logOpen ? '收起日志' : '运行日志'}
            </Button>
          ) : undefined
        }
      >
        <div className="s3d-result-body">
          <div className="stage s3d-stage">
            {rendering ? (
              <div className="stage-empty">
                <span className="spinner" />
                <strong>正在渲染…</strong>
                <span className="tiny">
                  {elapsed}s · {engine} · {resolution}×{resolution} · {samples} 采样
                </span>
                <span className="tiny muted">无 GPU 时 EEVEE 可能要 1–3 分钟，请保持页面打开。</span>
              </div>
            ) : rendered?.outputUrl ? (
              <a href={rendered.outputUrl} target="_blank" rel="noreferrer" className="s3d-image-link">
                <img src={rendered.outputUrl} alt="3D 渲染结果" />
              </a>
            ) : renderError ? (
              <div className="stage-empty">
                <Icon name="close" size={30} />
                <strong>这次没有出图</strong>
                <span className="tiny">看下方原因与建议，修好后可直接重试。</span>
              </div>
            ) : (
              <div className="stage-empty">
                <Icon name="cube" size={30} />
                <strong>还没有渲染结果</strong>
                <span className="tiny">左侧写描述 → 生成脚本 → 开始渲染</span>
              </div>
            )}
          </div>

          {rendered?.outputUrl || rendering || renderError ? (
            <div className="s3d-result-bar">
              <div className="s3d-result-meta">
                {rendered?.outputUrl ? (
                  <>
                    <Chip tone={jobTone(rendered.status)} icon={jobIcon(rendered.status)}>
                      {STATUS_LABEL[rendered.status]}
                    </Chip>
                    <Chip tone={rendered.demo ? 'warn' : 'ok'}>{rendered.demo ? '演示渲染' : '真实渲染'}</Chip>
                    <Chip>{rendered.engine ?? engine}</Chip>
                    <Chip>
                      {(rendered.resolution?.[0] ?? resolution)}×{(rendered.resolution?.[1] ?? resolution)}
                    </Chip>
                    <Chip>{rendered.samples ?? samples} 采样</Chip>
                    {rendered.tookMs ? <Chip>{(rendered.tookMs / 1000).toFixed(1)}s</Chip> : null}
                    {rendered.glbUrl ? <Chip tone="accent" icon="cube">含 GLB</Chip> : null}
                    <span className="tiny muted mono">job {rendered.jobId}</span>
                  </>
                ) : rendering ? (
                  <span className="tiny muted">渲染中，完成后这里会出现尺寸、引擎与耗时。</span>
                ) : (
                  <span className="tiny muted">渲染失败 · 可展开运行日志查看原因</span>
                )}
              </div>
              <span className="spacer" />
              <div className="s3d-tools">
                {rendered?.outputUrl ? (
                  <>
                    <a
                      className="btn btn-sm"
                      href={rendered.outputUrl}
                      target="_blank"
                      rel="noreferrer"
                      title="在新窗口打开渲染原图"
                    >
                      <Icon name="download" size={14} /> 打开原图
                    </a>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="image"
                      onClick={() => openAsReference(rendered.outputUrl)}
                      title="带着这张渲染图跳转到图像工作室，作为参考图（?ref=）"
                    >
                      作为参考图
                    </Button>
                    {rendered.glbUrl ? (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="cube"
                          onClick={() => openGlbPreview(rendered.glbUrl)}
                          title="把本次渲染导出的 GLB 载入下方模型预览"
                        >
                          模型预览
                        </Button>
                        <a
                          className="btn btn-sm btn-ghost"
                          href={rendered.glbUrl}
                          download
                          title="下载 GLB 模型"
                        >
                          <Icon name="download" size={14} /> GLB
                        </a>
                      </>
                    ) : null}
                  </>
                ) : null}
                {renderError ? (
                  <Button size="sm" icon="refresh" disabled={rendering || !script.trim()} onClick={() => void startRender()}>
                    重试渲染
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {rendered?.paramsNote ? <div className="tiny muted s3d-param-note">{rendered.paramsNote}</div> : null}

          {rendered?.demo ? (
            <div className="s3d-inline-note">
              <Chip tone="warn">演示模式</Chip>
              <span>
                未检测到 Blender，这是按提示词生成的 SVG 预览图，用来验证「脚本 → 渲染 → 历史」链路，不是真实 3D 渲染；安装
                Blender 后会输出真实 PNG。
              </span>
            </div>
          ) : null}

          {renderError ? (
            <div className="s3d-error">
              <div className="s3d-error-head">
                <Icon name="close" size={14} />
                <strong>渲染失败</strong>
                <span className="spacer" />
                {renderError.jobId ? <span className="tiny muted mono">job {renderError.jobId}</span> : null}
              </div>
              <div className="s3d-error-message">{renderError.message}</div>
              {renderError.note ? <div className="tiny muted">{renderError.note}</div> : null}
              {renderError.diagnosis?.length ? (
                <div className="s3d-diagnosis">
                  <div className="s3d-diagnosis-title">可能原因与建议</div>
                  <ul className="s3d-suggestions">
                    {renderError.diagnosis.map((hint) => (
                      <li key={hint.code ?? hint.title}>
                        <strong>{hint.title}</strong>
                        <span>{hint.advice}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <ul className="s3d-suggestions">
                  {suggestionList().map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}

          {logOpen && logText ? <pre className="terminal-out s3d-log-body">{logText}</pre> : null}
        </div>
      </Card>

      {/* ------------------------------------------------ 模型预览（GLB / GLTF / OBJ） */}
      <div ref={modelCardRef}>
        <Card
          className="s3d-model-card"
        title={
          <>
            <Icon name="cube" size={14} /> 模型预览 · GLB / GLTF / OBJ
          </>
        }
        extra={
          <div className="s3d-tools">
            {modelList.length ? <span className="tiny muted">{modelList.length} 个模型</span> : null}
            <Button
              size="sm"
              variant="ghost"
              icon="refresh"
              loading={renderModelFiles.loading}
              title="重新扫描 data/media/renders 里的模型文件"
              onClick={() => setModelsNonce((value) => value + 1)}
            >
              刷新
            </Button>
          </div>
        }
      >
        <div className="stack">
          <div className="s3d-model-picker">
            <select
              className="select"
              value={previewUrl ?? ''}
              title="选择渲染目录里的模型，或上传本地文件"
              onChange={(event) => setPreviewUrl(event.target.value || undefined)}
            >
              {!modelList.length ? <option value="">渲染目录暂无 .glb/.gltf/.obj</option> : null}
              {localModels.length ? (
                <optgroup label="本地临时文件（不上传服务器）">
                  {localModels.map((model) => (
                    <option key={model.url} value={model.url}>
                      {model.name}
                    </option>
                  ))}
                </optgroup>
              ) : null}
              {serverModels.length ? (
                <optgroup label="data/media/renders">
                  {serverModels.map((model) => (
                    <option key={model.url} value={model.url}>
                      {model.name}
                    </option>
                  ))}
                </optgroup>
              ) : null}
            </select>
            <label className="btn btn-sm s3d-upload-btn" title="上传本地 .glb/.gltf/.obj，仅浏览器内预览，不上传服务器">
              <Icon name="upload" size={14} /> 上传模型
              <input
                type="file"
                accept=".glb,.gltf,.obj"
                onChange={(event) => {
                  pickModelFile(event.target.files?.[0]);
                  event.target.value = '';
                }}
              />
            </label>
            {previewUrl ? (
              <Button size="sm" icon="refresh" title="重置视角（重新适配相机）" onClick={resetPreview}>
                重置视角
              </Button>
            ) : null}
            {previewUrl ? (
              <a className="btn btn-sm" href={previewUrl} download={previewModel?.name} title="下载模型文件">
                <Icon name="download" size={14} /> 下载查看
              </a>
            ) : null}
          </div>

          {previewUrl ? (
            <div className="s3d-model-stage">
              <div className="s3d-model-canvas" ref={previewHostRef} />
              {previewState.status === 'loading' ? (
                <div className="s3d-model-overlay">
                  <span className="spinner" />
                  <span className="tiny muted">正在用 three.js 加载模型…</span>
                </div>
              ) : null}
              {previewState.status === 'error' ? (
                <div className="s3d-model-overlay s3d-model-error">
                  <Icon name="close" size={16} />
                  <strong>预览失败</strong>
                  <span className="tiny">{previewState.message}</span>
                  <a className="btn btn-sm" href={previewUrl} download={previewModel?.name}>
                    下载查看
                  </a>
                </div>
              ) : null}
              {previewState.status === 'ready' ? <span className="s3d-model-badge tiny muted">拖拽旋转 · 滚轮缩放 · 右键平移</span> : null}
            </div>
          ) : (
            <Empty
              icon="cube"
              title="还没有可预览的模型"
              description="把 .glb/.gltf/.obj 放进 data/media/renders（装 Blender 后可用 bpy.ops.export_scene.gltf 导出），或点「上传模型」做本地预览。"
            />
          )}
          <div className="tiny muted">
            three.js 按需动态加载（不进首屏包）；支持旋转 / 缩放 / 重置视角，预览失败时回退「下载查看」。
          </div>
        </div>
        </Card>
      </div>

      {/* ------------------------------------------------ 历史渲染 */}
      <Card
        className="s3d-history-card"
        title={
          <>
            <Icon name="refresh" size={14} /> 最近渲染
          </>
        }
        extra={
          <div className="s3d-tools">
            {historySelectMode && historySelected.length ? (
              <Button
                size="sm"
                icon="image"
                onClick={referenceHistorySelected}
                title="用选中任务的结果作为参考图；多张时复制全部 URL 并打开第一张"
              >
                作为参考图（{historySelected.length}）
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              icon={historySelectMode ? 'check' : 'plus'}
              title={historySelectMode ? '退出批量选择' : '批量选择有渲染结果的历史任务'}
              onClick={() => {
                setHistorySelectMode((value) => !value);
                setHistorySelected([]);
              }}
            >
              {historySelectMode ? '退出选择' : '批量选择'}
            </Button>
            <span className="tiny muted">{jobs.data?.length ?? 0} 条</span>
            <Button
              size="sm"
              variant="ghost"
              icon="refresh"
              loading={jobs.loading}
              title="刷新历史任务"
              onClick={() => setJobsNonce((value) => value + 1)}
            >
              刷新
            </Button>
          </div>
        }
      >
        {jobs.data?.length ? (
          <div className="s3d-history">
            {jobs.data.map((job) => {
              const output = job.outputs[0];
              const engineName = paramOf<string>(job, 'engine') ?? 'EEVEE';
              const sampleCount = paramOf<number>(job, 'samples');
              return (
                <div
                  key={job.id}
                  className={`job-row s3d-job ${historySelectMode ? 's3d-job-select' : ''}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    if (historySelectMode) toggleHistorySelect(job.id);
                    else void loadJobDetail(job.id);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      if (historySelectMode) toggleHistorySelect(job.id);
                      else void loadJobDetail(job.id);
                    }
                  }}
                  title={historySelectMode ? '点击选择/取消选择这条结果' : '点击回看这次渲染'}
                >
                  {historySelectMode ? (
                    <input
                      type="checkbox"
                      className="s3d-history-check"
                      checked={historySelected.includes(job.id)}
                      disabled={!output}
                      aria-label="选择这条渲染结果"
                      onClick={(event) => event.stopPropagation()}
                      onChange={() => toggleHistorySelect(job.id)}
                    />
                  ) : null}
                  {output ? (
                    <img className="job-thumb" src={output.url} alt={job.prompt.slice(0, 24)} />
                  ) : (
                    <div className="job-thumb s3d-job-empty">
                      <Icon name={job.status === 'failed' ? 'close' : 'cube'} size={16} />
                    </div>
                  )}
                  <div className="s3d-job-main">
                    <div className="s3d-job-prompt" title={job.prompt}>
                      {job.prompt || '未命名渲染'}
                    </div>
                    <div className="row wrap tiny muted" style={{ gap: 8 }}>
                      <span>{formatRelative(job.createdAt)}</span>
                      <span>
                        {String(engineName)} · {typeof sampleCount === 'number' ? `${sampleCount} 采样` : '默认采样'}
                      </span>
                      {job.demo ? <Chip tone="warn">演示</Chip> : null}
                      {job.hasScript ? <Chip tone="accent">含脚本</Chip> : null}
                    </div>
                  </div>
                  <div className="s3d-job-actions" onClick={(event) => event.stopPropagation()}>
                    <Chip tone={jobTone(job.status)} icon={jobIcon(job.status)}>
                      {STATUS_LABEL[job.status]}
                    </Chip>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="copy"
                      title={job.hasScript ? '复制这条任务的 bpy 脚本' : '这条任务没有保存脚本'}
                      aria-label="复制脚本"
                      loading={copyingScriptId === job.id}
                      disabled={!job.hasScript || copyingScriptId !== null}
                      onClick={(event) => {
                        event.stopPropagation();
                        void copyJobScript(job);
                      }}
                    />
                    {output ? (
                      <a
                        className="btn btn-sm btn-ghost"
                        href={output.url}
                        download
                        title="下载渲染图"
                        aria-label="下载渲染"
                        onClick={(event) => event.stopPropagation()}
                      >
                        <Icon name="download" size={14} />
                      </a>
                    ) : null}
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="refresh"
                      loading={rerunLoadingId === job.id}
                      disabled={!job.hasScript || rendering || rerunLoadingId !== null}
                      title={job.hasScript ? '用这条任务保存的脚本重新渲染一次' : '这条任务没有保存脚本，无法重跑'}
                      onClick={(event) => {
                        event.stopPropagation();
                        void rerunJob(job);
                      }}
                    >
                      重跑脚本
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : jobs.loading ? (
          <div className="row">
            <span className="spinner" />
            <span className="tiny muted">正在读取历史任务…</span>
          </div>
        ) : (
          <Empty
            icon="cube"
            title="还没有渲染记录"
            description="生成脚本并点击「开始渲染」，任务会自动出现在这里；演示模式也会留下记录。"
          />
        )}
      </Card>

      {/* ------------------------------------------------ 批量渲染队列 */}
      <Modal
        open={batchOpen}
        title="批量渲染 · 队列"
        onClose={() => setBatchOpen(false)}
        width={760}
        footer={
          <>
            <Button variant="ghost" onClick={() => setBatchOpen(false)}>
              关闭
            </Button>
            {batch && !batchFinished ? (
              <Button icon="stop" onClick={() => void cancelBatch()}>
                取消后续
              </Button>
            ) : null}
            {batchFinished ? (
              <Button
                variant="primary"
                icon="check"
                onClick={() => {
                  setBatchOpen(false);
                  setBatchSelected([]);
                }}
              >
                全部完成
              </Button>
            ) : null}
          </>
        }
      >
        {batch ? (
          <div className="stack">
            <div className="s3d-batch-summary">
              <Chip tone={batch.demo ? 'warn' : 'ok'}>{batch.demo ? '演示模式' : '真实渲染'}</Chip>
              <span className="tiny muted mono">{batch.batchId}</span>
              <span className="spacer" />
              <span className="tiny muted">
                {batch.jobs.filter((job) => ['succeeded', 'failed', 'canceled'].includes(job.status)).length}/{batch.jobs.length} 完成
              </span>
              {batchFinished ? (
                <Chip tone={batch.jobs.some((job) => job.status === 'failed') ? 'warn' : 'ok'} icon="check">
                  成功 {batch.jobs.filter((job) => job.status === 'succeeded').length} / 失败{' '}
                  {batch.jobs.filter((job) => job.status === 'failed').length}
                  {batch.jobs.some((job) => job.status === 'canceled')
                    ? ` / 取消 ${batch.jobs.filter((job) => job.status === 'canceled').length}`
                    : ''}
                </Chip>
              ) : (
                <Chip tone="accent">执行中…</Chip>
              )}
            </div>
            <div className="s3d-batch-list">
              {batch.jobs.map((job, index) => (
                <div key={job.jobId} className="s3d-batch-row">
                  {job.outputUrl ? (
                    <input
                      type="checkbox"
                      className="s3d-history-check"
                      checked={batchSelected.includes(job.jobId)}
                      aria-label="选择作为参考图"
                      onChange={() => toggleBatchSelect(job.jobId)}
                    />
                  ) : (
                    <span className="s3d-batch-index">{index + 1}</span>
                  )}
                  {job.outputUrl ? (
                    <img className="job-thumb" src={job.outputUrl} alt={`批量结果 ${index + 1}`} />
                  ) : (
                    <div className="job-thumb s3d-job-empty">
                      <Icon name={job.status === 'failed' ? 'close' : 'cube'} size={15} />
                    </div>
                  )}
                  <div className="s3d-batch-main">
                    <div className="s3d-job-prompt" title={job.prompt}>
                      {job.prompt}
                    </div>
                    <div className="tiny muted">
                      {job.error ?? (job.status === 'succeeded' ? '渲染完成，可勾选作为参考图' : '排队 / 渲染中…')}
                    </div>
                  </div>
                  <Chip tone={jobTone(job.status)} icon={jobIcon(job.status)}>
                    {STATUS_LABEL[job.status]}
                  </Chip>
                </div>
              ))}
            </div>
            <div className="s3d-batch-actions">
              {batchSelected.length ? (
                <Button size="sm" icon="image" onClick={referenceBatchSelected} title="多选时复制全部参考图 URL 并打开第一张">
                  作为参考图（{batchSelected.length}）
                </Button>
              ) : null}
              <span className="spacer" />
              <span className="tiny muted">顺序执行；演示模式也会写入历史，可取消剩余任务。</span>
              <Button
                size="sm"
                variant="ghost"
                icon="refresh"
                onClick={() => {
                  setBatch(null);
                  setBatchSelected([]);
                }}
              >
                重新填写
              </Button>
            </div>
          </div>
        ) : (
          <div className="stack">
            <Field
              label="批量场景描述（每行一个，最多 8 条）"
              hint="共用当前脚本 / 模板、引擎、分辨率与采样；顺序执行，单条失败不会中断后续。"
            >
              <textarea
                className="textarea s3d-batch-input"
                rows={8}
                value={batchInput}
                onChange={(event) => setBatchInput(event.target.value)}
                placeholder={'例如：\n蓝色玻璃星环悬浮在深空\n黏土质感的粉色星环\n霓虹夜景中的金属圆环'}
              />
            </Field>
            <div className="tiny muted">
              将提交{' '}
              {Math.min(
                8,
                batchInput
                  .split(/\r?\n/)
                  .map((line) => line.trim())
                  .filter(Boolean).length,
              )}{' '}
              个任务 · {engine} · {resolution}×{resolution} · {clampSamples(samplesText)} 采样 ·{' '}
              {scriptTouched ? '使用当前脚本' : `模板：${activeTemplate?.name ?? '内置'}`}
            </div>
            <div className="s3d-actions">
              <Button
                variant="primary"
                icon="play"
                loading={batchSubmitting}
                disabled={!batchInput.trim()}
                onClick={() => void submitBatch()}
              >
                开始批量渲染
              </Button>
              <span className="tiny muted">最多 8 条；提交后可在队列里看进度、取消剩余、勾选结果作为参考图。</span>
            </div>
          </div>
        )}

        <div className="s3d-batch-history">
          <div className="s3d-batch-history-head">
            <span className="s3d-field-label">最近批次（内存保留 10 批）</span>
            <span className="spacer" />
            <Button size="sm" variant="ghost" icon="refresh" title="刷新批次历史" onClick={() => void loadBatchHistory()}>
              刷新
            </Button>
          </div>
          {batchHistory.length ? (
            <div className="s3d-batch-history-list">
              {batchHistory.map((entry) => {
                const finishedCount = entry.jobs.filter((job) => ['succeeded', 'failed', 'canceled'].includes(job.status)).length;
                const succeededCount = entry.jobs.filter((job) => job.status === 'succeeded').length;
                const running = entry.jobs.some((job) => job.status === 'queued' || job.status === 'running');
                return (
                  <div key={entry.batchId} className={`s3d-batch-history-row ${batch?.batchId === entry.batchId ? 'active' : ''}`}>
                    <div className="s3d-batch-history-main">
                      <span className="mono tiny">{entry.batchId.slice(-8)}</span>
                      <span className="tiny muted">
                        {formatRelative(entry.createdAt)} · {entry.demo ? '演示' : '真实'} · 成功 {succeededCount}/{entry.jobs.length}（完成{' '}
                        {finishedCount}）
                      </span>
                    </div>
                    <div className="s3d-batch-history-actions">
                      <Button size="sm" variant="ghost" title="查看这批任务的队列" onClick={() => viewBatchHistory(entry)}>
                        查看
                      </Button>
                      {running ? (
                        <Button size="sm" variant="ghost" title="取消这批剩余的排队任务" onClick={() => void cancelBatchById(entry.batchId)}>
                          取消
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="trash"
                        title="从历史列表删除（服务端另有 2 小时 TTL 自动清理）"
                        aria-label="删除批次历史"
                        onClick={() => void deleteBatchHistory(entry.batchId)}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <span className="tiny muted">还没有批次记录；提交一次批量渲染后会出现在这里（服务重启后清空）。</span>
          )}
        </div>
      </Modal>

      {/* ------------------------------------------------ 保存脚本 */}
      <Modal
        open={saveOpen}
        title="保存 bpy 脚本"
        onClose={() => setSaveOpen(false)}
        width={560}
        footer={
          <>
            <Button variant="ghost" onClick={() => setSaveOpen(false)}>
              取消
            </Button>
            <Button variant="primary" icon="download" loading={saving} onClick={() => void confirmSave()}>
              保存到 data/scripts
            </Button>
          </>
        }
      >
        <div className="stack">
          <Field label="脚本名称" hint="会自动补 .py 后缀；同名时自动加序号，不会覆盖已有文件。">
            <input
              className="input"
              value={saveName}
              autoFocus
              onChange={(event) => setSaveName(event.target.value)}
              placeholder="例如：星环产品渲染"
            />
          </Field>
          <div className="tiny muted">
            共 {script.length} 字符
            {script.includes('{{OUTPUT}}') ? '，包含 {{OUTPUT}} 占位' : '，未包含 {{OUTPUT}} 占位（渲染时会自动兜底）'}。
            保存位置：<span className="mono">data/scripts/</span>
          </div>
        </div>
      </Modal>

      {/* ------------------------------------------------ 脚本库 */}
      <Modal
        open={libraryOpen}
        title="脚本库 · data/scripts"
        onClose={() => setLibraryOpen(false)}
        width={680}
        footer={
          <>
            <Button variant="ghost" icon="refresh" loading={libraryLoading} onClick={() => setLibraryNonce((value) => value + 1)}>
              刷新
            </Button>
            <Button onClick={() => setLibraryOpen(false)}>关闭</Button>
          </>
        }
      >
        <div className="stack">
          {libraryLoading && !library.length ? (
            <div className="row">
              <span className="spinner" />
              <span className="tiny muted">读取脚本目录…</span>
            </div>
          ) : library.length ? (
            <div className="s3d-library">
              {library.map((entry) => (
                <div key={entry.name} className="s3d-library-row">
                  <div className="s3d-library-main">
                    <div className="mono s3d-library-name" title={entry.name}>
                      {entry.name}
                    </div>
                    <div className="tiny muted">
                      {formatBytes(entry.size)} · {formatRelative(entry.updatedAt)}
                    </div>
                  </div>
                  <Button size="sm" icon="doc" onClick={() => void loadSavedScript(entry.name)}>
                    载入
                  </Button>
                </div>
              ))}
            </div>
          ) : (
            <Empty icon="folder" title="还没有保存的脚本" description="在右侧点「保存脚本」，会存到 data/scripts/*.py，之后可以在这里载入。" />
          )}
          <div className="tiny muted">脚本存在本机 data/scripts/，可以用编辑器继续修改；载入后仍可手改再渲染。</div>
        </div>
      </Modal>

      {/* 3D 打印：CAD → STL → 切片 */}
      <PrintPanel />
    </div>
  );
}
