import type { ReactNode } from 'react';
import { Chip } from '../ui.tsx';
import { Icon, type IconName } from '../icons.tsx';
import { formatRelative } from '../../lib/api.ts';
import type { EngineConfig, EngineId, EngineStatus } from '../../../shared/types.ts';
import {
  LOCAL_ENGINE_DEFAULTS,
  formatContextTokens,
  localEngineInfo,
  type EngineStatusRich,
} from './engineApi.ts';

/** 引擎卡片的元信息项（版本 / 端口 / 路径 / Python / 进程） */
export interface EngineMetaItem {
  label: string;
  value: ReactNode;
  /** hover 时展示完整路径 */
  title?: string;
  mono?: boolean;
}

export function engineMetaItems(engine: EngineStatus | undefined, kind: EngineId, config?: EngineConfig): EngineMetaItem[] {
  const items: EngineMetaItem[] = [];

  // 本地大模型（Qwen / Swift）：展示模型 id、Base URL、上下文、显存、推理后端
  if (kind === 'qwen27b' || kind === 'swift15') {
    const rich = engine as EngineStatusRich | undefined;
    const defaults = LOCAL_ENGINE_DEFAULTS[kind];
    const info = localEngineInfo(kind, rich);
    items.push({ label: '模型 ID', value: info.modelId, mono: true });
    items.push({ label: 'Base URL', value: info.baseUrl || defaults.baseUrl, mono: true });
    items.push({ label: '上下文', value: formatContextTokens(info.contextTokens) });
    items.push({ label: '显存占用', value: `约 ${info.vramGb} GB` });
    items.push({ label: '推理后端', value: info.driver || defaults.driver });
    items.push({ label: '端口', value: `127.0.0.1:${info.port}`, mono: true });
    if (kind === 'swift15') items.push({ label: '视觉能力', value: '支持（图像理解）' });
    if (info.statusSource) items.push({ label: '状态来源', value: info.statusSource, mono: true });
    if (rich?.maxContext) items.push({ label: '运行时上下文', value: formatContextTokens(rich.maxContext) });
    if (engine?.pid) items.push({ label: '进程 PID', value: String(engine.pid), mono: true });
    if (engine?.startedAt) {
      items.push({ label: '启动时间', value: `${formatRelative(engine.startedAt)}${engine.running ? '（运行中）' : ''}` });
    }
    return items;
  }

  items.push({ label: '版本', value: engine?.version || '—' });

  if (kind === 'comfyui') {
    const port = engine?.port ?? config?.comfyPort;
    items.push({ label: '端口', value: port ? `127.0.0.1:${port}` : '—', mono: true });
  }

  const path = engine?.path || (kind === 'comfyui' ? config?.comfyDir : config?.blenderPath) || '';
  items.push({ label: '安装路径', value: path || '—', title: path || undefined, mono: true });

  if (kind === 'comfyui') {
    const pythonPath = engine?.pythonPath || config?.comfyPython || '';
    items.push({ label: 'Python', value: pythonPath || '—', title: pythonPath || undefined, mono: true });
  }

  if (engine?.baseUrl) items.push({ label: 'Base URL', value: engine.baseUrl, mono: true });
  if (engine?.pid) items.push({ label: '进程 PID', value: String(engine.pid), mono: true });
  if (engine?.startedAt) {
    items.push({ label: '启动时间', value: `${formatRelative(engine.startedAt)}${engine.running ? '（运行中）' : ''}` });
  }
  return items;
}

/** 状态徽标：运行中 / 已安装 · 未启动 / 未安装 / 后端未接入 */
export function EngineStatusBadge({ engine }: { engine?: EngineStatus }) {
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
        已安装 · 未启动
      </Chip>
    );
  }
  return <Chip icon="download">未安装</Chip>;
}

/**
 * 引擎主卡片外壳：标题 + 状态徽标 + 元信息 + 错误条 + 子内容。
 * ComfyUI / Blender 两张卡共用，避免样式分叉。
 */
export function EngineCard({
  kind,
  title,
  icon,
  description,
  engine,
  config,
  actions,
  children,
  className = '',
  meta,
  uninstalledHint,
  runningBadge,
}: {
  kind: EngineId;
  title: string;
  icon: IconName;
  description?: ReactNode;
  engine?: EngineStatus;
  config?: EngineConfig;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  /** 覆盖默认元信息（本地大模型卡用） */
  meta?: EngineMetaItem[];
  /** 覆盖「未检测到…」提示条文案 */
  uninstalledHint?: ReactNode;
  /** 覆盖右上角运行态徽标 */
  runningBadge?: ReactNode;
}) {
  const items = meta ?? engineMetaItems(engine, kind, config);
  return (
    <section className={`card eng-card ${className}`} data-engine={kind}>
      <div className="eng-card-head">
        <span className="eng-card-icon" aria-hidden>
          <Icon name={icon} size={18} />
        </span>
        <div className="eng-card-heading">
          <div className="row wrap" style={{ gap: 8 }}>
            <h2 className="eng-card-title">{title}</h2>
            {runningBadge ?? <EngineStatusBadge engine={engine} />}
            {engine?.running ? <span className="dot" aria-hidden /> : null}
          </div>
          {description ? <div className="eng-card-sub">{description}</div> : null}
        </div>
        {actions ? <div className="eng-card-actions">{actions}</div> : null}
      </div>

      {/* 未安装时不要把「找不到控制台/路径」当错误红条展示（本机根本没装，属于正常状态） */}
      {engine?.lastError && (engine.installed || engine.running) ? (
        <div className="eng-alert" role="alert">
          <Icon name="close" size={14} />
          <div>
            <strong>最近一次错误：</strong>
            <span>{engine.lastError}</span>
          </div>
        </div>
      ) : null}

      {engine && !engine.installed && !engine.running ? (
        <div className="eng-banner info tiny" role="status">
          <Icon name="download" size={14} />
          <span>
            {uninstalledHint ?? (
              <>
                未在常见位置检测到 {title}：可在下方填写安装路径并保存，或点「自动探测」扫描本机；已安装但未识别时也可以直接尝试启动。
              </>
            )}
          </span>
        </div>
      ) : null}

      <div className="eng-meta">
        {items.map((item) => (
          <div className="eng-meta-item" key={item.label}>
            <span className="eng-meta-label">{item.label}</span>
            <span
              className={`eng-meta-value ${item.mono ? 'mono' : ''}`}
              title={item.title ?? (typeof item.value === 'string' ? item.value : undefined)}
            >
              {item.value}
            </span>
          </div>
        ))}
      </div>

      {children}
    </section>
  );
}
