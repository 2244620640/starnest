import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, del, get, post } from '../lib/api.ts';

const put = <T,>(path: string, json?: unknown) => api<T>(path, { method: 'PUT', json });
import { Button, Card, Chip, Empty, Field, Progress, Segmented, useAsync, useToast } from '../components/ui.tsx';
import { Icon } from '../components/icons.tsx';
import type { DeployBudget, DeployItem, DeployJob, DeployPlan, DeployScheme, DeployState, HardwareReport } from '../../shared/types.ts';
import '../styles/deploy.css';

/**
 * 部署与预算（#/deploy）
 *
 * 一句话：先给星巢划一条资源线（例：最多 12GB 显存），再从清单里挑要装的模型/工作流，
 * 页面会算「这套方案一共占多少、超没超线」，并能直接下载。
 */

const KIND_LABEL: Record<string, string> = {
  checkpoint: '底模',
  lora: 'LoRA',
  controlnet: 'ControlNet',
  upscale: '超分',
  vae: 'VAE',
  video: '视频',
  tts: '语音合成',
  asr: '语音识别 / 反推',
  llm: '本地大模型',
  workflow: '工作流',
};

const KIND_ORDER = ['workflow', 'checkpoint', 'lora', 'controlnet', 'upscale', 'tts', 'asr', 'video', 'vae', 'llm'];

/** 显存数据来源的中文说明 */
const VRAM_SOURCE_LABEL: Record<string, string> = {
  'nvidia-smi': 'nvidia-smi（实时）',
  'rocm-smi': 'rocm-smi（实时）',
  'amd-smi': 'amd-smi（实时）',
  comfyui: 'ComfyUI（实时）',
  wmi: '注册表（总量）',
  unknown: '未识别',
};

function fmtGb(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return `${value} GB`;
}

function fmtMb(value: number): string {
  if (value <= 0) return '—';
  if (value >= 1024) return `${(value / 1024).toFixed(1)} GB`;
  return `${Math.round(value)} MB`;
}

