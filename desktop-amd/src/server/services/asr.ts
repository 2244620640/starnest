import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listProviders } from '../db.ts';
import { PATHS } from '../env.ts';
import { errorMessage, uid } from '../utils.ts';

/**
 * 语音识别（ASR）适配层：给桌宠 / 智能陪伴的「语音输入」用。
 *
 * 为什么不用 Web Speech：Electron 里的 `webkitSpeechRecognition` 依赖浏览器厂商的
 * 语音服务（Chromium 需要 Google API key），桌面版实际调不通，所以这里改成
 * 「渲染层录音 → 后端识别」的链路。
 *
 * 优先级（逐个降级，任一可用即返回）：
 *   1) 本地 whisper.cpp（命令行）—— 完全离线；通过环境变量或常见路径探测；
 *   2) 任意已启用的 OpenAI 兼容厂商的 `/audio/transcriptions`（如本地 Swift/Qwen 网关支持时）；
 *   3) 都没有 → 抛 AsrUnavailableError（HTTP 501 + 中文指引），不做假实现。
 */

export class AsrUnavailableError extends Error {
  readonly hint: string;
  constructor(message: string, hint: string) {
    super(message);
    this.name = 'AsrUnavailableError';
    this.hint = hint;
  }
}

export interface AsrResult {
  text: string;
  /** whisper-local | openai-compatible */
  engine: string;
  /** 实际使用的模型/命令标识 */
  detail: string;
  elapsedMs: number;
}

const WHISPER_CANDIDATES = [
  process.env.STARNEST_WHISPER_CLI ?? '',
  'whisper-cli.exe',
  'whisper.exe',
  'main.exe',
];

const WHISPER_DIRS = [
  process.env.STARNEST_WHISPER_DIR ?? '',
  path.join(os.homedir(), 'whisper'),
  'G:\\whisper',
  'C:\\whisper',
  path.join(process.env.USERPROFILE ?? '', 'whisper'),
  path.join(PATHS.data, 'asr'),
];

const WHISPER_MODEL_CANDIDATES = [
  process.env.STARNEST_WHISPER_MODEL ?? '',
  ...WHISPER_DIRS.filter(Boolean).flatMap((dir) => [
    path.join(dir, 'ggml-base.bin'),
    path.join(dir, 'ggml-small.bin'),
    path.join(dir, 'ggml-base.en.bin'),
  ]),
];

