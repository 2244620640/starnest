/**
 * HouseStage —— fish-house「大肥鱼的小屋」壁纸运行时的 React 同构实现。
 *
 * 与 .tmp/fish-house/web_live_app.js 一一对应：
 *  - 双图层 A/B：视频节点用 <video>，sprite 节点用双 <canvas> + rAF 逐帧绘制；
 *    切节点时新层 zIndex=2、旧层垫底，等新层可播放/首帧就绪后再淡入（crossfade_ms）。
 *  - 循环上报：视频 timeupdate 发现 currentTime 回退 > 0.5s → report loop_end；
 *    sprite 每轮帧循环结束 → report loop_end；真正播放后 → report playing。
 *  - 自动播放兜底：先带声音 play()，被浏览器拦截则静音播放 + 「点我开声音」提示，
 *    声音偏好记在 localStorage（fish_house_sound），点画面可重试。
 *  - 气泡：state.bubble + state.bubble_until(毫秒)，到期自动淡出；config.show_bubble=false 时不显示。
 *  - 状态：SSE /api/house/live/stream 断线 3s 重连；state.seq 去重，节点/素材变化才切图层。
 *
 * 额外支持：
 *  - themeId 与当前激活主题不同时进入「固定主题预览」：拉主题详情，从第一个循环节点开始播，
 *    不接收 live state、不做上报，避免影响激活主题的运行时。
 *  - mode='embed' 时高度跟随父容器、隐藏主题名等冗余控件；showTools=false 时只留舞台+气泡。
 *  - prefers-reduced-motion 时把交叉淡化缩短到 120ms（功能不变）。
 */

import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import type {
  HouseFlowNode,
  HouseLiveState,
  HouseMaterialSprite,
  HouseTheme,
} from '../../../shared/types.ts';
import {
  HOUSE_THEME_EVENT,
  houseApi,
  subscribeHouseLive,
  type HouseLiveConfig,
} from './houseApi.ts';

/* ==========================================================================
 *  常量与工具
 * ========================================================================== */

const SOUND_KEY = 'fish_house_sound';
const SOUND_HINT_MS = 8000;
const DEFAULT_CROSSFADE = 400;

export interface HouseStageProps {
  /** 固定主题：与当前激活主题不同时以预览模式播放该主题 */
  themeId?: string;
  mode?: 'wallpaper' | 'embed';
  showTools?: boolean;
  className?: string;
  /** 默认声音开关（House 页 ?sound=1 时传 true）；未传时沿用 localStorage 记忆 */
  defaultSound?: boolean;
  /** 显式指定画面适配（URL ?fit= 传入时优先于本地记忆） */
  initialFit?: 'cover' | 'contain';
  /** 无显式指定/本地记忆时的默认适配：壁纸页传 contain（留黑边），普通页 cover */
  defaultFit?: 'cover' | 'contain';
  /** 右下角快捷入口：打开主题面板 / 编辑画布（embed 模式不显示） */
  onOpenThemes?: () => void;
  onEdit?: () => void;
}

type FitMode = 'cover' | 'contain';
const FIT_KEY = 'fish_house_fit';

function readFitPreference(fallback: FitMode): FitMode {
  try {
    const saved = localStorage.getItem(FIT_KEY);
    if (saved === 'cover' || saved === 'contain') return saved;
  } catch {
    /* 隐私模式忽略 */
  }
  return fallback;
}

function saveFitPreference(value: FitMode): void {
  try {
    localStorage.setItem(FIT_KEY, value);
  } catch {
    /* ignore */
  }
}

interface LayerRuntime {
  kind: 'idle' | 'video' | 'sprite';
  key: string;
  started: boolean;
  raf: number;
  lastFrame: number;
  rounds: number;
  image: HTMLImageElement | null;
  material: HouseMaterialSprite | null;
  handler: ((event: Event) => void) | null;
}

function readSoundPreference(fallback: boolean): boolean {
  try {
    const saved = localStorage.getItem(SOUND_KEY);
    if (saved === '0') return false;
    if (saved === '1') return true;
  } catch {
    /* 隐私模式忽略 */
  }
  return fallback;
}

function saveSoundPreference(on: boolean): void {
  try {
    localStorage.setItem(SOUND_KEY, on ? '1' : '0');
  } catch {
    /* ignore */
  }
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  } catch {
    return false;
  }
}

function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

/** 素材地址兜底：主题详情里应是绝对 URL；老主题包里可能是 videos/xxx.mp4 */
function absoluteAsset(raw: string): string {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (/^(https?:|data:|blob:|\/)/i.test(value)) return value;
  return `/house-media/${value.replace(/^\.?\//, '')}`;
}

function waitForFrame(video: HTMLVideoElement, timeout = 4000): Promise<void> {
  return new Promise((resolve) => {
    if (video.readyState >= 3) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      video.removeEventListener('loadeddata', finish);
      video.removeEventListener('canplay', finish);
      video.removeEventListener('playing', finish);
      clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(finish, timeout);
    video.addEventListener('loadeddata', finish);
    video.addEventListener('canplay', finish);
    video.addEventListener('playing', finish);
  });
}

function loadImage(src: string, timeout = 10000): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    let done = false;
    const finish = (value: HTMLImageElement | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(null), timeout);
    image.onload = () => finish(image);
    image.onerror = () => finish(null);
    image.src = src;
  });
}

/** 主题详情 → 预览用 state：从第一个循环节点（wait/both/phone/work）开始 */
function previewStateOf(theme: HouseTheme): HouseLiveState {
  const nodes = theme.config?.flow?.nodes ?? [];
  const start =
    nodes.find((node) => node.loop && ['wait', 'both', 'phone', 'work'].includes(node.role)) ??
    nodes.find((node) => node.loop) ??
    nodes[0];
  const material = start?.material;
  const video =
    material && material.type === 'video' ? material.src : absoluteAsset(String(start?.video || ''));
  return {
    seq: 0,
    themeId: theme.meta?.id ?? '',
    themeName: theme.meta?.name ?? theme.meta?.id ?? '',
    node_id: start?.id ?? '',
    node_label: start?.label ?? '',
    node_video: video,
    node_loop: Boolean(start?.loop),
    node_role: start?.role ?? 'wait',
    material,
    bubble: '',
    bubble_until: 0,
    updatedAt: Date.now(),
  };
}

