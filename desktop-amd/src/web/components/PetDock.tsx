import { useCallback, useEffect, useRef, useState } from 'react';
import { ROOMMATE_BY_ID, chibiSvg } from '../../shared/characters.ts';
import { api, get, post, saveLocal, loadLocal } from '../lib/api.ts';
import { packForChar, pickAction, usePetPacks, SpritePlayer } from '../lib/pets.tsx';
import { useApp } from '../lib/appContext.tsx';
import { navigate, useRoute } from '../lib/router.ts';
import { resolvePetDisplayName } from '../lib/petName.ts';
import { Icon } from './icons.tsx';
import { VoiceInputButton } from './VoiceInputButton.tsx';

interface RoommateSnapshot {
  def: { id: string; name: string; catchphrases: string[]; character: Parameters<typeof chibiSvg>[0] };
  state: { mood: 'idle' | 'happy' | 'sleepy' | 'focus' | 'sad' | 'excited'; affinity: number; energy: number; level: number };
  levelInfo: { level: number; next: number; progress: number };
}

type PetChatMessage = { role: 'user' | 'assistant'; text: string; at: number };

interface HouseLiveBrief {
  themeId?: string;
  node_id?: string;
  node_label?: string;
  character?: { roommateId?: string };
}

const SIZE_PX = { s: 116, m: 152, l: 196 };
/** 宿舍面板换肤后广播的事件（同页内生效；其它标签页靠 localStorage storage 事件） */
export const DORM_SKIN_EVENT = 'starnest:dorm-skin';
/** 随机小事件最小间隔：定时路径 55 分钟、点击路径 10 分钟，避免刷屏 */
const RANDOM_EVENT_HOURLY_GAP = 55 * 60_000;
const RANDOM_EVENT_CLICK_GAP = 10 * 60_000;

/**
 * 桌宠：右下角常驻。
 * - 皮肤优先读宿舍页的 skins 映射（/api/dorm/skins），没有再按 charId 匹配素材包，最后回落 SVG 立绘。
 * - 宿舍「桌宠素材」面板保存皮肤后会广播 DORM_SKIN_EVENT，这里即时换装。
 * - 随机小事件：每小时 / 点击时 10% 概率，用主题节点 prompt 生成一句气泡并写入回忆（有节流，不轰炸）。
 */
