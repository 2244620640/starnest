import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { errorMessage } from '../utils.ts';
import { PRINT_PROFILES, SLICER_DEFS, buildSlicePlan, detectSlicers, gcodeFilePath, runSlice, type SlicerId } from '../services/print/slicers.ts';
import { exportStl, listPrintFiles, printDir } from '../services/print/blenderStl.ts';
import { checkBlender } from '../services/blender.ts';
import { CAD_DEFS, detectCad, exportStlFromCad, type CadId } from '../services/print/cad.ts';

/**
 * 3D 打印链路 API（目标②）
 *
 * - GET  /api/print/status      切片器检测结果 + 打印档案 + Blender 可用性 + 已有 STL/gcode
 * - GET  /api/print/slicers     仅切片器（?refresh=1 强制重测）
 * - POST /api/print/export-stl  Blender → STL（demo=true 生成内置 20mm 立方体自检；或给 blendFile）
 * - POST /api/print/plan        生成切片命令（dry-run，不执行）——没装切片器时返回中文原因
 * - POST /api/print/slice       真正切片（CLI），返回 gcode 路径 + 耗材/时长估算
 * - GET  /api/print/files       打印目录里的 STL / gcode
 * - GET  /api/print/gcode/:name 下载 gcode
 *
 * 设计原则：**没装切片器也要能明确告诉用户缺什么**（安装地址 + 备选方案），不静默失败。
 */

const SLICER_IDS = SLICER_DEFS.map((def) => def.id) as [SlicerId, ...SlicerId[]];
const PROFILE_IDS = PRINT_PROFILES.map((profile) => profile.id) as [string, ...string[]];
const CAD_IDS = CAD_DEFS.map((def) => def.id) as [CadId, ...CadId[]];

