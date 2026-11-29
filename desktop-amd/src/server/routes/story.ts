import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, getSettings } from '../db.ts';
import { now } from '../utils.ts';
import { ingestStoryText, resetStory, storyChat, storyState, summarizePending } from '../services/story.ts';

/**
 * 文本游戏 · 剧情记忆接口
 *
 * POST /api/story/ingest   { text, game? }  OCR/粘贴的剧情文本入队（攒够 8 行自动归纳）
 * GET  /api/story/state    章节/摘要/角色/猜想/最近事件
 * POST /api/story/chat     { message }     陪你聊剧情、推理、记猜想
 * POST /api/story/mode     { enabled }     剧情模式开关（开启后桌宠聊天走剧情记忆）
 * POST /api/story/reset    清空当前存档剧情记忆
 */
const KV_STORY = 'story.enabled';

function storyModeEnabled(): boolean {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(KV_STORY) as { value?: string } | undefined;
  return row?.value === 'true';
}

function setStoryMode(enabled: boolean): void {
  db.prepare('INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(
    KV_STORY,
    enabled ? 'true' : 'false',
    now(),
  );
}

export default async function storyRoutes(app: FastifyInstance) {
  app.post('/api/story/ingest', async (req, reply) => {
    const parsed = z
      .object({ text: z.string().min(1).max(20_000), game: z.string().max(60).optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '需要 text（OCR 文本）' });
    const { sessionId, added } = ingestStoryText(parsed.data.text, parsed.data.game ?? '文本游戏');
    let summarized = false;
    let highlight: string | null = null;
    let rounds = 0;
    if (added > 0) {
      // 长文本会一次进很多行：循环归纳，直到待归纳不足 8 行（最多 5 轮，避免卡住请求）
      while (rounds < 5) {
        const result = await summarizePending(sessionId, 8);
        if (!result.summarized) break;
        summarized = true;
        if (result.highlight) highlight = result.highlight;
        rounds += 1;
      }
    }
    const state = storyState();
    // 长文本一次可能进几百行：请求先返回，剩余待归纳行后台继续排空（最多 30 轮）
    if (state.pendingLines >= 8) {
      void (async () => {
        for (let i = 0; i < 30; i += 1) {
          const r = await summarizePending(sessionId, 8);
          if (!r.summarized) break;
        }
      })().catch(() => undefined);
    }
    return { ok: true, added, summarized, highlight, state };
  });

  app.get('/api/story/state', async () => storyState());

  app.post('/api/story/chat', async (req, reply) => {
    const parsed = z.object({ message: z.string().trim().min(1).max(1000) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '需要 message' });
    const result = await storyChat(parsed.data.message);
    return { ok: result.ok, reply: result.reply, savedGuess: result.savedGuess, ms: result.ms };
  });

  app.post('/api/story/mode', async (req, reply) => {
    const parsed = z.object({ enabled: z.boolean() }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '需要 enabled: true/false' });
    setStoryMode(parsed.data.enabled);
    return { ok: true, enabled: parsed.data.enabled };
  });

  app.get('/api/story/mode', async () => ({ ok: true, enabled: storyModeEnabled() }));

  app.post('/api/story/reset', async () => resetStory());

  app.get('/api/story/settings', async () => ({ ok: true, userName: getSettings().userName }));
}
