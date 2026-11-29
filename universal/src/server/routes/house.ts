import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { HouseBubbleBody, HouseEventBody, HouseReportBody, HouseSettingsPatch } from '../services/house/types.ts';
import { HouseError } from '../services/house/types.ts';
import {
  addThemeAsset,
  assertThemeId,
  assetUploadMaxBytes,
  deleteTheme,
  deleteThemeAsset,
  duplicateTheme,
  ensureHouseStore,
  exportThemeZip,
  importThemeZip,
  listThemes,
  readThemeExternal,
  saveTheme,
  themeAssetDiagnostics,
  themeExists,
} from '../services/house/store.ts';
import { fetchHouseMarket, fetchThemeZipFromUrl } from '../services/house/market.ts';
import {
  activateTheme,
  ensureHouseEngine,
  getActiveThemeId,
  getHouseSettings,
  getHouseStats,
  getLiveConfig,
  getLiveState,
  fireLiveEvent,
  onThemeSaved,
  patchHouseSettings,
  reportLive,
  setManualBubble,
  subscribeLive,
} from '../services/house/engine.ts';

/**
 * 小屋（fish-house 同构）HTTP API。
 *
 * 主题包：
 *   GET    /api/house/themes                     主题列表 { themes, activeId }
 *   POST   /api/house/themes/import              multipart file → { theme, warnings, id }
 *   POST   /api/house/themes/import-url          { url, name? } → 从 URL 安装主题
 *   GET    /api/house/market?url=                远程市场目录候选
 *   GET    /api/house/themes/:id                 主题详情（绝对 URL + warnings/infos 素材体检）
 *   PUT    /api/house/themes/:id[?as=newId]      画布保存 / 另存为
 *   POST   /api/house/themes/:id/duplicate       复制为新主题 { name? }
 *   POST   /api/house/themes/:id/assets          上传素材（multipart file + name/kind）
 *   DELETE /api/house/themes/:id/assets/:name    删除素材（被引用 → 409 + references）
 *   DELETE /api/house/themes/:id                 删除（内置 / 激活中不可删）
 *   GET    /api/house/themes/:id/export          导出可再导入的 zip
 *   POST   /api/house/themes/:id/activate        激活并重置到起点节点
 * 运行时：
 *   GET    /api/house/live/config.json           直播配置
 *   GET    /api/house/live/state.json            当前状态（未初始化会惰性初始化）
 *   GET    /api/house/stats[?limit=&offset=]     诊断统计（主题/节点/运行时/缓存/历史分页）
 *   GET    /api/house/settings                   自动 idle 设置
 *   PATCH  /api/house/settings                   设置自动 idle（0/5/15/30 分钟档，热生效）
 *   GET    /api/house/live/stream                SSE：state / config 帧 + 15s 心跳
 *   POST   /api/house/live/report                playing / loop_end
 *   POST   /api/house/live/event                 user_message / activity / goto
 *   POST   /api/house/live/bubble                手动设置 / 清空气泡
 *
 * 聊天联动入口（不在本任务接线）：`services/house/engine.ts` 的 `notifyUserMessage(personaId?)`。
 */

type Handler = (req: FastifyRequest, reply: FastifyReply) => unknown | Promise<unknown>;

function sendHouseError(req: FastifyRequest, reply: FastifyReply, err: unknown): unknown {
  if (err instanceof HouseError) {
    const payload: Record<string, unknown> = { error: err.message };
    if (err.code) payload.code = err.code;
    if (err.details) Object.assign(payload, err.details);
    return reply.code(err.status).send(payload);
  }
  const serialized = err as { statusCode?: number; code?: string; message?: string };
  if (serialized?.statusCode === 413 || serialized?.code === 'FST_REQ_FILE_TOO_LARGE') {
    return reply.code(413).send({ error: '上传文件太大（单文件上限 128MB）' });
  }
  if (serialized?.code === 'FST_INVALID_MULTIPART_CONTENT_TYPE' || serialized?.statusCode === 406) {
    return reply.code(400).send({ error: '请用 multipart/form-data 上传 file 字段' });
  }
  req.log.error({ err }, 'house route failed');
  return reply.code(500).send({ error: '小屋服务内部错误，请稍后重试' });
}

/** 统一捕获业务错误 → 中文 4xx / 500 */
function wrap(handler: Handler): Handler {
  return async (req, reply) => {
    try {
      return await handler(req, reply);
    } catch (err) {
      return sendHouseError(req, reply, err);
    }
  };
}