export default function DeployPage(_props: { params: URLSearchParams }) {
  const { push } = useToast();
  const state = useAsync(() => get<DeployState>('/api/deploy/state'), []);
  const [draft, setDraft] = useState<DeployBudget | null>(null);
  const [plan, setPlan] = useState<DeployPlan | null>(null);
  const [items, setItems] = useState<DeployItem[]>([]);
  const [jobs, setJobs] = useState<DeployJob[]>([]);
  const [saving, setSaving] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [savedSelection, setSavedSelection] = useState<Set<string>>(new Set());
  const [savingScheme, setSavingScheme] = useState(false);
  const [downloadConcurrency, setDownloadConcurrency] = useState(2);
  const [schemeList, setSchemeList] = useState<DeployScheme[]>([]);
  const [activeSchemeId, setActiveSchemeId] = useState<string | null>(null);
  const [namingOpen, setNamingOpen] = useState(false);
  const [schemeName, setSchemeName] = useState('');
  const timerRef = useRef<number | null>(null);

  const hardware: HardwareReport | undefined = state.data?.hardware;
  const budget = draft ?? state.data?.budget ?? null;
  const effectivePlan = plan ?? state.data?.plan ?? null;
  const effectiveItems = items.length ? items : (state.data?.items ?? []);

  useEffect(() => {
    if (!state.data) return;
    setDraft((prev) => prev ?? state.data!.budget);
    setJobs(state.data.jobs ?? []);
    const ids = new Set(state.data.plan.selectedIds);
    setSelection((prev) => (prev.size ? prev : ids));
    setSavedSelection((prev) => (prev.size ? prev : ids));
    setSchemeList(state.data.schemes?.list ?? []);
    void get<{ concurrency: number }>('/api/deploy/downloads/config')
      .then((data) => setDownloadConcurrency(data.concurrency))
      .catch(() => undefined);
    setActiveSchemeId(state.data.schemes?.activeId ?? null);
  }, [state.data]);

  /* 任务轮询：有 running/queued 时每 1.5 秒刷新 */
  useEffect(() => {
    const active = jobs.some((job) => job.status === 'running' || job.status === 'queued');
    if (!active) return;
    const timer = window.setTimeout(async () => {
      try {
        const data = await get<DeployState>('/api/deploy/state');
        setJobs(data.jobs);
        setItems(data.items);
        setPlan(data.plan);
      } catch {
        /* 忽略单次失败 */
      }
    }, 1500);
    timerRef.current = timer;
    return () => window.clearTimeout(timer);
  }, [jobs]);

  /** 拖动预算滑杆 → 只预览方案，不落库 */
  const preview = useCallback(
    async (next: DeployBudget) => {
      setPreviewing(true);
      try {
        const res = await post<{ plan: DeployPlan; items: DeployItem[]; budget: DeployBudget }>('/api/deploy/plan', {
          vramGb: next.vramGb,
          ramGb: next.ramGb,
          concurrentEngines: next.concurrentEngines,
        });
        setPlan(res.plan);
        setItems(res.items);
      } catch {
        /* 预览失败不打扰用户 */
      } finally {
        setPreviewing(false);
      }
    },
    [],
  );

  const changeBudget = (patch: Partial<DeployBudget>) => {
    if (!budget) return;
    const next = { ...budget, ...patch };
    setDraft(next);
    void preview(next);
  };

  /* ---------------- 自由组合：勾选 → 实时预览 → 保存 */

  const previewTimerRef = useRef<number | null>(null);

  /** 把后端返回的 state 灌进本地（预算、方案、清单、任务、勾选） */
  const applyState = useCallback((next: DeployState) => {
    setDraft(next.budget);
    setPlan(next.plan);
    setItems(next.items);
    setJobs(next.jobs ?? []);
    const ids = new Set(next.plan.selectedIds);
    setSelection(ids);
    setSavedSelection(new Set(ids));
    setSchemeList(next.schemes?.list ?? []);
    setActiveSchemeId(next.schemes?.activeId ?? null);
  }, []);

  const previewScheme = useCallback((ids: string[]) => {
    if (previewTimerRef.current) window.clearTimeout(previewTimerRef.current);
    previewTimerRef.current = window.setTimeout(async () => {
      try {
        const res = await post<{ plan: DeployPlan; items: DeployItem[]; unknownIds?: string[] }>(
          '/api/deploy/scheme/preview',
          { selectedIds: ids },
        );
        setPlan(res.plan);
        setItems(res.items);
      } catch {
        /* 预览失败保留上一次结果，不打断操作 */
      }
    }, 220);
  }, []);

  const toggleItem = (id: string) => {
    const next = new Set(selection);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelection(next);
    previewScheme([...next]);
  };

  const saveScheme = async () => {
    setSavingScheme(true);
    try {
      const res = await put<{ scheme: DeployScheme; state: DeployState }>('/api/deploy/scheme', {
        selectedIds: [...selection],
      });
      setSavedSelection(new Set(selection));
      setPlan(res.state.plan);
      setItems(res.state.items);
      push('ok', `方案已保存：${res.state.plan.selectedIds.length} 项（含自动补齐 ${res.state.plan.autoAddedIds.length} 项）`);
    } catch (err) {
      push('err', `保存失败：${(err as Error).message}`);
    } finally {
      setSavingScheme(false);
    }
  };

  const adoptRecommended = async () => {
    setSavingScheme(true);
    try {
      const res = await post<{ state: DeployState }>('/api/deploy/scheme/auto', {});
      applyState(res.state);
      push('ok', `已套用系统推荐：${res.state.plan.selectedIds.length} 项`);
    } catch (err) {
      push('err', `套用失败：${(err as Error).message}`);
    } finally {
      setSavingScheme(false);
    }
  };

  /** 切换到某套方案（'auto' = 系统推荐） */
  const switchScheme = async (id: string) => {
    setSavingScheme(true);
    try {
      const res = await post<{ state: DeployState }>(`/api/deploy/schemes/${encodeURIComponent(id)}/activate`, {});
      applyState(res.state);
      push('info', id === 'auto' ? '已切回系统推荐' : '已切换方案');
    } catch (err) {
      push('err', `切换失败：${(err as Error).message}`);
    } finally {
      setSavingScheme(false);
    }
  };

  /** 另存为新方案 */
  const saveAsNewScheme = async () => {
    const name = schemeName.trim();
    if (!name) {
      push('err', '先给方案起个名字');
      return;
    }
    setSavingScheme(true);
    try {
      const res = await put<{ state: DeployState }>('/api/deploy/schemes', { name, selectedIds: [...selection] });
      applyState(res.state);
      setNamingOpen(false);
      setSchemeName('');
      push('ok', `已另存为「${name}」`);
    } catch (err) {
      push('err', `另存失败：${(err as Error).message}`);
    } finally {
      setSavingScheme(false);
    }
  };

  /** 重命名当前方案 */
  const renameActiveScheme = async () => {
    const name = schemeName.trim();
    if (!activeSchemeId || !name) return;
    setSavingScheme(true);
    try {
      const res = await api<{ state: DeployState }>(`/api/deploy/schemes/${encodeURIComponent(activeSchemeId)}`, {
        method: 'PATCH',
        json: { name },
      });
      applyState(res.state);
      setNamingOpen(false);
      setSchemeName('');
      push('ok', `已重命名为「${name}」`);
    } catch (err) {
      push('err', `重命名失败：${(err as Error).message}`);
    } finally {
      setSavingScheme(false);
    }
  };

  /** 删除当前方案 */
  const deleteActiveScheme = async () => {
    if (!activeSchemeId) return;
    setSavingScheme(true);
    try {
      const res = await del<{ state: DeployState }>(`/api/deploy/schemes/${encodeURIComponent(activeSchemeId)}`);
      applyState(res.state);
      push('info', '方案已删除');
    } catch (err) {
      push('err', `删除失败：${(err as Error).message}`);
    } finally {
      setSavingScheme(false);
    }
  };

  const saveBudget = async () => {
    if (!budget) return;
    setSaving(true);
    try {
      const res = await put<{ budget: DeployBudget; plan: DeployPlan }>('/api/deploy/budget', {
        vramGb: budget.vramGb,
        ramGb: budget.ramGb,
        concurrentEngines: budget.concurrentEngines,
      });
      setDraft(res.budget);
      setPlan(res.plan);
      push('ok', `预算已保存：星巢最多用 ${res.budget.vramGb}GB 显存 / ${res.budget.ramGb}GB 内存`);
      await state.reload();
    } catch (err) {
      push('err', `保存失败：${(err as Error).message}`);
    } finally {
      setSaving(false);
    }
  };

  const redetect = async () => {
    setDetecting(true);
    try {
      const res = await post<{ hardware: HardwareReport; suggestion: { budget: DeployBudget; reason: string } }>(
        '/api/deploy/detect',
        {},
      );
      setDraft(res.suggestion.budget);
      void preview(res.suggestion.budget);
      push('info', res.suggestion.reason);
      await state.reload();
    } catch (err) {
      push('err', `探测失败：${(err as Error).message}`);
    } finally {
      setDetecting(false);
    }
  };

  const applySuggestion = async () => {
    setDetecting(true);
    try {
      const res = await post<{ suggestion: { budget: DeployBudget; reason: string } }>('/api/deploy/detect', {});
      const next = res.suggestion.budget;
      setDraft(next);
      const saved = await put<{ budget: DeployBudget; plan: DeployPlan }>('/api/deploy/budget', {
        vramGb: next.vramGb,
        ramGb: next.ramGb,
        concurrentEngines: next.concurrentEngines,
      });
      setPlan(saved.plan);
      push('ok', `已按硬件套用：${saved.budget.vramGb}GB 显存 / ${saved.budget.ramGb}GB 内存`);
      await state.reload();
    } catch (err) {
      push('err', `套用失败：${(err as Error).message}`);
    } finally {
      setDetecting(false);
    }
  };

  const download = async (item: DeployItem) => {
    try {
      const job = await post<DeployJob>('/api/deploy/download', { id: item.id });
      setJobs((prev) => [job, ...prev.filter((entry) => entry.id !== job.id)]);
      push('info', `开始下载：${item.name}（${fmtMb(item.sizeMb)}）`);
    } catch (err) {
      push('err', `下载失败：${(err as Error).message}`);
    }
  };

  const changeConcurrency = async (value: number) => {
    setDownloadConcurrency(value);
    try {
      await put('/api/deploy/downloads/config', { concurrency: value });
      push('info', `并发上限已设为 ${value}`);
    } catch (err) {
      push('err', `设置失败：${(err as Error).message}`);
    }
  };

  const retryJob = async (job: DeployJob) => {
    try {
      const next = await post<DeployJob>(`/api/deploy/jobs/${encodeURIComponent(job.id)}/retry`, {});
      setJobs((prev) => [next, ...prev.filter((entry) => entry.id !== next.id)]);
      push('info', `已重新开始：${next.name}`);
    } catch (err) {
      push('err', `重试失败：${(err as Error).message}`);
    }
  };

  const cancel = async (job: DeployJob) => {
    try {
      await post(`/api/deploy/jobs/${encodeURIComponent(job.id)}/cancel`, {});
      push('info', '已取消');
      const data = await get<DeployState>('/api/deploy/state');
      setJobs(data.jobs);
    } catch (err) {
      push('err', `取消失败：${(err as Error).message}`);
    }
  };

  const clearJobs = async () => {
    try {
      await del('/api/deploy/jobs');
      const data = await get<DeployState>('/api/deploy/state');
      setJobs(data.jobs);
      push('ok', '已清理结束的任务');
    } catch (err) {
      push('err', `清理失败：${(err as Error).message}`);
    }
  };

  const grouped = useMemo(() => {
    const map = new Map<string, DeployItem[]>();
    for (const item of effectiveItems) {
      const list = map.get(item.kind) ?? [];
      list.push(item);
      map.set(item.kind, list);
    }
    return KIND_ORDER.filter((kind) => map.has(kind)).map((kind) => ({ kind, list: map.get(kind)! }));
  }, [effectiveItems]);

  const selectionDirty = useMemo(() => {
    if (selection.size !== savedSelection.size) return true;
    for (const id of selection) if (!savedSelection.has(id)) return true;
    return false;
  }, [selection, savedSelection]);

  /** 排队位次：按 startedAt 升序排在 queued 任务里第几个 */
  const queuePosition = (jobId: string) => {
    const queued = jobs.filter((job) => job.status === 'queued').sort((a, b) => a.startedAt - b.startedAt);
    const index = queued.findIndex((job) => job.id === jobId);
    return index >= 0 ? index + 1 : 0;
  };

  const usedPct = effectivePlan ? Math.min(100, Math.round((effectivePlan.totalVramGb / Math.max(1, effectivePlan.budget.vramGb)) * 100)) : 0;
  const installedCount = effectiveItems.filter((item) => item.installed).length;

  return (
    <div className="page deploy-page">
      <header className="row between wrap" style={{ alignItems: 'flex-end' }}>
        <div>
          <h1 style={{ fontSize: 22, fontWeight: 600, letterSpacing: '-0.02em' }}>部署与预算</h1>
          <div className="tiny muted" style={{ marginTop: 2 }}>
            先给星巢划一条资源线，再挑要装的东西 —— 页面会算这套方案一共占多少、超没超
          </div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          {state.data?.catalog ? (
            <Chip tone={state.data.catalog.warnings.length ? 'warn' : 'default'}>
              清单：{state.data.catalog.source === 'file' ? 'JSON 数据源' : '内置'} · {state.data.catalog.count} 项
              {state.data.catalog.warnings.length ? ` · ${state.data.catalog.warnings.length} 条告警` : ''}
            </Chip>
          ) : null}
          <Button icon="refresh" loading={detecting} onClick={() => void redetect()}>
            重新探测硬件
          </Button>
          <Button variant="primary" icon="spark" loading={detecting} onClick={() => void applySuggestion()}>
            按硬件推荐
          </Button>
        </div>
      </header>

      {/* 硬件 */}
      <Card
        title={<><Icon name="cpu" size={15} /> 本机硬件</>}
        extra={
          <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            {state.data?.device ? (
              <span title={state.data.device.reason}>
                <Chip tone="ok">平台：{state.data.device.label}</Chip>
              </span>
            ) : null}
            {hardware ? (
              <Chip tone={hardware.vramTotalGb ? 'ok' : 'warn'}>
                {hardware.vramTotalGb ? '已探测到显卡' : '未探测到显卡'}
              </Chip>
            ) : null}
          </div>
        }
      >
        {hardware ? (
          <div className="deploy-hw">
            <div className="deploy-hw-item deploy-hw-wide">
              <span className="tiny muted">系统</span>
              <strong>
                {hardware.osLabel || hardware.platform}
                {hardware.hostName ? <span className="tiny muted"> · {hardware.hostName}</span> : null}
              </strong>
            </div>
            <div className="deploy-hw-item deploy-hw-wide">
              <span className="tiny muted">处理器</span>
              <strong>
                {hardware.cpuModel}
                {hardware.cpuCores ? (
                  <span className="tiny muted">
                    {' '}
                    · {hardware.cpuCores} 核 {hardware.cpuThreads} 线程
                  </span>
                ) : null}
              </strong>
            </div>
            <div className="deploy-hw-item deploy-hw-wide">
              <span className="tiny muted">显卡</span>
              <strong>
                {hardware.gpus?.length
                  ? hardware.gpus
                      .map((gpu) => `${gpu.name}${gpu.vramGb ? ` ${gpu.vramGb}GB` : ''}`)
                      .join('  +  ')
                  : (hardware.gpuName ?? '未识别到显卡')}
              </strong>
            </div>
            <div className="deploy-hw-item">
              <span className="tiny muted">显存</span>
              <strong>
                {fmtGb(hardware.vramTotalGb)}
                {hardware.vramFreeGb !== null ? (
                  <span className="tiny muted"> · 空闲 {hardware.vramFreeGb}GB</span>
                ) : (
                  <span className="tiny muted"> · 空闲需引擎启动后可见</span>
                )}
              </strong>
              <span className="tiny muted">
                来源：{VRAM_SOURCE_LABEL[hardware.vramSource] ?? hardware.vramSource}
              </span>
            </div>
            <div className="deploy-hw-item">
              <span className="tiny muted">内存</span>
              <strong>
                {fmtGb(hardware.ramTotalGb)}
                <span className="tiny muted"> · 空闲 {hardware.ramFreeGb}GB</span>
              </strong>
            </div>
            <div className="deploy-hw-item">
              <span className="tiny muted">数据盘剩余</span>
              <strong>{fmtGb(hardware.diskFreeGb)}</strong>
            </div>
            <div className="deploy-hw-item">
              <span className="tiny muted">下载器</span>
              <strong>{hardware.aria2c ? 'aria2c（多线程）' : '内置 fetch'}</strong>
            </div>
            <div className="deploy-hw-item">
              <span className="tiny muted">平台 / 后端</span>
              <strong>
                {hardware.platform}
                <span className="tiny muted"> · {hardware.nodeVersion}</span>
              </strong>
              {hardware.uptimeMinutes ? (
                <span className="tiny muted">
                  已开机 {Math.floor(hardware.uptimeMinutes / 60)} 小时 {hardware.uptimeMinutes % 60} 分
                </span>
              ) : null}
            </div>
            <div className="deploy-hw-item deploy-hw-path">
              <span className="tiny muted">模型目录</span>
              <code className="mono tiny">{hardware.modelRoot}</code>
            </div>
          </div>
        ) : (
          <Empty title="正在探测…" description="读取系统、CPU、显卡（不依赖 ComfyUI）" />
        )}
      </Card>

      {/* 预算 */}
      <Card
        title={<><Icon name="gear" size={15} /> 资源预算（星巢最多能占多少）</>}
        extra={effectivePlan ? <Chip tone={effectivePlan.overBudget ? 'warn' : 'ok'}>已选 {effectivePlan.selectedIds.length} 项</Chip> : null}
      >
        {budget ? (
          <div className="deploy-budget">
            <div className="deploy-budget-row">
              <Field label="显存上限" hint={`限制星巢所有引擎加起来最多用多少显存（当前 ${budget.vramGb}GB）`}>
                <div className="deploy-slider">
                  <input
                    type="range"
                    min={2}
                    max={hardware?.vramTotalGb ?? 48}
                    step={1}
                    value={budget.vramGb}
                    onChange={(event) => changeBudget({ vramGb: Number(event.target.value) })}
                  />
                  <input
                    className="input mono"
                    type="number"
                    min={2}
                    max={512}
                    value={budget.vramGb}
                    onChange={(event) => changeBudget({ vramGb: Number(event.target.value) || 2 })}
                  />
                  <span className="tiny muted">GB</span>
                </div>
              </Field>
              <Field label="内存上限" hint={`系统内存也要留够；建议不超过物理内存的 55%（当前 ${budget.ramGb}GB）`}>
                <div className="deploy-slider">
                  <input
                    type="range"
                    min={2}
                    max={hardware?.ramTotalGb ?? 64}
                    step={1}
                    value={budget.ramGb}
                    onChange={(event) => changeBudget({ ramGb: Number(event.target.value) })}
                  />
                  <input
                    className="input mono"
                    type="number"
                    min={2}
                    max={512}
                    value={budget.ramGb}
                    onChange={(event) => changeBudget({ ramGb: Number(event.target.value) || 2 })}
                  />
                  <span className="tiny muted">GB</span>
                </div>
              </Field>
            </div>
            <div className="deploy-budget-row">
              <Field label="常驻重引擎数" hint="1 = 最稳（出图时不开大模型）；显存 24GB 以上可以 2">
                <Segmented
                  value={String(budget.concurrentEngines)}
                  options={[
                    { value: '1', label: '1 个（推荐）' },
                    { value: '2', label: '2 个' },
                    { value: '3', label: '3 个（吃紧）' },
                  ]}
                  onChange={(value) => changeBudget({ concurrentEngines: Number(value) })}
                />
              </Field>
              <Field label="快捷档位" hint="点一下直接套常用组合">
                <div className="row" style={{ gap: 6 }}>
                  <Button
                    size="sm"
                    variant={budget.profile === 'light' ? 'primary' : 'ghost'}
                    onClick={() => changeBudget({ vramGb: 8, ramGb: 12, profile: 'light', concurrentEngines: 1 })}
                  >
                    轻量 8G
                  </Button>
                  <Button
                    size="sm"
                    variant={budget.profile === 'balanced' ? 'primary' : 'ghost'}
                    onClick={() => changeBudget({ vramGb: 12, ramGb: 16, profile: 'balanced', concurrentEngines: 1 })}
                  >
                    均衡 12G
                  </Button>
                  <Button
                    size="sm"
                    variant={budget.profile === 'max' ? 'primary' : 'ghost'}
                    onClick={() => changeBudget({ vramGb: 24, ramGb: 24, profile: 'max', concurrentEngines: 2 })}
                  >
                    满载 24G
                  </Button>
                </div>
              </Field>
            </div>
            <div className="row" style={{ justifyContent: 'space-between', marginTop: 4 }}>
              <span className="tiny muted">
                {previewing ? '正在计算方案…' : `已安装 ${installedCount} 项 · 选中 ${effectivePlan?.selectedIds.length ?? 0} 项`}
              </span>
              <Button variant="primary" icon="check" loading={saving} onClick={() => void saveBudget()}>
                保存预算
              </Button>
            </div>
          </div>
        ) : (
          <Empty title="读取预算中…" />
        )}
      </Card>

      {/* 方案 */}
      {effectivePlan ? (
        <Card
          title={
            <>
              <Icon name="check" size={15} /> 当前方案
              <span className="tiny muted" style={{ marginLeft: 6 }}>
                {effectivePlan.mode === 'scheme' ? '（你自选 · 可勾选清单自由组合）' : '（系统推荐 · 勾选任意项即转为自选）'}
              </span>
            </>
          }
          extra={
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              <select
                className="input deploy-scheme-select"
                value={activeSchemeId ?? 'auto'}
                disabled={savingScheme}
                onChange={(event) => void switchScheme(event.target.value)}
                title="切换已保存的方案；「系统推荐」= 按优先级自动挑"
              >
                <option value="auto">系统推荐（自动）</option>
                {schemeList.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}（{item.selectedIds.length}）
                  </option>
                ))}
              </select>
              <Chip tone={effectivePlan.errors.length || effectivePlan.overBudget ? 'warn' : 'ok'}>
                {effectivePlan.errors.length
                  ? `${effectivePlan.errors.length} 处冲突`
                  : effectivePlan.overBudget
                    ? '超预算'
                    : '预算内'}
              </Chip>
              <Button
                size="sm"
                variant="primary"
                icon="check"
                loading={savingScheme}
                disabled={!selectionDirty}
                onClick={() => void saveScheme()}
              >
                保存
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon="spark"
                onClick={() => {
                  setNamingOpen((prev) => !prev);
                  setSchemeName(activeSchemeId ? (schemeList.find((item) => item.id === activeSchemeId)?.name ?? '') : '');
                }}
              >
                另存 / 重命名
              </Button>
              {activeSchemeId ? (
                <Button size="sm" variant="ghost" icon="trash" onClick={() => void deleteActiveScheme()}>
                  删除
                </Button>
              ) : null}
              <Button size="sm" variant="ghost" icon="spark" onClick={() => void adoptRecommended()}>
                一键推荐
              </Button>
            </div>
          }
        >
          <div className="deploy-plan">
            {namingOpen ? (
              <div className="deploy-scheme-naming">
                <input
                  className="input"
                  value={schemeName}
                  placeholder="方案名，例如「图像精简」「视觉+语音」"
                  onChange={(event) => setSchemeName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      void saveAsNewScheme();
                    }
                  }}
                />
                <Button size="sm" icon="check" loading={savingScheme} onClick={() => void saveAsNewScheme()}>
                  另存为新方案
                </Button>
                {activeSchemeId ? (
                  <Button size="sm" variant="ghost" onClick={() => void renameActiveScheme()}>
                    重命名为当前
                  </Button>
                ) : null}
                <Button size="sm" variant="ghost" onClick={() => setNamingOpen(false)}>
                  取消
                </Button>
              </div>
            ) : null}
            <div className="deploy-plan-bar">
              <div className="row between tiny">
                <span>
                  显存 <strong>{effectivePlan.totalVramGb}</strong> / {effectivePlan.budget.vramGb} GB
                </span>
                <span className="muted">剩余 {effectivePlan.remainingVramGb} GB</span>
              </div>
              <Progress value={usedPct} />
            </div>
            <div className="deploy-plan-stats">
              <div>
                <span className="tiny muted">内存合计</span>
                <strong>{effectivePlan.totalRamGb} GB</strong>
              </div>
              <div>
                <span className="tiny muted">待下载体积</span>
                <strong>{fmtMb(effectivePlan.totalSizeMb)}</strong>
              </div>
              <div>
                <span className="tiny muted">磁盘（需 / 剩余）</span>
                <strong
                  className={
                    effectivePlan.hardware.diskFreeGb !== null &&
                    effectivePlan.totalSizeMb / 1024 > effectivePlan.hardware.diskFreeGb * 0.9
                      ? 'deploy-disk-tight'
                      : ''
                  }
                >
                  {(effectivePlan.totalSizeMb / 1024).toFixed(1)} / {fmtGb(effectivePlan.hardware.diskFreeGb)}
                </strong>
              </div>
              <div>
                <span className="tiny muted">已选 / 自动补齐</span>
                <strong>
                  {effectivePlan.selectedIds.length} / {effectivePlan.autoAddedIds.length}
                </strong>
              </div>
            </div>
            {effectivePlan.errors.length ? (
              <ul className="deploy-errors">
                {effectivePlan.errors.map((error) => (
                  <li key={error}>{error}</li>
                ))}
              </ul>
            ) : null}
            {effectivePlan.warnings.length ? (
              <ul className="deploy-warnings">
                {effectivePlan.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            ) : null}
            {effectivePlan.notes.length ? (
              <ul className="deploy-notes">
                {effectivePlan.notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            ) : null}
          </div>
        </Card>
      ) : null}

      {/* 下载任务 */}
      {jobs.length ? (
        <Card
          title={<><Icon name="download" size={15} /> 下载任务</>}
          extra={
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              <span className="tiny muted">并发</span>
              <select
                className="input deploy-scheme-select"
                value={String(downloadConcurrency)}
                onChange={(event) => void changeConcurrency(Number(event.target.value))}
                title="同时下载几项；每项内部仍多线程"
              >
                {[1, 2, 3, 4].map((value) => (
                  <option key={value} value={String(value)}>
                    {value} 个
                  </option>
                ))}
              </select>
              <Button size="sm" variant="ghost" icon="trash" onClick={() => void clearJobs()}>
                清理已结束
              </Button>
            </div>
          }
        >
          <div className="deploy-jobs">
            {jobs.map((job) => (
              <div key={job.id} className={`deploy-job ${job.status}`}>
                <div className="row between">
                  <strong className="deploy-job-name">{job.name}</strong>
                  <span className="tiny muted">
                    {job.status === 'running'
                      ? `${fmtMb(job.downloadedMb)} / ${fmtMb(job.sizeMb)}${job.speedMbps ? ` · ${job.speedMbps}MB/s` : ''}${job.attempts && job.attempts > 1 ? ` · 第 ${job.attempts} 次尝试` : ''}${job.currentFile ? ` · ${job.currentFile}` : ''}`
                      : job.status === 'queued'
                        ? `排队中（第 ${queuePosition(job.id)} 位，并发上限 ${state.data?.catalog ? '2' : '2'}）`
                        : job.status === 'done'
                          ? '已完成'
                          : job.status === 'canceled'
                            ? '已取消'
                            : job.status === 'failed'
                              ? `失败：${job.error ?? ''}`
                              : '排队中'}
                  </span>
                </div>
                {job.status === 'running' ? (
                  <>
                    <Progress value={job.progress} />
                    <div className="row between tiny muted">
                      <span>{job.currentFile ?? ''}</span>
                      <Button size="sm" variant="ghost" icon="stop" onClick={() => void cancel(job)}>
                        取消
                      </Button>
                    </div>
                  </>
                ) : job.status === 'failed' ? (
                  <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                    <Button size="sm" icon="refresh" onClick={() => void retryJob(job)}>
                      重试（断点续传）
                    </Button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        </Card>
      ) : null}

      {/* 清单 */}
      {grouped.map((group) => (
        <Card
          key={group.kind}
          title={
            <>
              <Icon name="folder" size={15} /> {KIND_LABEL[group.kind] ?? group.kind}
            </>
          }
          extra={<Chip>{group.list.filter((item) => item.installed).length}/{group.list.length} 已装</Chip>}
        >
          <div className="deploy-list">
            {group.list.map((item) => {
              const inScheme = selection.has(item.id);
              const autoAdded = Boolean(effectivePlan?.autoAddedIds.includes(item.id)) && !savedSelection.has(item.id);
              return (
              <div
                key={item.id}
                className={`deploy-item ${item.installed ? 'installed' : ''} ${item.blocked ? 'blocked' : ''} ${inScheme ? 'selected' : ''}`}
              >
                <label className="deploy-item-check" title={inScheme ? '从方案中移除' : '加入方案'}>
                  <input
                    type="checkbox"
                    checked={inScheme}
                    aria-label={`${item.name} 加入方案`}
                    onChange={() => toggleItem(item.id)}
                  />
                </label>
                <div className="deploy-item-main">
                  <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <strong>{item.name}</strong>
                    {item.installed ? <Chip tone="ok" icon="check">已安装</Chip> : null}
                    {inScheme && !item.installed ? <Chip tone="accent">方案内</Chip> : null}
                    {autoAdded ? <Chip tone="accent">自动补齐依赖</Chip> : null}
                    {item.blocked ? <Chip tone="warn">{item.blocked}</Chip> : null}
                  </div>
                  <p className="tiny muted deploy-item-desc">{item.description}</p>
                  <div className="deploy-item-meta tiny muted">
                    <span>显存 {item.vramGb}GB</span>
                    <span>内存 {item.ramGb}GB</span>
                    <span>体积 {fmtMb(item.sizeMb)}</span>
                    <span>许可 {item.license}</span>
                    {item.role ? <span>角色 {item.role}</span> : null}
                    {item.installedDetail ? <span>已就绪：{item.installedDetail}</span> : null}
                  </div>
                </div>
                <div className="deploy-item-actions">
                  {item.homepage ? (
                    <a className="btn btn-ghost btn-sm" href={item.homepage} target="_blank" rel="noreferrer">
                      来源
                    </a>
                  ) : null}
                  {item.builtin ? (
                    <Chip>随程序自带</Chip>
                  ) : item.installed ? (
                    <Chip tone="ok">就绪</Chip>
                  ) : (
                    <Button size="sm" icon="download" disabled={Boolean(item.blocked)} onClick={() => void download(item)}>
                      下载
                    </Button>
                  )}
                </div>
              </div>
              );
            })}
          </div>
        </Card>
      ))}
    </div>
  );
}
