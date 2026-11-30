import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { chibiSvg, ROOMMATE_BY_ID, ROOMMATES } from '../../shared/characters.ts';
import { get, post } from '../lib/api.ts';
import { loadLocal, saveLocal } from '../lib/api.ts';
import { packForChar, pickAction, SpritePlayer, usePetPacks } from '../lib/pets.tsx';
import { Icon } from '../components/icons.tsx';
import { VoiceInputButton } from '../components/VoiceInputButton.tsx';
import { useApp } from '../lib/appContext.tsx';
import { resolvePetDisplayName } from '../lib/petName.ts';
import {
  getTtsEngine,
  getTtsVoice,
  isTtsEnabled,
  setTtsEngine,
  setTtsVoice,
  setTtsEnabled,
  speakStream,
  speakTts,
  speechTextOf,
  stopTts,
  subscribeTts,
} from '../lib/tts.ts';

interface PetChatMessage {
  role: 'user' | 'assistant';
  text: string;
  at: number;
}

interface RoommateSnapshot {
  def: { id: string; name: string; title: string; catchphrases: string[]; character: Parameters<typeof chibiSvg>[0] };
  state: { mood: 'idle' | 'happy' | 'sleepy' | 'focus' | 'sad' | 'excited'; affinity: number; energy: number; level: number };
  levelInfo: { level: number; progress: number };
}

interface DashboardBrief {
  activities?: Array<{ id: string; kind: string; text: string; at: number }>;
}

interface MediaJobBrief {
  id?: string;
  status?: string;
  kind?: string;
}

declare global {
  interface Window {
    starnestDesktop?: {
      electron?: string;
      openMain?: () => void;
      hidePet?: () => void;
      openDataDir?: () => void;
      quit?: () => void;
      petDragStart?: (x: number, y: number, pet?: { left: number; top: number; width: number; height: number }) => void;
      petDragMove?: (x: number, y: number) => void;
      petDragEnd?: () => void;
      setIgnoreMouse?: (ignore: boolean) => void;
      getPetBounds?: () => Promise<{ x: number; y: number; width: number; height: number } | null>;
      petResize?: (width: number, height: number) => void;
      /** 桌宠在窗口内的滑动偏移（贴边时窗口停住、桌宠继续滑到屏幕边） */
      onPetOffset?: (cb: (offset: { dx: number; dy: number }) => void) => (() => void) | void;
      /** 贴边收纳状态推送（主进程 → 渲染层） */
      onPetDockState?: (
        cb: (state: { edge: 'left' | 'right' | 'top' | 'bottom' | null; tucked: boolean }) => void,
      ) => (() => void) | void;
      /** 从贴边收纳里滑出来 */
      petUntuck?: () => void;
    };
  }
}

const SIZE_PX = { s: 118, m: 152, l: 196 };
const STATUS_POLL_MS = 8_000;

/**
 * 桌面桌宠窗口（Electron 透明置顶窗口加载 #/pet）。
 * - 窗口无边框：拖动通过 IPC 手动跟随光标（preload: petDragStart/Move/End）
 * - 不再渲染底部三个按钮：单击桌宠弹出漫画风菜单，拖动换位
 * - 顶部漫画对话框实时显示任务/对话状态（轮询 dashboard + media jobs）
 * 浏览器里直接打开也能用，只是没有透明/置顶/真实窗口拖动。
 */
