import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { saveAsset, getAsset, listAssets, assetToAttachment } from '../services/assets.ts';
import { db } from '../db.ts';

export default async function assetRoutes(app: FastifyInstance) {
  app.post('/api/assets', async (req, reply) => {
    if (!req.isMultipart()) return reply.code(400).send({ error: '请使用 multipart/form-data 上传文件' });
    const uploaded: ReturnType<typeof saveAsset>[] = [];
    for await (const part of req.parts()) {
      if (part.type !== 'file') continue;
      const buffer = await part.toBuffer();
      if (!buffer.length) continue;
      uploaded.push(saveAsset(buffer, part.filename, part.mimetype));
    }
    if (!uploaded.length) return reply.code(400).send({ error: '没有收到文件' });
    return uploaded.map(assetToAttachment);
  });

  app.get('/api/assets', async () => listAssets(100).map(assetToAttachment));

  app.get('/api/assets/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const asset = getAsset(id);
    if (!asset || !fs.existsSync(asset.path)) return reply.code(404).send({ error: '文件不存在' });
    reply.header('Content-Type', asset.mime);
    reply.header('Cache-Control', 'public, max-age=31536000, immutable');
    return reply.send(fs.createReadStream(asset.path));
  });

  app.delete('/api/assets/:id', async (req) => {
    const { id } = req.params as { id: string };
    const asset = getAsset(id);
    if (asset && fs.existsSync(asset.path)) fs.rmSync(asset.path, { force: true });
    db.prepare('DELETE FROM assets WHERE id = ?').run(id);
    return { ok: true };
  });
}
