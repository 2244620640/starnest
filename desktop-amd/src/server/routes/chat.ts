import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, getSettings, logActivity } from '../db.ts';
import { buildMessages, complete, streamChat, type GatewayMessage, type StreamOptions } from '../gateway.ts';
import { getProvider } from '../db.ts';
import { assetDataUrl, toModelImage } from '../services/assets.ts';
import { estimateTokens, errorMessage, now, safeJson, sleep, truncate, uid } from '../utils.ts';
import { notifyUserMessage } from '../services/house/engine.ts';
import { roommateSystemPrompt, ROOMMATE_BY_ID } from '../../shared/characters.ts';
import type {
  Attachment,
  ChatMessage,
  ChatStreamEvent,
  ChatStreamRequest,
  Conversation,
  TokenUsage,
} from '../../shared/types.ts';

interface ConversationRow {
  id: string;
  title: string;
  provider_id: string;
  model: string;
  persona_id: string | null;
  pinned: number;
  created_at: number;
  updated_at: number;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  role: string;
  content: string;
  attachments: string | null;
  provider_id: string | null;
  model: string | null;
  persona_id: string | null;
  reasoning: string | null;
  usage: string | null;
  error: string | null;
  created_at: number;
}

const MAX_HISTORY_MESSAGES = 30;
const MAX_PROMPT_CHARS = 120_000;

function rowToMessage(row: MessageRow): ChatMessage {
  return {
    id: row.id,
    role: row.role as ChatMessage['role'],
    content: row.content,
    attachments: safeJson<Attachment[] | undefined>(row.attachments, undefined),
    providerId: row.provider_id ?? undefined,
    model: row.model ?? undefined,
    personaId: row.persona_id ?? undefined,
    reasoning: row.reasoning ?? undefined,
    usage: safeJson<TokenUsage | undefined>(row.usage, undefined),
    error: row.error ?? undefined,
    createdAt: row.created_at,
  };
}

function getConversationRow(id: string): ConversationRow | undefined {
  return db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as ConversationRow | undefined;
}

