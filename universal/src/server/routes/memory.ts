import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { errorMessage } from '../utils.ts';
import {
  addMemory,
  autoRemember,
  buildMemoryBlock,
  extractCandidates,
  findDuplicateGroups,
  mergeMemories,
  forgetMemory,
  listMemories,
  memoryStats,
  restoreMemory,
  searchMemories,
} from '../services/memory.ts';

/**
 * 长期记忆 API（陪伴助手的「记得」能力）
 *
 * - GET    /api/memory               列表（可按 roommateId 过滤）
 * - GET    /api/memory/stats         统计（总数/有效数/按类型）
 * - POST   /api/memory               手动新增一条
 * - POST   /api/memory/search        关键词检索（重要度+新鲜度排序，不走向量）
 * - POST   /api/memory/extract       从一句用户话里抽取候选（dry-run，不写库）
 * - POST   /api/memory/auto          抽取并写入（只写高置信：显式记住/自我介绍/重要日期）
 * - POST   /api/memory/context       预览注入给模型的记忆块（调试/验收用）
 * - DELETE /api/memory/:id           墓碑软删除
 * - POST   /api/memory/:id/restore   恢复软删除
 */

const KIND = z.enum(['preference', 'fact', 'event', 'milestone', 'correction', 'observation']);

export default async function memoryRoutes(app: FastifyInstance) {
  app.get('/api/memory', async (req) => {
    const { roommateId, limit, includeDeleted } = req.query as { roommateId?: string; limit?: string; includeDeleted?: string };
    const withDeleted = includeDeleted === '1' || includeDeleted === 'true';
    return { memories: listMemories(roommateId || undefined, Number(limit) || 100, withDeleted), stats: memoryStats() };
  });

  app.get('/api/memory/stats', async () => memoryStats());

  app.post('/api/memory', async (req, reply) => {
    const parsed = z
      .object({
        roommateId: z.string().min(1).max(64).optional(),
        summary: z.string().min(2).max(60),
        body: z.string().max(500).optional(),
        kind: KIND.optional(),
        importance: z.number().int().min(1).max(5).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 roommateId 与 summary（2–60 字）' });
    try {
      const memory = addMemory(parsed.data);
      if (!memory) return { memory: null, note: '相同内容已存在，跳过', stats: memoryStats() };
      return { memory, stats: memoryStats() };
    } catch (err) {
      return reply.code(400).send({ error: errorMessage(err) });
    }
  });

  app.post('/api/memory/search', async (req, reply) => {
    const parsed = z
      .object({ roommateId: z.string().max(64).optional(), query: z.string().max(300).default(''), limit: z.number().int().min(1).max(30).optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 roommateId' });
    return { memories: searchMemories(parsed.data.roommateId, parsed.data.query ?? '', parsed.data.limit ?? 8) };
  });

  app.post('/api/memory/extract', async (req, reply) => {
    const parsed = z.object({ userText: z.string().min(1).max(500) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 userText' });
    return { candidates: extractCandidates(parsed.data.userText) };
  });

  app.post('/api/memory/auto', async (req, reply) => {
    const parsed = z
      .object({ roommateId: z.string().min(1).max(64), userText: z.string().min(1).max(500) })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 roommateId 与 userText' });
    const saved = autoRemember(parsed.data.roommateId, parsed.data.userText);
    return { saved, candidates: extractCandidates(parsed.data.userText), stats: memoryStats() };
  });

  app.post('/api/memory/context', async (req, reply) => {
    const parsed = z
      .object({
        roommateId: z.string().min(1).max(64),
        query: z.string().max(300).default(''),
        budgetChars: z.number().int().min(200).max(4000).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 roommateId' });
    const block = buildMemoryBlock(parsed.data.roommateId, parsed.data.query ?? '', { budgetChars: parsed.data.budgetChars });
    return { block: block.text, used: block.used, chars: block.text.length };
  });

  /** 疑似重复的记忆（相似度分组） */
  app.get('/api/memory/duplicates', async (req) => {
    const { roommateId, threshold } = req.query as { roommateId?: string; threshold?: string };
    const groups = findDuplicateGroups(roommateId || 'all', Number(threshold) || 0.4);
    return { groups, count: groups.reduce((sum, group) => sum + group.items.length, 0) };
  });

  /** 合并多条记忆（保留重要度最高/最早的一条，正文去重拼接，其余软删除） */
  app.post('/api/memory/merge', async (req, reply) => {
    const parsed = z
      .object({ ids: z.array(z.string().min(1)).min(2).max(20), primaryId: z.string().min(1).optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 ids（至少 2 条）' });
    const result = mergeMemories(parsed.data.ids, parsed.data.primaryId);
    if (!result) return reply.code(400).send({ error: '合并失败：记忆不存在或已遗忘' });
    return { ok: true, ...result, stats: memoryStats() };
  });

  app.delete('/api/memory/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ok = forgetMemory(id);
    if (!ok) return reply.code(404).send({ error: '记忆不存在或已遗忘' });
    return { ok: true, stats: memoryStats() };
  });

  app.post('/api/memory/:id/restore', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ok = restoreMemory(id);
    if (!ok) return reply.code(404).send({ error: '没有可恢复的记忆' });
    return { ok: true, stats: memoryStats() };
  });
}
