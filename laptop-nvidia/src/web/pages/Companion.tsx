import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '../styles/companion.css';
import { get, patch, post } from '../lib/api.ts';
import { Button, Card, Chip, Empty, useToast } from '../components/ui.tsx';
import { useApp } from '../lib/appContext.tsx';
import { resolvePetDisplayName } from '../lib/petName.ts';

/**
 * 智能陪伴 —— 让 AI 看得见屏幕、说得出建议、下得了手（但不碰主人的鼠标键盘）。
 *
 * 三段：
 * 1) 看屏幕：读前台窗口 + 截图（只读，走独立输入 sidecar）
 * 2) 给建议：截图交给当前模型，产出「在做什么 + 一句建议」
 * 3) 代操作：选定目标窗口 hwnd 后，AI 只用 UIA / 窗口消息操作那个窗口
 *
 * 安全：真实鼠标/焦点永不被占用；主人随时 Ctrl+Alt+Q 暂停。
 */

interface InputSettings {
  enabled: boolean;
  cursorMode: 'companion' | 'clean';
  cursorHoldMs: number;
  cursorSize: number;
}

interface InputStatus {
  available: boolean;
  reason: string;
  running: boolean;
  lastError: string;
  settings: InputSettings;
  hotkey: string;
}

interface WindowInfo {
  hwnd: number;
  title: string;
  process?: string;
  foreground?: boolean;
  rect?: { x: number; y: number; w: number; h: number };
}

interface Advice {
  ok: boolean;
  window?: string;
  shot?: string;
  observation?: string;
  advice?: string;
  speaker?: string;
  model?: string;
  vision?: boolean;
  costMs?: number;
  error?: string;
}

const ACTIONS: Array<{ id: string; label: string; needsHwnd: boolean; hint: string }> = [
  { id: 'status', label: '看状态', needsHwnd: false, hint: '是否暂停、前台窗口、AI 光标位置' },
  { id: 'windows', label: '列窗口', needsHwnd: false, hint: '列出可见窗口与 hwnd' },
  { id: 'capture', label: '截图', needsHwnd: false, hint: '截当前前台窗口' },
  { id: 'click', label: '点击', needsHwnd: true, hint: '向目标窗口投递点击' },
  { id: 'type', label: '输入', needsHwnd: true, hint: '向目标窗口写入文字' },
  { id: 'key', label: '按键', needsHwnd: true, hint: '如 ctrl+c / enter' },
  { id: 'scroll', label: '滚动', needsHwnd: true, hint: '向目标窗口投递滚轮' },
  { id: 'drag', label: '拖拽', needsHwnd: true, hint: '向目标窗口投递拖拽' },
  { id: 'move', label: 'AI 光标', needsHwnd: false, hint: '只移动 AI 光标，真实光标不动' },
  { id: 'pause', label: '暂停', needsHwnd: false, hint: '暂停后 AI 不再动手' },
  { id: 'resume', label: '恢复', needsHwnd: false, hint: '恢复 AI 操作' },
];