export default async function printRoutes(app: FastifyInstance) {
  app.get('/api/print/status', async (req) => {
    const refresh = String((req.query as { refresh?: string }).refresh ?? '') === '1';
    const [slicers, cad, blender] = await Promise.all([detectSlicers(refresh), detectCad(refresh), checkBlender()]);
    const available = slicers.filter((slicer) => slicer.available);
    return {
      slicers,
      profiles: PRINT_PROFILES,
      cad,
      blender: { ready: blender.state === 'ready', path: blender.path, version: blender.version, state: blender.state },
      files: listPrintFiles(),
      printDir: printDir(),
      summary:
        available.length > 0
          ? `已检测到 ${available.length} 个切片器：${available.map((item) => item.name).join('、')}`
          : '未检测到切片器：可安装 OrcaSlicer 或 PrusaSlicer（开源、支持命令行切片），或在设置里指定可执行文件路径',
      installHints: slicers.filter((slicer) => !slicer.available).map((slicer) => ({ name: slicer.name, url: slicer.installUrl, note: slicer.note })),
    };
  });

  app.get('/api/print/slicers', async (req) => {
    const refresh = String((req.query as { refresh?: string }).refresh ?? '') === '1';
    return { slicers: await detectSlicers(refresh), profiles: PRINT_PROFILES };
  });

  app.post('/api/print/export-stl', async (req, reply) => {
    const parsed = z
      .object({ demo: z.boolean().optional(), blendFile: z.string().min(1).max(500).optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：demo 或 blendFile 二选一' });
    const result = await exportStl(parsed.data);
    if (!result.ok) return reply.code(503).send({ ok: false, error: result.error, logTail: result.logTail });
    return {
      ok: true,
      stlName: result.stlName,
      sizeBytes: result.sizeBytes,
      tookMs: result.tookMs,
      blender: result.blender,
      url: `/api/print/file/${encodeURIComponent(result.stlName ?? '')}`,
      files: listPrintFiles(),
    };
  });

  /** CAD 检测（SolidWorks / FreeCAD） */
  app.get('/api/print/cad', async (req) => {
    const refresh = String((req.query as { refresh?: string }).refresh ?? '') === '1';
    return { cad: await detectCad(refresh) };
  });

  /** CAD 文件 → STL（SolidWorks 走 COM，FreeCAD 走 freecadcmd） */
  app.post('/api/print/cad/export', async (req, reply) => {
    const parsed = z
      .object({ cadId: z.enum(CAD_IDS), input: z.string().min(1).max(600) })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 cadId 与 input（.SLDPRT/.SLDASM/.step 等）' });
    let input = parsed.data.input;
    if (!fs.existsSync(input)) {
      const candidate = path.join(printDir(), path.basename(input));
      if (fs.existsSync(candidate)) input = candidate;
    }
    const result = await exportStlFromCad(parsed.data.cadId as CadId, input);
    if (!result.ok) return reply.code(503).send({ ok: false, error: result.error, logTail: result.logTail, cad: result.cad });
    return {
      ok: true,
      stlName: result.stlName,
      sizeBytes: result.sizeBytes,
      tookMs: result.tookMs,
      cad: result.cad,
      url: `/api/print/file/${encodeURIComponent(result.stlName ?? '')}`,
      files: listPrintFiles(),
    };
  });

  app.post('/api/print/plan', async (req, reply) => {
    const parsed = z
      .object({
        input: z.string().min(1).max(600),
        slicerId: z.enum(SLICER_IDS),
        profileId: z.enum(PROFILE_IDS as unknown as [string, ...string[]]).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 input（STL/3MF 路径）与 slicerId' });
    // 允许只传文件名（从 data/prints 里找）
    let input = parsed.data.input;
    if (!fs.existsSync(input)) {
      const candidate = path.join(printDir(), path.basename(input));
      if (fs.existsSync(candidate)) input = candidate;
    }
    const plan = await buildSlicePlan(input, parsed.data.slicerId, (parsed.data.profileId ?? 'standard') as never);
    return { ok: plan.ok, plan, reason: plan.reason, installUrl: plan.installUrl };
  });

  app.post('/api/print/slice', async (req, reply) => {
    const parsed = z
      .object({
        input: z.string().min(1).max(600),
        slicerId: z.enum(SLICER_IDS),
        profileId: z.enum(PROFILE_IDS as unknown as [string, ...string[]]).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 input 与 slicerId' });
    let input = parsed.data.input;
    if (!fs.existsSync(input)) {
      const candidate = path.join(printDir(), path.basename(input));
      if (fs.existsSync(candidate)) input = candidate;
    }
    const plan = await buildSlicePlan(input, parsed.data.slicerId, (parsed.data.profileId ?? 'standard') as never);
    if (!plan.ok) {
      return reply.code(400).send({ error: plan.reason ?? '无法切片', installUrl: plan.installUrl, plan });
    }
    const result = await runSlice(plan);
    if (!result.ok) {
      return reply.code(503).send({ ok: false, error: result.error, logTail: result.logTail, plan });
    }
    return {
      ok: true,
      gcodeName: path.basename(result.outputFile ?? ''),
      gcodeUrl: result.outputUrl,
      sizeBytes: result.sizeBytes,
      tookMs: result.tookMs,
      estimate: result.estimate,
      plan,
    };
  });

  app.get('/api/print/files', async () => ({ files: listPrintFiles(), printDir: printDir() }));

  app.get('/api/print/file/:name', async (req, reply) => {
    const name = decodeURIComponent((req.params as { name: string }).name ?? '');
    if (!/^[\w.-]{1,160}\.(stl|gcode|3mf|obj)$/i.test(name)) {
      return reply.code(400).send({ error: '文件名不合法' });
    }
    const file = path.join(printDir(), name);
    if (!fs.existsSync(file)) return reply.code(404).send({ error: '文件不存在' });
    const isGcode = /\.gcode$/i.test(name);
    reply.header('content-type', isGcode ? 'text/plain; charset=utf-8' : 'application/octet-stream');
    return reply.send(fs.createReadStream(file));
  });

  app.get('/api/print/gcode/:name', async (req, reply) => {
    const name = decodeURIComponent((req.params as { name: string }).name ?? '');
    const file = gcodeFilePath(name);
    if (!file) return reply.code(404).send({ error: 'gcode 不存在或文件名不合法' });
    reply.header('content-type', 'text/plain; charset=utf-8');
    return reply.send(fs.createReadStream(file));
  });

  /** 允许用户手动指定某切片器的 exe（写入环境变量对当前进程生效 + 提示重启） */
  app.put('/api/print/slicer-path', async (req, reply) => {
    const parsed = z
      .object({ slicerId: z.enum(SLICER_IDS), exePath: z.string().min(1).max(500) })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法：需要 slicerId 与 exePath' });
    const def = SLICER_DEFS.find((item) => item.id === parsed.data.slicerId);
    if (!def) return reply.code(404).send({ error: '未知切片器' });
    if (!fs.existsSync(parsed.data.exePath)) return reply.code(400).send({ error: `路径不存在：${parsed.data.exePath}` });
    process.env[def.envKey] = parsed.data.exePath;
    const slicers = await detectSlicers(true);
    const target = slicers.find((item) => item.id === parsed.data.slicerId);
    if (!target?.available) {
      return reply.code(400).send({ error: `设置后仍无法识别：${target?.note ?? errorMessage('未知原因')}`, slicers });
    }
    return { ok: true, slicers, note: `已临时指定 ${def.name}（本次运行有效；要长期生效请设置环境变量 ${def.envKey}）` };
  });
}
