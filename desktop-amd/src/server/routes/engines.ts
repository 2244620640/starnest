import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  EngineError,
  EngineStartError,
  LOCAL_MODEL_IDS,
  applyEngineConfigPatch,
  detectEngines,
  getBlenderLogs,
  getBlenderStatus,
  getComfyLogs,
  getComfyStatus,
  getEngineConfig,
  getEngineConflicts,
  getLocalModelLogs,
  getLocalModelStatus,
  listEngines,
  parseArgString,
  startBlender,
  startComfyWithConflict,
  startLocalModel,
  stopBlender,
  stopComfy,
  stopLocalModel,
  switchLocalModel,
  type BlenderStartInput,
  type EngineStartInput,
} from '../services/engines/index.ts';

/**
 * 本地引擎（ComfyUI / Blender / Qwen3.8-27B / Swift-1.5）启动器 API。
 * 完整契约见 docs/modules/engines.md；错误统一返回中文 `{ error }`。
 *
 * - GET    /api/engines                          配置 + 4 个引擎状态（comfyui/blender/qwen27b/swift15）
 * - GET    /api/engines/config                   读取引擎配置
 * - PUT    /api/engines/config                   部分更新（校验路径 / 端口 / 本地模型地址）
 * - POST   /api/engines/detect                   自动探测候选与推荐值
 * - GET    /api/engines/conflicts                GPU 占用方与互斥提示
 * - POST   /api/engines/comfyui/start            启动（本地模型在跑时默认 409；body.force=true 先停模型）
 * - POST   /api/engines/comfyui/stop             停止自己启动的（外部实例需 force:true）
 * - GET    /api/engines/comfyui/status           状态（refresh=1 强制探测）
 * - GET    /api/engines/comfyui/logs             日志尾部
 * - POST   /api/engines/blender/start|stop       启动 / 停止 Blender GUI
 * - GET    /api/engines/blender/status|logs      状态 / 日志
 * - POST   /api/engines/{qwen27b|swift15}/start|stop|switch  通过 modelctl.cmd 启停本地大模型
 * - GET    /api/engines/{qwen27b|swift15}/status?refresh=1   控制台 status --json + HTTP 交叉验证
 * - GET    /api/engines/{qwen27b|swift15}/logs?lines=200     控制台 / WSL docker / Strata 日志尾部
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 把 '1' / 'true' / 'yes' 这类查询参数收敛成布尔 */
function truthyFlag(raw: unknown): boolean {
  if (raw === true) return true;
  if (typeof raw === 'number') return raw === 1;
  if (typeof raw !== 'string') return false;
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

/** 统一错误出口：{error} 中文；启动失败额外带回 status.logTail（最后 20 行） */
function sendEngineError(reply: FastifyReply, err: unknown) {
  if (err instanceof EngineStartError) {
    return reply.code(500).send({ ok: false, error: err.message, status: err.status });
  }
  if (err instanceof EngineError) {
    return reply.code(err.httpStatus).send({
      error: err.message,
      ...(err.hint ? { hint: err.hint } : {}),
    });
  }
  const message = err instanceof Error ? err.message : String(err);
  return reply.code(500).send({ error: `引擎操作失败：${message}` });
}

/** 解析启动请求体（dir/python/args/port 都可选；类型不对返回 400 中文） */
function readComfyStartInput(body: unknown): EngineStartInput {
  const record = isRecord(body) ? body : {};
  const input: EngineStartInput = {};
  if (typeof record.dir === 'string' && record.dir.trim()) input.dir = record.dir.trim();
  if (typeof record.python === 'string' && record.python.trim()) input.python = record.python.trim();
  if (record.args !== undefined && record.args !== null) {
    if (typeof record.args === 'string') input.args = record.args;
    else if (Array.isArray(record.args)) {
      input.args = record.args.filter((item): item is string => typeof item === 'string');
    } else throw new EngineError('args 必须是字符串或字符串数组', 400);
  }
  if (record.port !== undefined && record.port !== null && record.port !== '') {
    input.port = Number(record.port);
  }
  return input;
}

/** 解析 Blender 启动请求体（path/args 可选） */
function readBlenderStartInput(body: unknown): BlenderStartInput {
  const record = isRecord(body) ? body : {};
  const input: BlenderStartInput = {};
  if (typeof record.path === 'string' && record.path.trim()) input.path = record.path.trim();
  if (record.args !== undefined && record.args !== null) {
    if (Array.isArray(record.args)) {
      input.args = record.args.filter((item): item is string => typeof item === 'string');
    } else if (typeof record.args === 'string') {
      input.args = parseArgString(record.args);
    } else throw new EngineError('args 必须是字符串或字符串数组', 400);
  }
  return input;
}

export default async function engineRoutes(app: FastifyInstance) {
  /** 老版本占位接口保留（有脚本在探测它），现在返回 implemented:true */
  app.get('/api/engines/ping', async () => ({ ok: true, module: 'engines', implemented: true }));

  /* ---------------------------------------------------------------- 快照 / 配置 / 探测 */

  app.get('/api/engines', async () => listEngines());

  app.get('/api/engines/config', async () => getEngineConfig());

  app.put('/api/engines/config', async (req, reply) => {
    try {
      return applyEngineConfigPatch(req.body);
    } catch (err) {
      return sendEngineError(reply, err);
    }
  });

  app.post('/api/engines/detect', async (_req, reply) => {
    try {
      return await detectEngines();
    } catch (err) {
      return sendEngineError(reply, err);
    }
  });

  /** GPU 占用方 + 互斥提示（轻量：ComfyUI 走 10 秒节流探测，本地模型走 3 秒缓存的 HTTP 探测） */
  app.get('/api/engines/conflicts', async (_req, reply) => {
    try {
      return await getEngineConflicts();
    } catch (err) {
      return sendEngineError(reply, err);
    }
  });

  /* ---------------------------------------------------------------- ComfyUI */

  app.post('/api/engines/comfyui/start', async (req, reply) => {
    try {
      const body = isRecord(req.body) ? req.body : {};
      const query = isRecord(req.query) ? req.query : {};
      const force = truthyFlag(body.force) || truthyFlag(query.force);
      return await startComfyWithConflict(readComfyStartInput(req.body), { force });
    } catch (err) {
      return sendEngineError(reply, err);
    }
  });

  app.post('/api/engines/comfyui/stop', async (req, reply) => {
    try {
      const body = isRecord(req.body) ? req.body : {};
      const query = isRecord(req.query) ? req.query : {};
      const force = truthyFlag(body.force) || truthyFlag(query.force);
      return await stopComfy({ force });
    } catch (err) {
      return sendEngineError(reply, err);
    }
  });

  /** 重启 ComfyUI：先强制停止再启动，用于修复 KSampler Errno 22 / 显存异常 */
  app.post('/api/engines/comfyui/restart', async (req, reply) => {
    try {
      const body = isRecord(req.body) ? req.body : {};
      await stopComfy({ force: true }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      const started = await startComfyWithConflict(readComfyStartInput(req.body), { force: true });
      return { ...started, restarted: true, hint: '已重启 ComfyUI（用于修复 Errno 22 / 显存异常）' };
    } catch (err) {
      return sendEngineError(reply, err);
    }
  });

  app.get('/api/engines/comfyui/status', async (req, reply) => {
    try {
      const query = isRecord(req.query) ? req.query : {};
      return await getComfyStatus({ refresh: truthyFlag(query.refresh) });
    } catch (err) {
      return sendEngineError(reply, err);
    }
  });

  app.get('/api/engines/comfyui/logs', async (req, reply) => {
    try {
      const query = isRecord(req.query) ? req.query : {};
      return await getComfyLogs(Number(query.lines ?? 200));
    } catch (err) {
      return sendEngineError(reply, err);
    }
  });

  /* ---------------------------------------------------------------- Blender */

  app.post('/api/engines/blender/start', async (req, reply) => {
    try {
      return await startBlender(readBlenderStartInput(req.body));
    } catch (err) {
      return sendEngineError(reply, err);
    }
  });

  app.post('/api/engines/blender/stop', async (_req, reply) => {
    try {
      return await stopBlender();
    } catch (err) {
      return sendEngineError(reply, err);
    }
  });

  app.get('/api/engines/blender/status', async (req, reply) => {
    try {
      const query = isRecord(req.query) ? req.query : {};
      return await getBlenderStatus({ refresh: truthyFlag(query.refresh) });
    } catch (err) {
      return sendEngineError(reply, err);
    }
  });

  app.get('/api/engines/blender/logs', async (req, reply) => {
    try {
      const query = isRecord(req.query) ? req.query : {};
      return await getBlenderLogs(Number(query.lines ?? 200));
    } catch (err) {
      return sendEngineError(reply, err);
    }
  });

  /* ---------------------------------------------------------------- 本地大模型（Qwen3.8-27B / Swift-1.5） */

  for (const id of LOCAL_MODEL_IDS) {
    /** 启动：自动停 ComfyUI（force）与另一个本地模型，最多轮询 180 秒等 /v1/models 就绪 */
    app.post(`/api/engines/${id}/start`, async (_req, reply) => {
      try {
        return await startLocalModel(id);
      } catch (err) {
        return sendEngineError(reply, err);
      }
    });

    /** 停止：通过 modelctl stop（幂等；不 taskkill 控制台进程） */
    app.post(`/api/engines/${id}/stop`, async (_req, reply) => {
      try {
        return await stopLocalModel(id);
      } catch (err) {
        return sendEngineError(reply, err);
      }
    });

    /** 切换：先停 ComfyUI（force）与另一个本地模型，再启动目标 */
    app.post(`/api/engines/${id}/switch`, async (_req, reply) => {
      try {
        return await switchLocalModel(id);
      } catch (err) {
        return sendEngineError(reply, err);
      }
    });

    /** 状态：refresh=1 时执行 modelctl status --json，并用 /health、/v1/models 交叉验证 */
    app.get(`/api/engines/${id}/status`, async (req, reply) => {
      try {
        const query = isRecord(req.query) ? req.query : {};
        return await getLocalModelStatus(id, { refresh: truthyFlag(query.refresh) });
      } catch (err) {
        return sendEngineError(reply, err);
      }
    });

    /** 日志：控制台 logs 目录 +（Qwen）WSL docker 容器日志 /（Swift）Strata 引擎日志 */
    app.get(`/api/engines/${id}/logs`, async (req, reply) => {
      try {
        const query = isRecord(req.query) ? req.query : {};
        return await getLocalModelLogs(id, Number(query.lines ?? 200));
      } catch (err) {
        return sendEngineError(reply, err);
      }
    });
  }
}
