import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../lib/appContext.tsx';
import { navigate, useRoute } from '../lib/router.ts';
import {
  del,
  formatRelative,
  get,
  loadLocal,
  patch,
  post,
  saveLocal,
  streamChat,
  uploadFiles,
  ApiError,
} from '../lib/api.ts';
import {
  isTtsEnabled,
  setTtsEnabled,
  speakStream,
  speechTextOf,
  stopTts,
  subscribeTts,
} from '../lib/tts.ts';
import { ROOMMATES } from '../../shared/characters.ts';
import { Button, Card, Chip, Empty, Modal, useToast } from '../components/ui.tsx';
import { Markdown } from '../components/Markdown.tsx';
import { VoiceInputButton } from '../components/VoiceInputButton.tsx';
import { ModelPicker } from '../components/ModelPicker.tsx';
import { Icon } from '../components/icons.tsx';
import { AgentRunCard, buildAgentSummary, type AgentRunState } from '../components/agent/AgentRunCard.tsx';
import {
  AgentLastRunCard,
  buildLastRunSnapshot,
  loadLastRunSnapshot,
  saveLastRunSnapshot,
  type AgentLastRunSnapshot,
} from '../components/agent/AgentLastRunCard.tsx';
import { AgentBatchCard, createBatchState, type AgentBatchState } from '../components/agent/AgentBatchCard.tsx';
import { AgentBatchModal, type AgentBatchDefaults } from '../components/agent/AgentBatchModal.tsx';
import { AgentHistoryModal } from '../components/agent/AgentHistoryModal.tsx';
import {
  batchUiStatusOf,
  buildBatchDocMarkdown,
  buildBatchDocName,
  buildBatchSummaryMarkdown,
  cancelAgentBatch,
  createAgentBatch,
  fetchAgentBatch,
  type AgentBatchOptions,
} from '../components/agent/agentBatchApi.ts';
import {
  agentErrorAdvice,
  fetchAgentConfig,
  isAgentNotReadyMessage,
  streamAgentIllustration,
  AgentApiError,
  type AgentConfigSnapshot,
  type AgentRunRequest,
} from '../components/agent/agentApi.ts';
import { detectAgentIntent } from '../components/agent/intent.ts';
import { applyStep, createInitialSteps, finalizeSteps } from '../components/agent/steps.ts';
import {
  appendAgentMessage,
  buildAgentConversationTitle,
  createAgentConversation,
  parseAgentMessageMeta,
  persistedAgentRunIds,
  saveAgentRunAsDoc,
  saveTextAsDoc,
} from '../components/agent/agentPersist.ts';
import type {
  AgentIllustrationResult,
  Attachment,
  ChatMessage,
  Conversation,
  ProviderConfig,
} from '../../shared/types.ts';
import '../styles/agent.css';

type ConversationSummary = Conversation & { messageCount: number; preview: string };
type AgentMode = 'auto' | 'off';

const QUICK_PROMPTS = [
  '帮我把今天的任务排个优先级，并给出时间块建议',
  '解释一下这段代码做了什么，并指出潜在 bug',
  '把这份需求拆成可执行的开发任务清单',
  '用三段话向非技术同事说明这个方案的价值',
];

const AGENT_EXAMPLE_INSTRUCTION = '帮我生成游戏《少女前线》里面的 95 式角色的插画';
/** 联网创作总超时：超过 120s 视为卡死，自动中止并给出中文建议 */
const AGENT_RUN_TIMEOUT_MS = 120_000;
/** 调试/验收用的超时覆盖键：localStorage['starnest.agent.timeoutMs']（单位 ms，≥1000） */
const AGENT_TIMEOUT_OVERRIDE_KEY = 'agent.timeoutMs';

function attachmentIcon(mime: string): string {
  if (mime.startsWith('image/')) return '🖼';
  if (mime.includes('pdf')) return '📕';
  if (mime.includes('word') || mime.includes('officedocument.word')) return '📄';
  if (mime.includes('sheet') || mime.includes('excel') || mime.includes('csv')) return '📊';
  return '📎';
}

