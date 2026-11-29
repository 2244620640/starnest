import fs from 'node:fs';
import path from 'node:path';
import { db, getSetting } from '../../db.ts';
import { now } from '../../utils.ts';
import type { EngineConfig } from '../../../shared/types.ts';
import {
  COMFY_PORT_MAX,
  COMFY_PORT_MIN,
  DEFAULT_COMFY_PORT,
  DEFAULT_MODELCTL_PATH,
  DEFAULT_QWEN_BASE_URL,
  DEFAULT_SWIFT_BASE_URL,
  EngineError,
  isRecord,
} from './types.ts';

/**
 * 引擎配置的读写与校验。
 *
 * 持久化位置：临时 kv 表 `engine.config`（JSON），与其它设置一样只存本地数据库。
 * 读取时做一次「脏数据消毒」：历史版本 / 手改数据库里的非法值不会让接口 500，
 * 而是在下次写入时被修正。
 */

export const ENGINE_CONFIG_KEY = 'engine.config';

/** 额外启动参数长度上限（够放几十个 flag，又不会被拿来塞脚本） */
const MAX_ARGS_LENGTH = 2000;

const CONFIG_KEYS = [
  'comfyDir',
  'comfyPython',
  'comfyArgs',
  'comfyPort',
  'modelRoot',
  'blenderPath',
  'localModelCtl',
  'qwenBaseUrl',
  'swiftBaseUrl',
] as const;

/** 路径类配置项的中文名（错误提示用） */
const PATH_LABELS: Record<'comfyDir' | 'comfyPython' | 'blenderPath', string> = {
  comfyDir: 'ComfyUI 目录',
  comfyPython: 'ComfyUI 的 Python 解释器',
  blenderPath: 'Blender 可执行文件',
};

/** URL 类配置项的中文名（错误提示用） */
const URL_LABELS: Record<'qwenBaseUrl' | 'swiftBaseUrl', string> = {
  qwenBaseUrl: 'Qwen3.8-27B 的 OpenAI 兼容地址',
  swiftBaseUrl: 'Swift-1.5 的 OpenAI 兼容地址',
};

/**
 * 规范化 OpenAI 兼容地址：只接受 http/https，去掉尾部斜杠；
 * 只有协议 + 主机（没有路径）时补 `/v1`，与两个后端实际的 /v1 前缀对齐。
 * 非法值返回 undefined（读旧数据时静默丢弃，写接口则报 400）。
 */
export function normalizeBaseUrl(raw: string): string | undefined {
  const text = String(raw ?? '').trim();
  if (!text) return undefined;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (!url.hostname) return undefined;
  const pathname = url.pathname.replace(/\/+$/, '');
  const suffix = pathname ? pathname : '/v1';
  return `${url.protocol}//${url.host}${suffix}`;
}

/** 写接口用的 URL 校验：非法时抛 400 中文错误 */
export function validateBaseUrl(raw: unknown, key: 'qwenBaseUrl' | 'swiftBaseUrl'): string {
  if (typeof raw !== 'string') throw new EngineError(`${URL_LABELS[key]}必须是字符串`, 400);
  const normalized = normalizeBaseUrl(raw);
  if (!normalized) {
    throw new EngineError(
      `${URL_LABELS[key]}不是合法的 http/https 地址（收到：${String(raw) || '空'}）`,
      400,
      '示例：http://127.0.0.1:8000/v1（不带 /v1 时会自动补上）。',
    );
  }
  return normalized;
}

/** 从 kv 读取原始配置（脏数据静默丢弃，绝不抛错） */
export function readStoredEngineConfig(): EngineConfig {
  let raw: string | undefined;
  try {
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(ENGINE_CONFIG_KEY) as
      | { value?: string }
      | undefined;
    raw = row?.value;
  } catch {
    return {};
  }
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};

  const config: EngineConfig = {};
  for (const key of ['comfyDir', 'comfyPython', 'blenderPath'] as const) {
    const value = parsed[key];
    if (typeof value === 'string' && value.trim()) config[key] = value.trim();
  }
  // 模型存放目录（自定义模型根，留空表示跟随 ComfyUI/models）
  if (typeof parsed.modelRoot === 'string' && parsed.modelRoot.trim()) {
    config.modelRoot = parsed.modelRoot.trim();
  }
  if (typeof parsed.comfyArgs === 'string' && parsed.comfyArgs.trim()) {
    config.comfyArgs = parsed.comfyArgs.replace(/[\r\n]+/g, ' ').trim();
  }
  if (
    typeof parsed.comfyPort === 'number' &&
    Number.isInteger(parsed.comfyPort) &&
    parsed.comfyPort >= COMFY_PORT_MIN &&
    parsed.comfyPort <= COMFY_PORT_MAX
  ) {
    config.comfyPort = parsed.comfyPort;
  }
  // 本地大模型控制台路径与两个 OpenAI 兼容地址（历史数据缺省时由 getEngineConfig 补默认值）
  if (typeof parsed.localModelCtl === 'string' && parsed.localModelCtl.trim()) {
    config.localModelCtl = parsed.localModelCtl.trim();
  }
  for (const key of ['qwenBaseUrl', 'swiftBaseUrl'] as const) {
    if (typeof parsed[key] === 'string' && parsed[key].trim()) {
      const normalized = normalizeBaseUrl(parsed[key]);
      if (normalized) config[key] = normalized;
    }
  }
  return config;
}

