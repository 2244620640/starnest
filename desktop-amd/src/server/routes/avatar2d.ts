import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { db } from '../db.ts';
import { errorMessage, now, safeName } from '../utils.ts';
import {
  avatar2dDir,
  avatar2dStatus,
  loadAvatar2DImage,
  poseAvatar2D,
  startAvatar2D,
  stopAvatar2D,
} from '../services/avatar2d.ts';

/**
 * 2D 皮套（THA3/THA4）API
 *
 * 让用户**上传一张角色立绘**就能得到会说话/会眨眼/会转头的 2D 皮套：
 *
 * - GET  /api/avatar2d/status          引擎状态（不可用时说明缺什么）
 * - GET  /api/avatar2d/images          已上传的立绘
 * - POST /api/avatar2d/upload          上传立绘（multipart，png/jpg/webp，≤10MB）
 * - POST /api/avatar2d/load {name}     加载指定立绘（会启动引擎）
 * - POST /api/avatar2d/pose {vec[45]}  按姿态出帧（返回 dataURL）
 * - POST /api/avatar2d/preset {preset, level?} 预设姿态出帧（neutral / mouth / blink / look）
 * - GET  /api/avatar2d/calibrate?start=&end=   生成「逐维姿态」拼图，帮用户找出真正控制嘴型的维度
 * - PUT  /api/avatar2d/mapping {mouthDim, eyeDims}  保存映射（写 kv）
 * - POST /api/avatar2d/stop            停止引擎（释放显存）
 */

const KV_MOUTH = 'avatar2d.mouthDim';
const KV_EYES = 'avatar2d.eyeDims';
const MAX_BYTES = 10 * 1024 * 1024;
const ALLOWED = /\.(png|jpe?g|webp)$/i;

function readMapping(): { mouthDim: number; eyeDims: number[] } {
  let mouthDim = 26;
  let eyeDims = [12, 13];
  try {
    const m = db.prepare('SELECT value FROM kv WHERE key = ?').get(KV_MOUTH) as { value?: string } | undefined;
    if (m?.value) mouthDim = JSON.parse(m.value).v ?? 26;
    const e = db.prepare('SELECT value FROM kv WHERE key = ?').get(KV_EYES) as { value?: string } | undefined;
    if (e?.value) {
      const parsed = JSON.parse(e.value) as { v?: number[] };
      if (Array.isArray(parsed.v) && parsed.v.length) eyeDims = parsed.v;
    }
  } catch {
    /* 用默认值 */
  }
  return { mouthDim: clampDim(mouthDim), eyeDims: eyeDims.map(clampDim) };
}

function clampDim(value: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 26;
  return Math.min(44, Math.max(0, Math.round(num)));
}

