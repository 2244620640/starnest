import { useCallback, useEffect, useRef, useState } from 'react';
import { del, formatBytes, formatRelative, get, patch, post, uploadFiles } from '../lib/api.ts';
import { Button, Card, Chip, Empty, Field, Modal, Switch, copyText, useToast } from '../components/ui.tsx';
import { Icon } from '../components/icons.tsx';
import { ModelPicker, type ModelSelection } from '../components/ModelPicker.tsx';
import { Markdown } from '../components/Markdown.tsx';
import type { DocRecord, TokenUsage } from '../../shared/types.ts';
import '../styles/docs-code.css';

/**
 * 文档工作室页面（owner: docs-code）
 * 左：上传 + 文档列表；右：预览 + 动作工具条 + 生成结果。
 * 解析全部在本地完成后端落库，模型动作走 gateway（无密钥时用内置演示引擎）。
 */

const PREVIEW_CHARS = 8000;

interface DocSummary {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: string;
  createdAt: number;
  chars: number;
  hasText: boolean;
  warning?: string;
  preview: string;
  meta: Record<string, unknown>;
}

interface ProviderInfo {
  id: string;
  name: string;
  model: string;
  label: string;
  demo: boolean;
}

interface TransformResponse {
  text: string;
  chunks: number;
  usage?: TokenUsage;
  truncated?: boolean;
  provider?: ProviderInfo;
}

interface StreamMeta {
  chunks: number;
  truncated?: boolean;
  provider?: ProviderInfo;
  chars?: number;
}

interface StreamProgress {
  phase: 'chunk' | 'merge';
  index: number;
  total: number;
}

interface ExportResponse {
  url: string;
  name: string;
  format?: 'md' | 'txt' | 'json';
  bytes?: number;
  includedSource?: boolean;
}

type ExportFormat = 'md' | 'txt' | 'json';

const EXPORT_OPTIONS: Array<{ value: ExportFormat; label: string; hint: string }> = [
  { value: 'md', label: 'Markdown（.md）', hint: '保留标题/列表/Markdown 语法' },
  { value: 'txt', label: '纯文本（.txt）', hint: '去掉 Markdown 标记，适合贴进任何编辑器' },
  { value: 'json', label: 'JSON（.json）', hint: '含来源文档、动作、模型、usage 与正文的结构化数据' },
];

interface UploadResponse {
  documents?: DocRecord[];
  failed?: Array<{ name: string; error: string }>;
}

const ACTIONS = [
  { value: 'summarize', label: '摘要' },
  { value: 'outline', label: '大纲' },
  { value: 'translate', label: '翻译' },
  { value: 'rewrite', label: '重写' },
  { value: 'extract', label: '抽取' },
  { value: 'ask', label: '问答' },
] as const;

type DocAction = (typeof ACTIONS)[number]['value'];

const ACTION_LABEL: Record<DocAction, string> = {
  summarize: '摘要',
  outline: '大纲',
  translate: '翻译',
  rewrite: '重写',
  extract: '抽取',
  ask: '问答',
};

const ACTION_HINT: Record<DocAction, string> = {
  summarize: '生成核心结论 + 关键要点 + 值得追问的问题',
  outline: '生成最多三级的层级大纲',
  translate: '整篇翻译为目标语言，保持结构与术语',
  rewrite: '在不改变事实的前提下重写得更清晰',
  extract: '抽取实体、时间、数字、结论与待办',
  ask: '就文档内容提问（文档里没有会明确说明）',
};

const INSTRUCTION_PLACEHOLDER: Record<DocAction, string> = {
  summarize: '可选：指定关注角度，例如「只总结与预算有关的结论」',
  outline: '可选：指定大纲深度或需要保留的章节',
  translate: '可选：术语表 / 语气要求，例如「专有名词保留英文」',
  rewrite: '可选：目标读者与风格，例如「改写成给管理层看的一页纸」',
  extract: '可选：指定要抽取的字段，例如「只要人名、日期和金额」',
  ask: '输入你的问题，例如「这份文档的验收标准是什么？」',
};

const TARGET_LANGS = ['英文', '简体中文', '繁體中文', '日本語', '한국어', 'Deutsch', 'Français', 'Español'];

const KIND_LABEL: Record<string, string> = {
  pdf: 'PDF',
  docx: 'DOC',
  xlsx: 'XLS',
  pptx: 'PPT',
  md: 'MD',
  txt: 'TXT',
  csv: 'CSV',
  code: 'CODE',
  unknown: '?',
};

