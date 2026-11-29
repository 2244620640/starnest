import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Chip, useToast } from '../components/ui.tsx';
import { Icon } from '../components/icons.tsx';
import { navigate } from '../lib/router.ts';
import { formatTime } from '../lib/api.ts';
import { BlenderPanel } from '../components/engines/BlenderPanel.tsx';
import { ComfyEngineCard } from '../components/engines/ComfyEngineCard.tsx';
import { LocalModelCard } from '../components/engines/LocalModelCard.tsx';
import {
  type EngineBackendState,
  type EngineConflictsPayload,
  type EnginesPayload,
  describeEngineError,
  engineDisplayTitle,
  fetchConflicts,
  fetchEngineList,
  isEndpointMissing,
} from '../components/engines/engineApi.ts';
import type { EngineConfig, EngineStatus } from '../../shared/types.ts';
import '../styles/engines.css';

/** GPU 互斥信息接口的可用状态（旧后端没有 /api/engines/conflicts） */
type ConflictsState = 'loading' | 'ready' | 'missing' | 'error';

/**
 * 引擎工作台（owner: engine-ui）
 * 一键启动本机 ComfyUI / Blender，看状态与日志；在页面内嵌 ComfyUI 原生界面自定义工作流 / 调参。
 * 后端契约见 src/web/components/engines/engineApi.ts 与 docs/modules/engines-ui.md；
 * 引擎接口 404 时优雅降级：布局与模板/参数速查照常可用，状态每 3 秒自动重试。
 */