function writeMapping(mouthDim: number, eyeDims: number[]): void {
  const write = (key: string, value: unknown) => {
    db.prepare(
      `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(key, JSON.stringify({ v: value, at: now() }), now());
  };
  write(KV_MOUTH, clampDim(mouthDim));
  write(KV_EYES, eyeDims.map(clampDim));
}

function listImages(): Array<{ name: string; sizeBytes: number; modifiedAt: number; url: string }> {
  const dir = avatar2dDir();
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => ALLOWED.test(name))
      .map((name) => {
        const stat = fs.statSync(path.join(dir, name));
        return { name, sizeBytes: stat.size, modifiedAt: stat.mtimeMs, url: `/api/avatar2d/image/${encodeURIComponent(name)}` };
      })
      .sort((a, b) => b.modifiedAt - a.modifiedAt);
  } catch {
    return [];
  }
}

function buildPose(mapping: { mouthDim: number; eyeDims: number[] }, options: { mouth?: number; blink?: number; head?: number }): number[] {
  const vec = new Array(45).fill(0);
  if (options.mouth) vec[mapping.mouthDim] = Math.min(1, Math.max(0, options.mouth));
  if (options.blink) for (const dim of mapping.eyeDims) vec[dim] = Math.min(1, Math.max(0, options.blink));
  if (options.head) {
    // 头部转向：使用实测有效的 42/43（左右偏转）
    vec[42] = options.head;
    vec[43] = options.head;
  }
  return vec;
}

export default async function avatar2dRoutes(app: FastifyInstance) {
  app.get('/api/avatar2d/status', async () => {
    const status = avatar2dStatus();
    const mapping = readMapping();
    return { ...status, mapping, images: listImages(), dir: avatar2dDir() };
  });

  app.get('/api/avatar2d/images', async () => ({ images: listImages(), dir: avatar2dDir() }));

  app.get('/api/avatar2d/image/:name', async (req, reply) => {
    const raw = decodeURIComponent((req.params as { name: string }).name ?? '');
    if (!ALLOWED.test(raw)) return reply.code(400).send({ error: '文件名不合法' });
    const file = path.join(avatar2dDir(), path.basename(raw));
    if (!fs.existsSync(file)) return reply.code(404).send({ error: '立绘不存在' });
    const ext = path.extname(file).toLowerCase();
    reply.header('content-type', ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg');
    return reply.send(fs.createReadStream(file));
  });

  app.post('/api/avatar2d/upload', async (req, reply) => {
    const file = await req.file({ limits: { fileSize: MAX_BYTES } });
    if (!file) return reply.code(400).send({ error: '没有收到文件（字段名应为 file）' });
    const original = file.filename ?? '';
    if (!ALLOWED.test(original)) {
      file.file.resume();
      return reply.code(400).send({ error: '只支持 png / jpg / webp 立绘' });
    }
    const name = safeName(original);
    const target = path.join(avatar2dDir(), name);
    try {
      await new Promise<void>((resolve, reject) => {
        const writer = fs.createWriteStream(target);
        file.file.pipe(writer);
        file.file.on('error', reject);
        writer.on('error', reject);
        writer.on('finish', resolve);
      });
      if (file.file.truncated) {
        try {
          fs.unlinkSync(target);
        } catch {
          /* ignore */
        }
        return reply.code(413).send({ error: '文件太大（上限 10MB）' });
      }
      return {
        ok: true,
        name,
        sizeBytes: fs.statSync(target).size,
        images: listImages(),
        note: '上传成功。建议使用 512×512 RGBA 的动漫正脸立绘（不要用 3D 渲染图，效果会崩）。',
      };
    } catch (err) {
      return reply.code(500).send({ error: `保存失败：${errorMessage(err)}` });
    }
  });

  app.post('/api/avatar2d/load', async (req, reply) => {
    const parsed = z.object({ name: z.string().min(1).max(200) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '需要 name（已上传的立绘文件名）' });
    const file = path.join(avatar2dDir(), path.basename(parsed.data.name));
    if (!fs.existsSync(file)) return reply.code(404).send({ error: '立绘不存在，请先上传' });
    const started = await startAvatar2D();
    if (!started.available || !started.running) {
      return reply.code(503).send({ error: started.reason ?? started.lastError ?? '引擎启动失败', hints: started.hints });
    }
    try {
      const result = await loadAvatar2DImage(file);
      return { ok: true, ...result, status: avatar2dStatus(), mapping: readMapping() };
    } catch (err) {
      return reply.code(500).send({ error: `加载立绘失败：${errorMessage(err)}` });
    }
  });

  app.post('/api/avatar2d/pose', async (req, reply) => {
    const parsed = z
      .object({ vec: z.array(z.number()).length(45) })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'vec 必须是 45 个数字' });
    try {
      const { png, ms } = await poseAvatar2D(parsed.data.vec);
      return { ok: true, ms, png: `data:image/png;base64,${png.toString('base64')}` };
    } catch (err) {
      return reply.code(503).send({ error: errorMessage(err) });
    }
  });

  app.post('/api/avatar2d/preset', async (req, reply) => {
    const parsed = z
      .object({
        preset: z.enum(['neutral', 'mouth', 'blink', 'look', 'talk']),
        level: z.number().min(0).max(1).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'preset 不合法（neutral/mouth/blink/look/talk）' });
    const mapping = readMapping();
    const level = parsed.data.level ?? 1;
    const vec =
      parsed.data.preset === 'neutral'
        ? buildPose(mapping, {})
        : parsed.data.preset === 'mouth' || parsed.data.preset === 'talk'
          ? buildPose(mapping, { mouth: level })
          : parsed.data.preset === 'blink'
            ? buildPose(mapping, { blink: level })
            : buildPose(mapping, { head: level });
    try {
      const { png, ms } = await poseAvatar2D(vec);
      return { ok: true, ms, preset: parsed.data.preset, vec, png: `data:image/png;base64,${png.toString('base64')}` };
    } catch (err) {
      return reply.code(503).send({ error: errorMessage(err) });
    }
  });

  /** 逐维姿态拼图：帮用户肉眼找出「哪一维真的在控制嘴」——THA3 的维度顺序与文档不完全一致 */
  app.get('/api/avatar2d/calibrate', async (req, reply) => {
    const { start, end } = req.query as { start?: string; end?: string };
    const from = Math.max(0, Math.min(44, Number(start) || 0));
    const to = Math.max(from + 1, Math.min(45, Number(end) || 45));
    const status = avatar2dStatus();
    if (!status.running || !status.image) return reply.code(409).send({ error: '请先加载立绘再校准' });
    try {
      const frames: Array<{ dim: number; png: string }> = [];
      for (let dim = from; dim < to; dim += 1) {
        const vec = new Array(45).fill(0);
        vec[dim] = 1;
        const { png } = await poseAvatar2D(vec);
        frames.push({ dim, png: `data:image/png;base64,${png.toString('base64')}` });
      }
      return { ok: true, from, to, frames, note: '每一格是「只把该维设为 1」的帧；挑出嘴张开最明显的那一维，填到 mapping.mouthDim' };
    } catch (err) {
      return reply.code(503).send({ error: errorMessage(err) });
    }
  });

  app.put('/api/avatar2d/mapping', async (req, reply) => {
    const parsed = z
      .object({ mouthDim: z.number().int().min(0).max(44), eyeDims: z.array(z.number().int().min(0).max(44)).max(4).optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'mouthDim 必须是 0–44 的整数' });
    const current = readMapping();
    writeMapping(parsed.data.mouthDim, parsed.data.eyeDims ?? current.eyeDims);
    return { ok: true, mapping: readMapping() };
  });

  app.post('/api/avatar2d/stop', async () => {
    await stopAvatar2D();
    return { ok: true, status: avatar2dStatus() };
  });
}
