import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Card, Chip, Field, Modal, Segmented, copyText, useToast } from '../ui.tsx';
import { Icon, type IconName } from '../icons.tsx';
import { navigate } from '../../lib/router.ts';
import {
  createComfyTemplate,
  deleteComfyTemplate,
  describeEngineError,
  fetchComfyExamples,
  fetchComfyStatus,
  fetchComfyTemplate,
  fetchComfyTemplates,
  isEndpointMissing,
  saveComfyTemplate,
  type ComfyExampleSummary,
  type ComfyStatusSummary,
  type ComfyTemplateDetail,
  type ComfyTemplateSummary,
  type EngineBackendState,
} from './engineApi.ts';

/** 新建模板的默认骨架（ComfyUI API Format：{ "节点id": { class_type, inputs } }） */
const SKELETON_WORKFLOW = `{
  "1": {
    "class_type": "CheckpointLoaderSimple",
    "inputs": { "ckpt_name": "{{CHECKPOINT}}" }
  },
  "2": {
    "class_type": "CLIPTextEncode",
    "inputs": { "text": "{{PROMPT}}", "clip": ["1", 1] }
  },
  "3": {
    "class_type": "EmptyLatentImage",
    "inputs": { "width": "{{WIDTH}}", "height": "{{HEIGHT}}", "batch_size": 1 }
  }
}`;

const TEMPLATE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function templateIdProblem(rawId: string): string | undefined {
  const id = rawId.trim();
  if (!id) return '模板 id 不能为空';
  if (!TEMPLATE_ID_RE.test(id)) {
    return '模板 id 只能用字母、数字、点、下划线、短横线（1–64 位，且以字母或数字开头）';
  }
  return undefined;
}

function parseWorkflowText(text: string): { workflow?: Record<string, unknown>; error?: string } {
  if (!text.trim()) return { error: '工作流 JSON 不能为空' };
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { error: '工作流必须是 JSON 对象（API Format：{ "节点id": { "class_type": "...", "inputs": {...} } }）' };
    }
    if (!Object.keys(parsed as Record<string, unknown>).length) return { error: '工作流至少需要 1 个节点' };
    return { workflow: parsed as Record<string, unknown> };
  } catch (err) {
    return { error: `JSON 解析失败：${(err as Error).message}` };
  }
}

function describeParams(params?: Record<string, unknown>): string {
  if (!params) return '—';
  const parts: string[] = [];
  const num = (key: string) => (typeof params[key] === 'number' && Number.isFinite(params[key] as number) ? (params[key] as number) : undefined);
  const width = num('width');
  const height = num('height');
  if (width && height) parts.push(`${width}×${height}`);
  const steps = num('steps');
  if (steps) parts.push(`${steps} 步`);
  const cfg = num('cfg');
  if (cfg !== undefined) parts.push(`CFG ${cfg}`);
  const batch = num('batch');
  if (batch) parts.push(`批量 ${batch}`);
  const duration = num('duration');
  if (duration) parts.push(`${duration}s`);
  const fps = num('fps');
  if (fps) parts.push(`${fps}fps`);
  if (typeof params.sampler === 'string' && params.sampler) parts.push(params.sampler);
  return parts.length ? parts.join(' · ') : '—';
}

const RECO_CATEGORIES: Array<{ key: 'image' | 'anime' | 'flux' | 'video'; label: string; icon: IconName }> = [
  { key: 'image', label: '图像（SDXL）', icon: 'image' },
  { key: 'anime', label: '动漫插画', icon: 'palette' },
  { key: 'flux', label: 'FLUX.1', icon: 'spark' },
  { key: 'video', label: '视频（Wan）', icon: 'video' },
];

type ListState = 'idle' | 'loading' | 'ready' | 'missing' | 'error';

/**
 * 模板 / 自定义工作流管理（复用媒体模块的 /api/media/comfy/* 接口）：
 * 列表、查看 / 编辑 JSON（PUT）、新建（POST，404 时退化 PUT）、示例库导入（PUT from）、删除、另存为自定义。
 * 附「参数速查」：按显存分档的推荐参数，可一键复制。
 */
