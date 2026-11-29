import { useMemo, useState } from 'react';
import { useApp } from '../lib/appContext.tsx';
import { navigate } from '../lib/router.ts';
import { get, post, formatRelative, loadLocal, saveLocal } from '../lib/api.ts';
import { Button, Card, Chip, Empty, Stat, useAsync, useToast } from '../components/ui.tsx';
import { Icon, type IconName } from '../components/icons.tsx';
import {
  LOCAL_ENGINE_DEFAULTS,
  LOCAL_ENGINE_IDS,
  type EnginesPayload,
  type LocalEngineId,
  describeEngineError,
  engineDisplayTitle,
  fetchConflicts,
  fetchEngineList,
  formatContextTokens,
  localEngineInfo,
  startEngine as startLocalEngineApi,
  switchEngine,
} from '../components/engines/engineApi.ts';
import { ROOMMATE_BY_ID } from '../../shared/characters.ts';
import type { Conversation, DashboardStats, ProviderConfig } from '../../shared/types.ts';
import '../styles/engines.css';

interface HouseSnapshot {
  timePhase: 'morning' | 'day' | 'dusk' | 'night';
  present: Array<{
    roommateId: string;
    spotId: string;
    action: string;
    bubble: { text: string } | null;
  }>;
}

const PHASE_LABEL: Record<string, string> = { morning: '清晨', day: '白天', dusk: '黄昏', night: '夜晚' };
const ACTION_LABEL: Record<string, string> = {
  idle: '在发呆',
  walk: '在走动',
  talk: '在说话',
  sleep: '睡着了',
  read: '在看书',
  tea: '在喝茶',
  stretch: '在伸懒腰',
  phone: '在看手机',
  window: '在看窗外',
};

const QUICK_ACTIONS: Array<{ label: string; desc: string; icon: IconName; path: string }> = [
  { label: '开始对话', desc: '多模型流式对话', icon: 'chat', path: '/chat' },
  { label: '处理文档', desc: 'PDF / Word / 表格', icon: 'doc', path: '/docs' },
  { label: '写代码', desc: '工作区与 AI 补丁', icon: 'code', path: '/code' },
  { label: '生成图像', desc: 'ComfyUI / 厂商 API', icon: 'image', path: '/image' },
  { label: '生成视频', desc: '文生视频与队列', icon: 'video', path: '/video' },
  { label: '3D 渲染', desc: 'Blender 无头出图', icon: 'cube', path: '/3d' },
  { label: '创作画廊', desc: '生成物集中浏览与复用', icon: 'eye', path: '/gallery' },
  { label: '会动的小屋', desc: 'fish-house 主题壁纸', icon: 'door', path: '/house' },
  { label: '联网创作', desc: '浏览器查资料自动出图', icon: 'spark', path: '/chat?agent=1' },
  { label: '本地引擎', desc: '启停本地模型 / ComfyUI / Blender', icon: 'cpu', path: '/engines' },
];

