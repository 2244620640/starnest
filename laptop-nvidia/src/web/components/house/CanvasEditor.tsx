/**
 * CanvasEditor —— fish-house 画布编辑器（节点图）Modal。
 *
 * 左侧画布：
 *  - 节点按 theme.config.flow.nodes 里的 x/y 绝对定位（逻辑坐标 1000×620，随容器缩放）
 *  - 拖拽节点改 x/y；点击选中；选中后工具栏/表单里可删除（右键也会选中）
 *  - SVG 贝塞尔曲线画 edge（点击连线可选中删除），点「添加连线」后依次点起点/终点
 * 右侧表单：
 *  - label / role（wait|action|phone|both|transition）/ loop / prompt / duration / 素材（config.library）
 * 工具条：
 *  - 从素材库添加节点、添加连线、删除、保存（PUT /api/house/themes/:id）、另存为（?as=newId）
 *  - 前端校验：至少一个循环节点、edge 必须指向存在的节点；后端错误原文展示在错误条里
 */

import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type {
  HouseFlowEdge,
  HouseFlowNode,
  HouseMaterialSprite,
  HouseNodeRole,
  HouseTheme,
  HouseThemeSummary,
} from '../../../shared/types.ts';
import { Button, Field, Modal, Switch, useToast } from '../ui.tsx';
import { Icon } from '../icons.tsx';
import { usePetPacks } from '../../lib/pets.tsx';
import { HouseApiError, houseApi, type HouseAssetUploadResult } from './houseApi.ts';
import '../../styles/house.css';

/* ==========================================================================
 *  常量 / 工具
 * ========================================================================== */

const BOARD_W = 1000;
const BOARD_H = 620;
const NODE_W = 156;
const NODE_H = 56;
const MIN_SCALE = 0.4;
const MAX_SCALE = 2.5;
const HISTORY_LIMIT = 20;

const ROLE_OPTIONS: Array<{ value: HouseNodeRole; label: string }> = [
  { value: 'wait', label: 'wait · 循环等待' },
  { value: 'action', label: 'action · 一次性动作' },
  { value: 'phone', label: 'phone · 看手机 / 回消息' },
  { value: 'both', label: 'both · 工作 / 陪伴' },
  { value: 'transition', label: 'transition · 过渡' },
];

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function randomId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function cloneTheme(theme: HouseTheme): HouseTheme {
  return JSON.parse(JSON.stringify(theme)) as HouseTheme;
}

function normalizeTheme(raw: HouseTheme): HouseTheme {
  const theme = cloneTheme(raw);
  if (!theme.config || typeof theme.config !== 'object') {
    theme.config = { flow: { nodes: [], edges: [] } };
  }
  if (!theme.config.flow || typeof theme.config.flow !== 'object') {
    theme.config.flow = { nodes: [], edges: [] };
  }
  if (!Array.isArray(theme.config.flow.nodes)) theme.config.flow.nodes = [];
  if (!Array.isArray(theme.config.flow.edges)) theme.config.flow.edges = [];
  if (!Array.isArray(theme.config.library)) theme.config.library = [];
  return theme;
}

function materialLabel(node: HouseFlowNode): string {
  if (node.material?.type === 'sprite') return `sprite · ${node.material.frameCount} 帧`;
  if (node.material?.type === 'video') return 'video';
  if (node.video) return 'video';
  return '空';
}

/** 上传成功后的 asset → library 条目（与后端 addThemeAsset 的写入保持一致） */
function libraryEntryFromAsset(asset: HouseAssetUploadResult['asset']): NonNullable<HouseTheme['config']['library']>[number] {
  if (asset.kind === 'video') {
    return { id: asset.libraryId, name: asset.name, video: asset.url, duration: asset.duration ?? 0 };
  }
  return {
    id: asset.libraryId,
    name: asset.name,
    duration: 0,
    material: {
      type: 'sprite',
      webp: asset.url,
      frameWidth: asset.width ?? 640,
      frameHeight: asset.height ?? 360,
      columns: 1,
      rows: 1,
      frameCount: 1,
      fps: 1,
      audio: null,
    },
  };
}

function mediaUrlOf(item: { video?: string; material?: unknown }): string {
  if (item.video) return item.video;
  const material = item.material as { type?: string; src?: string; webp?: string } | undefined;
  if (!material) return '';
  if (material.type === 'video') return material.src ?? '';
  if (material.type === 'sprite') return material.webp ?? '';
  return '';
}

/* ==========================================================================
 *  组件
 * ========================================================================== */

export interface CanvasEditorProps {
  open: boolean;
  /** 要编辑的主题 id；缺省时用主题列表第一个 */
  themeId?: string;
  themes: HouseThemeSummary[];
  onClose: () => void;
  onSaved?: (themeId: string) => void;
}

