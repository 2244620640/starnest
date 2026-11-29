import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, Chip, Field, useToast } from '../ui.tsx';
import { Icon } from '../icons.tsx';
import type { EngineConfig, EngineStatus } from '../../../shared/types.ts';
import {
  type EngineBackendState,
  describeEngineError,
  detectEngines,
  saveEngineConfig,
  startEngine,
  stopEngine,
} from './engineApi.ts';
import { EngineCard } from './EngineCard.tsx';
import { EngineLogs } from './EngineLogs.tsx';

/**
 * Blender 主卡：状态 / 路径 / 版本、启动（GUI）/ 停止、日志、快捷入口「去 3D 页」。
 * 与 ComfyUI 共用引擎契约（/api/engines/blender/*）。
 */
export function BlenderPanel({
  engine,
  config,
  backendState,
  tick,
  onRefresh,
  onConfigSaved,
  onNavigate,
}: {
  engine?: EngineStatus;
  config: EngineConfig;
  backendState: EngineBackendState;
  tick: number;
  onRefresh: () => void;
  onConfigSaved: (config: EngineConfig, engines?: EngineStatus[]) => void;
  onNavigate: (path: string) => void;
}) {
  const { push } = useToast();
  const canCall = backendState === 'ready';
  const running = Boolean(engine?.running);
  const [pathDraft, setPathDraft] = useState(config.blenderPath ?? '');
  const [saving, setSaving] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [startError, setStartError] = useState<string | undefined>(undefined);

  useEffect(() => {
    setPathDraft(config.blenderPath ?? '');
  }, [config.blenderPath]);

  const handleSavePath = useCallback(async () => {
    setSaving(true);
    try {
      const result = await saveEngineConfig({ blenderPath: pathDraft.trim() });
      onConfigSaved(result.config, result.engines);
      push('ok', 'Blender 路径已保存（PUT /api/engines/config）');
    } catch (err) {
      push('err', `保存路径失败：${describeEngineError(err)}`);
    } finally {
      setSaving(false);
      onRefresh();
    }
  }, [onConfigSaved, onRefresh, pathDraft, push]);

  const handleDetect = useCallback(async () => {
    setDetecting(true);
    try {
      const result = await detectEngines();
      onConfigSaved(result.config, result.engines);
      push('ok', result.config.blenderPath ? `已探测到 Blender：${result.config.blenderPath}` : '探测完成，未发现新的 Blender 安装路径');
    } catch (err) {
      push('err', `自动探测失败：${describeEngineError(err)}`);
    } finally {
      setDetecting(false);
      onRefresh();
    }
  }, [onConfigSaved, onRefresh, push]);

  const handleStart = useCallback(async () => {
    setStarting(true);
    setStartError(undefined);
    try {
      const result = await startEngine('blender', {});
      if (!result.ok) {
        const message = result.error || '启动失败：后端未返回具体原因';
        setStartError(message);
        push('err', message);
      } else {
        push('ok', 'Blender 界面已启动（GUI 进程，独立窗口）');
      }
    } catch (err) {
      const message = `启动失败：${describeEngineError(err)}`;
      setStartError(message);
      push('err', message);
    } finally {
      setStarting(false);
      onRefresh();
    }
  }, [onRefresh, push]);

  const handleStop = useCallback(async () => {
    setStopping(true);
    try {
      const result = await stopEngine('blender', false);
      if (!result.ok) push('err', result.error || '停止失败：后端未返回具体原因');
      else push('ok', 'Blender 已停止');
    } catch (err) {
      push('err', `停止失败：${describeEngineError(err)}`);
    } finally {
      setStopping(false);
      onRefresh();
    }
  }, [onRefresh, push]);

  const actions = useMemo(
    () => (
      <div className="row wrap" style={{ gap: 6 }}>
        {running ? (
          <Button variant="danger" icon="stop" loading={stopping} onClick={() => void handleStop()}>
            停止 Blender
          </Button>
        ) : (
          <Button variant="primary" icon="play" loading={starting} onClick={() => void handleStart()} disabled={!canCall}>
            启动 Blender
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          icon="cube"
          title="去 3D 页（无头渲染、GLB 预览）"
          onClick={() => onNavigate('/3d')}
        >
          去 3D 页
        </Button>
        <Button size="sm" variant="ghost" icon="refresh" onClick={onRefresh} title="重新读取引擎状态">
          刷新
        </Button>
      </div>
    ),
    [canCall, handleStart, handleStop, onNavigate, onRefresh, running, starting, stopping],
  );

  return (
    <EngineCard
      kind="blender"
      title="Blender"
      icon="cube"
      description="本机 3D 引擎：启动带界面的完整 Blender（GUI），手工建模 / 摆场景；无头渲染与 GLB 预览在「建模」页。"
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

      {!running && engine && !engine.installed ? (
        <div className="eng-banner info tiny">
          <Icon name="download" size={13} />
          <span>未检测到 Blender：在下方填写 blender.exe 路径并保存，或点「自动探测」（需 Blender 3.0+ 才能导出 GLB）。</span>
        </div>
      ) : null}

      <div className="eng-config">
        <div className="eng-config-head">
          <Icon name="gear" size={13} />
          Blender 路径
          <span className="tiny muted">PUT /api/engines/config</span>
          <span className="spacer" />
          {config.blenderPath || engine?.installed ? <Chip tone="ok" icon="check">已配置</Chip> : <Chip tone="warn">待配置</Chip>}
          <Button size="sm" variant="ghost" icon="spark" loading={detecting} onClick={() => void handleDetect()} disabled={!canCall}>
            自动探测
          </Button>
        </div>
        <Field label="blender.exe 路径" hint="留空则使用设置页 / PATH 中的 Blender；GUI 启动使用同一路径。">
          <input
            className="input mono"
            value={pathDraft}
            placeholder="G:\Blender\blender-4.2.23-windows-x64\blender.exe"
            spellCheck={false}
            onChange={(event) => setPathDraft(event.target.value)}
          />
        </Field>
        <div className="eng-config-actions">
          <Button icon="check" loading={saving} onClick={() => void handleSavePath()} disabled={!canCall}>
            保存路径
          </Button>
          <span className="tiny muted">
            {running ? 'Blender 已在独立窗口运行，可直接在那里建模。' : '启动后 Blender 会以 GUI 独立窗口出现；本页只显示状态与日志。'}
          </span>
        </div>
      </div>

      <EngineLogs id="blender" lines={engine?.logTail} tick={tick} />

      <div className="eng-quick">
        <span className="eng-quick-label">快捷入口</span>
        <Button size="sm" icon="cube" onClick={() => onNavigate('/3d')}>
          去 3D 页
        </Button>
        <span className="tiny muted">「建模」页负责无头渲染、脚本模板与 GLB 预览；这里启动的是带界面的 Blender。</span>
      </div>
    </EngineCard>
  );
}