function greeting(): string {
  const hour = new Date().getHours();
  if (hour < 5) return '夜深了';
  if (hour < 11) return '早上好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

export default function DashboardPage() {
  const { settings, models, ready, refreshModels } = useApp();
  const stats = useAsync(() => get<DashboardStats>('/api/dashboard'), []);
  const conversations = useAsync(() => get<Array<Conversation & { messageCount: number; preview: string }>>('/api/conversations'), []);
  const providers = useAsync(() => get<Array<ProviderConfig & { hasKey: boolean; keyPreview: string }>>('/api/providers'), []);
  const house = useAsync(() => get<HouseSnapshot>('/api/dorm/house'), []);
  const engineSnapshot = useAsync<EnginesPayload>(() => fetchEngineList(), []);
  const { push } = useToast();
  const [engineBusy, setEngineBusy] = useState<string | null>(null);
  const startEngine = async (id: 'comfyui' | 'blender') => {
    setEngineBusy(id);
    try {
      const result = await post<{ ok?: boolean; status?: { baseUrl?: string } }>(`/api/engines/${id}/start`, {});
      push('ok', id === 'comfyui' ? `ComfyUI 已启动${result.status?.baseUrl ? `（${result.status.baseUrl}）` : ''}` : 'Blender 已启动');
    } catch (err) {
      push('err', `启动失败：${(err as Error).message}`);
    } finally {
      setEngineBusy(null);
      engineSnapshot.reload();
    }
  };

  /**
   * 首页一键启动本地大模型：先读 /api/engines/conflicts，
   * 若 GPU 被 ComfyUI / 另一个模型占用则走 switch（后端先停占用方），否则 start。
   * 成功后 toast 显示 Base URL 与模型 id（便于直接填到别的工具里）。
   */
  const startLocalModel = async (id: LocalEngineId) => {
    setEngineBusy(id);
    const info = LOCAL_ENGINE_DEFAULTS[id];
    try {
      const conflicts = await fetchConflicts().catch(() => null);
      const owner = conflicts?.gpuOwner && conflicts.gpuOwner !== id ? conflicts.gpuOwner : null;
      const result = owner ? await switchEngine(id) : await startLocalEngineApi(id, {});
      if (!result.ok) {
        push('err', result.error || `${info.shortName} 启动失败：后端未返回具体原因`);
        return;
      }
      const url = result.status.baseUrl || info.baseUrl;
      const model = result.status.modelId || info.modelId;
      const prefix = owner ? `已先停止 ${engineDisplayTitle(owner)}，` : '';
      push('ok', `${prefix}${info.shortName} 已启动（${url} · ${model}）`);
      refreshModels();
    } catch (err) {
      push('err', `${info.shortName} 启动失败：${describeEngineError(err)}`);
    } finally {
      setEngineBusy(null);
      engineSnapshot.reload();
    }
  };

  const localEngines = LOCAL_ENGINE_IDS.map((id) => {
    const status = (engineSnapshot.data?.engines ?? []).find((item) => item.id === id);
    return { id, status, info: localEngineInfo(id, status) };
  });
  // 未安装控制台/模型的本机不展示这两行：只显示真正可用的本地大模型（没有就整卡隐藏）
  const visibleLocalEngines = localEngines.filter(({ status }) => Boolean(status && (status.installed || status.running)));

  const dismissOnboard = useMemo(() => loadLocal('onboard.dismissed', false), []);

  const today = new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
  const recent = (conversations.data ?? []).slice(0, 4);
  const present = house.data?.present ?? [];
  const configured = (providers.data ?? []).filter((p) => p.hasKey).length;
  const totalOutputs = (stats.data?.images ?? 0) + (stats.data?.videos ?? 0) + (stats.data?.renders ?? 0);
  const showOnboard = ready && !dismissOnboard && configured === 0 && models.length > 0;

  return (
    <div className="page">
      <header className="row between wrap" style={{ alignItems: 'flex-end', paddingTop: 6 }}>
        <div>
          <div className="tiny muted">{today}</div>
          <h1 style={{ fontSize: 25, fontWeight: 600, letterSpacing: '-0.03em', marginTop: 2 }}>
            {greeting()}，{settings.userName || '旅行者'}
          </h1>
          <div className="tiny muted" style={{ marginTop: 3 }}>
            {stats.data
              ? `${stats.data.messages} 次往来 · ${totalOutputs} 件作品 · 小屋 ${present.length} 人在场`
              : '正在读取工作台状态…'}
          </div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <Button variant="primary" icon="spark" onClick={() => navigate('/chat')}>
            开始创作
          </Button>
          <Button icon="door" onClick={() => navigate('/dorm')}>
            回宿舍
          </Button>
          <Button icon="play" loading={engineBusy === 'comfyui'} onClick={() => void startEngine('comfyui')} title="启动本地 ComfyUI（默认 GPU 实例），启动后图像/视频页直接可用">
            启动 ComfyUI
          </Button>
          <Button icon="cube" loading={engineBusy === 'blender'} onClick={() => void startEngine('blender')} title="启动 Blender GUI">
            启动 Blender
          </Button>
          <Button icon="cpu" onClick={() => navigate('/engines')}>
            引擎工作台
          </Button>
        </div>
      </header>

      <div
        className="card"
        style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 0, padding: 0 }}
      >
        {[
          { label: '对话往来', value: stats.data?.messages ?? 0 },
          { label: '文档处理', value: stats.data?.docs ?? 0 },
          { label: '生成作品', value: totalOutputs },
          { label: '小屋在场', value: present.length },
        ].map((item, index) => (
          <div
            key={item.label}
            style={{
              padding: '14px 18px',
              borderLeft: index === 0 ? 'none' : '1px solid var(--line)',
            }}
          >
            <Stat label={item.label} value={item.value} />
          </div>
        ))}
      </div>

      {visibleLocalEngines.length ? (
      <Card
        title={
          <>
            <Icon name="cpu" size={14} /> 本地引擎
          </>
        }
        extra={
          <>
            <span className="tiny muted">GPU 互斥：本地模型与 ComfyUI 不能同时占用显存</span>
            <Button size="sm" variant="ghost" icon="gear" onClick={() => navigate('/engines')}>
              引擎工作台
            </Button>
          </>
        }
      >
        <div className="eng-dash-list">
          {visibleLocalEngines.map(({ id, status, info }) => {
            const running = Boolean(status?.running);
            const installed = status ? status.installed : undefined;
            return (
              <div className="eng-dash-row" key={id} data-engine={id}>
                <span className={`dot ${running ? '' : 'off'}`} aria-hidden />
                <div className="eng-dash-main">
                  <div className="row wrap" style={{ gap: 6 }}>
                    <strong>{info.title}</strong>
                    <Chip tone={running ? 'ok' : status ? (installed ? 'default' : 'warn') : 'warn'} icon={running ? 'bolt' : 'cpu'}>
                      {running ? '运行中' : status ? (installed ? '已就绪 · 未启动' : '控制台未就绪') : '后端未接入'}
                    </Chip>
                    {id === 'swift15' ? (
                      <Chip tone="accent" icon="eye">
                        视觉
                      </Chip>
                    ) : null}
                  </div>
                  <div className="tiny muted">
                    {info.baseUrl} · {formatContextTokens(info.contextTokens)} 上下文 · 约 {info.vramGb}GB 显存
                    {running ? ` · 模型 ${info.modelId}` : ''}
                  </div>
                </div>
                <span className="spacer" />
                <Button
                  size="sm"
                  variant={running ? 'ghost' : 'primary'}
                  icon={running ? 'chat' : 'play'}
                  loading={engineBusy === id}
                  onClick={() => (running ? navigate('/chat') : void startLocalModel(id))}
                  title={
                    running
                      ? `已运行在 ${info.baseUrl}，去对话页选择模型 ${info.modelId}`
                      : `启动 ${info.title}：若 GPU 被 ComfyUI / 另一模型占用，会先停止占用方再启动`
                  }
                >
                  {running ? '去对话' : `启动 ${info.shortName}`}
                </Button>
              </div>
            );
          })}
        </div>
        <div className="tiny muted" style={{ marginTop: 8 }}>
          成功后会自动注册本地厂商（<code>qwen-local</code> / <code>swift-local</code>），可在「设置 → 默认模型」设为默认对话模型；
          更细的启停、日志与 curl 示例在「引擎工作台」。
        </div>
      </Card>
      ) : null}

      {showOnboard ? (
        <Card
          title={
            <>
              <Icon name="bolt" size={14} /> 三步开始
            </>
          }
          extra={
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                saveLocal('onboard.dismissed', true);
                window.location.reload();
              }}
            >
              知道了
            </Button>
          }
        >
          <div className="grid grid-3">
            <div className="stack" style={{ gap: 6 }}>
              <Chip tone="accent">01</Chip>
              <strong style={{ fontWeight: 500 }}>接一个模型</strong>
              <span className="tiny muted">演示引擎已可用；填任意厂商 Key 或启动本地 Ollama 即可切换真实模型。</span>
              <Button size="sm" onClick={() => navigate('/settings')} icon="gear" style={{ justifySelf: 'start' }}>
                去设置
              </Button>
            </div>
            <div className="stack" style={{ gap: 6 }}>
              <Chip tone="accent">02</Chip>
              <strong style={{ fontWeight: 500 }}>把素材丢进来</strong>
              <span className="tiny muted">文档、参考图、工作区代码都落在本机 data/ 目录，不上传云端。</span>
              <Button size="sm" onClick={() => navigate('/docs')} icon="upload" style={{ justifySelf: 'start' }}>
                处理文档
              </Button>
            </div>
            <div className="stack" style={{ gap: 6 }}>
              <Chip tone="accent">03</Chip>
              <strong style={{ fontWeight: 500 }}>去小屋坐坐</strong>
              <span className="tiny muted">9 位住客在这里生活：会自己走动、看书、喝茶，聊天时会抬头回应你。</span>
              <Button size="sm" onClick={() => navigate('/dorm')} icon="heart" style={{ justifySelf: 'start' }}>
                去小屋
              </Button>
            </div>
          </div>
        </Card>
      ) : null}

      <div className="grid grid-2" style={{ alignItems: 'start' }}>
        <Card
          title={
            <>
              <Icon name="chat" size={14} /> 继续对话
            </>
          }
          extra={
            <Button size="sm" variant="ghost" onClick={() => navigate('/chat')}>
              全部
            </Button>
          }
        >
          {recent.length ? (
            <div className="doc-list">
              {recent.map((conversation) => (
                <div key={conversation.id} className="doc-item" onClick={() => navigate(`/chat?c=${conversation.id}`)}>
                  <div className="doc-icon">{conversation.messageCount}</div>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="conv-title">{conversation.title}</div>
                    <div className="conv-preview">{conversation.preview || '还没有消息'}</div>
                  </div>
                  <span className="tiny muted nowrap">{formatRelative(conversation.updatedAt)}</span>
                </div>
              ))}
            </div>
          ) : (
            <Empty
              icon="chat"
              title="还没有对话"
              description="从任意模型开始第一次对话"
              action={
                <Button size="sm" onClick={() => navigate('/chat')}>
                  新建对话
                </Button>
              }
            />
          )}
        </Card>

        <Card
          title={
            <>
              <Icon name="heart" size={14} /> 小屋此刻
            </>
          }
          extra={
            <Button size="sm" variant="ghost" onClick={() => navigate('/dorm')}>
              进入
            </Button>
          }
        >
          <div className="stack">
            <div className="row between tiny muted">
              <span>{PHASE_LABEL[house.data?.timePhase ?? 'day'] ?? '白天'} · 星巢小屋</span>
              <span>{present.length} 人在场</span>
            </div>
            <div className="stack" style={{ gap: 7 }}>
              {present.slice(0, 4).map((character) => {
                const def = ROOMMATE_BY_ID.get(character.roommateId);
                return (
                  <div key={character.roommateId} className="row between" style={{ gap: 8 }}>
                    <span className="row" style={{ gap: 6, fontSize: 12.5, minWidth: 0 }}>
                      <span className="dot" />
                      <span className="nowrap">{def?.name ?? character.roommateId}</span>
                      <span className="tiny muted nowrap">{ACTION_LABEL[character.action] ?? character.action}</span>
                    </span>
                    <span className="tiny muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 190 }}>
                      {character.bubble?.text || '——'}
                    </span>
                  </div>
                );
              })}
              {present.length === 0 ? <span className="tiny muted">大家都回房了，去小屋看看吧。</span> : null}
            </div>
          </div>
        </Card>
      </div>

      <Card title={<><Icon name="spark" size={14} /> 快捷开始</>} tight>
        <div className="grid grid-3" style={{ gap: 4 }}>
          {QUICK_ACTIONS.map((action) => (
            <button
              key={action.path}
              className="doc-item"
              style={{ textAlign: 'left', width: '100%', border: 'none', background: 'none' }}
              onClick={() => navigate(action.path)}
            >
              <div className="doc-icon" style={{ background: 'transparent' }}>
                <Icon name={action.icon} size={14} />
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 12.8, fontWeight: 500 }}>{action.label}</div>
                <div className="tiny muted">{action.desc}</div>
              </div>
              <span className="spacer" />
              <Icon name="spark" size={12} style={{ opacity: 0.25 }} />
            </button>
          ))}
        </div>
      </Card>

      <Card
        title={
          <>
            <Icon name="cpu" size={14} /> 模型状态
          </>
        }
        extra={
          <Button size="sm" variant="ghost" onClick={() => navigate('/settings')}>
            管理
          </Button>
        }
      >
        <div className="stack" style={{ gap: 6 }}>
          <div className="row between tiny muted">
            <span>可用模型 {models.length} 个</span>
            <span>{configured} 个厂商已填密钥</span>
          </div>
          {(providers.data ?? []).slice(0, 5).map((provider) => (
            <div key={provider.id} className="row between">
              <span className="row" style={{ gap: 7, fontSize: 12.5 }}>
                <span className={`dot ${provider.hasKey || provider.kind === 'mock' ? '' : 'off'}`} />
                {provider.name}
              </span>
              <span className="tiny muted">
                {provider.kind === 'mock' ? '内置演示' : provider.hasKey ? provider.keyPreview : '待填密钥'}
              </span>
            </div>
          ))}
        </div>
      </Card>

      <Card title={<><Icon name="bolt" size={14} /> 最近动态</>}>
        <div className="grid grid-2">
          {(stats.data?.activities ?? []).slice(0, 6).map((activity) => (
            <div key={activity.id} className="row" style={{ gap: 7, fontSize: 12.5, color: 'var(--text-2)' }}>
              <Icon
                name={activity.kind === 'chat' ? 'chat' : activity.kind === 'image' ? 'image' : activity.kind === 'dorm' ? 'heart' : 'spark'}
                size={12}
              />
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {activity.text}
              </span>
              <span className="tiny muted nowrap">{formatRelative(activity.at)}</span>
            </div>
          ))}
          {!stats.data?.activities.length ? <span className="tiny muted">还没有动态，去创作吧。</span> : null}
        </div>
      </Card>
    </div>
  );
}
