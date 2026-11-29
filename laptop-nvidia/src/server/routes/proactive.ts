import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ackSuggestion, proactiveText, suggestionState } from '../services/proactive.ts';

/**
 * 主动回忆 API
 *
 * - GET  /api/proactive?roommateId=&horizonDays=  到期待提醒（今天已提醒的不再返回）
 * - POST /api/proactive/ack {memoryId}            标记已提醒/已忽略（当天不再提示）
 * - GET  /api/proactive/text?roommateId=          给对话/气泡用的一段中文（无则为空串）
 */
export default async function proactiveRoutes(app: FastifyInstance) {
  app.get('/api/proactive', async (req) => {
    const { roommateId, horizonDays } = req.query as { roommateId?: string; horizonDays?: string };
    const state = suggestionState(roommateId || 'shenxue', Number(horizonDays) || 2);
    return { ...state, text: proactiveText(roommateId || 'shenxue') };
  });

  app.get('/api/proactive/text', async (req) => {
    const { roommateId, limit } = req.query as { roommateId?: string; limit?: string };
    return { text: proactiveText(roommateId || 'shenxue', Number(limit) || 2) };
  });

  app.post('/api/proactive/ack', async (req, reply) => {
    const parsed = z.object({ memoryId: z.string().min(1).max(64) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 memoryId' });
    const ok = ackSuggestion(parsed.data.memoryId);
    if (!ok) return reply.code(404).send({ error: '记忆不存在或已遗忘' });
    return { ok: true, ...suggestionState() };
  });
}
