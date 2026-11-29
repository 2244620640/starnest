import { useEffect, useMemo, useState } from 'react';
import { formatTime, get } from '../../lib/api.ts';
import { Button, Chip, Field, Modal, useToast } from '../ui.tsx';
import { Icon } from '../icons.tsx';
import { ModelPicker } from '../ModelPicker.tsx';
import type { AgentBatchOptions, AgentBatchSnapshot } from './agentBatchApi.ts';
import { cancelAgentBatch, fetchAgentBatches, normalizeBatchInstructions } from './agentBatchApi.ts';

/* ==========================================================================
 * 批量创作弹窗：每行一个角色/指令（≤5），可选模型 / 搜索源 / ComfyUI 模板
 * ========================================================================== */

interface MaterialOption {
  id: string;
  game?: string;
  character?: string;
  imageCount?: number;
  usable?: number;
}

interface ComfyTemplateOption {
  id: string;
  name: string;
  kind?: string;
  builtIn?: boolean;
}

export interface AgentBatchDefaults extends AgentBatchOptions {
  headless: boolean;
}

export interface AgentBatchModalProps {
  open: boolean;
  defaultOptions: AgentBatchDefaults;
  busy?: boolean;
  onClose: () => void;
  onSubmit: (instructions: string[], options: AgentBatchOptions) => void;
  /** 点击历史批次：载入只读快照（由 Chat 拉取完整快照并渲染 RelayBatchCard） */
  onLoadHistory?: (batchId: string) => void;
}

const SEARCH_ENGINES: Array<{ value: AgentBatchOptions['searchEngine']; label: string }> = [
  { value: 'bing', label: 'Bing 搜索' },
  { value: 'baidu', label: '百度' },
  { value: 'moegirl', label: '萌娘百科' },
  { value: 'fixture', label: 'fixture（仅测试）' },
];

const EXAMPLE_LINES = [
  '帮我生成游戏《少女前线》里面的 95 式角色的插画',
  '帮我生成游戏《明日方舟》阿米娅的同人图',
  '帮我画一张《原神》雷电将军的立绘',
].join('\n');

const MAX_LINES = 5;

