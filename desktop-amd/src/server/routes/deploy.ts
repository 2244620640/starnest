import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { errorMessage } from '../utils.ts';
import {
  buildItems,
  buildPlan,
  buildSchemePlan,
  cancelDownload,
  clearFinishedJobs,
  deployState,
  detectHardware,
  getJob,
  downloadQueueState,
  readBudget,
  readDownloadConfig,
  activateScheme,
  deleteSchemeById,
  listSchemes,
  readScheme,
  renameScheme,
  saveSchemeEntry,
  resolveScheme,
  startDownload,
  suggestBudget,
  writeBudget,
  writeDownloadConfig,
  writeScheme,
} from '../services/deploy.ts';

/**
 * 硬件预算与部署 API
 *
 * - GET    /api/deploy/state          硬件 + 预算 + 清单 + 方案 + 下载任务
 * - POST   /api/deploy/detect         重新探测硬件（同时给出建议预算）
 * - PUT    /api/deploy/budget         设置预算（显存/内存上限、并发引擎数）
 * - POST   /api/deploy/plan           只算方案（前端调预算滑杆时实时预览，不落库）
 * - POST   /api/deploy/scheme/preview 预览用户自选组合（不落库，实时算超限/依赖/互斥）
 * - PUT    /api/deploy/scheme         保存用户自选方案（含自动补齐依赖）
 * - POST   /api/deploy/scheme/auto    采用系统推荐方案（按优先级贪心）
 * - DELETE /api/deploy/scheme         清除自选，回到系统推荐
 * - POST   /api/deploy/download       开始下载某个部署项（异步任务）
 * - GET    /api/deploy/jobs           任务列表
 * - POST   /api/deploy/jobs/:id/cancel 取消
 * - DELETE /api/deploy/jobs           清理已结束任务
 */
