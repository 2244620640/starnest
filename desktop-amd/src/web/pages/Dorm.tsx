import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '../styles/dorm.css';
import '../styles/house.css';
import { ROOMMATES, ROOMMATE_BY_ID } from '../../shared/characters.ts';
import type { PetPack, ProviderConfig, RoommateState } from '../../shared/types.ts';
import { ApiError, api, formatRelative, get, loadLocal, patch, post, saveLocal, streamChat } from '../lib/api.ts';
import { navigate } from '../lib/router.ts';
import { loadPetPacks, packForChar, usePetPacks } from '../lib/pets.tsx';
import { Button, Card, Chip, Empty, Field, Modal, useAsync, useToast } from '../components/ui.tsx';
import { Icon } from '../components/icons.tsx';
import { moodMeta, RoommateCard, RoommatePortrait, type RoommateView } from '../components/RoommateCard.tsx';
import { PetPackPanel } from '../components/PetPackPanel.tsx';
import { HouseStage } from '../components/house/HouseStage.tsx';
import { ThemeSwitcher, useHouseThemes } from '../components/house/ThemeSwitcher.tsx';
import { houseApi } from '../components/house/houseApi.ts';

/* ==========================================================================
 *  宿舍 —— 顶部是 fish-house 同构的会动小屋（HouseStage），下面保留住客名册、
 *  陪伴面板、回忆、聊天与桌宠素材。旧的 CSS 房间大场景与 tick 角色渲染已移除，
 *  dorm.css 里的房间类保留但不再使用（其它页面/历史样式仍可能引用）。
 * ========================================================================== */

type InteractAction = 'pat' | 'tea';

interface DormMemory {
  at: number;
  text: string;
  /** chat / housemate / moment / random（旧数据可缺省） */
  type?: string;
}

interface HouseBubbleItem {
  at: number;
  text: string;
  roommateId?: string;
  source: 'bubble' | 'housemate';
  themeName?: string;
  nodeLabel?: string;
  pairId?: string;
}

interface DormHousePresent {
  roommateId: string;
}

interface DormHouseState {
  present?: DormHousePresent[];
}

/** GET /api/house/live/state.json 的公开字段（house 模块提供；失败时页面优雅回退） */
interface LiveHouseState {
  seq?: number;
  themeName?: string;
  node_id?: string;
  node_label?: string;
  node_role?: string;
  bubble?: string;
  character?: { name?: string; personaId?: string; roommateId?: string };
}

interface DormOverview {
  roommates: RoommateView[];
  skins?: Record<string, string>;
}

interface RoommateDetail {
  def: { id: string; name: string; title: string; bio: string; catchphrases: string[]; presetId: string; preferredModel: string };
  state: RoommateState;
  profile?: { name?: string; nickname?: string; note?: string };
  displayName?: string;
  skin?: string | null;
  memories?: DormMemory[];
}

type ChatTarget = { providerId: string; model: string; providerName: string; mock: boolean };

/* ==========================================================================
 *  工具
 * ========================================================================== */

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 从回忆文案里提取截图 URL（/media/moments/...） */
function memoryImageUrl(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const match = /\/media\/moments\/[^\s)）]+/.exec(text);
  return match?.[0];
}

function resolveChatTarget(
  def: RoommateDetail['def'] | undefined,
  providers: Array<ProviderConfig & { hasKey?: boolean }> | undefined,
): ChatTarget {
  const list = providers ?? [];
  const preferred = list.find((p) => p.enabled !== false && def && p.presetId === def.presetId);
  const mockProvider = list.find((p) => p.enabled !== false && p.kind === 'mock');
  const chosen = preferred ?? mockProvider ?? list.find((p) => p.enabled !== false);
  if (chosen) {
    const model = chosen.models.find((m) => m.id === def?.preferredModel) ?? chosen.models[0];
    if (model) return { providerId: chosen.id, model: model.id, providerName: chosen.name, mock: chosen.kind === 'mock' };
  }
  return { providerId: 'mock', model: 'nest-pro', providerName: '演示引擎', mock: true };
}

/* ==========================================================================
 *  聊天窗（陪聊 + 本地持久化）
 * ========================================================================== */

interface ChatMessageItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  error?: boolean;
}