const KIND_HINT: Record<string, string> = {
  pdf: 'PDF 文本层',
  docx: 'Word 正文',
  xlsx: 'Excel 所有工作表',
  pptx: 'PPT 幻灯片文字',
  md: 'Markdown',
  txt: '纯文本',
  csv: 'CSV / TSV',
  code: '代码 / 结构化文本',
  unknown: '未知格式',
};

const ACCEPT =
  '.pdf,.docx,.doc,.xlsx,.xls,.pptx,.ppt,.md,.markdown,.txt,.text,.csv,.tsv,.json,.log,.ts,.tsx,.js,.jsx,.py,.html,.css,.xml,.yaml,.yml,.sql,.sh';

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function baseName(name: string): string {
  return name.replace(/\.[^.\\/]+$/, '') || '文档';
}

/**
 * OCR 文本自动分段：OCR 结果常是一行行视觉换行。
 * 这里按句子结束符 / 短行合并成段落，段落之间补空行，便于模型按段理解。
 */
function autoParagraph(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  const paragraphs: string[] = [];
  let buffer = '';
  const push = () => {
    if (buffer.trim()) paragraphs.push(buffer.trim());
    buffer = '';
  };
  for (const line of normalized.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      push();
      continue;
    }
    if (!buffer) buffer = trimmed;
    else buffer += `${/[\u4e00-\u9fff]$/.test(buffer) && /^[\u4e00-\u9fff]/.test(trimmed) ? '' : ' '}${trimmed}`;
    if (/[。！？!?；;：:]$/.test(trimmed) || trimmed.length <= 24) push();
  }
  push();
  return paragraphs.join('\n\n');
}

