import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PetPack } from '../../shared/types.ts';
import { get, post } from '../lib/api.ts';
import { pickAction, SpritePlayer } from '../lib/pets.tsx';
import { Button, Card, Chip, Empty, Field, useToast } from './ui.tsx';
import { Icon } from './icons.tsx';

export const PET_LICENSE = {
  repo: 'https://github.com/hunmer/aboutme-pets',
  crosspet: 'https://github.com/lokicorvus/crosspet',
  license: 'CC BY-NC-SA 4.0',
  licenseUrl: 'https://creativecommons.org/licenses/by-nc-sa/4.0/',
};

interface PetStatus {
  running: boolean;
  packs: number;
  actions: number;
  log: string;
}

export interface PetPackPanelProps {
  packs: PetPack[];
  notices: string[];
  loading: boolean;
  /** { roommateId: packId } */
  skins: Record<string, string>;
  roommates: Array<{ id: string; name: string; displayName?: string }>;
  defaultRoommateId: string;
  /** 为住客换肤（packId = null 表示恢复默认立绘） */
  onAssignSkin: (roommateId: string, packId: string | null) => Promise<void>;
  /** 重新拉取 /api/pets */
  onRefreshPacks: () => void | Promise<void>;
}

/**
 * 桌宠素材包管理：展示 /api/pets 的素材包、预览动作、给住客换皮肤。
 * 素材来自 hunmer/aboutme-pets（基础立绘 lokicorvus/crosspet），CC BY-NC-SA 4.0，禁止商用。
 */
