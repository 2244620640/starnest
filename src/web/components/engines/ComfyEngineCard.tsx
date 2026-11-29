import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, Chip, Field, Modal, useToast } from '../ui.tsx';
import { Icon } from '../icons.tsx';
import { ApiError } from '../../lib/api.ts';
import type { EngineConfig, EngineStatus } from '../../../shared/types.ts';
import {
  type EngineBackendState,
  describeEngineError,
  detectEngines,
  engineOwned,
  saveEngineConfig,
  restartComfyEngine,
  startEngine,
  stopEngine,
} from './engineApi.ts';
import { EngineCard } from './EngineCard.tsx';
import { EngineLogs } from './EngineLogs.tsx';
import { ComfyAppFrame } from './ComfyAppFrame.tsx';
import { WorkflowManager } from './WorkflowManager.tsx';

/** 校验端口输入：空值表示「跟随配置 / 后端默认」 */
function readPort(raw: string): { port?: number; error?: string } {
  const text = raw.trim();
  if (!text) return {};
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > 65535) return { error: '端口需为 1–65535 的整数' };
  return { port: value };
}

const QUICK_LINKS: Array<{ label: string; path: string }> = [
  { label: '去图像页生成', path: '/image' },
  { label: '去视频页生成', path: '/video' },
];

/**
 * ComfyUI 主卡：状态 / 元信息 / 启动配置（PUT config + 自动探测）/ 启停 / 日志，
 * 下方接原生界面 iframe 与模板工作流面板（同一套组件在页面里按 ComfyUI 分组呈现）。
 */
