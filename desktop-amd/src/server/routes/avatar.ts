import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../env.ts';
import { errorMessage, safeName } from '../utils.ts';
import { inspectVrm } from '../services/vrmInspect.ts';
import { buildBilibiliSearch, listAvatarMarket, loadAvatarSources, readDefaultAvatar, writeDefaultAvatar } from '../services/avatarMarket.ts';
import { AVATAR_ALLOWED, avatarDir, builtinAvatarDir, listAvatarModels, listBuiltinAvatars, type AvatarModel } from '../services/avatarStore.ts';

import { MOOD_IDS, MOOD_LABELS, clearMoodCache, computeMood, readMoodOverride, writeMoodOverride } from '../services/mood.ts';

/**
 * 虚拟形象（皮套）素材管理
 *
 * 为什么放 data/avatars 而不是 assets/：
 *  - VRM / Live2D 模型通常是第三方授权素材（不允许再分发），仓库（public）里绝不能存；
 *  - 放运行时目录，用户自己导入，换机器时自己拷。
 *
 * 支持的格式（当前只做 VRM/GLB 渲染，Live2D 待许可确认）：
 *  - `.vrm`：VRM 0.x/1.0，本质是 GLB + VRM 扩展，用 three 的 GLTFLoader 可直接加载骨架/网格/变形目标
 *  - `.glb` / `.gltf`：通用 glTF
 *  - 限制 200MB（模型一般几 MB–几十 MB）
 */

const MAX_BYTES = 200 * 1024 * 1024;
const ALLOWED = AVATAR_ALLOWED;

