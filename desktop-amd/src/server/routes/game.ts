import type { FastifyInstance } from 'fastify';
import { gameStatus, setGameOverride, type GameOverride } from '../services/gameMode.ts';

/**
 * 游戏陪伴内核 · 游戏模式接口
 *
 * GET  /api/game/status       当前是否在游戏、类型、资源占用、策略、识图间隔
 * POST /api/game/mode         手动覆盖：{ mode: 'auto' | 'on' | 'off' }
 */
export default async function gameRoutes(app: FastifyInstance) {
  app.get('/api/game/status', async () => gameStatus());

  app.post('/api/game/mode', async (req, reply) => {
    const body = (req.body ?? {}) as { mode?: string };
    const mode = String(body.mode ?? '').trim().toLowerCase();
    if (mode !== 'auto' && mode !== 'on' && mode !== 'off') {
      return reply.code(400).send({ error: 'mode 只能是 auto / on / off' });
    }
    const result = setGameOverride(mode as GameOverride);
    return { ...result, status: await gameStatus() };
  });
}