/** 解析一帧 SSE（event: / data: 多行） */
function parseSseFrame(frame: string): { event: string; data: unknown } | null {
  let event = 'message';
  const dataLines: string[] = [];
  for (const rawLine of frame.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  if (!dataLines.length) return null;
  try {
    return { event, data: JSON.parse(dataLines.join('\n')) };
  } catch {
    return null;
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export default function DocsPage(_props: { params: URLSearchParams }) {
  const { push } = useToast();

  const [docs, setDocs] = useState<DocSummary[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string>();
  const initialDocId = _props.params.get('doc');

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeDoc, setActiveDoc] = useState<DocRecord | null>(null);
  const [docLoading, setDocLoading] = useState(false);
  const [docError, setDocError] = useState<string>();

  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const [action, setAction] = useState<DocAction>('summarize');
  const [instruction, setInstruction] = useState('');
  const [targetLang, setTargetLang] = useState('英文');
  const [model, setModel] = useState<ModelSelection | undefined>(undefined);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<TransformResponse | null>(null);
  const [streamText, setStreamText] = useState('');
  const [streamMeta, setStreamMeta] = useState<StreamMeta | null>(null);
  const [streamProgress, setStreamProgress] = useState<StreamProgress | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportFormat, setExportFormat] = useState<ExportFormat>('md');
  const [includeSource, setIncludeSource] = useState(false);
  const [exported, setExported] = useState<ExportResponse | null>(null);

  const [pasteText, setPasteText] = useState('');
  const [pasting, setPasting] = useState(false);
  const [autoParagraphOn, setAutoParagraphOn] = useState(true);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [newPasteName, setNewPasteName] = useState('');
  const [newPasteText, setNewPasteText] = useState('');

  const [pendingDelete, setPendingDelete] = useState<DocSummary | null>(null);
  const [deleting, setDeleting] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  /** 正在进行的流式请求控制器（用于「取消」与切换文档时中止） */
  const abortRef = useRef<AbortController | null>(null);
  /** 递增序号：丢弃被取消/被新请求覆盖的旧流回调 */
  const runSeq = useRef(0);

  const loadDocs = useCallback(async () => {
    setListLoading(true);
    try {
      const list = await get<DocSummary[]>('/api/docs');
      setDocs(list);
      setListError(undefined);
      setSelectedId((prev) => {
        if (prev && list.some((item) => item.id === prev)) return prev;
        return list[0]?.id ?? null;
      });
    } catch (err) {
      setListError(errText(err));
    } finally {
      setListLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDocs();
  }, [loadDocs]);

  // 支持 #/docs?doc=<id> 深链（Dashboard / 对话引用可直接跳转）
  useEffect(() => {
    if (initialDocId) setSelectedId(initialDocId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialDocId]);

  useEffect(() => {
    // 切换文档时中止旧的流式请求，避免旧结果写进新文档的结果区
    runSeq.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setRunning(false);
    setStreamText('');
    setStreamMeta(null);
    setStreamProgress(null);
    if (!selectedId) {
      setActiveDoc(null);
      return;
    }
    let alive = true;
    setDocLoading(true);
    setDocError(undefined);
    get<DocRecord>(`/api/docs/${selectedId}`)
      .then((doc) => {
        if (!alive) return;
        setActiveDoc(doc);
        setResult(null);
        setExported(null);
        setExpanded(false);
        setPasteText('');
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setActiveDoc(null);
        setDocError(errText(err));
      })
      .finally(() => {
        if (alive) setDocLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [selectedId]);

  const doUpload = useCallback(
    async (files: File[]) => {
      if (!files.length) return;
      setUploading(true);
      try {
        const raw = (await uploadFiles('/api/docs', files)) as unknown as UploadResponse;
        const created = raw?.documents ?? [];
        const failed = raw?.failed ?? [];
        if (created.length) {
          push('ok', `已上传并解析 ${created.length} 个文件`);
          const empty = created.filter((doc) => !doc.text?.trim());
          if (empty.length) push('info', `${empty.length} 个文件没有抽取到正文，可粘贴正文后使用`);
          await loadDocs();
          setSelectedId(created[0].id);
        }
        for (const item of failed.slice(0, 3)) push('err', `${item.name}：${item.error}`);
        if (!created.length && !failed.length) push('info', '没有收到可解析的文件');
      } catch (err) {
        push('err', `上传失败：${errText(err)}`);
      } finally {
        setUploading(false);
        if (inputRef.current) inputRef.current.value = '';
      }
    },
    [loadDocs, push],
  );

  const pickFiles = () => inputRef.current?.click();

  const runTransform = async () => {
    if (!activeDoc) return;
    if (action === 'ask' && !instruction.trim()) {
      push('err', '请先输入要问的问题');
      return;
    }
    const body: Record<string, unknown> = {
      action,
      providerId: model?.providerId,
      model: model?.modelId,
    };
    if (instruction.trim()) body.instruction = instruction.trim();
    if (action === 'translate') body.targetLang = targetLang;

    const seq = (runSeq.current += 1);
    const alive = () => runSeq.current === seq;
    const controller = new AbortController();
    abortRef.current = controller;

    setRunning(true);
    setResult(null);
    setExported(null);
    setStreamText('');
    setStreamMeta(null);
    setStreamProgress(null);

    let accumulated = '';
    let lastFlush = 0;
    const flush = (force = false) => {
      const nowTs = Date.now();
      if (!force && nowTs - lastFlush < 80) return;
      lastFlush = nowTs;
      setStreamText(accumulated);
    };

    try {
      const res = await fetch(`/api/docs/${activeDoc.id}/transform/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const contentType = res.headers.get('content-type') ?? '';
      if (!res.ok || !res.body || !contentType.includes('text/event-stream')) {
        // 老后端 / 代理不支持 SSE：回退到一次性接口，保证功能可用
        const fallback = await post<TransformResponse>(`/api/docs/${activeDoc.id}/transform`, body);
        if (!alive()) return;
        setResult(fallback);
        push('ok', fallback.chunks > 1 ? `长文档已分 ${fallback.chunks} 块处理完成` : `${ACTION_LABEL[action]}完成`);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let donePayload: { text?: string; chunks?: number; usage?: TokenUsage; truncated?: boolean; provider?: ProviderInfo } | null = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const parsedFrame = parseSseFrame(frame);
          if (parsedFrame) {
            const data = (parsedFrame.data ?? {}) as Record<string, unknown>;
            if (parsedFrame.event === 'meta') {
              setStreamMeta({
                chunks: Number(data.chunks ?? 1),
                truncated: Boolean(data.truncated),
                provider: data.provider as ProviderInfo | undefined,
                chars: Number(data.chars ?? 0),
              });
            } else if (parsedFrame.event === 'progress') {
              setStreamProgress({
                phase: String(data.phase) === 'merge' ? 'merge' : 'chunk',
                index: Number(data.index ?? 0),
                total: Number(data.total ?? 0),
              });
            } else if (parsedFrame.event === 'delta') {
              accumulated += String(data.text ?? '');
              flush();
            } else if (parsedFrame.event === 'done') {
              if (typeof data.text === 'string' && data.text.length >= accumulated.length) accumulated = data.text;
              donePayload = {
                text: accumulated,
                chunks: Number(data.chunks ?? 1),
                usage: data.usage as TokenUsage | undefined,
                truncated: Boolean(data.truncated),
                provider: data.provider as ProviderInfo | undefined,
              };
            } else if (parsedFrame.event === 'error') {
              throw new Error(String(data.message ?? '生成失败'));
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }

      if (!alive()) return;
      flush(true);
      const chunks = donePayload?.chunks ?? streamMeta?.chunks ?? 1;
      const provider = donePayload?.provider ?? streamMeta?.provider;
      setResult({
        text: accumulated,
        chunks,
        usage: donePayload?.usage,
        truncated: donePayload?.truncated ?? streamMeta?.truncated,
        provider,
      });
      if (accumulated.trim()) {
        push('ok', chunks > 1 ? `长文档已分 ${chunks} 块流式完成` : `${ACTION_LABEL[action]}完成`);
      } else {
        push('info', '模型没有返回内容，可以换个模型或动作重试');
      }
    } catch (err) {
      if (!alive()) return;
      if (isAbortError(err)) {
        if (accumulated.trim()) {
          setResult({
            text: `${accumulated}\n\n---\n> 已取消生成，以上是已生成的部分内容。`,
            chunks: streamMeta?.chunks ?? 1,
            provider: streamMeta?.provider,
          });
          push('info', '已取消生成，保留已生成的内容');
        } else {
          push('info', '已取消生成');
        }
      } else if (accumulated.trim()) {
        setResult({
          text: `${accumulated}\n\n---\n> 生成中断：${errText(err)}`,
          chunks: streamMeta?.chunks ?? 1,
          provider: streamMeta?.provider,
        });
        push('err', errText(err));
      } else {
        push('err', errText(err));
      }
    } finally {
      if (alive()) {
        abortRef.current = null;
        setRunning(false);
        setStreamProgress(null);
      }
    }
  };

  const cancelTransform = () => {
    abortRef.current?.abort();
  };

  const copyResult = async () => {
    if (!result) return;
    const ok = await copyText(result.text);
    push(ok ? 'ok' : 'err', ok ? '结果已复制到剪贴板' : '复制失败，请手动选择复制');
  };

  const copyDocText = async () => {
    if (!activeDoc) return;
    const ok = await copyText(activeDoc.text);
    push(ok ? 'ok' : 'err', ok ? '正文已复制' : '复制失败');
  };

  const doExport = async () => {
    if (!result || !activeDoc) return;
    setExporting(true);
    try {
      const res = await post<ExportResponse>(`/api/docs/${activeDoc.id}/export`, {
        format: exportFormat,
        content: result.text,
        includeSource,
        name: `${baseName(activeDoc.name)}-${ACTION_LABEL[action]}`,
        action,
        instruction: instruction.trim() || undefined,
        usage: result.usage,
        provider: result.provider,
      });
      setExported(res);
      const label = EXPORT_OPTIONS.find((option) => option.value === exportFormat)?.label ?? exportFormat;
      push('ok', `已导出 ${label.split('（')[0]}：${res.name}`);
      const anchor = document.createElement('a');
      anchor.href = res.url;
      anchor.download = res.name;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } catch (err) {
      push('err', `导出失败：${errText(err)}`);
    } finally {
      setExporting(false);
    }
  };

  const savePasted = async () => {
    if (!activeDoc) return;
    if (!pasteText.trim()) {
      push('err', '先粘贴正文内容');
      return;
    }
    setPasting(true);
    try {
      const normalized = autoParagraphOn ? autoParagraph(pasteText) : pasteText;
      const updated = await patch<DocRecord>(`/api/docs/${activeDoc.id}`, { text: normalized });
      setActiveDoc(updated);
      setPasteText('');
      await loadDocs();
      push('ok', autoParagraphOn ? `正文已保存并按句子自动分段（${normalized.split('\n\n').length} 段）` : '正文已保存，现在可以做摘要 / 翻译等动作了');
    } catch (err) {
      push('err', `保存正文失败：${errText(err)}`);
    } finally {
      setPasting(false);
    }
  };

  const createPastedDoc = async () => {
    if (!newPasteText.trim()) {
      push('err', '请粘贴正文内容');
      return;
    }
    try {
      const created = await post<DocRecord>('/api/docs/paste', {
        name: newPasteName.trim() || undefined,
        text: newPasteText,
      });
      setPasteOpen(false);
      setNewPasteText('');
      setNewPasteName('');
      await loadDocs();
      setSelectedId(created.id);
      push('ok', '已新建粘贴文档');
    } catch (err) {
      push('err', `新建失败：${errText(err)}`);
    }
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await del(`/api/docs/${pendingDelete.id}`);
      push('ok', `已删除「${pendingDelete.name}」`);
      if (selectedId === pendingDelete.id) {
        setSelectedId(null);
        setActiveDoc(null);
        setResult(null);
        setExported(null);
      }
      setPendingDelete(null);
      await loadDocs();
    } catch (err) {
      push('err', `删除失败：${errText(err)}`);
    } finally {
      setDeleting(false);
    }
  };

  const totalChars = docs.reduce((sum, doc) => sum + (doc.chars || 0), 0);
  const extractedCount = docs.filter((doc) => doc.hasText).length;
  const hasText = Boolean(activeDoc?.text.trim());
  const previewText =
    activeDoc && !expanded && activeDoc.text.length > PREVIEW_CHARS
      ? activeDoc.text.slice(0, PREVIEW_CHARS)
      : activeDoc?.text ?? '';
  const displayText = running ? streamText : result?.text ?? '';
  const activeProvider = running ? streamMeta?.provider : result?.provider;
  const activeChunks = running ? streamMeta?.chunks ?? 0 : result?.chunks ?? 0;
  const usageTokens = result?.usage?.totalTokens;
  const canExpandPreview = Boolean(activeDoc && (activeDoc.text.length > PREVIEW_CHARS || activeDoc.text.split('\n').length > 24));
  const activeMeta = activeDoc?.meta ?? {};
  const sheetList = Array.isArray(activeMeta.sheets)
    ? (activeMeta.sheets as Array<{ name?: string; rows?: number; cols?: number }>)
    : [];
  const sheetDetail = sheetList.map((sheet) => `${sheet.name ?? '?'}：${sheet.rows ?? '?'} 行 × ${sheet.cols ?? '?'} 列`).join('\n');
  const needsOcr = Boolean(activeMeta.needsOcr);

  return (
    <div className="page docs-page">
      <div className="docs-stats">
        <Chip icon="doc">{docs.length} 份文档</Chip>
        <Chip tone={extractedCount ? 'ok' : 'default'} icon="check">
          {extractedCount} 份已抽取正文
        </Chip>
        <Chip icon="cpu">{totalChars.toLocaleString('zh-CN')} 字</Chip>
        <span className="spacer" />
        <Button size="sm" variant="ghost" icon="refresh" loading={listLoading} onClick={() => void loadDocs()}>
          刷新
        </Button>
        <Button size="sm" variant="ghost" icon="spark" onClick={() => setPasteOpen(true)}>
          粘贴正文新建
        </Button>
      </div>

      <div className="split docs-split">
        {/* ---------------- 左：上传 + 列表 ---------------- */}
        <div className="stack">
          <Card title={<><Icon name="upload" size={16} /> 上传文档</>} extra={<span className="tiny muted">多选 / 拖拽</span>}>
            <div className="docs-upload-card">
              <div
                className={`dropzone ${dragOver ? 'over' : ''}`}
                onClick={pickFiles}
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragOver(false);
                  void doUpload(Array.from(event.dataTransfer.files ?? []));
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') pickFiles();
                }}
              >
                <span className="dropzone-icon">
                  {uploading ? <span className="spinner" /> : <Icon name="upload" size={16} />}
                </span>
                <span className="dropzone-title">
                  {uploading ? '正在上传并本地解析…' : dragOver ? '松手即可上传' : '点击选择文件，或把文件拖到这里'}
                </span>
                <span className="dropzone-hint">
                  支持 PDF / Word / Excel / PPT / Markdown / TXT / CSV / 代码文本；全部在本地解析，不上传云端。
                  老版 .doc/.xls/.ppt 请先另存新格式。
                </span>
              </div>
              <input
                ref={inputRef}
                type="file"
                multiple
                accept={ACCEPT}
                style={{ display: 'none' }}
                onChange={(event) => void doUpload(Array.from(event.target.files ?? []))}
              />
            </div>
          </Card>

          <Card
            title={<><Icon name="book" size={16} /> 文档列表</>}
            extra={<span className="tiny muted">{docs.length ? `共 ${docs.length} 份` : ''}</span>}
          >
            {listError ? (
              <div className="doc-warning">
                <div className="doc-warning-title">加载文档列表失败</div>
                <div className="tiny">{listError}</div>
                <div className="row">
                  <Button size="sm" icon="refresh" onClick={() => void loadDocs()}>
                    重试
                  </Button>
                </div>
              </div>
            ) : listLoading && !docs.length ? (
              <div className="stack">
                {[0, 1, 2].map((key) => (
                  <div key={key} className="skeleton dc-skeleton" />
                ))}
              </div>
            ) : !docs.length ? (
              <Empty
                icon="doc"
                title="还没有文档"
                description="上传 PDF / Word / Excel / PPT / Markdown / 文本，解析后即可摘要、翻译、抽信息。"
                action={
                  <Button variant="primary" icon="upload" onClick={pickFiles} loading={uploading}>
                    上传文档
                  </Button>
                }
              />
            ) : (
              <div className="docs-list">
                {docs.map((doc) => (
                  <div
                    key={doc.id}
                    className={`doc-item ${doc.id === selectedId ? 'active' : ''}`}
                    onClick={() => setSelectedId(doc.id)}
                    role="button"
                    tabIndex={0}
                    aria-current={doc.id === selectedId ? 'true' : undefined}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') setSelectedId(doc.id);
                    }}
                  >
                    <div className="doc-icon" title={KIND_HINT[doc.kind] ?? doc.kind}>
                      {KIND_LABEL[doc.kind] ?? '?'}
                    </div>
                    <div className="doc-main">
                      <div className="doc-name" title={doc.name}>
                        {doc.name}
                      </div>
                      <div className="doc-meta-line">
                        <span>{formatBytes(doc.size)}</span>
                        <span>·</span>
                        <span>{doc.chars.toLocaleString('zh-CN')} 字</span>
                        <span>·</span>
                        <span>{formatRelative(doc.createdAt)}</span>
                        {doc.hasText ? null : (
                          <span
                            className="doc-warn-tag"
                            title={doc.meta?.needsOcr ? '图片型 PDF，需要 OCR 或粘贴正文' : '没有抽取到正文，可粘贴正文后使用'}
                          >
                            {doc.meta?.needsOcr ? '需 OCR' : '未抽取'}
                          </span>
                        )}
                        {doc.meta?.sheetCount ? <span>· {String(doc.meta.sheetCount)} 表</span> : null}
                        {doc.meta?.slides ? <span>· {String(doc.meta.slides)} 页</span> : null}
                      </div>
                    </div>
                    <div className="doc-item-actions">
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="trash"
                        title="删除文档"
                        onClick={(event) => {
                          event.stopPropagation();
                          setPendingDelete(doc);
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>

        {/* ---------------- 右：预览 + 动作 + 结果 ---------------- */}
        <div className="stack docs-preview-col">
          <Card
            title={<><Icon name="eye" size={16} /> 文档预览</>}
            extra={
              activeDoc ? (
                <div className="row">
                  <span className="tiny muted">
                    {KIND_LABEL[activeDoc.kind] ?? '?'} · {formatBytes(activeDoc.size)}
                  </span>
                  {hasText ? (
                    <Button size="sm" variant="ghost" icon="copy" onClick={() => void copyDocText()}>
                      复制正文
                    </Button>
                  ) : null}
                </div>
              ) : null
            }
          >
            {docLoading ? (
              <div className="running-hint">
                <span className="spinner" /> 正在加载正文…
              </div>
            ) : docError ? (
              <div className="doc-warning">
                <div className="doc-warning-title">加载正文失败</div>
                <div className="tiny">{docError}</div>
              </div>
            ) : !activeDoc ? (
              <Empty
                icon="eye"
                title="选中文档查看预览"
                description="从左侧列表选择一份文档，这里会显示抽取到的正文。"
              />
            ) : (
              <div className="doc-preview-body">
                <div className="doc-detail-head">
                  <div className="doc-detail-title">
                    <strong title={activeDoc.name}>{activeDoc.name}</strong>
                    <span className="tiny muted" title={sheetDetail || undefined}>
                      {formatBytes(activeDoc.size)} · {activeDoc.text.length.toLocaleString('zh-CN')} 字 ·{' '}
                      {formatRelative(activeDoc.createdAt)}
                      {activeMeta.pages
                        ? ` · ${String(activeMeta.pages)} 页${
                            activeMeta.pagesWithText ? `（${String(activeMeta.pagesWithText)} 页有文字）` : ''
                          }`
                        : ''}
                      {activeMeta.sheetCount
                        ? ` · ${String(activeMeta.sheetCount)} 个工作表 · 共 ${Number(activeMeta.totalRows ?? 0).toLocaleString('zh-CN')} 行${
                            activeMeta.totalCols ? ` / ${String(activeMeta.totalCols)} 列` : ''
                          }`
                        : ''}
                      {activeMeta.slides ? ` · ${String(activeMeta.slides)} 页幻灯片` : ''}
                    </span>
                  </div>
                  {needsOcr ? (
                    <Chip tone="warn" icon="bolt">
                      需 OCR
                    </Chip>
                  ) : null}
                </div>

                {hasText ? (
                  <>
                    <div className={`doc-text ${expanded ? 'expanded' : ''}`}>{previewText}</div>
                    {canExpandPreview ? (
                      <div className="row" style={{ marginTop: 8 }}>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={expanded ? 'close' : 'eye'}
                          onClick={() => setExpanded((prev) => !prev)}
                        >
                          {expanded ? '收起正文' : `展开全文（共 ${activeDoc.text.length.toLocaleString('zh-CN')} 字）`}
                        </Button>
                        {!expanded ? (
                          <span className="tiny muted">预览区超出高度可滚动，点「展开全文」看完整内容</span>
                        ) : null}
                      </div>
                    ) : null}
                  </>
                ) : (
                  <div className="doc-warning">
                    <div className="doc-warning-title">
                      {needsOcr ? '扫描版 PDF：需要 OCR 或粘贴正文' : '这份文档还没有抽取到正文'}
                    </div>
                    <div className="tiny">
                      {String(activeMeta.warning ?? '可能是扫描件、图片型文件或暂不支持的格式。')}
                    </div>
                    {needsOcr ? (
                      <ul className="doc-warning-list">
                        <li>这是图片型 PDF，本地解析只能读到页面结构、读不到文字。</li>
                        <li>最省事：用系统/在线 OCR 识别后，把正文粘贴到下面的输入框。</li>
                        <li>已 OCR 的文本可直接粘贴：打开「自动分段」会按句子拆段，模型理解更准。</li>
                        <li>或者换一份带文本层的 PDF / Word / Markdown 重新上传。</li>
                      </ul>
                    ) : null}
                    <div className="row doc-paste-tools">
                      <Switch on={autoParagraphOn} onChange={setAutoParagraphOn} />
                      <span className="tiny muted">自动分段（OCR 文本按句子拆段）</span>
                      {pasteText.trim() ? (
                        <span className="tiny muted">· 约 {autoParagraphOn ? autoParagraph(pasteText).split('\n\n').length : pasteText.split('\n\n').length} 段</span>
                      ) : null}
                    </div>
                    <textarea
                      className="textarea"
                      rows={5}
                      placeholder="把正文粘贴到这里，保存后即可做摘要 / 翻译 / 抽取…"
                      value={pasteText}
                      onChange={(event) => setPasteText(event.target.value)}
                    />
                    <div className="row">
                      <Button size="sm" variant="primary" icon="check" loading={pasting} onClick={() => void savePasted()}>
                        保存正文
                      </Button>
                      <span className="tiny muted">也可以删除后换成 txt / md 再上传</span>
                    </div>
                  </div>
                )}
              </div>
            )}
          </Card>

          <Card title={<><Icon name="spark" size={16} /> 文档动作</>}>
            <div className="dc-form">
              <div className="dc-actions">
                {ACTIONS.map((item) => (
                  <Button
                    key={item.value}
                    size="sm"
                    variant={item.value === action ? 'primary' : 'default'}
                    aria-pressed={item.value === action}
                    onClick={() => setAction(item.value)}
                  >
                    {item.label}
                  </Button>
                ))}
              </div>
              <div className="dc-picker">
                <span className="tiny muted">处理模型</span>
                <ModelPicker capability="chat" value={model} onChange={setModel} compact allowEmpty />
              </div>
              <Field label={action === 'ask' ? '你的问题' : '补充要求（可选）'} hint={ACTION_HINT[action]}>
                <textarea
                  className="textarea"
                  rows={2}
                  placeholder={INSTRUCTION_PLACEHOLDER[action]}
                  value={instruction}
                  onChange={(event) => setInstruction(event.target.value)}
                />
              </Field>
              {action === 'translate' ? (
                <Field label="目标语言">
                  <select className="select" value={targetLang} onChange={(event) => setTargetLang(event.target.value)}>
                    {TARGET_LANGS.map((lang) => (
                      <option key={lang} value={lang}>
                        {lang}
                      </option>
                    ))}
                  </select>
                </Field>
              ) : null}
              <div className="dc-foot">
                <Button
                  variant="primary"
                  icon="spark"
                  loading={running}
                  disabled={!activeDoc || !hasText}
                  onClick={() => void runTransform()}
                  title={!activeDoc ? '先选择一份文档' : !hasText ? '这份文档还没有正文' : undefined}
                >
                  开始{ACTION_LABEL[action]}
                </Button>
                <span className="tiny muted">
                  {running ? '模型处理中，长文档会自动分块…' : '长文档（>2.4 万字）自动分块后汇总'}
                </span>
              </div>
            </div>
          </Card>

          {running || result ? (
            <Card
              title={<><Icon name="doc" size={16} /> 生成结果</>}
              extra={
                running ? (
                  <Button size="sm" variant="ghost" icon="stop" onClick={cancelTransform} title="停止生成（已生成的内容会保留）">
                    取消
                  </Button>
                ) : (
                  <div className="row dc-export-row">
                    <Button size="sm" variant="ghost" icon="copy" onClick={() => void copyResult()}>
                      复制
                    </Button>
                    <label className="dc-source-toggle" title="导出时附带原文对照（md/txt 追加原文区块，json 增加 sourceText）">
                      <Switch on={includeSource} onChange={setIncludeSource} />
                      <span className="tiny muted">原文对照</span>
                    </label>
                    <select
                      className="select dc-export-select"
                      value={exportFormat}
                      onChange={(event) => setExportFormat(event.target.value as ExportFormat)}
                      title="选择导出格式"
                      aria-label="导出格式"
                    >
                      {EXPORT_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value} title={option.hint}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                    <Button size="sm" variant="ghost" icon="download" loading={exporting} onClick={() => void doExport()}>
                      导出
                    </Button>
                  </div>
                )
              }
            >
              <div className="result-meta">
                <Chip tone="accent" icon="spark">
                  {running ? `生成中 · ${ACTION_LABEL[action]}` : ACTION_LABEL[action]}
                </Chip>
                {running && streamProgress ? (
                  <Chip icon="cpu">
                    {streamProgress.phase === 'merge'
                      ? '汇总分块结果'
                      : `分块 ${streamProgress.index}/${streamProgress.total}`}
                  </Chip>
                ) : null}
                {activeChunks > 1 ? <Chip icon="cpu">{activeChunks} 块</Chip> : null}
                {!running && usageTokens ? <Chip icon="bolt">{usageTokens.toLocaleString('zh-CN')} tokens</Chip> : null}
                {activeProvider ? (
                  <Chip tone={activeProvider.demo ? 'warn' : 'ok'}>
                    {activeProvider.demo ? '演示引擎' : activeProvider.name} · {activeProvider.label}
                  </Chip>
                ) : null}
                {!running && result?.truncated ? <Chip tone="warn">超长已截断</Chip> : null}
              </div>
              <div className="result-body" aria-live="polite" aria-busy={running ? 'true' : undefined}>
                {displayText ? (
                  <Markdown text={displayText} />
                ) : (
                  <div className="running-hint">
                    <span className="spinner" /> 正在等待模型返回第一段内容…
                  </div>
                )}
                {running && displayText ? <span className="dc-caret" aria-hidden="true" /> : null}
              </div>
              {!running && exported ? (
                <div className="result-export">
                  <a className="result-link" href={exported.url} target="_blank" rel="noreferrer">
                    <Icon name="download" size={13} />
                    {exported.name}
                  </a>
                </div>
              ) : null}
            </Card>
          ) : null}
        </div>
      </div>

      {/* 粘贴正文新建 */}
      <Modal
        open={pasteOpen}
        title="粘贴正文新建文档"
        onClose={() => setPasteOpen(false)}
        width={640}
        footer={
          <>
            <Button variant="ghost" onClick={() => setPasteOpen(false)}>
              取消
            </Button>
            <Button variant="primary" icon="check" onClick={() => void createPastedDoc()}>
              新建文档
            </Button>
          </>
        }
      >
        <div className="stack">
          <Field label="文档名称（可选）">
            <input
              className="input"
              placeholder="例如：会议记录.txt"
              value={newPasteName}
              onChange={(event) => setNewPasteName(event.target.value)}
            />
          </Field>
          <Field label="正文" hint="适合扫描版 PDF、网页复制、聊天记录等没有文件来源的内容">
            <textarea
              className="textarea"
              rows={10}
              placeholder="把正文粘贴到这里…"
              value={newPasteText}
              onChange={(event) => setNewPasteText(event.target.value)}
            />
          </Field>
        </div>
      </Modal>

      {/* 删除确认 */}
      <Modal
        open={Boolean(pendingDelete)}
        title="删除文档"
        onClose={() => setPendingDelete(null)}
        width={460}
        footer={
          <>
            <Button variant="ghost" onClick={() => setPendingDelete(null)}>
              取消
            </Button>
            <Button variant="danger" icon="trash" loading={deleting} onClick={() => void confirmDelete()}>
              确认删除
            </Button>
          </>
        }
      >
        <div className="stack">
          <div>
            确定删除「<strong>{pendingDelete?.name}</strong>」吗？
          </div>
          <div className="tiny muted">文档记录与上传的原文件都会从本地删除，操作不可撤销。</div>
        </div>
      </Modal>
    </div>
  );
}
