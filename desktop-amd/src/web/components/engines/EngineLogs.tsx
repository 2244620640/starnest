import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, copyText, useToast } from '../ui.tsx';
import { Icon } from '../icons.tsx';
import type { EngineId } from '../../../shared/types.ts';
import { describeEngineError, fetchEngineLogs, isEndpointMissing } from './engineApi.ts';

/** 日志行高亮：只做轻量的关键字着色，避免把 ANSI/JSON 当富文本渲染 */
function logLineTone(line: string): '' | 'ok' | 'warn' | 'err' {
  if (/\b(error|exception|traceback|failed|fatal|crash)\b/i.test(line)) return 'err';
  if (/\b(warn|warning|deprecated|timeout)\b/i.test(line)) return 'warn';
  if (/\b(started|starting|running|listening|ready|to see the gui)\b/i.test(line)) return 'ok';
  return '';
}

function stamp(ts?: number): string {
  if (!ts) return '';
  const date = new Date(ts);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * 折叠日志面板：默认展示状态里带的 logTail，展开后按页面轮询节拍拉取
 * GET /api/engines/:id/logs?lines=200；支持手动刷新、自动滚动、复制。
 */
export function EngineLogs({
  id,
  title = '运行日志',
  lines,
  tick,
}: {
  id: EngineId;
  title?: string;
  lines?: string[];
  /** 页面 3 秒轮询计数器：展开时每次变化自动刷新日志 */
  tick: number;
}) {
  const { push } = useToast();
  const [open, setOpen] = useState(false);
  const [fetched, setFetched] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [autoScroll, setAutoScroll] = useState(true);
  const [fetchedAt, setFetchedAt] = useState<number | undefined>(undefined);
  const preRef = useRef<HTMLPreElement | null>(null);
  const missingRef = useRef(false);

  const load = useCallback(
    async (force = false) => {
      if (missingRef.current && !force) return;
      setLoading(true);
      setError(undefined);
      try {
        const next = await fetchEngineLogs(id, 200);
        missingRef.current = false;
        setFetched(next);
        setFetchedAt(Date.now());
      } catch (err) {
        if (isEndpointMissing(err)) {
          missingRef.current = true;
          setError(`日志接口尚未就绪（后端 404）：GET /api/engines/${id}/logs`);
        } else {
          setError(`日志读取失败：${describeEngineError(err)}`);
        }
      } finally {
        setLoading(false);
      }
    },
    [id],
  );

  useEffect(() => {
    if (!open) return;
    if (missingRef.current) return;
    void load();
  }, [open, tick, load]);

  // 打开日志面板后优先用 /logs 的实时内容；若接口返回空（如外部实例没有落盘日志），
  // 继续展示状态里带的 logTail（通常是后端的中文说明），避免「明明有状态却显示暂无日志」。
  const rows = fetched && fetched.length ? fetched : lines ?? [];

  useEffect(() => {
    if (!open || !autoScroll) return;
    const node = preRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [rows, autoScroll, open]);

  return (
    <div className="eng-logs" data-engine={id}>
      <button type="button" className={`eng-logs-head ${open ? 'open' : ''}`} onClick={() => setOpen((value) => !value)} aria-expanded={open}>
        <Icon name="terminal" size={14} />
        <span>{title}</span>
        <span className="tiny muted">{rows.length ? `${rows.length} 行` : '暂无输出'}</span>
        <span className="eng-logs-hint tiny muted">最近 200 行</span>
        <span className="spacer" />
        {open ? <span className="tiny muted">{fetchedAt ? `刷新于 ${stamp(fetchedAt)}` : ''}</span> : null}
        <Icon name="play" size={11} className="eng-logs-chevron" />
      </button>

      {open ? (
        <div className="eng-logs-body">
          <div className="eng-logs-toolbar">
            <Button size="sm" variant="ghost" icon="refresh" loading={loading} onClick={() => void load(true)}>
              刷新
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon="copy"
              disabled={!rows.length}
              onClick={() => {
                void copyText(rows.join('\n')).then((ok) => push(ok ? 'ok' : 'err', ok ? '日志已复制' : '复制失败，请手动选择'));
              }}
            >
              复制
            </Button>
            <label className="eng-check">
              <input type="checkbox" checked={autoScroll} onChange={(event) => setAutoScroll(event.target.checked)} />
              自动滚动
            </label>
            <span className="spacer" />
            <span className="tiny muted">GET /api/engines/{id}/logs?lines=200</span>
          </div>
          {error ? (
            <div className="eng-logs-error tiny">
              <Icon name="close" size={12} />
              {error}
            </div>
          ) : null}
          {rows.length ? (
            <pre className="eng-log" ref={preRef}>
              {rows.map((line, index) => {
                const tone = logLineTone(line);
                return (
                  <div key={`${index}-${line.slice(0, 24)}`} className={`eng-log-line ${tone}`}>
                    {line || ' '}
                  </div>
                );
              })}
            </pre>
          ) : (
            <div className="eng-logs-empty tiny muted">
              暂无日志：启动 ComfyUI 后，这里会显示 Python 进程的标准输出（含「To see the GUI go to…」）。
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
