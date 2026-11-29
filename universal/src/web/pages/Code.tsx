import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { api, del, formatBytes, formatRelative, get, post } from '../lib/api.ts';
import { Button, Card, Chip, Empty, Field, Modal, Switch, copyText, useToast } from '../components/ui.tsx';
import { Icon } from '../components/icons.tsx';
import { ModelPicker, type ModelSelection } from '../components/ModelPicker.tsx';
import { Markdown } from '../components/Markdown.tsx';
import type { TokenUsage } from '../../shared/types.ts';
import '../styles/docs-code.css';

/**
 * 代码工作室页面（owner: docs-code）
 * 左：workspace/ 文件树；中：文本编辑器（Ctrl+S 保存）+ 运行输出；右：AI 辅助面板。
 * 所有文件操作走后端 /api/code/*，路径由服务端用 resolveInside 限制在 workspace 内。
 */

interface TreeEntry {
  name: string;
  path: string;
  type: 'dir' | 'file';
  size?: number;
  ext?: string;
  mtime?: number;
}

interface TreeResponse {
  path: string;
  parent: string | null;
  entries: TreeEntry[];
  total: number;
  truncated: boolean;
  hidden: number;
}

interface FileResponse {
  path: string;
  name: string;
  size: number;
  ext: string;
  language: string;
  encoding: string;
  content: string;
  mtime: number;
  runnable: boolean;
  runner: string | null;
}

interface RunResponse {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  durationMs: number;
  timedOut: boolean;
  command: string;
  runner?: string;
  timeoutMs?: number;
  path?: string;
  error?: string;
}

interface AssistResponse {
  text: string;
  action: string;
  path: string;
  patch?: { type: 'diff' | 'replace'; content: string; path: string };
  usage?: TokenUsage;
  provider?: { id: string; name: string; model: string; label: string; demo: boolean };
  truncated?: boolean;
}

/** /api/code/apply-preview 的返回：只在内存里合并，不写盘 */
interface DiffPreview {
  path?: string;
  ok: boolean;
  multi?: boolean;
  content?: string;
  appliedHunks?: number;
  rejectedHunks?: number;
  added?: number;
  removed?: number;
  conflicts?: Array<{ hunk: number; reason: string }>;
  originalChars?: number;
  resultChars?: number;
  files?: DiffFileSummary[];
  totals?: { files: number; appliedHunks: number; rejectedHunks: number; added: number; removed: number };
  /** 本次预览对应的 diff 原文与预览时的磁盘内容（应用时做陈旧校验） */
  diff?: string;
  baseContent?: string;
}

interface DiffFileSummary {
  path: string;
  exists?: boolean;
  ok: boolean;
  appliedHunks: number;
  rejectedHunks: number;
  added: number;
  removed: number;
  conflicts: Array<{ hunk: number; reason: string }>;
  originalChars?: number;
  resultChars?: number;
}

/* ------------------------------ 轻量语法着色（无依赖，单遍正则） ------------------------------ */

const HIGHLIGHT_LANGS = new Set(['javascript', 'typescript', 'python', 'json', 'go', 'rust', 'java', 'shell', 'sql']);

const KEYWORDS: Record<string, Set<string>> = {
  javascript: new Set([
    'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete', 'do', 'else', 'export',
    'extends', 'finally', 'for', 'from', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new',
    'of', 'return', 'static', 'super', 'switch', 'this', 'throw', 'try', 'typeof', 'var', 'while', 'yield',
    'async', 'await', 'interface', 'type', 'enum', 'implements', 'private', 'public', 'protected', 'readonly',
    'true', 'false', 'null', 'undefined', 'void', 'as',
  ]),
  typescript: new Set([
    'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete', 'do', 'else', 'export',
    'extends', 'finally', 'for', 'from', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new',
    'of', 'return', 'static', 'super', 'switch', 'this', 'throw', 'try', 'typeof', 'var', 'while', 'yield',
    'async', 'await', 'interface', 'type', 'enum', 'implements', 'private', 'public', 'protected', 'readonly',
    'true', 'false', 'null', 'undefined', 'void', 'as', 'satisfies', 'namespace', 'declare', 'abstract',
  ]),
  python: new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else',
    'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not',
    'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield', 'True', 'False', 'None', 'self',
  ]),
  json: new Set(['true', 'false', 'null']),
  go: new Set([
    'package', 'import', 'func', 'var', 'const', 'type', 'struct', 'interface', 'map', 'chan', 'go', 'defer',
    'return', 'if', 'else', 'for', 'range', 'switch', 'case', 'default', 'break', 'continue', 'fallthrough',
    'nil', 'true', 'false', 'select', 'goto',
  ]),
  rust: new Set([
    'fn', 'let', 'mut', 'pub', 'use', 'mod', 'struct', 'enum', 'impl', 'trait', 'for', 'while', 'loop', 'if',
    'else', 'match', 'return', 'self', 'Self', 'super', 'crate', 'async', 'await', 'move', 'ref', 'where',
    'dyn', 'unsafe', 'extern', 'const', 'static', 'true', 'false', 'None', 'Some', 'Ok', 'Err',
  ]),
  java: new Set([
    'public', 'private', 'protected', 'class', 'interface', 'enum', 'extends', 'implements', 'new', 'return',
    'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'try', 'catch', 'finally',
    'throw', 'throws', 'static', 'final', 'void', 'int', 'long', 'double', 'float', 'boolean', 'char',
    'this', 'super', 'true', 'false', 'null', 'import', 'package', 'abstract', 'synchronized', 'instanceof',
    'record', 'var',
  ]),
  shell: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'do', 'done', 'case', 'esac', 'function', 'return',
    'local', 'export', 'readonly', 'in', 'select', 'until', 'break', 'continue', 'true', 'false',
  ]),
  sql: new Set([
    'select', 'from', 'where', 'join', 'left', 'right', 'inner', 'outer', 'on', 'group', 'by', 'order',
    'having', 'limit', 'offset', 'insert', 'into', 'values', 'update', 'set', 'delete', 'create', 'table',
    'alter', 'drop', 'index', 'view', 'as', 'and', 'or', 'not', 'null', 'is', 'in', 'exists', 'between',
    'like', 'distinct', 'union', 'all', 'case', 'when', 'then', 'else', 'end', 'primary', 'key', 'foreign',
    'references', 'default', 'int', 'text', 'varchar', 'count', 'sum', 'avg', 'min', 'max',
  ]),
};