/** 对外生效配置：把可缺省项补成默认值（端口 8190、额外参数空字符串、本地模型控制台与地址） */
export function getEngineConfig(): EngineConfig {
  const stored = readStoredEngineConfig();
  return {
    ...stored,
    comfyPort: stored.comfyPort ?? DEFAULT_COMFY_PORT,
    comfyArgs: stored.comfyArgs ?? '',
    localModelCtl: stored.localModelCtl ?? DEFAULT_MODELCTL_PATH,
    qwenBaseUrl: stored.qwenBaseUrl ?? DEFAULT_QWEN_BASE_URL,
    swiftBaseUrl: stored.swiftBaseUrl ?? DEFAULT_SWIFT_BASE_URL,
  };
}

function writeStoredEngineConfig(config: EngineConfig): void {
  const clean: Record<string, string | number> = {};
  for (const key of CONFIG_KEYS) {
    const value = config[key];
    if (value === undefined || value === null || value === '') continue;
    clean[key] = value;
  }
  const value = JSON.stringify(clean);
  db.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(ENGINE_CONFIG_KEY, value, now());
}

/** 当前设置里的 Blender 路径（3D 模块的旧配置，作为引擎启动的兜底来源） */
export function settingsBlenderPath(): string | undefined {
  const raw = getSetting('blenderPath');
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/* ------------------------------------------------------------------ 校验 */

/** 端口校验：整数、1024–65535 */
export function validateComfyPort(raw: unknown, label = 'ComfyUI 端口'): number {
  const port = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isInteger(port) || port < COMFY_PORT_MIN || port > COMFY_PORT_MAX) {
    throw new EngineError(
      `${label}必须是 ${COMFY_PORT_MIN}–${COMFY_PORT_MAX} 之间的整数（收到：${String(raw ?? '') || '空'}）`,
      400,
    );
  }
  return port;
}

/** 路径类配置校验：必须存在；ComfyUI 目录还要有 main.py，可执行文件必须是文件 */
function validatePathValue(key: 'comfyDir' | 'comfyPython' | 'blenderPath', absolute: string): void {
  const label = PATH_LABELS[key];
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absolute);
  } catch {
    throw new EngineError(
      `${label}路径不存在：${absolute}`,
      400,
      key === 'comfyDir' ? '请选择 ComfyUI 的根目录（包含 main.py 的那一层）。' : undefined,
    );
  }
  if (key === 'comfyDir') {
    if (!stat.isDirectory()) throw new EngineError(`${label}不是文件夹：${absolute}`, 400);
    if (!fs.existsSync(path.join(absolute, 'main.py'))) {
      throw new EngineError(
        `${label}里没有 main.py：${absolute}`,
        400,
        '请选择 ComfyUI 的根目录（例如 G:\\ComfyUI-CPU\\ComfyUI），不要选上级目录或 venv 目录。',
      );
    }
    return;
  }
  if (!stat.isFile()) throw new EngineError(`${label}不是文件：${absolute}`, 400);
}

/** 启动参数里禁止出现由星巢统一管理的 --listen / --port */
export function assertNoManagedFlags(args: string[], where = '额外启动参数'): void {
  for (const arg of args) {
    if (/^--(listen|port)(=|$)/i.test(arg.trim())) {
      throw new EngineError(
        `${where}里不能包含 --listen / --port：监听地址与端口由星巢统一拼接（如需换端口，请改 comfyPort 或启动接口的 port 字段）。`,
        400,
      );
    }
  }
}

/**
 * 解析用户填写的参数字符串：支持双引号 / 单引号包住含空格参数，反斜杠按字面保留（Windows 路径常见）。
 * 例：`--cpu --output-directory "D:\\AI outputs"` → ['--cpu','--output-directory','D:\\AI outputs']
 */
export function parseArgString(raw?: string | null): string[] {
  const text = (raw ?? '').trim();
  if (!text) return [];
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) args.push(current);
  return args;
}

/** 把接口传的 args（字符串或数组）收敛成字符串数组 */
export function normalizeArgsInput(raw: string | string[] | undefined, where = '额外启动参数'): string[] {
  if (raw === undefined || raw === null) return [];
  const args = Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
    : parseArgString(raw);
  if (args.length > 60) throw new EngineError(`${where}太多（最多 60 个）`, 400);
  const joined = args.join(' ');
  if (joined.length > MAX_ARGS_LENGTH) throw new EngineError(`${where}太长（最多 ${MAX_ARGS_LENGTH} 个字符）`, 400);
  assertNoManagedFlags(args, where);
  return args;
}

