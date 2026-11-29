import { installSilentChildDefaults } from './silentChild.ts';

// 必须最先执行：让所有子进程默认 windowsHide，不弹终端窗口
installSilentChildDefaults();

import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { APP_CODENAME, APP_VERSION, HOST, PATHS, PORT, ensureDirs } from './env.ts';
import { db, getSettings, listProviders, logActivity, upsertProvider, patchSettings } from './db.ts';
import { PROVIDER_PRESETS, presetToProvider } from '../shared/catalog.ts';
import { ROOMMATES } from '../shared/characters.ts';
import { now, uid } from './utils.ts';

import systemRoutes from './routes/system.ts';
import providerRoutes from './routes/providers.ts';
import chatRoutes from './routes/chat.ts';
import assetRoutes from './routes/assets.ts';
import docsRoutes from './routes/docs.ts';
import codeRoutes from './routes/code.ts';
import mediaRoutes from './routes/media.ts';
import threeRoutes from './routes/three.ts';
import companionRoutes from './routes/companion.ts';
import companionInputRoutes from './routes/companion-input.ts';
import petsRoutes from './routes/pets.ts';
import houseRoutes from './routes/house.ts';
import agentRoutes from './routes/agent.ts';
import enginesRoutes from './routes/engines.ts';
import aiRoutes from './routes/ai.ts';
import deployRoutes from './routes/deploy.ts';
import ttsRoutes from './routes/tts.ts';
import printRoutes from './routes/print.ts';
import avatarRoutes from './routes/avatar.ts';
import gameRoutes from './routes/game.ts';
import storyRoutes from './routes/story.ts';
import avatar2dRoutes from './routes/avatar2d.ts';
import memoryRoutes from './routes/memory.ts';
import proactiveRoutes from './routes/proactive.ts';

ensureDirs();

/* ---------------------------------------------------------------- 首次启动播种 */

/**
 * 厂商 id 统一用 presetId（mock / deepseek / qwen …），
 * 早期版本用的是随机 id，这里做一次幂等迁移，保证设置里的默认模型引用有效。
 */
function migrateProviderIds(): void {
  const stable = new Set(PROVIDER_PRESETS.map((p) => p.presetId));
  const existing = listProviders();
  const byId = new Map(existing.map((p) => [p.id, p]));
  for (const provider of existing) {
    const target = provider.presetId;
    if (!target || !stable.has(target) || provider.id === target) continue;
    if (byId.has(target)) {
      // 已经有稳定 id 的行，删掉旧的重复项
      db.prepare('DELETE FROM providers WHERE id = ?').run(provider.id);
      continue;
    }
    const renamed = { ...provider, id: target };
    db.prepare('UPDATE providers SET id = ?, data = ?, updated_at = ? WHERE id = ?').run(
      target,
      JSON.stringify(renamed),
      now(),
      provider.id,
    );
    byId.delete(provider.id);
    byId.set(target, renamed);
    logActivity('system', `厂商 id 已规范化：${provider.id} → ${target}`);
  }
}

function seedProviders(): void {
  if (listProviders().length) return;
  const seed = ['mock', 'deepseek', 'qwen', 'openai', 'ollama', 'comfyui'];
  for (const presetId of seed) {
    const preset = PROVIDER_PRESETS.find((p) => p.presetId === presetId);
    if (!preset) continue;
    upsertProvider({
      ...presetToProvider(preset, presetId),
      enabled: true,
      apiKey: '',
    });
  }
  logActivity('system', '已初始化内置厂商目录');
}

function seedRoommates(): void {
  const count = (db.prepare('SELECT COUNT(*) AS c FROM roommates').get() as { c: number }).c;
  if (Number(count) > 0) return;
  const insert = db.prepare('INSERT INTO roommates (id, data, updated_at) VALUES (?, ?, ?)');
  ROOMMATES.forEach((roommate, index) => {
    const state = {
      roommateId: roommate.id,
      affinity: 20 + (index % 3) * 4,
      energy: 78 + (index % 4) * 3,
      focus: 58 + (index % 5) * 4,
      level: 1,
      xp: 0,
      streak: 0,
      mood: 'idle',
      lastVisitAt: 0,
      note: [],
    };
    insert.run(roommate.id, JSON.stringify({ state }), now());
  });
  logActivity('dorm', '宿舍亮了灯，住客们搬进来了');
}

function seedSettings(): void {
  const settings = getSettings();
  if (!settings.onboarded) {
    patchSettings({ onboarded: false });
  }
}

migrateProviderIds();
seedProviders();
seedRoommates();
seedSettings();

/* ---------------------------------------------------------------- 应用 */

const app = Fastify({
  logger: {
    level: process.env.STARNEST_LOG_LEVEL ?? 'info',
    transport: undefined,
  },
  bodyLimit: 64 * 1024 * 1024,
});

await app.register(cors, { origin: true, credentials: true });
await app.register(multipart, {
  limits: { fileSize: 128 * 1024 * 1024, files: 12, fieldSize: 8 * 1024 * 1024 },
});

// 生成物（图像 / 视频 / 渲染 / 导出）静态目录
await app.register(fastifyStatic, {
  root: PATHS.media,
  prefix: '/media/',
  decorateReply: false,
  cacheControl: true,
  maxAge: '7d',
});
await app.register(fastifyStatic, {
  root: PATHS.exports,
  prefix: '/api/exports/',
  decorateReply: false,
  cacheControl: false,
});