export function PetDock() {
  const { settings, models } = useApp();
  const route = useRoute();
  const { packs } = usePetPacks();
  const [snapshot, setSnapshot] = useState<RoommateSnapshot | null>(null);
  const [hidden, setHidden] = useState(() => loadLocal('pet.hidden', false));
  const [bubble, setBubble] = useState<string | null>(null);
  const [pos, setPos] = useState(() => loadLocal('pet.pos', { x: 0, y: 0 }));
  const [skins, setSkins] = useState<Record<string, string>>({});
  const [clickThrough, setClickThrough] = useState(() => loadLocal('pet.clickThrough', false));
  const [menuOpen, setMenuOpen] = useState(false);
  const toggleClickThrough = () => {
    setClickThrough((prev) => {
      const next = !prev;
      saveLocal('pet.clickThrough', next);
      return next;
    });
  };
  const [menuSkinOpen, setMenuSkinOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatDraft, setChatDraft] = useState('');
  const [chatSending, setChatSending] = useState(false);
  const [chatMessages, setChatMessages] = useState<PetChatMessage[]>(() => loadLocal('pet.chat.shenxue', []));
  /** 桌宠绑定的工程目录（本机路径），绑定后对话会带上目录结构摘要 */
  const [workspace, setWorkspace] = useState<string>(() => loadLocal('pet.workspace', ''));
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceDraft, setWorkspaceDraft] = useState('');
  const [workspaceRecent, setWorkspaceRecent] = useState<Array<{ path: string; name: string }>>([]);
  const [workspaceError, setWorkspaceError] = useState('');
  const chatBodyRef = useRef<HTMLDivElement | null>(null);
  const dragMovedRef = useRef(false);
  const longPressRef = useRef<number | null>(null);
  const dragRef = useRef<{ startX: number; startY: number; baseX: number; baseY: number } | null>(null);

  const roommateId = settings.petRoommateId || 'shenxue';
  const petName = resolvePetDisplayName(settings, models, roommateId);

  useEffect(() => {
    if (!settings.petEnabled) return;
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
  }, [roommateId, settings.petEnabled]);

  /* ------------------------------------------------------------ 宿舍皮肤映射 */

  useEffect(() => {
    let alive = true;
    const loadSkins = () =>
      get<{ ok?: boolean; skins?: Record<string, string> }>('/api/dorm/skins')
        .then((data) => {
          if (alive) setSkins(data.skins ?? {});
        })
        .catch(() => {});
    loadSkins();
    const onSkinEvent = () => loadSkins();
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'starnest.dorm.skinRevision') loadSkins();
    };
    window.addEventListener(DORM_SKIN_EVENT, onSkinEvent);
    window.addEventListener('storage', onStorage);
    return () => {
      alive = false;
      window.removeEventListener(DORM_SKIN_EVENT, onSkinEvent);
      window.removeEventListener('storage', onStorage);
    };
  }, [roommateId]);

  // 每个角色的桌宠聊天记录单独保存
  useEffect(() => {
    setChatMessages(loadLocal(`pet.chat.${roommateId}`, []));
  }, [roommateId]);
  useEffect(() => {
    saveLocal(`pet.chat.${roommateId}`, chatMessages.slice(-30));
  }, [roommateId, chatMessages]);
  useEffect(() => {
    if (!chatOpen) return;
    chatBodyRef.current?.scrollTo({ top: chatBodyRef.current.scrollHeight, behavior: 'smooth' });
  }, [chatOpen, chatMessages]);

  useEffect(() => {
    saveLocal('pet.hidden', hidden);
  }, [hidden]);
  useEffect(() => {
    saveLocal('pet.pos', pos);
  }, [pos]);

  /* ------------------------------------------------------------ 随机小事件 */

  const triggerRandomEvent = useCallback(
    async (minGapMs: number) => {
      const last = Number(loadLocal('pet.randomEventAt', 0)) || 0;
      if (Date.now() - last < minGapMs) return;
      saveLocal('pet.randomEventAt', Date.now());
      try {
        const live = await get<HouseLiveBrief>('/api/house/live/state.json');
        let context = live?.node_label ? `此刻在小屋里：${live.node_label}` : '在宿舍里安静待着';
        // 主题节点的 prompt 是最贴合当前画面的上下文；拿不到就用节点名兜底
        if (live?.themeId) {
          try {
            const theme = await get<{ config?: { flow?: { nodes?: Array<{ id?: string; prompt?: string; label?: string }> } } }>(
              `/api/house/themes/${encodeURIComponent(live.themeId)}`,
            );
            const node = theme.config?.flow?.nodes?.find((item) => item.id === live.node_id);
            if (node?.prompt?.trim()) context = node.prompt.trim();
          } catch {
            /* 主题详情拿不到不影响随机事件 */
          }
        }
        const res = await post<{ text?: string; bubble?: { text?: string } }>('/api/dorm/house/bubble', { roommateId, context });
        const text = (res.text ?? res.bubble?.text ?? '').trim();
        if (!text) return;
        setBubble(text);
        window.setTimeout(() => setBubble(null), 7000);
        await post('/api/dorm/memories', { roommateId, text: `小屋随机事件：${text}`, type: 'random' });
        // 顺手同步到小屋舞台气泡（house 引擎不可用时忽略）
        try {
          await post('/api/house/live/bubble', { text });
        } catch {
          /* optional */
        }
      } catch {
        /* 随机事件失败静默，不影响桌宠 */
      }
    },
    [roommateId],
  );

  // 每小时一次（每 5 分钟检查一次是否到点，避免定时器漂移）
  useEffect(() => {
    if (!settings.petEnabled) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void triggerRandomEvent(RANDOM_EVENT_HOURLY_GAP);
    }, 5 * 60_000);
    return () => window.clearInterval(timer);
  }, [settings.petEnabled, triggerRandomEvent]);

  const speak = useCallback(() => {
    const def = ROOMMATE_BY_ID.get(roommateId);
    const phrase = def?.catchphrases[Math.floor(Math.random() * def.catchphrases.length)] ?? '在的。';
    const energy = snapshot?.state.energy ?? 80;
    const text = energy < 30 ? `${phrase}（有点困了…要摸摸头吗）` : phrase;
    setBubble(text);
    window.setTimeout(() => setBubble(null), 6000);
    // 点击桌宠 10% 触发随机小事件（10 分钟节流，避免轰炸）
    if (Math.random() < 0.1) void triggerRandomEvent(RANDOM_EVENT_CLICK_GAP);
  }, [roommateId, snapshot, triggerRandomEvent]);

  const openPetChat = useCallback(() => {
    setMenuOpen(false);
    setMenuSkinOpen(false);
    setChatOpen(true);
    setChatMessages((prev) => {
      if (prev.length) return prev;
      const defNow = ROOMMATE_BY_ID.get(roommateId);
      const hello = defNow?.catchphrases[Math.floor(Math.random() * defNow.catchphrases.length)] ?? '在呢，想聊什么？';
      return [{ role: 'assistant', text: hello, at: Date.now() }];
    });
  }, [roommateId]);

  const sendPetMessage = async () => {
    const text = chatDraft.trim();
    if (!text || chatSending) return;
    const history = chatMessages.slice(-8).map((item) => ({ role: item.role, content: item.text }));
    setChatMessages((prev) => [...prev, { role: 'user', text, at: Date.now() }]);
    setChatDraft('');
    setChatSending(true);
    try {
      const res = await post<{ text?: string; source?: string }>('/api/dorm/pet/chat', {
        roommateId,
        message: text,
        history,
        workspace: workspace || undefined,
      });
      const reply = (res.text ?? '').trim() || '……';
      setChatMessages((prev) => [...prev, { role: 'assistant', text: reply, at: Date.now() }]);
    } catch {
      setChatMessages((prev) => [
        ...prev,
        { role: 'assistant', text: '（网络有点卡…再说一次？）', at: Date.now() },
      ]);
    } finally {
      setChatSending(false);
    }
  };

  /**
   * 绑定工程目录：后端只读校验路径存在，并记住最近使用；
   * 对话时后端只注入「目录结构 + README 摘要」，不会把源码原文发给模型。
   */
  const bindWorkspace = async (rawPath: string) => {
    const target = rawPath.trim();
    if (!target) {
      setWorkspace('');
      saveLocal('pet.workspace', '');
      setWorkspaceError('');
      return;
    }
    try {
      const res = await post<{ ok: boolean; workspace: { path: string; name: string } }>(
        '/api/dorm/pet/workspace',
        { path: target },
      );
      setWorkspace(res.workspace.path);
      saveLocal('pet.workspace', res.workspace.path);
      setWorkspaceError('');
      setWorkspaceOpen(false);
      setWorkspaceDraft('');
      await refreshWorkspaceRecent();
      setChatMessages((prev) => [
        ...prev,
        { role: 'assistant', text: `记住了，现在盯着「${res.workspace.name}」这个工程。`, at: Date.now() },
      ]);
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : '目录不存在或读不了');
    }
  };

  const refreshWorkspaceRecent = async () => {
    try {
      const res = await get<{ recent: Array<{ path: string; name: string }> }>('/api/dorm/pet/workspaces');
      setWorkspaceRecent(res.recent ?? []);
    } catch {
      setWorkspaceRecent([]);
    }
  };

  if (!settings.petEnabled || hidden) return null;

  const skinPackId = skins[roommateId];
  const skinPack = skinPackId ? packs.find((item) => item.id === skinPackId) : undefined;
  const pack = skinPack ?? packForChar(packs, roommateId);
  const action = pickAction(pack, snapshot?.state.mood ?? 'idle');
  const size = SIZE_PX[settings.petSize] ?? 180;
  const def = ROOMMATE_BY_ID.get(roommateId);
  const chibi = def ? chibiSvg(def.character, { mood: snapshot?.state.mood ?? 'idle', background: false }) : null;
  // 对话页底部是输入框，桌宠上移避免挡住发送按钮
  const bottomOffset = route.key === 'chat' ? 118 : 18;

  /* ------------------------------------------------------------ 右键 / 长按菜单 */

  const assignPetSkin = useCallback(
    async (packId: string | null) => {
      setMenuOpen(false);
      setMenuSkinOpen(false);
      try {
        const res = await api<{ ok?: boolean; skins?: Record<string, string> }>('/api/dorm/skins', {
          method: 'PUT',
          json: { roommateId, packId },
        });
        setSkins(res.skins ?? {});
        saveLocal('dorm.skinRevision', Date.now());
        window.dispatchEvent(new Event(DORM_SKIN_EVENT));
      } catch {
        /* 换肤失败静默，桌宠保持默认 */
      }
    },
    [roommateId],
  );

  useEffect(() => {
    if (!menuOpen) return;
    const close = () => {
      setMenuOpen(false);
      setMenuSkinOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const openMenu = () => {
    setMenuOpen(true);
    setMenuSkinOpen(false);
  };
  const clearLongPress = () => {
    if (longPressRef.current !== null) {
      window.clearTimeout(longPressRef.current);
      longPressRef.current = null;
    }
  };

  const menuBoxStyle: React.CSSProperties = {
    position: 'absolute',
    right: 0,
    bottom: 'calc(100% + 8px)',
    width: 196,
    padding: 6,
    display: 'grid',
    gap: 2,
    borderRadius: 12,
    border: '1px solid var(--line-strong)',
    background: 'var(--surface)',
    boxShadow: '0 18px 40px -24px rgba(0, 0, 0, 0.45)',
    zIndex: 120,
  };
  const menuItemStyle: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    gap: 7,
    width: '100%',
    padding: '6px 8px',
    borderRadius: 8,
    border: 'none',
    background: 'none',
    color: 'var(--text-2)',
    fontSize: 12.5,
    textAlign: 'left',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  };

  const onPointerDown = (event: React.PointerEvent) => {
    dragMovedRef.current = false;
    dragRef.current = { startX: event.clientX, startY: event.clientY, baseX: pos.x, baseY: pos.y };
    (event.target as HTMLElement).setPointerCapture?.(event.pointerId);
    if (event.pointerType !== 'mouse') {
      clearLongPress();
      longPressRef.current = window.setTimeout(() => openMenu(), 550);
    }
  };
  const onPointerMove = (event: React.PointerEvent) => {
    if (!dragRef.current) return;
    if (Math.abs(event.clientX - dragRef.current.startX) + Math.abs(event.clientY - dragRef.current.startY) > 4) {
      dragMovedRef.current = true;
    }
    setPos({
      x: dragRef.current.baseX + (event.clientX - dragRef.current.startX),
      y: dragRef.current.baseY + (event.clientY - dragRef.current.startY),
    });
  };
  const onPointerUp = () => {
    dragRef.current = null;
    clearLongPress();
  };

  return (
    <div
      className="pet-dock"
      style={{ transform: `translate(${pos.x}px, ${pos.y}px)`, bottom: bottomOffset }}
      data-skin={skinPackId ?? ''}
    >
      {bubble ? <div className="pet-bubble">{bubble}</div> : null}
      {chatOpen ? (
        <div
          className="pet-chat pet-chat-panel"
          onPointerDown={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.preventDefault()}
          data-testid="pet-chat"
        >
          <div className="pet-chat-head">
            <span className="pet-chat-name">{petName} · 陪伴对话</span>
            <button
              type="button"
              className={`pet-chat-ws ${workspace ? 'on' : ''}`.trim()}
              onClick={() => {
                setWorkspaceOpen((prev) => !prev);
                if (!workspaceOpen) void refreshWorkspaceRecent();
              }}
              title={workspace ? `已绑定工程：${workspace}` : '绑定一个工程文件夹，对话时带上它的结构'}
            >
              {workspace ? `📁 ${workspace.split(/[\\/]/).filter(Boolean).pop() ?? workspace}` : '📁 绑定工程'}
            </button>
            <button type="button" className="pet-chat-close" onClick={() => setChatOpen(false)} aria-label="关闭对话">
              <Icon name="close" size={14} />
            </button>
          </div>
          {workspaceOpen ? (
            <div className="pet-chat-wsbox">
              <div className="pet-chat-wsrow">
                <input
                  className="input"
                  value={workspaceDraft}
                  placeholder="粘贴工程文件夹路径，如 G:\GPT_prj\ai"
                  onChange={(event) => {
                    setWorkspaceDraft(event.target.value);
                    setWorkspaceError('');
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void bindWorkspace(workspaceDraft);
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!workspaceDraft.trim()}
                  onClick={() => void bindWorkspace(workspaceDraft)}
                >
                  绑定
                </button>
              </div>
              {workspaceRecent.length ? (
                <div className="pet-chat-wsrecent">
                  {workspaceRecent.map((item) => (
                    <button
                      key={item.path}
                      type="button"
                      className="pet-chat-wschip"
                      title={item.path}
                      onClick={() => void bindWorkspace(item.path)}
                    >
                      {item.name}
                    </button>
                  ))}
                </div>
              ) : null}
              {workspace ? (
                <button type="button" className="pet-chat-wsclear" onClick={() => void bindWorkspace('')}>
                  取消绑定（当前：{workspace}）
                </button>
              ) : null}
              {workspaceError ? <div className="pet-chat-wserr tiny">{workspaceError}</div> : null}
              <div className="pet-chat-wshint tiny">只读目录结构和 README 摘要，不会上传源码原文</div>
            </div>
          ) : null}
          <div className="pet-chat-body" ref={chatBodyRef}>
            {chatMessages.map((item, index) => (
              <div key={index} className={`pet-chat-row ${item.role}`}>
                <div className="pet-chat-msg">{item.text}</div>
              </div>
            ))}
            {chatSending ? <div className="pet-chat-typing">正在输入…</div> : null}
          </div>
          <form
            className="pet-chat-input"
            onSubmit={(event) => {
              event.preventDefault();
              void sendPetMessage();
            }}
          >
            <textarea
              className="input pet-chat-textarea"
              value={chatDraft}
              rows={2}
              maxLength={500}
              placeholder={workspace ? `关于「${workspace.split(/[\\/]/).filter(Boolean).pop()}」想聊什么？` : '说点什么…（Enter 发送，Shift+Enter 换行）'}
              onChange={(event) => setChatDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void sendPetMessage();
                }
              }}
            />
            <div className="pet-chat-actions">
              <VoiceInputButton
                disabled={chatSending}
                onText={(text) => setChatDraft((prev) => (prev ? `${prev}${/\s$/.test(prev) ? '' : ' '}${text}` : text))}
              />
              <span className="spacer" />
              <button type="submit" className="btn btn-primary btn-sm" disabled={chatSending || !chatDraft.trim()}>
                发送
              </button>
            </div>
          </form>
        </div>
      ) : null}
      {menuOpen ? (
        <div
          style={menuBoxStyle}
          onPointerDown={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.preventDefault()}
          data-testid="pet-context-menu"
        >
          <button type="button" style={menuItemStyle} onClick={() => { setMenuOpen(false); navigate('/chat'); }}>
            💬 打开聊天
          </button>
          <button type="button" style={menuItemStyle} onClick={() => setMenuSkinOpen((prev) => !prev)}>
            🎨 换肤 <span style={{ marginLeft: 'auto', opacity: 0.6 }}>{menuSkinOpen ? '▾' : '▸'}</span>
          </button>
          {menuSkinOpen ? (
            <div style={{ display: 'grid', gap: 2, maxHeight: 168, overflowY: 'auto', padding: '2px 0 2px 6px' }}>
              <button type="button" style={menuItemStyle} onClick={() => void assignPetSkin(null)}>
                {skinPackId ? '○' : '●'} 默认立绘
              </button>
              {packs.map((item) => (
                <button key={item.id} type="button" style={menuItemStyle} onClick={() => void assignPetSkin(item.id)}>
                  {skinPackId === item.id ? '●' : '○'} {item.name}
                </button>
              ))}
            </div>
          ) : null}
          <button type="button" style={menuItemStyle} onClick={() => { setMenuOpen(false); toggleClickThrough(); }}>
          {clickThrough ? '🖱️ 关闭穿透模式' : '🖱️ 穿透模式（不挡点击）'}
        </button>
        <button type="button" style={menuItemStyle} onClick={() => { setMenuOpen(false); navigate('/dorm'); }}>
            🏠 回宿舍
          </button>
          <button type="button" style={menuItemStyle} onClick={() => { setMenuOpen(false); setHidden(true); }}>
            🙈 隐藏桌宠
          </button>
        </div>
      ) : null}
      <div
        className="pet-stage"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onClick={() => {
          if (dragMovedRef.current) {
            dragMovedRef.current = false;
            return;
          }
          openMenu();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          openMenu();
        }}
        title={`${petName} · 单击打开菜单，拖动换位置`}
        style={{ width: size, pointerEvents: clickThrough ? 'none' : 'auto' }}
      >
        {pack && action ? (
          <SpritePlayer pack={pack} actionId={action.id} size={size} />
        ) : (
          <div style={{ width: size, height: size }} dangerouslySetInnerHTML={{ __html: chibi ?? '' }} />
        )}
      </div>
    </div>
  );
}