function escapeHtml(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 高亮性能保护：>120k 字符跳过；>60k 字符降级为「只给注释/字符串着色」 */
const HIGHLIGHT_SKIP_CHARS = 120_000;
const HIGHLIGHT_DEGRADED_CHARS = 60_000;

/** 单遍正则着色：注释 / 字符串 / 数字 / 关键字；其余原样转义。 */
function highlightCode(code: string, language: string): string {
  if (code.length > HIGHLIGHT_SKIP_CHARS) return escapeHtml(code);
  const degraded = code.length > HIGHLIGHT_DEGRADED_CHARS;
  const keywords = KEYWORDS[language] ?? new Set<string>();
  const hashComment = language === 'python' || language === 'shell';
  const sqlComment = language === 'sql';
  const commentSource = hashComment ? '#[^\\n]*' : sqlComment ? '--[^\\n]*|/\\*[\\s\\S]*?\\*/' : '//[^\\n]*|/\\*[\\s\\S]*?\\*/';
  const stringSource = '"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'|`(?:\\\\.|[^`\\\\])*`';
  const patternSource = degraded
    ? `(${commentSource})|(${stringSource})`
    : `(${commentSource})|(${stringSource})|(\\b\\d+(?:\\.\\d+)?\\b)|(\\b[A-Za-z_$][\\w$]*\\b)`;
  const tokenPattern = new RegExp(patternSource, 'g');
  let out = '';
  let cursor = 0;
  for (const match of code.matchAll(tokenPattern)) {
    const index = match.index ?? 0;
    out += escapeHtml(code.slice(cursor, index));
    const [text, comment, string, number, word] = match;
    if (comment) out += `<span class="tok-c">${escapeHtml(comment)}</span>`;
    else if (string) out += `<span class="tok-s">${escapeHtml(string)}</span>`;
    else if (!degraded && number) out += `<span class="tok-n">${escapeHtml(number)}</span>`;
    else if (!degraded && word) out += keywords.has(word) ? `<span class="tok-k">${escapeHtml(word)}</span>` : escapeHtml(word);
    else out += escapeHtml(text);
    cursor = index + text.length;
  }
  out += escapeHtml(code.slice(cursor));
  return out || ' ';
}

const AI_ACTIONS = [
  { value: 'explain', label: '解释' },
  { value: 'review', label: '审查' },
  { value: 'refactor', label: '重构' },
  { value: 'tests', label: '生成测试' },
  { value: 'complete', label: '补全' },
] as const;

type AiAction = (typeof AI_ACTIONS)[number]['value'];

const AI_LABEL: Record<AiAction, string> = {
  explain: '解释',
  review: '审查',
  refactor: '重构',
  tests: '生成测试',
  complete: '补全',
};

const AI_HINT: Record<AiAction, string> = {
  explain: '说明文件做什么、关键流程与潜在问题',
  review: '按严重程度列出 bug / 风险 / 改进点',
  refactor: '给出重构要点 + unified diff 补丁',
  tests: '生成覆盖正常与边界路径的测试文件',
  complete: '补全 TODO、空函数与被截断的逻辑',
};

const EXAMPLE_PY = `# 星巢代码工作室 · 示例脚本
# 修改后按 Ctrl+S 保存，再点「运行」看下方输出。

def main() -> None:
    print("你好，星巢！")
    for i in range(1, 4):
        print(f"第 {i} 次循环")


if __name__ == "__main__":
    main()
`;

const TEMPLATES = [
  { value: 'empty', label: '空文件', content: '' },
  { value: 'python', label: 'Python 脚本', content: EXAMPLE_PY },
  {
    value: 'js',
    label: 'JavaScript 脚本',
    content: `// 星巢代码工作室 · JavaScript 示例\nconst items = [1, 2, 3];\nconsole.log('sum =', items.reduce((a, b) => a + b, 0));\n`,
  },
  {
    value: 'ts',
    label: 'TypeScript 脚本',
    content: `// 星巢代码工作室 · TypeScript 示例\nconst greet = (name: string): string => \`你好，\${name}\`;\nconsole.log(greet('星巢'));\n`,
  },
  {
    value: 'md',
    label: 'Markdown 笔记',
    content: `# 新笔记\n\n- [ ] 第一个待办\n`,
  },
];

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parentOf(rel: string): string {
  return rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
}