/** 启动时覆盖的目录：必须是存在的 ComfyUI 根目录 */
export function resolveComfyDirOverride(raw: string): string {
  const absolute = path.resolve(raw.trim());
  validatePathValue('comfyDir', absolute);
  return absolute;
}

/** 启动时覆盖的 Python：必须是存在的文件 */
export function resolvePythonOverride(raw: string): string {
  const absolute = path.resolve(raw.trim());
  validatePathValue('comfyPython', absolute);
  return absolute;
}

/** 启动时覆盖的 Blender：必须是存在的文件 */
export function resolveBlenderOverride(raw: string): string {
  const absolute = path.resolve(raw.trim());
  validatePathValue('blenderPath', absolute);
  return absolute;
}

/* ------------------------------------------------------------------ 写入 */

/**
 * PUT /api/engines/config：部分更新。
 * - 未出现的字段保持原值；传 null / 空字符串表示清除。
 * - 路径会转成绝对路径并校验存在；端口限制 1024–65535；参数不能带 --listen/--port。
 * - 未知字段忽略（方便前端多传展示字段）。
 */
export function applyEngineConfigPatch(patch: unknown): EngineConfig {
  if (!isRecord(patch)) throw new EngineError('配置必须以 JSON 对象提交', 400);
  const next: EngineConfig = { ...readStoredEngineConfig() };

  for (const key of CONFIG_KEYS) {
    if (!(key in patch)) continue;
    const raw = patch[key];

    // modelRoot：模型存放目录（统一存放 checkpoint / LoRA / VAE / TTS 等；目录不存在就创建）
    if (key === 'modelRoot') {
      if (raw === null || raw === undefined || (typeof raw === 'string' && !raw.trim())) {
        delete next.modelRoot;
        continue;
      }
      if (typeof raw !== 'string') throw new EngineError('模型存放目录必须是字符串', 400);
      const absolute = path.resolve(raw.trim());
      try {
        fs.mkdirSync(absolute, { recursive: true });
      } catch (err) {
        throw new EngineError(
          `模型存放目录无法创建或访问：${absolute}（${String(err)}）`,
          400,
          '请填一个本机可写的绝对路径，例如 D:\\StarNest-models。',
        );
      }
      next.modelRoot = absolute;
      continue;
    }

    if (key === 'comfyPort') {
      if (raw === null || raw === undefined) {
        delete next.comfyPort;
        continue;
      }
      next.comfyPort = validateComfyPort(raw);
      continue;
    }

    if (key === 'comfyArgs') {
      if (raw === null || raw === undefined) {
        delete next.comfyArgs;
        continue;
      }
      if (typeof raw !== 'string') throw new EngineError('启动参数必须是字符串', 400);
      const text = raw.replace(/[\r\n]+/g, ' ').trim();
      if (text.length > MAX_ARGS_LENGTH) {
        throw new EngineError(`启动参数太长（最多 ${MAX_ARGS_LENGTH} 个字符）`, 400);
      }
      const args = parseArgString(text);
      assertNoManagedFlags(args);
      if (!text) delete next.comfyArgs;
      else next.comfyArgs = text;
      continue;
    }

    // localModelCtl：本地模型控制台的 modelctl.cmd（必须存在；环境变量优先于它）
    if (key === 'localModelCtl') {
      if (raw === null || raw === undefined || (typeof raw === 'string' && !raw.trim())) {
        delete next.localModelCtl;
        continue;
      }      if (typeof raw !== 'string') throw new EngineError('本地模型控制台路径必须是字符串', 400);
      const absolute = path.resolve(raw.trim());
      let stat: fs.Stats;
      try {
        stat = fs.statSync(absolute);
      } catch {
        throw new EngineError(
          `本地模型控制台不存在：${absolute}`,
          400,
          `请把 localModelCtl 指向控制台的 tools\\modelctl.cmd，或设置环境变量 STARNEST_MODELCTL（默认路径：${DEFAULT_MODELCTL_PATH}）。`,
        );
      }
      if (!stat.isFile()) throw new EngineError(`本地模型控制台不是文件：${absolute}`, 400);
      next.localModelCtl = absolute;
      continue;
    }

    // qwenBaseUrl / swiftBaseUrl：OpenAI 兼容地址（http/https，自动补 /v1、去尾部斜杠）
    if (key === 'qwenBaseUrl' || key === 'swiftBaseUrl') {
      if (raw === null || raw === undefined || (typeof raw === 'string' && !raw.trim())) {
        delete next[key];
        continue;
      }
      next[key] = validateBaseUrl(raw, key);
      continue;
    }

    // comfyDir / comfyPython / blenderPath
    if (raw === null || raw === undefined || (typeof raw === 'string' && !raw.trim())) {
      delete next[key];
      continue;
    }
    if (typeof raw !== 'string') throw new EngineError(`${PATH_LABELS[key]}必须是字符串路径`, 400);
    const absolute = path.resolve(raw.trim());
    validatePathValue(key, absolute);
    next[key] = absolute;
  }

  writeStoredEngineConfig(next);
  return getEngineConfig();
}