export function PetPackPanel({
  packs,
  notices,
  loading,
  skins,
  roommates,
  defaultRoommateId,
  onAssignSkin,
  onRefreshPacks,
}: PetPackPanelProps) {
  const toast = useToast();
  const [targetId, setTargetId] = useState(defaultRoommateId);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [actionId, setActionId] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const [commandHint, setCommandHint] = useState<string | null>(null);
  const [status, setStatus] = useState<PetStatus | null>(null);
  const [polling, setPolling] = useState(false);
  const [ready, setReady] = useState(true);
  const refreshRef = useRef(onRefreshPacks);
  refreshRef.current = onRefreshPacks;

  useEffect(() => {
    setTargetId(defaultRoommateId);
  }, [defaultRoommateId]);

  useEffect(() => {
    if (!roommates.some((r) => r.id === targetId)) setTargetId(roommates[0]?.id ?? defaultRoommateId);
  }, [roommates, targetId, defaultRoommateId]);

  // 目标住客换肤后，预览默认切到 TA 当前的皮肤
  useEffect(() => {
    const skin = skins[targetId];
    if (skin && packs.some((p) => p.id === skin)) setPreviewId(skin);
    else setPreviewId((prev) => (prev && packs.some((p) => p.id === prev) ? prev : (packs[0]?.id ?? null)));
  }, [targetId, skins, packs]);

  const previewPack = useMemo(() => packs.find((p) => p.id === previewId) ?? packs[0], [packs, previewId]);
  const action = useMemo(() => pickAction(previewPack, 'idle'), [previewPack]);

  useEffect(() => {
    setActionId(action?.id);
    setReady(true);
  }, [action?.id]);

  const onReady = useCallback((ok: boolean) => setReady(ok), []);

  const target = roommates.find((r) => r.id === targetId);
  const currentSkin = skins[targetId];
  const currentPackName = packs.find((p) => p.id === currentSkin)?.name ?? currentSkin;

  /* ------------------------------------------------------------ 下载 / 轮询 */

  const pollStatus = useCallback(async () => {
    try {
      const data = await get<PetStatus>('/api/pets/status');
      setStatus(data);
      if (!data.running) {
        setPolling(false);
        await refreshRef.current();
      }
    } catch {
      setPolling(false);
    }
  }, []);

  useEffect(() => {
    if (!polling) return;
    let alive = true;
    const tick = () => {
      if (alive) void pollStatus();
    };
    tick();
    const timer = window.setInterval(tick, 2600);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [polling, pollStatus]);

  const startDownload = async () => {
    setBusy(true);
    setCommandHint(null);
    try {
      const res = await post<{ started?: boolean; message?: string }>('/api/pets/fetch', { actions: 6 });
      toast.push('ok', res.message ?? '已开始下载素材包，完成后会自动刷新');
      setPolling(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setCommandHint(`自动下载不可用（${message}）。请在项目目录运行：pnpm pet:fetch`);
      toast.push('err', '自动下载不可用，请使用命令行 pnpm pet:fetch');
    } finally {
      setBusy(false);
    }
  };

  const assign = async (packId: string | null) => {
    if (!target) return;
    setAssigning(true);
    try {
      await onAssignSkin(target.id, packId);
      toast.push('ok', packId ? `已为「${target.displayName || target.name}」换上皮肤` : `「${target.displayName || target.name}」已恢复默认立绘`);
    } catch (err) {
      toast.push('err', err instanceof Error ? err.message : '换肤失败');
    } finally {
      setAssigning(false);
    }
  };

  /* ------------------------------------------------------------ 渲染 */

  return (
    <Card
      className="pet-pack-panel"
      title={
        <>
          <Icon name="image" size={15} /> 桌宠素材包
          <span className="dim tiny" style={{ fontWeight: 400 }}>
            aboutme-pets · AI 角色动作包
          </span>
        </>
      }
      extra={
        <div className="row" style={{ gap: 6 }}>
          <Button size="sm" variant="ghost" icon="refresh" loading={loading} onClick={() => void onRefreshPacks()}>
            刷新列表
          </Button>
          <Button size="sm" icon="download" loading={busy} onClick={() => void startDownload()}>
            下载素材
          </Button>
        </div>
      }
    >
      <div className="pet-license">
        <span className="chip warn">
          <Icon name="book" size={12} />
          {PET_LICENSE.license}
        </span>
        <div className="pet-license-text">
          <strong>桌宠素材 · 非商业授权</strong>
          <p>
            素材来自{' '}
            <a href={PET_LICENSE.repo} target="_blank" rel="noreferrer">
              hunmer/aboutme-pets
            </a>{' '}
            （基础立绘来自{' '}
            <a href={PET_LICENSE.crosspet} target="_blank" rel="noreferrer">
              lokicorvus/crosspet
            </a>
            ），许可见{' '}
            <a href={PET_LICENSE.licenseUrl} target="_blank" rel="noreferrer">
              {PET_LICENSE.license}
            </a>
            ：<b>禁止商用</b>、<b>个人使用需署名</b>、相同方式共享。
          </p>
          <p className="tiny muted">素材按需下载到本机 assets/pets/，不随项目分发；未下载时宿舍自动使用代码绘制的 SVG 立绘。</p>
        </div>
      </div>

      <div className="pet-command-hint">
        <Icon name="terminal" size={14} />
        <span>
          本机拉取素材：<code>pnpm pet:fetch</code>，可加 <code>--pets=gpt,claude --actions=8</code> 控制体积。
        </span>
      </div>

      {commandHint ? (
        <div className="pet-command-hint is-error">
          <Icon name="bolt" size={14} />
          <span>{commandHint}</span>
        </div>
      ) : null}

      {status ? (
        <div className="pet-status">
          <span className={`dot ${status.running ? '' : 'off'}`} />
          <span className="tiny">
            {status.running ? '正在下载素材包…' : `已安装 ${status.packs} 个素材包 / ${status.actions} 个动作`}
          </span>
          {status.log ? <code className="pet-status-log">{status.log.trim().split('\n').slice(-1)[0]}</code> : null}
        </div>
      ) : null}

      {!packs.length ? (
        <div className="pet-empty">
          <Empty
            icon="image"
            title={loading ? '正在读取素材包…' : '还没有桌宠素材包'}
            description={
              loading
                ? '稍等，正在请求 /api/pets'
                : '素材包是可选增强：下载后住客会用动画精灵图代替 SVG 立绘。'
            }
            action={
              !loading ? (
                <div className="row" style={{ gap: 8 }}>
                  <Button icon="download" loading={busy} onClick={() => void startDownload()}>
                    一键下载
                  </Button>
                  <Button variant="ghost" icon="refresh" onClick={() => void onRefreshPacks()}>
                    刷新
                  </Button>
                </div>
              ) : null
            }
          />
          <p className="pet-empty-cmd">
            或在项目目录运行 <code className="kbd">pnpm pet:fetch</code>（可加{' '}
            <code className="kbd">--pets=gpt,claude --actions=8</code> 控制体积）
          </p>
        </div>
      ) : (
        <>
          <div className="pet-target-bar">
            <Field label="目标住客">
              <select className="select" value={targetId} onChange={(event) => setTargetId(event.target.value)}>
                {roommates.map((roommate) => (
                  <option key={roommate.id} value={roommate.id}>
                    {roommate.displayName || roommate.name}
                    {skins[roommate.id] ? ' · 已换肤' : ''}
                  </option>
                ))}
              </select>
            </Field>
            <Chip tone={currentSkin ? 'accent' : 'default'}>
              {currentSkin ? `当前皮肤：${currentPackName}` : '当前：默认 SVG 立绘'}
            </Chip>
            {currentSkin ? (
              <Button size="sm" variant="ghost" icon="refresh" loading={assigning} onClick={() => void assign(null)}>
                恢复默认
              </Button>
            ) : null}
          </div>

          <div className="pet-panel-grid">
            <div className="pet-preview">
              <div className="pet-preview-stage">
                {previewPack ? (
                  <>
                    <SpritePlayer pack={previewPack} actionId={actionId} size={200} onReady={onReady} />
                    {!ready ? <span className="pet-preview-warn">素材文件缺失，请重新下载</span> : null}
                  </>
                ) : null}
              </div>
              <div className="pet-preview-name">{previewPack?.name ?? '未选择素材'}</div>
              <div className="pet-preview-meta">
                {previewPack?.description ?? previewPack?.source?.note ?? '来自 aboutme-pets 的 AI 角色动作包'}
              </div>
              {previewPack ? (
                <Field label="预览动作">
                  <select className="select" value={actionId ?? ''} onChange={(event) => setActionId(event.target.value)}>
                    {previewPack.actions.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}（{item.category} · {item.frameCount} 帧）
                      </option>
                    ))}
                  </select>
                </Field>
              ) : null}
              <div className="row wrap" style={{ gap: 6 }}>
                <Chip tone="warn">{previewPack?.source?.license ?? PET_LICENSE.license}</Chip>
                {previewPack?.source?.nonCommercial !== false ? <Chip tone="err">禁止商用</Chip> : null}
                <Chip>{previewPack?.actions.length ?? 0} 个动作</Chip>
                {previewPack?.charId ? <Chip tone="accent">推荐住客：{previewPack.charId}</Chip> : null}
              </div>
              <Button
                block
                variant={currentSkin === previewPack?.id ? 'ghost' : 'primary'}
                icon="check"
                disabled={!previewPack || currentSkin === previewPack.id}
                loading={assigning}
                onClick={() => previewPack && void assign(previewPack.id)}
              >
                {currentSkin === previewPack?.id ? '已是当前皮肤' : `给「${target?.displayName || target?.name || '住客'}」用作皮肤`}
              </Button>
            </div>

            <div className="pet-pack-grid">
              {packs.map((pack) => {
                const selected = pack.id === previewPack?.id;
                return (
                  <div
                    key={pack.id}
                    className={`pet-pack ${selected ? 'selected' : ''}`}
                    onClick={() => setPreviewId(pack.id)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') setPreviewId(pack.id);
                    }}
                    title={pack.description ?? pack.name}
                  >
                    <div className="pet-pack-thumb">
                      <img src={pack.avatar} alt={pack.name} loading="lazy" />
                    </div>
                    <div className="pet-pack-name">{pack.name}</div>
                    <div className="pet-pack-meta">
                      {pack.actions.length} 个动作 · {pack.charId ?? '未绑定'}
                    </div>
                    <div className="pet-pack-badges">
                      <Chip tone="warn">NC</Chip>
                      {skins[targetId] === pack.id ? <Chip tone="accent">使用中</Chip> : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}

      {notices.length ? (
        <details className="pet-notices">
          <summary>授权与来源说明（{notices.length}）</summary>
          <ul>
            {notices.map((notice, index) => (
              <li key={index}>{notice}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </Card>
  );
}
