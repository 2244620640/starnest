import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Chip, useToast } from '../ui.tsx';
import { Icon } from '../icons.tsx';
import type { EngineConfig, EngineStatus } from '../../../shared/types.ts';
import { resolveComfyBaseUrl } from './engineApi.ts';

type FrameLoadState = 'idle' | 'loading' | 'loaded' | 'slow' | 'blocked';

/**
 * ComfyUI 原生界面 iframe（页面内嵌）。
 * - 未运行：展示启动引导（启动按钮 + 3 步说明 + 上次失败原因）
 * - 已运行：工具栏（刷新 / 新窗口 / 全屏）+ iframe（≥920px，窄屏 70vh）
 * - 加载失败 / 被安全头拒绝：浮层提示「用新窗口打开」，仍保留 iframe 便于重试
 */
export function ComfyAppFrame({
  engine,
  config,
  canStart,
  starting,
  startError,
  onStart,
}: {
  engine?: EngineStatus;
  config: EngineConfig;
  canStart: boolean;
  starting: boolean;
  startError?: string;
  onStart: () => void;
}) {
  const { push } = useToast();
  const url = resolveComfyBaseUrl(engine, config);
  const running = Boolean(engine?.running && url);
  const [reloadKey, setReloadKey] = useState(0);
  const [loadState, setLoadState] = useState<FrameLoadState>('idle');
  const [pseudoFull, setPseudoFull] = useState(false);
  const [nativeFull, setNativeFull] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!running) {
      setLoadState('idle');
      return;
    }
    setLoadState('loading');
    const timer = window.setTimeout(() => {
      setLoadState((prev) => (prev === 'loaded' ? prev : 'slow'));
    }, 12_000);
    return () => window.clearTimeout(timer);
  }, [running, url, reloadKey]);

  useEffect(() => {
    const onChange = () => setNativeFull(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  useEffect(() => {
    if (!pseudoFull) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPseudoFull(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pseudoFull]);

  const handleFrameLoad = useCallback(() => {
    const frame = iframeRef.current;
    let blank = false;
    try {
      // 跨域时 contentDocument 为 null（说明真实页面已加载）；同源空白多半是被拒绝嵌入。
      const doc = frame?.contentDocument;
      if (doc && (!doc.body || doc.body.innerText.trim().length === 0)) blank = true;
    } catch {
      blank = false;
    }
    setLoadState(blank ? 'blocked' : 'loaded');
  }, []);

  const refreshFrame = useCallback(() => {
    setLoadState('loading');
    setReloadKey((value) => value + 1);
  }, []);

  const openExternal = useCallback(() => {
    if (!url) return;
    const win = window.open(url, '_blank', 'noopener,noreferrer');
    if (!win) push('err', '浏览器拦截了新窗口：请允许弹窗后重试，或直接访问 ' + url);
  }, [push, url]);

  const toggleFullscreen = useCallback(async () => {
    const node = shellRef.current;
    if (!node) return;
    if (document.fullscreenElement) {
      try {
        await document.exitFullscreen();
      } catch {
        /* 忽略退出失败 */
      }
      return;
    }
    if (pseudoFull) {
      setPseudoFull(false);
      return;
    }
    try {
      await node.requestFullscreen();
    } catch {
      setPseudoFull(true);
      push('info', '当前环境不支持原生全屏，已切换为页面内全屏（按 Esc 退出）');
    }
  }, [pseudoFull, push]);

  return (
    <div id="eng-comfy-app" className="eng-anchor">
      <section className="card eng-card eng-frame-card">
        <div className="eng-card-head">
          <span className="eng-card-icon" aria-hidden>
            <Icon name="eye" size={18} />
          </span>
          <div className="eng-card-heading">
            <div className="row wrap" style={{ gap: 8 }}>
              <h2 className="eng-card-title">ComfyUI 原生界面</h2>
              <Chip tone={running ? 'ok' : 'default'} icon={running ? 'bolt' : 'terminal'}>
                {running ? '内嵌运行中' : '等待启动'}
              </Chip>
            </div>
            <div className="eng-card-sub">
              直接在这里搭工作流、调参、跑队列；无需另开浏览器。模板与图像 / 视频页共用同一套 API。
            </div>
          </div>
          {running ? (
            <div className="eng-card-actions">
              <span className="eng-frame-url mono" title={url}>
                {url}
              </span>
              <Button size="sm" variant="ghost" icon="refresh" onClick={refreshFrame} title="重新加载 iframe">
                刷新界面
              </Button>
              <Button size="sm" variant="ghost" icon="send" onClick={openExternal} title="在新窗口打开原生界面">
                新窗口打开
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon="eye"
                onClick={() => void toggleFullscreen()}
                title={nativeFull || pseudoFull ? '退出全屏（Esc）' : '全屏查看'}
              >
                {nativeFull || pseudoFull ? '退出全屏' : '全屏'}
              </Button>
            </div>
          ) : null}
        </div>

        {running ? (
          <>
            <div
              ref={shellRef}
              className={`eng-frame-shell ${pseudoFull ? 'fill' : ''}`}
              data-load-state={loadState}
            >
              <div className="eng-frame-scroll">
                <iframe
                  key={`${url}-${reloadKey}`}
                  ref={iframeRef}
                  src={url}
                  title="ComfyUI 原生界面"
                  onLoad={handleFrameLoad}
                  allow="clipboard-read; clipboard-write; fullscreen"
                  referrerPolicy="no-referrer"
                />
              </div>
              {loadState === 'loading' || loadState === 'slow' ? (
                <div className="eng-frame-loading" role="status">
                  <span className="spinner" />
                  <div>
                    <strong>{loadState === 'slow' ? 'ComfyUI 界面响应较慢…' : '正在加载 ComfyUI 原生界面…'}</strong>
                    <div className="tiny muted">
                      {loadState === 'slow'
                        ? '首次启动需要加载前端与节点信息，通常 10–60 秒；若一直空白，请用「新窗口打开」排查。'
                        : '进程已启动，正在等待 ComfyUI 前端就绪。'}
                    </div>
                  </div>
                  <div className="row" style={{ gap: 8 }}>
                    <Button size="sm" icon="refresh" onClick={refreshFrame}>
                      重试加载
                    </Button>
                    <Button size="sm" variant="ghost" icon="send" onClick={openExternal}>
                      新窗口打开
                    </Button>
                  </div>
                </div>
              ) : null}
              {loadState === 'blocked' ? (
                <div className="eng-frame-blocked" role="alert">
                  <div className="row" style={{ gap: 8 }}>
                    <Icon name="close" size={15} />
                    <strong>内嵌加载失败</strong>
                  </div>
                  <div className="tiny">
                    ComfyUI 可能禁止被 iframe 嵌入，或页面尚未响应。请用「新窗口打开」直接访问 {url}；也可以检查端口与后端日志。
                  </div>
                  <div className="row wrap" style={{ gap: 8 }}>
                    <Button size="sm" variant="primary" icon="send" onClick={openExternal}>
                      新窗口打开
                    </Button>
                    <Button size="sm" icon="refresh" onClick={refreshFrame}>
                      重新加载
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
            <div className="tiny muted eng-frame-hint">
              iframe 直接指向后端返回的 <code>status.baseUrl</code>：{url}。若界面空白 / 提示拒绝连接，多半是 ComfyUI
              的安全头或端口不一致，用「新窗口打开」即可；窗口内 Ctrl+滚轮可缩放工作流。
            </div>
          </>
        ) : (
          <div className="eng-frame-empty">
            <div className="row" style={{ gap: 8 }}>
              <Icon name="image" size={18} />
              <strong>ComfyUI 还没有运行</strong>
            </div>
            <ol className="eng-frame-steps">
              <li>确认下方「启动配置」里的目录与 Python 路径正确（可点「自动探测」）。</li>
              <li>点「启动 ComfyUI」，后端会拉起 Python 进程并等待端口监听。</li>
              <li>启动成功后此区域自动出现原生界面，可直接拖节点、改参数、点击 Queue Prompt。</li>
            </ol>
            {startError ? (
              <div className="eng-alert" role="alert">
                <Icon name="close" size={14} />
                <div>
                  <strong>上次启动失败：</strong>
                  <span>{startError}</span>
                </div>
              </div>
            ) : null}
            <div className="row wrap" style={{ gap: 8 }}>
              <Button variant="primary" icon="play" loading={starting} onClick={onStart} disabled={!canStart}>
                启动 ComfyUI
              </Button>
              <span className="tiny muted">
                首次启动通常需要 10–60 秒（加载自定义节点）；CPU 出图分钟级属正常。
              </span>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
