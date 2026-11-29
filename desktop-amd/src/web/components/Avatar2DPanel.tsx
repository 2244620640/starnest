import { useCallback, useEffect, useRef, useState } from 'react';
import { get, post, put } from '../lib/api.ts';
import { Button, Card, Chip, Empty, Field, useToast } from './ui.tsx';
import { Icon } from './icons.tsx';
import { getTtsLevel, isTtsSpeaking } from '../lib/tts.ts';

/**
 * 2D 皮套面板（THA3/THA4 ONNX）
 *
 * 一条龙：上传立绘 → 加载 → 出帧（张嘴/眨眼/转头）→ TTS 驱动 → OBS 捕获。
 *
 * 重要提示（UI 里也要写）：输入必须是 **512×512 RGBA 的动漫正脸立绘**；
 * 3D 渲染图 / 照片会得到崩坏结果（这是 THA3 模型的输入约定，不是 bug）。
 */

interface ImageItem {
  name: string;
  sizeBytes: number;
  modifiedAt: number;
  url: string;
}

interface Status {
  available: boolean;
  running: boolean;
  image: string | null;
  python: string | null;
  modelDir: string | null;
  ezrt: string | null;
  version: string;
  initMs: number | null;
  lastError: string | null;
  reason?: string;
  hints?: string[];
  avgMs?: number | null;
  mapping: { mouthDim: number; eyeDims: number[] };
  images: ImageItem[];
  dir: string;
}

interface Frame {
  dim: number;
  png: string;
}