export default async function deployRoutes(app: FastifyInstance) {
  app.get('/api/deploy/state', async () => deployState());

  app.post('/api/deploy/detect', async (req) => {
    const force = Boolean((req.body as { force?: boolean } | undefined)?.force);
    const hardware = await detectHardware(force);
    const budget = readBudget();
    return { hardware, budget, suggestion: suggestBudget(hardware) };
  });

  app.put('/api/deploy/budget', async (req, reply) => {
    const parsed = z
      .object({
        vramGb: z.number().min(2).max(512).optional(),
        ramGb: z.number().min(2).max(512).optional(),
        profile: z.enum(['light', 'balanced', 'max']).optional(),
        concurrentEngines: z.number().int().min(1).max(3).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：vramGb/ramGb 需在 2–512 之间' });
    const budget = writeBudget(parsed.data);
    const hardware = await detectHardware();
    const items = buildItems(budget, hardware);
    return { budget, hardware, plan: buildPlan(budget, hardware, items) };
  });

  app.post('/api/deploy/plan', async (req, reply) => {
    const parsed = z
      .object({
        vramGb: z.number().min(2).max(512).optional(),
        ramGb: z.number().min(2).max(512).optional(),
        concurrentEngines: z.number().int().min(1).max(3).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法' });
    const base = readBudget();
    const budget = { ...base, ...parsed.data };
    const hardware = await detectHardware();
    const items = buildItems(budget, hardware);
    const plan = buildPlan(budget, hardware, items);
    const selectedSet = new Set(plan.selectedIds);
    return {
      budget,
      hardware,
      plan,
      items: items.map((item) => ({ ...item, selected: selectedSet.has(item.id) })),
    };
  });

  /** 预览用户自选组合：实时算显存/内存/磁盘、依赖补齐、互斥与超限原因（不落库） */
  app.post('/api/deploy/scheme/preview', async (req, reply) => {
    const parsed = z
      .object({
        selectedIds: z.array(z.string().min(1).max(80)).max(64),
        vramGb: z.number().min(2).max(512).optional(),
        ramGb: z.number().min(2).max(512).optional(),
        concurrentEngines: z.number().int().min(1).max(3).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 selectedIds 数组' });
    const base = readBudget();
    const budget = { ...base, ...parsed.data };
    const hardware = await detectHardware();
    const items = buildItems(budget, hardware);
    const plan = buildSchemePlan(budget, hardware, items, parsed.data.selectedIds);
    const resolution = resolveScheme(budget, hardware, items, parsed.data.selectedIds);
    const selectedSet = new Set(plan.selectedIds);
    return {
      budget,
      hardware,
      plan,
      unknownIds: resolution.unknownIds,
      items: items.map((item) => ({
        ...item,
        selected: selectedSet.has(item.id),
        autoAdded: plan.autoAddedIds.includes(item.id),
      })),
    };
  });

  /** 保存用户自选方案 */
  app.put('/api/deploy/scheme', async (req, reply) => {
    const parsed = z
      .object({
        selectedIds: z.array(z.string().min(1).max(80)).max(64),
        name: z.string().max(40).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 selectedIds 数组' });
    const scheme = writeScheme({ selectedIds: parsed.data.selectedIds, name: parsed.data.name });
    return { scheme, state: await deployState() };
  });

  /* ---------------- 多方案：保存 / 切换 / 重命名 / 删除 ---------------- */

  app.get('/api/deploy/schemes', async () => listSchemes());

  app.put('/api/deploy/schemes', async (req, reply) => {
    const parsed = z
      .object({
        id: z.string().min(1).max(80).optional(),
        name: z.string().min(1).max(40).optional(),
        selectedIds: z.array(z.string().min(1).max(80)).max(64),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 selectedIds 数组' });
    try {
      const saved = saveSchemeEntry(parsed.data);
      return { scheme: saved.scheme, store: saved.store, state: await deployState() };
    } catch (err) {
      return reply.code(400).send({ error: errorMessage(err) });
    }
  });

  app.post('/api/deploy/schemes/:id/activate', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const store = activateScheme(id === 'auto' ? null : id);
      return { store, state: await deployState() };
    } catch (err) {
      return reply.code(404).send({ error: errorMessage(err) });
    }
  });

  app.patch('/api/deploy/schemes/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = z.object({ name: z.string().min(1).max(40) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 name' });
    try {
      const store = renameScheme(id, parsed.data.name);
      return { store, state: await deployState() };
    } catch (err) {
      return reply.code(400).send({ error: errorMessage(err) });
    }
  });

  app.delete('/api/deploy/schemes/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const store = deleteSchemeById(id);
      return { store, state: await deployState() };
    } catch (err) {
      return reply.code(404).send({ error: errorMessage(err) });
    }
  });

  /** 采用系统推荐方案（按优先级贪心，等价于「一键推荐」） */
  app.post('/api/deploy/scheme/auto', async () => {
    const hardware = await detectHardware();
    const budget = readBudget();
    const items = buildItems(budget, hardware);
    const recommended = buildPlan(budget, hardware, items);
    const scheme = writeScheme({ selectedIds: recommended.selectedIds, name: '系统推荐' });
    return { scheme, state: await deployState() };
  });

  /** 清除自选，回到系统推荐 */
  app.delete('/api/deploy/scheme', async () => {
    writeScheme(null);
    return { scheme: readScheme(), state: await deployState() };
  });

  /** 设备档案：台式机 / 笔记本（决定首次启动的预算与 UI 默认） */
  /** 当前平台档案（台式机 / 笔记本）—— 只读：两个平台在仓库里独立，不在 UI 切换 */
  app.get('/api/deploy/device', async () => {
    const { currentVersion, resolveDeviceProfile } = await import('../services/deviceProfile.ts');
    const resolved = await resolveDeviceProfile(true);
    return {
      platform: currentVersion(),
      profile: resolved.profile,
      source: resolved.source,
      reason: resolved.reason,
      readonly: true,
      note: '版本由 STARNEST_PLATFORM 决定（amd-desktop / nvidia-laptop / universal，默认 amd-desktop）；三个版本目录互相独立。',
    };
  });

  /** 下载并发上限（1–4） */
  app.get('/api/deploy/downloads/config', async () => readDownloadConfig());

  app.put('/api/deploy/downloads/config', async (req, reply) => {
    const parsed = z.object({ concurrency: z.number().int().min(1).max(4) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：concurrency 需在 1–4 之间' });
    return writeDownloadConfig(parsed.data);
  });

  app.post('/api/deploy/download', async (req, reply) => {
    const parsed = z.object({ id: z.string().min(1).max(80) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 id' });
    try {
      return startDownload(parsed.data.id);
    } catch (err) {
      return reply.code(400).send({ error: errorMessage(err) });
    }
  });

  app.get('/api/deploy/jobs', async () => ({
    jobs: (await deployState()).jobs,
    queue: downloadQueueState(),
  }));

  app.post('/api/deploy/jobs/:id/retry', async (req, reply) => {
    const { id } = req.params as { id: string };
    const job = getJob(id);
    if (!job) return reply.code(404).send({ error: '任务不存在' });
    try {
      return startDownload(job.itemId);
    } catch (err) {
      return reply.code(400).send({ error: errorMessage(err) });
    }
  });

  app.post('/api/deploy/jobs/:id/cancel', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ok = cancelDownload(id);
    if (!ok) return reply.code(404).send({ error: '任务不存在' });
    return { ok: true };
  });

  app.delete('/api/deploy/jobs', async () => ({ removed: clearFinishedJobs() }));
}