export default function EnginesPage(_props: { params?: URLSearchParams }) {
  const { push } = useToast();
  const [payload, setPayload] = useState<EnginesPayload | null>(null);
  const [backendState, setBackendState] = useState<EngineBackendState>('loading');
  const [error, setError] = useState<string | undefined>(undefined);
  const [tick, setTick] = useState(0);
  const [lastUpdated, setLastUpdated] = useState(0);
  const [manualLoading, setManualLoading] = useState(false);
  const [conflicts, setConflicts] = useState<EngineConflictsPayload | null>(null);
  const [conflictsState, setConflictsState] = useState<ConflictsState>('loading');
  const [conflictsLoading, setConflictsLoading] = useState(false);
  const inFlight = useRef(false);
  const missingNotified = useRef(false);
  const conflictsAt = useRef(0);
  const conflictsInFlight = useRef(false);

  const loadConflicts = useCallback(async (force = false) => {
    if (conflictsInFlight.current) return;
    // 互斥探测比状态轮询贵：8 秒内不重复请求（操作后 / 手动刷新会 force）
    if (!force && Date.now() - conflictsAt.current < 8000) return;
    conflictsInFlight.current = true;
    setConflictsLoading(true);
    try {
      const next = await fetchConflicts();
      setConflicts(next);
      setConflictsState('ready');
      conflictsAt.current = Date.now();
    } catch (err) {
      setConflicts(null);
      setConflictsState(isEndpointMissing(err) ? 'missing' : 'error');
      conflictsAt.current = Date.now();
    } finally {
      setConflictsLoading(false);
      conflictsInFlight.current = false;
    }
  }, []);

  const load = useCallback(
    async (manual = false) => {
      if (inFlight.current) return;
      inFlight.current = true;
      if (manual) setManualLoading(true);
      try {
        const next = await fetchEngineList();
        setPayload(next);
        setBackendState('ready');
        setError(undefined);
        setLastUpdated(Date.now());
        setTick((value) => value + 1);
        if (missingNotified.current) {
          missingNotified.current = false;
          push('ok', '引擎后端已就绪，状态同步恢复');
        }
      } catch (err) {
        if (isEndpointMissing(err)) {
          setBackendState('missing');
          setError(undefined);
          if (!missingNotified.current) {
            missingNotified.current = true;
            push('info', '引擎后端接口尚未就绪（404），页面已进入降级预览，每 3 秒自动重试');
          }
        } else {
          setBackendState('error');
          setError(describeEngineError(err));
        }
      } finally {
        inFlight.current = false;
        if (manual) setManualLoading(false);
      }
      void loadConflicts(manual);
    },
    [loadConflicts, push],
  );

  // 每 3 秒轮询（仅页面可见时）；隐藏 / 卸载立即停止
  useEffect(() => {
    let timer: number | undefined;
    const stop = () => {
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };
    const start = () => {
      stop();
      timer = window.setInterval(() => {
        if (document.visibilityState === 'visible') void load();
      }, 3000);
    };
    void load();
    start();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void load();
        start();
      } else {
        stop();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [load]);

  const engines = payload?.engines ?? [];
  const config = payload?.config ?? {};
  const comfy = engines.find((item) => item.id === 'comfyui');
  const blender = engines.find((item) => item.id === 'blender');
  const qwen = engines.find((item) => item.id === 'qwen27b');
  const swift = engines.find((item) => item.id === 'swift15');
  // 本机没装本地模型控制台 / 没装模型时，整段「本地大模型」不显示（避免把「未安装」渲染成读取失败）
  const localModelsUsable = [qwen, swift].some((item) => Boolean(item && (item.installed || item.running)));
  const runningCount = engines.filter((item) => item.running).length;
  const gpuOwner = conflicts?.gpuOwner ?? null;
  const gpuOwnerTitle = gpuOwner ? engineDisplayTitle(gpuOwner) : '';
  const occupants = conflicts?.occupants ?? [];

  const handleConfigSaved = useCallback(
    (nextConfig: EngineConfig, nextEngines?: EngineStatus[]) => {
      setPayload((prev) => ({
        config: { ...(prev?.config ?? {}), ...nextConfig },
        engines: nextEngines && nextEngines.length ? nextEngines : prev?.engines ?? [],
      }));
    },
    [],
  );

  const handleRefresh = useCallback(() => {
    void load(true);
  }, [load]);

  const openComfyApp = useCallback(() => {
    const target = document.getElementById('eng-comfy-app');
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  return (
    <div className="page eng-page">
      <header className="eng-hero">
        <div className="eng-hero-main">
          <div className="tiny muted eng-eyebrow">本地引擎工作台 · 人工验收</div>
          <h1>引擎工作台</h1>
          <p className="eng-hero-desc">
            {localModelsUsable ? (
              <>
                一键启停本机四类引擎：<strong>Qwen3.8-27B</strong> / <strong>Swift-1.5</strong> 本地大模型（OpenAI 兼容，供对话与提示词润色）
                与 <strong>ComfyUI</strong> / <strong>Blender</strong>（出图与 3D）。
              </>
            ) : (
              <>
                一键启停本机引擎：<strong>ComfyUI</strong>（出图 / 视频）与 <strong>Blender</strong>（3D 渲染）。
                本机未安装模型控制台，相关入口已自动隐藏。
              </>
            )}
            它们共用同一块显卡，页面顶部的「GPU 互斥」条会显示当前占用方，
            启动前会提示并自动停止占用方。所有进程与数据都在本机，不上传云端。
          </p>
          <div className="eng-hero-chips">
            <Chip
              tone={backendState === 'ready' ? 'ok' : backendState === 'missing' ? 'warn' : backendState === 'error' ? 'err' : 'default'}
              icon={backendState === 'ready' ? 'check' : 'terminal'}
            >
              {backendState === 'ready'
                ? '引擎服务已就绪'
                : backendState === 'missing'
                  ? '引擎服务未就绪（降级预览）'
                  : backendState === 'error'
                    ? '引擎服务连接失败'
                    : '正在连接引擎服务…'}
            </Chip>
            <Chip icon="bolt">{runningCount} 个引擎运行中</Chip>
            <Chip tone={gpuOwner || conflictsState === 'missing' ? 'warn' : 'default'} icon="cpu">
              {conflictsState === 'missing' || conflictsState === 'error'
                ? 'GPU：占用未知'
                : gpuOwner
                  ? `GPU：${gpuOwnerTitle}`
                  : 'GPU：空闲'}
            </Chip>
            <Chip icon="refresh">{lastUpdated ? `状态更新于 ${formatTime(lastUpdated)}` : '等待首次刷新'}</Chip>
          </div>
        </div>
        <div className="eng-hero-actions">
          <Button icon="refresh" loading={manualLoading} onClick={handleRefresh}>
            刷新状态
          </Button>
          <Button variant="ghost" icon="gear" onClick={() => navigate('/settings')}>
            设置
          </Button>
        </div>
      </header>

      {backendState === 'missing' ? (
        <div className="eng-banner warn" role="status">
          <Icon name="terminal" size={15} />
          <div className="eng-banner-main">
            <strong>引擎后端接口尚未就绪（404）：当前为降级预览。</strong>
            <div className="tiny">
              前端已按契约接好 <code>GET /api/engines</code>、<code>POST /api/engines/comfyui/start</code> 等接口；
              后端交付后无需刷新页面即可自动恢复（每 3 秒重试）。布局、模板编辑与参数速查仍可用。
            </div>
          </div>
          <Button size="sm" variant="ghost" icon="refresh" loading={manualLoading} onClick={handleRefresh}>
            重试
          </Button>
        </div>
      ) : null}

      {backendState === 'error' ? (
        <div className="eng-banner err" role="alert">
          <Icon name="close" size={15} />
          <div className="eng-banner-main">
            <strong>读取引擎状态失败</strong>
            <div className="tiny">{error}。请确认本机 57301 后端已启动，然后点「重试」。</div>
          </div>
          <Button size="sm" variant="ghost" icon="refresh" loading={manualLoading} onClick={handleRefresh}>
            重试
          </Button>
        </div>
      ) : null}

      {/* ---------------------------------------- GPU 互斥提示条 */}
      <section className={`eng-gpu-bar ${gpuOwner ? 'busy' : ''}`} data-owner={gpuOwner ?? 'none'} aria-label="GPU 互斥状态">
        <span className="eng-gpu-icon" aria-hidden>
          <Icon name="cpu" size={16} />
        </span>
        <div className="eng-gpu-main">
          <div className="eng-gpu-title">
            <strong>GPU 互斥</strong>
            {backendState !== 'ready' ? (
              <Chip icon="terminal">等待引擎服务…</Chip>
            ) : conflictsState === 'missing' || conflictsState === 'error' ? (
              <Chip tone="warn" icon="terminal">
                占用未知（互斥接口未就绪）
              </Chip>
            ) : gpuOwner ? (
              <Chip tone="warn" icon="bolt">
                当前占用：{gpuOwnerTitle}
              </Chip>
            ) : (
              <Chip tone="ok" icon="check">
                显卡空闲
              </Chip>
            )}
            {occupants.length > 1 ? <Chip tone="err">{occupants.length} 个引擎同时占用</Chip> : null}
          </div>
          <div className="eng-gpu-occupants">
            {occupants.length ? (
              occupants.map((item) => (
                <span className="eng-gpu-occupant" key={item.id}>
                  <span className="dot" aria-hidden />
                  {item.title}
                  {item.port ? <code>:{item.port}</code> : null}
                  {item.vramGb ? <span className="tiny muted">≈{item.vramGb}GB</span> : null}
                </span>
              ))
            ) : (
              <span className="tiny muted">
                {backendState !== 'ready'
                  ? '正在读取 GPU 占用…'
                  : conflictsState === 'missing' || conflictsState === 'error'
                    ? '占用方未知：后端未提供互斥接口，启动时以后端 409 校验为准。'
                    : 'ComfyUI / Qwen / Swift 都没有占用显存；启动任一引擎后这里会显示占用方。'}
              </span>
            )}
          </div>
          {conflicts?.hints?.length ? (
            <div className="eng-gpu-hints tiny muted">
              {conflicts.hints.map((hint) => (
                <span key={hint}>· {hint}</span>
              ))}
            </div>
          ) : null}
          {conflicts?.conflicts?.length ? (
            <div className="eng-gpu-conflicts tiny">
              {conflicts.conflicts.map((item) => (
                <span key={`${item.id}-${item.reason}`}>⚠ {item.reason}</span>
              ))}
            </div>
          ) : null}
          {conflictsState === 'missing' ? (
            <div className="eng-gpu-hints tiny muted">
              旧后端没有 <code>GET /api/engines/conflicts</code>：占用方未知，但本地模型卡仍可启动；若后端返回 409（显存被占用），
              页面会弹「切换并启动」确认。
            </div>
          ) : null}
          {conflictsState === 'error' ? (
            <div className="eng-gpu-hints tiny">互斥状态读取失败；启动时仍由后端做冲突校验（409 会弹切换确认）。</div>
          ) : null}
        </div>
        <Button
          size="sm"
          variant="ghost"
          icon="refresh"
          loading={conflictsLoading}
          onClick={() => void loadConflicts(true)}
          title="重新读取占用方（GET /api/engines/conflicts）"
        >
          刷新互斥
        </Button>
      </section>

      {/* ---------------------------------------- 本地大模型（未安装控制台时整段隐藏，避免误报） */}
      {localModelsUsable ? (
        <>
          <div className="eng-section-label">
            <Icon name="cpu" size={13} />
            <span>本地大模型</span>
            <span className="tiny muted">文本 / 视觉 · OpenAI 兼容 8000 / 8080 · 与 ComfyUI 显存互斥</span>
          </div>

          <div className="eng-local-grid">
            <LocalModelCard
              id="qwen27b"
              engine={qwen}
              config={config}
              backendState={backendState}
              tick={tick}
              conflicts={conflicts}
              onRefresh={handleRefresh}
              onNavigate={navigate}
              onConflictsRefresh={() => void loadConflicts(true)}
            />
            <LocalModelCard
              id="swift15"
              engine={swift}
              config={config}
              backendState={backendState}
              tick={tick}
              conflicts={conflicts}
              onRefresh={handleRefresh}
              onNavigate={navigate}
              onConflictsRefresh={() => void loadConflicts(true)}
            />
          </div>
        </>
      ) : null}

      {/* ---------------------------------------- 图像 / 3D 引擎 */}
      <div className="eng-section-label">
        <Icon name="image" size={13} />
        <span>图像 / 3D 引擎</span>
        <span className="tiny muted">ComfyUI 原生界面与工作流 · Blender GUI</span>
      </div>

      <ComfyEngineCard
        engine={comfy}
        config={config}
        backendState={backendState}
        tick={tick}
        onRefresh={handleRefresh}
        onConfigSaved={handleConfigSaved}
        onOpenApp={openComfyApp}
        onNavigate={navigate}
      />

      <BlenderPanel
        engine={blender}
        config={config}
        backendState={backendState}
        tick={tick}
        onRefresh={handleRefresh}
        onConfigSaved={handleConfigSaved}
        onNavigate={navigate}
      />

      <div className="eng-foot tiny muted">
        全部操作在本机执行：引擎进程由本地后端拉起（本地模型经 <code>modelctl.cmd</code>，ComfyUI / Blender 直接 spawn），
        配置写回后端，模板落在 <code>data/comfy-workflows/</code>。本地模型首次冷启动较慢（Qwen3.8-27B 实测 6 分 32 秒加载 28GB 权重，
        Swift-1.5 约 50 秒），期间按钮保持 loading；若后端等待超时但模型仍在加载，点「刷新状态」确认是否已就绪（已就绪后对话页直接可用）。
        GPU 互斥：本地模型与 ComfyUI 不能同时驻留显存，切换会先停占用方。
      </div>
    </div>
  );
}