export default async function houseRoutes(app: FastifyInstance) {
  ensureHouseStore();
  ensureHouseEngine();

  /* ---------------------------------------------------------------- 主题管理 */

  app.get(
    '/api/house/themes',
    wrap(async () => ({ themes: listThemes(), activeId: getActiveThemeId() })),
  );

  app.post(
    '/api/house/themes/import',
    wrap(async (req) => {
      if (!req.isMultipart()) throw new HouseError('请用 multipart/form-data 上传 file 字段', 400);
      const file = await req.file();
      if (!file) throw new HouseError('缺少上传文件（字段名 file）', 400);
      const buffer = await file.toBuffer();
      const result = importThemeZip(buffer, file.filename);
      return { id: result.id, theme: result.theme, warnings: result.warnings };
    }),
  );

  // 从 URL 导入主题 zip（http/https；60s 超时、200MB 上限；错误带 code 分类）
  app.post(
    '/api/house/themes/import-url',
    wrap(async (req) => {
      const body = (req.body ?? {}) as { url?: unknown; name?: unknown };
      const url = typeof body.url === 'string' ? body.url.trim() : '';
      if (!url) throw new HouseError('缺少 url（主题包 http/https 地址）', 400, 'url');
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 60) : '';
      const downloaded = await fetchThemeZipFromUrl(url);
      const result = importThemeZip(downloaded.buffer, downloaded.filename, {
        sourceUrl: downloaded.sourceUrl,
        nameOverride: name || undefined,
      });
      return {
        id: result.id,
        theme: result.theme,
        warnings: result.warnings,
        sourceUrl: downloaded.sourceUrl,
        filename: downloaded.filename,
        size: downloaded.size,
      };
    }),
  );

  // 远程市场目录（pets.json / themes.json 式，启发式解析为候选列表）
  app.get(
    '/api/house/market',
    wrap(async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const query = req.query as { url?: string } | undefined;
      const url = typeof query?.url === 'string' ? query.url.trim() : '';
      if (!url) throw new HouseError('缺少市场目录 url 参数（?url=http(s)://.../themes.json）', 400, 'url');
      return fetchHouseMarket(url);
    }),
  );

  app.get(
    '/api/house/themes/:id',
    wrap(async (req) => {
      const id = (req.params as { id: string }).id;
      const theme = readThemeExternal(id);
      // 素材体检：warnings（缺失/空文件/缺 material）+ infos（素材库未被节点使用）
      const diagnostics = themeAssetDiagnostics(id);
      return { ...theme, warnings: diagnostics.warnings, infos: diagnostics.infos };
    }),
  );

  app.put(
    '/api/house/themes/:id',
    wrap(async (req) => {
      const id = (req.params as { id: string }).id;
      assertThemeId(id);
      const query = req.query as { as?: string } | undefined;
      const as = typeof query?.as === 'string' && query.as.trim() ? query.as.trim() : undefined;
      const result = saveTheme(id, req.body, { as });
      onThemeSaved(result.id);
      return {
        ok: true,
        id: result.id,
        created: result.created,
        theme: result.theme,
        warnings: result.warnings,
      };
    }),
  );

  app.delete(
    '/api/house/themes/:id',
    wrap(async (req) => {
      const id = (req.params as { id: string }).id;
      assertThemeId(id);
      if (!themeExists(id)) throw new HouseError('主题不存在', 404);
      if (getActiveThemeId() === id) throw new HouseError('激活中的主题不能删除，请先切换到其它主题', 400);
      deleteTheme(id);
      return { ok: true, id };
    }),
  );

  // 上传主题素材（multipart 单文件，字段 file；可选 name/kind 字段或同名 query 参数）
  app.post(
    '/api/house/themes/:id/assets',
    wrap(async (req) => {
      const id = (req.params as { id: string }).id;
      assertThemeId(id);
      if (!req.isMultipart()) throw new HouseError('请用 multipart/form-data 上传 file 字段', 400);
      const file = await req.file({ limits: { fileSize: assetUploadMaxBytes(), files: 1 } });
      if (!file) throw new HouseError('缺少上传文件（字段名 file）', 400);
      const buffer = await file.toBuffer();
      const query = (req.query ?? {}) as { name?: string; kind?: string };
      const fields = (file.fields ?? {}) as Record<string, { value?: unknown } | Array<{ value?: unknown }> | undefined>;
      const fieldValue = (key: string): string => {
        const entry = fields[key];
        const first = Array.isArray(entry) ? entry[0] : entry;
        const value = (first as { value?: unknown } | undefined)?.value;
        return typeof value === 'string' ? value : '';
      };
      const result = addThemeAsset(id, {
        filename: file.filename,
        buffer,
        mime: file.mimetype,
        name: fieldValue('name') || String(query.name ?? ''),
        kind: fieldValue('kind') || String(query.kind ?? ''),
      });
      return result;
    }),
  );

  // 删除主题素材（被节点/视频键引用时 409 + references）
  app.delete(
    '/api/house/themes/:id/assets/:name',
    wrap(async (req) => {
      const id = (req.params as { id: string }).id;
      const rawName = (req.params as { name: string }).name;
      let name = rawName;
      try {
        name = decodeURIComponent(rawName);
      } catch {
        name = rawName;
      }
      return deleteThemeAsset(id, name);
    }),
  );

  // 复制为新主题（前端「复制为新主题」直接可用；PUT ?as= 仍兼容）
  app.post(
    '/api/house/themes/:id/duplicate',
    wrap(async (req) => {
      const id = (req.params as { id: string }).id;
      const body = (req.body ?? {}) as { name?: unknown };
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 60) : '';
      return duplicateTheme(id, { name: name || undefined });
    }),
  );

  app.get(
    '/api/house/themes/:id/export',
    wrap(async (req, reply) => {
      const id = (req.params as { id: string }).id;
      const { filename, data } = exportThemeZip(id);
      return reply
        .header('Content-Type', 'application/zip')
        .header('Content-Disposition', `attachment; filename="${filename}"`)
        .header('Content-Length', String(data.byteLength))
        .send(Buffer.from(data));
    }),
  );

  app.post(
    '/api/house/themes/:id/activate',
    wrap(async (req) => {
      const id = (req.params as { id: string }).id;
      const result = activateTheme(id);
      return { ok: true, id, config: result.config, state: result.state };
    }),
  );

  /* ---------------------------------------------------------------- 运行时 */

  // 兼容旧占位探测
  app.get('/api/house/ping', async () => ({ ok: true, module: 'house', implemented: true }));

  app.get(
    '/api/house/live/config.json',
    wrap(async (_req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return getLiveConfig();
    }),
  );

  app.get(
    '/api/house/live/state.json',
    wrap(async (_req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return getLiveState();
    }),
  );

  // 诊断用：主题/节点/运行时/最近 20 次节点历史（支持 ?limit=&offset= 分页）
  app.get(
    '/api/house/stats',
    wrap(async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const query = req.query as { limit?: string; offset?: string } | undefined;
      const limitRaw = Number(query?.limit);
      const offsetRaw = Number(query?.offset);
      return getHouseStats({
        historyLimit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
        historyOffset: Number.isFinite(offsetRaw) && offsetRaw >= 0 ? offsetRaw : undefined,
      });
    }),
  );

  // 自动 idle 设置（设置页「小鱼多久自己找事做」）
  app.get(
    '/api/house/settings',
    wrap(async (_req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return getHouseSettings();
    }),
  );

  app.patch(
    '/api/house/settings',
    wrap(async (req) => patchHouseSettings((req.body ?? {}) as HouseSettingsPatch)),
  );

  // SSE：替代 fish-house 的 WebSocket。
  app.get('/api/house/live/stream', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    try {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': req.headers.origin ?? '*',
      });
      res.flushHeaders?.();
    } catch {
      return;
    }
    const write = (chunk: string): void => {
      if (res.writableEnded || res.destroyed) throw new Error('SSE 连接已关闭');
      res.write(chunk);
    };
    let unsubscribe: (() => void) | null = null;
    const cleanup = (): void => {
      const off = unsubscribe;
      unsubscribe = null;
      if (off) off();
    };
    try {
      unsubscribe = subscribeLive(write, () => {
        try {
          res.end();
        } catch {
          /* ignore */
        }
      });
    } catch (err) {
      sendHouseError(req, reply, err);
      try {
        res.end();
      } catch {
        /* ignore */
      }
      return;
    }
    req.raw.on('close', cleanup);
    req.raw.on('error', cleanup);
  });

  app.post(
    '/api/house/live/report',
    wrap(async (req) => reportLive((req.body ?? {}) as HouseReportBody)),
  );

  app.post(
    '/api/house/live/event',
    wrap(async (req) => fireLiveEvent((req.body ?? {}) as HouseEventBody)),
  );

  app.post(
    '/api/house/live/bubble',
    wrap(async (req) => ({ ok: true, state: setManualBubble((req.body ?? {}) as HouseBubbleBody) })),
  );
}
