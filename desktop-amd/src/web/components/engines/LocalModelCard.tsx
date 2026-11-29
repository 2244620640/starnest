import { useCallback, useMemo, useState } from 'react';
import { Button, Chip, Modal, copyText, useToast } from '../ui.tsx';
import { Icon } from '../icons.tsx';
import { useApp } from '../../lib/appContext.tsx';
import { ApiError } from '../../lib/api.ts';
import type { EngineConfig } from '../../../shared/types.ts';
import { EngineCard, type EngineMetaItem } from './EngineCard.tsx';
import { EngineLogs } from './EngineLogs.tsx';
import {
  type EngineActionResult,
  type EngineBackendState,
  type EngineConflictsPayload,
  type EngineStatusRich,
  type LocalEngineId,
  type EngineSwitchResult,
  LOCAL_ENGINE_DEFAULTS,
  describeEngineError,
  engineDisplayTitle,
  engineOwned,
  formatContextTokens,
  localEngineInfo,
  startEngine,
  stopEngine,
  switchEngine,
} from './engineApi.ts';

type Busy = 'start' | 'switch' | 'stop' | 'default' | null;

/** 本地大模型（Qwen / Swift）的 API 速查：Base URL + /v1/models + 对话 curl */
function apiDocLines(id: LocalEngineId, baseUrl: string, modelId: string, vision: boolean): string[] {
  const lines = [
    `# ${LOCAL_ENGINE_DEFAULTS[id].title} · OpenAI 兼容接口`,
    `curl.exe ${baseUrl}/models`,
    '',
    'curl.exe -X POST ' + baseUrl + '/chat/completions `',
    '  -H "Content-Type: application/json" `',
    `  -d '{"model":"${modelId}","messages":[{"role":"user","content":"你好，请用中文介绍你自己"}],"max_tokens":512}'`,
  ];
  if (vision) {
    lines.push(
      '',
      '# 视觉输入：content 改成数组，image_url 支持网络地址或 data:image/png;base64,…',
      '  -d \'{"model":"' + modelId + '","messages":[{"role":"user","content":[{"type":"text","text":"描述这张图"},{"type":"image_url","image_url":{"url":"<图片地址或 data URL>"}}]}]}\'',
    );
  }
  return lines;
}

/**
 * 本地大模型卡（Qwen3.8-27B / Swift-1.5 IQ3_XXS）。
 * 与 ComfyUI / Blender 共用 EngineCard 外壳与 EngineLogs；额外提供：
 * - GPU 互斥提示与「切换」确认（POST /api/engines/:id/switch 会先停占用方）
 * - OpenAI 兼容 Base URL / 上下文 / 显存 / 视觉能力展示
 * - curl 示例折叠面板（可复制）
 * - 「设为默认对话模型」（PATCH /api/settings defaultChatProviderId/defaultChatModel）
 */