export function AgentBatchModal({ open, defaultOptions, busy, onClose, onSubmit, onLoadHistory }: AgentBatchModalProps) {
  const { push } = useToast();
  const [text, setText] = useState('');
  const [providerId, setProviderId] = useState<string | undefined>(defaultOptions.providerId);
  const [model, setModel] = useState<string | undefined>(defaultOptions.model);
  const [searchEngine, setSearchEngine] = useState<AgentBatchOptions['searchEngine']>(defaultOptions.searchEngine);
  const [templateId, setTemplateId] = useState<string | undefined>(defaultOptions.templateId);
  const [enhance, setEnhance] = useState<boolean>(defaultOptions.enhance ?? false);
  const [sheet, setSheet] = useState<boolean>(defaultOptions.sheet ?? false);
  const [materialId, setMaterialId] = useState<string | undefined>(defaultOptions.materialId);
  const [materials, setMaterials] = useState<MaterialOption[]>([]);
  const [materialsError, setMaterialsError] = useState<string | null>(null);
  const [templates, setTemplates] = useState<ComfyTemplateOption[]>([]);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<AgentBatchSnapshot[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [cancelingId, setCancelingId] = useState<string | null>(null);

  const loadHistory = async () => {
    setHistoryLoading(true);
    try {
      const list = await fetchAgentBatches(20);
      setHistory(list);
      setHistoryError(null);
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : '历史批次读取失败');
    } finally {
      setHistoryLoading(false);
    }
  };

  useEffect(() => {
    if (open) void loadHistory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const cancelHistoryBatch = async (batchId: string) => {
    setCancelingId(batchId);
    try {
      const result = await cancelAgentBatch(batchId);
      push(
        'ok',
        `已取消 ${result.canceled} 个待执行子任务${result.running ? ' · 仍有子任务运行中（允许完成）' : ''}`,
      );
      await loadHistory();
    } catch (err) {
      push('err', `取消失败：${err instanceof Error ? err.message : '请求失败'}`);
    } finally {
      setCancelingId(null);
    }
  };

  useEffect(() => {
    if (!open) return;
    setProviderId(defaultOptions.providerId);
    setModel(defaultOptions.model);
    setSearchEngine(defaultOptions.searchEngine);
    setTemplateId(defaultOptions.templateId);
    setEnhance(defaultOptions.enhance ?? false);
    setMaterialId(defaultOptions.materialId);
    setSheet(defaultOptions.sheet ?? false);
    setError(null);
  }, [open, defaultOptions.providerId, defaultOptions.model, defaultOptions.searchEngine, defaultOptions.templateId]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    get<{ templates?: ComfyTemplateOption[] }>('/api/media/comfy/templates')
      .then((data) => {
        if (!alive) return;
        const list = Array.isArray(data?.templates) ? data.templates : [];
        setTemplates(list.filter((item) => item && typeof item.id === 'string' && (!item.kind || item.kind === 'image')));
      })
      .catch((err: Error) => {
        if (!alive) return;
        setTemplates([]);
        setTemplatesError(err.message || '模板列表读取失败');
      });
    return () => {
      alive = false;
    };
  }, [open]);

  // 角色素材包（可选）：让 Agent 生成时参考已采集的设定与图片
  useEffect(() => {
    if (!open) return;
    let alive = true;
    get<{ materials?: MaterialOption[] }>('/api/agent/materials')
      .then((data) => {
        if (!alive) return;
        const list = Array.isArray(data?.materials) ? data.materials : [];
        setMaterials(list.filter((item) => item && typeof item.id === 'string'));
      })
      .catch((err: Error) => {
        if (!alive) return;
        setMaterials([]);
        setMaterialsError(err.message || '素材包读取失败');
      });
    return () => {
      alive = false;
    };
  }, [open]);

  const parsed = useMemo(() => normalizeBatchInstructions(text), [text]);
  const lineCount = text.split('\n').filter((line) => line.trim()).length;

  const submit = () => {
    const result = normalizeBatchInstructions(text);
    if (result.error && !result.instructions.length) {
      setError(result.error);
      return;
    }
    if (result.error && /超长/.test(result.error)) {
      setError(result.error);
      return;
    }
    setError(null);
    onSubmit(result.instructions, { providerId, model, searchEngine, templateId, materialId, headless: defaultOptions.headless, enhance, sheet });
  };

  return (
    <Modal
      open={open}
      title={
        <>
          <Icon name="spark" size={15} /> 批量角色插画
        </>
      }
      onClose={() => {
        if (busy) return;
        onClose();
      }}
      width={720}
      footer={
        <>
          <span className="tiny muted">
            {lineCount}/{MAX_LINES} 行 · 逐条顺序执行 · 失败不影响后续
          </span>
          <span className="spacer" />
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button variant="primary" icon="send" loading={busy} onClick={submit} disabled={!parsed.instructions.length}>
            开始批量创作
          </Button>
        </>
      }
    >
      <div className="agent-batch-form">
        <Field
          label="角色 / 指令（每行一个，最多 5 行）"
          hint="每行一句即可，例如「帮我生成游戏《少女前线》里面的 95 式角色的插画」；相同行会自动去重。"
        >
          <textarea
            className="input agent-batch-textarea"
            rows={6}
            value={text}
            placeholder={EXAMPLE_LINES}
            onChange={(event) => {
              setText(event.target.value);
              setError(null);
            }}
            spellCheck={false}
          />
        </Field>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <Button size="sm" variant="ghost" icon="spark" onClick={() => setText(EXAMPLE_LINES)}>
            填入示例（3 行）
          </Button>
          <Button size="sm" variant="ghost" icon="trash" onClick={() => setText('')}>
            清空
          </Button>
          {lineCount > MAX_LINES ? <Chip tone="warn">超过 {MAX_LINES} 行会截断</Chip> : null}
        </div>

        <div className="settings-form-grid agent-batch-options">
          <Field label="提示词模型（provider / model）" hint="留空跟随对话页当前模型；用于解析与生成英文提示词。">
            <div className="agent-settings-model">
              <ModelPicker
                capability="chat"
                allowEmpty
                value={providerId && model ? { providerId, modelId: model } : undefined}
                onChange={(selection) => {
                  setProviderId(selection.providerId);
                  setModel(selection.modelId);
                }}
              />
              {providerId || model ? (
                <Button
                  size="sm"
                  variant="ghost"
                  icon="close"
                  onClick={() => {
                    setProviderId(undefined);
                    setModel(undefined);
                  }}
                >
                  跟随默认
                </Button>
              ) : null}
            </div>
          </Field>
          <Field label="搜索源" hint="fixture 仅测试；正式使用建议 bing / moegirl。">
            <select
              className="select"
              value={searchEngine}
              onChange={(event) => setSearchEngine(event.target.value as AgentBatchOptions['searchEngine'])}
            >
              {SEARCH_ENGINES.map((engine) => (
                <option key={engine.value} value={engine.value}>
                  {engine.label}
                </option>
              ))}
            </select>
          </Field>
          <Field
            label="角色素材包（可选）"
            hint={materialsError ? `素材包读取失败：${materialsError}` : '选择后生成会参考素材包里的设定与图片，角色一致性更好。'}
          >
            <select className="select" value={materialId ?? ''} onChange={(event) => setMaterialId(event.target.value || undefined)}>
              <option value="">不使用素材包</option>
              {materials.map((item) => (
                <option key={item.id} value={item.id}>
                  {[item.game, item.character].filter(Boolean).join(' / ') || item.id}（{item.usable ?? item.imageCount ?? 0} 张）
                </option>
              ))}
            </select>
          </Field>
          <Field label="提示词润色" hint="生成前用本地 Qwen/Swift 润色提示词；模型离线时自动规则兜底，不影响生成。">
            <label className="row" style={{ gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={enhance} onChange={(event) => setEnhance(event.target.checked)} />
              <span className="tiny">本地模型润色（建议先在「本地引擎」启动 Qwen 27B 或 Swift-1.5）</span>
            </label>
          </Field>
          <Field label="角色设定图（三视图）" hint="追加设定图结构词（character design sheet / turnaround / front+side+back view / white background），横版 1216×832，优先 charturn 四视图模板。">
            <label className="row" style={{ gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={sheet} onChange={(event) => setSheet(event.target.checked)} />
              <span className="tiny">生成角色设定图/三视图</span>
            </label>
          </Field>
          <Field
            label="ComfyUI 模板"
            hint={templatesError ? `模板列表读取失败：${templatesError}` : '留空由后端选择默认图像模板。'}
          >
            {templates.length ? (
              <select className="select" value={templateId ?? ''} onChange={(event) => setTemplateId(event.target.value || undefined)}>
                <option value="">跟随后端默认模板</option>
                {templates.map((template) => (
                  <option key={template.id} value={template.id}>
                    {template.name || template.id}
                    {template.builtIn ? '（内置）' : ''}
                  </option>
                ))}
              </select>
            ) : (
              <input
                className="input mono"
                placeholder="跟随后端默认；也可手动填模板 id"
                value={templateId ?? ''}
                spellCheck={false}
                onChange={(event) => setTemplateId(event.target.value.trim() || undefined)}
              />
            )}
          </Field>
          <div className="agent-batch-note">
            <Chip>{defaultOptions.headless ? '无头浏览器' : '可见浏览器窗口'}</Chip>
            <span className="tiny muted">跟随「设置 → 创作引擎 → 联网创作 Agent」的浏览器模式</span>
          </div>
        </div>

        <div className="agent-batch-history" data-testid="agent-batch-history">
          <div className="agent-batch-history-head">
            <strong>历史批次</strong>
            <span className="tiny muted">后端持久化（最近 20 个）</span>
            <span className="spacer" />
            <Button size="sm" variant="ghost" icon="refresh" loading={historyLoading} onClick={() => void loadHistory()}>
              刷新
            </Button>
          </div>
          {historyLoading && !history.length ? (
            <div className="tiny muted">正在读取历史批次…</div>
          ) : historyError ? (
            <div className="settings-form-error">历史批次读取失败：{historyError}</div>
          ) : !history.length ? (
            <div className="tiny muted">还没有历史批次，提交一次批量创作后会出现在这里。</div>
          ) : (
            <ul className="agent-batch-history-list">
              {history.map((item) => {
                const finished = item.completed + item.failed + (item.canceled ?? 0);
                const isRunning = item.status === 'running';
                const isCanceled = !isRunning && ((item.canceled ?? 0) > 0 || /取消/.test(item.error ?? ''));
                return (
                  <li key={item.id} className="agent-batch-history-row" data-batch-id={item.id}>
                    <button
                      type="button"
                      className="agent-batch-history-main"
                      onClick={() => onLoadHistory?.(item.id)}
                      title={onLoadHistory ? '载入只读快照' : '暂不支持载入'}
                      disabled={!onLoadHistory}
                    >
                      <span className="tiny muted mono">{formatTime(item.createdAt)}</span>
                      <span className="agent-batch-history-instructions">{item.total} 个角色</span>
                      <span className="tiny muted">
                        {item.completed} 成功 · {item.failed} 失败
                        {item.canceled ? ` · ${item.canceled} 取消` : ''}
                      </span>
                      <span className="spacer" />
                      <Chip tone={isRunning ? 'default' : isCanceled ? 'warn' : 'ok'}>
                        {isRunning ? '运行中' : isCanceled ? '已取消' : '已完成'}
                      </Chip>
                      {item.restored ? <Chip>已恢复</Chip> : null}
                      <span className="tiny muted">
                        {finished}/{item.total}
                      </span>
                    </button>
                    {isRunning ? (
                      <Button
                        size="sm"
                        variant="danger"
                        icon="stop"
                        loading={cancelingId === item.id}
                        onClick={() => void cancelHistoryBatch(item.id)}
                        aria-label={`取消历史批次 ${item.id}`}
                      >
                        取消
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {error ? <div className="settings-form-error">{error}</div> : null}
        {!error && parsed.error && /截断/.test(parsed.error) ? <div className="settings-note warn">{parsed.error}</div> : null}
      </div>
    </Modal>
  );
}