export function WorkflowManager({ backendState }: { backendState: EngineBackendState }) {
  const { push } = useToast();
  const canCall = backendState === 'ready';

  const [templates, setTemplates] = useState<ComfyTemplateSummary[]>([]);
  const [templatesState, setTemplatesState] = useState<ListState>('idle');
  const [templatesError, setTemplatesError] = useState<string | undefined>(undefined);
  const [examples, setExamples] = useState<ComfyExampleSummary[]>([]);
  const [examplesState, setExamplesState] = useState<ListState>('idle');
  const [examplesError, setExamplesError] = useState<string | undefined>(undefined);
  const [listMode, setListMode] = useState<'templates' | 'examples'>('templates');

  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  const [detail, setDetail] = useState<ComfyTemplateDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | undefined>(undefined);
  const [editorText, setEditorText] = useState('');
  const [saving, setSaving] = useState(false);
  const [busyRowId, setBusyRowId] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [noticeTone, setNoticeTone] = useState<'ok' | 'err'>('ok');
  const selectRequest = useRef(0);

  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createForm, setCreateForm] = useState({ id: '', name: '', kind: 'image' as 'image' | 'video', description: '', text: SKELETON_WORKFLOW });

  const [saveAsOpen, setSaveAsOpen] = useState(false);
  const [saveAsForm, setSaveAsForm] = useState({ id: '', name: '', kind: 'image' as 'image' | 'video' });

  const [deleteTarget, setDeleteTarget] = useState<ComfyTemplateSummary | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [reco, setReco] = useState<ComfyStatusSummary | null>(null);
  const [recoState, setRecoState] = useState<ListState>('idle');
  const [recoError, setRecoError] = useState<string | undefined>(undefined);
  const [recoTier, setRecoTier] = useState<number | null>(null);

  /* ------------------------------------------------ 数据加载 */

  const loadTemplates = useCallback(async () => {
    setTemplatesState('loading');
    setTemplatesError(undefined);
    try {
      const list = await fetchComfyTemplates();
      setTemplates(list);
      setTemplatesState('ready');
    } catch (err) {
      if (isEndpointMissing(err)) {
        setTemplatesState('missing');
        setTemplatesError('模板接口未就绪（后端 404）：GET /api/media/comfy/templates');
      } else {
        setTemplatesState('error');
        setTemplatesError(`模板列表读取失败：${describeEngineError(err)}`);
      }
    }
  }, []);

  const loadExamples = useCallback(async () => {
    setExamplesState('loading');
    setExamplesError(undefined);
    try {
      const list = await fetchComfyExamples();
      setExamples(list);
      setExamplesState('ready');
    } catch (err) {
      if (isEndpointMissing(err)) {
        setExamplesState('missing');
        setExamplesError('示例库接口未就绪（后端 404）：GET /api/media/comfy/examples');
      } else {
        setExamplesState('error');
        setExamplesError(`示例库读取失败：${describeEngineError(err)}`);
      }
    }
  }, []);

  const loadRecommended = useCallback(async () => {
    setRecoState('loading');
    setRecoError(undefined);
    try {
      const next = await fetchComfyStatus();
      setReco(next);
      setRecoState('ready');
      if (next.recommended) setRecoTier((current) => current ?? next.recommended?.tier ?? null);
    } catch (err) {
      setRecoState('error');
      setRecoError(`参数速查读取失败：${describeEngineError(err)}`);
    }
  }, []);

  useEffect(() => {
    void loadTemplates();
    void loadRecommended();
  }, [loadTemplates, loadRecommended]);

  /* ------------------------------------------------ 模板编辑 */

  const selectTemplate = useCallback(async (id: string) => {
    setActiveId(id);
    setDetail(null);
    setDetailError(undefined);
    setDetailLoading(true);
    setNotice(undefined);
    setEditorText('');
    const request = ++selectRequest.current;
    try {
      const next = await fetchComfyTemplate(id);
      if (selectRequest.current !== request) return;
      setDetail(next);
      setEditorText(JSON.stringify(next.workflow, null, 2));
    } catch (err) {
      if (selectRequest.current !== request) return;
      setDetailError(
        isEndpointMissing(err)
          ? `模板「${id}」不存在或接口未就绪（后端 404）`
          : `模板读取失败：${describeEngineError(err)}`,
      );
    } finally {
      if (selectRequest.current === request) setDetailLoading(false);
    }
  }, []);

  const formatEditor = useCallback(() => {
    const parsed = parseWorkflowText(editorText);
    if (!parsed.workflow) {
      setNotice(parsed.error ?? 'JSON 不合法');
      setNoticeTone('err');
      return;
    }
    setEditorText(JSON.stringify(parsed.workflow, null, 2));
    setNotice('已格式化 JSON');
    setNoticeTone('ok');
  }, [editorText]);

  const validateEditor = useCallback(() => {
    const parsed = parseWorkflowText(editorText);
    if (!parsed.workflow) {
      setNotice(parsed.error ?? 'JSON 不合法');
      setNoticeTone('err');
      return;
    }
    setNotice(`JSON 合法：${Object.keys(parsed.workflow).length} 个节点`);
    setNoticeTone('ok');
  }, [editorText]);

  const saveEditor = useCallback(async () => {
    if (!detail) return;
    const parsed = parseWorkflowText(editorText);
    if (!parsed.workflow) {
      setNotice(parsed.error ?? 'JSON 不合法');
      setNoticeTone('err');
      return;
    }
    setSaving(true);
    setNotice(undefined);
    try {
      await saveComfyTemplate(detail.id, {
        name: detail.name,
        kind: detail.kind,
        description: detail.description,
        workflow: parsed.workflow,
      });
      setNotice(`已保存到后端：PUT /api/media/comfy/templates/${detail.id}`);
      setNoticeTone('ok');
      push('ok', `模板「${detail.name}」已保存`);
      await loadTemplates();
      try {
        const next = await fetchComfyTemplate(detail.id);
        setDetail(next);
        setEditorText(JSON.stringify(next.workflow, null, 2));
      } catch {
        /* 保存成功但回读失败时保留编辑器内容，不覆盖用户输入 */
      }
    } catch (err) {
      const message = `保存失败：${describeEngineError(err)}`;
      setNotice(message);
      setNoticeTone('err');
      push('err', message);
    } finally {
      setSaving(false);
    }
  }, [detail, editorText, loadTemplates, push]);

  /* ------------------------------------------------ 另存为 / 新建 / 删除 / 示例导入 */

  const openSaveAs = useCallback(
    async (target: ComfyTemplateSummary) => {
      let workflowText = editorText;
      if (detail?.id !== target.id) {
        setBusyRowId(target.id);
        try {
          const next = await fetchComfyTemplate(target.id);
          setActiveId(next.id);
          setDetail(next);
          workflowText = JSON.stringify(next.workflow, null, 2);
          setEditorText(workflowText);
        } catch (err) {
          push('err', `读取模板失败：${describeEngineError(err)}`);
          return;
        } finally {
          setBusyRowId(undefined);
        }
      }
      if (!workflowText.trim()) {
        push('err', '当前模板还没有 JSON，无法另存');
        return;
      }
      setSaveAsForm({ id: `${target.id}-custom`.slice(0, 64), name: `${target.name}（自定义）`.slice(0, 120), kind: target.kind });
      setSaveAsOpen(true);
    },
    [detail, editorText, push],
  );

  const confirmSaveAs = useCallback(async () => {
    const id = saveAsForm.id.trim();
    const problem = templateIdProblem(id);
    if (problem) {
      push('err', problem);
      return;
    }
    if (templates.some((item) => item.id === id)) {
      push('err', `模板 id「${id}」已存在：请换一个 id（或选中原模板后直接保存覆盖）。`);
      return;
    }
    const parsed = parseWorkflowText(editorText);
    if (!parsed.workflow) {
      push('err', parsed.error ?? '工作流 JSON 不合法');
      return;
    }
    setSaving(true);
    try {
      await saveComfyTemplate(id, {
        name: saveAsForm.name.trim() || id,
        kind: saveAsForm.kind,
        description: `由「${detail?.name ?? id}」另存的自定义模板`,
        workflow: parsed.workflow,
      });
      push('ok', `已另存为「${id}」`);
      setSaveAsOpen(false);
      await loadTemplates();
      await selectTemplate(id);
    } catch (err) {
      push('err', `另存失败：${describeEngineError(err)}`);
    } finally {
      setSaving(false);
    }
  }, [detail, editorText, loadTemplates, push, saveAsForm, selectTemplate, templates]);

  const openCreate = useCallback(() => {
    setCreateForm({
      id: '',
      name: '',
      kind: 'image',
      description: '',
      text: editorText.trim() ? editorText : SKELETON_WORKFLOW,
    });
    setCreateOpen(true);
  }, [editorText]);

  const confirmCreate = useCallback(async () => {
    const id = createForm.id.trim();
    const problem = templateIdProblem(id);
    if (problem) {
      push('err', problem);
      return;
    }
    if (templates.some((item) => item.id === id)) {
      push('err', `模板 id「${id}」已存在：请换一个 id（或选中原模板后直接保存覆盖）。`);
      return;
    }
    const parsed = parseWorkflowText(createForm.text);
    if (!parsed.workflow) {
      push('err', parsed.error ?? '工作流 JSON 不合法');
      return;
    }
    setCreating(true);
    try {
      const via = await createComfyTemplate(id, {
        name: createForm.name.trim() || id,
        kind: createForm.kind,
        description: createForm.description.trim() || undefined,
        workflow: parsed.workflow,
      });
      push('ok', `已新建模板「${id}」${via === 'put' ? '（后端暂无 POST，已用 PUT 落库）' : ''}`);
      setCreateOpen(false);
      await loadTemplates();
      await selectTemplate(id);
    } catch (err) {
      push('err', `新建失败：${describeEngineError(err)}`);
    } finally {
      setCreating(false);
    }
  }, [createForm, loadTemplates, push, selectTemplate, templates]);

  const confirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    if (deleteTarget.builtIn) {
      push('err', '内置模板不能删除：可以用「另存为」生成自定义副本。');
      return;
    }
    setDeleting(true);
    try {
      await deleteComfyTemplate(deleteTarget.id);
      push('ok', `已删除模板「${deleteTarget.name}」`);
      if (activeId === deleteTarget.id) {
        setActiveId(undefined);
        setDetail(null);
        setEditorText('');
        setNotice(undefined);
      }
      setDeleteTarget(null);
      await loadTemplates();
    } catch (err) {
      push('err', `删除失败：${describeEngineError(err)}`);
    } finally {
      setDeleting(false);
    }
  }, [activeId, deleteTarget, loadTemplates, push]);

  const importExample = useCallback(
    async (example: ComfyExampleSummary) => {
      setBusyRowId(example.id);
      try {
        await saveComfyTemplate(example.id, {
          from: `example:${example.id}`,
          name: example.name,
          kind: example.kind,
          description: example.description,
        });
        push('ok', `已从示例库导入模板「${example.name}」`);
        setListMode('templates');
        await loadTemplates();
        await selectTemplate(example.id);
      } catch (err) {
        push('err', `导入示例失败：${describeEngineError(err)}`);
      } finally {
        setBusyRowId(undefined);
      }
    },
    [loadTemplates, push, selectTemplate],
  );

  /* ------------------------------------------------ 参数速查 */

  const activeProfile = useMemo(() => {
    const info = reco?.recommended;
    if (!info) return null;
    return info.tiers.find((tier) => tier.vramGb === (recoTier ?? info.tier)) ?? info.profile ?? null;
  }, [reco, recoTier]);

  const copyParams = useCallback(
    async (label: string, text: string) => {
      if (text === '—') {
        push('info', `${label} 暂无推荐参数`);
        return;
      }
      const ok = await copyText(`${label}：${text}`);
      push(ok ? 'ok' : 'err', ok ? `已复制 ${label} 推荐参数` : '复制失败，请手动选择文本');
    },
    [push],
  );

  /* ------------------------------------------------ 渲染 */

  const templatesLoading = templatesState === 'loading' || templatesState === 'idle';

  return (
    <>
      <Card
        className="eng-wf"
        title={
          <>
            <Icon name="doc" size={14} /> 模板 / 自定义工作流 <span className="dim">（ComfyUI API Format）</span>
          </>
        }
        extra={
          <div className="row" style={{ gap: 6 }}>
            <Button
              size="sm"
              variant="ghost"
              icon="refresh"
              loading={templatesLoading}
              onClick={() => {
                void loadTemplates();
                if (listMode === 'examples') void loadExamples();
              }}
            >
              刷新
            </Button>
            <Button size="sm" icon="plus" onClick={openCreate}>
              新建模板
            </Button>
          </div>
        }
      >
        <div className="eng-wf-grid">
          <div className="eng-wf-col">
            <div className="eng-wf-tabs">
              <button
                type="button"
                className={`eng-wf-tab ${listMode === 'templates' ? 'active' : ''}`}
                onClick={() => setListMode('templates')}
              >
                模板 {templates.length}
              </button>
              <button
                type="button"
                className={`eng-wf-tab ${listMode === 'examples' ? 'active' : ''}`}
                onClick={() => {
                  setListMode('examples');
                  if (examplesState === 'idle') void loadExamples();
                }}
              >
                示例库 {examples.length}
              </button>
              <span className="spacer" />
              {listMode === 'examples' ? (
                <Button size="sm" variant="ghost" icon="refresh" loading={examplesState === 'loading'} onClick={() => void loadExamples()}>
                  刷新示例
                </Button>
              ) : null}
            </div>

            {listMode === 'templates' ? (
              <div className="eng-tpl-list">
                {templatesLoading ? <div className="eng-wf-empty tiny muted">正在读取模板列表…</div> : null}
                {templatesError ? <div className="eng-alert warn tiny">{templatesError}</div> : null}
                {!templatesLoading && !templates.length && !templatesError ? (
                  <div className="eng-wf-empty tiny muted">
                    还没有模板：点右上角「新建模板」，或到「示例库」导入现成工作流。
                  </div>
                ) : null}
                {templates.map((template) => (
                  <div key={template.id} className={`eng-tpl-row ${activeId === template.id ? 'active' : ''}`}>
                    <button
                      type="button"
                      className="eng-tpl-main"
                      onClick={() => void selectTemplate(template.id)}
                      title={template.description || template.id}
                    >
                      <span className="eng-tpl-name">{template.name}</span>
                      <span className="eng-tpl-sub">
                        {template.id} · {template.kind === 'image' ? '图像' : '视频'} · {template.builtIn ? '内置' : '自定义'} ·{' '}
                        {template.nodeCount} 节点
                      </span>
                    </button>
                    <div className="eng-tpl-actions">
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="copy"
                        aria-label="另存为自定义模板"
                        title="另存为自定义模板"
                        loading={busyRowId === template.id}
                        onClick={() => void openSaveAs(template)}
                      />
                      {template.builtIn ? null : (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="trash"
                          aria-label="删除自定义模板"
                          title="删除自定义模板"
                          onClick={() => setDeleteTarget(template)}
                        />
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="eng-tpl-list">
                {examplesState === 'loading' ? <div className="eng-wf-empty tiny muted">正在读取示例库…</div> : null}
                {examplesError ? <div className="eng-alert warn tiny">{examplesError}</div> : null}
                {!examples.length && examplesState === 'ready' ? <div className="eng-wf-empty tiny muted">示例库为空。</div> : null}
                {examples.map((example) => (
                  <div key={example.id} className="eng-tpl-row">
                    <div className="eng-tpl-main eng-tpl-static">
                      <span className="eng-tpl-name">{example.name}</span>
                      <span className="eng-tpl-sub">
                        {example.id} · {example.kind === 'image' ? '图像' : '视频'} · {example.source === 'file' ? '本地示例' : '内置示例'}{' '}
                        · {example.nodeCount} 节点
                      </span>
                    </div>
                    <div className="eng-tpl-actions">
                      <Button
                        size="sm"
                        icon="download"
                        title={`PUT /api/media/comfy/templates/${example.id} { from: "example:${example.id}" }`}
                        loading={busyRowId === example.id}
                        onClick={() => void importExample(example)}
                      >
                        导入
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="tiny muted">
              内置模板可覆盖但不可删除；自定义模板落在 <code>data/comfy-workflows/</code>，保存后图像 / 视频页立即可选。
            </div>
          </div>

          <div className="eng-wf-col">
            {!activeId ? (
              <div className="empty eng-wf-empty">
                <Icon name="doc" size={26} />
                <strong>选择左侧模板查看 / 编辑 JSON</strong>
                <span className="tiny">也可以「新建模板」或从「示例库」导入；编辑器里的保存会直接覆盖该模板，另存为则生成新的自定义模板。</span>
              </div>
            ) : detailLoading ? (
              <div className="eng-wf-empty tiny muted">正在读取模板 JSON…</div>
            ) : detailError ? (
              <div className="eng-alert err tiny" role="alert">
                <Icon name="close" size={13} />
                <span>{detailError}</span>
                <Button size="sm" variant="ghost" icon="refresh" onClick={() => void selectTemplate(activeId)}>
                  重试
                </Button>
              </div>
            ) : detail ? (
              <div className="eng-editor">
                <div className="eng-editor-head">
                  <strong>{detail.name}</strong>
                  <Chip>{detail.kind === 'image' ? '图像' : '视频'}</Chip>
                  <Chip tone={detail.builtIn ? 'default' : 'accent'}>{detail.builtIn ? '内置' : '自定义'}</Chip>
                  <span className="tiny muted mono">{detail.id}</span>
                  <span className="spacer" />
                  <Button size="sm" variant="ghost" icon="refresh" onClick={() => void selectTemplate(detail.id)}>
                    重新载入
                  </Button>
                </div>
                {detail.description ? <div className="tiny muted">{detail.description}</div> : null}
                {detail.placeholders.length ? (
                  <div className="row wrap" style={{ gap: 4 }}>
                    {detail.placeholders.slice(0, 10).map((placeholder) => (
                      <Chip key={placeholder}>{placeholder}</Chip>
                    ))}
                    {detail.placeholders.length > 10 ? <span className="tiny muted">+{detail.placeholders.length - 10}</span> : null}
                  </div>
                ) : null}
                <textarea
                  className="textarea eng-editor-textarea mono"
                  aria-label="工作流 JSON"
                  spellCheck={false}
                  value={editorText}
                  onChange={(event) => setEditorText(event.target.value)}
                />
                <div className="eng-editor-actions">
                  <Button size="sm" onClick={formatEditor} disabled={!canCall}>
                    格式化
                  </Button>
                  <Button size="sm" onClick={validateEditor} disabled={!canCall}>
                    校验 JSON
                  </Button>
                  <Button size="sm" variant="primary" icon="check" loading={saving} onClick={() => void saveEditor()} disabled={!canCall}>
                    保存
                  </Button>
                  <Button size="sm" icon="copy" onClick={() => void openSaveAs(detail)} disabled={!canCall}>
                    另存为自定义
                  </Button>
                  {detail.builtIn ? null : (
                    <Button size="sm" variant="danger" icon="trash" onClick={() => setDeleteTarget(detail)}>
                      删除
                    </Button>
                  )}
                  <span className="spacer" />
                  <span className="tiny muted">
                    {detail.nodeCount} 节点{detail.hasImageInput ? ' · 支持参考图' : ''}
                  </span>
                </div>
                {notice ? (
                  <div className={`eng-editor-notice ${noticeTone}`} role="status">
                    <Icon name={noticeTone === 'ok' ? 'check' : 'close'} size={12} />
                    {notice}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        <div className="eng-quick">
          <span className="eng-quick-label">快捷入口</span>
          <Button size="sm" icon="image" onClick={() => navigate('/image')}>
            去图像页生成
          </Button>
          <Button size="sm" icon="video" onClick={() => navigate('/video')}>
            去视频页生成
          </Button>
          <span className="tiny muted">在原生界面调好的工作流，也可以在这里存成模板供图像 / 视频页直接使用。</span>
        </div>
      </Card>

      <Card
        className="eng-reco"
        title={
          <>
            <Icon name="bolt" size={14} /> 参数速查 <span className="dim">（按显存分档 · GET /api/media/comfy/status）</span>
          </>
        }
        extra={
          <Button size="sm" variant="ghost" icon="refresh" loading={recoState === 'loading'} onClick={() => void loadRecommended()}>
            刷新
          </Button>
        }
      >
        {recoError ? (
          <div className="eng-alert warn tiny" role="status">
            <Icon name="close" size={13} />
            <span>{recoError}</span>
          </div>
        ) : null}
        {recoState === 'loading' && !reco ? <div className="tiny muted">正在读取 ComfyUI 状态与推荐参数…</div> : null}
        {reco?.recommended && activeProfile ? (
          <div className="eng-reco-body">
            <div className="eng-reco-top">
              <Chip tone={reco.online ? 'ok' : 'warn'} icon={reco.online ? 'check' : 'terminal'}>
                {reco.online ? 'ComfyUI 在线' : 'ComfyUI 离线'}
              </Chip>
              {reco.version ? <Chip>版本 {reco.version}</Chip> : null}
              {reco.deviceName ? <Chip icon="cpu">{reco.deviceName}</Chip> : null}
              <span className="tiny muted">
                {reco.recommended.detectedVramGb
                  ? `检测到显存约 ${reco.recommended.detectedVramGb}GB，命中 ${reco.recommended.tier}GB 档`
                  : '未检测到显卡信息，按 8GB 保守档展示'}
              </span>
              <span className="spacer" />
              <Segmented
                value={String(activeProfile.vramGb)}
                options={reco.recommended.tiers.map((tier) => ({ value: String(tier.vramGb), label: tier.label }))}
                onChange={(value) => setRecoTier(Number(value))}
              />
            </div>
            <div className="eng-reco-grid">
              {RECO_CATEGORIES.map((category) => {
                const text = describeParams(activeProfile[category.key]);
                return (
                  <div className="eng-reco-item" key={category.key}>
                    <div className="row" style={{ gap: 6 }}>
                      <Icon name={category.icon} size={13} />
                      <strong>{category.label}</strong>
                      <span className="spacer" />
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="copy"
                        aria-label={`复制${category.label}推荐参数`}
                        title="复制推荐参数"
                        onClick={() => void copyParams(category.label, text)}
                      />
                    </div>
                    <span className="eng-reco-value">{text}</span>
                  </div>
                );
              })}
            </div>
            {activeProfile.note ? <div className="eng-reco-note">{activeProfile.note}</div> : null}
            <div className="tiny muted">
              提示：复制后到「图像 / 视频」页填入；CPU 出图请把 <code>params.timeoutSec</code> 调到 1800，并把步数降到 4–8 试稿。
            </div>
          </div>
        ) : recoState === 'ready' ? (
          <div className="tiny muted">后端未返回推荐参数（ComfyUI 可能未启动）；启动后可点「刷新」重新读取。</div>
        ) : null}
      </Card>

      {/* ------------------------------------------------ 新建模板 */}
      <Modal
        open={createOpen}
        title="新建自定义模板"
        onClose={() => setCreateOpen(false)}
        width={760}
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button variant="primary" icon="plus" loading={creating} onClick={() => void confirmCreate()}>
              创建模板
            </Button>
          </>
        }
      >
        <div className="stack" style={{ gap: 12 }}>
          <div className="eng-modal-grid">
            <Field label="模板 id（保存文件名）">
              <input
                className="input mono"
                value={createForm.id}
                placeholder="my-sdxl-workflow"
                onChange={(event) => setCreateForm((form) => ({ ...form, id: event.target.value }))}
              />
            </Field>
            <Field label="名称">
              <input
                className="input"
                value={createForm.name}
                placeholder="我的 SDXL 工作流"
                onChange={(event) => setCreateForm((form) => ({ ...form, name: event.target.value }))}
              />
            </Field>
            <Field label="类型">
              <select
                className="select"
                value={createForm.kind}
                onChange={(event) =>
                  setCreateForm((form) => ({ ...form, kind: event.target.value === 'video' ? 'video' : 'image' }))
                }
              >
                <option value="image">图像</option>
                <option value="video">视频</option>
              </select>
            </Field>
            <Field label="说明（可选）">
              <input
                className="input"
                value={createForm.description}
                placeholder="一句话说明用途"
                onChange={(event) => setCreateForm((form) => ({ ...form, description: event.target.value }))}
              />
            </Field>
          </div>
          <Field label="工作流 JSON（ComfyUI 的 Save (API Format) 导出内容）">
            <textarea
              className="textarea eng-editor-textarea mono"
              aria-label="新建模板工作流 JSON"
              spellCheck={false}
              value={createForm.text}
              onChange={(event) => setCreateForm((form) => ({ ...form, text: event.target.value }))}
            />
          </Field>
          <div className="tiny muted">
            接口：先 <code>POST /api/media/comfy/templates/:id</code>；若后端暂未提供 POST，会自动改用{' '}
            <code>PUT /api/media/comfy/templates/:id</code> 落库。
          </div>
        </div>
      </Modal>

      {/* ------------------------------------------------ 另存为 */}
      <Modal
        open={saveAsOpen}
        title="另存为自定义模板"
        onClose={() => setSaveAsOpen(false)}
        width={540}
        footer={
          <>
            <Button variant="ghost" onClick={() => setSaveAsOpen(false)}>
              取消
            </Button>
            <Button variant="primary" icon="copy" loading={saving} onClick={() => void confirmSaveAs()}>
              确认另存
            </Button>
          </>
        }
      >
        <div className="stack" style={{ gap: 12 }}>
          <div className="eng-modal-grid">
            <Field label="新模板 id">
              <input
                className="input mono"
                value={saveAsForm.id}
                onChange={(event) => setSaveAsForm((form) => ({ ...form, id: event.target.value }))}
              />
            </Field>
            <Field label="名称">
              <input
                className="input"
                value={saveAsForm.name}
                onChange={(event) => setSaveAsForm((form) => ({ ...form, name: event.target.value }))}
              />
            </Field>
            <Field label="类型">
              <select
                className="select"
                value={saveAsForm.kind}
                onChange={(event) =>
                  setSaveAsForm((form) => ({ ...form, kind: event.target.value === 'video' ? 'video' : 'image' }))
                }
              >
                <option value="image">图像</option>
                <option value="video">视频</option>
              </select>
            </Field>
          </div>
          <div className="tiny muted">
            当前编辑器内容会作为新模板的 workflow 提交（PUT /api/media/comfy/templates/:id）。
          </div>
        </div>
      </Modal>

      {/* ------------------------------------------------ 删除确认 */}
      <Modal
        open={Boolean(deleteTarget)}
        title="删除自定义模板"
        onClose={() => setDeleteTarget(null)}
        width={460}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button variant="danger" icon="trash" loading={deleting} onClick={() => void confirmDelete()}>
              删除
            </Button>
          </>
        }
      >
        <div className="stack" style={{ gap: 8 }}>
          <div>
            确认删除模板「<strong>{deleteTarget?.name}</strong>」（{deleteTarget?.id}）？删除后图像 / 视频页将不再出现该模板。
          </div>
          <div className="tiny muted">内置模板不可删除；自定义模板文件会从 data/comfy-workflows/ 移除。</div>
        </div>
      </Modal>
    </>
  );
}
