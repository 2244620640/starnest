import { useMemo, useState } from 'react';
import { get, post, put } from '../lib/api.ts';
import { Button, Card, Chip, Empty, Field, useAsync, useToast } from './ui.tsx';
import { Icon } from './icons.tsx';

/**
 * 3D 打印面板（挂在「建模」页）
 *
 * 链路：CAD/Blender → STL → 切片 → gcode
 * 设计原则：**没装软件也要说清楚缺什么**（带安装地址），绝不假装成功。
 */

interface SlicerInfo {
  id: string;
  name: string;
  available: boolean;
  exe?: string;
  version?: string;
  installUrl: string;
  license: string;
  cliOk: boolean;
  needsProfile: boolean;
  note?: string;
}

interface CadInfo {
  id: string;
  name: string;
  available: boolean;
  exe?: string;
  version?: string;
  license: string;
  homepage: string;
  inputExtensions: string[];
  note?: string;
}

interface PrintFile {
  name: string;
  kind: 'stl' | 'gcode';
  sizeBytes: number;
  modifiedAt: number;
}

interface PrintStatus {
  slicers: SlicerInfo[];
  profiles: Array<{ id: string; name: string; layerHeight: number; description: string }>;
  cad: CadInfo[];
  blender: { ready: boolean; path?: string; version?: string; state: string };
  files: PrintFile[];
  printDir: string;
  summary: string;
  installHints: Array<{ name: string; url: string; note?: string }>;
}

function fmtSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${bytes}B`;
}

export function PrintPanel() {
  const { push } = useToast();
  const status = useAsync(() => get<PrintStatus>('/api/print/status'), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [stlInput, setStlInput] = useState('');
  const [slicerId, setSlicerId] = useState('orca');
  const [profileId, setProfileId] = useState('standard');
  const [lastGcode, setLastGcode] = useState<{ name: string; url: string; estimate?: Record<string, unknown> } | null>(null);
  const [lastError, setLastError] = useState<{ message: string; url?: string } | null>(null);
  const [cadId, setCadId] = useState('solidworks');
  const [cadInput, setCadInput] = useState('');
  const [manualPath, setManualPath] = useState('');

  const files = status.data?.files ?? [];
  const stlFiles = useMemo(() => files.filter((file) => file.kind === 'stl'), [files]);
  const availableSlicers = useMemo(() => (status.data?.slicers ?? []).filter((slicer) => slicer.available && slicer.cliOk), [status.data]);

  const refresh = () => void status.reload();

  const demoStl = async () => {
    setBusy('demo');
    setLastError(null);
    try {
      const res = await post<{ stlName: string; sizeBytes: number; tookMs: number }>('/api/print/export-stl', { demo: true });
      push('ok', `已生成演示 STL：${res.stlName}（${fmtSize(res.sizeBytes)}，${Math.round(res.tookMs)}ms）`);
      setStlInput(res.stlName);
      refresh();
    } catch (err) {
      const message = (err as Error).message;
      setLastError({ message });
      push('err', `生成失败：${message}`);
    } finally {
      setBusy(null);
    }
  };

  const slice = async () => {
    const input = stlInput.trim() || stlFiles[0]?.name || '';
    if (!input) {
      push('err', '先选一个 STL（或点「生成演示 STL」）');
      return;
    }
    setBusy('slice');
    setLastError(null);
    setLastGcode(null);
    try {
      const res = await post<{ gcodeName: string; gcodeUrl: string; estimate?: Record<string, unknown>; tookMs: number }>(
        '/api/print/slice',
        { input, slicerId, profileId },
      );
      setLastGcode({ name: res.gcodeName, url: res.gcodeUrl, estimate: res.estimate });
      push('ok', `切片完成：${res.gcodeName}（${Math.round(res.tookMs / 1000)}s）`);
      refresh();
    } catch (err) {
      const message = (err as Error).message;
      const url = (err as Error & { installUrl?: string }).installUrl;
      setLastError({ message, url });
      push('err', message.slice(0, 120));
    } finally {
      setBusy(null);
    }
  };

  const cadExport = async () => {
    const input = cadInput.trim();
    if (!input) {
      push('err', '先填写 CAD 文件路径（.SLDPRT / .SLDASM / .step）');
      return;
    }
    setBusy('cad');
    setLastError(null);
    try {
      const res = await post<{ stlName: string; sizeBytes: number; tookMs: number; cad: string }>('/api/print/cad/export', {
        cadId,
        input,
      });
      push('ok', `${res.cad} 已导出：${res.stlName}（${fmtSize(res.sizeBytes)}）`);
      setStlInput(res.stlName);
      refresh();
    } catch (err) {
      setLastError({ message: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const bindSlicerPath = async () => {
    const exePath = manualPath.trim();
    if (!exePath) {
      push('err', '先填写切片器 exe 的完整路径');
      return;
    }
    setBusy('bind');
    try {
      await put('/api/print/slicer-path', { slicerId, exePath });
      push('ok', '已临时指定（本次运行有效）');
      setManualPath('');
      refresh();
    } catch (err) {
      push('err', (err as Error).message.slice(0, 160));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card
      title={<><Icon name="cube" size={15} /> 3D 打印（CAD → STL → 切片）</>}
      extra={
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <Chip tone={status.data?.blender.ready ? 'ok' : 'warn'}>
            Blender {status.data?.blender.ready ? `ready ${status.data?.blender.version ?? ''}` : '未就绪'}
          </Chip>
          <Chip tone={availableSlicers.length ? 'ok' : 'warn'}>
            切片器 {availableSlicers.length}/{status.data?.slicers.length ?? 0} 可用
          </Chip>
          <Button size="sm" variant="ghost" icon="refresh" loading={status.loading} onClick={refresh}>
            重新检测
          </Button>
        </div>
      }
    >
      <div className="print-panel">
        {/* 环境 */}
        <div className="print-row">
          <div className="print-block">
            <div className="tiny muted">切片器（STL → gcode）</div>
            {(status.data?.slicers ?? []).map((slicer) => (
              <div key={slicer.id} className="print-item">
                <span className={`print-dot ${slicer.available ? 'on' : ''}`} />
                <span className="print-name">{slicer.name}</span>
                {slicer.available ? (
                  <Chip tone="ok">{slicer.version ? `v${slicer.version}` : '可用'}</Chip>
                ) : (
                  <a className="tiny print-link" href={slicer.installUrl} target="_blank" rel="noreferrer">
                    去安装
                  </a>
                )}
                <span className="tiny muted print-note">{slicer.note?.slice(0, 46)}</span>
              </div>
            ))}
          </div>
          <div className="print-block">
            <div className="tiny muted">CAD（导出 STL）</div>
            {(status.data?.cad ?? []).map((cad) => (
              <div key={cad.id} className="print-item">
                <span className={`print-dot ${cad.available ? 'on' : ''}`} />
                <span className="print-name">{cad.name}</span>
                {cad.available ? <Chip tone="ok">{cad.version ?? '可用'}</Chip> : <span className="tiny muted">{cad.license}</span>}
                <span className="tiny muted print-note">{cad.inputExtensions.join(' ')}</span>
              </div>
            ))}
            <div className="print-cad-row">
              <select className="input" value={cadId} onChange={(event) => setCadId(event.target.value)}>
                {(status.data?.cad ?? []).map((cad) => (
                  <option key={cad.id} value={cad.id}>
                    {cad.name}
                  </option>
                ))}
              </select>
              <input
                className="input"
                placeholder="CAD 文件完整路径，如 D:\part.SLDPRT"
                value={cadInput}
                onChange={(event) => setCadInput(event.target.value)}
              />
              <Button size="sm" icon="cube" loading={busy === 'cad'} onClick={() => void cadExport()}>
                导出 STL
              </Button>
            </div>
          </div>
        </div>

        {/* 生成 STL / 文件 */}
        <div className="print-row">
          <div className="print-block">
            <div className="tiny muted">第一步：得到 STL</div>
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              <Button size="sm" icon="play" loading={busy === 'demo'} onClick={() => void demoStl()}>
                用 Blender 生成演示 STL
              </Button>
              <span className="tiny muted">（20mm 立方体，用于自检链路）</span>
            </div>
            <div className="print-files">
              {stlFiles.length ? (
                stlFiles.map((file) => (
                  <button
                    key={file.name}
                    type="button"
                    className={`print-file ${stlInput === file.name ? 'active' : ''}`}
                    onClick={() => setStlInput(file.name)}
                  >
                    {file.name} · {fmtSize(file.sizeBytes)}
                  </button>
                ))
              ) : (
                <span className="tiny muted">还没有 STL：用上面按钮生成，或从 CAD 导出</span>
              )}
            </div>
          </div>

          <div className="print-block">
            <div className="tiny muted">第二步：切片</div>
            <div className="print-slice-row">
              <select className="input" value={slicerId} onChange={(event) => setSlicerId(event.target.value)}>
                {(status.data?.slicers ?? []).map((slicer) => (
                  <option key={slicer.id} value={slicer.id}>
                    {slicer.name}
                    {slicer.available ? '' : '（未装）'}
                  </option>
                ))}
              </select>
              <select className="input" value={profileId} onChange={(event) => setProfileId(event.target.value)}>
                {(status.data?.profiles ?? []).map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name}（{profile.layerHeight}mm）
                  </option>
                ))}
              </select>
              <Button size="sm" variant="primary" icon="play" loading={busy === 'slice'} onClick={() => void slice()}>
                开始切片
              </Button>
            </div>
            {lastGcode ? (
              <div className="print-result ok">
                <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  <Chip tone="ok">切片成功</Chip>
                  <a className="tiny print-link" href={lastGcode.url} target="_blank" rel="noreferrer">
                    下载 {lastGcode.name}
                  </a>
                </div>
                {lastGcode.estimate ? (
                  <div className="tiny muted">
                    {[
                      lastGcode.estimate.filamentMeters ? `${lastGcode.estimate.filamentMeters}m 耗材` : '',
                      lastGcode.estimate.filamentGrams ? `${lastGcode.estimate.filamentGrams}g` : '',
                      lastGcode.estimate.timeText ? `预计 ${lastGcode.estimate.timeText}` : '',
                      lastGcode.estimate.layers ? `${lastGcode.estimate.layers} 层` : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                ) : null}
              </div>
            ) : null}
            {lastError ? (
              <div className="print-result err">
                <div className="tiny">{lastError.message}</div>
                {lastError.url ? (
                  <a className="tiny print-link" href={lastError.url} target="_blank" rel="noreferrer">
                    安装地址
                  </a>
                ) : null}
              </div>
            ) : null}
            {!availableSlicers.length ? (
              <Field label="或手动指定切片器路径" hint="例如 C:\Program Files\OrcaSlicer\orca-slicer.exe（本次运行有效）">
                <div className="row" style={{ gap: 6 }}>
                  <input
                    className="input"
                    placeholder="切片器 exe 完整路径"
                    value={manualPath}
                    onChange={(event) => setManualPath(event.target.value)}
                  />
                  <Button size="sm" loading={busy === 'bind'} onClick={() => void bindSlicerPath()}>
                    指定
                  </Button>
                </div>
              </Field>
            ) : null}
          </div>
        </div>

        {/* gcode 列表 */}
        {files.some((file) => file.kind === 'gcode') ? (
          <div className="print-block">
            <div className="tiny muted">已生成的 gcode</div>
            <div className="print-files">
              {files
                .filter((file) => file.kind === 'gcode')
                .map((file) => (
                  <a key={file.name} className="print-file" href={`/api/print/file/${encodeURIComponent(file.name)}`} target="_blank" rel="noreferrer">
                    {file.name} · {fmtSize(file.sizeBytes)}
                  </a>
                ))}
            </div>
          </div>
        ) : null}

        {status.data ? <div className="tiny muted print-dir">产物目录：{status.data.printDir}</div> : null}
        {!status.data && !status.loading ? <Empty title="打印环境读取失败" description="检查后端是否在运行" /> : null}
      </div>
    </Card>
  );
}