function RoommateChat({
  roommateId,
  name,
  greeting,
  target,
  disabled,
  onTalkStart,
  onTalkDone,
}: {
  roommateId: string;
  name: string;
  greeting?: string;
  target: ChatTarget;
  disabled?: boolean;
  onTalkStart: () => void;
  onTalkDone: (turns: number, lastUser: string, reply: string) => void;
}) {
  const toast = useToast();
  const storageKey = `dorm.chat.${roommateId}`;
  const convKey = `dorm.chatconv.${roommateId}`;
  const [messages, setMessages] = useState<ChatMessageItem[]>(() => loadLocal<ChatMessageItem[]>(storageKey, []));
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [conversationId, setConversationId] = useState<string>(() => loadLocal<string>(convKey, ''));
  const [seq, setSeq] = useState(0);
  const logRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const node = logRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages]);

  useEffect(() => {
    const useful = messages.filter((item) => item.content.trim()).slice(-24);
    saveLocal(storageKey, useful);
  }, [messages, storageKey]);

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    if (!target.model) {
      toast.push('err', '这位住客绑定的厂商还没有可用模型，请到设置里检查');
      return;
    }
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const userItem: ChatMessageItem = { id: `u-${stamp}`, role: 'user', content: text };
    const streamId = `a-${stamp}`;
    setInput('');
    setBusy(true);
    onTalkStart();
    setMessages((prev) => [...prev, userItem, { id: streamId, role: 'assistant', content: '' }]);
    let failed = false;
    let acc = '';
    try {
      await streamChat(
        {
          conversationId: conversationId || undefined,
          providerId: target.providerId,
          model: target.model,
          personaId: roommateId,
          content: text,
        },
        {
          onMeta: (meta) => {
            setConversationId(meta.conversationId);
            saveLocal(convKey, meta.conversationId);
          },
          onDelta: (delta) => {
            acc += delta;
            setMessages((prev) => prev.map((item) => (item.id === streamId ? { ...item, content: acc } : item)));
          },
          onError: (message) => {
            failed = true;
            setMessages((prev) =>
              prev.map((item) =>
                item.id === streamId ? { ...item, content: item.content || `⚠️ ${message}`, error: true } : item,
              ),
            );
          },
        },
      );
      if (!failed) {
        if (!acc.trim()) {
          setMessages((prev) =>
            prev.map((item) =>
              item.id === streamId ? { ...item, content: '（TA 沉默了一会儿，没有回答）', error: true } : item,
            ),
          );
        } else {
          const turns = messages.filter((item) => item.role === 'user').length + 1;
          onTalkDone(turns, text, acc.trim());
        }
      }
    } catch (err) {
      const message = errMsg(err);
      setMessages((prev) =>
        prev.map((item) => (item.id === streamId ? { ...item, content: item.content || `⚠️ ${message}`, error: true } : item)),
      );
      toast.push('err', message);
    } finally {
      setBusy(false);
      setSeq((value) => value + 1);
    }
  };

  const clear = () => {
    setMessages([]);
    setConversationId('');
    saveLocal(storageKey, []);
    saveLocal(convKey, '');
    toast.push('ok', `已清空和「${name}」的聊天记录`);
  };

  return (
    <div className="dorm-chat">
      <div className="dorm-chat-head">
        <strong>和 TA 说说话</strong>
        <Chip tone={target.mock ? 'warn' : 'accent'}>{target.mock ? '演示引擎' : '已接入模型'}</Chip>
        <span className="spacer" />
        <span className="tiny muted nowrap" title={`${target.providerName} · ${target.model}`}>
          {target.providerName}
        </span>
        <button type="button" className="dorm-chat-clear" onClick={clear} title="清空聊天记录">
          清空
        </button>
      </div>
      <div className="dorm-chat-log" ref={logRef} data-chat-count={seq}>
        {messages.length === 0 ? (
          <div className="dorm-chat-empty">{greeting ? `「${greeting}」` : '说点什么吧，TA 在听。'}</div>
        ) : (
          messages.map((item) => (
            <div key={item.id} className={`dorm-bubble ${item.role} ${item.error ? 'error' : ''}`}>
              {item.content || (busy ? '…' : '')}
            </div>
          ))
        )}
      </div>
      <div className="dorm-chat-input">
        <textarea
          className="textarea dorm-chat-textarea"
          rows={2}
          value={input}
          placeholder={`对${name}说…（Enter 发送，Shift+Enter 换行）`}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <Button size="sm" variant="primary" icon="send" loading={busy} disabled={disabled || !input.trim()} onClick={() => void send()}>
          发送
        </Button>
      </div>
      {target.mock ? (
        <div className="tiny muted dorm-chat-hint">未找到该住客绑定的厂商，正在使用内置演示引擎（完全本地，不联网）。</div>
      ) : null}
    </div>
  );
}

/* ==========================================================================
 *  页面
 * ========================================================================== */

