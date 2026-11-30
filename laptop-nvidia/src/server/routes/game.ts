import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  addWhitelist,
  adoptForeground,
  getGameState,
  readSettings,
  writeSettings,
  readWhitelist,
  removeWhitelist,
  setManual,
} from '../services/gameMode.ts';
import { getLastObservation, observeScreen, ocrStatus, restartOcrSidecar } from '../services/screenSense.ts';
import { applyInterval, companionState, sayAbout, startCompanion, stopCompanion } from '../services/gameCompanion.ts';
import { errorMessage } from '../utils.ts';

/**
 * 游戏模式 API（笔记本端 P0）
 *
 * - GET    /api/game/state            当前是否游戏模式、前台窗口、白名单、建议参数
 * - POST   /api/game/manual           { on: boolean } 手动开关（最可靠）
 * - POST   /api/game/adopt-foreground 一键把当前前台窗口加进白名单（窗口化游戏用）
 * - GET    /api/game/whitelist        白名单
 * - POST   /api/game/whitelist        { kind:'proc'|'title', match, label? }
 * - DELETE /api/game/whitelist?kind=proc&match=xxx
 *
 * 判定三条路任一命中即算游戏：手动开关 / 白名单（进程或标题）/ 前台全屏且无标题栏。
 */

function sendError(reply: FastifyReply, err: unknown, status = 400) {
  return reply.code(status).send({ error: errorMessage(err) });
}

export default async function gameRoutes(app: FastifyInstance) {
  app.get('/api/game/state', async () => getGameState());

  app.post('/api/game/manual', async (req, reply) => {
    const parsed = z.object({ on: z.boolean() }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 on: boolean' });
    try {
      setManual(parsed.data.on);
      return getGameState();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/game/adopt-foreground', async (_req, reply) => {
    try {
      adoptForeground();
      return getGameState();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /* ---------------------------------------------------------------- 陪玩循环 */

  /** 启动陪玩循环（默认 15s 一帧；只有画面文字变化时才生成台词） */
  app.post('/api/game/companion/start', async (req, reply) => {
    const parsed = z.object({ intervalMs: z.number().int().min(5000).max(120000).optional() }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：intervalMs 可选 5000–120000' });
    try {
      return startCompanion(parsed.data.intervalMs);
    } catch (err) {
      return sendError(reply, err, 500);
    }
  });

  app.post('/api/game/companion/stop', async () => stopCompanion());

  app.get('/api/game/companion/state', async () => companionState());

  /** 测试：不截屏，直接让模型对一段文本说一句（含朗读） */
  app.post('/api/game/companion/say', async (req, reply) => {
    const parsed = z.object({ text: z.string().min(1).max(400), event: z.string().max(20).optional() }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 text' });
    try {
      return await sayAbout(parsed.data.text, parsed.data.event ?? '手动');
    } catch (err) {
      return sendError(reply, err, 500);
    }
  });

  /** 读写游戏模式设置（台词模型 / 截屏间隔 / OCR 保险档 / VLM 开关） */
  app.put('/api/game/settings', async (req, reply) => {
    const parsed = z
      .object({
        chatModel: z.string().max(80).optional(),
        screenshotIntervalMs: z.number().int().min(2000).max(120000).optional(),
        visionEnabled: z.boolean().optional(),
        ocrSafe: z.boolean().optional(),
        speakEnabled: z.boolean().optional(),
        numGpu: z.number().int().min(0).max(999).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法' });
    try {
      const before = readSettings();
      writeSettings(parsed.data);
      const after = readSettings();
      // OCR 档位变化要重建 sidecar 才生效
      if (before.ocrSafe !== after.ocrSafe) restartOcrSidecar();
      // 帧率改了要立刻生效（否则要等下次重启陪玩）
      if (before.screenshotIntervalMs !== after.screenshotIntervalMs) applyInterval(after.screenshotIntervalMs);
      return getGameState();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/game/whitelist', async () => ({ whitelist: readWhitelist(), settings: readSettings() }));

  /** 截当前窗口 + OCR，返回画面文本（不注入游戏、零显存） */
  app.post('/api/game/observe', async (req, reply) => {
    const parsed = z.object({ pid: z.number().int().positive().optional() }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：pid 可选，正整数' });
    try {
      return await observeScreen(parsed.data.pid ?? 0);
    } catch (err) {
      return sendError(reply, err, 500);
    }
  });

  /** 最近一次观察 + OCR 环境状态 */
  app.get('/api/game/observation', async () => ({ last: getLastObservation(), ocr: ocrStatus() }));

  app.post('/api/game/whitelist', async (req, reply) => {
    const parsed = z
      .object({
        kind: z.enum(['proc', 'title']),
        match: z.string().min(1).max(200),
        label: z.string().max(200).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 kind(proc|title) 与 match' });
    try {
      addWhitelist(parsed.data);
      return getGameState();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete('/api/game/whitelist', async (req, reply) => {
    const query = (req.query ?? {}) as Record<string, string>;
    const kind = query.kind === 'title' ? 'title' : 'proc';
    const match = String(query.match ?? '').trim();
    if (!match) return reply.code(400).send({ error: '缺少 match 参数' });
    try {
      removeWhitelist(kind, match);
      return getGameState();
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