export function loadConversation(id: string, withMessages = true): Conversation | null {
  const row = getConversationRow(id);
  if (!row) return null;
  const messages = withMessages
    ? (db
        .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(id) as unknown as MessageRow[]).map(rowToMessage)
    : [];
  return {
    id: row.id,
    title: row.title,
    providerId: row.provider_id,
    model: row.model,
    personaId: row.persona_id ?? undefined,
    pinned: row.pinned === 1,
    messages,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function uniqueTitle(title: string): string {
  const base = (title || '新的对话').trim() || '新的对话';
  const exists = (candidate: string) => Boolean(db.prepare('SELECT 1 FROM conversations WHERE title = ? LIMIT 1').get(candidate));
  if (!exists(base)) return base;
  for (let i = 2; i < 50; i++) {
    const candidate = `${base} · ${i}`;
    if (!exists(candidate)) return candidate;
  }
  return `${base} · ${Date.now().toString(36)}`;
}

function createConversation(input: { title?: string; providerId: string; model: string; personaId?: string }): Conversation {
  const id = uid('c');
  const ts = now();
  const title = uniqueTitle(input.title ?? '新的对话');
  db.prepare(
    'INSERT INTO conversations (id, title, provider_id, model, persona_id, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
  ).run(id, title, input.providerId, input.model, input.personaId ?? null, ts, ts);
  return loadConversation(id)!;
}

function insertMessage(conversationId: string, msg: Omit<ChatMessage, 'id' | 'createdAt'>): ChatMessage {
  const full: ChatMessage = { ...msg, id: uid('m'), createdAt: now() };
  db.prepare(
    `INSERT INTO messages (id, conversation_id, role, content, attachments, provider_id, model, persona_id, reasoning, usage, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    full.id,
    conversationId,
    full.role,
    full.content,
    full.attachments ? JSON.stringify(full.attachments) : null,
    full.providerId ?? null,
    full.model ?? null,
    full.personaId ?? null,
    full.reasoning ?? null,
    full.usage ? JSON.stringify(full.usage) : null,
    full.error ?? null,
    full.createdAt,
  );
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(full.createdAt, conversationId);
  return full;
}

function attachmentText(attachments: Attachment[] | undefined): string {
  if (!attachments?.length) return '';
  const blocks: string[] = [];
  for (const a of attachments) {
    if (a.kind === 'image') continue;
    const text = a.text ?? '';
    if (text) blocks.push(`【附件：${a.name}】\n${truncate(text, 20000)}`);
    else blocks.push(`【附件：${a.name}（${a.mime || '未知类型'}，${a.size ?? 0} 字节，未解析正文）】`);
  }
  return blocks.length ? `\n\n${blocks.join('\n\n')}` : '';
}

function buildHistory(conversationId: string, modelHasVision: boolean): GatewayMessage[] {
  const rows = db
    .prepare('SELECT * FROM messages WHERE conversation_id = ? AND error IS NULL ORDER BY created_at ASC, rowid ASC')
    .all(conversationId) as unknown as MessageRow[];
  const recent = rows.slice(-MAX_HISTORY_MESSAGES);
  const out: GatewayMessage[] = [];
  let total = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    const msg = rowToMessage(recent[i]);
    let content = `${msg.content}${attachmentText(msg.attachments)}`;
    if (total + content.length > MAX_PROMPT_CHARS) {
      if (out.length === 0) content = truncate(content, 20000);
      else break;
    }
    const images: string[] = [];
    if (modelHasVision) {
      for (const a of msg.attachments ?? []) {
        if (a.kind !== 'image') continue;
        const data = a.url ? toModelImage(a.url) : null;
        if (data) images.push(data);
        else if (a.id) {
          const url = assetDataUrl(a.id);
          if (url) images.push(url);
        }
      }
    } else if ((msg.attachments ?? []).some((a) => a.kind === 'image')) {
      content += '\n\n（用户上传了图片，但当前模型不具备视觉能力，无法查看图片内容）';
    }
    out.unshift({ role: msg.role, content, images: images.length ? images : undefined });
    total += content.length;
  }
  return out;
}

function defaultSystemPrompt(personaId?: string): string {
  const settings = getSettings();
  const tone =
    settings.assistantTone === 'concise'
      ? '回答简洁，先给结论，少客套。'
      : settings.assistantTone === 'playful'
        ? '语气轻松俏皮一些，但信息必须准确。'
        : settings.assistantTone === 'professional'
          ? '使用专业、克制的表达，像资深顾问。'
          : '语气温和自然，像一个可靠的朋友。';
  const roommate = personaId ? ROOMMATE_BY_ID.get(personaId) : undefined;
  const who = roommate ? `你的对接口吻来自宿舍住客「${roommate.name}」。` : '';
  return `你是「星巢 StarNest」私人 AI 工作台的助手，服务对象是 ${settings.userName}。${who}
你熟悉这个工作台的能力：对话、文档处理、代码工作区、图像/视频生成、3D 渲染、宿舍陪伴。
${tone}
回答使用 Markdown；代码块标注语言；不确定的事实要明确说明，不要编造。`;
}

export default async function chatRoutes(app: FastifyInstance) {
  /* ---------------------------------------------------------------- 会话 CRUD */

  app.get('/api/conversations', async () => {
    const rows = db
      .prepare('SELECT * FROM conversations ORDER BY pinned DESC, updated_at DESC')
      .all() as unknown as ConversationRow[];
    return rows.map((row) => {
      const count = db.prepare('SELECT COUNT(*) AS c FROM messages WHERE conversation_id = ?').get(row.id) as { c: number };
      const last = db
        .prepare('SELECT content FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1')
        .get(row.id) as { content: string } | undefined;
      return {
        ...loadConversation(row.id, false)!,
        messageCount: Number(count?.c ?? 0),
        preview: last?.content?.slice(0, 120) ?? '',
      };
    });
  });

  app.get('/api/conversations/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const conversation = loadConversation(id);
    if (!conversation) return reply.code(404).send({ error: '会话不存在' });
    return conversation;
  });

  app.post('/api/conversations', async (req) => {
    const body = (req.body ?? {}) as { title?: string; providerId?: string; model?: string; personaId?: string };
    const settings = getSettings();
    return createConversation({
      title: body.title,
      providerId: body.providerId ?? settings.defaultChatProviderId ?? 'mock',
      model: body.model ?? settings.defaultChatModel ?? 'nest-pro',
      personaId: body.personaId,
    });
  });

  app.patch('/api/conversations/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = getConversationRow(id);
    if (!row) return reply.code(404).send({ error: '会话不存在' });
    const body = (req.body ?? {}) as { title?: string; pinned?: boolean; providerId?: string; model?: string; personaId?: string };
    db.prepare('UPDATE conversations SET title = ?, pinned = ?, provider_id = ?, model = ?, persona_id = ?, updated_at = ? WHERE id = ?').run(
      body.title ?? row.title,
      body.pinned === undefined ? row.pinned : body.pinned ? 1 : 0,
      body.providerId ?? row.provider_id,
      body.model ?? row.model,
      body.personaId === undefined ? row.persona_id : body.personaId,
      now(),
      id,
    );
    return loadConversation(id, false);
  });

  app.delete('/api/conversations/:id', async (req) => {
    const { id } = req.params as { id: string };
    db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id);
    db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
    return { ok: true };
  });

  /* ---------------------------------------------------------------- 流式对话 */

  app.post('/api/chat/stream', async (req, reply) => {
    const parsed = z
      .object({
        conversationId: z.string().optional(),
        providerId: z.string().min(1),
        model: z.string().min(1),
        personaId: z.string().optional(),
        content: z.string(),
        attachments: z.array(z.any()).optional(),
        temperature: z.number().min(0).max(2).optional(),
        maxTokens: z.number().int().min(1).max(64000).optional(),
        systemPrompt: z.string().optional(),
        reasoningEffort: z.enum(['off', 'low', 'medium', 'high']).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法', detail: parsed.error.issues });
    const body = parsed.data as ChatStreamRequest;

    const provider = getProvider(body.providerId);
    if (!provider) return reply.code(404).send({ error: '所选厂商不存在，请到设置里检查' });
    const model = provider.models.find((m) => m.id === body.model);
    const modelHasVision = Boolean(model?.capabilities.includes('vision'));

    const settings = getSettings();
    const personaId = body.personaId;
    const conversation = body.conversationId
      ? loadConversation(body.conversationId, false)
      : createConversation({
          title: body.content.slice(0, 28) || '新的对话',
          providerId: provider.id,
          model: body.model,
          personaId,
        });
    if (!conversation) return reply.code(404).send({ error: '会话不存在' });

    const attachments = (body.attachments ?? []) as Attachment[];
    insertMessage(conversation.id, {
      role: 'user',
      content: body.content,
      attachments: attachments.length ? attachments : undefined,
      providerId: provider.id,
      model: body.model,
      personaId,
    });
    db.prepare('UPDATE conversations SET provider_id = ?, model = ?, persona_id = ?, updated_at = ? WHERE id = ?').run(
      provider.id,
      body.model,
      personaId ?? null,
      now(),
      conversation.id,
    );

    const history = buildHistory(conversation.id, modelHasVision);

    // 小屋联动（fish-house 语义）：收到消息后角色先走向「回消息」节点，
    // 最多等 3 秒让画面切到回消息状态，再开始真正生成回复。
    if (personaId) {
      try {
        await Promise.race([notifyUserMessage(personaId), sleep(3000)]);
      } catch {
        /* 小屋未激活/主题不匹配时忽略 */
      }
    }
    const gatewayMessages: GatewayMessage[] = [
      {
        role: 'system',
        content:
          body.systemPrompt ??
          (personaId ? `${defaultSystemPrompt(personaId)}\n\n${roommateSystemPrompt(personaId)}` : defaultSystemPrompt()),
      },
      ...history,
    ];

    const assistantId = uid('m');
    const controller = new AbortController();
    const res = reply.raw;
    reply.hijack();

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: ChatStreamEvent) => {
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        /* 连接已关闭 */
      }
    };

    send({ type: 'meta', conversationId: conversation.id, messageId: assistantId, providerId: provider.id, model: body.model });

    res.on('close', () => controller.abort());

    const options: StreamOptions = {
      temperature: body.temperature,
      maxTokens: body.maxTokens,
      signal: controller.signal,
      personaId,
      reasoning: body.reasoningEffort,
    };

    let content = '';
    let reasoning = '';
    let usage: TokenUsage | undefined;
    let failure: string | undefined;

    try {
      for await (const chunk of streamChat(provider, body.model, gatewayMessages, options)) {
        if (chunk.type === 'delta') {
          content += chunk.text;
          send({ type: 'delta', text: chunk.text });
        } else if (chunk.type === 'reasoning') {
          reasoning += chunk.text;
          send({ type: 'reasoning', text: chunk.text });
        } else if (chunk.type === 'usage') {
          usage = chunk.usage;
          send({ type: 'usage', usage: chunk.usage });
        }
      }
    } catch (err) {
      failure = errorMessage(err);
      if (!/aborted|abort/i.test(failure)) send({ type: 'error', message: failure });
    }

    if (content || reasoning || failure) {
      insertMessage(conversation.id, {
        role: 'assistant',
        content: content || (failure ? `⚠️ 调用失败：${failure}` : ''),
        providerId: provider.id,
        model: body.model,
        personaId,
        reasoning: reasoning || undefined,
        usage,
        error: failure,
      });
    }
    if (!failure) {
      const titleRow = getConversationRow(conversation.id);
      if (titleRow && (titleRow.title === '新的对话' || titleRow.title === '未命名对话') && body.content) {
        db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(body.content.slice(0, 28), conversation.id);
      }
      logActivity('chat', `与 ${provider.name} 完成一次对话`);
    }

    if (!failure) {
      send({ type: 'done', messageId: assistantId, content, usage });
    }
    res.end();
    return reply;
  });

  /* ---------------------------------------------------------------- 工具：一次性补全 */

  app.post('/api/chat/complete', async (req, reply) => {
    const parsed = z
      .object({
        providerId: z.string(),
        model: z.string(),
        system: z.string().optional(),
        prompt: z.string(),
        temperature: z.number().optional(),
        maxTokens: z.number().optional(),
        json: z.boolean().optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法' });
    const body = parsed.data;
    const provider = getProvider(body.providerId);
    if (!provider) return reply.code(404).send({ error: '厂商不存在' });
    const messages: GatewayMessage[] = [];
    if (body.system) messages.push({ role: 'system', content: body.system });
    messages.push({ role: 'user', content: body.prompt });
    try {
      const result = await complete(provider, body.model, messages, {
        temperature: body.temperature,
        maxTokens: body.maxTokens,
      });
      return { text: result.text, usage: result.usage, tokens: estimateTokens(result.text) };
    } catch (err) {
      return reply.code(502).send({ error: errorMessage(err) });
    }
  });

  /* ---------------------------------------------------------------- 追加消息（Agent 结果落库） */

  app.post('/api/conversations/:id/messages', async (req, reply) => {
    const { id } = req.params as { id: string };
    const conversation = loadConversation(id, false);
    if (!conversation) return reply.code(404).send({ error: '会话不存在' });
    const parsed = z
      .object({
        role: z.enum(['assistant', 'user']).default('assistant'),
        content: z.string().min(1),
        attachments: z.array(z.any()).optional(),
        providerId: z.string().optional(),
        model: z.string().optional(),
        personaId: z.string().optional(),
        meta: z.record(z.string(), z.unknown()).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法', detail: parsed.error.issues });
    const body = parsed.data;
    const message = insertMessage(conversation.id, {
      role: body.role,
      content: body.content,
      attachments: (body.attachments ?? []) as Attachment[],
      providerId: body.providerId,
      model: body.model,
      personaId: body.personaId,
    });
    if (body.meta) {
      try {
        db.prepare('UPDATE messages SET reasoning = ? WHERE id = ?').run(
          `agent-meta:${JSON.stringify(body.meta).slice(0, 4000)}`,
          message.id,
        );
      } catch {
        /* 附加元信息失败不影响消息 */
      }
    }
    logActivity('chat', `会话追加一条${body.role === 'user' ? '用户' : '助手'}消息（外部写入）`);
    return { message, conversationId: conversation.id };
  });
  app.get('/api/chat/preview-prompt', async (req) => {
    const { personaId } = req.query as { personaId?: string };
    return {
      system: defaultSystemPrompt(personaId),
      persona: personaId ? roommateSystemPrompt(personaId) : null,
      tokens: estimateTokens(defaultSystemPrompt(personaId)),
    };
  });
}