export default async function avatarRoutes(app: FastifyInstance) {
  /** 当前情绪（记忆+时间推断；可用 PUT 手动覆盖） */
  app.get('/api/avatar/mood', async (req) => {
    const roommateId = String((req.query as { roommateId?: string }).roommateId ?? 'shenxue');
    const mood = computeMood(roommateId);
    return {
      mood,
      override: readMoodOverride(),
      options: MOOD_IDS.map((id) => ({ id, label: MOOD_LABELS[id] })),
    };
  });

  app.put('/api/avatar/mood', async (req, reply) => {
    const body = (req.body ?? {}) as { mood?: string | null };
    const value = body.mood ?? null;
    if (value !== null && !MOOD_IDS.includes(value as never)) {
      return reply.code(400).send({ error: `未知情绪：${value}（可选：${MOOD_IDS.join(' / ')} 或 null）` });
    }
    writeMoodOverride(value as never);
    clearMoodCache();
    return { ok: true, mood: computeMood(), override: readMoodOverride() };
  });

  /** 内置示例皮套（CC0，随程序分发） */
  app.get('/api/avatar/builtin', async () => ({
    models: listBuiltinAvatars(),
    note: '内置示例是星巢自己生成的 CC0 模型，带 aa/vrc.v_blink/Fcl_ALL_Joy 三个 morph，用于验证口型/眨眼/表情链路。',
  }));

  /** 一键把内置示例复制到 data/avatars（之后可设为默认） */
  app.post('/api/avatar/builtin/import', async (req, reply) => {
    const body = (req.body ?? {}) as { name?: string; rel?: string };
    const rel = String(body.rel ?? body.name ?? 'demo-avatar.glb').replace(/\\/g, '/');
    if (!/^(variants\/)?[\w.-]{1,120}\.(vrm|glb|gltf)$/i.test(rel)) return reply.code(400).send({ error: '文件名不合法' });
    const source = path.join(builtinAvatarDir(), rel);
    if (!fs.existsSync(source)) return reply.code(404).send({ error: '内置模型不存在' });
    const name = path.basename(rel);
    const target = path.join(avatarDir(), name);
    try {
      fs.copyFileSync(source, target);
      return { ok: true, name: path.basename(name), models: listAvatarModels() };
    } catch (err) {
      return reply.code(500).send({ error: `复制失败：${errorMessage(err)}` });
    }
  });

  /** 内置模型文件（未导入时也能直接预览） */
  app.get('/api/avatar/builtin/file/:name', async (req, reply) => {
    const raw = decodeURIComponent((req.params as { name: string }).name ?? '');
    if (!AVATAR_ALLOWED.test(raw)) return reply.code(400).send({ error: '文件名不合法' });
    const file = path.join(builtinAvatarDir(), path.basename(raw));
    if (!fs.existsSync(file)) return reply.code(404).send({ error: '内置模型不存在' });
    reply.header('content-type', 'model/gltf-binary');
    return reply.send(fs.createReadStream(file));
  });

  /** 读取/设置默认皮套 */
  app.get('/api/avatar/default', async () => {
    const name = readDefaultAvatar();
    const exists = name ? fs.existsSync(path.join(avatarDir(), name)) : false;
    return { name: exists ? name : null, missing: name && !exists ? name : null };
  });

  app.put('/api/avatar/default', async (req, reply) => {
    const body = (req.body ?? {}) as { name?: string | null };
    if (body.name === null || body.name === undefined) {
      writeDefaultAvatar(null);
      return { ok: true, name: null };
    }
    if (!ALLOWED.test(body.name)) return reply.code(400).send({ error: '文件名不合法' });
    if (!fs.existsSync(path.join(avatarDir(), path.basename(body.name)))) return reply.code(404).send({ error: '模型不存在' });
    writeDefaultAvatar(path.basename(body.name));
    return { ok: true, name: path.basename(body.name) };
  });

  app.get('/api/avatar/status', async () => {
    const models = listAvatarModels();
    return {
      models,
      dir: avatarDir(),
      supported: ['.vrm', '.glb', '.gltf'],
      maxMb: Math.round(MAX_BYTES / 1024 / 1024),
      note:
        models.length > 0
          ? `已导入 ${models.length} 个模型`
          : '还没有皮套模型：把 .vrm / .glb 放进 data/avatars/（或用下面的导入接口）。VRM 模型可从 VRoid Hub 等获取，注意逐个看授权是否允许你的用途。',
      live2d: {
        supported: false,
        reason: 'Live2D 需要 Cubism SDK，许可是单独的商业条款；确认授权后再接入（当前先用 VRM）',
      },
    };
  });

  /** 导入模型（multipart 上传，字段名 file） */
  app.post('/api/avatar/upload', async (req, reply) => {
    const file = await req.file({ limits: { fileSize: MAX_BYTES } });
    if (!file) return reply.code(400).send({ error: '没有收到文件（字段名应为 file）' });
    const original = file.filename ?? '';
    if (!ALLOWED.test(original)) {
      // 读掉流，避免连接挂住
      file.file.resume();
      return reply.code(400).send({ error: '只支持 .vrm / .glb / .gltf 模型文件' });
    }
    const name = safeName(original);
    const target = path.join(avatarDir(), name);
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
        return reply.code(413).send({ error: `文件太大（上限 ${Math.round(MAX_BYTES / 1024 / 1024)}MB）` });
      }
      const stat = fs.statSync(target);
      return { ok: true, name, sizeBytes: stat.size, models: listAvatarModels() };
    } catch (err) {
      return reply.code(500).send({ error: `保存失败：${errorMessage(err)}` });
    }
  });

  /**
   * 皮套商城：来源目录（只给元数据 + 官方链接，不代理下载）
   * ?query= & kind=vrm|glb|live2d & license=cc0|cc-by|mit|…
   */
  app.get('/api/avatar/market', async (req) => {
    const query = req.query as { query?: string; kind?: string; license?: string };
    return listAvatarMarket({ query: query.query, kind: query.kind, license: query.license });
  });

  /** 生成 B 站搜索链接（只拼 URL，不抓取内容） */
  app.post('/api/avatar/market/bilibili-search', async (req, reply) => {
    const body = (req.body ?? {}) as { keyword?: string };
    const keyword = String(body.keyword ?? '').trim();
    if (!keyword) return reply.code(400).send({ error: '需要 keyword' });
    if (keyword.length > 60) return reply.code(400).send({ error: 'keyword 太长（≤60 字）' });
    return { ok: true, keyword, url: buildBilibiliSearch(keyword) };
  });

  /** 强制重载来源清单（编辑 assets/catalog/avatar-sources.json 后） */
  app.post('/api/avatar/market/refresh', async () => {
    const loaded = loadAvatarSources(true);
    return { ok: true, count: loaded.sources.length, warnings: loaded.warnings, path: loaded.path };
  });

  /** 自检已导入的模型：morph 目标名/骨骼数/身高/VRM 版本 */
  app.get('/api/avatar/inspect/:name', async (req, reply) => {
    const raw = decodeURIComponent((req.params as { name: string }).name ?? '');
    if (!ALLOWED.test(raw)) return reply.code(400).send({ error: '文件名不合法' });
    const file = path.join(avatarDir(), path.basename(raw));
    if (!fs.existsSync(file)) return reply.code(404).send({ error: '模型不存在' });
    return inspectVrm(file);
  });

  /** 自检任意路径（主要给命令行/自动化用，限制在 data 目录内防穿越） */
  app.post('/api/avatar/inspect', async (req, reply) => {
    const body = (req.body ?? {}) as { file?: string };
    if (!body.file) return reply.code(400).send({ error: '需要 file 路径' });
    const abs = path.resolve(body.file);
    const allowedRoot = path.resolve(PATHS.data);
    if (!abs.startsWith(allowedRoot)) {
      return reply.code(400).send({ error: `只允许检查 data 目录内的文件：${allowedRoot}` });
    }
    if (!fs.existsSync(abs)) return reply.code(404).send({ error: '文件不存在' });
    if (!ALLOWED.test(abs)) return reply.code(400).send({ error: '只支持 .vrm / .glb / .gltf' });
    return inspectVrm(abs);
  });

  app.get('/api/avatar/file/:name', async (req, reply) => {
    const raw = decodeURIComponent((req.params as { name: string }).name ?? '');
    if (!ALLOWED.test(raw)) return reply.code(400).send({ error: '文件名不合法' });
    const file = path.join(avatarDir(), path.basename(raw));
    if (!fs.existsSync(file)) return reply.code(404).send({ error: '模型不存在' });
    const isVrm = /\.vrm$/i.test(file);
    reply.header('content-type', isVrm || /\.glb$/i.test(file) ? 'model/gltf-binary' : 'model/gltf+json');
    reply.header('cache-control', 'private, max-age=3600');
    return reply.send(fs.createReadStream(file));
  });

  app.delete('/api/avatar/:name', async (req, reply) => {
    const raw = decodeURIComponent((req.params as { name: string }).name ?? '');
    if (!ALLOWED.test(raw)) return reply.code(400).send({ error: '文件名不合法' });
    const file = path.join(avatarDir(), path.basename(raw));
    if (!fs.existsSync(file)) return reply.code(404).send({ error: '模型不存在' });
    try {
      fs.unlinkSync(file);
      return { ok: true, models: listAvatarModels() };
    } catch (err) {
      return reply.code(500).send({ error: `删除失败：${errorMessage(err)}` });
    }
  });
}