// 桌宠素材包（assets/pets，按需下载；目录不存在时也会创建）
fs.mkdirSync(PATHS.pets, { recursive: true });
await app.register(fastifyStatic, {
  root: PATHS.pets,
  prefix: '/pet-assets/',
  decorateReply: false,
  cacheControl: true,
  maxAge: '1d',
});

// 小屋主题素材（data/house：主题包解压后的视频/封面，支持 Range 便于视频拖动）
fs.mkdirSync(PATHS.houseThemes, { recursive: true });
await app.register(fastifyStatic, {
  root: PATHS.house,
  prefix: '/house-media/',
  decorateReply: false,
  cacheControl: true,
  maxAge: '1h',
});

await app.register(systemRoutes);
await app.register(providerRoutes);
await app.register(chatRoutes);
await app.register(assetRoutes);
await app.register(docsRoutes);
await app.register(codeRoutes);
await app.register(mediaRoutes);
await app.register(threeRoutes);
await app.register(companionRoutes);
await app.register(companionInputRoutes);
await app.register(petsRoutes);
await app.register(houseRoutes);
await app.register(agentRoutes);
await app.register(enginesRoutes);
await app.register(aiRoutes);
await app.register(deployRoutes);
await app.register(ttsRoutes);
await app.register(printRoutes);
await app.register(avatarRoutes);
await app.register(gameRoutes);
await app.register(storyRoutes);
await app.register(avatar2dRoutes);
await app.register(memoryRoutes);
await app.register(proactiveRoutes);

app.setErrorHandler((error: { statusCode?: number; message?: string }, req, reply) => {
  req.log.error({ err: error }, 'request failed');
  const status = error.statusCode ?? 500;
  reply.code(status).send({ error: error.message ?? '服务器内部错误' });
});

/* ---------------------------------------------------------------- 前端静态资源 */

const hasWeb = fs.existsSync(path.join(PATHS.webDist, 'index.html'));

if (hasWeb) {
  await app.register(fastifyStatic, {
    root: PATHS.webDist,
    prefix: '/',
    decorateReply: false,
    cacheControl: true,
    maxAge: '1h',
    index: ['index.html'],
  });
}

app.setNotFoundHandler((req, reply) => {
  const url = req.raw.url ?? '/';
  if (url.startsWith('/api/') || url.startsWith('/media/') || url.startsWith('/pet-assets/') || url.startsWith('/assets/')) {
    return reply.code(404).send({ error: `资源不存在：${url}` });
  }
  if (hasWeb) {
    reply.header('Content-Type', 'text/html; charset=utf-8');
    return reply.send(fs.createReadStream(path.join(PATHS.webDist, 'index.html')));
  }
  reply.header('Content-Type', 'text/html; charset=utf-8');
  return reply.send(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>星巢 StarNest</title>
  <style>body{background:#0b1020;color:#e6edf7;font-family:system-ui,"Microsoft YaHei";display:grid;place-items:center;height:100vh;margin:0}
  code{background:#1b2540;padding:2px 8px;border-radius:6px;color:#8fd0ff}a{color:#8fd0ff}</style></head>
  <body><div style="max-width:620px;line-height:1.9">
  <h1>🌌 星巢 StarNest · 服务已启动</h1>
  <p>前端还没有构建。请在项目目录执行：</p>
  <p><code>pnpm build</code> 然后刷新本页；或开发模式 <code>pnpm dev</code> 打开 <a href="http://127.0.0.1:5173">http://127.0.0.1:5173</a></p>
  <p>后端 API 已就绪：<a href="/api/health">/api/health</a> · <a href="/api/providers">/api/providers</a></p>
  </div></body></html>`);
});

/* ---------------------------------------------------------------- 启动 */

try {
  await app.listen({ host: HOST, port: PORT });
  // 预热快速文本模型（冷启动 7s → 热态 20–60ms），不阻塞启动
  void import('./services/fastChat.ts')
    .then((m) => m.preloadFastModel())
    .then((r) => app.log.info(`快速模型预热${r.ok ? '完成' : '失败'}（${r.ms}ms）${r.error ? '：' + r.error : ''}`))
    .catch(() => undefined);
  const settings = getSettings();
  app.log.info(`🌌 ${APP_CODENAME} v${APP_VERSION} ready at http://${HOST}:${PORT}`);
  app.log.info(`   数据目录: ${PATHS.data}`);
  app.log.info(`   工作区:   ${PATHS.workspace}`);
  app.log.info(`   称呼: ${settings.userName} · 主题: ${settings.theme} · 厂商: ${listProviders().length}`);
  logActivity('system', `星巢启动于 ${new Date().toLocaleString('zh-CN')}`);
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('EADDRINUSE')) {
    console.error(`\n端口 ${PORT} 已被占用。可以设置环境变量 STARNEST_PORT=57302 后重试。\n`);
  } else {
    console.error('启动失败：', message);
  }
  process.exit(1);
}

const shutdown = async () => {
  try {
    await app.close();
    db.close();
  } finally {
    process.exit(0);
  }
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