export default function PetWindowPage(_props: { params?: URLSearchParams }) {
  const { packs, refresh: refreshPacks } = usePetPacks();
  const { settings: appSettings, models } = useApp();
  const [roommateId, setRoommateId] = useState('shenxue');
  const [size, setSize] = useState(152);
  const [snapshot, setSnapshot] = useState<RoommateSnapshot | null>(null);
  const [bubble, setBubble] = useState<string | null>(null);
  const [status, setStatus] = useState('在陪你待机 · 单击打开菜单');
  const [menuOpen, setMenuOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatDraft, setChatDraft] = useState('');
  const [chatSending, setChatSending] = useState(false);
  // 工程绑定：对话时后端只注入目录结构 + README 摘要，不读源码原文
  const [workspace, setWorkspace] = useState<string>(() => loadLocal('pet.workspace.desktop', ''));
  const [workspaceName, setWorkspaceName] = useState('');
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceDraft, setWorkspaceDraft] = useState('');
  const [workspaceRecent, setWorkspaceRecent] = useState<Array<{ path: string; name: string }>>([]);
  const [workspaceError, setWorkspaceError] = useState('');
  const [chatMessages, setChatMessages] = useState<PetChatMessage[]>(() => loadLocal('pet.chat.desktop', []));
  const chatBodyRef = useRef<HTMLDivElement | null>(null);
  const chatInputRef = useRef<HTMLTextAreaElement | null>(null);
  /** 桌宠根 / 气泡 / 立绘舞台：用于让窗口宽度贴合桌宠、让气泡箭头始终指向头顶 */
  const rootRef = useRef<HTMLDivElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [inputH, setInputH] = useState(32);
  /** 陪玩状态（轮询 /api/game/companion/state 得到，用于菜单开关） */
  const [companionRunning, setCompanionRunning] = useState(false);
  const [companionModel, setCompanionModel] = useState("");

  /** 贴边收纳状态（主进程推送；浏览器里永远是自由态） */
  const [dock, setDock] = useState<{ edge: 'left' | 'right' | 'top' | 'bottom' | null; tucked: boolean }>({
    edge: null,
    tucked: false,
  });
  /** 桌宠在窗口内的滑动偏移（气泡与桌宠解耦：窗口贴边后桌宠还能贴到屏幕边） */
  const [petOffset, setPetOffset] = useState<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  useEffect(() => {
    const off = window.starnestDesktop?.onPetOffset?.((offset) =>
      setPetOffset({ dx: Number(offset?.dx) || 0, dy: Number(offset?.dy) || 0 }),
    );
    return () => {
      if (typeof off === 'function') off();
    };
  }, []);

  useEffect(() => {
    const off = window.starnestDesktop?.onPetDockState?.((next) =>
      setDock(next && next.edge ? { edge: next.edge, tucked: Boolean(next.tucked) } : { edge: null, tucked: false }),
    );
    return () => {
      if (typeof off === 'function') off();
    };
  }, []);
  const [visible, setVisible] = useState(true);
  const [ttsOn, setTtsOn] = useState(() => isTtsEnabled());
  const [speaking, setSpeaking] = useState(false);
  const [ttsEnginePref, setTtsEnginePrefState] = useState(() => getTtsEngine());
  const [ttsVoicePref, setTtsVoicePrefState] = useState(() => getTtsVoice());
  const [ttsOptions, setTtsOptions] = useState<{ engines: Array<{ id: string; label: string; available: boolean }>; voices: Array<{ id: string; label: string; engine: string }> }>({ engines: [], voices: [] });

  // 订阅全局 TTS 播放状态：正在朗读时输入栏显示可点的 ⏹
  useEffect(() => subscribeTts((s) => setSpeaking(s.speaking)), []);
  const [spriteFailed, setSpriteFailed] = useState(false);
  const ignoreRef = useRef<boolean | null>(null);

  // 透明窗口默认「点击穿透」：只有指针真正落在桌宠/气泡/菜单的可视区域时才关闭穿透。
  const applyIgnore = useCallback((ignore: boolean) => {
    if (ignoreRef.current === ignore) return;
    ignoreRef.current = ignore;
    window.starnestDesktop?.setIgnoreMouse?.(ignore);
  }, []);
  const dragRef = useRef<{ startX: number; startY: number; moved: boolean } | null>(null);

  // 透明背景（仅此路由）
  useEffect(() => {
    document.documentElement.classList.add('pet-window-mode');
    document.body.classList.add('pet-window-mode');
    return () => {
      document.documentElement.classList.remove('pet-window-mode');
      document.body.classList.remove('pet-window-mode');
    };
  }, []);

  useEffect(() => {
    let alive = true;
    // 设置页里换住客/尺寸/名字会把设置写进 /api/settings；桌宠是独立窗口，
    // 之前只读一次导致「换了桌宠但桌面窗口还是旧角色 / 看不到变化」。
    // 这里每 3 秒轮询一次，换角色后桌面桌宠 3 秒内自动跟随。
    const load = () =>
      get<typeof appSettings>('/api/settings')
        .then((settings) => {
          if (!alive) return;
          if (settings.petRoommateId) {
            setRoommateId((prev) => (prev === settings.petRoommateId ? prev : settings.petRoommateId as string));
          }
          const nextSize = SIZE_PX[settings.petSize ?? 'm'] ?? 152;
          setSize((prev) => (prev === nextSize ? prev : nextSize));
        })
        .catch(() => {});
    load();
    const timer = window.setInterval(load, 3_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [appSettings]);

  // 素材包列表也可能在运行期间更新（下载新桌宠素材后），定期刷新并重置失败兜底
  useEffect(() => {
    setSpriteFailed(false);
    const timer = window.setInterval(() => {
      void refreshPacks(true);
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [refreshPacks, roommateId]);

  // 点击穿透命中检测：指针在桌宠像素/气泡/菜单上时才把窗口变成可交互，
  // 其余透明区域一律穿透，避免 280×320 的窗口挡住桌面图标/其它窗口。
  useEffect(() => {
    const inside = (x: number, y: number, el: Element | null) => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    };
    const spriteHit = (x: number, y: number) => {
      const canvas = document.querySelector<HTMLCanvasElement>('.pet-sprite');
      if (!canvas || canvas.width <= 0 || canvas.height <= 0) return false;
      if (!inside(x, y, canvas)) return false;
      const rect = canvas.getBoundingClientRect();
      try {
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return true;
        const px = Math.min(canvas.width - 1, Math.max(0, Math.floor(((x - rect.left) / Math.max(1, rect.width)) * canvas.width)));
        const py = Math.min(canvas.height - 1, Math.max(0, Math.floor(((y - rect.top) / Math.max(1, rect.height)) * canvas.height)));
        const alpha = ctx.getImageData(px, py, 1, 1).data[3] ?? 0;
        return alpha > 8;
      } catch {
        // 读不到像素时退回画布矩形，宁可多拦住一点也不要让点击穿透到桌面
        return true;
      }
    };
    const hitTest = (x: number, y: number) => {
      if (dragRef.current) return true; // 拖动中保持可交互，避免松手前穿透
      if (menuOpen && inside(x, y, document.querySelector('.pet-window-menu'))) return true;
      if (chatOpen && inside(x, y, document.querySelector('.pet-window-chat'))) return true;
      if (spriteHit(x, y)) return true;
      // 代码绘制立绘（无素材包时）：stage 是方形 SVG
      if (!document.querySelector('.pet-sprite') && inside(x, y, document.querySelector('.pet-window-stage'))) return true;
      // 顶部漫画气泡：可见区域也可点（点击会弹出菜单）
      if (inside(x, y, document.querySelector('.pet-window-bubble'))) return true;
      return false;
    };
    let lastAt = 0;
    const onMove = (event: MouseEvent) => {
      const now = performance.now();
      if (now - lastAt < 30) return;
      lastAt = now;
      applyIgnore(!hitTest(event.clientX, event.clientY));
    };
    const onLeave = () => applyIgnore(true);
    window.addEventListener('mousemove', onMove, { passive: true });
    document.addEventListener('mouseleave', onLeave);
    // 兜底：如果一段时间没有任何指针事件（窗口被遮挡/指针移出），恢复穿透
    const guard = window.setInterval(() => {
      if (!dragRef.current && !menuOpen && !chatOpen) applyIgnore(true);
    }, 16_000);
    return () => {
      window.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseleave', onLeave);
      window.clearInterval(guard);
    };
  }, [applyIgnore, menuOpen, chatOpen]);

  useEffect(() => {
    let alive = true;
    const load = () =>
      get<RoommateSnapshot>(`/api/dorm/roommate/${roommateId}`)
        .then((data) => {
          if (alive) setSnapshot(data);
        })
        .catch(() => {});
    load();
    const timer = window.setInterval(load, 60_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [roommateId]);

  /* 实时状态：正在生成的任务优先，其次最近一条动态 */
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const [dashboard, jobs] = await Promise.all([
          get<DashboardBrief>('/api/dashboard').catch(() => null),
          get<MediaJobBrief[]>('/api/media/jobs?limit=10').catch(() => []),
        ]);
        if (!alive) return;
        const running = (Array.isArray(jobs) ? jobs : []).filter((job) => job?.status === 'running').length;
        if (running > 0) {
          setStatus(`正在生成 ${running} 个任务…`);
          return;
        }
        const latest = dashboard?.activities?.[0];
        setStatus(latest?.text ? `最近：${latest.text.slice(0, 42)}` : '在陪你待机 · 单击打开菜单');
      } catch {
        /* 状态轮询失败不影响桌宠 */
      }
    };
    void load();
    const timer = window.setInterval(load, STATUS_POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  const def = ROOMMATE_BY_ID.get(roommateId) ?? ROOMMATES[0];
  const petName = resolvePetDisplayName({ ...appSettings, petRoommateId: roommateId }, models, roommateId);
  const pack = packForChar(packs, roommateId);
  const action = pickAction(pack, snapshot?.state.mood ?? 'idle');
  const chibi = useMemo(() => chibiSvg(def.character, { mood: snapshot?.state.mood ?? 'idle', background: false }), [def, snapshot?.state.mood]);

  const speak = useCallback(() => {
    const phrase = def.catchphrases[Math.floor(Math.random() * def.catchphrases.length)] ?? '在的。';
    const energy = snapshot?.state.energy ?? 80;
    setBubble(energy < 30 ? `${phrase}（有点困了…）` : phrase);
    window.setTimeout(() => setBubble(null), 5000);
  }, [def, snapshot]);

  useEffect(() => {
    const timer = window.setTimeout(speak, 1400);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roommateId]);

  /* 上下文驱动的主动发言（R74）：定时取「时间+工程+记忆+观察」生成的气泡，
     默认开、可关；对话展开时不打扰、已有气泡时不叠加。 */
  useEffect(() => {
    const enabled = loadLocal<boolean>('pet.proactive.desktop', true) !== false;
    if (!enabled) return;
    const timer = window.setInterval(async () => {
      if (chatOpen || bubble) return;
      try {
        const res = await post<{ text?: string; source?: string }>('/api/dorm/pet/proactive', { roommateId });
        const text = (res.text ?? '').trim();
        if (text && res.source === 'model') {
          setBubble(text.slice(0, 40));
          window.setTimeout(() => setBubble(null), 6000);
        }
      } catch {
        /* 主动发言失败就安静跳过，不打扰用户 */
      }
    }, 6 * 60_000);
    return () => window.clearInterval(timer);
  }, [roommateId, chatOpen, bubble]);

  /* 桌面桌宠就地对话：每个住客单独存记录（与界面内桌宠隔离，避免互相覆盖） */
  useEffect(() => {
    saveLocal('pet.chat.desktop', chatMessages.slice(-30));
  }, [chatMessages]);
  useEffect(() => {
    if (!chatOpen) return;
    chatBodyRef.current?.scrollTo({ top: chatBodyRef.current.scrollHeight, behavior: 'smooth' });
  }, [chatOpen, chatMessages]);

  // 输入框：1 行起步，字数多了自动长高（最多 4 行 ≈ 96px），窗口高度同步跟随
  useEffect(() => {
    if (!chatOpen) return;
    const el = chatInputRef.current;
    if (!el) return;
    el.style.height = '32px';
    const next = Math.min(96, Math.max(32, el.scrollHeight));
    el.style.height = `${next}px`;
    setInputH(next);
  }, [chatOpen, chatDraft]);

  // 极简宽度：固定 344px（对标 Win11 搜索框），不再随输入变宽
  const chatW = useMemo(() => (workspaceOpen ? 324 : 344), [workspaceOpen]);

  const sendChat = useCallback(async () => {
    const text = chatDraft.trim();
    if (!text || chatSending) return;
    // 打断：用户发新消息时立刻停止朗读
    stopTts();
    const history = chatMessages.slice(-8).map((item) => ({ role: item.role, content: item.text }));
    setChatMessages((prev) => [...prev, { role: 'user', text, at: Date.now() }]);
    setChatDraft('');
    setChatSending(true);
    setBubble('让我想想…');
    try {
      const res = await post<{ text?: string }>('/api/dorm/pet/chat', {
        roommateId,
        message: text,
        history,
        workspace: workspace || undefined,
      });
      const reply = (res.text ?? '').trim() || '……';
      setChatMessages((prev) => [...prev, { role: 'assistant', text: reply, at: Date.now() }]);
      setBubble(reply.slice(0, 60));
      window.setTimeout(() => setBubble(null), 8000);
      // 自动朗读（开着语音播报时）；失败不打扰用户
      if (isTtsEnabled()) {
        void speakStream(speechTextOf(reply, 240)).catch((err) => { console.warn('[tts] 朗读失败', err && err.message || err); });
      }
    } catch {
      setChatMessages((prev) => [
        ...prev,
        { role: 'assistant', text: '（网络有点卡…再说一次？）', at: Date.now() },
      ]);
      setBubble(null);
    } finally {
      setChatSending(false);
    }
  }, [chatDraft, chatSending, chatMessages, roommateId, workspace]);

  /* 工程绑定：只读校验 + 记住最近使用，对话时带上结构摘要 */
  const refreshWorkspaceRecent = useCallback(async () => {
    try {
      const res = await get<{ recent: Array<{ path: string; name: string }> }>('/api/dorm/pet/workspaces');
      setWorkspaceRecent(res.recent ?? []);
    } catch {
      setWorkspaceRecent([]);
    }
  }, []);

  const bindWorkspace = useCallback(async (rawPath: string) => {
    const target = rawPath.trim();
    if (!target) {
      setWorkspace('');
      setWorkspaceName('');
      saveLocal('pet.workspace.desktop', '');
      setWorkspaceError('');
      setWorkspaceOpen(false);
      return;
    }
    try {
      const res = await post<{ ok: boolean; workspace: { path: string; name: string } }>('/api/dorm/pet/workspace', { path: target });
      setWorkspace(res.workspace.path);
      setWorkspaceName(res.workspace.name);
      saveLocal('pet.workspace.desktop', res.workspace.path);
      setWorkspaceError('');
      setWorkspaceOpen(false);
      setWorkspaceDraft('');
      setChatMessages((prev) => [...prev, { role: 'assistant', text: `记住了，现在盯着「${res.workspace.name}」这个工程。`, at: Date.now() }]);
      void refreshWorkspaceRecent();
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : '目录不存在或读不了');
    }
  }, [refreshWorkspaceRecent]);

  // 打开对话面板时恢复工程名与最近目录
  useEffect(() => {
    if (!chatOpen || !workspace) return;
    setWorkspaceName(workspace.split(/[\\/]/).filter(Boolean).pop() ?? workspace);
    void refreshWorkspaceRecent();
  }, [chatOpen, workspace, refreshWorkspaceRecent]);

  // 空闲态窗口：左右各留 64px 滑动余量 → 窗口贴边后桌宠还能继续滑到屏幕边缘，气泡留在原位
  const PET_SLIDE = 64;
  const IDLE_SIZE = { w: size + PET_SLIDE * 2, h: size + 148 };
  // 打开对话时拉一次可用引擎/音色（缓存 60s 内不重复请求）
  const ttsStatusLoadedRef = useRef(false);
  useEffect(() => {
    if (!chatOpen || ttsStatusLoadedRef.current) return;
    ttsStatusLoadedRef.current = true;
    void get<{
      engines: Array<{ id: string; label: string; available: boolean }>;
      voices: Array<{ id: string; label: string; engine: string }>;
    }>('/api/tts/status')
      .then((data) => setTtsOptions({ engines: data.engines ?? [], voices: data.voices ?? [] }))
      .catch(() => undefined);
  }, [chatOpen]);

  const openChat = () => {
    setMenuOpen(false);
    setBubble(null); // 清掉待机台词，弹出时只留输入框一个对话框
    setChatOpen(true);
    applyIgnore(false);
  };
  const toggleCompanion = async () => {
    try {
      if (companionRunning) {
        await post("/api/game/companion/stop", {});
        setCompanionRunning(false);
        setBubble("陪玩已关闭");
      } else {
        await post("/api/game/companion/start", {});
        setCompanionRunning(true);
        setBubble("陪玩已开启：我看你玩游戏，随时说两句");
      }
      window.setTimeout(() => setBubble(null), 6000);
    } catch {
      setBubble("陪玩开关失败：后端未就绪？");
      window.setTimeout(() => setBubble(null), 5000);
    }
  };

  const closeChat = () => {
    setChatOpen(false);
    setWorkspaceOpen(false);
  };
  // 对话时输入框排在桌宠上方（流式，不遮挡）：高度 = 桌宠 + 输入框 + 气泡 + 间距
  useEffect(() => {
    if (!chatOpen) {
      window.starnestDesktop?.petResize?.(IDLE_SIZE.w, IDLE_SIZE.h);
      return;
    }
    const h = size + 78 + inputH + (workspaceOpen ? 150 : 0);
    window.starnestDesktop?.petResize?.(chatW, h);
  }, [chatOpen, workspaceOpen, size, inputH, chatW]);

  // 空闲态窗口尺寸（只在尺寸/内容变化时发一次，避免和偏移互相触发）
  const lastIdleSizeRef = useRef({ w: 0, h: 0 });
  useEffect(() => {
    if (chatOpen || !visible) return;
    const next = { w: IDLE_SIZE.w, h: IDLE_SIZE.h };
    if (lastIdleSizeRef.current.w === next.w && lastIdleSizeRef.current.h === next.h) return;
    lastIdleSizeRef.current = next;
    const t = window.setTimeout(() => window.starnestDesktop?.petResize?.(next.w, next.h), 0);
    return () => window.clearTimeout(t);
  }, [chatOpen, visible, size, bubble, status, menuOpen, IDLE_SIZE.w, IDLE_SIZE.h]);

  // 气泡小三角：始终指向桌宠头顶（桌宠在窗口内滑动时跟着走）
  useEffect(() => {
    if (chatOpen || !visible) return;
    const t = window.setTimeout(() => {
      const bubbleEl = bubbleRef.current;
      const stage = stageRef.current;
      if (!bubbleEl || !stage) return;
      const b = bubbleEl.getBoundingClientRect();
      const s = stage.getBoundingClientRect();
      if (!b.width || !s.width) return;
      const headX = s.left + s.width / 2; // 桌宠头顶（立绘水平中心）
      const rel = Math.min(Math.max(headX - b.left, 12), Math.max(12, b.width - 12));
      bubbleEl.style.setProperty('--arrow-x', `${Math.round(rel)}px`);
    }, 60);
    return () => window.clearTimeout(t);
  }, [chatOpen, visible, size, bubble, status, menuOpen, petOffset.dx, petOffset.dy]);

  // 游戏陪玩台词：轮询后端最新台词，显示在气泡文本框（文字必须可见），开了语音就顺带播
  const lastCompanionAtRef = useRef(0);
  useEffect(() => {
    if (chatOpen || !visible) return;
    let stopped = false;
    const poll = async () => {
      try {
        const data = await get<{
          running: boolean;
          model?: string;
          lines: Array<{ at: number; text: string; speaker?: string | null; sceneId?: number; audioUrl?: string }>;
        }>('/api/game/companion/state');
        if (stopped) return;
        setCompanionRunning(Boolean(data?.running));
        if (typeof data?.model === "string") setCompanionModel(data.model);
        const line = data?.lines?.[0];
        const fresh = line && line.at > lastCompanionAtRef.current && Date.now() - line.at < 90_000;
        if (!fresh || !line) return;
        lastCompanionAtRef.current = line.at;
        const bubbleText = line.speaker ? line.speaker + '：' + line.text : line.text;
        setBubble(bubbleText);
        window.setTimeout(() => setBubble((prev) => (prev === bubbleText ? null : prev)), 12_000);
        if (isTtsEnabled() && line.audioUrl) {
          try {
            const audio = new Audio(line.audioUrl);
            void audio.play().catch(() => undefined);
          } catch {
            /* 浏览器拦自动播放时忽略，文字气泡仍然显示 */
          }
        }
      } catch {
        /* 后端未就绪时静默重试 */
      }
    };
    void poll();
    const timer = window.setInterval(poll, 1500);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [chatOpen, visible]);

  // 「点击对话框之外就退出对话」：失焦（点到其它窗口/桌面）即关闭
  useEffect(() => {
    if (!chatOpen) return;
    const onBlur = () => {
      window.starnestDesktop?.petResize?.(IDLE_SIZE.w, IDLE_SIZE.h);
      setChatOpen(false);
      setWorkspaceOpen(false);
    };
    window.addEventListener('blur', onBlur);
    return () => window.removeEventListener('blur', onBlur);
  }, [chatOpen]);
  const hide = () => {
    setVisible(false);
    window.starnestDesktop?.hidePet?.();
  };
  const openMain = () => {
    setMenuOpen(false);
    window.starnestDesktop?.openMain?.();
  };

  /* 拖动：无边框窗口用 IPC 跟随光标；拖动距离 < 4px 视为单击 */
  const onPointerDown = (event: React.PointerEvent) => {
    if (event.button !== 0) return;
    applyIgnore(false);
    dragRef.current = { startX: event.screenX, startY: event.screenY, moved: false };
    const stage = stageRef.current;
    const rect = stage?.getBoundingClientRect();
    window.starnestDesktop?.petDragStart?.(
      event.screenX,
      event.screenY,
      rect ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : undefined,
    );
    (event.target as HTMLElement).setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (Math.abs(event.screenX - drag.startX) + Math.abs(event.screenY - drag.startY) > 4) {
      drag.moved = true;
    }
  };
  const endDrag = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    window.starnestDesktop?.petDragEnd?.();
    return drag;
  };
  const onContextMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    setChatOpen(false);
    setMenuOpen((prev) => !prev);
  };
  const onPointerUp = (event?: React.PointerEvent) => {
    const drag = endDrag();
    if (event) {
      try {
        (event.target as Element).releasePointerCapture?.(event.pointerId);
      } catch {
        /* ignore */
      }
    }
    // 单击桌宠：直接开/关对话气泡（不再先弹菜单）；菜单改由右键触发。
    if (drag && !drag.moved) {
      if (chatOpen) {
        closeChat();
      } else {
        setMenuOpen(false);
        openChat();
      }
    }
  };
  // 安全网：指针事件丢失 / 窗口失焦时立即结束拖动，避免卡在拖动状态
  useEffect(() => {
    const finish = () => {
      if (!dragRef.current) return;
      dragRef.current = null;
      window.starnestDesktop?.petDragEnd?.();
    };
    window.addEventListener('pointerup', finish);
    window.addEventListener('blur', finish);
    return () => {
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('blur', finish);
    };
  }, []);

  if (!visible) return null;

  return (
    <div
      ref={rootRef}
      className={`pet-window${dock.tucked && dock.edge ? ` is-tucked tuck-${dock.edge}` : ''}`}
      data-testid="pet-window"
      data-roommate-id={roommateId}
      data-dock-edge={dock.edge ?? ''}
      data-tucked={dock.tucked ? '1' : '0'}
      data-sprite={spriteFailed ? 'fallback' : pack && action ? 'sprite' : 'chibi'}
    >
      {dock.tucked && dock.edge ? (
        <div
          className="pet-tuck-tab"
          data-testid="pet-tuck-tab"
          title="桌宠已收纳到边上：鼠标移过来（或点一下）就滑出来"
          role="button"
          tabIndex={0}
          onClick={() => window.starnestDesktop?.petUntuck?.()}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') window.starnestDesktop?.petUntuck?.();
          }}
        >
          <span className="pet-tuck-dot" />
          <span className="pet-tuck-dot" />
          <span className="pet-tuck-dot" />
        </div>
      ) : null}
      {menuOpen ? (
        <div className="pet-window-menu" data-testid="pet-window-menu">
          <div className="pet-window-menu-title">{petName}</div>
          <button type="button" onClick={openChat}>
            <Icon name="chat" size={12} /> 和桌宠聊天
          </button>
          <button type="button" onClick={() => { setMenuOpen(false); speak(); }}>
            <Icon name="spark" size={12} /> 说句话
          </button>
          <button type="button" onClick={() => void toggleCompanion()}>
            <Icon name={companionRunning ? "stop" : "play"} size={12} /> {companionRunning ? "停止陪玩" : "开始陪玩"}
          </button>
          <button type="button" onClick={openMain}>
            <Icon name="home" size={12} /> 打开星巢
          </button>
          <button type="button" onClick={hide}>
            <Icon name="close" size={12} /> 回到托盘
          </button>
          <div className="pet-window-menu-hint">{companionRunning ? "陪玩中 · " + (companionModel || "qwen2.5:1.5b") : "单击对话 · 拖动换位"}</div>
        </div>
      ) : chatOpen && !bubble ? null : (
        <div className="pet-window-bubble" data-testid="pet-window-status" ref={bubbleRef}>
          {bubble ?? status}
        </div>
      )}
      {chatOpen ? (
        <div className="pet-window-chat" data-testid="pet-window-chat" style={{ width: chatW }}>
          {workspaceOpen ? (
            <div className="pet-chat-wsbox">
              <div className="pet-chat-wsrow">
                <input
                  className="input"
                  value={workspaceDraft}
                  placeholder="粘贴工程文件夹路径，如 G:\GPT_prj\ai"
                  onChange={(event) => { setWorkspaceDraft(event.target.value); setWorkspaceError(''); }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      void bindWorkspace(workspaceDraft);
                    }
                  }}
                />
                <button type="button" className="btn btn-primary btn-sm" disabled={!workspaceDraft.trim()} onClick={() => void bindWorkspace(workspaceDraft)}>
                  绑定
                </button>
              </div>
              {workspaceRecent.length ? (
                <div className="pet-chat-wsrecent">
                  {workspaceRecent.map((item) => (
                    <button key={item.path} type="button" className="pet-chat-wschip" title={item.path} onClick={() => void bindWorkspace(item.path)}>
                      {item.name}
                    </button>
                  ))}
                </div>
              ) : null}
              {workspace ? (
                <button type="button" className="pet-chat-wsclear" onClick={() => void bindWorkspace('')}>
                  取消绑定（当前：{workspaceName}）
                </button>
              ) : null}
              {workspaceError ? <div className="pet-chat-wserr tiny">{workspaceError}</div> : null}
              <div className="pet-chat-wshint tiny">只读目录结构和 README 摘要，不会上传源码原文</div>
            </div>
          ) : null}
          {chatMessages.length || chatSending ? (
            <div className="pet-window-chat-body" ref={chatBodyRef}>
              {chatMessages.map((item, index) => (
                <div key={`${item.at}-${index}`} className={`pet-chat-row ${item.role}`}>
                  <span className="pet-chat-msg">{item.text}</span>
                </div>
              ))}
              {chatSending ? <p className="pet-window-chat-empty">……正在想</p> : null}
            </div>
          ) : null}
          <div className="pet-window-chat-input">
            <button
              type="button"
              className={`pet-window-chat-icon ${workspace ? 'on' : ''}`.trim()}
              title={workspace ? `工程：${workspace}（点击管理）` : '绑定工程文件夹'}
              onClick={() => {
                setWorkspaceOpen((prev) => !prev);
                if (!workspaceOpen) void refreshWorkspaceRecent();
              }}
            >
              <Icon name="folder" size={13} />
            </button>
            <textarea
              ref={chatInputRef}
              className="pet-chat-input"
              rows={1}
              value={chatDraft}
              placeholder={workspaceName ? `关于「${workspaceName}」聊点什么…` : '说点什么…'}
              onChange={(event) => setChatDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void sendChat();
                }
              }}
            />
            <VoiceInputButton
              disabled={chatSending}
              onStart={() => stopTts()}
              onText={(text) => setChatDraft((prev) => (prev ? `${prev}${/\s$/.test(prev) ? '' : ' '}${text}` : text))}
            />
            <button
              type="button"
              className={`pet-window-chat-icon ${ttsOn || speaking ? 'on' : ''}`.trim()}
              title={speaking ? '正在朗读，点击停止（打断）' : ttsOn ? '语音播报：开（点击关闭）' : '语音播报：关（点击打开）'}
              aria-pressed={ttsOn}
              onClick={() => {
                if (speaking) {
                  stopTts();
                  return;
                }
                const next = !ttsOn;
                setTtsOn(next);
                setTtsEnabled(next);
                if (!next) stopTts();
              }}
            >
              {speaking ? '⏹' : <Icon name={ttsOn ? 'volume' : 'mute'} size={13} />}
            </button>
            <button
              type="button"
              className="pet-window-chat-send"
              onClick={() => void sendChat()}
              disabled={!chatDraft.trim() || chatSending}
              title="发送（Enter）"
            >
              <Icon name="send" size={12} />
            </button>
            <button type="button" className="pet-window-chat-icon" onClick={closeChat} title="关闭对话" aria-label="关闭对话">
              <Icon name="close" size={11} />
            </button>
          </div>
        </div>
      ) : null}
      <div
        ref={stageRef}
        className="pet-window-stage"
        style={{ width: size, transform: `translate(${petOffset.dx}px, ${petOffset.dy}px)` }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onContextMenu={onContextMenu}
        onDoubleClick={openMain}
        title="单击对话 · 右键菜单 · 拖动换位 · 双击打开星巢"
      >
        {pack && action && !spriteFailed ? (
          <SpritePlayer
            pack={pack}
            actionId={action.id}
            size={size}
            onFailed={() => setSpriteFailed(true)}
          />
        ) : (
          <div style={{ width: size, height: size }} dangerouslySetInnerHTML={{ __html: chibi }} />
        )}
      </div>
    </div>
  );
}
