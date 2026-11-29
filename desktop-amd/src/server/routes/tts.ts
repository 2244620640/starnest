import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import { z } from 'zod';
import { errorMessage } from '../utils.ts';
import {
  TtsUnavailableError,
  cancelSynthesis,
  listSapiVoices,
  pruneTtsFiles,
  synthesize,
  ttsAudioPath,
  ttsStatus,
  unloadTtsEngines,
} from '../services/tts.ts';

/**
 * 语音合成 API（Kokoro / SAPI）
 *
 * - GET  /api/tts/status            可用引擎、音色列表、模型路径
 * - POST /api/tts/speak             合成一句话 → { url, durationMs, engine, voice, id }
 * - POST /api/tts/cancel            打断：杀掉正在合成的进程 + 删半成品
 * - GET  /api/tts/audio/:file       取 WAV（带缓存头）
 * - POST /api/tts/prune             清理旧音频（保留最近 40 个）
 *
 * 前端播放与"打断"在 `src/web/lib/tts.ts`：一句话播到一半用户开口/发新消息就 stop()。
 */
export default async function ttsRoutes(app: FastifyInstance) {
  app.get('/api/tts/status', async () => ttsStatus());

  app.get('/api/tts/voices', async () => {
    const status = await ttsStatus();
    return { voices: status.voices, sapiVoices: status.sapiVoices, engine: status.engine };
  });

  app.post('/api/tts/speak', async (req, reply) => {
    const parsed = z
      .object({
        text: z.string().min(1).max(2000),
        voice: z.string().max(200).optional(),
        speed: z.number().min(0.5).max(2).optional(),
        lang: z.enum(['zh', 'en', 'en-us', 'en-gb']).optional(),
        id: z.string().max(80).optional(),
        /** auto（默认，IndexTTS-2 优先）/ indextts / kokoro / sapi */
        engine: z.enum(['auto', 'indextts', 'kokoro', 'sapi']).optional(),
        /** IndexTTS-2 自然语言情感，如「开心」「平静地」 */
        emotion: z.string().max(40).nullable().optional(),
        emotionAlpha: z.number().min(0).max(1.5).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 text（1–2000 字）' });
    try {
      const result = await synthesize(parsed.data.text, parsed.data);
      return result;
    } catch (err) {
      if (err instanceof TtsUnavailableError) {
        return reply.code(501).send({ error: err.message, hint: err.hint });
      }
      return reply.code(503).send({ error: errorMessage(err) });
    }
  });

  app.post('/api/tts/cancel', async (req, reply) => {
    const parsed = z.object({ id: z.string().min(1).max(80) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 id' });
    const killed = cancelSynthesis(parsed.data.id);
    return { ok: true, killed };
  });

  app.get('/api/tts/audio/:file', async (req, reply) => {
    const { file } = req.params as { file: string };
    const id = file.replace(/\.wav$/i, '');
    const full = ttsAudioPath(id);
    if (!full) return reply.code(404).send({ error: '音频不存在或已被清理' });
    reply.header('content-type', 'audio/wav');
    reply.header('cache-control', 'private, max-age=3600');
    return reply.send(fs.createReadStream(full));
  });

  /** 卸载常驻引擎（释放显存给 ComfyUI 等；下次合成自动重启） */
  app.post('/api/tts/unload', async () => {
    const stopped = unloadTtsEngines();
    return { ok: true, stopped };
  });

  app.post('/api/tts/prune', async () => ({ removed: pruneTtsFiles() }));

  app.get('/api/tts/sapi', async () => ({ voices: await listSapiVoices() }));
}