export function LocalModelCard({
  id,
  engine,
  config,
  backendState,
  tick,
  conflicts,
  onRefresh,
  onNavigate,
  onConflictsRefresh,
}: {
  id: LocalEngineId;
  engine?: EngineStatusRich;
  config: EngineConfig;
  backendState: EngineBackendState;
  tick: number;
  conflicts: EngineConflictsPayload | null;
  onRefresh: () => void;
  onNavigate: (path: string) => void;
  onConflictsRefresh?: () => void;
}) {
  const { push } = useToast();
  const { models, settings, updateSettings, refreshModels } = useApp();
  const info = useMemo(() => localEngineInfo(id, engine), [engine, id]);
  const defaults = LOCAL_ENGINE_DEFAULTS[id];
  const running = Boolean(engine?.running);
  const external = running && engineOwned(engine) === false;
  const canCall = backendState === 'ready' && Boolean(engine);

  const [busy, setBusy] = useState<Busy>(null);
  const [startError, setStartError] = useState<string | undefined>(undefined);
  const [apiDocOpen, setApiDocOpen] = useState(false);
  /** 等待用户确认的 GPU 互斥切换（from = 当前占用方） */
  const [confirmFrom, setConfirmFrom] = useState<string | null>(null);

  /* 启动成功后后端会自动 upsert 厂商（qwen-local / swift-local），优先用模型库里真实存在的厂商 id */
  const providerMatch = useMemo(
    () => models.find((model) => model.modelId === info.modelId) ?? models.find((model) => model.providerId === info.providerId),
    [info.modelId, info.providerId, models],
  );
  const targetProviderId = providerMatch?.providerId ?? info.providerId;
  const targetModelId = providerMatch?.modelId ?? info.modelId;
  const isDefaultChat =
    settings.defaultChatProviderId === targetProviderId && settings.defaultChatModel === targetModelId;
  const canSetDefault = running || Boolean(providerMatch);

  /* 当前 GPU 被别的引擎占用（ComfyUI / 另一个本地模型） */
  const otherOwner =
    conflicts?.gpuOwner && conflicts.gpuOwner !== id ? conflicts.gpuOwner : null;
  const ownerTitle = otherOwner ? engineDisplayTitle(otherOwner) : '';

  const meta: EngineMetaItem[] = useMemo(() => {
    const items: EngineMetaItem[] = [
      { label: '模型 ID', value: info.modelId, mono: true },
      { label: 'Base URL', value: info.baseUrl, mono: true },
      { label: '上下文', value: formatContextTokens(info.contextTokens) },
      { label: '显存占用', value: `约 ${info.vramGb} GB` },
      { label: '推理后端', value: info.driver },
      { label: '端口', value: `127.0.0.1:${info.port}`, mono: true },
    ];
    if (id === 'swift15') items.push({ label: '视觉能力', value: '支持（图像理解）' });
    if (info.statusSource) items.push({ label: '状态来源', value: info.statusSource, mono: true });
    if (engine?.pid) items.push({ label: '进程 PID', value: String(engine.pid), mono: true });
    if (engine?.startedAt) {
      items.push({
        label: '启动时间',
        value: `${new Date(engine.startedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}${running ? '（运行中）' : ''}`,
      });
    }
    return items;
  }, [engine?.pid, engine?.startedAt, id, info, running]);

  const toastStarted = useCallback(
    (result: EngineActionResult, viaSwitch: boolean) => {
      const url = result.status.baseUrl || info.baseUrl;
      const model = result.status.modelId || info.modelId;
      const stopped = viaSwitch
        ? ((result as EngineSwitchResult).stopped ?? [])
            .map((item) => engineDisplayTitle(item as LocalEngineId))
            .join(' / ')
        : '';
      const prefix = stopped ? `先停止 ${stopped}；` : '';
      push('ok', `${prefix}${defaults.shortName} 已启动（${url} · ${model}）`);
    },
    [defaults.shortName, info.baseUrl, info.modelId, push],
  );

  const runStart = useCallback(
    async (viaSwitch: boolean) => {
      setBusy(viaSwitch ? 'switch' : 'start');
      setStartError(undefined);
      try {
        const result = viaSwitch ? await switchEngine(id) : await startEngine(id, {});
        if (!result.ok) {
          const message = result.error || result.hint || '启动失败：后端未返回具体原因';
          setStartError(message);
          push('err', message);
        } else {
          toastStarted(result, viaSwitch);
          if (result.hint && !viaSwitch) push('info', result.hint);
          refreshModels();
        }
      } catch (err) {
        const message = `启动失败：${describeEngineError(err)}`;
        setStartError(message);
        push('err', message);
        // 旧后端没有 /conflicts 时，start 的 409 也能识别出互斥：引导用户确认切换
        if (err instanceof ApiError && err.status === 409) setConfirmFrom(ownerTitle || '当前占用方');
      } finally {
        setBusy(null);
        onRefresh();
        onConflictsRefresh?.();
      }
    },
    [id, onConflictsRefresh, onRefresh, ownerTitle, push, refreshModels, toastStarted],
  );

  const requestStart = useCallback(() => {
    if (otherOwner) {
      setConfirmFrom(ownerTitle);
      return;
    }
    void runStart(false);
  }, [otherOwner, ownerTitle, runStart]);

  const handleConfirmSwitch = useCallback(() => {
    setConfirmFrom(null);
    void runStart(true);
  }, [runStart]);

  const handleStop = useCallback(async () => {
    setBusy('stop');
    try {
      const result = await stopEngine(id, false);
      if (!result.ok) push('err', result.error || '停止失败：后端未返回具体原因');
      else push('ok', `${defaults.shortName} 已停止，显存已释放`);
    } catch (err) {
      push('err', `停止失败：${describeEngineError(err)}`);
    } finally {
      setBusy(null);
      onRefresh();
      onConflictsRefresh?.();
    }
  }, [defaults.shortName, id, onConflictsRefresh, onRefresh, push]);

  const handleSetDefault = useCallback(async () => {
    setBusy('default');
    try {
      await updateSettings({ defaultChatProviderId: targetProviderId, defaultChatModel: targetModelId });
      refreshModels();
      push('ok', `已设为默认对话模型：${defaults.title}（${targetProviderId} · ${targetModelId}）`);
    } catch (err) {
      push('err', `设置默认模型失败：${(err as Error).message}`);
    } finally {
      setBusy(null);
    }
  }, [defaults.title, push, refreshModels, targetModelId, targetProviderId, updateSettings]);

  const handleCopyBaseUrl = useCallback(() => {
    void copyText(info.baseUrl).then((ok) => push(ok ? 'ok' : 'err', ok ? `已复制 Base URL：${info.baseUrl}` : '复制失败，请手动选择'));
  }, [info.baseUrl, push]);

  const actions = useMemo(
    () => (
      <div className="row wrap" style={{ gap: 6 }}>
        {running ? (
          <Button variant="danger" icon="stop" loading={busy === 'stop'} onClick={() => void handleStop()}>
            停止
          </Button>
        ) : (
          <Button
            variant="primary"
            icon={otherOwner ? 'refresh' : 'play'}
            loading={busy === 'start' || busy === 'switch'}
            disabled={!canCall}
            onClick={requestStart}
            title={
              otherOwner
                ? `会先停止 ${ownerTitle}（POST /api/engines/${id}/switch）`
                : `启动 ${defaults.shortName}（会占用约 ${info.vramGb}GB 显存）`
            }
          >
            {otherOwner ? '切换并启动' : `启动 ${defaults.shortName}`}
          </Button>
        )}
        {running && otherOwner ? (
          <Button
            size="sm"
            variant="ghost"
            icon="refresh"
            loading={busy === 'switch'}
            onClick={requestStart}
            title={`会先停止 ${ownerTitle}，把 GPU 让给 ${defaults.shortName}`}
          >
            切换
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" icon="terminal" onClick={() => setApiDocOpen((value) => !value)} aria-expanded={apiDocOpen}>
          {apiDocOpen ? '收起 API 文档' : '打开 API 文档'}
        </Button>
        <Button size="sm" variant="ghost" icon="refresh" onClick={onRefresh} title="重新读取引擎状态">
          刷新
        </Button>
      </div>
    ),
    [
      apiDocOpen,
      busy,
      canCall,
      defaults.shortName,
      handleStop,
      id,
      info.vramGb,
      onRefresh,
      otherOwner,
      ownerTitle,
      requestStart,
      running,
    ],
  );

  const badge = (() => {
    if (!engine) {
      return (
        <Chip tone="warn" icon="terminal">
          后端未接入
        </Chip>
      );
    }
    if (engine.running) {
      return (
        <Chip tone="ok" icon="bolt">
          运行中
        </Chip>
      );
    }
    if (engine.installed) {
      return (
        <Chip tone="accent" icon="check">
          已就绪 · 未启动
        </Chip>
      );
    }
    return (
      <Chip tone="warn" icon="download">
        控制台未就绪
      </Chip>
    );
  })();

  return (
    <>
      <EngineCard
        kind={id}
        title={defaults.title}
        icon="cpu"
        description={
          id === 'qwen27b'
            ? '本机文本大模型：vLLM 上的 Qwen3.8-27B（OpenAI 兼容），适合长篇中文写作、代码与提示词润色；192K 上下文，启动后占用约 28GB 显存。'
            : '本机多模态模型：Strata 上的 Swift-1.5 IQ3_XXS（OpenAI 兼容），支持图像理解，256K 上下文；启动后占用约 29GB 显存。'
        }
        engine={engine}
        config={config}
        actions={actions}
        meta={meta}
        runningBadge={badge}
        className="eng-local-card"
        uninstalledHint={
          <>
            未找到本机模型控制台（<code>modelctl.cmd</code>）：请确认控制台安装路径，或在下方「模型控制台路径」保存后重试；
            控制台存在但模型文件缺失时，启动会返回中文原因。
          </>
        }
      >
        <div className="eng-local-chips">
          <Chip icon="bolt">上下文 {formatContextTokens(info.contextTokens)}</Chip>
          <Chip icon="cpu">约 {info.vramGb} GB 显存</Chip>
          <Chip tone="warn" icon="bolt">
            需空闲内存 ≥{defaults.memoryGb} GB
          </Chip>
          {id === 'swift15' ? (
            <Chip tone="accent" icon="eye">
              视觉能力
            </Chip>
          ) : null}
          <Chip icon="terminal">{info.driver}</Chip>
          {isDefaultChat ? (
            <Chip tone="ok" icon="check">
              默认对话模型
            </Chip>
          ) : null}
          {external ? <Chip tone="warn">外部实例</Chip> : null}
        </div>

        {!engine ? (
          <div className="eng-banner warn tiny" role="status">
            <Icon name="terminal" size={13} />
            <span>
              当前后端还没返回 <code>{id}</code> 状态（引擎接口未升级到本地模型）：卡片按契约预览，启停按钮已禁用；
              后端交付后每 3 秒轮询会自动恢复。
            </span>
          </div>
        ) : null}

        {startError ? (
          <div className="eng-alert" role="alert">
            <Icon name="close" size={14} />
            <div>
              <strong>最近一次启动失败：</strong>
              <span>{startError}</span>
            </div>
          </div>
        ) : null}

        {otherOwner ? (
          <div className="eng-banner warn" role="status">
            <Icon name="cpu" size={14} />
            <div className="eng-banner-main">
              <strong>GPU 被 {ownerTitle} 占用：启动 {defaults.shortName} 会先停止它。</strong>
              <div className="tiny">
                {conflicts?.conflicts?.find((item) => item.id === otherOwner)?.reason ??
                  '两个引擎不能同时占用显存；确认后调用切换接口，先停占用方再启动本模型。'}
                {conflicts?.conflicts?.length && conflicts.conflicts.length > 1
                  ? ` 冲突项：${conflicts.conflicts.map((item) => item.title).join('、')}。`
                  : ''}
              </div>
            </div>
            <Button size="sm" icon="refresh" loading={busy === 'switch'} onClick={requestStart}>
              切换
            </Button>
          </div>
        ) : running ? (
          <div className="eng-banner info tiny" role="status">
            <Icon name="bolt" size={13} />
            <span>
              正在占用约 {info.vramGb}GB 显存：ComfyUI 此时启动会被后端拒绝（409，需 force 或先停止本模型）。
              出图前先在这里点「停止」，显存释放后再去图像页。
            </span>
          </div>
        ) : null}

        <div className="eng-local-row">
          <Button
            size="sm"
            icon="check"
            loading={busy === 'default'}
            disabled={!canSetDefault || isDefaultChat}
            onClick={() => void handleSetDefault()}
            title={
              canSetDefault
                ? `写入默认对话模型：PATCH /api/settings { defaultChatProviderId: "${targetProviderId}", defaultChatModel: "${targetModelId}" }`
                : '启动一次后会自动注册本地厂商，或先在对话页选择该模型'
            }
          >
            {isDefaultChat ? '已是默认对话模型' : '设为默认对话模型'}
          </Button>
          <Button size="sm" variant="ghost" icon="chat" onClick={() => onNavigate('/chat')}>
            去对话页
          </Button>
          <Button size="sm" variant="ghost" icon="copy" onClick={handleCopyBaseUrl} title={info.baseUrl}>
            复制 Base URL
          </Button>
          <span className="spacer" />
          <span className="tiny muted">
            {running ? `日志来自 modelctl · ${info.consoleId}` : `启动命令由 ${info.consoleId} 托管（modelctl.cmd）`}
          </span>
        </div>

        {apiDocOpen ? (
          <div className="eng-api-doc">
            <div className="eng-api-doc-head">
              <Icon name="book" size={13} />
              <strong>API 文档</strong>
              <span className="tiny muted">OpenAI 兼容 · Base URL {info.baseUrl}</span>
              <span className="spacer" />
              <Button
                size="sm"
                variant="ghost"
                icon="copy"
                onClick={() => {
                  const text = apiDocLines(id, info.baseUrl, info.modelId, id === 'swift15').join('\n');
                  void copyText(text).then((ok) => push(ok ? 'ok' : 'err', ok ? 'curl 示例已复制' : '复制失败，请手动选择'));
                }}
              >
                复制示例
              </Button>
            </div>
            <pre className="eng-api-doc-pre">{apiDocLines(id, info.baseUrl, info.modelId, id === 'swift15').join('\n')}</pre>
            <div className="tiny muted">
              模型 id：<code>{info.modelId}</code>；健康检查 <code>{info.baseUrl}/models</code>。
              启动后星巢会自动注册厂商 <code>{info.providerId}</code>，对话页即可直接选择。
            </div>
          </div>
        ) : null}

        <EngineLogs id={id} lines={engine?.logTail} tick={tick} />
      </EngineCard>

      <Modal
        open={confirmFrom !== null}
        onClose={() => setConfirmFrom(null)}
        title={`切换 GPU 给 ${defaults.shortName}？`}
        width={560}
        footer={
          <>
            <span className="field-hint">
              互斥原因：ComfyUI（8191）与本地大模型共用同一块显卡，两个同时启动会 OOM。
            </span>
            <span className="spacer" />
            <Button size="sm" variant="ghost" onClick={() => setConfirmFrom(null)} disabled={busy === 'switch'}>
              取消
            </Button>
            <Button size="sm" variant="primary" icon="refresh" loading={busy === 'switch'} onClick={handleConfirmSwitch}>
              确认切换并启动
            </Button>
          </>
        }
      >
        <div className="stack" style={{ gap: 10 }}>
          <div className="eng-banner warn" role="alert">
            <Icon name="cpu" size={14} />
            <span>
              会先停止当前占用方（{confirmFrom || ownerTitle || 'ComfyUI 或另一个本地模型'}），再启动 {defaults.title}。
              调用 <code>POST /api/engines/{id}/switch</code>。
            </span>
          </div>
          <div className="tiny muted">
            启动后占用约 {info.vramGb}GB 显存（{formatContextTokens(info.contextTokens)} 上下文）；之后要出图，需要回到本页停止
            本模型，或在 ComfyUI 卡上点「强制启动」（会先停本地模型）。
          </div>
        </div>
      </Modal>
    </>
  );
}