export function ComfyEngineCard({
  engine,
  config,
  backendState,
  tick,
  onRefresh,
  onConfigSaved,
  onOpenApp,
  onNavigate,
}: {
  engine?: EngineStatus;
  config: EngineConfig;
  backendState: EngineBackendState;
  tick: number;
  onRefresh: () => void;
  onConfigSaved: (config: EngineConfig, engines?: EngineStatus[]) => void;
  onOpenApp: () => void;
  onNavigate: (path: string) => void;
}) {
  const { push } = useToast();
  const canCall = backendState === 'ready';
  const running = Boolean(engine?.running);
  const external = running && engineOwned(engine) === false;

  const [dir, setDir] = useState(config.comfyDir ?? '');
  const [python, setPython] = useState(config.comfyPython ?? '');
  const [port, setPort] = useState(config.comfyPort ? String(config.comfyPort) : '');
  const [args, setArgs] = useState(config.comfyArgs ?? '');
  const [modelRoot, setModelRoot] = useState(config.modelRoot ?? '');
  // 原生「选文件夹」只存在于 Electron 桌面版（网页版没有桥 → 隐藏按钮，仍可手填）
  const canPickDirectory = Boolean(
    (window as unknown as { starnestDesktop?: { pickDirectory?: unknown } }).starnestDesktop?.pickDirectory,
  );
  const [savingConfig, setSavingConfig] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [startError, setStartError] = useState<string | undefined>(undefined);
  /** 本地模型正在占卡时，启动 ComfyUI 会被后端 409 拒绝：弹确认后带 force 重试 */
  const [forceConfirm, setForceConfirm] = useState<string | null>(null);

  useEffect(() => {
    setDir(config.comfyDir ?? '');
  }, [config.comfyDir]);
  useEffect(() => {
    setPython(config.comfyPython ?? '');
  }, [config.comfyPython]);
  useEffect(() => {
    setPort(config.comfyPort ? String(config.comfyPort) : '');
  }, [config.comfyPort]);
  useEffect(() => {
    setArgs(config.comfyArgs ?? '');
  }, [config.comfyArgs]);
  useEffect(() => {
    setModelRoot(config.modelRoot ?? '');
  }, [config.modelRoot]);

  const configured = Boolean(config.comfyDir || config.comfyPython || engine?.installed);

  const buildStartBody = useCallback((): Record<string, unknown> | { error: string } => {
    const parsed = readPort(port);
    if (parsed.error) return { error: parsed.error };
    const body: Record<string, unknown> = {};
    if (dir.trim()) body.dir = dir.trim();
    if (python.trim()) body.python = python.trim();
    if (args.trim()) body.args = args.trim();
    if (parsed.port !== undefined) body.port = parsed.port;
    return body;
  }, [args, dir, port, python]);

  const handleSaveConfig = useCallback(async () => {
    const parsed = readPort(port);
    if (parsed.error) {
      push('err', parsed.error);
      return;
    }
    setSavingConfig(true);
    try {
      const patch: Partial<EngineConfig> = {
        comfyDir: dir.trim(),
        comfyPython: python.trim(),
        comfyArgs: args.trim(),
        modelRoot: modelRoot.trim(),
      };
      if (parsed.port !== undefined) patch.comfyPort = parsed.port;
      const result = await saveEngineConfig(patch);
      onConfigSaved(result.config, result.engines);
      push('ok', '启动配置已保存（PUT /api/engines/config）');
    } catch (err) {
      push('err', `保存配置失败：${describeEngineError(err)}`);
    } finally {
      setSavingConfig(false);
      onRefresh();
    }
  }, [args, dir, onConfigSaved, onRefresh, port, push, python]);

  const handleDetect = useCallback(async () => {
    setDetecting(true);
    try {
      const result = await detectEngines();
      onConfigSaved(result.config, result.engines);
      const found = result.config.comfyDir || result.config.comfyPython;
      push('ok', found ? `已探测到 ComfyUI：${result.config.comfyDir || result.config.comfyPython}` : '探测完成，未发现新的 ComfyUI 安装路径');
    } catch (err) {
      push('err', `自动探测失败：${describeEngineError(err)}`);
    } finally {
      setDetecting(false);
      onRefresh();
    }
  }, [onConfigSaved, onRefresh, push]);

  const handleStart = useCallback(
    async (force = false) => {
      const body = buildStartBody();
      if ('error' in body) {
        push('err', String(body.error));
        return;
      }
      if (force) body.force = true;
      setStarting(true);
      setStartError(undefined);
      try {
        const result = await startEngine('comfyui', body);
        if (!result.ok) {
          const message = result.error || '启动失败：后端未返回具体原因';
          setStartError(message);
          push('err', message);
        } else {
          const url = result.status.baseUrl || (result.status.port ? `http://127.0.0.1:${result.status.port}` : '');
          push('ok', `ComfyUI 已启动${url ? `（${url}）` : ''}，原生界面加载中…`);
          if (force && result.hint) push('info', result.hint);
          onOpenApp();
        }
        setForceConfirm(null);
      } catch (err) {
        const message = `启动失败：${describeEngineError(err)}`;
        setStartError(message);
        push('err', message);
        // 409 = 本地模型（Qwen / Swift）正在占用显卡：引导用户确认后带 force 重启
        if (err instanceof ApiError && err.status === 409) {
          const detail = err.detail as { hint?: string; error?: string } | undefined;
          setForceConfirm(detail?.error || '本地大模型正在占用 GPU');
        }
      } finally {
        setStarting(false);
        onRefresh();
      }
    },
    [buildStartBody, onOpenApp, onRefresh, push],
  );

  const handleStop = useCallback(
    async (force: boolean) => {
      setStopping(true);
      try {
        const result = await stopEngine('comfyui', force);
        if (!result.ok) push('err', result.error || '停止失败：后端未返回具体原因');
        else push('ok', force ? '已强制结束 ComfyUI 进程' : 'ComfyUI 已停止');
      } catch (err) {
        push('err', `停止失败：${describeEngineError(err)}`);
      } finally {
        setStopping(false);
        onRefresh();
      }
    },
    [onRefresh, push],
  );

  const handleRestart = useCallback(async () => {
    setRestarting(true);
    try {
      const result = await restartComfyEngine();
      push('ok', `ComfyUI 已重启${result.status?.baseUrl ? `（${result.status.baseUrl}）` : ''}`);
    } catch (err) {
      push('err', `重启失败：${describeEngineError(err)}`);
    } finally {
      setRestarting(false);
      onRefresh();
    }
  }, [onRefresh, push]);

  const actions = useMemo(
    () => (
      <div className="row wrap" style={{ gap: 6 }}>
        {running ? (
          <>
            <Button variant="danger" icon="stop" loading={stopping} onClick={() => void handleStop(false)}>
              停止
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon="stop"
              title={
                external
                  ? '外部实例：普通停止会被拒绝，force=true 会先中断队列再结束进程'
                  : '强制结束进程（POST /api/engines/comfyui/stop { force: true }）'
              }
              disabled={stopping}
              onClick={() => void handleStop(true)}
            >
              强制停止
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon="refresh"
              title="重启 ComfyUI（强制停止后重新启动）：用于修复 KSampler Errno 22 / 显存异常"
              loading={restarting}
              disabled={stopping}
              onClick={() => void handleRestart()}
            >
              重启引擎
            </Button>
          </>
        ) : (
          <Button variant="primary" icon="play" loading={starting} onClick={() => void handleStart()} disabled={!canCall}>
            启动 ComfyUI
          </Button>
        )}
        <Button size="sm" variant="ghost" icon="eye" onClick={onOpenApp} title="跳到页面内嵌的原生界面">
          打开原生界面
        </Button>
        <Button size="sm" variant="ghost" icon="refresh" onClick={onRefresh} title="重新读取引擎状态">
          刷新
        </Button>
      </div>
    ),
    [canCall, external, handleStart, handleStop, onOpenApp, onRefresh, running, starting, stopping],
  );

  return (
    <>
      <EngineCard
        kind="comfyui"
        title="ComfyUI"
        icon="image"
        description="本机出图引擎：一键拉起完整 ComfyUI，在本页直接使用原生界面搭工作流、调参、排队；模板与图像 / 视频页共用。"
        engine={engine}
        config={config}
        actions={actions}
      >
        {startError ? (
          <div className="eng-alert" role="alert">
            <Icon name="close" size={14} />
            <div>
              <strong>最近一次启动失败：</strong>
              <span>{startError}</span>
            </div>
          </div>
        ) : null}

        {external ? (
          <div className="eng-banner info tiny">
            <Icon name="terminal" size={13} />
            <span>
              当前运行的是外部启动的 ComfyUI（不是星巢拉起的进程，pid {engine?.pid ?? '未知'}）：停止会被后端拒绝（409），
              确认要结束时请用「强制停止」；正常出图 / 模板功能不受影响。
            </span>
          </div>
        ) : null}

        {!running && engine && !engine.installed ? (
          <div className="eng-banner info tiny">
            <Icon name="download" size={13} />
            <span>
              未检测到可用的 ComfyUI：在下方填写目录（含 main.py）与 venv Python 路径后保存，或点「自动探测」；也可以用现有实例的端口直接启动。
            </span>
          </div>
        ) : null}

        <div className="eng-config">
          <div className="eng-config-head">
            <Icon name="gear" size={13} />
            启动配置
            <span className="tiny muted">PUT /api/engines/config（局部更新）</span>
            <span className="spacer" />
            {configured ? <Chip tone="ok" icon="check">已配置</Chip> : <Chip tone="warn">待配置</Chip>}
            <Button size="sm" variant="ghost" icon="spark" loading={detecting} onClick={() => void handleDetect()} disabled={!canCall}>
              自动探测
            </Button>
          </div>
          <div className="eng-config-grid">
            <Field label="ComfyUI 目录（含 main.py）">
              <div className="row" style={{ gap: 6 }}>
                <input
                  className="input mono"
                  style={{ flex: 1, minWidth: 0 }}
                  value={dir}
                  placeholder="G:\ComfyUI-CPU"
                  spellCheck={false}
                  onChange={(event) => setDir(event.target.value)}
                />
                {canPickDirectory ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      const picker = (window as unknown as {
                        starnestDesktop?: { pickDirectory?: (title?: string) => Promise<string | null> };
                      }).starnestDesktop?.pickDirectory;
                      if (!picker) return;
                      void picker('选择 ComfyUI 目录（含 main.py 的那一层）').then((picked) => {
                        if (picked) setDir(picked);
                      });
                    }}
                  >
                    浏览…
                  </Button>
                ) : null}
              </div>
            </Field>
            <Field label="Python（venv 解释器）">
              <input
                className="input mono"
                value={python}
                placeholder="G:\ComfyUI-CPU\venv\Scripts\python.exe"
                spellCheck={false}
                onChange={(event) => setPython(event.target.value)}
              />
            </Field>
            <Field label="端口">
              <input
                className="input mono"
                value={port}
                placeholder="8188（留空用后端默认）"
                inputMode="numeric"
                onChange={(event) => setPort(event.target.value)}
              />
            </Field>
            <Field label="额外启动参数" hint="不含 --listen / --port（服务端自动拼接）；例如 --lowvram --use-pytorch-cross-attention">
              <textarea
                className="textarea mono eng-args"
                value={args}
                placeholder="--use-pytorch-cross-attention --fp16-unet"
                spellCheck={false}
                onChange={(event) => setArgs(event.target.value)}
              />
            </Field>
            <Field
              label="模型存放目录"
              hint="统一存放底模 / LoRA / VAE / TTS 等权重（「部署与预算」会下到这里）；留空 = 跟随 ComfyUI 目录下的 models"
            >
              <div className="row" style={{ gap: 6 }}>
                <input
                  className="input mono"
                  style={{ flex: 1, minWidth: 0 }}
                  value={modelRoot}
                  placeholder="例如 C:\ComfyUI\models 或 D:\StarNest-models"
                  spellCheck={false}
                  onChange={(event) => setModelRoot(event.target.value)}
                />
                {canPickDirectory ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      const picker = (window as unknown as {
                        starnestDesktop?: { pickDirectory?: (title?: string) => Promise<string | null> };
                      }).starnestDesktop?.pickDirectory;
                      if (!picker) return;
                      void picker('选择模型存放目录（权重会下到这里）').then((picked) => {
                        if (picked) setModelRoot(picked);
                      });
                    }}
                  >
                    浏览…
                  </Button>
                ) : null}
              </div>
            </Field>
          </div>
          <div className="eng-config-actions">
            <Button icon="check" loading={savingConfig} onClick={() => void handleSaveConfig()} disabled={!canCall}>
              保存配置
            </Button>
            <span className="tiny muted">
              {running
                ? '修改配置后需停止再启动才会生效。'
                : '保存后点「启动 ComfyUI」；启动时也会带上当前输入框里的参数。'}
            </span>
            {!canCall ? <span className="tiny muted">后端引擎接口未就绪（每 3 秒自动重试）。</span> : null}
          </div>
        </div>

        {engine?.lastError ? null : startError ? null : (
          <div className="tiny muted">
            提示：ComfyUI 启动后默认监听 <code>127.0.0.1:端口</code>；如果你的实例需要 <code>--listen</code>，请加到「额外启动参数」。
          </div>
        )}

        <EngineLogs id="comfyui" lines={engine?.logTail} tick={tick} />

        <div className="eng-quick">
          <span className="eng-quick-label">快捷入口</span>
          {QUICK_LINKS.map((link) => (
            <Button size="sm" key={link.path} icon={link.path === '/image' ? 'image' : 'video'} onClick={() => onNavigate(link.path)}>
              {link.label}
            </Button>
          ))}
          <span className="tiny muted">模板与参数在本页调好后，直接去对应页面出图 / 出视频。</span>
        </div>
      </EngineCard>

      <ComfyAppFrame
        engine={engine}
        config={config}
        canStart={canCall}
        starting={starting}
        startError={startError}
        onStart={() => void handleStart()}
      />

      <WorkflowManager backendState={backendState} />

      <Modal
        open={forceConfirm !== null}
        onClose={() => setForceConfirm(null)}
        title="本地大模型正在占用 GPU，强制启动 ComfyUI？"
        width={580}
        footer={
          <>
            <span className="field-hint">
              与本地大模型互斥：ComfyUI（显存/端口 {config.comfyPort ?? 8191}）和 Qwen / Swift 不能同时驻留显存。
            </span>
            <span className="spacer" />
            <Button size="sm" variant="ghost" onClick={() => setForceConfirm(null)} disabled={starting}>
              取消
            </Button>
            <Button size="sm" variant="primary" icon="play" loading={starting} onClick={() => void handleStart(true)}>
              停本地模型并启动
            </Button>
          </>
        }
      >
        <div className="stack" style={{ gap: 10 }}>
          <div className="eng-banner warn" role="alert">
            <Icon name="cpu" size={14} />
            <span>
              {forceConfirm}
              <br />
              继续会调用 <code>POST /api/engines/comfyui/start</code> 并带 <code>force:true</code>：后端会先停止本地模型、释放显存，再启动 ComfyUI。
            </span>
          </div>
          <div className="tiny muted">
            如果只是想继续对话 / 润色提示词，请取消并保持本地模型运行；要出图再切换回来即可（引擎页「切换并启动」）。
          </div>
        </div>
      </Modal>
    </>
  );
}