/** 节点/素材指纹：state.seq 变了但节点与素材均未变时，不重播、只更新气泡与 label */
function nodeKeyOf(state: HouseLiveState): string {
  const material = state.material;
  const materialKey =
    material?.type === 'sprite'
      ? `sprite:${material.webp}`
      : state.node_video || (material?.type === 'video' ? material.src : '');
  return `${state.node_id || ''}|${materialKey}`;
}

/* ==========================================================================
 *  组件
 * ========================================================================== */

export function HouseStage({
  themeId,
  mode = 'wallpaper',
  showTools = true,
  className = '',
  defaultSound,
  initialFit,
  defaultFit,
  onOpenThemes,
  onEdit,
}: HouseStageProps) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const layerRefs = useRef<Array<HTMLDivElement | null>>([null, null]);
  const videoRefs = useRef<Array<HTMLVideoElement | null>>([null, null]);
  const canvasRefs = useRef<Array<HTMLCanvasElement | null>>([null, null]);

  const [config, setConfig] = useState<HouseLiveConfig>({ crossfade_ms: DEFAULT_CROSSFADE, show_bubble: true });
  const [fadeMs, setFadeMs] = useState(DEFAULT_CROSSFADE);
  const [fitMode, setFitMode] = useState<FitMode>(() => initialFit ?? readFitPreference(defaultFit ?? 'cover'));
  const [themeName, setThemeName] = useState('');
  const [activeId, setActiveId] = useState('');
  const [nodeLabel, setNodeLabel] = useState('');
  const [nodeId, setNodeId] = useState('');
  const [materialKind, setMaterialKind] = useState<'video' | 'sprite' | ''>('');
  const [previewing, setPreviewing] = useState(false);
  const [liveStatus, setLiveStatus] = useState<'connecting' | 'live' | 'reconnecting'>('connecting');
  const [liveNotice, setLiveNotice] = useState<'reconnecting' | 'recovered' | 'synced' | null>(null);
  const [emptyText, setEmptyText] = useState('正在唤醒小屋…');
  const [errorText, setErrorText] = useState('');
  const [soundOn, setSoundOn] = useState(() => readSoundPreference(defaultSound ?? true));
  const [soundHint, setSoundHint] = useState(false);
  const [bubble, setBubble] = useState<{ text: string; until: number }>({ text: '', until: 0 });
  const [bubbleVisible, setBubbleVisible] = useState(false);

  const soundOnRef = useRef(soundOn);
  const soundHintTimer = useRef(0);
  const crossfadeRef = useRef(DEFAULT_CROSSFADE);
  const configShowBubbleRef = useRef(true);
  const activeThemeRef = useRef('');
  const previewRef = useRef(false);
  const bubbleTextRef = useRef('');
  const fitRef = useRef<FitMode>(fitMode);
  const controlsRef = useRef<{
    toggleSound: () => void;
    retry: () => void;
    setFit: (fit: FitMode) => void;
    dismissNotice: () => void;
  }>({
    toggleSound: () => {},
    retry: () => {},
    setFit: () => {},
    dismissNotice: () => {},
  });

  /* ------------------------------------------------------------ 气泡淡入淡出 */

  useEffect(() => {
    const text = config.show_bubble === false ? '' : String(bubble.text || '').trim();
    if (!text) {
      setBubbleVisible(false);
      if (!text) bubbleTextRef.current = '';
      return;
    }
    let raf = 0;
    if (bubbleTextRef.current !== text) {
      bubbleTextRef.current = text;
      setBubbleVisible(false);
      // 先渲染一帧隐藏态，再显示，保证 CSS opacity 过渡真的发生
      raf = requestAnimationFrame(() => {
        raf = requestAnimationFrame(() => setBubbleVisible(true));
      });
    }
    const until = Number(bubble.until || 0);
    const remain = until > Date.now() ? until - Date.now() : 0;
    const timer = remain > 0 ? window.setTimeout(() => setBubbleVisible(false), remain) : 0;
    return () => {
      if (raf) cancelAnimationFrame(raf);
      if (timer) window.clearTimeout(timer);
    };
  }, [bubble, config.show_bubble]);

  /* ------------------------------------------------------------ 画面适配（cover / contain） */

  const applyFitMode = useCallback((next: FitMode) => {
    fitRef.current = next;
    setFitMode(next);
    controlsRef.current.setFit(next);
    saveFitPreference(next);
  }, []);

  useEffect(() => {
    // URL ?fit= / 页面默认值变化时（例如从 #/house 切到 ?wallpaper=1）同步一次
    const next = initialFit ?? defaultFit;
    if (!next || next === fitRef.current) return;
    fitRef.current = next;
    setFitMode(next);
    controlsRef.current.setFit(next);
  }, [initialFit, defaultFit]);

  const toggleFit = useCallback(() => {
    applyFitMode(fitRef.current === 'contain' ? 'cover' : 'contain');
  }, [applyFitMode]);

  /* ------------------------------------------------------------ 运行时引擎 */

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    let disposed = false;
    let token = 0;
    let lastSeq = -1;
    let lastKey = '';
    let active = 0;
    let audioRaf = 0;
    let hintTimer = 0;
    let unsubscribe: (() => void) | null = null;
    let prefetchTimer = 0;
    const reduced = prefersReducedMotion();
    let fit: FitMode = fitRef.current;
    let noticeTimer = 0;
    let wasLive = false;
    let hadError = false;
    let lastBubbleText = '';
    let droppedSeq = -1;
    let droppedBubble = '';
    let droppedKey = '';

    /* sprite 音效（material.audio）：与全局静音开关联动，单实例复用 */
    let spriteAudio: HTMLAudioElement | null = null;
    let spriteAudioSrc = '';
    /* 下一节点素材预取：video 用隐藏 <video> 触发浏览器缓存，sprite 用 Image 预解码 */
    const themeCache = new Map<string, Promise<HouseTheme | null>>();
    const prefetchVideos = new Map<string, HTMLVideoElement>();
    const prefetchImages = new Map<string, HTMLImageElement>();

    const layers: LayerRuntime[] = [0, 1].map(() => ({
      kind: 'idle',
      key: '',
      started: false,
      raf: 0,
      lastFrame: -1,
      rounds: 0,
      image: null,
      material: null,
      handler: null,
    }));

    const fadeDuration = () => (reduced ? Math.min(crossfadeRef.current, 120) : crossfadeRef.current);

    function applyCrossfade(ms: number) {
      const value = Math.max(0, Number.isFinite(ms) ? ms : DEFAULT_CROSSFADE);
      crossfadeRef.current = value;
      const shown = reduced ? Math.min(value, 120) : value;
      setFadeMs(shown);
      frame?.style.setProperty('--house-fade', `${shown}ms`);
    }

    function applyConfig(next: HouseLiveConfig, options: { keepTheme?: boolean } = {}): string {
      const previousTheme = activeThemeRef.current;
      if (next.themeId) activeThemeRef.current = next.themeId;
      if (!options.keepTheme) {
        if (next.themeId) setActiveId(next.themeId);
        if (next.themeName) setThemeName(next.themeName);
      }
      applyCrossfade(Number(next.crossfade_ms ?? DEFAULT_CROSSFADE));
      const showBubble = next.show_bubble ?? configShowBubbleRef.current;
      configShowBubbleRef.current = showBubble;
      setConfig((prev) => ({
        ...prev,
        ...next,
        crossfade_ms: Number(next.crossfade_ms ?? prev.crossfade_ms ?? DEFAULT_CROSSFADE),
        show_bubble: showBubble,
      }));
      return previousTheme;
    }

    function showError(message: string) {
      if (disposed) return;
      setErrorText(message);
      setEmptyText(message);
    }

    function showHint() {
      if (disposed) return;
      setSoundHint(true);
      if (hintTimer) window.clearTimeout(hintTimer);
      hintTimer = window.setTimeout(() => {
        if (!disposed) setSoundHint(false);
      }, SOUND_HINT_MS);
    }

    /** 实时状态提示：重连中不自动消失，恢复/同步 6s 后自动收起 */
    function showLiveNotice(kind: 'reconnecting' | 'recovered' | 'synced'): void {
      if (disposed) return;
      if (noticeTimer) {
        window.clearTimeout(noticeTimer);
        noticeTimer = 0;
      }
      setLiveNotice(kind);
      if (kind !== 'reconnecting') {
        noticeTimer = window.setTimeout(() => {
          if (!disposed) setLiveNotice(null);
        }, 6000);
      }
    }

    function applyMute() {
      for (const video of videoRefs.current) {
        if (!video) continue;
        video.muted = !soundOnRef.current;
        if (!video.muted) video.volume = 1;
      }
    }

    /* ---------------------------------------------------------- sprite 音效 */

    function ensureSpriteAudio(): HTMLAudioElement | null {
      if (spriteAudio) return spriteAudio;
      try {
        const audio = document.createElement('audio');
        audio.className = 'house-sprite-audio';
        audio.preload = 'auto';
        audio.dataset.houseAudio = '1';
        frame?.appendChild(audio);
        spriteAudio = audio;
      } catch {
        spriteAudio = null;
      }
      return spriteAudio;
    }

    function stopSpriteAudio(): void {
      if (!spriteAudio) return;
      try {
        spriteAudio.pause();
        spriteAudio.removeAttribute('src');
        spriteAudio.load();
      } catch {
        /* ignore */
      }
      spriteAudioSrc = '';
    }

    function playSpriteAudio(material: HouseMaterialSprite | null): void {
      const src = material?.audio ? absoluteAsset(material.audio) : '';
      if (!src) {
        stopSpriteAudio();
        return;
      }
      const audio = ensureSpriteAudio();
      if (!audio) return;
      if (!soundOnRef.current) return;
      try {
        if (spriteAudioSrc !== src) {
          audio.src = src;
          spriteAudioSrc = src;
        }
        audio.loop = false;
        audio.volume = 1;
        const promise = audio.play();
        if (promise) {
          promise.catch((error: unknown) => {
            if (disposed) return;
            const name = error instanceof DOMException ? error.name : '';
            if (name !== 'NotAllowedError') return;
            // 浏览器拦下带声音的播放：退回静音 + 提示，点声音按钮后重试
            soundOnRef.current = false;
            setSoundOn(false);
            applyMute();
            showHint();
          });
        }
      } catch {
        /* 解码/路径问题不影响画面 */
      }
    }

    function syncSpriteAudio(): void {
      const layer = layers[active];
      if (layer.kind === 'sprite' && layer.started) playSpriteAudio(layer.material);
      else if (spriteAudio) stopSpriteAudio();
    }

    /* ---------------------------------------------------------- 下一节点预取 */

    function materialVideoSrc(node: HouseFlowNode): string {
      if (node.material?.type === 'video') return absoluteAsset(node.material.src);
      return absoluteAsset(String(node.video || ''));
    }

    function prefetchMaterial(node: HouseFlowNode): void {
      if (node.material?.type === 'sprite') {
        const webp = absoluteAsset(node.material.webp);
        if (!webp || prefetchImages.has(webp)) return;
        const image = new Image();
        image.decoding = 'async';
        image.src = webp;
        prefetchImages.set(webp, image);
        return;
      }
      const src = materialVideoSrc(node);
      if (!src || prefetchVideos.has(src) || prefetchVideos.size >= 2) return;
      try {
        const video = document.createElement('video');
        video.className = 'house-prefetch';
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        video.src = src;
        video.load();
        frame?.appendChild(video);
        prefetchVideos.set(src, video);
      } catch {
        /* 预取失败不影响正常播放 */
      }
    }

    /** 按画布第一条出边预测下一节点并预取素材（与后端选路策略一致时命中率最高） */
    async function prefetchNext(state: HouseLiveState): Promise<void> {
      if (disposed || previewRef.current) return;
      const themeId = state.themeId || activeThemeRef.current;
      if (!themeId || !state.node_id) return;
      let promise = themeCache.get(themeId);
      if (!promise) {
        promise = houseApi.theme(themeId).catch(() => null);
        themeCache.set(themeId, promise);
      }
      const theme = await promise;
      if (disposed || !theme) return;
      const nodes = theme.config?.flow?.nodes ?? [];
      const edges = theme.config?.flow?.edges ?? [];
      const current = state.node_id;
      const targets = edges
        .filter((edge) => edge.from === current)
        .slice(0, 2)
        .map((edge) => nodes.find((node) => node.id === edge.to))
        .filter((node): node is HouseFlowNode => Boolean(node));
      for (const node of targets) prefetchMaterial(node);
      frame?.setAttribute('data-house-prefetch', `ready:${targets.length}`);
    }

    function schedulePrefetch(state: HouseLiveState): void {
      frame?.setAttribute('data-house-prefetch', 'scheduled');
      if (prefetchTimer) window.clearTimeout(prefetchTimer);
      prefetchTimer = window.setTimeout(() => {
        prefetchTimer = 0;
        void prefetchNext(state);
      }, 900);
    }

    function clearPrefetch(): void {
      if (prefetchTimer) {
        window.clearTimeout(prefetchTimer);
        prefetchTimer = 0;
      }
      for (const video of prefetchVideos.values()) {
        try {
          video.removeAttribute('src');
          video.load();
          video.remove();
        } catch {
          /* ignore */
        }
      }
      prefetchVideos.clear();
      prefetchImages.clear();
    }

    /* ---------------------------------------------------------- 图层生命周期 */

    function resetLayer(index: number, keepWrapper = false) {
      const layer = layers[index];
      const wrap = layerRefs.current[index];
      const video = videoRefs.current[index];
      const canvas = canvasRefs.current[index];
      if (layer.raf) cancelAnimationFrame(layer.raf);
      layer.raf = 0;
      if (video) {
        if (layer.handler) video.removeEventListener('timeupdate', layer.handler);
        layer.handler = null;
        video.onended = null;
        video.onerror = null;
        try {
          video.pause();
        } catch {
          /* ignore */
        }
        video.removeAttribute('src');
        try {
          video.load();
        } catch {
          /* ignore */
        }
        video.style.display = 'none';
      }
      if (canvas) {
        canvas.style.display = 'none';
        canvas.setAttribute('data-house-canvas', 'idle');
      }
      layer.kind = 'idle';
      layer.key = '';
      layer.started = false;
      layer.lastFrame = -1;
      layer.rounds = 0;
      layer.image = null;
      layer.material = null;
      if (wrap && !keepWrapper) {
        wrap.style.transition = 'none';
        wrap.style.opacity = '0';
        wrap.style.zIndex = '1';
      }
    }

    function stopEverything() {
      stopSpriteAudio();
      for (let index = 0; index < 2; index += 1) resetLayer(index);
    }

    function fadeAudio(from: HTMLVideoElement | null, to: HTMLVideoElement | null, ms: number) {
      if (audioRaf) {
        cancelAnimationFrame(audioRaf);
        audioRaf = 0;
      }
      if (to && !to.muted) to.volume = 0;
      if (from && !from.muted) from.volume = 1;
      if (ms <= 0) {
        if (to && !to.muted) to.volume = 1;
        if (from && !from.muted) from.volume = 0;
        return;
      }
      const startedAt = performance.now();
      const step = (now: number) => {
        const progress = Math.min(1, (now - startedAt) / ms);
        if (to && !to.muted) to.volume = progress;
        if (from && !from.muted) from.volume = 1 - progress;
        if (progress < 1) {
          audioRaf = requestAnimationFrame(step);
        } else {
          audioRaf = 0;
          if (to) to.volume = 1;
          if (from) from.volume = 0;
        }
      };
      audioRaf = requestAnimationFrame(step);
    }

    /** 新层就绪后显示：旧层垫底，新层淡入；第一段直接出现 */
    function showLayer(nextIndex: number, prevIndex: number, instant: boolean) {
      const nextWrap = layerRefs.current[nextIndex];
      const prevWrap = layerRefs.current[prevIndex];
      if (!nextWrap || !prevWrap) return;
      const fade = instant ? 0 : fadeDuration();
      nextWrap.style.zIndex = '2';
      prevWrap.style.zIndex = '1';
      nextWrap.style.transition = 'none';
      nextWrap.style.opacity = '0';
      void nextWrap.offsetWidth;
      nextWrap.style.transition = fade > 0 ? `opacity ${fade}ms ease` : 'none';
      nextWrap.style.opacity = '1';
      layers[nextIndex].started = true;
      active = nextIndex;
      canvasRefs.current[nextIndex]?.setAttribute('data-house-canvas', layers[nextIndex].kind === 'sprite' ? 'ready' : 'idle');
      fadeAudio(
        layers[prevIndex].kind === 'video' ? videoRefs.current[prevIndex] : null,
        layers[nextIndex].kind === 'video' ? videoRefs.current[nextIndex] : null,
        fade,
      );
      const finishPrev = () => {
        if (disposed || active === prevIndex) return;
        prevWrap.style.transition = 'none';
        prevWrap.style.opacity = '0';
        resetLayer(prevIndex, true);
      };
      if (fade > 0) window.setTimeout(finishPrev, fade + 80);
      else finishPrev();
    }

    /* ---------------------------------------------------------- 播放视频 */

    async function playWithSound(video: HTMLVideoElement): Promise<void> {
      video.muted = !soundOnRef.current;
      try {
        await video.play();
        return;
      } catch (error) {
        const name = error instanceof DOMException ? error.name : '';
        if (name !== 'NotAllowedError' || video.muted || !soundOnRef.current) throw error;
      }
      // 浏览器拦下带声音的自动播放：先静音播起来，点喇叭/画面再开声音
      soundOnRef.current = false;
      setSoundOn(false);
      applyMute();
      showHint();
      video.muted = true;
      video.volume = 1;
      await video.play();
    }

    function report(kind: 'playing' | 'loop_end', id?: string) {
      if (previewRef.current) return;
      houseApi.report({ type: kind, node_id: id || undefined }).catch(() => {
        /* 后端稍慢/暂不可用不影响播放 */
      });
    }

    async function playVideo(state: HouseLiveState, src: string, key: string): Promise<void> {
      stopSpriteAudio();
      const prevIndex = active;
      const nextIndex = 1 - active;
      resetLayer(nextIndex);
      const video = videoRefs.current[nextIndex];
      const canvas = canvasRefs.current[nextIndex];
      const wrap = layerRefs.current[nextIndex];
      const prevWrap = layerRefs.current[prevIndex];
      if (!video || !canvas || !wrap || !prevWrap) return;
      const layer = layers[nextIndex];
      layer.kind = 'video';
      layer.key = key;
      video.style.display = 'block';
      canvas.style.display = 'none';
      video.src = src;
      video.loop = Boolean(state.node_loop);
      video.muted = !soundOnRef.current;
      video.volume = soundOnRef.current ? 1 : 0;
      video.playsInline = true;
      video.preload = 'auto';
      if (state.node_loop) {
        // 循环视频播到首尾衔接点（currentTime 回退 > 0.5s）时回报，后端在衔接点切下一节点
        let lastT = 0;
        const handler = () => {
          const t = video.currentTime || 0;
          if (lastT > 0.05 && t + 0.5 < lastT) report('loop_end', state.node_id);
          lastT = t;
        };
        layer.handler = handler;
        video.addEventListener('timeupdate', handler);
      }
      wrap.style.zIndex = '2';
      prevWrap.style.zIndex = '1';
      wrap.style.transition = 'none';
      wrap.style.opacity = '0';
      const mine = ++token;
      video.load();
      try {
        await waitForFrame(video);
        if (disposed || mine !== token) return;
        try {
          video.currentTime = 0;
        } catch {
          /* 部分浏览器等 canplay 后才允许设置 */
        }
        await playWithSound(video);
        if (disposed || mine !== token) return;
        await nextPaint();
        if (disposed || mine !== token) return;
      } catch (error) {
        if (disposed) return;
        showError(error instanceof Error && error.message ? `播放失败：${error.message}` : '这段素材没能播放，点一下画面重试');
        return;
      }
      const hadVisible = Number(prevWrap.style.opacity || '0') >= 1;
      showLayer(nextIndex, prevIndex, !hadVisible);
      setEmptyText('');
      setErrorText('');
      setNodeLabel(state.node_label || '');
      setNodeId(state.node_id || '');
      setMaterialKind('video');
      report('playing', state.node_id);
      schedulePrefetch(state);
    }

    /* ---------------------------------------------------------- 播放 sprite */

    function sizeCanvas(index: number) {
      const canvas = canvasRefs.current[index];
      if (!canvas || !frame) return;
      const rect = frame.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const width = Math.max(1, Math.round((rect.width || 640) * dpr));
      const height = Math.max(1, Math.round((rect.height || 360) * dpr));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
    }

    function drawSpriteFrame(index: number, frameIndex: number) {
      const layer = layers[index];
      const canvas = canvasRefs.current[index];
      const image = layer.image;
      const material = layer.material;
      if (!canvas || !image || !material) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const columns = Math.max(1, Math.floor(material.columns || 1));
      const rows = Math.max(1, Math.floor(material.rows || 1));
      const frameWidth = Math.max(1, Math.floor(material.frameWidth || 1));
      const frameHeight = Math.max(1, Math.floor(material.frameHeight || 1));
      const frameCount = Math.max(1, Math.floor(material.frameCount || columns * rows));
      const target = Math.max(0, Math.min(frameCount - 1, Math.floor(frameIndex)));
      const col = target % columns;
      const row = Math.floor(target / columns);
      const cw = canvas.width;
      const ch = canvas.height;
      // cover：等比放大铺满舞台并居中裁切；contain：完整显示，四周留黑边
      const scale =
        fit === 'contain' ? Math.min(cw / frameWidth, ch / frameHeight) : Math.max(cw / frameWidth, ch / frameHeight);
      const dw = frameWidth * scale;
      const dh = frameHeight * scale;
      ctx.clearRect(0, 0, cw, ch);
      ctx.drawImage(
        image,
        col * frameWidth,
        row * frameHeight,
        frameWidth,
        frameHeight,
        (cw - dw) / 2,
        (ch - dh) / 2,
        dw,
        dh,
      );
      layer.lastFrame = target;
    }

    function startSpriteLoop(index: number, state: HouseLiveState, material: HouseMaterialSprite) {
      const layer = layers[index];
      const fps = Math.max(1, Math.min(60, Number(material.fps) || 12));
      const columns = Math.max(1, Math.floor(material.columns || 1));
      const rows = Math.max(1, Math.floor(material.rows || 1));
      const frameCount = Math.max(1, Math.floor(material.frameCount || columns * rows));
      const key = layer.key;
      const startedAt = performance.now();
      layer.rounds = 0;
      layer.lastFrame = -1;
      const step = (now: number) => {
        if (disposed || layer.kind !== 'sprite' || layer.key !== key) return;
        const raw = Math.floor(((now - startedAt) / 1000) * fps);
        if (state.node_loop) {
          const rounds = Math.floor(raw / frameCount);
          if (rounds > layer.rounds) {
            layer.rounds = rounds;
            report('loop_end', state.node_id);
          }
        } else if (raw >= frameCount) {
          if (layer.lastFrame !== frameCount - 1) drawSpriteFrame(index, frameCount - 1);
          return;
        }
        const frameIndex = raw % frameCount;
        if (frameIndex !== layer.lastFrame) drawSpriteFrame(index, frameIndex);
        layer.raf = requestAnimationFrame(step);
      };
      layer.raf = requestAnimationFrame(step);
    }

    async function playSprite(state: HouseLiveState, material: HouseMaterialSprite): Promise<void> {
      stopSpriteAudio();
      const prevIndex = active;
      const nextIndex = 1 - active;
      resetLayer(nextIndex);
      const wrap = layerRefs.current[nextIndex];
      const prevWrap = layerRefs.current[prevIndex];
      const canvas = canvasRefs.current[nextIndex];
      const video = videoRefs.current[nextIndex];
      if (!wrap || !prevWrap || !canvas) return;
      const layer = layers[nextIndex];
      const key = nodeKeyOf(state);
      layer.kind = 'sprite';
      layer.key = key;
      layer.material = material;
      canvas.style.display = 'block';
      if (video) video.style.display = 'none';
      wrap.style.zIndex = '2';
      prevWrap.style.zIndex = '1';
      wrap.style.transition = 'none';
      wrap.style.opacity = '0';
      const mine = ++token;
      const image = await loadImage(absoluteAsset(material.webp));
      if (disposed || mine !== token) return;
      if (!image) {
        showError('精灵图没能加载，检查素材是否还在主题包里');
        return;
      }
      layer.image = image;
      sizeCanvas(nextIndex);
      drawSpriteFrame(nextIndex, 0);
      const hadVisible = Number(prevWrap.style.opacity || '0') >= 1;
      showLayer(nextIndex, prevIndex, !hadVisible);
      setEmptyText('');
      setErrorText('');
      setNodeLabel(state.node_label || '');
      setNodeId(state.node_id || '');
      setMaterialKind('sprite');
      report('playing', state.node_id);
      playSpriteAudio(material);
      startSpriteLoop(nextIndex, state, material);
      schedulePrefetch(state);
    }

    /* ---------------------------------------------------------- 切节点 */

    function currentLayerAlive(): boolean {
      const layer = layers[active];
      if (layer.kind === 'video') {
        const video = videoRefs.current[active];
        return Boolean(video && !video.paused && layer.started);
      }
      if (layer.kind === 'sprite') return layer.started;
      return false;
    }

    async function playNode(state: HouseLiveState): Promise<void> {
      const material = state.material;
      setNodeLabel(state.node_label || '');
      setNodeId(state.node_id || '');
      setEmptyText('');
      if (material && material.type === 'sprite') {
        await playSprite(state, material);
        return;
      }
      const src =
        state.node_video || (material && material.type === 'video' ? absoluteAsset(material.src) : '');
      if (!src) {
        stopEverything();
        setMaterialKind('');
        setEmptyText('这个主题还没配素材，去主题面板的画布给节点加一段吧');
        return;
      }
      await playVideo(state, absoluteAsset(src), nodeKeyOf(state));
    }

    function applyState(state: HouseLiveState, initial = false) {
      if (disposed) return;
      const bubbleText = state.bubble || '';
      lastBubbleText = bubbleText;
      setBubble({ text: bubbleText, until: Number(state.bubble_until || 0) });
      if (state.themeName) setThemeName(state.themeName);
      if (state.themeId) {
        activeThemeRef.current = state.themeId;
        setActiveId(state.themeId);
      }
      const seq = Number(state.seq ?? 0);
      if (!initial) {
        if (seq === lastSeq) return;
        lastSeq = seq;
      } else {
        lastSeq = seq;
      }
      const key = nodeKeyOf(state);
      if (!initial && key === lastKey && key === layers[active].key && currentLayerAlive()) {
        setNodeLabel(state.node_label || '');
        return;
      }
      lastKey = key;
      void playNode(state);
    }

    /* ---------------------------------------------------------- 主题/配置同步 */

    async function syncState() {
      const fixed = themeId ? String(themeId) : '';
      try {
        if (fixed && activeThemeRef.current !== fixed) {
          const theme = await houseApi.theme(fixed);
          if (disposed) return;
          previewRef.current = true;
          setPreviewing(true);
          // 预览时用该主题自己的 crossfade / 气泡设置，但不要把 name/id 让给激活主题
          const settings = theme.config?.settings ?? {};
          applyCrossfade(Number(settings.crossfade_ms ?? DEFAULT_CROSSFADE));
          setConfig((prev) => ({ ...prev, show_bubble: settings.show_bubble !== false }));
          setThemeName(theme.meta?.name || fixed);
          setActiveId(theme.meta?.id || fixed);
          applyState(previewStateOf(theme), true);
          return;
        }
        previewRef.current = false;
        setPreviewing(false);
        const state = await houseApi.liveState();
        if (disposed) return;
        if (state.themeName) setThemeName(state.themeName);
        if (state.themeId) {
          activeThemeRef.current = state.themeId;
          setActiveId(state.themeId);
        }
        applyState(state, true);
      } catch (error) {
        if (disposed) return;
        const message = error instanceof Error && error.message ? error.message : '请求失败';
        if (fixed) {
          // 固定主题拉取失败时别让激活主题的 SSE state 顶上来，否则画面会悄悄变成另一个主题
          previewRef.current = true;
          setPreviewing(true);
          setThemeName(fixed);
          setActiveId(fixed);
        }
        showError(`还没有配置好小屋：${message}`);
      }
    }

    async function refreshAll() {
      try {
        const cfg = await houseApi.liveConfig();
        if (disposed) return;
        const fixed = themeId ? String(themeId) : '';
        if (previewRef.current && fixed && cfg.themeId !== fixed) {
          // 仍是固定主题预览：只记下当前激活主题，不让它覆盖预览的 name/crossfade
          activeThemeRef.current = cfg.themeId || activeThemeRef.current;
        } else {
          applyConfig(cfg);
        }
      } catch {
        /* 后端暂无配置时继续尝试 state.json */
      }
      await syncState();
    }

    /** SSE 重连成功后补拉 state/config：落后就应用并提示「已同步」，避免断线期间错过节点/气泡更新 */
    async function syncAfterReconnect() {
      if (disposed || previewRef.current) return;
      try {
        const [cfg, state] = await Promise.all([houseApi.liveConfig(), houseApi.liveState()]);
        if (disposed) return;
        const cfgChanged =
          cfg.themeId !== activeThemeRef.current ||
          Number(cfg.crossfade_ms ?? DEFAULT_CROSSFADE) !== crossfadeRef.current ||
          Boolean(cfg.show_bubble !== false) !== (configShowBubbleRef.current !== false);
        const seq = Number(state.seq ?? 0);
        const seqBehind = seq > lastSeq;
        const nodeChanged = nodeKeyOf(state) !== lastKey;
        const bubbleChanged = String(state.bubble || '') !== lastBubbleText;
        if (cfgChanged || seqBehind || nodeChanged || bubbleChanged) {
          if (cfgChanged) applyConfig(cfg);
          if (seq <= lastSeq) lastSeq = seq - 1; // 允许「同 seq 但内容更新」的情况也走一次应用
          applyState(state);
        }
        // SSE 重连后自带的首帧可能已经先到；用断线瞬间的基线判断是否真的错过了变化
        const changedDuringDrop =
          seq > droppedSeq ||
          String(state.bubble || '') !== droppedBubble ||
          nodeKeyOf(state) !== droppedKey;
        if (changedDuringDrop || cfgChanged) showLiveNotice('synced');
      } catch {
        /* 补拉失败不打扰用户，下一次状态帧会补齐 */
      }
    }

    /* ---------------------------------------------------------- 交互动作 */

    function toggleSound() {
      soundOnRef.current = !soundOnRef.current;
      const on = soundOnRef.current;
      setSoundOn(on);
      setSoundHint(false);
      if (hintTimer) {
        window.clearTimeout(hintTimer);
        hintTimer = 0;
      }
      saveSoundPreference(on);
      applyMute();
      syncSpriteAudio();
      if (on) {
        const video = videoRefs.current[active];
        if (video && layers[active].kind === 'video') {
          void video.play().catch(() => {
            /* 静音播放仍在继续 */
          });
        }
      }
    }

    function retryPlayback() {
      const video = videoRefs.current[active];
      if (video && layers[active].kind === 'video') {
        video.muted = !soundOnRef.current;
        void video.play().catch(() => {
          /* ignore */
        });
      }
    }

    controlsRef.current = {
      toggleSound,
      retry: retryPlayback,
      dismissNotice: () => {
        if (noticeTimer) {
          window.clearTimeout(noticeTimer);
          noticeTimer = 0;
        }
        setLiveNotice(null);
      },
      setFit: (next: FitMode) => {
        if (next === fit) return;
        fit = next;
        for (let index = 0; index < 2; index += 1) {
          if (layers[index].kind === 'sprite' && layers[index].started) {
            sizeCanvas(index);
            drawSpriteFrame(index, Math.max(0, layers[index].lastFrame));
          }
        }
      },
    };

    /* ---------------------------------------------------------- 启动 */

    const observer = new ResizeObserver(() => {
      for (let index = 0; index < 2; index += 1) {
        if (layers[index].kind === 'sprite') {
          sizeCanvas(index);
          drawSpriteFrame(index, Math.max(0, layers[index].lastFrame));
        }
      }
    });
    observer.observe(frame);

    const onThemeEvent = () => {
      void refreshAll();
    };
    window.addEventListener(HOUSE_THEME_EVENT, onThemeEvent);

    async function boot() {
      try {
        const cfg = await houseApi.liveConfig();
        if (disposed) return;
        applyConfig(cfg);
      } catch {
        /* 没有 config 也继续，state 会给出空态 */
      }
      await syncState();
      if (disposed) return;
      unsubscribe = subscribeHouseLive({
        onState: (state) => {
          if (previewRef.current) return;
          applyState(state);
        },
        onConfig: (next) => {
          const fixed = themeId ? String(themeId) : '';
          if (previewRef.current && fixed && next.themeId !== fixed) {
            // 固定主题预览中：只记录激活主题 id，预览画面/名称/淡化设置保持不变
            activeThemeRef.current = next.themeId || activeThemeRef.current;
            return;
          }
          const previous = applyConfig(next);
          if (previewRef.current && themeId && next.themeId === themeId) {
            // 固定的主题被激活了：从预览模式切回实时模式
            previewRef.current = false;
            setPreviewing(false);
            void syncState();
          } else if (!previewRef.current && next.themeId && next.themeId !== previous) {
            void syncState();
          }
        },
        onStatus: (status) => {
          if (disposed) return;
          if (status === 'open') {
            setLiveStatus('live');
            if (wasLive || hadError) {
              // 断线/连接失败后自动重连成功：提示「已恢复」，并补拉断线期间错过的 state
              showLiveNotice('recovered');
              void syncAfterReconnect();
            } else {
              setLiveNotice(null);
            }
            hadError = false;
            wasLive = true;
          } else if (status === 'error') {
            wasLive = false;
            hadError = true;
            droppedSeq = lastSeq;
            droppedBubble = lastBubbleText;
            droppedKey = lastKey;
            setLiveStatus('reconnecting');
            showLiveNotice('reconnecting');
          }
        },
      });
    }

    void boot();

    return () => {
      disposed = true;
      unsubscribe?.();
      window.removeEventListener(HOUSE_THEME_EVENT, onThemeEvent);
      observer.disconnect();
      if (audioRaf) cancelAnimationFrame(audioRaf);
      if (hintTimer) window.clearTimeout(hintTimer);
      if (noticeTimer) window.clearTimeout(noticeTimer);
      clearPrefetch();
      stopSpriteAudio();
      try {
        spriteAudio?.remove();
      } catch {
        /* ignore */
      }
      spriteAudio = null;
      for (let index = 0; index < 2; index += 1) resetLayer(index);
      controlsRef.current = { toggleSound: () => {}, retry: () => {}, setFit: () => {}, dismissNotice: () => {} };
    };
    // 只随固定主题重建；config/state 变化由 SSE 与内部重连处理
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [themeId]);

  /* ------------------------------------------------------------ 渲染辅助 */

  const onFrameClick = useCallback(() => {
    controlsRef.current.retry();
  }, []);

  const bubbleShown = bubbleVisible && config.show_bubble !== false && Boolean(String(bubble.text || '').trim());
  const stageClass =
    `house-stage house-stage--${mode} house-fit-${fitMode} ${showTools ? '' : 'house-stage--bare'} ${className}`.trim();

  return (
    <div className={stageClass}>
      <div
        className="house-stage-frame"
        ref={frameRef}
        onClick={onFrameClick}
        style={{ '--house-fade': `${fadeMs}ms` } as CSSProperties}
        data-house-stage="1"
        data-house-theme={activeId}
        data-house-node={nodeId}
        data-house-kind={materialKind}
        data-house-preview={previewing ? '1' : '0'}
        data-house-live={liveStatus}
        data-house-fit={fitMode}
        aria-label="小屋壁纸舞台"
      >
        <div
          className="house-layer"
          ref={(element) => {
            layerRefs.current[0] = element;
          }}
        >
          <video
            className="house-video"
            ref={(element) => {
              videoRefs.current[0] = element;
            }}
            muted
            playsInline
            preload="auto"
          />
          <canvas
            className="house-canvas"
            ref={(element) => {
              canvasRefs.current[0] = element;
            }}
            data-house-canvas="idle"
          />
        </div>
        <div
          className="house-layer"
          ref={(element) => {
            layerRefs.current[1] = element;
          }}
        >
          <video
            className="house-video"
            ref={(element) => {
              videoRefs.current[1] = element;
            }}
            muted
            playsInline
            preload="auto"
          />
          <canvas
            className="house-canvas"
            ref={(element) => {
              canvasRefs.current[1] = element;
            }}
            data-house-canvas="idle"
          />
        </div>

        {emptyText ? (
          <div className="house-stage-empty" role="status">
            <div className="house-stage-empty-title">大肥鱼还在睡觉</div>
            <div className="house-stage-empty-text">{emptyText}</div>
            {errorText && errorText !== emptyText ? <div className="house-stage-empty-error">{errorText}</div> : null}
          </div>
        ) : null}

        <div className={`house-bubble ${bubbleShown ? 'show' : ''}`} role="status" aria-live="polite">
          <span className="house-bubble-dot" aria-hidden />
          <span className="house-bubble-text">{bubble.text}</span>
        </div>

        {soundHint && !soundOn && showTools ? (
          <button type="button" className="house-sound-hint" onClick={(event) => { event.stopPropagation(); controlsRef.current.toggleSound(); }}>
            点我开声音
          </button>
        ) : null}

        {showTools && liveNotice ? (
          <div className={`house-live-notice ${liveNotice}`} role="status" data-house-live-notice={liveNotice}>
            <span className="house-live-notice-dot" aria-hidden />
            <span>
              {liveNotice === 'reconnecting'
                ? '实时状态断开，正在重连…'
                : liveNotice === 'synced'
                  ? '已恢复并同步最新状态'
                  : '已恢复实时状态'}
            </span>
            <button
              type="button"
              className="house-live-notice-close"
              aria-label="关闭实时状态提示"
              onClick={(event) => {
                event.stopPropagation();
                controlsRef.current.dismissNotice();
              }}
            >
              ×
            </button>
          </div>
        ) : null}

        {showTools ? (
          <div className="house-tools" onClick={(event) => event.stopPropagation()}>
            <span
              className={`house-tools-live ${liveStatus === 'live' ? 'on' : 'off'}`}
              title={liveStatus === 'live' ? '实时状态已连接' : liveStatus === 'connecting' ? '正在连接实时状态…' : '实时状态断线，正在重连'}
              aria-hidden
            />
            {mode === 'wallpaper' && themeName ? <span className="house-tools-name">{themeName}</span> : null}
            {previewing ? <span className="house-tools-badge">预览主题</span> : null}
            {nodeLabel ? <span className="house-tools-node">{nodeLabel}</span> : null}
            {mode === 'wallpaper' ? (
              <button
                type="button"
                className={`house-tool-link house-fit-toggle ${fitMode === 'contain' ? 'active' : ''}`}
                onClick={toggleFit}
                title={
                  fitMode === 'contain'
                    ? '当前「完整」：画面不裁切、留黑边；点击改为「铺满」'
                    : '当前「铺满」：画面填满窗口、会被裁切；点击改为「完整」'
                }
                data-house-fit-toggle="1"
              >
                {fitMode === 'contain' ? '完整' : '铺满'}
              </button>
            ) : null}
            {mode === 'wallpaper' && onOpenThemes ? (
              <button type="button" className="house-tool-link" onClick={() => onOpenThemes()} title="打开主题面板">
                主题
              </button>
            ) : null}
            {mode === 'wallpaper' && onEdit ? (
              <button type="button" className="house-tool-link" onClick={() => onEdit()} title="编辑画布">
                编辑
              </button>
            ) : null}
            <span className={`house-tools-sound ${soundOn ? '' : 'muted'} ${soundHint ? 'hint' : ''}`}>
              <button
                type="button"
                className="house-sound-btn"
                title={soundOn ? '关闭声音' : '开启声音'}
                aria-label={soundOn ? '关闭声音' : '开启声音'}
                onClick={() => controlsRef.current.toggleSound()}
              >
                {soundOn ? (
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="M11 5 6.5 9H3v6h3.5L11 19V5Z" />
                    <path d="M15.6 9.2a4 4 0 0 1 0 5.6" />
                    <path d="M18.4 6.4a7.6 7.6 0 0 1 0 11.2" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="M11 5 6.5 9H3v6h3.5L11 19V5Z" />
                    <path d="m16.2 9.6 4.8 4.8" />
                    <path d="m21 9.6-4.8 4.8" />
                  </svg>
                )}
                {soundHint ? <span className="house-sound-text">点我开声音</span> : null}
              </button>
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export default HouseStage;