export default function DormPage({ params }: { params: URLSearchParams }) {
  const toast = useToast();
  const paramRoommate = params.get('roommate');
  const [selectedId, setSelectedId] = useState<string>(() =>
    paramRoommate && ROOMMATE_BY_ID.has(paramRoommate) ? paramRoommate : ROOMMATES[0].id,
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const [profileForm, setProfileForm] = useState({ name: '', nickname: '', note: '' });
  const [skins, setSkins] = useState<Record<string, string> | null>(null);
  const [petOverride, setPetOverride] = useState<{ packs: PetPack[]; notices: string[] } | null>(null);
  const [activeThemeOverride, setActiveThemeOverride] = useState('');
  const [houseCollapsed, setHouseCollapsed] = useState(() => loadLocal('dorm.houseCollapsed', false));
  const [memoriesOpen, setMemoriesOpen] = useState(false);
  const [memoryFilter, setMemoryFilter] = useState<'all' | 'chat' | 'housemate' | 'moment' | 'random'>('all');
  const [liveHouse, setLiveHouse] = useState<LiveHouseState | null>(null);
  const [houseBubbles, setHouseBubbles] = useState<HouseBubbleItem[]>([]);
  const [dormPresent, setDormPresent] = useState<string[]>([]);
  /** 省电：收起 / 页面不可见 / 滚出视口时卸载 HouseStage（视频解码与 rAF 一并停止） */
  const [documentVisible, setDocumentVisible] = useState(true);
  const [stageInView, setStageInView] = useState(true);
  const stageRef = useRef<HTMLDivElement | null>(null);
  /** 小屋气泡队列：多条回复到达时排队，间隔 1.2s，避免互相覆盖 */
  const bubbleQueueRef = useRef<string[]>([]);
  const bubbleBusyRef = useRef(false);

  const overview = useAsync(() => get<DormOverview>('/api/dorm/overview'), []);
  const detail = useAsync(() => get<RoommateDetail>(`/api/dorm/roommate/${selectedId}`), [selectedId]);
  const providers = useAsync(() => get<Array<ProviderConfig & { hasKey?: boolean }>>('/api/providers'), []);
  const petHook = usePetPacks();
  const themesState = useHouseThemes();

  const activeThemeId = activeThemeOverride || themesState.activeId;
  const activeThemeName = themesState.themes.find((theme) => theme.id === activeThemeId)?.name ?? '小屋主题';

  /* ------------------------------------------------------------ 小屋实时状态（用于名册状态） */

  useEffect(() => {
    let alive = true;
    const load = () => {
      get<LiveHouseState>('/api/house/live/state.json')
        .then((data) => {
          if (alive) setLiveHouse(data);
        })
        .catch(() => {
          /* house 模块不可用时保持 null，名册回退到「在房间里」 */
        });
    };
    load();
    const timer = window.setInterval(load, 8000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  /** 今日小屋：最近小屋气泡（含室友互动台词） */
  useEffect(() => {
    let alive = true;
    const load = () =>
      get<{ bubbles?: HouseBubbleItem[] }>('/api/dorm/house/bubbles?limit=6')
        .then((data) => {
          if (alive) setHouseBubbles(data.bubbles ?? []);
        })
        .catch(() => {});
    load();
    const timer = window.setInterval(load, 60_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  /** 宿舍侧在场名单（用于「两位住客同时在场景」判定） */
  useEffect(() => {
    let alive = true;
    const load = () =>
      get<DormHouseState>('/api/dorm/house')
        .then((data) => {
          if (alive) setDormPresent((data.present ?? []).map((char) => char.roommateId).filter(Boolean));
        })
        .catch(() => {});
    load();
    const timer = window.setInterval(load, 30_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  /* ------------------------------------------------------------ 小屋省电：可见性 + 视口 */

  useEffect(() => {
    const onVisibility = () => setDocumentVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  useEffect(() => {
    const node = stageRef.current;
    if (!node) return;
    if (typeof IntersectionObserver === 'undefined') {
      setStageInView(true);
      return;
    }
    // 首帧先按几何位置判定一次，避免 observer 首次回调前误判为不可见
    const rect = node.getBoundingClientRect();
    setStageInView(rect.top < window.innerHeight && rect.bottom > 0);
    const observer = new IntersectionObserver(
      (entries) => {
        setStageInView(entries.some((entry) => entry.isIntersecting));
      },
      { threshold: 0.05 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [houseCollapsed]);

  /** 气泡排队：后到的气泡等前一条播完（1.2s 间隔） */
  const enqueueBubble = useCallback((raw: string) => {
    const text = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!text) return;
    bubbleQueueRef.current.push(text);
    const run = () => {
      if (bubbleBusyRef.current) return;
      const next = bubbleQueueRef.current.shift();
      if (!next) return;
      bubbleBusyRef.current = true;
      void houseApi.bubble({ text: next }).catch(() => {
        /* 小屋引擎不可用不影响聊天 */
      });
      window.setTimeout(() => {
        bubbleBusyRef.current = false;
        run();
      }, 1200);
    };
    run();
  }, []);

  const packs = petOverride?.packs ?? petHook.packs;
  const notices = petOverride?.notices ?? petHook.notices;
  const petsLoading = petHook.loading && !petOverride;
  const reloadPets = useCallback(async () => {
    const data = await loadPetPacks(true);
    setPetOverride({ packs: data.packs, notices: data.notices });
  }, []);

  /* ------------------------------------------------------------ 皮肤映射 */

  useEffect(() => {
    let alive = true;
    get<{ ok: boolean; skins: Record<string, string> }>('/api/dorm/skins')
      .then((data) => {
        if (alive) setSkins(data.skins ?? {});
      })
      .catch(() => {
        /* 旧后端没有该接口时回落 overview.skins */
      });
    return () => {
      alive = false;
    };
  }, []);

  const activeSkins = useMemo(() => skins ?? overview.data?.skins ?? {}, [skins, overview.data?.skins]);
  const packForRoommate = useCallback(
    (roommateId: string): PetPack | undefined => {
      const skin = activeSkins[roommateId];
      const bySkin = skin ? packs.find((item) => item.id === skin) : undefined;
      return bySkin ?? packForChar(packs, roommateId);
    },
    [activeSkins, packs],
  );
  const assignSkin = async (roommateId: string, packId: string | null) => {
    const res = await api<{ ok: boolean; skins: Record<string, string>; skin: string | null }>('/api/dorm/skins', {
      method: 'PUT',
      json: { roommateId, packId },
    });
    setSkins(res.skins ?? {});
    // 通知桌宠（PetDock）刷新皮肤映射：同页自定义事件 + 其它标签页 localStorage 事件
    saveLocal('dorm.skinRevision', Date.now());
    try {
      window.dispatchEvent(new CustomEvent('starnest:dorm-skin', { detail: { roommateId, packId, skins: res.skins } }));
    } catch {
      /* 旧浏览器忽略 */
    }
  };

  /* ------------------------------------------------------------ 陪伴动作 */

  const interact = async (roommateId: string, action: InteractAction) => {
    setBusy(`house-${action}`);
    try {
      await post('/api/dorm/house/interact', { roommateId, action });
      const name = ROOMMATE_BY_ID.get(roommateId)?.name ?? 'TA';
      toast.push('ok', action === 'pat' ? `摸了摸${name}，TA 看起来挺开心` : `给${name}递了一杯热茶`);
      detail.reload();
    } catch {
      /* 旧后端接口暂不可用时不影响聊天与名册 */
    } finally {
      setBusy(null);
    }
  };

  const saveMemory = useCallback(async (roommateId: string, text: string) => {
    try {
      await post('/api/dorm/memories', { roommateId, text });
    } catch {
      /* 回忆写失败不阻塞聊天 */
    }
  }, []);

  const deleteMemory = async (memory: DormMemory) => {
    const base = detail.data;
    if (!base) return;
    detail.setData({ ...base, memories: (base.memories ?? []).filter((item) => item.at !== memory.at) });
    try {
      await api<{ ok: boolean; memories: DormMemory[] }>('/api/dorm/memories', {
        method: 'DELETE',
        json: { roommateId: selectedId, at: memory.at },
      });
      toast.push('ok', '这条回忆删掉了');
    } catch (err) {
      toast.push('err', errMsg(err));
      detail.reload();
    }
  };

  const toggleHouseCollapsed = () => {
    const next = !houseCollapsed;
    setHouseCollapsed(next);
    saveLocal('dorm.houseCollapsed', next);
  };

  /* ------------------------------------------------------------ 住客档案 */

  const openProfile = () => {
    const profile = detail.data?.profile ?? {};
    setProfileForm({ name: profile.name ?? '', nickname: profile.nickname ?? '', note: profile.note ?? '' });
    setProfileOpen(true);
  };

  const saveProfile = async () => {
    setBusy('profile');
    try {
      await patch(`/api/dorm/roommate/${selectedId}`, {
        name: profileForm.name.trim(),
        nickname: profileForm.nickname.trim(),
        note: profileForm.note.trim(),
      });
      setProfileOpen(false);
      toast.push('ok', '住客档案已更新');
      detail.reload();
      overview.reload();
    } catch (err) {
      toast.push('err', errMsg(err));
    } finally {
      setBusy(null);
    }
  };

  /* ------------------------------------------------------------ 派生数据 */

  const roommates = overview.data?.roommates ?? [];
  const roommatesById = useMemo(() => new Map(roommates.map((item) => [item.id, item])), [roommates]);
  const selectedView = roommatesById.get(selectedId);
  const selectedDef = ROOMMATE_BY_ID.get(selectedId) ?? ROOMMATES[0];
  const selectedDefDetail = detail.data?.def ?? { ...selectedDef };
  const state = detail.data?.state;
  const detailName = detail.data?.displayName || selectedView?.displayName || selectedDef.name;
  const mood = moodMeta(state?.mood ?? selectedView?.mood);
  const chatTarget = useMemo(() => resolveChatTarget(selectedDefDetail, providers.data), [selectedDefDetail, providers.data]);
  const memories = (detail.data?.memories ?? []).map((memory) => ({ ...memory, type: memory.type ?? 'chat' }));
  const liveRoommateId = liveHouse?.character?.roommateId;
  const liveNodeLabel = (liveHouse?.node_label ?? '').trim();
  const MEMORY_FILTERS: Array<{ id: 'all' | 'chat' | 'housemate' | 'moment' | 'random'; label: string }> = [
    { id: 'all', label: '全部' },
    { id: 'chat', label: '聊天' },
    { id: 'housemate', label: '室友互动' },
    { id: 'moment', label: '小屋时刻' },
    { id: 'random', label: '随机事件' },
  ];
  const memoryCounts = MEMORY_FILTERS.reduce<Record<string, number>>((acc, item) => {
    acc[item.id] = item.id === 'all' ? memories.length : memories.filter((memory) => memory.type === item.id).length;
    return acc;
  }, {});
  const filteredMemories = memoryFilter === 'all' ? memories : memories.filter((memory) => memory.type === memoryFilter);
  const visibleMemories = memoriesOpen ? filteredMemories : filteredMemories.slice(0, 5);
  const latestMomentUrl = memories.map((memory) => memoryImageUrl(memory.text)).find((url): url is string => Boolean(url));

  const statusFor = (roommateId: string): { label: string; tone: 'default' | 'accent' | 'ok' | 'warn' } => {
    // 真实在场状态优先：house 引擎状态里带 character.roommateId 时，标出 TA 正在做什么
    if (liveRoommateId && roommateId === liveRoommateId) {
      return { label: liveNodeLabel ? `小屋 · ${liveNodeLabel}` : '在小屋里', tone: 'ok' };
    }
    if (roommateId === selectedId) return { label: '陪伴中', tone: 'accent' };
    return { label: '在房间里', tone: 'default' };
  };

  // 省电策略：收起 / 页面不可见 / 滚出视口 → 卸载 HouseStage（视频解码与内部 rAF 一并停止）
  const stageActive = !houseCollapsed && documentVisible && stageInView;
  const stagePausedReason = houseCollapsed ? '收起省电' : !documentVisible ? '页面不可见' : '滚出视口';

  /* ------------------------------------------------------------ 今日小屋 / 室友互动 */

  const activeTheme = themesState.themes.find((theme) => theme.id === activeThemeId);
  const activeThemeCover = activeTheme?.cover ?? '';
  const nameOf = (id: string) => roommatesById.get(id)?.displayName || ROOMMATE_BY_ID.get(id)?.name || id;
  const activeCharId = liveRoommateId || activeTheme?.charId || '';
  const pairIds = useMemo<[string, string] | null>(() => {
    // 同时在场的两位：优先「主题节点角色 + /api/dorm/house 在场住客」，否则取在场名单前两位
    const present = dormPresent.filter((id) => id !== activeCharId && ROOMMATE_BY_ID.has(id));
    if (activeCharId && ROOMMATE_BY_ID.has(activeCharId) && present.length) return [activeCharId, present[0]];
    const unique = [...new Set(dormPresent.filter((id) => ROOMMATE_BY_ID.has(id)))];
    return unique.length >= 2 ? [unique[0], unique[1]] : null;
  }, [activeCharId, dormPresent]);

  const housematePairRef = useRef<[string, string] | null>(pairIds);
  const housemateMetaRef = useRef<{ themeName: string; nodeLabel: string }>({ themeName: activeThemeName, nodeLabel: liveNodeLabel });
  const housemateBusyRef = useRef(false);
  const runHousemateRef = useRef<() => Promise<boolean>>(async () => false);
  const [housemateBusy, setHousemateBusy] = useState(false);
  const [housemateCooldown, setHousemateCooldown] = useState(0);
  const [savingMoment, setSavingMoment] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  useEffect(() => {
    housematePairRef.current = pairIds;
  }, [pairIds]);
  useEffect(() => {
    housemateMetaRef.current = { themeName: activeThemeName, nodeLabel: liveNodeLabel };
  }, [activeThemeName, liveNodeLabel]);

  /** 两位在场住客各说一句 ≤12 字（间隔 1.5s），写入回忆 / 宿舍动态 / 气泡历史 */
  const runHousemateEvent = useCallback(
    async (manual = false): Promise<boolean> => {
      if (housemateBusyRef.current) return false;
      const pair = housematePairRef.current;
      if (!pair) return false;
      const last = Number(loadLocal('dorm.housemateAt', 0)) || 0;
      if (Date.now() - last < (manual ? 20_000 : 180_000)) return false;
      housemateBusyRef.current = true;
      setHousemateBusy(true);
      try {
        const [a, b] = pair;
        const nameA = roommatesById.get(a)?.displayName || ROOMMATE_BY_ID.get(a)?.name || a;
        const nameB = roommatesById.get(b)?.displayName || ROOMMATE_BY_ID.get(b)?.name || b;
        const { themeName, nodeLabel } = housemateMetaRef.current;
        const first = await post<{ text?: string }>('/api/dorm/house/bubble', {
          roommateId: a,
          context: `你和${nameB}都在小屋客厅里，对TA说一句很短的话`,
          themeName,
          nodeLabel,
        });
        const lineA = String(first.text ?? '').replace(/\s+/g, '').slice(0, 12);
        if (!lineA) return false;
        void houseApi.bubble({ text: lineA }).catch(() => {});
        await new Promise((resolve) => window.setTimeout(resolve, 1500));
        const second = await post<{ text?: string }>('/api/dorm/house/bubble', {
          roommateId: b,
          context: `${nameA}刚才对你说「${lineA}」，你回一句很短的话`,
          themeName,
          nodeLabel,
        });
        const lineB = String(second.text ?? '').replace(/\s+/g, '').slice(0, 12);
        if (!lineB) return false;
        void houseApi.bubble({ text: lineB }).catch(() => {});
        const res = await post<{ ok?: boolean; bubbles?: HouseBubbleItem[] }>('/api/dorm/housemate/event', {
          roommateIds: [a, b],
          lines: [lineA, lineB],
          themeName,
          nodeLabel,
        });
        if (Array.isArray(res.bubbles)) setHouseBubbles(res.bubbles.slice(0, 6));
        saveLocal('dorm.housemateAt', Date.now());
        if (selectedId === a || selectedId === b) window.setTimeout(() => detail.reload(), 500);
        return true;
      } catch {
        return false;
      } finally {
        housemateBusyRef.current = false;
        setHousemateBusy(false);
      }
    },
    [roommatesById, selectedId, detail],
  );

  useEffect(() => {
    runHousemateRef.current = () => runHousemateEvent(false);
  }, [runHousemateEvent]);

  // 每 3–5 分钟随机触发一次：每分钟检查，冷却 3 分钟后 40% 概率触发（平均约 3–5 分钟）
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      if (!housematePairRef.current) return;
      const last = Number(loadLocal('dorm.housemateAt', 0)) || 0;
      if (Date.now() - last < 180_000) return;
      if (Math.random() < 0.4) void runHousemateRef.current();
    }, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  // 手动「让 TA 们聊两句」的 20s 冷却倒计时（每秒刷新）
  useEffect(() => {
    const tickCooldown = () => {
      const last = Number(loadLocal('dorm.housemateAt', 0)) || 0;
      setHousemateCooldown(Math.max(0, Math.ceil((20_000 - (Date.now() - last)) / 1000)));
    };
    tickCooldown();
    const timer = window.setInterval(tickCooldown, 1000);
    return () => window.clearInterval(timer);
  }, []);

  /** 保存此刻：动态加载 html2canvas（按需，不增大首屏）真实截图；超限自动降质重试；失败降级文字 */
  const saveMoment = async () => {
    if (savingMoment) return;
    setSavingMoment(true);
    const owner = liveRoommateId || selectedId;
    const bubble = (liveHouse?.bubble ?? '').trim();
    const text = `此刻：${activeThemeName}${liveNodeLabel ? ` · ${liveNodeLabel}` : ''}${bubble ? ` · 「${bubble}」` : ''}`;
    try {
      const { default: html2canvas } = await import('html2canvas');
      const target = (stageRef.current?.querySelector('.house-stage') as HTMLElement | null) ?? stageRef.current;
      if (!target) throw new Error('找不到小屋舞台');
      const background = getComputedStyle(target).backgroundColor;
      const canvas = await html2canvas(target, {
        backgroundColor: background && background !== 'rgba(0, 0, 0, 0)' ? background : '#141413',
        scale: Math.min(2, window.devicePixelRatio || 1),
        useCORS: true,
        logging: false,
      });
      let saved: { ok?: boolean; url?: string; memories?: DormMemory[] } | null = null;
      let lastError: unknown = null;
      for (const quality of [0.9, 0.75, 0.6]) {
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        try {
          saved = await post<{ ok?: boolean; url?: string; memories?: DormMemory[] }>('/api/dorm/moment', {
            roommateId: owner,
            dataUrl,
            text: text.slice(0, 120),
          });
          lastError = null;
          break;
        } catch (err) {
          lastError = err;
          // 413（超过 2.5MB）→ 降质重试；其它错误直接抛出
          if (err instanceof ApiError && err.status === 413) continue;
          throw err;
        }
      }
      if (!saved) throw lastError ?? new Error('截图保存失败');
      if (owner === selectedId && saved.memories && detail.data) {
        detail.setData({ ...detail.data, memories: saved.memories });
      } else if (owner === selectedId) {
        detail.reload();
      }
      toast.push('ok', '已保存此刻到回忆');
    } catch (err) {
      const reason = errMsg(err);
      try {
        await post('/api/dorm/memories', { roommateId: owner, text: text.slice(0, 120), type: 'moment' });
        if (owner === selectedId) detail.reload();
        toast.push('err', `截图失败，已改记文字：${reason.slice(0, 48)}`);
      } catch (fallbackErr) {
        toast.push('err', errMsg(fallbackErr));
      }
    } finally {
      setSavingMoment(false);
    }
  };

  /* ------------------------------------------------------------ 渲染 */

  if (overview.error && !overview.data) {
    return (
      <div className="page dorm-page">
        <Card>
          <Empty
            icon="door"
            title="宿舍暂时没有响应"
            description={overview.error}
            action={<Button onClick={() => overview.reload()}>再试一次</Button>}
          />
        </Card>
      </div>
    );
  }

  return (
    <div className="page dorm-page">
      {/* ---------------------------------------------------------- 会动的小屋（fish-house 同构） */}
      <Card className={`dorm-house-card ${houseCollapsed ? 'is-collapsed' : ''}`} flush>
        <div className="dorm-house-head">
          <div className="dorm-house-head-title">
            <Icon name="door" size={15} />
            <strong>会动的小屋</strong>
            <span className="tiny muted">
              {liveHouse?.character?.name && liveNodeLabel
                ? `${liveHouse.character.name} · ${liveNodeLabel}`
                : `主题：${activeThemeName}`}
            </span>
          </div>
          <div className="dorm-house-head-actions">
            {liveRoommateId ? (
              <Chip tone="ok">
                {liveHouse?.character?.name ?? '住客'} 在线
              </Chip>
            ) : null}
            <Button size="sm" variant="ghost" icon={houseCollapsed ? 'eye' : 'moon'} onClick={toggleHouseCollapsed}>
              {houseCollapsed ? '展开' : '收起'}
            </Button>
            <Button size="sm" variant="ghost" icon="palette" onClick={() => navigate('/house')}>
              全屏壁纸
            </Button>
          </div>
        </div>
        <div className="dorm-house-stage-wrap" ref={stageRef}>
          {stageActive ? (
            <HouseStage mode="embed" themeId={activeThemeId || undefined} className="dorm-house-stage" />
          ) : (
            <button
              type="button"
              className={`dorm-house-paused ${houseCollapsed ? 'is-collapsed' : ''}`}
              onClick={() => {
                if (houseCollapsed) toggleHouseCollapsed();
              }}
              title={houseCollapsed ? '展开小屋继续播放' : '小屋在后台暂停，返回页面后自动继续'}
            >
              <span className="dorm-house-paused-title">{activeThemeName}</span>
              <span className="dorm-house-paused-sub">
                小屋已暂停（{stagePausedReason}）{houseCollapsed ? ' · 点击展开继续' : ' · 回到页面自动继续'}
              </span>
            </button>
          )}
        </div>
        {!houseCollapsed ? (
          <div className="dorm-house-themes">
            <div className="house-theme-head">
              <span className="house-theme-title">
                <Icon name="palette" size={15} />
                <strong>小屋主题包</strong>
                <span className="tiny muted">住客们的日常</span>
              </span>
              <span className="spacer" />
              <span className="dorm-theme-scroll-hint">← 左右滑动查看更多主题 →</span>
            </div>
            <ThemeSwitcher
              state={themesState}
              compact
              activeId={activeThemeId}
              onActiveChange={(id) => setActiveThemeOverride(id)}
            />
          </div>
        ) : null}
      </Card>

      {/* ---------------------------------------------------------- 今日小屋 */}
      <Card
        className="dorm-today"
        title={
          <>
            <Icon name="spark" size={15} /> 今日小屋
            <span className="dim tiny" style={{ fontWeight: 400 }}>
              主题快照 · 最近的小屋动静
            </span>
          </>
        }
        extra={
          <div className="row" style={{ gap: 6 }}>
            <Button
              size="sm"
              variant="ghost"
              icon="download"
              loading={savingMoment}
              disabled={housemateBusy}
              onClick={() => void saveMoment()}
            >
              保存此刻
            </Button>
            <Button size="sm" variant="ghost" icon="door" onClick={() => navigate('/house')}>
              去小屋
            </Button>
          </div>
        }
      >
        <div className="dorm-today-body">
          <button
            type="button"
            className="dorm-today-thumb"
            onClick={() => navigate('/house')}
            title={`打开小屋 · ${activeThemeName}`}
          >
            {activeThemeCover ? (
              <img src={activeThemeCover} alt={activeThemeName} loading="lazy" />
            ) : (
              <span className="dorm-today-thumb-fallback">🏠</span>
            )}
            <span className="dorm-today-thumb-label">{activeThemeName}</span>
          </button>
          <div className="dorm-today-main">
            <div className="dorm-today-meta">
              <Chip tone="accent">当前节点：{liveNodeLabel || '待机'}</Chip>
              <Chip tone={pairIds ? 'ok' : 'default'}>
                {pairIds ? `${nameOf(pairIds[0])} 和 ${nameOf(pairIds[1])} 在小屋` : '小屋暂时只有一位住客'}
              </Chip>
              <Button
                size="sm"
                variant="ghost"
                icon="chat"
                loading={housemateBusy}
                disabled={!pairIds || housemateCooldown > 0 || savingMoment}
                onClick={async () => {
                  const ok = await runHousemateEvent(true);
                  if (ok) toast.push('ok', 'TA 们聊了几句，已记进回忆');
                  else if (!pairIds) toast.push('err', '小屋需要两位住客才能触发互动');
                  else toast.push('info', '刚刚聊过啦，等一会儿再试');
                }}
              >
                {housemateCooldown > 0 ? `冷却中 ${housemateCooldown}s` : '让 TA 们聊两句'}
              </Button>
              {latestMomentUrl ? (
                <button
                  type="button"
                  className="dorm-today-shot"
                  title="查看小屋此刻截图"
                  onClick={() => setLightboxUrl(latestMomentUrl)}
                >
                  <img src={latestMomentUrl} alt="小屋此刻截图" loading="lazy" />
                  <span>小屋此刻</span>
                </button>
              ) : null}
            </div>
            <ul className="dorm-today-bubbles">
              {houseBubbles.slice(0, 3).map((item, index) => (
                <li key={`${item.at}-${index}`}>
                  <span className="dorm-today-speaker">{item.roommateId ? nameOf(item.roommateId) : '小屋'}</span>
                  <span className="dorm-today-text">{item.text}</span>
                  <span className="tiny muted nowrap">{formatRelative(item.at)}</span>
                </li>
              ))}
              {!houseBubbles.length ? (
                <li className="tiny muted">还没有声音。点一下「让 TA 们聊两句」，或者去小屋待一会儿。</li>
              ) : null}
            </ul>
          </div>
        </div>
      </Card>

      {/* ---------------------------------------------------------- 名册 + 陪伴面板 */}
      <div className="dorm-main">
        <Card
          className="dorm-roster"
          title={
            <>
              <Icon name="heart" size={15} /> 住客名册
              <span className="dim tiny" style={{ fontWeight: 400 }}>
                {roommates.length} 位 · 点一下去陪 TA
              </span>
            </>
          }
          extra={
            <Button size="sm" variant="ghost" icon="refresh" loading={overview.loading} onClick={() => overview.reload()}>
              刷新
            </Button>
          }
        >
          <div className="dorm-roster-grid">
            {roommates.map((roommate) => (
              <RoommateCard
                key={roommate.id}
                roommate={roommate}
                pack={packForRoommate(roommate.id)}
                active={roommate.id === selectedId}
                statusLabel={statusFor(roommate.id).label}
                statusTone={statusFor(roommate.id).tone}
                moodLine={`${moodMeta(roommate.mood).emoji} 心情 · ${moodMeta(roommate.mood).label}`}
                onSelect={() => setSelectedId(roommate.id)}
              />
            ))}
            {!roommates.length ? <span className="tiny muted">住客们正在搬进来…</span> : null}
          </div>
        </Card>

        <div className="dorm-detail-col">
          <Card
            className="dorm-detail"
            title={
              <>
                <Icon name="spark" size={15} /> 陪伴面板
              </>
            }
            extra={
              <Button size="sm" variant="ghost" icon="gear" onClick={openProfile} disabled={!detail.data}>
                档案
              </Button>
            }
          >
            {detail.data ? (
              <>
                <div className="dorm-detail-head">
                  <div className="dorm-detail-portrait">
                    <RoommatePortrait
                      roommateId={selectedId}
                      mood={state?.mood}
                      pack={packForRoommate(selectedId)}
                      size={104}
                    />
                  </div>
                  <div className="dorm-detail-id">
                    <div className="row wrap" style={{ gap: 6 }}>
                      <strong className="dorm-detail-name">{detailName}</strong>
                      <Chip tone={statusFor(selectedId).tone}>{statusFor(selectedId).label}</Chip>
                    </div>
                    <div className="tiny muted">{selectedDefDetail.title}</div>
                    <div className="row wrap" style={{ gap: 6, marginTop: 6 }}>
                      <Chip tone={mood.tone}>
                        {mood.emoji} 心情 · {mood.label}
                      </Chip>
                      {detail.data.profile?.nickname ? <Chip>昵称 {detail.data.profile.nickname}</Chip> : null}
                    </div>
                    <div className="dorm-detail-bio">{selectedDefDetail.bio}</div>
                    {detail.data.profile?.note ? <div className="dorm-detail-note">📝 {detail.data.profile.note}</div> : null}
                  </div>
                </div>

                <div className="dorm-actions">
                  <Button size="sm" icon="heart" loading={busy === 'house-pat'} onClick={() => void interact(selectedId, 'pat')}>
                    摸摸
                  </Button>
                  <Button size="sm" icon="spark" loading={busy === 'house-tea'} onClick={() => void interact(selectedId, 'tea')}>
                    递茶
                  </Button>
                  <Button size="sm" variant="ghost" icon="door" onClick={() => navigate('/house')}>
                    去小屋看看
                  </Button>
                </div>

                <div className="dorm-memories">
                  <div className="dorm-memories-head">
                    <span className="dorm-section-label">回忆 · 最近一起做过的事{memories.length ? `（${memories.length}）` : ''}</span>
                    <span className="spacer" />
                    {filteredMemories.length > 5 ? (
                      <button type="button" className="dorm-link" onClick={() => setMemoriesOpen((prev) => !prev)}>
                        {memoriesOpen ? '收起' : `展开全部 ${filteredMemories.length} 条`}
                      </button>
                    ) : null}
                  </div>
                  <div className="dorm-memory-filters" role="tablist" aria-label="回忆类型筛选">
                    {MEMORY_FILTERS.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={memoryFilter === item.id}
                        className={`dorm-filter ${memoryFilter === item.id ? 'active' : ''}`}
                        onClick={() => setMemoryFilter(item.id)}
                      >
                        {item.label} <span className="dorm-filter-count">{memoryCounts[item.id] ?? 0}</span>
                      </button>
                    ))}
                  </div>
                  {visibleMemories.length ? (
                    <div className={`dorm-memory-strip ${memoriesOpen ? 'is-expanded' : ''}`}>
                      {visibleMemories.map((memory) => (
                        <div className="dorm-memory" key={`${memory.at}`}>
                          <button
                            type="button"
                            className="dorm-memory-del"
                            title="删除这条回忆"
                            aria-label="删除这条回忆"
                            onClick={() => void deleteMemory(memory)}
                          >
                            ×
                          </button>
                          <span className={`dorm-memory-type type-${memory.type}`}>
                            {memory.type === 'housemate' ? '室友互动' : memory.type === 'moment' ? '小屋时刻' : memory.type === 'random' ? '随机事件' : '聊天'}
                          </span>
                          {(() => {
                            const imageUrl = memoryImageUrl(memory.text);
                            return imageUrl ? (
                              <button
                                type="button"
                                className="dorm-memory-thumb"
                                title="查看回忆截图"
                                onClick={() => setLightboxUrl(imageUrl)}
                              >
                                <img src={imageUrl} alt="回忆截图" loading="lazy" />
                              </button>
                            ) : null;
                          })()}
                          <span className="dorm-memory-text">{memory.text}</span>
                          <span className="dorm-memory-time tiny muted">{formatRelative(memory.at)}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <span className="tiny muted">
                      {memoryFilter === 'all' ? '还没有回忆。聊两句，或者递给 TA 一杯茶，这里就会记下来。' : '这个类型的回忆还没有。'}
                    </span>
                  )}
                </div>

                <RoommateChat
                  key={selectedId}
                  roommateId={selectedId}
                  name={detailName}
                  greeting={selectedDefDetail.catchphrases[0]}
                  target={chatTarget}
                  disabled={providers.loading}
                  onTalkStart={() => {
                    /* 陪聊开始：通知小屋引擎「有人在和这位住客说话」，让场景切到对应状态 */
                    void houseApi.event({ type: 'user_message', personaId: selectedId }).catch(() => {
                      /* 小屋引擎不可用不影响陪聊 */
                    });
                  }}
                  onTalkDone={(turns, lastUser, reply) => {
                    void saveMemory(selectedId, `与${detailName}聊了 ${turns} 句：${lastUser.slice(0, 18)}`);
                    /* 把 TA 刚才的回复排队写进小屋气泡（多条回复按 1.2s 间隔依次播放） */
                    enqueueBubble(reply);
                    window.setTimeout(() => detail.reload(), 600);
                  }}
                />
              </>
            ) : detail.loading ? (
              <div className="dorm-loading">
                <span className="spinner" />
                <span>正在看看 TA 在不在…</span>
              </div>
            ) : (
              <Empty
                icon="door"
                title="读不到这位住客"
                description={detail.error}
                action={
                  <Button size="sm" onClick={() => detail.reload()}>
                    重试
                  </Button>
                }
              />
            )}
          </Card>
        </div>
      </div>

      {/* ---------------------------------------------------------- 素材包 */}
      <PetPackPanel
        packs={packs}
        notices={notices}
        loading={petsLoading}
        skins={activeSkins}
        roommates={roommates.map((item) => ({ id: item.id, name: item.name, displayName: item.displayName }))}
        defaultRoommateId={selectedId}
        onAssignSkin={assignSkin}
        onRefreshPacks={reloadPets}
      />

      {/* ---------------------------------------------------------- 住客档案 */}
      <Modal
        open={profileOpen}
        title={`${detailName} 的档案`}
        onClose={() => setProfileOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setProfileOpen(false)}>
              取消
            </Button>
            <Button variant="primary" icon="check" loading={busy === 'profile'} onClick={() => void saveProfile()}>
              保存
            </Button>
          </>
        }
      >
        <div className="stack">
          <Field label="显示名" hint={`留空则使用默认名字「${selectedDef.name}」`}>
            <input
              className="input"
              maxLength={20}
              value={profileForm.name}
              placeholder={selectedDef.name}
              onChange={(event) => setProfileForm((prev) => ({ ...prev, name: event.target.value }))}
            />
          </Field>
          <Field label="昵称 / 爱称">
            <input
              className="input"
              maxLength={20}
              value={profileForm.nickname}
              placeholder="例如：小深、雪"
              onChange={(event) => setProfileForm((prev) => ({ ...prev, nickname: event.target.value }))}
            />
          </Field>
          <Field label="相处便签" hint="只保存在本机，记录 TA 的喜好或你答应过的事">
            <textarea
              className="textarea"
              maxLength={280}
              rows={3}
              value={profileForm.note}
              placeholder="例如：喜欢热可可，讨厌被催"
              onChange={(event) => setProfileForm((prev) => ({ ...prev, note: event.target.value }))}
            />
          </Field>
        </div>
      </Modal>

      {/* ---------------------------------------------------------- 截图灯箱 */}
      <Modal open={Boolean(lightboxUrl)} title="小屋此刻 · 截图" onClose={() => setLightboxUrl(null)} width={880}>
        {lightboxUrl ? <img className="dorm-lightbox-img" src={lightboxUrl} alt="小屋此刻截图" /> : null}
      </Modal>
    </div>
  );
}