export default function ChatPage() {
  const route = useRoute();
  const { settings, models } = useApp();
  const { push } = useToast();

  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [activeId, setActiveId] = useState<string | undefined>(() => route.params.get('c') ?? undefined);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loadingConversation, setLoadingConversation] = useState(false);
  const [providerId, setProviderId] = useState(settings.defaultChatProviderId ?? 'mock');
  const [modelId, setModelId] = useState(settings.defaultChatModel ?? 'nest-pro');
  const [personaId, setPersonaId] = useState<string | undefined>(undefined);
  const [input, setInput] = useState('');
  const [voiceInterim, setVoiceInterim] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [stream, setStream] = useState<{ content: string; reasoning: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showSystem, setShowSystem] = useState(false);
  const [showReasoning, setShowReasoning] = useState(true);
  const [mobileSideOpen, setMobileSideOpen] = useState(false);
  const [chatSideCollapsed, setChatSideCollapsed] = useState(() => loadLocal('chat.sideCollapsed', false));
  useEffect(() => {
    saveLocal('chat.sideCollapsed', chatSideCollapsed);
  }, [chatSideCollapsed]);

  /* ---------------------------------------------------------------- 联网创作 Agent 状态 */

  const [agentMode, setAgentMode] = useState<AgentMode>(() => loadLocal<AgentMode>('agent.mode', 'auto'));
  const [agentRuns, setAgentRuns] = useState<AgentRunState[]>([]);
  const [agentConfig, setAgentConfig] = useState<AgentConfigSnapshot | null>(null);
  const [agentUnavailable, setAgentUnavailable] = useState(false);
  const [lastRun, setLastRun] = useState<AgentLastRunSnapshot | null>(() => loadLastRunSnapshot());
  const [lastRunDismissed, setLastRunDismissed] = useState(false);
  const [batchRuns, setBatchRuns] = useState<AgentBatchState[]>([]);
  const [batchModalOpen, setBatchModalOpen] = useState(false);
  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const lastPersistedSnapshotRef = useRef('');
  const batchPollersRef = useRef<Map<string, { timer: number; controller: AbortController | null }>>(new Map());

  const abortRef = useRef<AbortController | null>(null);
  const [ttsOn, setTtsOn] = useState(() => isTtsEnabled());
  const [ttsSpeaking, setTtsSpeaking] = useState(false);

  // 订阅全局 TTS 状态：正在朗读时工具条显示 ⏹
  useEffect(() => subscribeTts((s) => setTtsSpeaking(s.speaking)), []);
  const agentAbortRef = useRef<AbortController | null>(null);
  const activeAgentRunRef = useRef<string | null>(null);
  const activeIdRef = useRef<string | undefined>(activeId);
  /** 已尝试写入会话的 runId，避免效果重复触发（失败后由「重试写入」删除） */
  const conversationPersistRef = useRef<Set<string>>(new Set());
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);

  const agentRunning = agentRuns.some((run) => run.status === 'running');
  const batchRunning = batchRuns.some((batch) => batch.status === 'starting' || batch.status === 'running');

  /* ---------------------------------------------------------------- 数据加载 */

  const refreshList = useCallback(async () => {
    try {
      const list = await get<ConversationSummary[]>('/api/conversations');
      setConversations(list);
      return list;
    } catch (err) {
      if (err instanceof ApiError) push('err', err.message);
      return [];
    } finally {
      setListLoading(false);
    }
  }, [push]);

  const loadConversation = useCallback(
    async (id: string) => {
      setLoadingConversation(true);
      setError(null);
      try {
        const conversation = await get<Conversation>(`/api/conversations/${id}`);
        setMessages(conversation.messages);
        setProviderId(conversation.providerId);
        setModelId(conversation.model);
        setPersonaId(conversation.personaId);
      } catch (err) {
        push('err', err instanceof Error ? err.message : '会话加载失败');
        setMessages([]);
      } finally {
        setLoadingConversation(false);
      }
    },
    [push],
  );

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  useEffect(() => {
    setLastRunDismissed(false);
    if (activeId) void loadConversation(activeId);
    else {
      setMessages([]);
      setPersonaId(undefined);
      setProviderId(settings.defaultChatProviderId ?? 'mock');
      setModelId(settings.defaultChatModel ?? 'nest-pro');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  // 读取联网创作配置（后端 404 时降级为本机缓存/默认值，不阻塞聊天）
  useEffect(() => {
    let alive = true;
    fetchAgentConfig()
      .then((snapshot) => {
        if (!alive) return;
        setAgentConfig(snapshot);
        setAgentUnavailable(!snapshot.available);
      })
      .catch(() => {
        if (alive) setAgentUnavailable(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  // 页面卸载时中止仍在进行的联网创作
  useEffect(() => {
    return () => {
      agentAbortRef.current?.abort();
    };
  }, []);

  // 最近一次成功结果写入本机缓存：刷新页面后（会话非空但无卡片）可显示「上次联网创作结果」
  // 已写入会话时快照仍会更新（persisted=true + conversationId），供其他会话/离线场景使用，但不再重复展示
  useEffect(() => {
    const latest = [...agentRuns].reverse().find((run) => run.status === 'done' && run.result);
    if (!latest) return;
    const signature = `${latest.id}|${latest.savedDoc?.id ?? ''}|${latest.savedMessage?.id ?? ''}|${latest.endedAt ?? 0}`;
    if (lastPersistedSnapshotRef.current === signature) return;
    const snapshot = buildLastRunSnapshot(latest);
    if (!snapshot) return;
    lastPersistedSnapshotRef.current = signature;
    saveLastRunSnapshot(snapshot);
    setLastRun(snapshot);
  }, [agentRuns]);

  useEffect(() => {
    if (!mobileSideOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileSideOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileSideOpen]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 220;
    if (nearBottom) el.scrollTo({ top: el.scrollHeight, behavior: streaming ? 'auto' : 'smooth' });
  }, [messages, stream, streaming, agentRuns]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(200, el.scrollHeight)}px`;
  }, [input]);

  /* ---------------------------------------------------------------- Agent 工具函数 */

  const patchRun = useCallback((runId: string, value: Partial<AgentRunState> | ((run: AgentRunState) => Partial<AgentRunState>)) => {
    setAgentRuns((prev) =>
      prev.map((run) => {
        if (run.id !== runId) return run;
        const next = typeof value === 'function' ? value(run) : value;
        return { ...run, ...next };
      }),
    );
  }, []);

  /**
   * 结果归档（兜底）：把解析/来源/提示词/图片整理成 Markdown，经 POST /api/docs/paste 存入文档工作室。
   * 主路径是写入会话（见 persistRunToConversation）；归档失败不影响会话写入，反之亦然。
   */
  const persistAgentRunDoc = useCallback(
    async (runId: string, result: AgentIllustrationResult) => {
      patchRun(runId, { savingDoc: true, saveDocError: undefined });
      const saved = await saveAgentRunAsDoc(result);
      if (saved.ok && saved.doc) {
        patchRun(runId, { savingDoc: false, savedDoc: saved.doc, saveDocError: undefined });
        push('ok', '联网创作结果已归档到文档工作室');
      } else {
        patchRun(runId, { savingDoc: false, saveDocError: saved.error ?? '保存失败' });
        push('err', `联网创作结果归档失败：${saved.error ?? '保存失败'}`);
      }
    },
    [patchRun, push],
  );

  /**
   * 主路径：把 assistant 摘要真正写入当前会话（无会话则先创建）。
   * 失败时保留归档兜底，卡片展示「写入会话失败，已保留归档」并允许重试。
   */
  const persistRunToConversation = useCallback(
    async (run: AgentRunState) => {
      if (!run.result) return;
      conversationPersistRef.current.add(run.id);
      patchRun(run.id, { savingMessage: true, saveMessageError: undefined });
      let createdConversationId = '';
      try {
        let conversationId = activeIdRef.current;
        if (!conversationId) {
          const conversation = await createAgentConversation({
            title: buildAgentConversationTitle(run.instruction, run.result.parsed),
            providerId: providerId || undefined,
            model: modelId || undefined,
            personaId,
          });
          conversationId = conversation.id;
          createdConversationId = conversationId;
          activeIdRef.current = conversationId;
          setActiveId(conversationId);
          window.history.replaceState(null, '', `#/chat?c=${conversationId}`);
        }
        const content = buildAgentSummary(run, { persisted: true });
        const appended = await appendAgentMessage(conversationId, {
          content,
          providerId: providerId || undefined,
          model: modelId || undefined,
          personaId,
          meta: {
            kind: 'agent-run',
            runId: run.id,
            instruction: run.instruction.slice(0, 200),
            docId: run.savedDoc?.id,
            docName: run.savedDoc?.name,
            jobId: run.jobId,
            demo: run.demo,
            images: run.images.filter((url) => !url.startsWith('data:')).slice(0, 2),
          },
        });
        patchRun(run.id, {
          savingMessage: false,
          savedMessage: { id: appended.message.id, conversationId },
          saveMessageError: undefined,
        });
        push('ok', '联网创作摘要已写入当前会话');
        if (createdConversationId) {
          await loadConversation(createdConversationId);
        } else {
          setMessages((prev) => (prev.some((message) => message.id === appended.message.id) ? prev : [...prev, appended.message]));
        }
        void refreshList();
      } catch (err) {
        const message = err instanceof Error ? err.message : '写入会话失败';
        // 创建了会话但摘要没写进去：删掉空会话，避免留下无消息会话
        if (createdConversationId) {
          await del(`/api/conversations/${createdConversationId}`).catch(() => {});
          setActiveId(undefined);
          activeIdRef.current = undefined;
          window.history.replaceState(null, '', '#/chat');
        }
        patchRun(run.id, { savingMessage: false, saveMessageError: message });
        push('err', `写入会话失败，已保留归档：${message}`);
      }
    },
    [patchRun, push, providerId, modelId, personaId, loadConversation, refreshList],
  );

  // 归档结束（成功或失败）后，自动把摘要写入当前会话；每个 run 只尝试一次，失败可手动重试
  useEffect(() => {
    if (loadingConversation) return;
    const candidate = [...agentRuns]
      .reverse()
      .find(
        (run) =>
          run.status === 'done' &&
          Boolean(run.result) &&
          !run.savingDoc &&
          !run.savingMessage &&
          !run.savedMessage &&
          !run.saveMessageError &&
          !conversationPersistRef.current.has(run.id),
      );
    if (!candidate) return;
    void persistRunToConversation(candidate);
  }, [agentRuns, loadingConversation, persistRunToConversation]);

  const retryPersistRun = useCallback(
    (run: AgentRunState) => {
      conversationPersistRef.current.delete(run.id);
      patchRun(run.id, { saveMessageError: undefined });
      void persistRunToConversation(run);
    },
    [patchRun, persistRunToConversation],
  );

  /* ---------------------------------------------------------------- 批量创作 */

  const patchBatch = useCallback(
    (localId: string, value: Partial<AgentBatchState> | ((batch: AgentBatchState) => Partial<AgentBatchState>)) => {
      setBatchRuns((prev) =>
        prev.map((batch) => {
          if (batch.localId !== localId) return batch;
          const next = typeof value === 'function' ? value(batch) : value;
          return { ...batch, ...next };
        }),
      );
    },
    [],
  );

  const stopBatchPolling = useCallback((localId: string) => {
    const entry = batchPollersRef.current.get(localId);
    if (entry) {
      window.clearInterval(entry.timer);
      entry.controller?.abort();
    }
    batchPollersRef.current.delete(localId);
  }, []);

  const stopAllBatchPolling = useCallback(() => {
    for (const localId of [...batchPollersRef.current.keys()]) stopBatchPolling(localId);
  }, [stopBatchPolling]);

  const startBatchPolling = useCallback(
    (localId: string, batchId: string) => {
      stopBatchPolling(localId);
      const poll = async () => {
        if (!batchPollersRef.current.has(localId)) return;
        const controller = new AbortController();
        const entry = batchPollersRef.current.get(localId);
        if (entry) entry.controller = controller;
        try {
          const snapshot = await fetchAgentBatch(batchId, controller.signal);
          if (!batchPollersRef.current.has(localId)) return;
          patchBatch(localId, (batch) => ({
            snapshot,
            status: snapshot.status === 'done' ? 'done' : batch.status === 'cancelled' ? 'cancelled' : 'running',
            pollError: undefined,
          }));
          if (snapshot.status === 'done') {
            stopBatchPolling(localId);
            push(
              'ok',
              `批量创作完成：${snapshot.completed}/${snapshot.total} 成功${snapshot.failed ? `，${snapshot.failed} 个失败` : ''}`,
            );
          }
        } catch (err) {
          if (!batchPollersRef.current.has(localId)) return;
          if (err instanceof DOMException && err.name === 'AbortError') return;
          patchBatch(localId, { pollError: err instanceof Error ? err.message : '轮询批次状态失败' });
        }
      };
      const timer = window.setInterval(() => {
        void poll();
      }, 1500);
      batchPollersRef.current.set(localId, { timer, controller: null });
      void poll();
    },
    [patchBatch, push, stopBatchPolling],
  );

  const startBatch = useCallback(
    async (instructions: string[], options: AgentBatchOptions) => {
      const state = createBatchState(instructions, options);
      setBatchRuns((prev) => [...prev, state]);
      setBatchModalOpen(false);
      push('info', `已提交批量创作（${instructions.length} 个角色），逐条顺序执行`);
      try {
        const snapshot = await createAgentBatch({
          instructions,
          providerId: options.providerId,
          model: options.model,
          templateId: options.templateId,
          materialId: options.materialId,
          headless: options.headless,
          enhance: options.enhance,
          sheet: options.sheet,
          searchEngine: options.searchEngine,
        });
        patchBatch(state.localId, { batchId: snapshot.id, snapshot, status: snapshot.status === 'done' ? 'done' : 'running' });
        if (snapshot.status === 'running') startBatchPolling(state.localId, snapshot.id);
      } catch (err) {
        const message = err instanceof Error ? err.message : '批量创作提交失败';
        const advice = agentErrorAdvice(message, err instanceof AgentApiError ? err.status : undefined);
        patchBatch(state.localId, { status: 'error', error: `${message}（${advice.hint}）` });
        push('err', `批量创作提交失败：${message}`);
      }
    },
    [patchBatch, push, startBatchPolling],
  );

  const cancelBatch = useCallback(
    async (localId: string) => {
      const batch = batchRuns.find((item) => item.localId === localId);
      stopBatchPolling(localId);
      if (!batch?.batchId) {
        patchBatch(localId, (item) => (item.status === 'done' ? {} : { status: 'cancelled', pollError: undefined }));
        push('info', '已取消本地批量等待');
        return;
      }
      try {
        const result = await cancelAgentBatch(batch.batchId);
        patchBatch(localId, (item) => ({
          status: 'cancelled',
          snapshot: result.batch ?? item.snapshot,
          cancelResult: { canceled: result.canceled, running: result.running, note: result.note },
          pollError: undefined,
        }));
        push(
          'info',
          `已取消 ${result.canceled} 个待执行子任务${result.running ? '；正在运行的子任务会继续完成' : ''}`,
        );
        // 仍在跑的子任务继续轮询，完成后卡片状态会更新为已完成（保留取消统计）
        if (result.running) startBatchPolling(localId, batch.batchId);
      } catch (err) {
        const message = err instanceof Error ? err.message : '取消请求失败';
        patchBatch(localId, { status: 'cancelled', pollError: `后端取消失败：${message}` });
        push('err', `批量取消失败：${message}`);
      }
    },
    [batchRuns, patchBatch, push, startBatchPolling, stopBatchPolling],
  );

  /** 载入历史批次（后端持久化快照）为只读卡片；运行中的批次会继续轮询并支持取消 */
  const loadHistoryBatch = useCallback(
    async (batchId: string) => {
      try {
        const snapshot = await fetchAgentBatch(batchId);
        const status = batchUiStatusOf(snapshot);
        const state: AgentBatchState = {
          localId: `history-${snapshot.id}-${Date.now()}`,
          batchId: snapshot.id,
          status,
          instructions: snapshot.items.map((item) => item.instruction),
          options: {
            providerId: snapshot.options.providerId,
            model: snapshot.options.model,
            templateId: snapshot.options.templateId,
            headless: snapshot.options.headless,
            searchEngine: snapshot.options.searchEngine,
          },
          createdAt: snapshot.createdAt,
          snapshot,
          history: true,
        };
        setBatchRuns((prev) => (prev.some((item) => item.batchId === snapshot.id) ? prev : [...prev, state]));
        setBatchModalOpen(false);
        push('info', '已载入历史批次（只读快照）');
        if (status === 'running') startBatchPolling(state.localId, snapshot.id);
      } catch (err) {
        push('err', `载入历史批次失败：${err instanceof Error ? err.message : '请求失败'}`);
      }
    },
    [push, startBatchPolling],
  );

  const retryFailedBatch = useCallback(
    (localId: string) => {
      const batch = batchRuns.find((item) => item.localId === localId);
      const failed = (batch?.snapshot?.items ?? []).filter((item) => item.status === 'failed').map((item) => item.instruction);
      if (!failed.length) {
        push('info', '没有失败的子任务需要重试');
        return;
      }
      push('info', `重试 ${failed.length} 个失败角色（新批次）`);
      void startBatch(failed.slice(0, 5), batch!.options);
    },
    [batchRuns, push, startBatch],
  );

  const saveBatchDoc = useCallback(
    async (localId: string) => {
      const batch = batchRuns.find((item) => item.localId === localId);
      if (!batch?.snapshot) return;
      patchBatch(localId, { savingDoc: true, saveDocError: undefined });
      const name = buildBatchDocName(batch.snapshot);
      const saved = await saveTextAsDoc(name, buildBatchDocMarkdown(batch.snapshot));
      if (saved.ok && saved.doc) {
        patchBatch(localId, { savingDoc: false, savedDoc: saved.doc });
        push('ok', '批量结果已保存为文档');
      } else {
        patchBatch(localId, { savingDoc: false, saveDocError: saved.error ?? '保存失败' });
        push('err', `批量结果保存文档失败：${saved.error ?? '保存失败'}`);
      }
    },
    [batchRuns, patchBatch, push],
  );

  const saveBatchConversation = useCallback(
    async (localId: string) => {
      const batch = batchRuns.find((item) => item.localId === localId);
      if (!batch?.snapshot) return;
      const snapshot = batch.snapshot;
      patchBatch(localId, { savingMessage: true, saveMessageError: undefined });
      let createdConversationId = '';
      try {
        let conversationId = activeIdRef.current;
        if (!conversationId) {
          const conversation = await createAgentConversation({
            title: `批量角色插画 · ${snapshot.total} 个角色`,
            providerId: providerId || undefined,
            model: modelId || undefined,
            personaId,
          });
          conversationId = conversation.id;
          createdConversationId = conversationId;
          activeIdRef.current = conversationId;
          setActiveId(conversationId);
          window.history.replaceState(null, '', `#/chat?c=${conversationId}`);
        }
        const content = buildBatchSummaryMarkdown(snapshot, { doc: batch.savedDoc });
        const appended = await appendAgentMessage(conversationId, {
          content,
          providerId: providerId || undefined,
          model: modelId || undefined,
          personaId,
          meta: {
            kind: 'agent-batch',
            batchId: snapshot.id,
            total: snapshot.total,
            completed: snapshot.completed,
            failed: snapshot.failed,
            docId: batch.savedDoc?.id,
            images: snapshot.items
              .flatMap((item) => item.result?.images ?? [])
              .filter((url) => !url.startsWith('data:'))
              .slice(0, 6),
          },
        });
        patchBatch(localId, { savingMessage: false, savedMessage: { id: appended.message.id, conversationId } });
        push('ok', '批量结果已写入当前会话');
        if (createdConversationId) {
          await loadConversation(createdConversationId);
        } else {
          setMessages((prev) => (prev.some((message) => message.id === appended.message.id) ? prev : [...prev, appended.message]));
        }
        void refreshList();
      } catch (err) {
        const message = err instanceof Error ? err.message : '写入会话失败';
        if (createdConversationId) {
          await del(`/api/conversations/${createdConversationId}`).catch(() => {});
          setActiveId(undefined);
          activeIdRef.current = undefined;
          window.history.replaceState(null, '', '#/chat');
        }
        patchBatch(localId, { savingMessage: false, saveMessageError: message });
        push('err', `批量结果写入会话失败：${message}`);
      }
    },
    [batchRuns, patchBatch, push, providerId, modelId, personaId, loadConversation, refreshList],
  );

  useEffect(() => {
    return () => {
      for (const entry of batchPollersRef.current.values()) {
        window.clearInterval(entry.timer);
        entry.controller?.abort();
      }
      batchPollersRef.current.clear();
    };
  }, []);

  const batchDefaults: AgentBatchDefaults = useMemo(
    () => ({
      providerId,
      model: modelId,
      searchEngine: agentConfig?.config?.searchEngine ?? 'bing',
      templateId: agentConfig?.config?.templateId,
      headless: agentConfig?.config?.headless ?? false,
    }),
    [providerId, modelId, agentConfig],
  );

  const setMode = useCallback(
    (next: AgentMode) => {
      setAgentMode(next);
      saveLocal('agent.mode', next);
      push('info', next === 'auto' ? '已恢复自动联网创作' : '已切回普通对话模式');
    },
    [push],
  );

  const buildAgentRequest = useCallback(
    (instruction: string): AgentRunRequest => {
      const config = agentConfig?.config;
      const body: AgentRunRequest = {
        instruction,
        headless: config?.headless ?? false,
        searchEngine: config?.searchEngine ?? 'bing',
        maxRefs: config?.maxRefs ?? 4,
      };
      const agentProviderId = config?.providerId ?? providerId;
      const agentModel = config?.model ?? modelId;
      if (agentProviderId) body.providerId = agentProviderId;
      if (agentModel) body.model = agentModel;
      if (config?.templateId) body.templateId = config.templateId;
      return body;
    },
    [agentConfig, providerId, modelId],
  );

  const executeAgentRun = useCallback(
    async (runId: string, instruction: string) => {
      const controller = new AbortController();
      agentAbortRef.current = controller;
      activeAgentRunRef.current = runId;
      // 总超时：>120s 视为卡死（可用 localStorage['starnest.agent.timeoutMs'] 在验收时覆盖）
      const timeoutOverride = Number(loadLocal<number | string>(AGENT_TIMEOUT_OVERRIDE_KEY, AGENT_RUN_TIMEOUT_MS));
      const runTimeoutMs = Number.isFinite(timeoutOverride) && timeoutOverride >= 1000 ? timeoutOverride : AGENT_RUN_TIMEOUT_MS;
      let timedOut = false;
      const timeoutTimer = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, runTimeoutMs);
      try {
        await streamAgentIllustration(
          buildAgentRequest(instruction),
          {
            onStep: (step) => patchRun(runId, (run) => ({ steps: applyStep(run.steps, step) })),
            onLog: (text, at) =>
              patchRun(runId, (run) => ({
                latestLog: text,
                logs: [...run.logs, { text, at }].slice(-120),
              })),
            onSources: (sources) => patchRun(runId, { sources }),
            onReferences: (references) => patchRun(runId, { references }),
            onPrompt: (prompt) => patchRun(runId, { prompt }),
            onImage: (url, jobId) =>
              patchRun(runId, (run) => ({
                images: run.images.includes(url) ? run.images : [...run.images, url],
                jobId: jobId ?? run.jobId,
              })),
            onDone: (result) => {
              const advice = result.error ? agentErrorAdvice(result.error) : null;
              patchRun(runId, (run) => {
                const outcome: 'done' | 'error' = result.error ? 'error' : 'done';
                return {
                  status: outcome,
                  result,
                  parsed: result.parsed ?? run.parsed,
                  demo: result.demo ?? run.demo,
                  sources: result.sources?.length ? result.sources : run.sources,
                  references: result.references?.length ? result.references : run.references,
                  prompt: result.prompt ?? run.prompt,
                  images: result.images?.length ? result.images : run.images,
                  jobId: result.jobId ?? run.jobId,
                  steps: finalizeSteps(result.steps?.length ? result.steps : run.steps, outcome),
                  error: result.error,
                  errorHint: advice?.hint,
                  retryHint: advice?.retry,
                  notReady: result.error ? isAgentNotReadyMessage(result.error) : undefined,
                  endedAt: result.endedAt ?? Date.now(),
                };
              });
              // 成功后自动归档（失败/中止不归档）
              if (!result.error) void persistAgentRunDoc(runId, result);
            },
            onError: (message) => {
              const advice = agentErrorAdvice(message);
              patchRun(runId, (run) => ({
                status: 'error',
                error: message,
                errorHint: advice.hint,
                retryHint: advice.retry,
                notReady: isAgentNotReadyMessage(message),
                steps: finalizeSteps(run.steps, 'error'),
                endedAt: Date.now(),
              }));
            },
            onStall: () =>
              patchRun(runId, (run) =>
                run.status === 'running' ? { latestLog: '连接似乎中断了，正在等待响应…（可停止后重试）' } : {},
              ),
            onDisconnect: () =>
              patchRun(runId, (run) => {
                if (run.status !== 'running') return {};
                const advice = agentErrorAdvice('流式连接已断开（网络中断或后端异常退出）');
                return {
                  status: 'error',
                  error: '流式连接已断开，没有收到 done 事件（可能被中断或后端异常退出）。',
                  errorHint: advice.hint,
                  retryHint: advice.retry,
                  steps: finalizeSteps(run.steps, 'error'),
                  endedAt: Date.now(),
                };
              }),
          },
          controller.signal,
        );
        // 正常结束但既没 done 也没 error（理论上 onDisconnect 已处理，这里兜底）
        patchRun(runId, (run) => {
          if (run.status !== 'running') return {};
          const advice = agentErrorAdvice('没有返回结果');
          return {
            status: 'error',
            error: '联网创作结束，但后端没有返回 done 结果。',
            errorHint: advice.hint,
            retryHint: advice.retry,
            steps: finalizeSteps(run.steps, 'error'),
            endedAt: Date.now(),
          };
        });
      } catch (err) {
        if (timedOut) {
          const advice = agentErrorAdvice('联网创作超时（>120s 未完成）');
          patchRun(runId, (run) =>
            run.status === 'running'
              ? {
                  status: 'error',
                  error: `联网创作超时：超过 ${Math.round(runTimeoutMs / 1000)}s 没有完成，已自动中止。`,
                  errorHint: advice.hint,
                  retryHint: advice.retry,
                  steps: finalizeSteps(run.steps, 'error'),
                  endedAt: Date.now(),
                }
              : {},
          );
        } else if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          patchRun(runId, (run) =>
            run.status === 'running'
              ? { status: 'stopped', endedAt: Date.now(), steps: finalizeSteps(run.steps, 'stopped') }
              : {},
          );
        } else {
          const message = err instanceof Error ? err.message : '联网创作失败';
          const status = err instanceof AgentApiError ? err.status : undefined;
          const advice = agentErrorAdvice(message, status);
          const notReady = err instanceof AgentApiError ? err.notReady : isAgentNotReadyMessage(message);
          if (notReady) setAgentUnavailable(true);
          patchRun(runId, (run) => ({
            status: 'error',
            error: message,
            errorHint: advice.hint,
            retryHint: advice.retry,
            notReady,
            steps: finalizeSteps(run.steps, 'error'),
            endedAt: Date.now(),
          }));
        }
      } finally {
        window.clearTimeout(timeoutTimer);
        if (agentAbortRef.current === controller) agentAbortRef.current = null;
        if (activeAgentRunRef.current === runId) activeAgentRunRef.current = null;
      }
    },
    [buildAgentRequest, patchRun, persistAgentRunDoc],
  );

  const startAgentRun = useCallback(
    (instruction: string) => {
      const runId = `agent-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const run: AgentRunState = {
        id: runId,
        instruction,
        status: 'running',
        steps: createInitialSteps(),
        logs: [{ text: '已启动联网创作流水线，等待后端事件…', at: Date.now() }],
        latestLog: '已启动联网创作流水线，等待后端事件…',
        sources: [],
        references: [],
        prompt: null,
        images: [],
        demo: false,
        startedAt: Date.now(),
      };
      setAgentRuns((prev) => [...prev, run]);
      void executeAgentRun(runId, instruction);
    },
    [executeAgentRun],
  );

  const stopActiveAgent = useCallback(() => {
    const runId = activeAgentRunRef.current;
    agentAbortRef.current?.abort();
    if (runId) {
      patchRun(runId, (run) =>
        run.status === 'running' ? { status: 'stopped', endedAt: Date.now(), steps: finalizeSteps(run.steps, 'stopped') } : {},
      );
    }
    push('info', '已停止联网创作');
  }, [patchRun, push]);

  const retryAgentRun = useCallback(
    (runId: string) => {
      if (agentRuns.some((run) => run.id !== runId && run.status === 'running')) {
        push('info', '请先停止正在进行的联网创作，再重试');
        return;
      }
      const target = agentRuns.find((run) => run.id === runId);
      if (!target) return;
      conversationPersistRef.current.delete(runId);
      patchRun(runId, () => ({
        status: 'running',
        steps: createInitialSteps(),
        logs: [{ text: '重新运行联网创作流水线…', at: Date.now() }],
        latestLog: '重新运行联网创作流水线…',
        sources: [],
        references: [],
        prompt: null,
        images: [],
        jobId: undefined,
        demo: false,
        error: undefined,
        errorHint: undefined,
        retryHint: undefined,
        notReady: undefined,
        parsed: undefined,
        result: undefined,
        savedDoc: undefined,
        savingDoc: false,
        saveDocError: undefined,
        savedMessage: undefined,
        savingMessage: false,
        saveMessageError: undefined,
        startedAt: Date.now(),
        endedAt: undefined,
      }));
      void executeAgentRun(runId, target.instruction);
    },
    [agentRuns, executeAgentRun, patchRun, push],
  );

  /* ---------------------------------------------------------------- 动作 */

  const pickModel = useCallback(
    (next: { providerId: string; modelId: string }) => {
      setProviderId(next.providerId);
      setModelId(next.modelId);
      if (activeId) void patch(`/api/conversations/${activeId}`, { providerId: next.providerId, model: next.modelId }).catch(() => {});
    },
    [activeId],
  );

  const startNewChat = useCallback(() => {
    abortRef.current?.abort();
    agentAbortRef.current?.abort();
    stopAllBatchPolling();
    setAgentRuns([]);
    setBatchRuns([]);
    setBatchModalOpen(false);
    setActiveId(undefined);
    setStream(null);
    setStreaming(false);
    setError(null);
    setInput('');
    setAttachments([]);
    navigate('/chat', { replace: true });
    window.setTimeout(() => inputRef.current?.focus(), 50);
  }, [stopAllBatchPolling]);

  const removeConversation = async (id: string) => {
    await del(`/api/conversations/${id}`).catch(() => {});
    if (id === activeId) startNewChat();
    void refreshList();
  };

  const togglePin = async (conversation: ConversationSummary) => {
    await patch(`/api/conversations/${conversation.id}`, { pinned: !conversation.pinned }).catch(() => {});
    void refreshList();
  };

  const addFiles = async (files: File[]) => {
    if (!files.length) return;
    setUploading(true);
    try {
      const uploaded = await uploadFiles('/api/assets', files);
      const withText: Attachment[] = [];
      for (let i = 0; i < uploaded.length; i++) {
        const attachment = uploaded[i];
        const file = files[i];
        if (file && attachment.kind !== 'image' && (file.type.startsWith('text/') || /\.(md|txt|json|csv|ts|tsx|js|py|log|yml|yaml)$/i.test(file.name))) {
          try {
            const text = await file.text();
            withText.push({ ...attachment, kind: 'text', text: text.slice(0, 24000) });
            continue;
          } catch {
            /* 读不出就按普通文件处理 */
          }
        }
        withText.push(attachment);
      }
      setAttachments((prev) => [...prev, ...withText]);
    } catch (err) {
      push('err', err instanceof Error ? err.message : '附件上传失败');
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  /** 统一发送入口：命中联网创作意图则走 Agent 流水线，否则走原有流式对话 */
  const send = async (override?: { text?: string; forceChat?: boolean }) => {
    const content = (override?.text ?? input).trim();
    if ((!content && !attachments.length) || streaming || agentRunning) return;

    if (!override?.forceChat && agentMode === 'auto' && !attachments.length && detectAgentIntent(content).matched) {
      setInput('');
      startAgentRun(content);
      return;
    }

    // 打断：用户发新消息时立刻停止朗读
    stopTts();
    let spokenText = '';
    const controller = new AbortController();
    abortRef.current = controller;
    setStreaming(true);
    setError(null);
    setStream({ content: '', reasoning: '' });
    setInput('');

    const localAttachments = attachments;
    setAttachments([]);

    const optimistic: ChatMessage = {
      id: `local-${Date.now()}`,
      role: 'user',
      content,
      attachments: localAttachments.length ? localAttachments : undefined,
      createdAt: Date.now(),
    };
    setMessages((prev) => [...prev, optimistic]);

    try {
      await streamChat(
        {
          conversationId: activeId,
          providerId,
          model: modelId,
          personaId,
          content,
          attachments: localAttachments,
        },
        {
          onMeta: (meta) => {
            if (!activeId) {
              setActiveId(meta.conversationId);
              window.history.replaceState(null, '', `#/chat?c=${meta.conversationId}`);
            }
          },
          onDelta: (text) => {
            spokenText += text;
            setStream((prev) => ({ content: (prev?.content ?? '') + text, reasoning: prev?.reasoning ?? '' }));
          },
          onReasoning: (text) => setStream((prev) => ({ content: prev?.content ?? '', reasoning: (prev?.reasoning ?? '') + text })),
          onDone: () => {
            setStream(null);
            // 自动朗读（开关打开时）；按句流式播放，首句先出声
            if (isTtsEnabled()) {
              const speech = speechTextOf(spokenText, 600);
              if (speech) {
                void speakStream(speech).catch((err) => {
                  console.warn('[tts] 朗读失败', err && err.message ? err.message : err);
                });
              }
            }
          },
          onError: (message) => setError(message),
        },
        controller.signal,
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        push('info', '已停止生成');
      } else {
        setError(err instanceof Error ? err.message : '发送失败');
      }
    } finally {
      setStreaming(false);
      abortRef.current = null;
      const conversationId = (window.location.hash.match(/c=([\w-]+)/) ?? [])[1];
      if (conversationId) {
        setActiveId(conversationId);
        void loadConversation(conversationId);
      }
      void refreshList();
      void post('/api/dorm/progress', { kind: 'chat' }).catch(() => {});
      window.setTimeout(() => inputRef.current?.focus(), 40);
    }
  };

  const stop = () => {
    stopTts();
    abortRef.current?.abort();
    setStreaming(false);
    setStream(null);
  };

  const openConversation = (id: string) => {
    if (id === activeId) return;
    abortRef.current?.abort();
    agentAbortRef.current?.abort();
    stopAllBatchPolling();
    setStream(null);
    setAgentRuns([]);
    setBatchRuns([]);
    setActiveId(id);
    navigate(`/chat?c=${id}`, { replace: true });
  };

  const persona = useMemo(() => ROOMMATES.find((r) => r.id === personaId), [personaId]);
  const visibleModels = useMemo(() => models.filter((m) => m.capabilities.includes('chat')), [models]);
  const currentModel = visibleModels.find((m) => m.providerId === providerId && m.modelId === modelId);
  const intentPreview = useMemo(() => detectAgentIntent(input), [input]);

  /* ---------------------------------------------------------------- 渲染：消息 */

  // 首次加载：无活动会话且已有会话时，自动选中最近一个（QA-X5）
  useEffect(() => {
    if (activeIdRef.current) return;
    const latest = conversations[0];
    if (!latest?.id) return;
    openConversation(latest.id);
  }, [conversations]);

  const renderMessage = (message: ChatMessage) => (
    <div key={message.id} className={`msg ${message.role} ${message.error ? 'error' : ''}`}>
      <div className="msg-head">
        <span>{message.role === 'user' ? settings.userName || '你' : persona?.name ?? '星巢助手'}</span>
        <span className="spacer" />
        <span className="tiny">{formatRelative(message.createdAt)}</span>
      </div>
      <div className="msg-bubble">
        {parseAgentMessageMeta(message.reasoning) ? (
          <div className="row" style={{ gap: 6, marginBottom: 6 }}>
            <Chip tone="accent" icon="spark">联网创作摘要</Chip>
            <span className="tiny muted">已写入当前会话</span>
          </div>
        ) : null}
        {message.attachments?.length ? (
          <div className="msg-attachments">
            {message.attachments.map((attachment) => (
              <a
                key={attachment.id}
                className="msg-attachment"
                href={attachment.url}
                target="_blank"
                rel="noreferrer"
                title={attachment.name}
              >
                {attachment.kind === 'image' && attachment.url ? (
                  <img src={attachment.url} alt={attachment.name} />
                ) : (
                  <span>{attachmentIcon(attachment.mime)}</span>
                )}
                <span style={{ maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{attachment.name}</span>
              </a>
            ))}
          </div>
        ) : null}
        {message.reasoning && showReasoning && !parseAgentMessageMeta(message.reasoning) ? (
          <details style={{ marginBottom: 8 }}>
            <summary className="tiny muted" style={{ cursor: 'pointer' }}>思考过程</summary>
            <div className="reasoning" style={{ marginTop: 6 }}>{message.reasoning}</div>
          </details>
        ) : null}
        {message.role === 'assistant' ? <Markdown text={message.content} /> : <div style={{ whiteSpace: 'pre-wrap' }}>{message.content}</div>}
      </div>
      {message.usage?.totalTokens ? <div className="tiny muted">{message.usage.totalTokens} tokens</div> : null}
    </div>
  );

  const renderAgentRun = (run: AgentRunState) => (
    <div className="agent-run" key={`run-${run.id}`}>
      <div className="msg user">
        <div className="msg-head">
          <span>{settings.userName || '你'}</span>
          <span className="spacer" />
          <span className="tiny">{formatRelative(run.startedAt)} · 联网创作</span>
        </div>
        <div className="msg-bubble">
          <div style={{ whiteSpace: 'pre-wrap' }}>{run.instruction}</div>
        </div>
      </div>
      <div className="msg assistant">
        <AgentRunCard
          run={run}
          onStop={stopActiveAgent}
          onRetry={() => retryAgentRun(run.id)}
          onSendAsChat={() => void send({ text: run.instruction, forceChat: true })}
          onSaveDoc={() => {
            if (run.result) void persistAgentRunDoc(run.id, run.result);
          }}
          onSaveMessage={() => {
            if (run.result) retryPersistRun(run);
          }}
          onOpenHistory={() => setHistoryModalOpen(true)}
        />
        {run.status === 'done' && !run.savedMessage ? (
          <div className="msg-bubble">
            <Markdown text={buildAgentSummary(run)} />
          </div>
        ) : null}
      </div>
    </div>
  );

  const timeline = useMemo(() => {
    type Entry =
      | { kind: 'message'; at: number; message: ChatMessage }
      | { kind: 'run'; at: number; run: AgentRunState }
      | { kind: 'batch'; at: number; batch: AgentBatchState };
    const entries: Entry[] = [
      ...messages.map((message) => ({ kind: 'message' as const, at: message.createdAt ?? 0, message })),
      ...agentRuns.map((run) => ({ kind: 'run' as const, at: run.startedAt, run })),
      ...batchRuns.map((batch) => ({ kind: 'batch' as const, at: batch.createdAt, batch })),
    ];
    return entries.sort((a, b) => a.at - b.at);
  }, [messages, agentRuns, batchRuns]);

  /** 会话里已经落库的联网创作 runId（与 localStorage 上次结果去重，避免重复展示） */
  const persistedRunIds = useMemo(() => persistedAgentRunIds(messages), [messages]);

  /** 会话非空但当前没有卡片时，展示本机缓存的「上次联网创作结果」（localStorage）；已落库则不展示 */
  const showLastRun = Boolean(
    lastRun &&
      !lastRunDismissed &&
      !loadingConversation &&
      messages.length > 0 &&
      agentRuns.length === 0 &&
      !persistedRunIds.has(lastRun.id) &&
      !(lastRun.persisted && lastRun.conversationId === activeId),
  );

  /* ---------------------------------------------------------------- 渲染 */

  return (
    <div className={`chat-shell ${chatSideCollapsed ? 'side-collapsed' : ''}`}>
      {mobileSideOpen ? <div className="chat-side-mask" onClick={() => setMobileSideOpen(false)} /> : null}
      <aside className={`chat-side ${mobileSideOpen ? 'chat-side-open' : ''}`}>
        <div className="chat-side-head">
          <div className="row between">
            <Button variant="primary" icon="plus" block onClick={startNewChat}>
              新对话
            </Button>
            <button className="btn btn-ghost btn-sm chat-side-close" aria-label="关闭会话列表" title="关闭" onClick={() => setMobileSideOpen(false)}>
              <Icon name="close" size={14} />
            </button>
          </div>
          <div className="tiny muted" style={{ textAlign: 'center' }}>
            Ctrl+K 跳转 · Ctrl+Enter 发送
          </div>
        </div>
        <div className="conv-list">
          {conversations.map((conversation) => (
            <div
              key={conversation.id}
              className={`conv-item ${conversation.id === activeId ? 'active' : ''}`}
              onClick={() => {
                openConversation(conversation.id);
                setMobileSideOpen(false);
              }}
            >
              <div className="row" style={{ gap: 6 }}>
                {conversation.pinned ? <Icon name="heart" size={11} /> : null}
                <span className="conv-title">{conversation.title}</span>
              </div>
              <div className="conv-preview">
                {conversation.preview || `${conversation.messageCount} 条消息`}
              </div>
              <div className="row" style={{ gap: 4, marginTop: 2, fontSize: 10.5, color: 'var(--text-mute)' }}>
                <span>{formatRelative(conversation.updatedAt)}</span>
                <span className="spacer" />
                <button
                  className="btn btn-ghost btn-sm"
                  style={{ padding: '0 4px', fontSize: 10 }}
                  onClick={(event) => {
                    event.stopPropagation();
                    void togglePin(conversation);
                  }}
                  title="置顶/取消置顶"
                >
                  {conversation.pinned ? '取消置顶' : '置顶'}
                </button>
                <button
                  className="btn btn-ghost btn-sm"
                  style={{ padding: '0 4px', fontSize: 10 }}
                  onClick={(event) => {
                    event.stopPropagation();
                    void removeConversation(conversation.id);
                  }}
                  title="删除会话"
                >
                  删除
                </button>
              </div>
            </div>
          ))}
          {!conversations.length && !listLoading ? <div className="tiny muted" style={{ padding: 10 }}>还没有会话</div> : null}
        </div>
      </aside>

      <div className="chat-main">
        <div className="chat-toolbar">
          <button
            className="btn btn-ghost btn-sm chat-side-toggle"
            onClick={() => setMobileSideOpen((v) => !v)}
            title="会话列表"
          >
            <Icon name="chat" size={14} />
            会话
          </button>
          <button
            className="btn btn-ghost btn-sm chat-side-collapse"
            onClick={() => setChatSideCollapsed((prev) => !prev)}
            title={chatSideCollapsed ? '展开会话列表' : '收起会话列表'}
            aria-label={chatSideCollapsed ? '展开会话列表' : '收起会话列表'}
          >
            <Icon name={chatSideCollapsed ? 'chevronRight' : 'chevronLeft'} size={14} />
          </button>
          <ModelPicker capability="chat" value={{ providerId, modelId }} onChange={pickModel} compact />
          <select
            className="select"
            style={{ width: 150, padding: '6px 26px 6px 10px', fontSize: 12.5, backgroundPosition: 'calc(100% - 14px) 16px, calc(100% - 9px) 16px' }}
            value={personaId ?? ''}
            onChange={(event) => setPersonaId(event.target.value || undefined)}
            title="选择人格（宿舍住客）"
          >
            <option value="">通用助手</option>
            {ROOMMATES.map((roommate) => (
              <option key={roommate.id} value={roommate.id}>
                {roommate.name} · {roommate.title.split(' · ')[0]}
              </option>
            ))}
          </select>
          {currentModel?.local ? <Chip tone="ok" icon="cpu">本地</Chip> : null}
          {persona ? <Chip tone="accent" icon="heart">{persona.name} 人格</Chip> : null}
          <span className="spacer" />
          <Button
            size="sm"
            variant="ghost"
            className={`chat-tts-toggle ${ttsOn ? 'on' : ''}`}
            onClick={() => {
              const next = !ttsOn;
              setTtsOn(next);
              setTtsEnabled(next);
              if (!next) stopTts();
              push('info', next ? '已开启语音播报（回复会自动朗读）' : '已关闭语音播报');
            }}
            title={ttsOn ? '语音播报：开（回复自动朗读，点一下关闭）' : '语音播报：关（点一下开启）'}
          >
            {ttsOn ? '🔊 语音' : '🔇 语音'}
          </Button>
          {ttsSpeaking ? (
            <Button size="sm" variant="ghost" className="chat-tts-stop" onClick={() => stopTts()} title="停止朗读（打断）">
              ⏹ 停止朗读
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            icon="spark"
            onClick={() => setBatchModalOpen(true)}
            disabled={agentRunning || batchRunning}
            title={
              agentRunning || batchRunning
                ? '当前有联网创作任务在运行，完成后再发起批量创作'
                : '一次为最多 5 个角色生成插画（逐条顺序执行）'
            }
          >
            批量创作
          </Button>
          <Button size="sm" variant="ghost" icon="eye" onClick={() => setShowSystem(true)}>
            系统提示
          </Button>
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => setShowReasoning((v) => !v)}>
            {showReasoning ? '隐藏思考' : '显示思考'}
          </Button>
        </div>

        <div className="agent-mode-bar">
          <button
            type="button"
            className={`agent-mode-chip ${agentMode === 'auto' ? '' : 'off'}`}
            onClick={() => setMode(agentMode === 'auto' ? 'off' : 'auto')}
            title={agentMode === 'auto' ? '点击切回普通对话' : '点击恢复自动联网创作'}
          >
            <Icon name="spark" size={11} />
            {agentMode === 'auto' ? '联网创作模式 · 可点此切回普通对话' : '普通对话模式 · 点此恢复自动联网创作'}
          </button>
          <span className="tiny muted">
            {agentMode === 'auto'
              ? '发送「生成 / 画 / 绘制 / 出图 / 插画 / 立绘 / 同人图」类指令会自动启动联网流水线'
              : '创作类指令不会自动联网，可在输入框旁重新打开'}
          </span>
          {agentUnavailable ? (
            <button type="button" className="agent-mode-link" onClick={() => navigate('/settings?s=engines')}>
              联网创作后端未就绪，去设置查看
            </button>
          ) : null}
        </div>

        <div className="messages" ref={scrollRef}>
          {loadingConversation ? <div className="tiny muted">加载会话中…</div> : null}

          {!messages.length && !stream && !agentRuns.length && !batchRuns.length && !loadingConversation ? (
            <div style={{ margin: 'auto', maxWidth: 720, width: '100%' }}>
              <div style={{ textAlign: 'center', marginBottom: 18 }}>
                <div style={{ fontSize: 22, fontWeight: 680, letterSpacing: '-0.02em' }}>今天想推进什么？</div>
                <div className="tiny muted" style={{ marginTop: 6 }}>
                  {persona ? `正在与「${persona.name}」对话：${persona.bio}` : `当前模型：${currentModel?.label ?? modelId}。可以选一位宿舍住客，让人格更有温度。`}
                </div>
              </div>
              <div className="grid grid-2">
                {QUICK_PROMPTS.map((prompt) => (
                  <div
                    key={prompt}
                    className="card card-hover tight"
                    style={{ cursor: 'pointer', fontSize: 12.5, color: 'var(--text-dim)' }}
                    onClick={() => {
                      setInput(prompt);
                      inputRef.current?.focus();
                    }}
                  >
                    <Icon name="spark" size={13} /> {prompt}
                  </div>
                ))}
              </div>
              <div
                className="card card-hover tight agent-welcome-example"
                style={{ cursor: 'pointer', marginTop: 12, display: 'grid', gap: 4 }}
                onClick={() => {
                  setInput(AGENT_EXAMPLE_INSTRUCTION);
                  inputRef.current?.focus();
                }}
                title="联网创作 Agent 会把这句话变成完整出图流水线"
              >
                <div className="row" style={{ gap: 6 }}>
                  <Icon name="spark" size={13} />
                  <strong style={{ fontSize: 12.5 }}>联网创作示例</strong>
                  <Chip tone="accent">自动识别</Chip>
                </div>
                <div className="tiny muted">{AGENT_EXAMPLE_INSTRUCTION}</div>
              </div>
              {!currentModel ? (
                <Card tight style={{ marginTop: 14 }}>
                  <div className="tiny">还没有可用的对话模型。先去「设置 → 模型与厂商」填一个密钥，或直接使用内置演示引擎。</div>
                  <Button size="sm" style={{ marginTop: 8 }} onClick={() => navigate('/settings')}>
                    去设置
                  </Button>
                </Card>
              ) : null}
            </div>
          ) : null}

          {timeline.map((entry) =>
            entry.kind === 'message' ? (
              renderMessage(entry.message)
            ) : entry.kind === 'batch' ? (
              <div className="msg assistant" key={entry.batch.localId}>
                <AgentBatchCard
                  batch={entry.batch}
                  onCancel={() => cancelBatch(entry.batch.localId)}
                  onRetryFailed={() => retryFailedBatch(entry.batch.localId)}
                  onSaveDoc={() => void saveBatchDoc(entry.batch.localId)}
                  onSaveConversation={() => void saveBatchConversation(entry.batch.localId)}
                />
              </div>
            ) : (
              renderAgentRun(entry.run)
            ),
          )}

          {showLastRun && lastRun ? (
            <div className="msg assistant">
              <AgentLastRunCard snapshot={lastRun} onDismiss={() => setLastRunDismissed(true)} />
            </div>
          ) : null}

          {stream ? (
            <div className="msg assistant">
              <div className="msg-bubble">
                {stream.reasoning && showReasoning ? <div className="reasoning" style={{ marginBottom: 8 }}>{stream.reasoning}</div> : null}
                {stream.content ? (
                  <Markdown text={stream.content} />
                ) : (
                  <div className="row" style={{ gap: 8 }}>
                    <span className="spinner" />
                    <span className="tiny muted">等待模型响应…</span>
                  </div>
                )}
              </div>
            </div>
          ) : null}

          {error ? (
            <div className="msg error assistant">
              <div className="msg-bubble">
                <div className="row" style={{ gap: 6 }}>
                  <Icon name="close" size={14} />
                  <strong>调用失败</strong>
                </div>
                <div className="tiny" style={{ marginTop: 4 }}>{error}</div>
                <div className="row" style={{ marginTop: 8, gap: 8 }}>
                  <Button size="sm" onClick={() => navigate('/settings')}>检查厂商配置</Button>
                  <Button size="sm" variant="ghost" onClick={() => setError(null)}>忽略</Button>
                </div>
              </div>
            </div>
          ) : null}
        </div>

        <div className="composer">
          <div className="composer-box">
            {voiceInterim ? (
              <div className="voice-interim" role="status" aria-live="polite">
                <span className="voice-interim-dot" />
                <span>{voiceInterim}</span>
                <span className="tiny muted">识别中…</span>
              </div>
            ) : null}
            {attachments.length ? (
              <div className="msg-attachments">
                {attachments.map((attachment) => (
                  <span key={attachment.id} className="msg-attachment">
                    {attachment.kind === 'image' && attachment.url ? <img src={attachment.url} alt={attachment.name} /> : <span>{attachmentIcon(attachment.mime)}</span>}
                    <span style={{ maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{attachment.name}</span>
                    <button
                      className="btn btn-ghost btn-sm"
                      style={{ padding: '0 2px' }}
                      onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== attachment.id))}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
            <textarea
              ref={inputRef}
              placeholder={
                agentMode === 'auto'
                  ? '输入问题，或直接说「帮我生成《少女前线》95式角色的插画」…（Enter 发送，Shift+Enter 换行）'
                  : persona
                    ? `和「${persona.name}」说点什么…（Enter 发送，Shift+Enter 换行）`
                    : '输入问题，或先拖入一张图片 / 一份文档…'
              }
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  if (event.ctrlKey || event.metaKey || (!streaming && !agentRunning)) void send();
                }
                if (event.key === 'Escape') {
                  if (streaming) {
                    event.preventDefault();
                    stop();
                  } else if (agentRunning) {
                    event.preventDefault();
                    stopActiveAgent();
                  }
                }
              }}
              onPaste={(event) => {
                const files = Array.from(event.clipboardData.files);
                if (files.length) {
                  event.preventDefault();
                  void addFiles(files);
                }
              }}
              onDrop={(event) => {
                const files = Array.from(event.dataTransfer.files);
                if (files.length) {
                  event.preventDefault();
                  void addFiles(files);
                }
              }}
            />
            <div className="composer-actions">
              <input
                ref={fileRef}
                type="file"
                multiple
                hidden
                onChange={(event) => void addFiles(Array.from(event.target.files ?? []))}
              />
              <Button size="sm" variant="ghost" icon="upload" loading={uploading} onClick={() => fileRef.current?.click()}>
                附件
              </Button>
              <VoiceInputButton
                disabled={streaming || agentRunning || uploading}
                onInterim={setVoiceInterim}
                onText={(text) => {
                  setInput((prev) => (prev ? `${prev}${/\s$/.test(prev) ? '' : ' '}${text}` : text));
                  setVoiceInterim('');
                  inputRef.current?.focus();
                }}
              />
              <button
                type="button"
                className={`agent-composer-toggle ${agentMode === 'auto' ? 'on' : ''}`}
                role="switch"
                aria-checked={agentMode === 'auto'}
                onClick={() => setMode(agentMode === 'auto' ? 'off' : 'auto')}
                title={agentMode === 'auto' ? '联网创作：自动（点击关闭）' : '联网创作：关闭（点击恢复自动）'}
              >
                <Icon name="spark" size={12} />
                联网创作 {agentMode === 'auto' ? '· 自动' : '· 关闭'}
              </button>
              <span className="composer-hint">
                {intentPreview.matched && agentMode === 'auto' && input.trim()
                  ? intentPreview.hint
                  : '支持图片 / 文本 / PDF / Word（图片需模型支持视觉）'}
              </span>
              <span className="spacer" />
              {intentPreview.matched && agentMode === 'off' && input.trim() ? (
                <button type="button" className="agent-mode-link" onClick={() => setMode('auto')}>
                  创作意图已识别，点此开启联网创作
                </button>
              ) : null}
              {streaming ? (
                <Button size="sm" variant="danger" icon="stop" onClick={stop}>
                  停止
                </Button>
              ) : agentRunning ? (
                <Button size="sm" variant="danger" icon="stop" onClick={stopActiveAgent}>
                  停止创作
                </Button>
              ) : (
                <Button size="sm" variant="primary" icon="send" onClick={() => void send()} disabled={!input.trim() && !attachments.length}>
                  发送
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>

      <AgentBatchModal
        open={batchModalOpen}
        defaultOptions={batchDefaults}
        busy={batchRunning}
        onClose={() => setBatchModalOpen(false)}
        onSubmit={(instructions, options) => void startBatch(instructions, options)}
        onLoadHistory={(batchId) => void loadHistoryBatch(batchId)}
      />

      <AgentHistoryModal open={historyModalOpen} onClose={() => setHistoryModalOpen(false)} />

      <SystemPromptModal
        open={showSystem}
        onClose={() => setShowSystem(false)}
        personaId={personaId}
        modelLabel={currentModel?.label ?? modelId}
        providerLabel={currentModel?.providerName ?? providerId}
      />
    </div>
  );
}

function SystemPromptModal({
  open,
  onClose,
  personaId,
  modelLabel,
  providerLabel,
}: {
  open: boolean;
  onClose: () => void;
  personaId?: string;
  modelLabel: string;
  providerLabel: string;
}) {
  const [data, setData] = useState<{ system: string; persona: string | null; tokens: number } | null>(null);
  useEffect(() => {
    if (!open) return;
    void get<{ system: string; persona: string | null; tokens: number }>(
      `/api/chat/preview-prompt${personaId ? `?personaId=${personaId}` : ''}`,
    )
      .then(setData)
      .catch(() => setData(null));
  }, [open, personaId]);

  return (
    <Modal open={open} title="本次对话的系统提示" onClose={onClose} footer={<Button onClick={onClose}>关闭</Button>}>
      <div className="tiny muted" style={{ marginBottom: 8 }}>
        厂商：{providerLabel} · 模型：{modelLabel} · 约占 {data?.tokens ?? '-'} tokens
      </div>
      <pre className="terminal-out" style={{ maxHeight: 320 }}>{data?.system ?? '加载中…'}</pre>
      {data?.persona ? (
        <>
          <div className="tiny muted" style={{ margin: '12px 0 8px' }}>人格注入（宿舍住客）</div>
          <pre className="terminal-out" style={{ maxHeight: 200 }}>{data.persona}</pre>
        </>
      ) : null}
      <div className="tiny muted" style={{ marginTop: 10 }}>
        提示词由「设置 → 称呼与语气」和人格设定合成；修改后对新消息生效。
      </div>
    </Modal>
  );
}
