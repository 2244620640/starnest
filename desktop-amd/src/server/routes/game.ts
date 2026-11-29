import type { FastifyInstance } from 'fastify';
import { gameStatus, setGameOverride, type GameOverride } from '../services/gameMode.ts';
import { gameCompanionConfig, observeGame } from '../services/gameCompanion.ts';

/**
 * 游戏陪伴内核 · 游戏模式接口
 *
 * GET  /api/game/status       当前是否在游戏、类型、资源占用、策略、识图间隔
 * POST /api/game/mode         手动覆盖：{ mode: 'auto' | 'on' | 'off' }
 * POST /api/game/observe      截一帧游戏画面 → 两步识图 → 一句陪伴台词
 *                             body: { image: 'data:image/png;base64,...' }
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

  app.post('/api/game/observe', async (req, reply) => {
    const body = (req.body ?? {}) as { image?: string; windowTitle?: string; kind?: string };
    const image = typeof body.image === 'string' ? body.image : '';
    if (!image.startsWith('data:image/')) {
      return reply.code(400).send({ error: '缺少 image（data:image/png;base64,...）' });
    }
    if (image.length > 8_000_000) {
      return reply.code(413).send({ error: '截图太大（>8MB），请先缩到 1280 宽以内' });
    }
    const result = await observeGame(image, {
      windowTitle: typeof body.windowTitle === 'string' ? body.windowTitle : undefined,
      kind: body.kind === 'competitive' || body.kind === 'single' ? body.kind : undefined,
    });
    return { ...result, config: gameCompanionConfig() };
  });

  app.get('/api/game/models', async () => gameCompanionConfig());
}