export default function CompanionPage(_props: { params: URLSearchParams }) {
  const toast = useToast();
  const { settings, models } = useApp();
  const [status, setStatus] = useState<InputStatus | null>(null);
  const [windows, setWindows] = useState<WindowInfo[]>([]);
  const [target, setTarget] = useState<WindowInfo | null>(null);
  const [advice, setAdvice] = useState<Advice | null>(null);
  const [busy, setBusy] = useState('');
  const [log, setLog] = useState<Array<{ at: number; text: string; ok: boolean }>>([]);
  const [action, setAction] = useState('status');
  const [text, setText] = useState('');
  const [keys, setKeys] = useState('ctrl+c');
  const [point, setPoint] = useState({ x: 100, y: 100, toX: 300, toY: 300 });
  const [delta, setDelta] = useState(-120);
  const pollTimer = useRef<number | null>(null);

  const petName = useMemo(
    () => resolvePetDisplayName(settings, models, settings.petRoommateId || 'shenxue'),
    [settings, models],
  );

  const pushLog = useCallback((textLine: string, ok: boolean) => {
    setLog((prev) => [{ at: Date.now(), text: textLine, ok }, ...prev].slice(0, 30));
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const data = await get<InputStatus>('/api/companion/input');
      setStatus(data);
      return data;
    } catch (error) {
      pushLog(error instanceof Error ? error.message : '读取状态失败', false);
      return null;
    }
  }, [pushLog]);

  const loadWindows = useCallback(async () => {
    setBusy('windows');
    try {
      const data = await get<{ ok: boolean; windows: WindowInfo[] }>('/api/companion/input/windows');
      setWindows(data.windows ?? []);
      if (!target) {
        const fg = (data.windows ?? []).find((w) => w.foreground);
        if (fg) setTarget(fg);
      }
      pushLog(`读到 ${(data.windows ?? []).length} 个窗口`, true);
    } catch (error) {
      pushLog(error instanceof Error ? error.message : '读取窗口失败', false);
    } finally {
      setBusy('');
    }
  }, [pushLog, target]);

  useEffect(() => {
    void refreshStatus();
    return () => {
      if (pollTimer.current) window.clearInterval(pollTimer.current);
    };
  }, [refreshStatus]);

  // 开启后每 8 秒刷新一次状态，让「是否暂停 / 前台窗口」保持真实
  useEffect(() => {
    if (pollTimer.current) {
      window.clearInterval(pollTimer.current);
      pollTimer.current = null;
    }
    if (status?.settings.enabled) {
      pollTimer.current = window.setInterval(() => void refreshStatus(), 8000);
    }
    return () => {
      if (pollTimer.current) window.clearInterval(pollTimer.current);
    };
  }, [status?.settings.enabled, refreshStatus]);

  const toggleEnabled = async (enabled: boolean) => {
    setBusy('toggle');
    try {
      const data = await patch<{ ok: boolean; settings: InputSettings; running: boolean }>(
        '/api/companion/input',
        { enabled },
      );
      setStatus((prev) => (prev ? { ...prev, settings: data.settings, running: data.running } : prev));
      pushLog(enabled ? '独立输入已开启（真实鼠标/焦点不受影响）' : '独立输入已关闭', true);
      if (enabled) await loadWindows();
    } catch (error) {
      pushLog(error instanceof Error ? error.message : '切换失败', false);
    } finally {
      setBusy('');
    }
  };

  const saveCursor = async (patchBody: Partial<InputSettings>) => {
    setBusy('cursor');
    try {
      const data = await patch<{ ok: boolean; settings: InputSettings }>('/api/companion/input', patchBody);
      setStatus((prev) => (prev ? { ...prev, settings: data.settings } : prev));
    } catch (error) {
      pushLog(error instanceof Error ? error.message : '保存失败', false);
    } finally {
      setBusy('');
    }
  };

  const runAction = async () => {
    const meta = ACTIONS.find((a) => a.id === action);
    if (!meta) return;
    if (meta.needsHwnd && !target) {
      toast.push('info', '先选一个目标窗口');
      return;
    }
    setBusy('action');
    try {
      const body: Record<string, unknown> = { action, mode: 'auto' };
      if (target && meta.needsHwnd) body.hwnd = target.hwnd;
      if (action === 'type') {
        body.text = text;
        body.x = point.x;
        body.y = point.y;
      }
      if (action === 'key') body.keys = keys;
      if (action === 'click') {
        body.x = point.x;
        body.y = point.y;
      }
      if (action === 'scroll') {
        body.x = point.x;
        body.y = point.y;
        body.delta = delta;
      }
      if (action === 'drag') {
        body.x = point.x;
        body.y = point.y;
        body.toX = point.toX;
        body.toY = point.toY;
      }
      if (action === 'move') {
        body.x = point.x;
        body.y = point.y;
      }
      const data = await post<{ ok: boolean; action: string; text: string; shot?: string }>(
        '/api/companion/input/action',
        body,
      );
      pushLog(data.text, data.ok);
      if (data.shot) setAdvice((prev) => ({ ...(prev ?? { ok: true }), shot: data.shot }));
      await refreshStatus();
    } catch (error) {
      pushLog(error instanceof Error ? error.message : '动作失败', false);
    } finally {
      setBusy('');
    }
  };

  const observe = async () => {
    setBusy('observe');
    try {
      const data = await post<Advice>('/api/companion/observe', { useModel: true, speaker: petName });
      setAdvice(data);
      if (data.error) pushLog(data.error, false);
      else pushLog('已生成一条陪伴建议', true);
    } catch (error) {
      pushLog(error instanceof Error ? error.message : '生成建议失败', false);
    } finally {
      setBusy('');
    }
  };

  const enabled = status?.settings.enabled ?? false;
  const available = status?.available ?? false;

  return (
    <div className="companion-page">
      <header className="companion-head">
        <div>
          <h1>智能陪伴</h1>
          <p className="muted">
            看得见你的屏幕，说得出建议，也能替你动手——但永远不碰你那只鼠标、不抢你的键盘焦点。
          </p>
        </div>
        <div className="companion-head-actions">
          <Chip tone={available ? (enabled ? 'ok' : 'warn') : 'err'}>
            {available ? (enabled ? '独立输入：已开启' : '独立输入：已关闭') : '当前环境不支持'}
          </Chip>
          <Button
            variant={enabled ? 'ghost' : 'primary'}
            loading={busy === 'toggle'}
            onClick={() => void toggleEnabled(!enabled)}
          >
            {enabled ? '关闭独立输入' : '开启独立输入'}
          </Button>
        </div>
      </header>

      {!available ? (
        <Card>
          <Empty
            title="当前环境不支持独立输入"
            description={status?.reason || '独立输入依赖 Windows 自带的 PowerShell 与 UIA 能力。'}
          />
        </Card>
      ) : null}

      <div className="companion-grid">
        <Card title="它在看什么" extra={<span className="muted tiny">只读 · 前台窗口与截图，不动你的鼠标键盘</span>}>
          <div className="companion-readout">
            <div className="companion-kv">
              <span className="muted">前台窗口</span>
              <strong>{advice?.window || status?.settings.enabled ? advice?.window || '点「看一眼」获取' : '未开启'}</strong>
            </div>
            <div className="companion-kv">
              <span className="muted">说话人</span>
              <strong>{advice?.speaker || petName}</strong>
            </div>
            <div className="companion-kv">
              <span className="muted">暂停热键</span>
              <strong>{status?.hotkey || 'Ctrl+Alt+Q'}</strong>
            </div>
          </div>
          <div className="companion-actions">
            <Button variant="primary" loading={busy === 'observe'} disabled={!enabled} onClick={() => void observe()}>
              看一眼，给条建议
            </Button>
            <Button variant="ghost" disabled={!enabled} onClick={() => void loadWindows()} loading={busy === 'windows'}>
              刷新窗口列表
            </Button>
            <Button variant="ghost" onClick={() => void refreshStatus()} loading={busy === 'refresh'}>
              刷新状态
            </Button>
          </div>
          {advice?.shot ? (
            <figure className="companion-shot">
              <img src={advice.shot} alt="当前屏幕截图" loading="lazy" />
              <figcaption className="tiny muted">截图只保存在本机，不会自动上传</figcaption>
            </figure>
          ) : null}
          {advice?.observation ? (
            <div className="companion-advice">
              <p>{advice.observation}</p>
              {advice.advice ? <p className="companion-advice-line">{advice.advice}</p> : null}
              <span className="tiny muted">
                {advice.vision ? '已看截图 · ' : '仅凭窗口标题 · '}
                {advice.model ? `由 ${advice.model} 生成 · ` : ''}
                {advice.costMs ? `${advice.costMs}ms` : ''}
              </span>
            </div>
          ) : null}
        </Card>

        <Card title="让它替你动手" extra={<span className="muted tiny">界面自动化 / 窗口消息 · 目标窗口之外一律不碰</span>}>
          <div className="companion-field">
            <label className="muted tiny">目标窗口</label>
            <select
              className="input"
              value={target?.hwnd ?? ''}
              onChange={(event) => {
                const hwnd = Number(event.target.value);
                setTarget(windows.find((w) => w.hwnd === hwnd) ?? null);
              }}
            >
              <option value="">未选择</option>
              {windows.map((w) => (
                <option key={w.hwnd} value={w.hwnd}>
                  {w.foreground ? '★ ' : ''}
                  {w.title || `hwnd ${w.hwnd}`}
                  {w.process ? ` · ${w.process}` : ''}
                </option>
              ))}
            </select>
          </div>

          <div className="companion-field">
            <label className="muted tiny">动作</label>
            <div className="companion-action-grid">
              {ACTIONS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`companion-action ${action === item.id ? 'active' : ''}`}
                  onClick={() => setAction(item.id)}
                  title={item.hint}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          {['click', 'type', 'scroll', 'drag', 'move'].includes(action) ? (
            <div className="companion-field-row">
              <label className="companion-field">
                <span className="muted tiny">x</span>
                <input
                  className="input"
                  type="number"
                  value={point.x}
                  onChange={(e) => setPoint((p) => ({ ...p, x: Number(e.target.value) }))}
                />
              </label>
              <label className="companion-field">
                <span className="muted tiny">y</span>
                <input
                  className="input"
                  type="number"
                  value={point.y}
                  onChange={(e) => setPoint((p) => ({ ...p, y: Number(e.target.value) }))}
                />
              </label>
              {action === 'drag' ? (
                <>
                  <label className="companion-field">
                    <span className="muted tiny">到 x</span>
                    <input
                      className="input"
                      type="number"
                      value={point.toX}
                      onChange={(e) => setPoint((p) => ({ ...p, toX: Number(e.target.value) }))}
                    />
                  </label>
                  <label className="companion-field">
                    <span className="muted tiny">到 y</span>
                    <input
                      className="input"
                      type="number"
                      value={point.toY}
                      onChange={(e) => setPoint((p) => ({ ...p, toY: Number(e.target.value) }))}
                    />
                  </label>
                </>
              ) : null}
            </div>
          ) : null}

          {action === 'type' ? (
            <label className="companion-field">
              <span className="muted tiny">要输入的文字</span>
              <textarea className="input" rows={3} value={text} onChange={(e) => setText(e.target.value)} />
            </label>
          ) : null}

          {action === 'key' ? (
            <label className="companion-field">
              <span className="muted tiny">组合键</span>
              <input className="input" value={keys} onChange={(e) => setKeys(e.target.value)} placeholder="ctrl+c" />
            </label>
          ) : null}

          {action === 'scroll' ? (
            <label className="companion-field">
              <span className="muted tiny">滚轮量（正数向上）</span>
              <input
                className="input"
                type="number"
                value={delta}
                onChange={(e) => setDelta(Number(e.target.value))}
              />
            </label>
          ) : null}

          <div className="companion-actions">
            <Button variant="primary" loading={busy === 'action'} disabled={!enabled} onClick={() => void runAction()}>
              执行
            </Button>
            <Button
              variant="ghost"
              disabled={!enabled}
              onClick={() => {
                setAction('pause');
                void post('/api/companion/input/action', { action: 'pause' })
                  .then(() => {
                    pushLog('已暂停，AI 不再动手', true);
                    void refreshStatus();
                  })
                  .catch((error: unknown) => pushLog(error instanceof Error ? error.message : '暂停失败', false));
              }}
            >
              立刻暂停
            </Button>
          </div>

          <div className="companion-cursor">
            <span className="muted tiny">AI 光标</span>
            <div className="companion-seg">
              {(['companion', 'clean'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={status?.settings.cursorMode === mode ? 'active' : ''}
                  onClick={() => void saveCursor({ cursorMode: mode })}
                >
                  {mode === 'companion' ? '陪伴（常显）' : '整洁（自动收起）'}
                </button>
              ))}
            </div>
            <label className="companion-range">
              <span className="tiny muted">{status?.settings.cursorSize ?? 64}px</span>
              <input
                type="range"
                min={24}
                max={192}
                step={4}
                value={status?.settings.cursorSize ?? 64}
                onChange={(e) => void saveCursor({ cursorSize: Number(e.target.value) })}
              />
            </label>
          </div>
        </Card>
      </div>

      <Card title="动作记录" extra={<span className="muted tiny">最近 30 条 · 全部为本机操作</span>}>
        {log.length ? (
          <ul className="companion-log">
            {log.map((item, index) => (
              <li key={`${item.at}-${index}`} className={item.ok ? 'ok' : 'fail'}>
                <span className="tiny muted">{new Date(item.at).toLocaleTimeString('zh-CN')}</span>
                <span>{item.text}</span>
              </li>
            ))}
          </ul>
        ) : (
          <Empty title="还没有动作" description="开启独立输入后，点「看一眼」或选一个动作试试。" />
        )}
      </Card>

      {status?.lastError ? <p className="tiny muted">最近错误：{status.lastError}</p> : null}
    </div>
  );
}