export function CanvasEditor({ open, themeId, themes, onClose, onSaved }: CanvasEditorProps) {
  const toast = useToast();
  const boardRef = useRef<HTMLDivElement | null>(null);
  const [theme, setTheme] = useState<HouseTheme | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [assetWarnings, setAssetWarnings] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [selected, setSelected] = useState<{ kind: 'node' | 'edge'; id: string } | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectFrom, setConnectFrom] = useState<string | null>(null);
  const [addMaterialId, setAddMaterialId] = useState('');
  const [newId, setNewId] = useState('');
  const [libName, setLibName] = useState('');
  const [libUrl, setLibUrl] = useState('');
  const [libMode, setLibMode] = useState<'url' | 'pet' | 'file'>('url');
  const [petPick, setPetPick] = useState('');
  const [libError, setLibError] = useState('');
  const [replaceId, setReplaceId] = useState<string | null>(null);
  const [replaceUrl, setReplaceUrl] = useState('');
  const [savedSnapshot, setSavedSnapshot] = useState<HouseTheme | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [assetInfos, setAssetInfos] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [conflict, setConflict] = useState<{
    name: string;
    references: Array<{ node_id: string; node_label: string }>;
    videoKeys: string[];
  } | null>(null);
  const [formFlash, setFormFlash] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const flashTimer = useRef(0);
  const [drag, setDrag] = useState<{ id: string; startX: number; startY: number; origX: number; origY: number; scale: number } | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState({ scale: 1, tx: 0, ty: 0 });
  const [pan, setPan] = useState<{ startX: number; startY: number; origTx: number; origTy: number; moved: boolean } | null>(null);
  const [pastThemes, setPastThemes] = useState<HouseTheme[]>([]);
  const [futureThemes, setFutureThemes] = useState<HouseTheme[]>([]);
  const themeRef = useRef<HouseTheme | null>(null);
  const dragHistoryRef = useRef(false);

  const fallbackId = themeId ?? themes[0]?.id ?? '';

  /* ------------------------------------------------------------ 载入主题 */

  const reloadDetail = async (id: string): Promise<void> => {
    const detail = await houseApi.themeDetail(id);
    const normalized = normalizeTheme(detail.theme);
    setTheme(normalized);
    setSavedSnapshot(cloneTheme(normalized));
    setAssetWarnings(detail.warnings);
    setAssetInfos(detail.infos);
  };

  useEffect(() => {
    // 关闭编辑器时重置未保存快照与冲突弹窗
    if (open) return;
    setSavedSnapshot(null);
    setConfirmDiscard(false);
    setConflict(null);
  }, [open]);

  useEffect(() => {
    if (!open || !fallbackId) return;
    let alive = true;
    setLoading(true);
    setError('');
    setNote('');
    setSelected(null);
    setConnecting(false);
    setConnectFrom(null);
    houseApi
      .themeDetail(fallbackId)
      .then((detail) => {
        if (!alive) return;
        const normalized = normalizeTheme(detail.theme);
        setTheme(normalized);
        setSavedSnapshot(cloneTheme(normalized));
        setAssetWarnings(detail.warnings);
        setAssetInfos(detail.infos);
      })
      .catch((err) => {
        if (!alive) return;
        setTheme(null);
        setAssetWarnings([]);
        setAssetInfos([]);
        setError(messageOf(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, fallbackId]);

  useEffect(() => {
    if (!theme) return;
    const library = theme.config.library ?? [];
    setAddMaterialId((prev) => (prev && library.some((item) => item.id === prev) ? prev : library[0]?.id ?? ''));
  }, [theme]);

  /* ------------------------------------------------------------ 画布缩放 / 平移 */

  useEffect(() => {
    if (!open) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onWheel = (event: WheelEvent) => {
      // 画布内滚轮 = 以鼠标为中心缩放（阻止编辑器外层滚动）
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const factor = Math.exp(-event.deltaY * 0.0015);
      setView((prev) => {
        const nextScale = clamp(prev.scale * factor, MIN_SCALE, MAX_SCALE);
        if (Math.abs(nextScale - prev.scale) < 0.0005) return prev;
        const bx = (px - prev.tx) / prev.scale;
        const by = (py - prev.ty) / prev.scale;
        return { scale: nextScale, tx: px - bx * nextScale, ty: py - by * nextScale };
      });
    };
    viewport.addEventListener('wheel', onWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', onWheel);
    // theme 加载完成后画布节点才会挂载，因此主题变化时也要重新绑定滚轮监听
  }, [open, theme?.meta?.id]);

  const resetView = () => setView({ scale: 1, tx: 0, ty: 0 });

  const zoomBy = (factor: number) => {
    const viewport = viewportRef.current;
    const rect = viewport?.getBoundingClientRect();
    const px = (rect?.width ?? 1000) / 2;
    const py = (rect?.height ?? 620) / 2;
    setView((prev) => {
      const nextScale = clamp(prev.scale * factor, MIN_SCALE, MAX_SCALE);
      if (Math.abs(nextScale - prev.scale) < 0.0005) return prev;
      const bx = (px - prev.tx) / prev.scale;
      const by = (py - prev.ty) / prev.scale;
      return { scale: nextScale, tx: px - bx * nextScale, ty: py - by * nextScale };
    });
  };

  const onBoardPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    // 点空白：清空选中 / 取消连线，并开始平移
    setSelected(null);
    if (connecting) {
      setConnecting(false);
      setConnectFrom(null);
    }
    setPan({
      startX: event.clientX,
      startY: event.clientY,
      origTx: view.tx,
      origTy: view.ty,
      moved: false,
    });
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
  };

  const onBoardPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pan) return;
    const dx = event.clientX - pan.startX;
    const dy = event.clientY - pan.startY;
    if (!pan.moved && Math.abs(dx) + Math.abs(dy) > 3) pan.moved = true;
    setView((prev) => ({ ...prev, tx: pan.origTx + dx, ty: pan.origTy + dy }));
  };

  const endPan = () => setPan(null);

  /* ------------------------------------------------------------ 派生数据 */

  const nodes = theme?.config.flow.nodes ?? [];
  const edges = theme?.config.flow.edges ?? [];
  const library = useMemo(() => theme?.config.library ?? [], [theme]);
  const selectedNode = selected?.kind === 'node' ? nodes.find((node) => node.id === selected.id) : undefined;
  const selectedEdge = selected?.kind === 'edge' ? edges.find((edge) => edge.id === selected.id) : undefined;
  const petPacks = usePetPacks();
  const petOptions = useMemo(
    () =>
      petPacks.packs.flatMap((pack) =>
        pack.actions.map((action) => ({
          key: `${pack.id}|${action.id}`,
          label: `${pack.name} · ${action.name}`,
          pack,
          action,
        })),
      ),
    [petPacks.packs],
  );

  useEffect(() => {
    if (!petPick && petOptions.length) setPetPick(petOptions[0].key);
  }, [petPick, petOptions]);

  const problems = useMemo(() => {
    const list: string[] = [];
    if (!nodes.length) list.push('画布至少要有 1 个节点');
    if (nodes.length && !nodes.some((node) => node.loop)) list.push('至少保留一个循环播放节点（loop）');
    const ids = new Set(nodes.map((node) => node.id));
    for (const edge of edges) {
      if (!ids.has(edge.from) || !ids.has(edge.to)) list.push(`连线「${edge.id}」指向不存在的节点`);
    }
    return list;
  }, [nodes, edges]);

  /** 素材体检 warnings（GET /themes/:id）按节点归类：优先匹配节点 id，其次节点名 */
  const nodeWarnings = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const node of nodes) {
      const hits = assetWarnings.filter(
        (warning) => warning.includes(node.id) || (node.label.length > 1 && warning.includes(node.label)),
      );
      if (hits.length) map.set(node.id, hits);
    }
    return map;
  }, [nodes, assetWarnings]);

  const unmatchedWarnings = useMemo(
    () =>
      assetWarnings.filter(
        (warning) => !nodes.some((node) => warning.includes(node.id) || (node.label.length > 1 && warning.includes(node.label))),
      ),
    [assetWarnings, nodes],
  );

  /** infos 里的「素材库条目未被节点使用：名称（id）」→ 未使用角标 */
  const unusedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const info of assetInfos) {
      const match = info.match(/（([^）]+)）/) ?? info.match(/\(([^)]+)\)/);
      if (match) ids.add(match[1]);
    }
    return ids;
  }, [assetInfos]);

  const dirty = useMemo(
    () => Boolean(theme && savedSnapshot && JSON.stringify(theme) !== JSON.stringify(savedSnapshot)),
    [theme, savedSnapshot],
  );

  const firstWarnedNode = useMemo(() => nodes.find((node) => (nodeWarnings.get(node.id)?.length ?? 0) > 0), [nodes, nodeWarnings]);

  /** 定位节点：选中 + 把画布平移到节点居中 + 右侧表单闪一下 */
  const locateNode = (nodeId: string) => {
    const node = nodes.find((item) => item.id === nodeId);
    if (!node) return;
    setSelected({ kind: 'node', id: nodeId });
    const viewport = viewportRef.current;
    if (viewport) {
      const rect = viewport.getBoundingClientRect();
      // board 用百分比铺满视口，逻辑坐标 → 屏幕坐标要乘 board 尺寸比例，再乘 transform scale
      const scaleX = (rect.width / BOARD_W) * view.scale;
      const scaleY = (rect.height / BOARD_H) * view.scale;
      setView((prev) => ({
        ...prev,
        tx: rect.width / 2 - (node.x + NODE_W / 2) * scaleX,
        ty: rect.height / 2 - (node.y + NODE_H / 2) * scaleY,
      }));
    }
    setFormFlash(true);
    if (flashTimer.current) window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFormFlash(false), 1200);
  };

  const requestClose = () => {
    if (confirmDiscard) {
      setConfirmDiscard(false);
      return;
    }
    if (dirty) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  };

  useEffect(() => {
    themeRef.current = theme;
  }, [theme]);

  /* ------------------------------------------------------------ 撤销 / 重做 */

  const pushHistory = () => {
    const current = themeRef.current;
    if (!current) return;
    setPastThemes((prev) => [...prev.slice(-(HISTORY_LIMIT - 1)), cloneTheme(current)]);
    setFutureThemes([]);
  };

  const undo = () => {
    if (!pastThemes.length) return;
    const previous = pastThemes[pastThemes.length - 1];
    const current = themeRef.current;
    setPastThemes((prev) => prev.slice(0, -1));
    if (current) setFutureThemes((prev) => [cloneTheme(current), ...prev].slice(0, HISTORY_LIMIT));
    setTheme(previous);
  };

  const redo = () => {
    if (!futureThemes.length) return;
    const next = futureThemes[0];
    const current = themeRef.current;
    setFutureThemes((prev) => prev.slice(1));
    if (current) setPastThemes((prev) => [...prev.slice(-(HISTORY_LIMIT - 1)), cloneTheme(current)]);
    setTheme(next);
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return;
      if (!(event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault();
        undo();
      } else if ((key === 'z' && event.shiftKey) || key === 'y') {
        event.preventDefault();
        redo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, pastThemes, futureThemes]);

  /* ------------------------------------------------------------ 修改主题 */

  const mutate = (fn: (draft: HouseTheme) => void, options: { history?: boolean } = {}) => {
    const previous = themeRef.current;
    if (!previous) return;
    const draft = cloneTheme(previous);
    fn(draft);
    if (options.history !== false) {
      setPastThemes((prev) => [...prev.slice(-(HISTORY_LIMIT - 1)), cloneTheme(previous)]);
      setFutureThemes([]);
    }
    setTheme(draft);
  };

  const updateNode = (id: string, patch: Partial<HouseFlowNode>, options: { history?: boolean } = {}) => {
    mutate((draft) => {
      const node = draft.config.flow.nodes.find((item) => item.id === id);
      if (node) Object.assign(node, patch);
    }, options);
  };

  const updateEdge = (id: string, patch: Partial<HouseFlowEdge>, options: { history?: boolean } = {}) => {
    mutate((draft) => {
      const edge = draft.config.flow.edges.find((item) => item.id === id);
      if (edge) Object.assign(edge, patch);
    }, options);
  };

  /* ------------------------------------------------------------ 素材库管理 */

  const nodesUsingMedia = (item: { id: string; video?: string; material?: unknown }): HouseFlowNode[] =>
    nodes.filter((node) => {
      if (node.media_id && node.media_id === item.id) return true;
      if (item.video && node.video === item.video) return true;
      if (
        item.material &&
        (item.material as { type?: string }).type === 'sprite' &&
        node.material?.type === 'sprite'
      ) {
        return node.material.webp === (item.material as { webp?: string }).webp;
      }
      return false;
    });

  const normalizeLibraryUrl = (raw: string): string | null => {
    const value = raw.trim();
    if (!value) return null;
    if (/^https?:\/\//i.test(value) || /^data:(image|video|audio)\//i.test(value)) return value;
    if (value.startsWith('/pet-assets/') || value.startsWith('/house-media/')) return value;
    if (value.startsWith('//')) return null;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return null;
    const parts = value.replace(/\\/g, '/').split('/');
    if (parts.some((part) => part === '..')) return null;
    return value.replace(/^\.?\//, '');
  };

  const addLibraryItem = () => {
    setLibError('');
    if (!theme) return;
    if (libMode === 'pet') {
      const option = petOptions.find((entry) => entry.key === petPick) ?? petOptions[0];
      if (!option) {
        setLibError('没有可用的桌宠素材（/api/pets 为空），请改用 URL 添加');
        return;
      }
      const action = option.action;
      const webp = action.webp.startsWith('/') ? action.webp : `/pet-assets/${action.webp.replace(/^\.?\//, '')}`;
      const material: HouseMaterialSprite = {
        type: 'sprite',
        webp,
        frameWidth: action.frameWidth,
        frameHeight: action.frameHeight,
        columns: action.columns,
        rows: action.rows,
        frameCount: action.frameCount,
        fps: action.fps,
        audio: action.audio ?? null,
      };
      const id = `pet_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
      const name = `${option.pack.name} · ${action.name}`.slice(0, 40);
      const duration = Math.round((action.frameCount / Math.max(1, action.fps)) * 100) / 100;
      mutate((draft) => {
        draft.config.library = draft.config.library ?? [];
        draft.config.library.push({ id, name, duration, material });
      });
      setAddMaterialId(id);
      setNote(`已添加桌面精灵素材「${name}」`);
      return;
    }
    const url = normalizeLibraryUrl(libUrl);
    if (!url) {
      setLibError('素材地址只支持 http(s)、data:、/pet-assets/、/house-media/ 或主题内相对路径');
      return;
    }
    const fallbackName = (url.split('/').pop() || '新素材').split('?')[0].slice(0, 40);
    const id = `m_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const name = (libName.trim() || fallbackName).slice(0, 40);
    mutate((draft) => {
      draft.config.library = draft.config.library ?? [];
      draft.config.library.push({ id, name, video: url, duration: 0 });
    });
    setAddMaterialId(id);
    setLibName('');
    setLibUrl('');
    setNote(`已添加素材「${name}」`);
  };

  /** 上传素材到主题后端；成功后就地合并 library（不污染未保存修改）并刷新体检结果 */
  const uploadAssetFile = async (file: File | undefined) => {
    setLibError('');
    if (!file || !theme) return;
    const kind = file.type.startsWith('video/') ? 'video' : file.type.startsWith('image/') ? 'sprite' : '';
    if (!kind) {
      setLibError('只支持图片或视频文件（png/jpg/webp/gif / mp4/webm/mov）');
      return;
    }
    setUploading(true);
    try {
      const result = await houseApi.uploadAsset(theme.meta.id, file, {
        name: libName.trim() || undefined,
        kind,
      });
      const entry = libraryEntryFromAsset(result.asset);
      mutate(
        (draft) => {
          draft.config.library = draft.config.library ?? [];
          if (!draft.config.library.some((item) => item.id === entry.id)) draft.config.library.push(entry);
        },
        { history: false },
      );
      // 后端已持久化这条素材：同步更新保存快照，避免刚上传就显示「未保存」
      setSavedSnapshot((prev) => {
        if (!prev) return prev;
        const snap = cloneTheme(prev);
        const list = (snap.config.library = snap.config.library ?? []);
        if (!list.some((item) => item.id === entry.id)) list.push(JSON.parse(JSON.stringify(entry)));
        return snap;
      });
      setAssetWarnings(result.warnings);
      setAssetInfos(result.infos);
      setAddMaterialId(result.asset.libraryId);
      setLibName('');
      setNote(`已上传素材「${result.asset.name}」（${result.asset.kind === 'video' ? '视频' : '图片'}，已加入素材库）`);
    } catch (err) {
      setLibError(messageOf(err));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  /** 删除素材：后端在被节点/视频键引用时返回 409 + references，弹引用列表供跳转定位 */
  const removeLibraryItem = async (item: { id: string; name: string; video?: string; material?: unknown }) => {
    setLibError('');
    if (!theme) return;
    try {
      const result = await houseApi.deleteAsset(theme.meta.id, item.id);
      mutate(
        (draft) => {
          draft.config.library = (draft.config.library ?? []).filter((entry) => entry.id !== item.id);
        },
        { history: false },
      );
      setSavedSnapshot((prev) => {
        if (!prev) return prev;
        const snap = cloneTheme(prev);
        snap.config.library = (snap.config.library ?? []).filter((entry) => entry.id !== item.id);
        return snap;
      });
      setAssetWarnings(result.warnings);
      setAssetInfos(result.infos);
      if (addMaterialId === item.id) setAddMaterialId('');
      setNote(`已删除素材「${item.name}」`);
    } catch (err) {
      if (err instanceof HouseApiError && err.status === 409) {
        const rawRefs = Array.isArray(err.detail?.references) ? err.detail?.references : [];
        const references = (rawRefs as Array<Record<string, unknown>>)
          .filter((ref) => ref && typeof ref.node_id === 'string')
          .map((ref) => ({ node_id: String(ref.node_id), node_label: String(ref.node_label ?? ref.node_id) }));
        const rawKeys = Array.isArray(err.detail?.videoKeys) ? err.detail?.videoKeys : [];
        const videoKeys = (rawKeys as unknown[]).filter((key): key is string => typeof key === 'string');
        setConflict({ name: item.name, references, videoKeys });
      } else {
        setLibError(messageOf(err));
      }
    }
  };

  const startReplaceLibraryItem = (item: { id: string; video?: string }) => {
    setLibError('');
    setReplaceId(item.id);
    setReplaceUrl(item.video ?? '');
  };

  const confirmReplaceLibraryItem = (item: { id: string; name: string }) => {
    const url = normalizeLibraryUrl(replaceUrl);
    if (!url) {
      setLibError('替换地址只支持 http(s)、/pet-assets/、/house-media/ 或主题内相对路径');
      return;
    }
    mutate((draft) => {
      const target = (draft.config.library ?? []).find((entry) => entry.id === item.id);
      if (target) {
        target.video = url;
        delete target.material;
      }
      // 同步所有引用该素材的节点，避免节点还指着旧地址
      for (const node of draft.config.flow.nodes) {
        if (node.media_id === item.id) {
          node.video = url;
          delete node.material;
        }
      }
    });
    setReplaceId(null);
    setReplaceUrl('');
    setNote(`已替换素材「${item.name}」`);
  };

  /* ------------------------------------------------------------ 节点拖拽 */

  const onNodePointerDown = (event: ReactPointerEvent<HTMLDivElement>, node: HouseFlowNode) => {
    event.stopPropagation();
    if (event.button !== 0) return;
    if (connecting) {
      if (!connectFrom) {
        setConnectFrom(node.id);
        setSelected({ kind: 'node', id: node.id });
        return;
      }
      if (connectFrom !== node.id) {
        const exists = edges.some((edge) => edge.from === connectFrom && edge.to === node.id);
        if (!exists) mutate((draft) => draft.config.flow.edges.push({ id: randomId('e'), from: connectFrom, to: node.id, label: '' }));
        setNote(exists ? '这两个节点之间已经有连线了' : '已添加连线');
      }
      setConnecting(false);
      setConnectFrom(null);
      setSelected({ kind: 'node', id: node.id });
      return;
    }
    setSelected({ kind: 'node', id: node.id });
    const board = boardRef.current;
    if (!board) return;
    const rect = board.getBoundingClientRect();
    dragHistoryRef.current = false;
    setDrag({
      id: node.id,
      startX: event.clientX,
      startY: event.clientY,
      origX: node.x,
      origY: node.y,
      scale: rect.width / BOARD_W || 1,
    });
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
  };

  const onNodePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    if (!dragHistoryRef.current) {
      // 一次拖拽只记一个撤销步
      pushHistory();
      dragHistoryRef.current = true;
    }
    const scale = drag.scale || 1;
    const x = clamp(drag.origX + (event.clientX - drag.startX) / scale, 0, BOARD_W - NODE_W);
    const y = clamp(drag.origY + (event.clientY - drag.startY) / scale, 0, BOARD_H - NODE_H);
    updateNode(drag.id, { x: Math.round(x), y: Math.round(y) }, { history: false });
  };

  const endDrag = () => setDrag(null);

  /* ------------------------------------------------------------ 增删 */

  const addNode = () => {
    if (!theme) return;
    const item = library.find((entry) => entry.id === addMaterialId) ?? library[0];
    let index = nodes.length + 1;
    while (nodes.some((node) => node.id === `node_${index}`)) index += 1;
    const id = `node_${index}`;
    const count = nodes.length;
    const node: HouseFlowNode = {
      id,
      label: item?.name || '新节点',
      role: 'action',
      loop: false,
      prompt: '',
      duration: item?.duration ?? 0,
      video: item?.video ?? '',
      media_id: item?.id ?? '',
      material: item?.material,
      x: clamp(60 + (count % 5) * 180, 0, BOARD_W - NODE_W),
      y: clamp(60 + (Math.floor(count / 5) % 3) * 150, 0, BOARD_H - NODE_H),
    };
    mutate((draft) => draft.config.flow.nodes.push(node));
    setSelected({ kind: 'node', id });
    setNote(`已添加节点「${node.label}」`);
  };

  const deleteSelected = () => {
    if (!selected) return;
    if (selected.kind === 'node') {
      mutate((draft) => {
        draft.config.flow.nodes = draft.config.flow.nodes.filter((node) => node.id !== selected.id);
        draft.config.flow.edges = draft.config.flow.edges.filter((edge) => edge.from !== selected.id && edge.to !== selected.id);
      });
      setNote('已删除节点及其连线');
    } else {
      mutate((draft) => {
        draft.config.flow.edges = draft.config.flow.edges.filter((edge) => edge.id !== selected.id);
      });
      setNote('已删除连线');
    }
    setSelected(null);
  };

  /* ------------------------------------------------------------ 保存 */

  const saveTheme = async (asId?: string) => {
    if (!theme) return;
    if (problems.length) {
      setError(`校验未通过：${problems.join('；')}`);
      return;
    }
    if (asId && !/^[A-Za-z0-9_.-]{1,64}$/.test(asId)) {
      setError('另存 id 只能包含字母、数字、下划线、点、短横线（1-64 位）');
      return;
    }
    setSaving(true);
    setError('');
    setNote('');
    try {
      await houseApi.updateTheme(theme.meta.id, theme, asId);
      if (asId) {
        try {
          await reloadDetail(asId);
        } catch {
          /* 保存成功但读不到详情时保留当前画布 */
        }
        setNewId('');
        toast.push('ok', `已另存为主题「${asId}」`);
        onSaved?.(asId);
      } else {
        try {
          await reloadDetail(theme.meta.id);
        } catch {
          /* 素材体检刷新失败不影响已保存的画布 */
        }
        toast.push('ok', '画布已保存');
        onSaved?.(theme.meta.id);
      }
      // 保存成功后清空撤销栈：历史只用于编辑中的回退
      setPastThemes([]);
      setFutureThemes([]);
      setNote(asId ? `已另存为主题「${asId}」` : '画布已保存');
    } catch (err) {
      const message = messageOf(err);
      setError(message);
      toast.push('err', message);
    } finally {
      setSaving(false);
    }
  };

  /* ------------------------------------------------------------ 渲染 */

  const modalTitle = theme ? `编辑画布 · ${theme.meta?.name || theme.meta?.id || ''}` : '编辑画布';

  return (
    <>
      <Modal
        open={open}
        title={modalTitle}
        onClose={requestClose}
        width={1380}
      footer={
        <>
          <span className="house-canvas-footer-note">
            {error ? <span className="house-canvas-error">{error}</span> : null}
            {!error && problems.length ? <span className="house-canvas-warn">⚠ {problems.join('；')}</span> : null}
            {!error && !problems.length && note ? <span className="house-canvas-ok">{note}</span> : null}
          </span>
          <span className="spacer" />
          <input
            className="input house-canvas-as"
            placeholder="另存为主题 id"
            value={newId}
            onChange={(event) => setNewId(event.target.value.trim())}
            aria-label="另存为主题 id"
          />
          <Button variant="ghost" disabled={!newId || saving} onClick={() => void saveTheme(newId || undefined)}>
            另存为
          </Button>
          <Button variant="ghost" onClick={requestClose}>
            关闭
          </Button>
          <Button variant="primary" icon="check" loading={saving} onClick={() => void saveTheme()} data-house-canvas-save="1">
            保存
          </Button>
        </>
      }
    >
      {loading ? (
        <div className="house-canvas-loading">
          <span className="spinner" /> 正在读取主题画布…
        </div>
      ) : !theme ? (
        <div className="house-canvas-empty">
          <Icon name="door" size={26} />
          <strong>还没有可编辑的主题</strong>
          <span className="tiny muted">{error || '先在主题面板里导入一个 fish-house 主题包。'}</span>
        </div>
      ) : (
        <div className="house-canvas-editor">
          <aside className="house-canvas-library-panel">
            <div className="house-canvas-lib-head">
              <strong>素材库</strong>
              <span className="tiny muted">{library.length} 个</span>
            </div>
            <div className="house-canvas-lib-add">
              <div className="house-canvas-lib-modes">
                <button type="button" className={libMode === 'url' ? 'active' : ''} onClick={() => setLibMode('url')}>
                  URL
                </button>
                <button type="button" className={libMode === 'pet' ? 'active' : ''} onClick={() => setLibMode('pet')}>
                  桌宠素材
                </button>
                <button type="button" className={libMode === 'file' ? 'active' : ''} onClick={() => setLibMode('file')}>
                  本地文件
                </button>
              </div>
              {libMode === 'url' ? (
                <>
                  <input
                    className="input"
                    placeholder="素材名称（可选）"
                    value={libName}
                    maxLength={40}
                    onChange={(event) => setLibName(event.target.value)}
                  />
                  <input
                    className="input"
                    placeholder="https://… 或 /pet-assets/…"
                    value={libUrl}
                    onChange={(event) => setLibUrl(event.target.value)}
                  />
                  <Button size="sm" icon="plus" onClick={addLibraryItem} data-house-lib-add="1">
                    添加素材
                  </Button>
                </>
              ) : libMode === 'pet' ? (
                <>
                  <select
                    className="select"
                    value={petPick}
                    onChange={(event) => setPetPick(event.target.value)}
                    data-house-lib-pet="1"
                  >
                    {petOptions.length ? (
                      petOptions.map((option) => (
                        <option key={option.key} value={option.key}>
                          {option.label}
                        </option>
                      ))
                    ) : (
                      <option value="">桌宠素材加载中…</option>
                    )}
                  </select>
                  <Button size="sm" icon="plus" onClick={addLibraryItem} data-house-lib-add="1">
                    添加素材
                  </Button>
                </>
              ) : (
                <>
                  <input
                    className="input"
                    placeholder="素材名称（可选，默认文件名）"
                    value={libName}
                    maxLength={40}
                    onChange={(event) => setLibName(event.target.value)}
                  />
                  <Button
                    size="sm"
                    icon="upload"
                    loading={uploading}
                    onClick={() => fileInputRef.current?.click()}
                    data-house-lib-upload="1"
                  >
                    {uploading ? '上传中…' : '上传图片 / 视频'}
                  </Button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="video/*,image/*"
                    hidden
                    onChange={(event) => void uploadAssetFile(event.target.files?.[0])}
                  />
                  <span className="tiny muted">图片 ≤20MB / 视频 ≤200MB；上传成功自动加入素材库</span>
                </>
              )}
              {libError ? <div className="house-canvas-lib-error">{libError}</div> : null}
            </div>
            <div className="house-canvas-lib-list">
              {library.length ? (
                library.map((item) => {
                  const refs = nodesUsingMedia(item);
                  return (
                    <div className="house-canvas-lib-item" data-lib-id={item.id} key={item.id}>
                      <div className="house-canvas-lib-name" title={`${item.name}（${item.id}）`}>
                        {item.name}
                        {unusedIds.has(item.id) ? (
                          <span className="house-canvas-lib-unused" title="素材体检 infos：该素材未被任何节点使用">
                            未使用
                          </span>
                        ) : null}
                      </div>
                      <div className="house-canvas-lib-meta">
                        {item.material?.type === 'sprite' ? 'sprite' : 'video'} ·{' '}
                        {refs.length ? `${refs.length} 节点引用` : '未引用'}
                      </div>
                      {mediaUrlOf(item) ? (
                        <div className="house-canvas-lib-thumb-row">
                          {item.material?.type === 'sprite' ? (
                            <img className="house-canvas-lib-thumb" src={mediaUrlOf(item)} alt="" loading="lazy" />
                          ) : (
                            <video className="house-canvas-lib-thumb" src={mediaUrlOf(item)} muted preload="metadata" />
                          )}
                        </div>
                      ) : null}
                      {replaceId === item.id ? (
                        <div className="house-canvas-lib-replace">
                          <input
                            className="input"
                            placeholder="新的视频地址"
                            value={replaceUrl}
                            onChange={(event) => setReplaceUrl(event.target.value)}
                          />
                          <div className="row">
                            <Button size="sm" variant="primary" onClick={() => confirmReplaceLibraryItem(item)} data-house-lib-replace-confirm="1">
                              确认
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setReplaceId(null);
                                setReplaceUrl('');
                              }}
                            >
                              取消
                            </Button>
                          </div>
                        </div>
                      ) : null}
                      <div className="house-canvas-lib-actions">
                        <button
                          type="button"
                          className="house-canvas-lib-btn"
                          onClick={() => startReplaceLibraryItem(item)}
                          title="替换素材地址（引用它的节点会同步）"
                          data-house-lib-replace={item.id}
                        >
                          替换
                        </button>
                        <button
                          type="button"
                          className="house-canvas-lib-btn danger"
                          onClick={() => void removeLibraryItem(item)}
                          title="删除素材（被节点引用时会阻止）"
                          data-house-lib-delete={item.id}
                        >
                          删除
                        </button>
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className="house-canvas-lib-empty">还没有素材：从右侧桌宠素材添加，或粘贴视频 URL。</div>
              )}
            </div>
          </aside>

          <div className="house-canvas-main">
            <div className="house-canvas-toolbar">
              <select
                className="select house-canvas-library"
                value={addMaterialId}
                onChange={(event) => setAddMaterialId(event.target.value)}
                aria-label="素材库"
              >
                {library.length ? (
                  library.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                      {item.material?.type === 'sprite' ? ' · sprite' : item.video ? ' · video' : ''}
                    </option>
                  ))
                ) : (
                  <option value="">素材库为空（新建空节点）</option>
                )}
              </select>
              <Button size="sm" icon="plus" onClick={addNode} data-house-canvas-add="1">
                添加节点
              </Button>
              <Button
                size="sm"
                variant={connecting ? 'primary' : 'ghost'}
                icon="bolt"
                onClick={() => {
                  setConnecting((value) => !value);
                  setConnectFrom(null);
                  setNote(connecting ? '' : '点起点节点，再点终点节点');
                }}
                data-house-canvas-link="1"
              >
                添加连线
              </Button>
              {selected ? (
                <Button size="sm" variant="danger" icon="trash" onClick={deleteSelected} data-house-canvas-delete="1">
                  {selected.kind === 'node' ? '删除节点' : '删除连线'}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                onClick={undo}
                disabled={!pastThemes.length}
                title="撤销（Ctrl+Z，最多 20 步）"
                data-house-undo="1"
              >
                ↶ 撤销
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={redo}
                disabled={!futureThemes.length}
                title="重做（Ctrl+Shift+Z / Ctrl+Y）"
                data-house-redo="1"
              >
                ↷ 重做
              </Button>
              <span className="spacer" />
              {assetWarnings.length ? (
                <button
                  type="button"
                  className="house-canvas-asset-warnings"
                  title={`${assetWarnings.join('\n')}${firstWarnedNode ? '\n点击定位到第一个有问题的节点' : ''}`}
                  data-house-canvas-warnings={assetWarnings.length}
                  onClick={() => {
                    if (firstWarnedNode) locateNode(firstWarnedNode.id);
                  }}
                >
                  ⚠ {assetWarnings.length} 素材提示
                </button>
              ) : null}
              <span className="house-canvas-zoom">
                <button type="button" className="house-canvas-zoom-btn" onClick={() => zoomBy(0.8)} title="缩小画布" aria-label="缩小画布">
                  −
                </button>
                <button
                  type="button"
                  className="house-canvas-zoom-btn percent"
                  onClick={resetView}
                  title="恢复 100%"
                  data-house-canvas-zoom
                >
                  {Math.round(view.scale * 100)}%
                </button>
                <button type="button" className="house-canvas-zoom-btn" onClick={() => zoomBy(1.25)} title="放大画布" aria-label="放大画布">
                  ＋
                </button>
                <button type="button" className="house-canvas-zoom-reset" onClick={resetView} title="重置缩放与平移">
                  重置
                </button>
              </span>
              <span className="tiny muted">
                {nodes.length} 节点 · {edges.length} 连线
              </span>
            </div>

            {connecting ? (
              <div className="house-canvas-connect-hint">
                {connectFrom ? '再点一个节点作为终点（Esc / 点空白取消）' : '点一个节点作为连线起点'}
              </div>
            ) : null}

            <div
              className="house-canvas-viewport"
              ref={viewportRef}
              data-house-canvas-viewport="1"
            >
              <div
                className="house-canvas-board"
                ref={boardRef}
                data-house-canvas-board="1"
                style={{ transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})` }}
                onPointerDown={onBoardPointerDown}
                onPointerMove={onBoardPointerMove}
                onPointerUp={endPan}
                onPointerCancel={endPan}
              >
              <svg className="house-canvas-edges" viewBox={`0 0 ${BOARD_W} ${BOARD_H}`} preserveAspectRatio="none" aria-hidden>
                <defs>
                  <marker id="house-edge-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                    <path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" />
                  </marker>
                </defs>
                {edges.map((edge) => {
                  const from = nodes.find((node) => node.id === edge.from);
                  const to = nodes.find((node) => node.id === edge.to);
                  if (!from || !to) return null;
                  const forward = to.x + NODE_W / 2 >= from.x + NODE_W / 2;
                  const x1 = forward ? from.x + NODE_W : from.x;
                  const y1 = from.y + NODE_H / 2;
                  const x2 = forward ? to.x : to.x + NODE_W;
                  const y2 = to.y + NODE_H / 2;
                  const bend = Math.max(50, Math.abs(x2 - x1) * 0.45);
                  const path = forward
                    ? `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`
                    : `M ${x1} ${y1} C ${x1 - bend} ${y1}, ${x2 + bend} ${y2}, ${x2} ${y2}`;
                  const active = selected?.kind === 'edge' && selected.id === edge.id;
                  return (
                    <g key={edge.id} className={`house-canvas-edge ${active ? 'active' : ''}`} data-edge-id={edge.id}>
                      <path
                        d={path}
                        className="house-canvas-edge-hit"
                        onPointerDown={(event) => {
                          event.stopPropagation();
                          setSelected({ kind: 'edge', id: edge.id });
                        }}
                      />
                      <path d={path} className="house-canvas-edge-line" markerEnd="url(#house-edge-arrow)" />
                    </g>
                  );
                })}
              </svg>

              {nodes.map((node) => {
                const isSelected = selected?.kind === 'node' && selected.id === node.id;
                const warnings = nodeWarnings.get(node.id) ?? [];
                return (
                  <div
                    key={node.id}
                    className={`house-canvas-node ${isSelected ? 'selected' : ''} ${node.loop ? 'loop' : ''} ${
                      connectFrom === node.id ? 'connect-source' : ''
                    } ${connecting ? 'connectable' : ''} ${warnings.length ? 'has-warning' : ''}`}
                    style={{
                      left: `${(node.x / BOARD_W) * 100}%`,
                      top: `${(node.y / BOARD_H) * 100}%`,
                      width: `${(NODE_W / BOARD_W) * 100}%`,
                      height: `${(NODE_H / BOARD_H) * 100}%`,
                    }}
                    data-node-id={node.id}
                    title={`${node.id} · 角色 ${node.role}${node.loop ? ' · 循环' : ''}`}
                    onPointerDown={(event) => onNodePointerDown(event, node)}
                    onPointerMove={onNodePointerMove}
                    onPointerUp={endDrag}
                    onPointerCancel={endDrag}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      setSelected({ kind: 'node', id: node.id });
                    }}
                  >
                    <span className="house-canvas-node-label">{node.label || node.id}</span>
                    <span className="house-canvas-node-meta">
                      <span>{node.role}</span>
                      {node.loop ? <span className="house-canvas-node-loop">loop</span> : null}
                      <span className="house-canvas-node-material">{materialLabel(node)}</span>
                    </span>
                    {warnings.length ? (
                      <span
                        className="house-canvas-node-warning"
                        title={`${warnings.join('\n')}\n点击定位并选中该节点`}
                        data-node-warning={node.id}
                        aria-label={`${node.label} 有 ${warnings.length} 条素材提示，点击定位`}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          locateNode(node.id);
                        }}
                      >
                        {warnings.length}
                      </span>
                    ) : null}
                    {isSelected ? (
                      <button
                        type="button"
                        className="house-canvas-node-delete"
                        title="删除节点"
                        aria-label="删除节点"
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          setSelected({ kind: 'node', id: node.id });
                          mutate((draft) => {
                            draft.config.flow.nodes = draft.config.flow.nodes.filter((item) => item.id !== node.id);
                            draft.config.flow.edges = draft.config.flow.edges.filter(
                              (edge) => edge.from !== node.id && edge.to !== node.id,
                            );
                          });
                          setSelected(null);
                        }}
                      >
                        ×
                      </button>
                    ) : null}
                  </div>
                );
              })}
              </div>
            </div>
          </div>

          <aside className={`house-canvas-form ${formFlash ? 'flash' : ''}`}>
            {selectedNode ? (
              <>
                <div className="house-canvas-form-head">
                  <strong>节点设置</strong>
                  <span className="tiny muted mono">{selectedNode.id}</span>
                </div>
                <Field label="名称 label">
                  <input
                    className="input"
                    value={selectedNode.label}
                    maxLength={40}
                    onChange={(event) => updateNode(selectedNode.id, { label: event.target.value })}
                  />
                </Field>
                <Field label="角色 role">
                  <select
                    className="select"
                    value={selectedNode.role}
                    onChange={(event) => updateNode(selectedNode.id, { role: event.target.value as HouseNodeRole })}
                  >
                    {ROLE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </Field>
                <div className="house-canvas-switch-row">
                  <span className="field-label">循环 loop</span>
                  <Switch on={Boolean(selectedNode.loop)} onChange={(next) => updateNode(selectedNode.id, { loop: next })} />
                </div>
                <Field label="提示词 prompt" hint="后端生成气泡 / 选路时会参考，可留空">
                  <textarea
                    className="textarea"
                    rows={2}
                    maxLength={300}
                    value={selectedNode.prompt ?? ''}
                    onChange={(event) => updateNode(selectedNode.id, { prompt: event.target.value })}
                  />
                </Field>
                <Field label="时长 duration（秒）" hint="一次性节点约多久后自动切下一节点">
                  <input
                    className="input"
                    type="number"
                    min={0}
                    step={0.1}
                    value={selectedNode.duration ?? 0}
                    onChange={(event) => updateNode(selectedNode.id, { duration: Math.max(0, Number(event.target.value) || 0) })}
                  />
                </Field>
                <Field label="素材（config.library）" hint={materialLabel(selectedNode)}>
                  <select
                    className="select"
                    value={
                      selectedNode.media_id && library.some((item) => item.id === selectedNode.media_id)
                        ? `lib:${selectedNode.media_id}`
                        : selectedNode.video || selectedNode.material
                          ? '__keep__'
                          : '__none__'
                    }
                    onChange={(event) => {
                      const value = event.target.value;
                      if (value === '__none__') {
                        updateNode(selectedNode.id, { media_id: '', video: '', material: undefined });
                        return;
                      }
                      if (value === '__keep__') return;
                      const item = library.find((entry) => entry.id === value.replace(/^lib:/, ''));
                      if (!item) return;
                      updateNode(selectedNode.id, {
                        media_id: item.id,
                        video: item.video ?? '',
                        material: item.material,
                        duration: item.duration ?? selectedNode.duration,
                      });
                    }}
                  >
                    <option value="__none__">无素材（留空）</option>
                    {library.map((item) => (
                      <option key={item.id} value={`lib:${item.id}`}>
                        {item.name}
                        {item.material?.type === 'sprite' ? ' · sprite' : item.video ? ' · video' : ''}
                      </option>
                    ))}
                    {selectedNode.media_id && !library.some((item) => item.id === selectedNode.media_id) ? (
                      <option value="__keep__">当前节点素材（不在素材库）</option>
                    ) : null}
                  </select>
                </Field>
                <div className="house-canvas-pos">
                  坐标 x {Math.round(selectedNode.x)} · y {Math.round(selectedNode.y)}
                  <span className="tiny muted"> (可拖拽节点调整)</span>
                </div>
                <Button variant="danger" size="sm" icon="trash" onClick={deleteSelected}>
                  删除这个节点
                </Button>
              </>
            ) : selectedEdge ? (
              <>
                <div className="house-canvas-form-head">
                  <strong>连线设置</strong>
                  <span className="tiny muted mono">{selectedEdge.id}</span>
                </div>
                <div className="house-canvas-edge-info">
                  {selectedEdge.from} → {selectedEdge.to}
                </div>
                <Field label="连线说明 label" hint="例如「有人找、要回消息」，画布选路时展示">
                  <input
                    className="input"
                    value={selectedEdge.label ?? ''}
                    maxLength={120}
                    onChange={(event) => updateEdge(selectedEdge.id, { label: event.target.value })}
                  />
                </Field>
                <Button variant="danger" size="sm" icon="trash" onClick={deleteSelected}>
                  删除这条连线
                </Button>
              </>
            ) : (
              <div className="house-canvas-tip">
                <strong>画布操作</strong>
                <ul>
                  <li>拖拽节点改位置；点击节点在右侧改属性。</li>
                  <li>「添加连线」后先点起点、再点终点。</li>
                  <li>至少保留一个 loop 节点，后端才能循环播放。</li>
                  <li>保存会 PUT 回主题包；另存为可复制成新主题。</li>
                </ul>
                {theme ? (
                  <div className="tiny muted">
                    主题：{theme.meta?.name || theme.meta?.id} · {nodes.length} 节点 / {edges.length} 连线
                  </div>
                ) : null}
                {unmatchedWarnings.length ? (
                  <div className="house-canvas-tip-warnings">
                    <strong>⚠ 素材体检提示</strong>
                    <ul>
                      {unmatchedWarnings.slice(0, 8).map((warning) => (
                        <li key={warning}>{warning}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {assetInfos.length ? (
                  <div className="house-canvas-tip-infos">
                    <strong>ℹ 素材提示（infos）</strong>
                    <ul>
                      {assetInfos.slice(0, 8).map((info) => (
                        <li key={info}>{info}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            )}
          </aside>
        </div>
      )}
    </Modal>
      <Modal
        open={confirmDiscard}
        title="有未保存的修改"
        onClose={() => setConfirmDiscard(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmDiscard(false)}>
              继续编辑
            </Button>
            <Button
              variant="danger"
              icon="trash"
              data-house-discard="1"
              onClick={() => {
                setConfirmDiscard(false);
                onClose();
              }}
            >
              放弃修改
            </Button>
          </>
        }
      >
        <div className="stack">
          <p>画布有未保存的修改。放弃后这些改动会丢失，确定要关闭吗？</p>
          <span className="tiny muted">也可以点「继续编辑」返回画布，或先点「保存」保留修改。</span>
        </div>
      </Modal>
      <Modal
        open={Boolean(conflict)}
        title={conflict ? `素材「${conflict.name}」正被使用` : '素材无法删除'}
        onClose={() => setConflict(null)}
        footer={
          <Button variant="ghost" onClick={() => setConflict(null)}>
            知道了
          </Button>
        }
      >
        <div className="stack">
          <p>这个素材仍被以下节点引用，先替换引用或删除这些节点后再删除素材。</p>
          {conflict?.references.length ? (
            <div className="house-canvas-conflict-list">
              {conflict.references.map((ref) => (
                <div className="house-canvas-conflict-row" key={ref.node_id}>
                  <span>
                    {ref.node_label} <span className="tiny muted mono">{ref.node_id}</span>
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="eye"
                    data-house-conflict-jump={ref.node_id}
                    onClick={() => {
                      locateNode(ref.node_id);
                      setConflict(null);
                    }}
                  >
                    跳转选中
                  </Button>
                </div>
              ))}
            </div>
          ) : null}
          {conflict?.videoKeys.length ? (
            <span className="tiny muted">视频键引用：{conflict.videoKeys.join('、')}</span>
          ) : null}
          {conflict && !conflict.references.length && !conflict.videoKeys.length ? (
            <span className="tiny muted">后端未返回引用明细，请刷新后重试。</span>
          ) : null}
        </div>
      </Modal>
    </>
  );
}

export default CanvasEditor;