function firstExisting(list: string[]): string | null {
  for (const item of list) {
    if (!item) continue;
    try {
      if (fs.existsSync(item)) return item;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** whisper.cpp 可执行文件（含 PATH 里能找到的情况） */
function resolveWhisperCli(): string | null {
  const direct = firstExisting(WHISPER_CANDIDATES.slice(0, 3));
  if (direct) return direct;
  // 在 PATH 里找
  const pathEnv = process.env.PATH ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of ['whisper-cli.exe', 'whisper.exe', 'main.exe']) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

export interface AsrAvailability {
  available: boolean;
  engine: string | null;
  detail?: string;
  hint?: string;
}

/** 当前可用的 ASR 能力（供前端按钮显示状态，不触发识别） */
export function asrAvailability(): AsrAvailability {
  const cli = resolveWhisperCli();
  const model = firstExisting(WHISPER_MODEL_CANDIDATES);
  if (cli && model) {
    return { available: true, engine: 'whisper-local', detail: `${path.basename(cli)} + ${path.basename(model)}` };
  }
  const openai = listProviders().find(
    (provider) =>
      provider.enabled &&
      provider.kind === 'openai' &&
      Boolean(provider.baseUrl) &&
      Array.isArray(provider.models) &&
      provider.models.length > 0,
  );
  if (openai) {
    return {
      available: true,
      engine: 'openai-compatible',
      detail: openai.id,
      hint: '将尝试调用该厂商的 /audio/transcriptions（不支持时会明确报错）',
    };
  }
  return {
    available: false,
    engine: null,
    hint:
      '未找到本地 whisper.cpp，也没有可用的 OpenAI 兼容厂商。安装方式：下载 whisper.cpp 的 Windows 版，' +
      '把 whisper-cli.exe 与 ggml-base.bin 放到 %USERPROFILE%\\whisper\\（或设置 STARNEST_WHISPER_DIR），然后设置环境变量 ' +
      'STARNEST_WHISPER_CLI 与 STARNEST_WHISPER_MODEL（或直接放到上述路径）。',
  };
}

/** 把任意音频容器写成临时文件（whisper.cpp 需要真实文件；浏览器录的是 webm/ogg） */
function writeTempAudio(buffer: Buffer, mime: string): { file: string; cleanup: () => void } {
  const ext = mime.includes('wav')
    ? '.wav'
    : mime.includes('mp4') || mime.includes('m4a')
      ? '.m4a'
      : mime.includes('ogg')
        ? '.ogg'
        : '.webm';
  const dir = path.join(os.tmpdir(), 'starnest-asr');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${uid('asr')}${ext}`);
  fs.writeFileSync(file, buffer);
  return {
    file,
    cleanup: () => {
      try {
        fs.unlinkSync(file);
      } catch {
        /* ignore */
      }
    },
  };
}

function runCli(cli: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cli, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${errorMessage(err)}` });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

/** whisper.cpp 的 stdout 形如 `[00:00:00.000 --> ...]  文本`，这里取纯文本 */
export function parseWhisperOutput(stdout: string): string {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.replace(/^\[[\d:.\s>-]+\]\s*/, '').trim())
    .filter((line) => line && !/^whisper_|^main:|^system_info|^ggml|^error:/i.test(line))
    .join(' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

async function transcribeWithWhisperLocal(buffer: Buffer, mime: string, lang: string): Promise<AsrResult> {
  const cli = resolveWhisperCli();
  const model = firstExisting(WHISPER_MODEL_CANDIDATES);
  if (!cli || !model) throw new AsrUnavailableError('本地 whisper 未就绪', asrAvailability().hint ?? '');
  const startedAt = Date.now();
  const tmp = writeTempAudio(buffer, mime);
  try {
    // whisper.cpp 新版： whisper-cli -m model -f file -otxt -of out -l zh
    const outBase = tmp.file.replace(/\.[^.]+$/, '-out');
    const args = ['-m', model, '-f', tmp.file, '-l', lang.split('-')[0] || 'zh', '-otxt', '-of', outBase, '-np'];
    const result = await runCli(cli, args, 120_000);
    let text = '';
    const txtFile = `${outBase}.txt`;
    if (fs.existsSync(txtFile)) {
      text = fs.readFileSync(txtFile, 'utf8').trim();
      try {
        fs.unlinkSync(txtFile);
      } catch {
        /* ignore */
      }
    }
    if (!text) text = parseWhisperOutput(result.stdout);
    if (!text) {
      throw new AsrUnavailableError(
        '本地 whisper 没识别出文字',
        `命令退出码 ${result.code}；stderr 片段：${result.stderr.slice(-300) || '（空）'}`,
      );
    }
    return {
      text,
      engine: 'whisper-local',
      detail: `${path.basename(cli)} / ${path.basename(model)}`,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    tmp.cleanup();
  }
}

async function transcribeWithOpenAiCompatible(buffer: Buffer, mime: string, lang: string): Promise<AsrResult> {
  const provider = listProviders().find(
    (item) => item.enabled && item.kind === 'openai' && Boolean(item.baseUrl) && (item.models?.length ?? 0) > 0,
  );
  if (!provider?.baseUrl) throw new AsrUnavailableError('没有可用的 OpenAI 兼容厂商', asrAvailability().hint ?? '');
  const startedAt = Date.now();
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(buffer)], { type: mime || 'audio/webm' }), 'speech.webm');
  const modelId = provider.models[0]?.id ?? 'whisper-1';
  form.append('model', /whisper|asr|transcri/i.test(modelId) ? modelId : 'whisper-1');
  form.append('language', (lang.split('-')[0] || 'zh').toLowerCase());
  const headers: Record<string, string> = {};
  const key = (provider as unknown as { apiKey?: string }).apiKey;
  if (key) headers.authorization = `Bearer ${key}`;
  const base = provider.baseUrl.replace(/\/+$/, '');
  const res = await fetch(`${base}/audio/transcriptions`, { method: 'POST', headers, body: form });
  const raw = await res.text();
  if (!res.ok) {
    throw new AsrUnavailableError(
      `厂商语音接口不可用（HTTP ${res.status}）`,
      `该厂商可能不支持 /audio/transcriptions：${raw.slice(0, 200) || '无返回'}。建议装本地 whisper.cpp。`,
    );
  }
  let text = '';
  try {
    const data = JSON.parse(raw) as { text?: string };
    text = (data.text ?? '').trim();
  } catch {
    text = raw.trim();
  }
  if (!text) throw new AsrUnavailableError('厂商语音接口返回空文本', raw.slice(0, 200));
  return {
    text,
    engine: 'openai-compatible',
    detail: `${provider.id} / ${provider.models[0]?.id ?? 'whisper-1'}`,
    elapsedMs: Date.now() - startedAt,
  };
}

/** 主入口：按优先级识别，全部失败时抛 AsrUnavailableError */
export async function transcribeAudio(
  buffer: Buffer,
  options: { mime?: string; lang?: string } = {},
): Promise<AsrResult> {
  if (!buffer.length) throw new AsrUnavailableError('音频是空的', '请重新录音，或检查麦克风权限');
  if (buffer.length > 25 * 1024 * 1024) {
    throw new AsrUnavailableError('音频太大（>25MB）', '单次语音建议不超过 60 秒');
  }
  const mime = options.mime ?? 'audio/webm';
  const lang = options.lang ?? 'zh-CN';
  const errors: string[] = [];

  if (resolveWhisperCli() && firstExisting(WHISPER_MODEL_CANDIDATES)) {
    try {
      return await transcribeWithWhisperLocal(buffer, mime, lang);
    } catch (err) {
      errors.push(`本地 whisper：${errorMessage(err)}`);
    }
  }
  try {
    return await transcribeWithOpenAiCompatible(buffer, mime, lang);
  } catch (err) {
    errors.push(`厂商接口：${errorMessage(err)}`);
  }

  const availability = asrAvailability();
  throw new AsrUnavailableError(
    '语音识别不可用（没有可用的识别引擎）',
    availability.hint ?? errors.join('；'),
  );
}
