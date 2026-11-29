import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { del, get, post, put } from '../lib/api.ts';
import { Button, Card, Chip, Empty, Field, useToast } from '../components/ui.tsx';
import { Icon } from '../components/icons.tsx';
import { AvatarMarket } from '../components/AvatarMarket.tsx';
import { Avatar2DPanel } from '../components/Avatar2DPanel.tsx';
import { getTtsLevel, isTtsSpeaking, subscribeTts } from '../lib/tts.ts';
import '../styles/avatar.css';

/**
 * 虚拟形象（皮套）舞台
 *
 * 目标：给 AI 陪伴助手一个“身体”，可做直播/OBS 捕获。
 *
 * 实现要点：
 *  - 渲染器 `alpha: true` + 透明 clearColor → 背景透明，Electron 透明窗口里可直接被 OBS 捕获（窗口捕获）；
 *  - 模型用 three 的 GLTFLoader 加载 `.vrm`（VRM 本质是 GLB）或 `.glb`，**不新增依赖**；
 *  - 口型：`lib/tts.ts` 的 `getTtsLevel()` 取实时音量 → 驱动 morph target（aa/ee/ih/oh/ou 或 vrc.v_aa 等模糊匹配）；
 *  - 眨眼/呼吸：没有模型或没有口型目标时也有基础动画，避免“死物”。
 *
 * 模型文件放 `data/avatars/`（不进仓库：第三方皮套通常有授权限制）。
 */

interface AvatarModel {
  name: string;
  sizeBytes: number;
  kind: 'vrm' | 'glb';
  url: string;
  modifiedAt: number;
}

interface AvatarStatus {
  models: AvatarModel[];
  dir: string;
  supported: string[];
  maxMb: number;
  note: string;
  live2d: { supported: boolean; reason: string };
}

interface MoodResult {
  mood: string;
  label: string;
  reason: string;
  expressionHints: string[];
  weight: number;
  manual: boolean;
  evidence: Array<{ id: string; summary: string; kind: string }>;
}

interface MoodResponse {
  mood: MoodResult;
  override: string | null;
  options: Array<{ id: string; label: string }>;
}

interface VrmInspect {
  ok: boolean;
  name: string;
  sizeBytes: number;
  vrmVersion: '0.0' | '1.0' | null;
  generator?: string;
  boneCount: number;
  nodes: number;
  meshes: number;
  materials: number;
  morphTargets: string[];
  guesses: { mouth: string[]; blink: string[]; expressions: string[] };
  bbox?: { width: number; height: number; depth: number };
  warnings: string[];
  error?: string;
}

interface BuiltinAvatar {
  name: string;
  sizeBytes: number;
  imported: boolean;
}

interface MorphHandle {
  mesh: import('three').Mesh;
  keys: string[];
}

function fmtSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${bytes}B`;
}

/** 在 morph target 字典里按多种命名习惯找目标下标 */
function pickMorph(keys: string[], candidates: RegExp): number {
  for (let i = 0; i < keys.length; i += 1) {
    if (candidates.test(keys[i])) return i;
  }
  return -1;
}

export default function AvatarPage(_props: { params: URLSearchParams }) {
  const { push } = useToast();
  const transparent = _props.params.get('transparent') === '1';
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [status, setStatus] = useState<AvatarStatus | null>(null);
  const [selected, setSelected] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [speaking, setSpeaking] = useState(false);
  const [morphInfo, setMorphInfo] = useState<{ mouth: string; blink: string; total: number } | null>(null);
  const [inspect, setInspect] = useState<VrmInspect | null>(null);
  const [defaultName, setDefaultName] = useState<string | null>(null);
  const [builtinAvatars, setBuiltinAvatars] = useState<BuiltinAvatar[]>([]);
  const [threeReady, setThreeReady] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [fps, setFps] = useState(0);
  const [mood, setMood] = useState<MoodResult | null>(null);
  const [moodOptions, setMoodOptions] = useState<Array<{ id: string; label: string }>>([]);
  const [moodOverride, setMoodOverride] = useState<string | null>(null);
  const moodRef = useRef<MoodResult | null>(null);

  /* three 相关全部放 ref，避免 React 重渲染干扰动画循环 */
  const threeRef = useRef<{
    THREE?: typeof import('three');
    scene?: import('three').Scene;
    camera?: import('three').PerspectiveCamera;
    renderer?: import('three').WebGLRenderer;
    current?: import('three').Object3D;
    placeholder?: import('three').Object3D;
    morphs?: MorphHandle[];
    mouthIdx?: number;
    blinkIdx?: number;
    radians?: number;
  }>({});

  const loadModels = useCallback(async () => {
    try {
      const data = await get<AvatarStatus>('/api/avatar/status');
      setStatus(data);
      setSelected((prev) => prev || data.models[0]?.name || '');
      try {
        const builtin = await get<{ models: BuiltinAvatar[] }>('/api/avatar/builtin');
        setBuiltinAvatars(builtin.models ?? []);
      } catch {
        /* 内置示例读取失败不影响主流程 */
      }
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  const loadMood = useCallback(async () => {
    try {
      const data = await get<MoodResponse>('/api/avatar/mood');
      setMood(data.mood);
      setMoodOptions(data.options ?? []);
      setMoodOverride(data.override ?? null);
      moodRef.current = data.mood;
    } catch {
      /* 情绪失败不影响舞台 */
    }
  }, []);

  useEffect(() => {
    void loadMood();
    const timer = setInterval(() => void loadMood(), 60_000);
    return () => clearInterval(timer);
  }, [loadMood]);

  useEffect(() => {
    void get<{ name: string | null }>('/api/avatar/default')
      .then((data) => {
        setDefaultName(data.name ?? null);
        if (data.name) setSelected((prev) => prev || data.name!);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    void loadModels();
    return subscribeTts((state) => setSpeaking(state.speaking));
  }, [loadModels]);

  /* ---- three 初始化 ---- */
  useEffect(() => {
    let disposed = false;
    let raf = 0;
    void (async () => {
      const THREE = await import('three');
      if (disposed || !canvasRef.current) return;
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
      camera.position.set(0, 1.35, 3.2);
      camera.lookAt(0, 1.15, 0);

      let renderer: import('three').WebGLRenderer;
      try {
        renderer = new THREE.WebGLRenderer({ canvas: canvasRef.current, alpha: true, antialias: true });
      } catch (err) {
        setError('无法创建 WebGL 上下文：' + (err as Error).message + '（远程桌面/无 GPU 环境可能不支持，请在桌面壳或本机浏览器打开）');
        return;
      }
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.setClearColor(0x000000, 0);

      const hemi = new THREE.HemisphereLight(0xffffff, 0x334455, 1.1);
      scene.add(hemi);
      const key = new THREE.DirectionalLight(0xffffff, 1.5);
      key.position.set(2, 3, 2);
      scene.add(key);
      const rim = new THREE.DirectionalLight(0x88aaff, 0.8);
      rim.position.set(-2, 2, -3);
      scene.add(rim);

      // 占位：没有模型时给一个“人形剪影”，让人知道舞台在工作
      const placeholder = new THREE.Group();
      const bodyMat = new THREE.MeshStandardMaterial({ color: 0x6f7280, roughness: 0.7, metalness: 0.05 });
      const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.28, 0.75, 6, 16), bodyMat);
      torso.position.y = 0.95;
      const head = new THREE.Mesh(new THREE.SphereGeometry(0.24, 24, 20), bodyMat);
      head.position.y = 1.62;
      placeholder.add(torso, head);
      scene.add(placeholder);

      threeRef.current = { THREE, scene, camera, renderer, placeholder, radians: 0 };
      setThreeReady(true);

      const resize = () => {
        const host = stageRef.current;
        if (!host || !renderer) return;
        const width = host.clientWidth || 480;
        const height = host.clientHeight || 720;
        renderer.setSize(width, height, false);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
      };
      resize();
      const observer = new ResizeObserver(resize);
      if (stageRef.current) observer.observe(stageRef.current);

      let last = performance.now();
      let frames = 0;
      let fpsAt = last;
      const animate = (now: number) => {
        raf = requestAnimationFrame(animate);
        const delta = Math.min(0.05, (now - last) / 1000);
        last = now;
        frames += 1;
        if (now - fpsAt > 1000) {
          setFps(Math.round((frames * 1000) / (now - fpsAt)));
          frames = 0;
          fpsAt = now;
        }
        const state = threeRef.current;
        const level = getTtsLevel();
        const talking = isTtsSpeaking() || level > 0.02;
        state.radians = (state.radians ?? 0) + delta;

        // 口型：有口型目标就按音量驱动，否则整体轻微起伏
        if (state.morphs?.length && state.mouthIdx !== undefined && state.mouthIdx >= 0) {
          const value = talking ? Math.min(1, 0.25 + level * 0.9) : 0.02;
          for (const handle of state.morphs) {
            if (handle.mesh.morphTargetInfluences && state.mouthIdx < handle.mesh.morphTargetInfluences.length) {
              handle.mesh.morphTargetInfluences[state.mouthIdx] = value;
            }
          }
        }
        // 眨眼：每 3–5 秒眨一次（约 0.12s）
        if (state.morphs?.length && state.blinkIdx !== undefined && state.blinkIdx >= 0) {
          const cycle = state.radians % 4.3;
          const blink = cycle > 4.0 ? Math.sin(((cycle - 4.0) / 0.3) * Math.PI) : 0;
          for (const handle of state.morphs) {
            if (handle.mesh.morphTargetInfluences && state.blinkIdx < handle.mesh.morphTargetInfluences.length) {
              handle.mesh.morphTargetInfluences[state.blinkIdx] = Math.max(0, blink);
            }
          }
        }
        // 表情：按当前情绪驱动对应 morph（说话时减弱，避免"边说话边咧嘴"）
        const moodInfo = moodRef.current;
        const exprKeys = moodInfo?.expressionHints ?? [];
        if (state.morphs?.length && exprKeys.length) {
          const target = moodInfo?.weight ?? 0;
          const eased = talking ? target * 0.45 : target;
          for (const handle of state.morphs) {
            const influences = handle.mesh.morphTargetInfluences;
            if (!influences) continue;
            const key = handle.keys.find((name) => exprKeys.some((hint) => name.toLowerCase() === hint.toLowerCase()));
            if (!key) continue;
            const index = handle.keys.indexOf(key);
            const current = influences[index] ?? 0;
            influences[index] = current + (eased - current) * Math.min(1, delta * 4);
          }
        }
        // 呼吸 + 轻微摆动
        const target = state.current ?? state.placeholder;
        if (target) {
          target.position.y = Math.sin(state.radians * 1.2) * (talking ? 0.012 : 0.008);
          target.rotation.y = Math.sin(state.radians * 0.35) * 0.06;
        }
        if (state.renderer && state.scene && state.camera) {
          state.renderer.render(state.scene, state.camera);
        }
      };
      raf = requestAnimationFrame(animate);

      return () => {
        observer.disconnect();
        cancelAnimationFrame(raf);
        renderer.dispose();
      };
    })();

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
    };
  }, []);

  /* ---- 加载模型 ---- */
  const loadModel = useCallback(
    async (name: string) => {
      const state = threeRef.current;
      const model = status?.models.find((item) => item.name === name);
      if (!state.THREE || !state.scene || !model) return;
      setLoading(true);
      setError('');
      try {
        const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
        const gltf = await new GLTFLoader().loadAsync(model.url);
        if (state.current) {
          state.scene.remove(state.current);
        }
        const root = gltf.scene;
        // 自动缩放到约 1.75 米高（大多数 VRM 已是米制，这里只是兜底）
        const box = new state.THREE.Box3().setFromObject(root);
        const height = box.max.y - box.min.y;
        if (height > 0.3 && (height < 1.2 || height > 2.4)) {
          const scale = 1.75 / height;
          root.scale.setScalar(scale);
        }
        const box2 = new state.THREE.Box3().setFromObject(root);
        root.position.y -= box2.min.y;
        state.scene.add(root);
        state.current = root;
        if (state.placeholder) state.placeholder.visible = false;

        // 收集 morph target（VRM: vrc.v_aa / 旧版: aa / A；眨眼 vrc.v_blink / blink）
        const morphs: MorphHandle[] = [];
        let mouthKey = '';
        let blinkKey = '';
        root.traverse((node) => {
          const mesh = node as import('three').Mesh;
          const dict = mesh.morphTargetDictionary;
          if (!dict) return;
          const keys = Object.keys(dict);
          if (!keys.length) return;
          if (!mouthKey) {
            const idx = pickMorph(keys, /^(vrc\.v_aa|aa|A|mouth_open|mouthOpen|Fcl_MTH_A)$/i);
            if (idx >= 0) mouthKey = keys[idx];
          }
          if (!blinkKey) {
            const idx = pickMorph(keys, /^(vrc\.v_blink|blink|Blink)$/i);
            if (idx >= 0) blinkKey = keys[idx];
          }
          morphs.push({ mesh, keys });
        });
        const mouthIdx = mouthKey ? pickMorph(morphs[0]?.keys ?? [], new RegExp(`^${mouthKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')) : -1;
        const blinkIdx = blinkKey ? pickMorph(morphs[0]?.keys ?? [], new RegExp(`^${blinkKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')) : -1;
        state.morphs = morphs;
        state.mouthIdx = mouthIdx;
        state.blinkIdx = blinkIdx;
        setMorphInfo({ mouth: mouthKey || '未找到', blink: blinkKey || '未找到', total: morphs.reduce((sum, item) => sum + item.keys.length, 0) });
        (window as unknown as { __starnestAvatar?: unknown }).__starnestAvatar = {
          loaded: true,
          name: model.name,
          meshes: (() => { let count = 0; root.traverse((node) => { if ((node as import('three').Mesh).isMesh) count += 1; }); return count; })(),
          morphTargets: morphs.reduce((sum, item) => sum + item.keys.length, 0),
          mouth: mouthKey || null,
          blink: blinkKey || null,
        };
        push('ok', `已加载 ${model.name}${mouthKey ? `（口型目标：${mouthKey}）` : '（该模型没有口型 morph，用整体起伏代替）'}`);
      } catch (err) {
        (window as unknown as { __starnestAvatar?: unknown }).__starnestAvatar = { loaded: false, name: model.name, error: (err as Error).message };
        setError(`加载失败：${(err as Error).message}`);
      } finally {
        setLoading(false);
      }
    },
    [push, status],
  );

  useEffect(() => {
    if (!selected) return;
    // 依赖 status：默认皮套可能在模型列表返回前就被选中，等列表到了要再加载一次
    if (!threeReady) return; // three 还没初始化好，等它就绪再来
    if (!status?.models.some((item) => item.name === selected)) return;
    void loadModel(selected);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, status, threeReady]);

  const upload = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setLoading(true);
    setError('');
    try {
      const form = new FormData();
      form.append('file', file);
      const res = await fetch('/api/avatar/upload', { method: 'POST', body: form });
      const data = (await res.json()) as { ok?: boolean; error?: string; name?: string };
      if (!res.ok || !data.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      push('ok', `已导入 ${data.name}`);
      await loadModels();
      setSelected(data.name ?? '');
    } catch (err) {
      setError(`导入失败：${(err as Error).message}`);
    } finally {
      setLoading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const importBuiltin = async (name: string) => {
    setLoading(true);
    try {
      const res = await post<{ name: string }>('/api/avatar/builtin/import', { name });
      push('ok', `已导入内置示例皮套：${res.name}`);
      await loadModels();
      setSelected(res.name);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const inspectModel = async () => {
    if (!selected) return;
    setInspecting(true);
    try {
      const data = await get<VrmInspect>(`/api/avatar/inspect/${encodeURIComponent(selected)}`);
      setInspect(data);
      if (!data.ok) setError(data.error ?? '自检失败');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setInspecting(false);
    }
  };

  const setAsDefault = async () => {
    if (!selected) return;
    try {
      await put('/api/avatar/default', { name: selected });
      setDefaultName(selected);
      push('ok', '已设为默认皮套：打开虚拟形象窗口会自动加载它');
    } catch (err) {
      push('err', (err as Error).message);
    }
  };

  const removeModel = async () => {
    if (!selected) return;
    try {
      await del(`/api/avatar/${encodeURIComponent(selected)}`);
      push('info', '模型已删除');
      setSelected('');
      await loadModels();
    } catch (err) {
      push('err', (err as Error).message);
    }
  };

  const setMoodByUser = async (value: string | null) => {
    try {
      const res = await put<{ mood: MoodResult; override: string | null }>('/api/avatar/mood', { mood: value });
      setMood(res.mood);
      setMoodOverride(res.override ?? null);
      moodRef.current = res.mood;
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const models = useMemo(() => status?.models ?? [], [status]);

  return (
    <div className={`page avatar-page ${transparent ? 'avatar-page--transparent' : ''}`}>
      {transparent ? null : (
        <header className="row between wrap" style={{ alignItems: 'flex-end' }}>
          <div>
            <h1 style={{ fontSize: 22, fontWeight: 600, letterSpacing: '-0.02em' }}>虚拟形象（皮套）</h1>
            <div className="tiny muted" style={{ marginTop: 2 }}>
              VRM / GLB 加载 · 透明背景 · 语音驱动口型 · 可被 OBS 窗口捕获
            </div>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <Chip tone={speaking ? 'ok' : 'default'}>{speaking ? '正在说话' : '待机'}</Chip>
            <Chip>{fps} FPS</Chip>
          </div>
        </header>
      )}

      <div className="avatar-layout">
        <div className="avatar-stage" ref={stageRef}>
          <canvas ref={canvasRef} className="avatar-canvas" />
          {!models.length && !loading ? (
            <div className="avatar-stage-hint">
              <div>还没有皮套模型</div>
              <div className="tiny muted">
                把 .vrm / .glb 放进 <code>{status?.dir ?? 'data/avatars'}</code>，或用右侧「导入模型」
              </div>
              <div className="tiny muted">当前显示的是人形占位，用来确认舞台在正常渲染</div>
            </div>
          ) : null}
        </div>

        <div className="avatar-side">
          <Card title={<><Icon name="heart" size={14} /> 模型</>}>
            {models.length ? (
              <div className="avatar-models">
                {models.map((model) => (
                  <button
                    key={model.name}
                    type="button"
                    className={`avatar-model ${selected === model.name ? 'active' : ''}`}
                    onClick={() => setSelected(model.name)}
                  >
                    <span className="avatar-model-name">{model.name}</span>
                    <span className="tiny muted">
                      {model.kind.toUpperCase()} · {fmtSize(model.sizeBytes)}
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <Empty title="暂无模型" description="导入 .vrm 或 .glb 后即可在这里切换" />
            )}
            {builtinAvatars.length ? (
              <div className="avatar-builtin">
                <div className="tiny muted">内置示例（CC0，可一键导入）</div>
                {builtinAvatars.map((item) => (
                  <div key={item.name} className="row" style={{ gap: 6, alignItems: 'center' }}>
                    <span className="tiny">{item.name}</span>
                    {item.imported ? (
                      <Chip tone="ok">已导入</Chip>
                    ) : (
                      <Button size="sm" variant="ghost" icon="download" loading={loading} onClick={() => void importBuiltin(item.name)}>
                        一键导入
                      </Button>
                    )}
                  </div>
                ))}
                <div className="tiny muted">带 aa / vrc.v_blink / Fcl_ALL_Joy，用来直接看口型与表情效果</div>
              </div>
            ) : null}
            <div className="row" style={{ gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
              <input
                ref={fileRef}
                type="file"
                accept=".vrm,.glb,.gltf"
                style={{ display: 'none' }}
                onChange={(event) => void upload(event.target.files)}
              />
              <Button size="sm" icon="upload" loading={loading} onClick={() => fileRef.current?.click()}>
                导入模型
              </Button>
              {selected ? (
                <>
                  <Button size="sm" variant="ghost" icon="eye" loading={inspecting} onClick={() => void inspectModel()}>
                    自检
                  </Button>
                  <Button
                    size="sm"
                    variant={defaultName === selected ? 'primary' : 'ghost'}
                    icon="heart"
                    onClick={() => void setAsDefault()}
                  >
                    {defaultName === selected ? '默认皮套' : '设为默认'}
                  </Button>
                  <Button size="sm" variant="ghost" icon="trash" onClick={() => void removeModel()}>
                    删除
                  </Button>
                </>
              ) : null}
            </div>
            {error ? <div className="tiny print-error-like">{error}</div> : null}
            {inspect ? (
              <div className="avatar-inspect">
                <div className="tiny">
                  <strong>{inspect.name}</strong>
                  <span className="tiny muted">
                    {' '}
                    · {inspect.vrmVersion ? `VRM ${inspect.vrmVersion}` : '普通 GLB'} · 骨骼 {inspect.boneCount} 根 · 节点{' '}
                    {inspect.nodes} · 网格 {inspect.meshes}
                  </span>
                </div>
                {inspect.bbox ? (
                  <div className="tiny muted">
                    身高 {inspect.bbox.height}m × 宽 {inspect.bbox.width}m × 厚 {inspect.bbox.depth}m
                  </div>
                ) : null}
                <div className="tiny muted">
                  口型目标：{inspect.guesses.mouth.join(' / ') || '未找到'} ｜ 眨眼目标：{inspect.guesses.blink.join(' / ') || '未找到'}
                </div>
                <div className="tiny muted">表情目标：{inspect.guesses.expressions.slice(0, 8).join(' / ') || '未找到'}</div>
                <div className="tiny muted">morph 总数：{inspect.morphTargets.length}</div>
                {inspect.warnings.map((warning) => (
                  <div key={warning} className="tiny avatar-inspect-warn">
                    · {warning}
                  </div>
                ))}
              </div>
            ) : null}
          </Card>

          <Card
            title={<><Icon name="spark" size={14} /> 情绪与口型</>}
            extra={
              mood ? (
                <div className="row" style={{ gap: 6, alignItems: 'center' }}>
                  <span className={`avatar-mood avatar-mood--${mood.mood}`}>{mood.label}</span>
                  <select
                    className="input avatar-mood-select"
                    value={moodOverride ?? 'auto'}
                    onChange={(event) => void setMoodByUser(event.target.value === 'auto' ? null : event.target.value)}
                    title={mood.reason}
                  >
                    <option value="auto">自动（按记忆/时间）</option>
                    {moodOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null
            }
          >
            {mood ? (
              <div className="avatar-mood-reason">
                <div className="tiny">
                  当前情绪：<strong>{mood.label}</strong>
                  {mood.manual ? <span className="tiny muted">（手动指定）</span> : null}
                </div>
                <div className="tiny muted">因为：{mood.reason}</div>
                {mood.evidence.length ? (
                  <div className="tiny muted">依据：{mood.evidence.map((item) => item.summary).join(' ｜ ')}</div>
                ) : null}
                <div className="tiny muted">表情目标候选：{mood.expressionHints.join(' / ')}</div>
              </div>
            ) : null}
            <div className="tiny muted">
              {morphInfo
                ? `口型目标：${morphInfo.mouth} ｜ 眨眼目标：${morphInfo.blink} ｜ morph 总数：${morphInfo.total}`
                : '加载模型后会读取它的 morph target（VRM 一般是 vrc.v_aa / vrc.v_blink）'}
            </div>
            <ul className="tiny muted avatar-notes">
              <li>口型由 TTS 播放音量驱动（说话时嘴动，静音时闭合）</li>
              <li>眨眼每 4 秒一次，待机有呼吸起伏与轻微摆动</li>
              <li>透明背景：在桌面壳里用「虚拟形象窗口」打开，OBS 用「窗口捕获」即可</li>
            </ul>
          </Card>

          <Card title={<><Icon name="eye" size={14} /> 直播用法</>}>
            <ol className="tiny muted avatar-notes">
              <li>桌面壳托盘 →「虚拟形象窗口」（透明置顶）</li>
              <li>OBS 添加「窗口捕获」→ 选 StarNest 虚拟形象窗口</li>
              <li>在对话/桌宠里触发朗读 → 皮套嘴型同步</li>
            </ol>
            <Field label="说明">
              <div className="tiny muted">
                Live2D 暂未接入：Cubism SDK 有单独商业许可，需先确认授权（{status?.live2d.reason ?? '待确认'}）。
                当前用 VRM（three 加载，许可干净）。
              </div>
            </Field>
          </Card>
        </div>
      </div>

      <Avatar2DPanel />

      <AvatarMarket />
    </div>
  );
}