export default function CodePage(_props: { params: URLSearchParams }) {
  const { push } = useToast();

  const [tree, setTree] = useState<TreeResponse | null>(null);
  const [treePath, setTreePath] = useState('');
  const [treeLoading, setTreeLoading] = useState(true);
  const [treeError, setTreeError] = useState<string>();
  const [pathInput, setPathInput] = useState('');
  const initialPath = _props.params.get('path');

  const [selected, setSelected] = useState<FileResponse | null>(null);
  const [content, setContent] = useState('');
  const [dirty, setDirty] = useState(false);
  const [fileLoading, setFileLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const [running, setRunning] = useState(false);
  const [runResult, setRunResult] = useState<RunResponse | null>(null);

  const [aiAction, setAiAction] = useState<AiAction>('explain');
  const [aiInstruction, setAiInstruction] = useState('');
  const [model, setModel] = useState<ModelSelection | undefined>(undefined);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiResult, setAiResult] = useState<AssistResponse | null>(null);
  const [codeWrap, setCodeWrap] = useState(false);

  const [newOpen, setNewOpen] = useState(false);
  const [newPath, setNewPath] = useState('');
  const [template, setTemplate] = useState('python');
  const [creating, setCreating] = useState(false);
  const [creatingExample, setCreatingExample] = useState(false);

  const [pendingOpen, setPendingOpen] = useState<TreeEntry | null>(null);
  const [delTarget, setDelTarget] = useState<TreeEntry | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [mkdirOpen, setMkdirOpen] = useState(false);
  const [mkdirPath, setMkdirPath] = useState('');
  const [mkdirCreating, setMkdirCreating] = useState(false);
  const [renameTarget, setRenameTarget] = useState<TreeEntry | null>(null);
  const [renamePath, setRenamePath] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [copyTarget, setCopyTarget] = useState<TreeEntry | null>(null);
  const [copyPath, setCopyPath] = useState('');
  const [copying, setCopying] = useState(false);

  const [diffPreview, setDiffPreview] = useState<DiffPreview | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffApplying, setDiffApplying] = useState(false);
  const [hlOn, setHlOn] = useState(false);

  const [activeLine, setActiveLine] = useState(1);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const highlightRef = useRef<HTMLPreElement>(null);

  const pingDorm = useCallback(() => {
    void post('/api/dorm/progress', { kind: 'code' }).catch(() => {
      /* 宿舍进度失败不影响主流程 */
    });
  }, []);

  const loadTree = useCallback(async (dir: string) => {
    setTreeLoading(true);
    setTreeError(undefined);
    try {
      const res = await get<TreeResponse>(`/api/code/tree?path=${encodeURIComponent(dir)}`);
      setTree(res);
      setTreePath(res.path);
      setPathInput(res.path);
    } catch (err) {
      setTreeError(errText(err));
    } finally {
      setTreeLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTree('');
  }, [loadTree]);

  // 支持 #/code?path=src/demo.py 深链：先打开文件并展开所在目录
  const deepLinkedRef = useRef(false);
  useEffect(() => {
    if (!initialPath || deepLinkedRef.current) return;
    deepLinkedRef.current = true;
    void openFile(initialPath);
    void loadTree(parentOf(initialPath));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPath]);

  const openFile = useCallback(async (filePath: string) => {
    setFileLoading(true);
    try {
      const file = await get<FileResponse>(`/api/code/file?path=${encodeURIComponent(filePath)}`);
      setSelected(file);
      setContent(file.content);
      setDirty(false);
      setRunResult(null);
      setAiResult(null);
      setPathInput(file.path);
    } catch (err) {
      push('err', `打开文件失败：${errText(err)}`);
    } finally {
      setFileLoading(false);
    }
  }, [push]);

  const requestOpenFile = (entry: TreeEntry) => {
    if (dirty && selected && selected.path !== entry.path) {
      setPendingOpen(entry);
      return;
    }
    void openFile(entry.path);
  };

  const saveFile = useCallback(async () => {
    if (!selected || saving) return;
    setSaving(true);
    try {
      const res = await api<{ ok: boolean; path: string; size: number; created: boolean; backup?: string }>(
        '/api/code/file',
        { method: 'PUT', json: { path: selected.path, content } },
      );
      setDirty(false);
      setSelected((prev) => (prev ? { ...prev, content, size: res.size, mtime: Date.now() } : prev));
      push('ok', `已保存 ${res.path}${res.backup ? '（旧版本已备份）' : ''}`);
      pingDorm();
      if (parentOf(selected.path) === treePath) void loadTree(treePath);
    } catch (err) {
      push('err', `保存失败：${errText(err)}`);
    } finally {
      setSaving(false);
    }
  }, [selected, content, saving, push, pingDorm, loadTree, treePath]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        if (!selected) return;
        event.preventDefault();
        void saveFile();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, saveFile]);

  const runFile = async () => {
    if (!selected || running) return;
    if (dirty) await saveFile();
    setRunning(true);
    setRunResult(null);
    try {
      const res = await post<RunResponse>('/api/code/run', { path: selected.path });
      setRunResult(res);
      const message = res.ok
        ? `运行成功（${res.durationMs}ms）`
        : res.timedOut
          ? '运行超时（30s），进程已终止'
          : `运行失败（退出码 ${res.code ?? '无'}）`;
      push(res.ok ? 'ok' : 'err', message);
      pingDorm();
    } catch (err) {
      push('err', `运行失败：${errText(err)}`);
    } finally {
      setRunning(false);
    }
  };

  const runAssist = async () => {
    if (!selected || aiBusy) return;
    setAiBusy(true);
    setAiResult(null);
    try {
      const res = await post<AssistResponse>('/api/code/assist', {
        path: selected.path,
        action: aiAction,
        instruction: aiInstruction.trim() || undefined,
        providerId: model?.providerId,
        model: model?.modelId,
      });
      setAiResult(res);
      push('ok', `AI ${AI_LABEL[aiAction]}完成`);
    } catch (err) {
      push('err', errText(err));
    } finally {
      setAiBusy(false);
    }
  };

  const copyPatch = async () => {
    if (!aiResult?.patch) return;
    const ok = await copyText(aiResult.patch.content);
    push(ok ? 'ok' : 'err', ok ? '补丁已复制' : '复制失败');
  };

  /** 复制运行输出（stdout + stderr），方便贴到对话或 issue 里 */
  const copyRunOutput = async () => {
    if (!runResult) return;
    const text = [runResult.stdout?.replace(/\s+$/, ''), runResult.stderr?.replace(/\s+$/, '')].filter(Boolean).join('\n');
    const ok = await copyText(text || `（退出码 ${runResult.code ?? '—'}，无输出）`);
    push(ok ? 'ok' : 'err', ok ? '运行输出已复制' : '复制失败，请手动选择复制');
  };

  const applyReplacePatch = () => {
    if (!aiResult?.patch || aiResult.patch.type !== 'replace') return;
    setContent(aiResult.patch.content);
    setDirty(true);
    push('ok', '完整文件已填入编辑器，Ctrl+S 保存');
  };

  const createFile = async () => {
    const rel = newPath.trim();
    if (!rel) {
      push('err', '请输入文件路径，例如 src/demo.py');
      return;
    }
    setCreating(true);
    try {
      const tpl = TEMPLATES.find((item) => item.value === template) ?? TEMPLATES[0];
      const res = await api<{ ok: boolean; path: string; created: boolean }>('/api/code/file', {
        method: 'PUT',
        json: { path: rel, content: tpl.content },
      });
      setNewOpen(false);
      setNewPath('');
      push('ok', res.created ? `已创建 ${res.path}` : `文件已存在，已覆盖 ${res.path}`);
      await loadTree(parentOf(res.path));
      await openFile(res.path);
    } catch (err) {
      push('err', `创建失败：${errText(err)}`);
    } finally {
      setCreating(false);
    }
  };

  /** 空态引导：创建示例 hello.py 并直接运行，第一次用就能看到完整闭环 */
  const createExampleAndRun = async () => {
    setCreatingExample(true);
    try {
      await api('/api/code/file', { method: 'PUT', json: { path: 'hello.py', content: EXAMPLE_PY } });
      setRunResult(null);
      const res = await post<RunResponse>('/api/code/run', { path: 'hello.py' });
      setRunResult(res);
      const message = res.ok ? `示例运行成功（${res.durationMs}ms）` : `示例运行失败：${res.stderr?.slice(0, 80) || '未知错误'}`;
      push(res.ok ? 'ok' : 'err', message);
      await loadTree('');
      await openFile('hello.py');
      pingDorm();
    } catch (err) {
      push('err', `创建/运行示例失败：${errText(err)}`);
    } finally {
      setCreatingExample(false);
    }
  };

  const confirmDeleteFile = async () => {
    if (!delTarget) return;
    const isDir = delTarget.type === 'dir';
    setDeleting(true);
    try {
      const res = await del<{ ok: boolean; type?: string; backup?: string; files?: number }>(
        `/api/code/file?path=${encodeURIComponent(delTarget.path)}${isDir ? '&recursive=1' : ''}`,
      );
      push(
        'ok',
        isDir
          ? `已删除目录 ${delTarget.path}（${res?.files ?? 0} 个文件已打包备份）`
          : `已删除 ${delTarget.path}${res?.backup ? '（已备份）' : ''}`,
      );
      const removedRoot = delTarget.path;
      if (selected && (selected.path === removedRoot || selected.path.startsWith(`${removedRoot}/`))) {
        setSelected(null);
        setContent('');
        setDirty(false);
        setRunResult(null);
        setAiResult(null);
      }
      if (treePath === removedRoot || treePath.startsWith(`${removedRoot}/`)) {
        setDelTarget(null);
        await loadTree(parentOf(removedRoot));
        return;
      }
      setDelTarget(null);
      await loadTree(treePath);
    } catch (err) {
      push('err', `删除失败：${errText(err)}`);
    } finally {
      setDeleting(false);
    }
  };

  /** 行号槽 / 高亮层：随 textarea 滚动同步偏移 */
  const syncGutter = () => {
    const el = editorRef.current;
    const gutter = gutterRef.current;
    if (el && gutter) gutter.style.transform = `translateY(${-el.scrollTop}px)`;
    const highlight = highlightRef.current;
    if (el && highlight) {
      highlight.scrollTop = el.scrollTop;
      highlight.scrollLeft = el.scrollLeft;
    }
    updateActiveLine();
  };

  /** 高亮当前光标所在行 */
  const updateActiveLine = () => {
    const el = editorRef.current;
    if (!el) return;
    const caret = el.selectionStart ?? 0;
    setActiveLine(content.slice(0, caret).split('\n').length);
  };

  const createFolder = async () => {
    const rel = mkdirPath.trim();
    if (!rel) {
      push('err', '请输入文件夹路径，例如 src/utils');
      return;
    }
    setMkdirCreating(true);
    try {
      const res = await post<{ ok: boolean; path: string; created: boolean }>('/api/code/mkdir', { path: rel });
      setMkdirOpen(false);
      setMkdirPath('');
      push('ok', res.created ? `已创建文件夹 ${res.path}` : `文件夹已存在：${res.path}`);
      await loadTree(treePath);
    } catch (err) {
      push('err', `新建文件夹失败：${errText(err)}`);
    } finally {
      setMkdirCreating(false);
    }
  };

  const renameEntry = async () => {
    if (!renameTarget) return;
    const target = renamePath.trim();
    if (!target) {
      push('err', '请输入新路径');
      return;
    }
    if (target === renameTarget.path) {
      push('info', '新路径与原路径相同');
      return;
    }
    setRenaming(true);
    try {
      const res = await post<{ ok: boolean; from: string; to: string; type: 'file' | 'dir'; backup?: string }>(
        '/api/code/rename',
        { from: renameTarget.path, to: target },
      );
      push('ok', `已重命名 ${res.from} → ${res.to}${res.backup ? '（原文件已备份）' : ''}`);
      const targetWasSelected = selected?.path === renameTarget.path;
      const currentPathInside = treePath === renameTarget.path || treePath.startsWith(`${renameTarget.path}/`);
      setRenameTarget(null);
      if (res.type === 'file' && targetWasSelected) {
        await openFile(res.to);
        await loadTree(parentOf(res.to));
      } else if (res.type === 'dir' && currentPathInside) {
        await loadTree(res.to + treePath.slice(renameTarget.path.length));
        if (selected?.path.startsWith(`${renameTarget.path}/`)) {
          await openFile(res.to + selected.path.slice(renameTarget.path.length));
        }
      } else {
        await loadTree(treePath);
      }
    } catch (err) {
      push('err', `重命名失败：${errText(err)}`);
    } finally {
      setRenaming(false);
    }
  };

  /** 应用 diff 预览：后端只做内存合并，这里展示结果，确认后才填入编辑器（不写盘） */
  const openDiffPreview = async () => {
    if (!selected || !aiResult?.patch || aiResult.patch.type !== 'diff') return;
    setDiffLoading(true);
    try {
      const res = await post<DiffPreview>('/api/code/apply-preview', { path: selected.path, diff: aiResult.patch.content });
      setDiffPreview({ ...res, diff: aiResult.patch.content, baseContent: selected.content });
    } catch (err) {
      push('err', `diff 预览失败：${errText(err)}`);
    } finally {
      setDiffLoading(false);
    }
  };

  /** 确认后真实写盘：/api/code/apply（后端先备份；多文件任一冲突则全部不写） */
  const applyDiffToFile = async () => {
    if (!diffPreview?.diff || !selected) return;
    setDiffApplying(true);
    try {
      const res = await post<{
        ok: boolean;
        multi?: boolean;
        files: Array<{ path: string; backup?: string; added: number; removed: number; bytes: number }>;
        totals?: { files: number; added: number; removed: number; appliedHunks: number; rejectedHunks: number };
      }>('/api/code/apply', { path: selected.path, diff: diffPreview.diff, baseContent: diffPreview.baseContent });
      setDiffPreview(null);
      const touchedCurrent = res.files.some((file) => file.path === selected.path);
      if (touchedCurrent) await openFile(selected.path);
      await loadTree(treePath);
      push('ok', `已应用 ${res.totals?.files ?? res.files.length} 个文件：+${res.totals?.added ?? 0} / -${res.totals?.removed ?? 0}`);
      pingDorm();
    } catch (err) {
      push('err', `应用失败：${errText(err)}`);
    } finally {
      setDiffApplying(false);
    }
  };

  const applyDiffPreview = () => {
    if (!diffPreview?.content) return;
    setContent(diffPreview.content);
    setDirty(true);
    setDiffPreview(null);
    push('ok', '已把 diff 结果填入编辑器（未写盘，Ctrl+S 保存）');
    window.requestAnimationFrame(() => {
      setActiveLine(1);
      if (gutterRef.current) gutterRef.current.style.transform = 'translateY(0px)';
      if (editorRef.current) editorRef.current.scrollTop = 0;
    });
  };

  /** 复制文件 / 目录（目标不存在时创建；用于快速分叉示例） */
  const copyEntry = async () => {
    if (!copyTarget) return;
    const target = copyPath.trim();
    if (!target) {
      push('err', '请输入目标路径');
      return;
    }
    if (target === copyTarget.path) {
      push('info', '目标路径与原路径相同');
      return;
    }
    setCopying(true);
    try {
      const res = await post<{ ok: boolean; from: string; to: string; type: 'file' | 'dir'; files: number; bytes: number }>(
        '/api/code/copy',
        { from: copyTarget.path, to: target },
      );
      push('ok', `已复制 ${res.from} → ${res.to}${res.type === 'dir' ? `（${res.files} 个文件）` : ''}`);
      setCopyTarget(null);
      await loadTree(treePath === copyTarget.path ? target : treePath);
    } catch (err) {
      push('err', `复制失败：${errText(err)}`);
    } finally {
      setCopying(false);
    }
  };

  /** Tab / Shift+Tab：无选区插入/删除缩进；有选区整块缩进/反缩进（不引入依赖） */
  const onEditorKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Tab') {
      if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') {
        window.requestAnimationFrame(updateActiveLine);
      }
      return;
    }
    event.preventDefault();
    const el = event.currentTarget;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const outdent = event.shiftKey;

    if (start === end) {
      if (!outdent) {
        const next = `${content.slice(0, start)}  ${content.slice(end)}`;
        setContent(next);
        setDirty(true);
        window.requestAnimationFrame(() => {
          el.selectionStart = start + 2;
          el.selectionEnd = start + 2;
          updateActiveLine();
        });
        return;
      }
      const lineStart = content.lastIndexOf('\n', start - 1) + 1;
      const leading = content.slice(lineStart).match(/^ +/)?.[0].length ?? 0;
      const remove = Math.min(leading, 2);
      if (!remove) return;
      const next = content.slice(0, start - remove) + content.slice(start);
      setContent(next);
      setDirty(true);
      window.requestAnimationFrame(() => {
        el.selectionStart = Math.max(lineStart, start - remove);
        el.selectionEnd = el.selectionStart;
        updateActiveLine();
      });
      return;
    }

    const lineStart = content.lastIndexOf('\n', start - 1) + 1;
    const lineEndIndex = content.indexOf('\n', end);
    const lineEnd = lineEndIndex === -1 ? content.length : lineEndIndex;
    const lines = content.slice(lineStart, lineEnd).split('\n');
    let block = content.slice(lineStart, lineEnd);
    let deltaStart = 0;
    let deltaEnd = 0;
    if (!outdent) {
      block = lines.map((line) => `  ${line}`).join('\n');
      deltaStart = 2;
      deltaEnd = 2 * lines.length;
    } else {
      let firstDelta = 0;
      let lastDelta = 0;
      block = lines
        .map((line, index) => {
          const remove = line.startsWith('  ') ? 2 : line.startsWith(' ') || line.startsWith('\t') ? 1 : 0;
          if (index === 0) firstDelta = -remove;
          if (index === lines.length - 1) lastDelta = -remove;
          return line.slice(remove);
        })
        .join('\n');
      deltaStart = firstDelta;
      deltaEnd = lastDelta;
    }
    const next = content.slice(0, lineStart) + block + content.slice(lineEnd);
    setContent(next);
    setDirty(true);
    window.requestAnimationFrame(() => {
      el.selectionStart = Math.max(lineStart, start + deltaStart);
      el.selectionEnd = Math.max(el.selectionStart, end + deltaEnd);
      updateActiveLine();
    });
  };

  const segments = treePath ? treePath.split('/') : [];
  const lineCount = content ? content.split('\n').length : 0;
  const lineNumbers = useMemo(() => Array.from({ length: Math.max(lineCount, 1) }, (_, index) => index + 1), [lineCount]);
  const canHighlight = Boolean(selected && HIGHLIGHT_LANGS.has(selected.language));
  const highlightHtml = useMemo(
    () => (hlOn && canHighlight && selected ? highlightCode(content, selected.language) : ''),
    [hlOn, canHighlight, content, selected],
  );
  const diffPreviewText = diffPreview?.multi
    ? ''
    : (diffPreview?.content ?? '').split('\n').slice(0, 220).join('\n') +
      ((diffPreview?.content ?? '').split('\n').length > 220 ? '\n…（预览截断，确认后填入完整内容）' : '');
  const highlightDegraded = Boolean(hlOn && canHighlight && content.length > HIGHLIGHT_DEGRADED_CHARS && content.length <= HIGHLIGHT_SKIP_CHARS);
  const highlightSkipped = Boolean(hlOn && canHighlight && content.length > HIGHLIGHT_SKIP_CHARS);
  const isRootEmpty = Boolean(tree && treePath === '' && tree.entries.length === 0 && !treeLoading);

  return (
    <div className="page code-page">
      <div className="code-workbench">
        {/* ---------------- 左：文件树 ---------------- */}
        <Card
          className="code-tree-card"
          title={<><Icon name="folder" size={16} /> 工作区</>}
          extra={
            <div className="row">
              <Button size="sm" variant="ghost" icon="refresh" loading={treeLoading} onClick={() => void loadTree(treePath)} title="刷新" />
              <Button
                size="sm"
                variant="ghost"
                icon="folder"
                onClick={() => {
                  setMkdirPath(treePath);
                  setMkdirOpen(true);
                }}
                title="新建文件夹"
              />
              <Button size="sm" variant="ghost" icon="plus" onClick={() => setNewOpen(true)} title="新建文件" />
            </div>
          }
        >
          <div className="code-crumbs">
            <button type="button" onClick={() => void loadTree('')} title="工作区根目录">
              workspace
            </button>
            {segments.map((segment, index) => (
              <Fragment key={`${segment}-${index}`}>
                <span className="sep">/</span>
                {index === segments.length - 1 ? (
                  <span className="current">{segment}</span>
                ) : (
                  <button
                    type="button"
                    onClick={() => void loadTree(segments.slice(0, index + 1).join('/'))}
                  >
                    {segment}
                  </button>
                )}
              </Fragment>
            ))}
          </div>

          <div className="code-path-row">
            <input
              className="input"
              placeholder="路径，如 src/demo.ts"
              value={pathInput}
              onChange={(event) => setPathInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return;
                const value = pathInput.trim();
                if (!value) {
                  void loadTree('');
                  return;
                }
                void get<FileResponse>(`/api/code/file?path=${encodeURIComponent(value)}`)
                  .then((file) => {
                    setSelected(file);
                    setContent(file.content);
                    setDirty(false);
                    setAiResult(null);
                    setRunResult(null);
                  })
                  .catch(() => {
                    void loadTree(value);
                  });
              }}
            />
            <Button
              size="sm"
              variant="ghost"
              icon="folder"
              onClick={() => void loadTree(treePath ? parentOf(treePath) : '')}
              disabled={!treePath}
              title="上一级"
            />
          </div>

          {treeLoading ? (
            <div className="stack">
              {[0, 1, 2, 3].map((key) => (
                <div key={key} className="skeleton dc-skeleton short" />
              ))}
            </div>
          ) : treeError ? (
            <div className="doc-warning">
              <div className="doc-warning-title">读取工作区失败</div>
              <div className="tiny">{treeError}</div>
              <div className="row">
                <Button size="sm" icon="refresh" onClick={() => void loadTree(treePath)}>
                  重试
                </Button>
              </div>
            </div>
          ) : isRootEmpty ? (
            <Empty
              icon="folder"
              title="工作区还是空的"
              description="文件都存放在项目的 workspace/ 目录。先建一个示例文件试试运行与 AI 辅助。"
              action={
                <div className="row">
                  <Button variant="primary" icon="play" loading={creatingExample} onClick={() => void createExampleAndRun()}>
                    运行示例
                  </Button>
                  <Button icon="plus" onClick={() => setNewOpen(true)}>
                    新建文件
                  </Button>
                </div>
              }
            />
          ) : (
            <div className="code-tree-scroll">
              {tree?.entries.map((entry) =>
                entry.type === 'dir' ? (
                  <div key={entry.path} className="file-row">
                    <button
                      type="button"
                      className="file-open"
                      onClick={() => void loadTree(entry.path)}
                      title={`进入 ${entry.path}`}
                    >
                      <Icon name="folder" size={14} />
                      <span className="file-name">{entry.name}</span>
                    </button>
                    <Button
                      className="file-rename"
                      size="sm"
                      variant="ghost"
                      onClick={(event) => {
                        event.stopPropagation();
                        setRenameTarget(entry);
                        setRenamePath(entry.path);
                      }}
                      title="重命名 / 移动"
                    >
                      改名
                    </Button>
                    <Button
                      className="file-copy"
                      size="sm"
                      variant="ghost"
                      onClick={(event) => {
                        event.stopPropagation();
                        setCopyTarget(entry);
                        setCopyPath(`${entry.path}-copy`);
                      }}
                      title="复制目录"
                    >
                      复制
                    </Button>
                    <Button
                      className="file-del"
                      size="sm"
                      variant="ghost"
                      icon="trash"
                      title="删除目录（会打包备份）"
                      onClick={(event) => {
                        event.stopPropagation();
                        setDelTarget(entry);
                      }}
                    />
                  </div>
                ) : (
                  <div
                    key={entry.path}
                    className={`file-row ${selected?.path === entry.path ? 'active' : ''}`}
                    role="button"
                    tabIndex={0}
                    aria-current={selected?.path === entry.path ? 'true' : undefined}
                    onClick={() => requestOpenFile(entry)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') requestOpenFile(entry);
                    }}
                  >
                    <Icon name="code" size={13} />
                    <span className="file-name" title={entry.path}>
                      {entry.name}
                    </span>
                    <span className="file-size">{formatBytes(entry.size)}</span>
                    <Button
                      className="file-rename"
                      size="sm"
                      variant="ghost"
                      onClick={(event) => {
                        event.stopPropagation();
                        setRenameTarget(entry);
                        setRenamePath(entry.path);
                      }}
                      title="重命名 / 移动"
                    >
                      改名
                    </Button>
                    <Button
                      className="file-copy"
                      size="sm"
                      variant="ghost"
                      onClick={(event) => {
                        event.stopPropagation();
                        setCopyTarget(entry);
                        setCopyPath(`${entry.path.replace(/(\.[^.\\/]+)$/, '')}-copy$1`);
                      }}
                      title="复制文件"
                    >
                      复制
                    </Button>
                    <Button
                      className="file-del"
                      size="sm"
                      variant="ghost"
                      icon="trash"
                      title="删除文件"
                      onClick={(event) => {
                        event.stopPropagation();
                        setDelTarget(entry);
                      }}
                    />
                  </div>
                ),
              )}
              {tree?.truncated ? <div className="tiny muted">列表超过 500 项，已截断显示</div> : null}
              {tree && tree.entries.length === 0 && !tree.truncated ? (
                <div className="tiny muted">这个目录是空的，可以新建文件。</div>
              ) : null}
            </div>
          )}
          {tree && tree.hidden > 0 ? (
            <div className="tiny muted" style={{ marginTop: 8 }}>
              已隐藏 {tree.hidden} 个二进制 / 缓存项
            </div>
          ) : null}
        </Card>

        {/* ---------------- 中：编辑器 + 运行输出 ---------------- */}
        <div className="stack code-editor-col">
          <Card
            title={<><Icon name="code" size={16} /> 编辑器</>}
            extra={
              selected ? (
                <div className="row">
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="refresh"
                    loading={fileLoading}
                    onClick={() => void openFile(selected.path)}
                    title="重新读取（放弃未保存修改）"
                  />
                  <Button size="sm" icon="check" loading={saving} disabled={!dirty} onClick={() => void saveFile()}>
                    保存
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    icon="play"
                    loading={running}
                    disabled={!selected.runnable}
                    onClick={() => void runFile()}
                    title={selected.runnable ? `运行（${selected.runner}）` : `.${selected.ext} 暂不支持直接运行`}
                  >
                    运行
                  </Button>
                </div>
              ) : null
            }
          >
            {fileLoading ? (
              <div className="running-hint">
                <span className="spinner" /> 正在读取文件…
              </div>
            ) : !selected ? (
              <Empty
                icon="code"
                title="选择一个文件开始编辑"
                description="从左侧工作区选择文本文件；Ctrl+S 保存，保存与运行都会触达宿舍日常。"
                action={
                  <Button variant="primary" icon="plus" onClick={() => setNewOpen(true)}>
                    新建文件
                  </Button>
                }
              />
            ) : (
              <>
                <div className="code-editor-head">
                  <div className="code-editor-title">
                    <strong>
                      {selected.path}
                      {dirty ? <span className="code-dirty-dot" /> : null}
                    </strong>
                    <span className="tiny">
                      {selected.language} · {selected.encoding} · {lineCount} 行 · {formatBytes(selected.size) + (dirty ? '（未保存）' : '')}
                      {selected.runnable && selected.runner ? ` · 可运行（${selected.runner}）` : ''}
                    </span>
                  </div>
                </div>
                <div className={`code-editor-wrap ${hlOn && canHighlight ? 'hl' : ''}`}>
                  <div className="code-gutter" aria-hidden="true">
                    <div className="code-gutter-inner" ref={gutterRef}>
                      {lineNumbers.map((lineNumber) => (
                        <div key={lineNumber} className={`code-gutter-line ${lineNumber === activeLine ? 'active' : ''}`}>
                          {lineNumber}
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="code-editor-stack">
                    {hlOn && canHighlight ? (
                      <pre
                        ref={highlightRef}
                        className="code-highlight"
                        aria-hidden="true"
                        dangerouslySetInnerHTML={{ __html: highlightHtml }}
                      />
                    ) : null}
                    <textarea
                      ref={editorRef}
                      className="code-editor mono"
                      value={content}
                      spellCheck={false}
                      aria-label={`代码编辑器：${selected.path}`}
                      onChange={(event) => {
                        setContent(event.target.value);
                        setDirty(event.target.value !== selected.content);
                      }}
                      onKeyDown={onEditorKeyDown}
                      onScroll={syncGutter}
                      onClick={updateActiveLine}
                      onKeyUp={updateActiveLine}
                      onSelect={updateActiveLine}
                    />
                  </div>
                </div>
                <div className="code-status">
                  <span>Ctrl+S 保存 · Tab 缩进两格</span>
                  {canHighlight ? (
                    <span className="code-hl-toggle" title="轻量正则着色，关闭后恢复纯文本渲染">
                      <Switch on={hlOn} onChange={setHlOn} />
                      <span className="tiny muted">语法高亮（实验）</span>
                    </span>
                  ) : null}
                  {highlightDegraded ? <span className="tiny muted">性能模式：仅注释/字符串着色</span> : null}
                  {highlightSkipped ? <span className="tiny muted">文件过大（&gt;120k 字符），已跳过语法高亮</span> : null}
                  <span className="spacer" />
                  <span title="最近一次磁盘修改时间">磁盘更新：{formatRelative(selected.mtime)}</span>
                </div>
              </>
            )}
          </Card>

          <Card
            title={<><Icon name="terminal" size={16} /> 运行输出</>}
            extra={
              runResult ? (
                <div className="row">
                  <Button size="sm" variant="ghost" icon="copy" onClick={() => void copyRunOutput()} title="复制 stdout + stderr">
                    复制
                  </Button>
                  <Button size="sm" variant="ghost" icon="trash" onClick={() => setRunResult(null)}>
                    清空
                  </Button>
                </div>
              ) : null
            }
          >
            {running ? (
              <div className="running-hint">
                <span className="spinner" /> 正在运行脚本（最长 30 秒）…
              </div>
            ) : !runResult ? (
              <div className="terminal-out term-muted">
                还没有运行记录。选中 .py / .js / .mjs / .ts 文件后点右上角「运行」。
              </div>
            ) : (
              <>
                <div className="terminal-head">
                  <Chip tone={runResult.ok ? 'ok' : 'err'} icon={runResult.ok ? 'check' : 'close'}>
                    {runResult.ok ? '成功' : runResult.timedOut ? '超时' : '失败'}
                  </Chip>
                  <span className="tiny muted">
                    退出码 {runResult.code ?? '—'} · {runResult.durationMs}ms
                  </span>
                  <span className="spacer" />
                  <span className="tiny muted mono" title={runResult.command}>
                    {runResult.command}
                  </span>
                </div>
                <div className="terminal-out">
                  {runResult.stdout?.trim() ? runResult.stdout : <span className="term-muted">（没有标准输出）</span>}
                  {runResult.stderr ? (
                    <>
                      <br />
                      <span className="term-err">{runResult.stderr}</span>
                    </>
                  ) : null}
                </div>
              </>
            )}
          </Card>
        </div>

        {/* ---------------- 右：AI 面板 ---------------- */}
        <div className="stack code-ai-col">
          <Card
            title={<><Icon name="spark" size={16} /> AI 助手</>}
            extra={<span className="tiny muted">{AI_LABEL[aiAction]}</span>}
          >
            <div className="dc-form">
              <div className="dc-picker">
                <span className="tiny muted">模型</span>
                <ModelPicker capability="chat" value={model} onChange={setModel} compact allowEmpty />
              </div>
              <div className="ai-actions">
                {AI_ACTIONS.map((item) => (
                  <Button
                    key={item.value}
                    size="sm"
                    variant={item.value === aiAction ? 'primary' : 'default'}
                    aria-pressed={item.value === aiAction}
                    onClick={() => setAiAction(item.value)}
                  >
                    {item.label}
                  </Button>
                ))}
              </div>
              <Field label="补充要求（可选）" hint={AI_HINT[aiAction]}>
                <textarea
                  className="textarea"
                  rows={2}
                  placeholder={
                    aiAction === 'tests'
                      ? '例如：用 pytest，覆盖空输入与异常分支'
                      : aiAction === 'refactor'
                        ? '例如：拆分函数、补类型注解，保持行为不变'
                        : '可选：告诉模型你的关注点'
                  }
                  value={aiInstruction}
                  onChange={(event) => setAiInstruction(event.target.value)}
                />
              </Field>
              <div className="dc-foot">
                <Button
                  variant="primary"
                  icon="spark"
                  loading={aiBusy}
                  disabled={!selected}
                  onClick={() => void runAssist()}
                  title={!selected ? '先选择一个文件' : undefined}
                >
                  {AI_LABEL[aiAction]}当前文件
                </Button>
                <span className="tiny muted">结果会显示补丁（可复制）</span>
              </div>

              {aiBusy ? (
                <div className="running-hint">
                  <span className="spinner" /> 正在请求模型…
                </div>
              ) : aiResult ? (
                <div className="ai-output">
                  <div className="result-meta">
                    <Chip tone="accent" icon="spark">
                      {AI_LABEL[aiResult.action as AiAction] ?? aiResult.action}
                    </Chip>
                    {aiResult.usage?.totalTokens ? <Chip icon="bolt">{aiResult.usage.totalTokens.toLocaleString('zh-CN')} tokens</Chip> : null}
                    {aiResult.provider ? (
                      <Chip tone={aiResult.provider.demo ? 'warn' : 'ok'}>
                        {aiResult.provider.demo ? '演示引擎' : aiResult.provider.name} · {aiResult.provider.label}
                      </Chip>
                    ) : null}
                    {aiResult.truncated ? <Chip tone="warn">文件过长已截断</Chip> : null}
                  </div>

                  {aiResult.patch ? (
                    <div>
                      <div className="patch-head">
                        <Icon name="code" size={13} />
                        <span>{aiResult.patch.type === 'diff' ? '统一补丁（unified diff）' : '整文件替换'}</span>
                        <span className="spacer" />
                        <Button size="sm" variant="ghost" icon="copy" onClick={() => void copyPatch()}>
                          复制补丁
                        </Button>
                        {aiResult.patch.type === 'replace' ? (
                          <Button size="sm" icon="check" onClick={applyReplacePatch}>
                            填入编辑器
                          </Button>
                        ) : (
                          <Button size="sm" icon="play" loading={diffLoading} onClick={() => void openDiffPreview()} title="在内存里合并并预览，不会写盘">
                            应用 diff 预览
                          </Button>
                        )}
                      </div>
                      <div className="patch-box">{aiResult.patch.content}</div>
                    </div>
                  ) : (
                    <div className="patch-hint" title="补丁解析规则：```diff 代码块，或「完整文件如下」后的代码块">
                      <Icon name="bolt" size={13} />
                      <span>
                        {aiAction === 'refactor' || aiAction === 'complete'
                          ? '本次输出里没有解析到补丁（需要 ```diff 代码块或「完整文件如下」的整文件替换）。可以复制下面的说明手动修改，或换个模型重试。'
                          : '本次为分析类结果，不含可应用补丁；需要补丁请用「重构 / 补全」动作。'}
                      </span>
                    </div>
                  )}

                  <div className="code-wrap-toggle">
                    <Switch on={codeWrap} onChange={setCodeWrap} />
                    <span>代码块自动换行</span>
                  </div>
                  <div className={`ai-result ${codeWrap ? 'wrap-code' : ''}`}>
                    <Markdown text={aiResult.text} />
                  </div>
                </div>
              ) : null}
            </div>
          </Card>
        </div>
      </div>

      {/* 新建文件 */}
      <Modal
        open={newOpen}
        title="新建文件"
        onClose={() => setNewOpen(false)}
        width={560}
        footer={
          <>
            <Button variant="ghost" onClick={() => setNewOpen(false)}>
              取消
            </Button>
            <Button variant="primary" icon="plus" loading={creating} onClick={() => void createFile()}>
              创建并打开
            </Button>
          </>
        }
      >
        <div className="stack">
          <Field label="文件路径" hint="相对 workspace/ 的路径，目录会自动创建，例如 src/demo.py">
            <input
              className="input"
              placeholder={treePath ? `${treePath}/new_file.py` : 'demo.py'}
              value={newPath}
              onChange={(event) => setNewPath(event.target.value)}
            />
          </Field>
          <Field label="初始内容">
            <select className="select" value={template} onChange={(event) => setTemplate(event.target.value)}>
              {TEMPLATES.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </Modal>

      {/* 未保存确认 */}
      <Modal
        open={Boolean(pendingOpen)}
        title="放弃未保存的修改？"
        onClose={() => setPendingOpen(null)}
        width={460}
        footer={
          <>
            <Button variant="ghost" onClick={() => setPendingOpen(null)}>
              取消
            </Button>
            <Button
              variant="danger"
              icon="close"
              onClick={() => {
                const target = pendingOpen;
                setPendingOpen(null);
                setDirty(false);
                if (target) void openFile(target.path);
              }}
            >
              放弃并打开
            </Button>
          </>
        }
      >
        <div className="stack">
          <div>
            当前文件「<strong>{selected?.name}</strong>」还有未保存的修改。
          </div>
          <div className="tiny muted">放弃后修改将丢失；也可以先取消，按 Ctrl+S 保存。</div>
        </div>
      </Modal>

      {/* 复制文件 / 目录 */}
      <Modal
        open={Boolean(copyTarget)}
        title="复制"
        onClose={() => setCopyTarget(null)}
        width={560}
        footer={
          <>
            <Button variant="ghost" onClick={() => setCopyTarget(null)}>
              取消
            </Button>
            <Button variant="primary" icon="copy" loading={copying} onClick={() => void copyEntry()}>
              确认复制
            </Button>
          </>
        }
      >
        <div className="stack">
          <Field label="目标路径" hint="相对 workspace/ 的完整新路径；目标必须不存在">
            <input
              className="input"
              value={copyPath}
              onChange={(event) => setCopyPath(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void copyEntry();
              }}
            />
          </Field>
          <div className="tiny muted">
            当前：{copyTarget?.path}（{copyTarget?.type === 'dir' ? '文件夹' : '文件'}）
          </div>
        </div>
      </Modal>

      {/* 删除文件 / 目录 */}
      <Modal
        open={Boolean(delTarget)}
        title={delTarget?.type === 'dir' ? '删除目录' : '删除文件'}
        onClose={() => setDelTarget(null)}
        width={460}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDelTarget(null)}>
              取消
            </Button>
            <Button variant="danger" icon="trash" loading={deleting} onClick={() => void confirmDeleteFile()}>
              {delTarget?.type === 'dir' ? '确认删除目录' : '确认删除'}
            </Button>
          </>
        }
      >
        <div className="stack">
          <div>
            确定删除「<strong>{delTarget?.path}</strong>」吗？
          </div>
          <div className="tiny muted">
            {delTarget?.type === 'dir'
              ? '整个目录会先打包成 zip 备份到 data/backup/code/，然后连同其中所有文件一起删除。'
              : '删除前会自动把文件备份到 data/backup/code/，但仍建议确认后再删。'}
          </div>
        </div>
      </Modal>

      {/* 新建文件夹 */}
      <Modal
        open={mkdirOpen}
        title="新建文件夹"
        onClose={() => setMkdirOpen(false)}
        width={520}
        footer={
          <>
            <Button variant="ghost" onClick={() => setMkdirOpen(false)}>
              取消
            </Button>
            <Button variant="primary" icon="folder" loading={mkdirCreating} onClick={() => void createFolder()}>
              创建文件夹
            </Button>
          </>
        }
      >
        <Field label="文件夹路径" hint="相对 workspace/ 的路径，多级目录会自动创建，例如 src/utils">
          <input
            className="input"
            placeholder={treePath ? `${treePath}/new_dir` : 'src/utils'}
            value={mkdirPath}
            onChange={(event) => setMkdirPath(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void createFolder();
            }}
          />
        </Field>
      </Modal>

      {/* 重命名 / 移动 */}
      <Modal
        open={Boolean(renameTarget)}
        title="重命名 / 移动"
        onClose={() => setRenameTarget(null)}
        width={560}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRenameTarget(null)}>
              取消
            </Button>
            <Button variant="primary" icon="check" loading={renaming} onClick={() => void renameEntry()}>
              确认重命名
            </Button>
          </>
        }
      >
        <div className="stack">
          <Field label="新路径" hint="相对 workspace/ 的完整新路径；文件会先备份到 data/backup/code/">
            <input
              className="input"
              value={renamePath}
              onChange={(event) => setRenamePath(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void renameEntry();
              }}
            />
          </Field>
          <div className="tiny muted">
            当前：{renameTarget?.path}（{renameTarget?.type === 'dir' ? '文件夹' : '文件'}）
          </div>
        </div>
      </Modal>

      {/* 应用 diff 预览（不写盘，需确认） */}
      <Modal
        open={Boolean(diffPreview)}
        title="应用 diff 预览"
        onClose={() => setDiffPreview(null)}
        width={920}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDiffPreview(null)}>
              取消
            </Button>
            <Button
              variant="default"
              icon="check"
              disabled={!diffPreview?.content || (diffPreview?.appliedHunks ?? 0) === 0}
              onClick={applyDiffPreview}
              title="只填入编辑器，不写盘（多文件补丁请用「应用到文件」）"
            >
              填入编辑器
            </Button>
            <Button
              variant="primary"
              icon="download"
              loading={diffApplying}
              disabled={!diffPreview?.ok}
              onClick={() => void applyDiffToFile()}
              title="备份后直接写盘（冲突时不写入）"
            >
              应用到文件
            </Button>
          </>
        }
      >
        {diffPreview ? (
          <div className="stack">
            <div className="result-meta">
              <Chip tone={diffPreview.ok ? 'ok' : 'warn'} icon={diffPreview.ok ? 'check' : 'bolt'}>
                {diffPreview.ok ? '可完整应用' : `${diffPreview.totals?.rejectedHunks ?? diffPreview.rejectedHunks ?? 0} 处冲突`}
              </Chip>
              {diffPreview.multi ? <Chip icon="doc">{diffPreview.files?.length ?? 0} 个文件</Chip> : null}
              <Chip icon="cpu">{diffPreview.totals?.appliedHunks ?? diffPreview.appliedHunks ?? 0} 个 hunk</Chip>
              <Chip icon="plus">+{diffPreview.totals?.added ?? diffPreview.added ?? 0} 行</Chip>
              <Chip icon="close">-{diffPreview.totals?.removed ?? diffPreview.removed ?? 0} 行</Chip>
              {!diffPreview.multi ? <Chip>{diffPreview.resultChars ?? 0} 字符</Chip> : null}
            </div>
            {diffPreview.multi ? (
              <div className="diff-file-list">
                {(diffPreview.files ?? []).map((file) => (
                  <div key={file.path} className={`diff-file-row ${file.ok ? '' : 'bad'}`}>
                    <Icon name="code" size={13} />
                    <span className="mono diff-file-path" title={file.path}>
                      {file.path}
                    </span>
                    <span className="tiny muted">
                      {file.ok ? `+${file.added} / -${file.removed}` : `${file.rejectedHunks} 处冲突`}
                    </span>
                    <Chip tone={file.ok ? 'ok' : 'err'}>{file.ok ? '可应用' : '冲突'}</Chip>
                  </div>
                ))}
              </div>
            ) : null}
            {(diffPreview.conflicts ?? []).length ? (
              <div className="doc-warning">
                <div className="doc-warning-title">部分 hunk 无法应用（文件可能已修改）</div>
                <ul className="diff-conflicts">
                  {(diffPreview.conflicts ?? []).map((conflict) => (
                    <li key={conflict.hunk}>
                      第 {conflict.hunk} 个 hunk：{conflict.reason}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {diffPreview.multi ? (
              (diffPreview.files ?? [])
                .filter((file) => !file.ok)
                .flatMap((file) => (file.conflicts ?? []).map((conflict) => ({ ...conflict, path: file.path })))
                .length ? (
                <div className="doc-warning">
                  <div className="doc-warning-title">以下文件存在冲突（整批不会写入）</div>
                  <ul className="diff-conflicts">
                    {(diffPreview.files ?? [])
                      .filter((file) => !file.ok)
                      .flatMap((file) => (file.conflicts ?? []).map((conflict) => ({ ...conflict, path: file.path })))
                      .map((conflict, index) => (
                        <li key={`${conflict.path}-${conflict.hunk}-${index}`}>
                          {conflict.path} · 第 {conflict.hunk} 个 hunk：{conflict.reason}
                        </li>
                      ))}
                  </ul>
                </div>
              ) : null
            ) : null}
            {!diffPreview.multi ? (
              <div>
                <div className="patch-head">
                  <Icon name="code" size={13} />
                  <span>合并结果预览</span>
                  <span className="spacer" />
                  <span className="tiny muted">只填入编辑器，不会自动写盘</span>
                </div>
                <div className="patch-box diff-preview-box">{diffPreviewText}</div>
              </div>
            ) : (
              <div className="tiny muted">多文件补丁确认后会逐文件备份并写入；任一文件冲突则整批不写。</div>
            )}
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