export function Avatar2DPanel() {
  const { push } = useToast();
  const [status, setStatus] = useState<Status | null>(null);
  const [loading, setLoading] = useState(false);
  const [frame, setFrame] = useState<string>('');
  const [frameMs, setFrameMs] = useState<number | null>(null);
  const [mouth, setMouth] = useState(0);
  const [selected, setSelected] = useState('');
  const [calibrating, setCalibrating] = useState(false);
  const [calibFrames, setCalibFrames] = useState<Frame[]>([]);
  const [driving, setDriving] = useState(false);
  const drivingRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const busyRef = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const data = await get<Status>('/api/avatar2d/status');
      setStatus(data);
      setSelected((prev) => prev || data.image || data.images[0]?.name || '');
    } catch (err) {
      setStatus(null);
      push('err', (err as Error).message);
    }
  }, [push]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const upload = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setLoading(true);
    try {
      const form = new FormData();
      form.append('file', file);
      const res = await fetch('/api/avatar2d/upload', { method: 'POST', body: form });
      const data = (await res.json()) as { ok?: boolean; name?: string; error?: string };
      if (!res.ok || !data.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      push('ok', `已上传立绘：${data.name}`);
      setSelected(data.name ?? '');
      await refresh();
    } catch (err) {
      push('err', `上传失败：${(err as Error).message}`);
    } finally {
      setLoading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const load = async (name?: string) => {
    const target = name ?? selected;
    if (!target) {
      push('err', '先上传或选择一张立绘');
      return;
    }
    setLoading(true);
    try {
      const res = await post<{ image: string; alphaPercent: number; status: Status }>('/api/avatar2d/load', { name: target });
      push('ok', `皮套已就绪：${res.image}（不透明占比 ${res.alphaPercent}%，引擎 ${res.status.initMs ?? 0}ms）`);
      setSelected(res.image);
      await refresh();
      await preset('neutral');
    } catch (err) {
      push('err', `加载失败：${(err as Error).message}`);
    } finally {
      setLoading(false);
    }
  };

  const preset = async (kind: 'neutral' | 'mouth' | 'blink' | 'look', level = 1) => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const res = await post<{ png: string; ms: number }>('/api/avatar2d/preset', { preset: kind, level });
      setFrame(res.png);
      setFrameMs(res.ms);
    } catch (err) {
      push('err', (err as Error).message);
    } finally {
      busyRef.current = false;
    }
  };

  const setMouthLevel = async (level: number) => {
    setMouth(level);
    await preset('mouth', level);
  };

  /** TTS 驱动：按音量连续出帧（约 12fps，避免把浏览器/后端打满） */
  const toggleDriving = () => {
    if (drivingRef.current) {
      drivingRef.current = false;
      setDriving(false);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      void preset('neutral');
      return;
    }
    drivingRef.current = true;
    setDriving(true);
    let lastAt = 0;
    const loop = async (ts: number) => {
      if (!drivingRef.current) return;
      if (ts - lastAt > 80 && !busyRef.current) {
        lastAt = ts;
        busyRef.current = true;
        const level = isTtsSpeaking() ? getTtsLevel() : 0;
        try {
          const res = await post<{ png: string; ms: number }>('/api/avatar2d/preset', { preset: 'talk', level: Math.min(1, level * 1.15) });
          setFrame(res.png);
          setFrameMs(res.ms);
        } catch {
          /* 单帧失败不打断循环 */
        } finally {
          busyRef.current = false;
        }
      }
      rafRef.current = requestAnimationFrame((t) => void loop(t));
    };
    rafRef.current = requestAnimationFrame((t) => void loop(t));
  };

  useEffect(
    () => () => {
      drivingRef.current = false;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  const calibrate = async () => {
    if (!status?.running) {
      push('err', '先加载立绘再校准');
      return;
    }
    setCalibrating(true);
    try {
      const res = await get<{ frames: Frame[] }>('/api/avatar2d/calibrate?start=12&end=39');
      setCalibFrames(res.frames ?? []);
      push('info', `已生成 ${res.frames?.length ?? 0} 帧；点选嘴张开最明显的一格`);
    } catch (err) {
      push('err', (err as Error).message);
    } finally {
      setCalibrating(false);
    }
  };

  const saveMouthDim = async (dim: number) => {
    try {
      await put('/api/avatar2d/mapping', { mouthDim: dim });
      push('ok', `嘴型维度已设为第 ${dim} 维`);
      setCalibFrames([]);
      await refresh();
      await preset('mouth', 1);
    } catch (err) {
      push('err', (err as Error).message);
    }
  };

  const stop = async () => {
    try {
      await post('/api/avatar2d/stop', {});
      push('info', '引擎已停止（释放显存）');
      setFrame('');
      await refresh();
    } catch (err) {
      push('err', (err as Error).message);
    }
  };

  const images = status?.images ?? [];

  return (
    <Card
      title={<><Icon name="image" size={15} /> 2D 皮套（上传立绘 → 会说话的形象）</>}
      extra={
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <Chip tone={status?.available ? 'ok' : 'warn'}>{status?.available ? '引擎可用' : '环境未就绪'}</Chip>
          <Chip tone={status?.running ? 'ok' : 'default'}>{status?.running ? '已加载' : '未启动'}</Chip>
          {frameMs !== null ? <Chip>{frameMs.toFixed(0)}ms/帧</Chip> : null}
          <Button size="sm" variant="ghost" icon="refresh" loading={loading} onClick={() => void refresh()}>
            刷新
          </Button>
        </div>
      }
    >
      <div className="avatar2d">
        <div className="avatar2d-stage">
          {frame ? (
            <img className="avatar2d-frame" src={frame} alt="2D 皮套帧" />
          ) : (
            <Empty
              title={status?.available ? '还没有加载立绘' : '2D 皮套环境未就绪'}
              description={
                status?.available
                  ? '上传一张 512×512 RGBA 的动漫正脸立绘（不要用 3D 渲染图 / 照片）'
                  : status?.reason ?? '按提示补齐环境后再试'
              }
            />
          )}
          {status?.lastError ? <div className="tiny print-error-like">{status.lastError}</div> : null}
        </div>

        <div className="avatar2d-side">
          <Field label="1) 上传立绘（png/jpg/webp ≤10MB）" hint="必须是动漫正脸立绘；3D 渲染图会崩（THA3 的输入约定）">
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              <input ref={fileRef} type="file" accept=".png,.jpg,.jpeg,.webp" style={{ display: 'none' }} onChange={(e) => void upload(e.target.files)} />
              <Button size="sm" icon="upload" loading={loading} onClick={() => fileRef.current?.click()}>
                选择图片
              </Button>
              {images.length ? (
                <select className="input avatar2d-select" value={selected} onChange={(e) => setSelected(e.target.value)}>
                  {images.map((item) => (
                    <option key={item.name} value={item.name}>
                      {item.name}
                    </option>
                  ))}
                </select>
              ) : null}
              <Button size="sm" variant="primary" icon="play" loading={loading} onClick={() => void load()}>
                加载为皮套
              </Button>
            </div>
          </Field>

          <Field label="2) 动作测试">
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              <Button size="sm" variant="ghost" onClick={() => void preset('neutral')}>
                中立
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void preset('blink', 1)}>
                眨眼
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void preset('look', 1)}>
                转头
              </Button>
              <Button size="sm" variant={driving ? 'primary' : 'ghost'} icon={driving ? 'stop' : 'play'} onClick={toggleDriving}>
                {driving ? '停止 TTS 驱动' : 'TTS 驱动嘴型'}
              </Button>
            </div>
            <div className="avatar2d-slider">
              <span className="tiny muted">张嘴</span>
              <input
                type="range"
                min={0}
                max={100}
                value={Math.round(mouth * 100)}
                onChange={(e) => void setMouthLevel(Number(e.target.value) / 100)}
              />
              <span className="tiny muted">{Math.round(mouth * 100)}%</span>
            </div>
          </Field>

          <Field label="3) 嘴型维度校准" hint={`当前嘴型维度：第 ${status?.mapping.mouthDim ?? 26} 维（THA3 的维度顺序与文档不完全一致，用这个校准）`}>
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              <Button size="sm" icon="eye" loading={calibrating} onClick={() => void calibrate()}>
                生成校准图（12–38 维）
              </Button>
              <Button size="sm" variant="ghost" icon="stop" onClick={() => void stop()}>
                停止引擎
              </Button>
            </div>
            {calibFrames.length ? (
              <div className="avatar2d-calib">
                {calibFrames.map((item) => (
                  <button
                    key={item.dim}
                    type="button"
                    className={`avatar2d-calib-item ${status?.mapping.mouthDim === item.dim ? 'active' : ''}`}
                    onClick={() => void saveMouthDim(item.dim)}
                    title={`第 ${item.dim} 维`}
                  >
                    <img src={item.png} alt={`dim ${item.dim}`} />
                    <span className="tiny muted">{item.dim}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </Field>

          {!status?.available ? (
            <div className="tiny muted avatar2d-hints">
              {(status?.hints ?? []).map((hint) => (
                <div key={hint}>· {hint}</div>
              ))}
            </div>
          ) : null}

          <div className="tiny muted">
            接 OBS：此窗口直接「窗口捕获」即可（透明背景 + 帧流）；也要可以把帧流接到桌面壳的虚拟形象窗口。
          </div>
        </div>
      </div>
    </Card>
  );
}
