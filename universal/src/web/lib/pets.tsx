import { useCallback, useEffect, useRef, useState } from 'react';
import type { PetPack, PetPacksResponse } from '../../shared/types.ts';

let cached: Promise<PetPacksResponse> | null = null;

export function loadPetPacks(force = false): Promise<PetPacksResponse> {
  if (!cached || force) {
    cached = fetch('/api/pets')
      .then((res) => (res.ok ? (res.json() as Promise<PetPacksResponse>) : { packs: [], notices: [] }))
      .catch(() => ({ packs: [], notices: [] }) as PetPacksResponse);
  }
  return cached;
}

export function usePetPacks() {
  const [state, setState] = useState<{ packs: PetPack[]; notices: string[]; loading: boolean }>({
    packs: [],
    notices: [],
    loading: true,
  });
  const aliveRef = useRef(true);
  const refresh = useCallback(
    (force = true) =>
      loadPetPacks(force).then((data) => {
        if (aliveRef.current) setState({ ...data, loading: false });
        return data;
      }),
    [],
  );
  useEffect(() => {
    aliveRef.current = true;
    void refresh(false);
    return () => {
      aliveRef.current = false;
    };
  }, [refresh]);
  return { ...state, refresh };
}

export function packForChar(packs: PetPack[], charId?: string): PetPack | undefined {
  if (!charId) return packs[0];
  return packs.find((p) => p.charId === charId) ?? packs.find((p) => p.id === charId);
}

/** 按类别挑选动作：优先匹配关键词 */
export function pickAction(pack: PetPack | undefined, mood: string) {
  if (!pack?.actions.length) return undefined;
  const byCategory = (names: string[]) =>
    pack.actions.find((a) => names.some((n) => a.category.includes(n) || a.name.includes(n)));
  switch (mood) {
    case 'happy':
    case 'excited':
      return byCategory(['开心', '欢呼', '鼓掌', '大笑', '兴奋', '待机']) ?? pack.actions[0];
    case 'sleepy':
      return byCategory(['睡觉', '睡眠', '休息', '打哈欠', '待机']) ?? pack.actions[0];
    case 'focus':
      return byCategory(['工作', '写代码', '看书', '专注', '待机']) ?? pack.actions[0];
    case 'sad':
      return byCategory(['难过', '沮丧', '委屈', '待机']) ?? pack.actions[0];
    default:
      return byCategory(['待机', 'idle', '呼吸']) ?? pack.actions[0];
  }
}

/** 精灵图播放器：把 640×360 的拼贴表按 fps 逐帧画到 canvas 上 */
export function SpritePlayer({
  pack,
  actionId,
  size = 220,
  playing = true,
  onReady,
  onFailed,
}: {
  pack: PetPack;
  actionId?: string;
  size?: number;
  playing?: boolean;
  onReady?: (ok: boolean) => void;
  onFailed?: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const action = pack.actions.find((a) => a.id === actionId) ?? pack.actions[0];

  useEffect(() => {
    if (!action) {
      onFailed?.();
      return;
    }
    const frameW = Number(action.frameWidth);
    const frameH = Number(action.frameHeight);
    const columns = Math.max(1, Number(action.columns) || 1);
    const frameCount = Math.max(1, Number(action.frameCount) || 1);
    const fps = Math.max(1, Number(action.fps) || 12);
    if (!Number.isFinite(frameW) || !Number.isFinite(frameH) || frameW <= 0 || frameH <= 0) {
      // 素材元数据损坏时不要渲染 0 高度画布（会变成空白桌宠）
      onFailed?.();
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(size * dpr);
    canvas.height = Math.round((size * frameH) / frameW * dpr);
    canvas.style.width = `${size}px`;
    canvas.style.height = `${(size * frameH) / frameW}px`;

    const image = new Image();
    let frame = 0;
    let raf = 0;
    let last = 0;
    let alive = true;
    const step = 1000 / fps;
    // 尊重系统「减少动态效果」设置：只画首帧，不启动循环
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    const paint = () => {
      const col = frame % columns;
      const row = Math.floor(frame / columns);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(
        image,
        col * frameW,
        row * frameH,
        frameW,
        frameH,
        0,
        0,
        canvas.width,
        canvas.height,
      );
    };

    const draw = (time: number) => {
      if (!alive) return;
      if (!last) last = time;
      if (time - last >= step) {
        last = time;
        frame = (frame + 1) % frameCount;
      }
      paint();
      raf = requestAnimationFrame(playing ? draw : () => {});
    };

    image.onload = () => {
      if (!alive) return;
      onReady?.(true);
      if (reduced) paint();
      else draw(performance.now());
    };
    image.onerror = () => {
      onReady?.(false);
      onFailed?.();
    };
    image.src = action.webp;
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
    };
  }, [action, size, playing, onReady, onFailed]);

  return <canvas ref={canvasRef} className="pet-sprite" />;
}
