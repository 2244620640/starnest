import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APP_ROOT, PATHS, RESOURCES_DIR, resolveResource } from '../env.ts';
import { errorMessage, now, uid } from '../utils.ts';
import { modelRoot } from './deploy.ts';
import { indexttsSidecar, kokoroSidecar, sidecarState, wavDurationMs } from './ttsSidecar.ts';
import { isGameModeActive } from './gameMode.ts';

/**
 * 语音合成（TTS）
 *
 * 三个引擎，按「活人感 / 速度」取舍：
 *   1) **IndexTTS-2**（B站开源，零样本克隆 + 情感控制 + 时长控制）—— 最像真人，
 *      显存约 6GB、RTF≈1.0，模型在 AMD R9700（ROCm）上实测可用；
 *   2) **Kokoro**（82M ONNX，中文走 misaki G2P）—— RTF≈0.22，快但机器味重；
 *   3) **Windows SAPI**（System.Speech）—— 零依赖兜底。
 *
 * 三种都是常驻 sidecar（模型只加载一次）；「打断」由前端播放器负责，
 * 服务端提供 `cancelSynthesis` 清理半成品。
 */

export class TtsUnavailableError extends Error {
  readonly hint: string;
  constructor(message: string, hint: string) {
    super(message);
    this.name = 'TtsUnavailableError';
    this.hint = hint;
  }
}

export type TtsEngineId = 'indextts' | 'kokoro' | 'sapi';

export interface TtsResult {
  url: string;
  engine: TtsEngineId;
  voice: string;
  lang: string;
  durationMs: number;
  elapsedMs: number;
  bytes: number;
  id: string;
  text: string;
}

export interface TtsVoice {
  id: string;
  label: string;
  lang: string;
  engine: TtsEngineId;
  gender?: string;
  /** 参考音频路径（IndexTTS-2 用真人样本克隆） */
  reference?: string;
}

export interface TtsStatus {
  available: boolean;
  /** 默认引擎 */
  engine: TtsEngineId | null;
  engines: Array<{
    id: TtsEngineId;
    available: boolean;
    ready: boolean;
    label: string;
    note?: string;
    device?: string;
    vramGb?: number;
  }>;
  python: string | null;
  modelPath: string | null;
  voicesPath: string | null;
  /** IndexTTS-2 模型目录 */
  indexttsModelDir?: string | null;
  /** 参考音频目录 */
  voicesDir: string;
  voices: TtsVoice[];
  sapiVoices: string[];
  sidecarReady: boolean;
  hint?: string;
  /** 静默模式（STARNEST_MUTE/STARNEST_HIDDEN）：前端不应自动播放 */
  muted?: boolean;
  /** 是否处于游戏模式（打游戏时降载） */
  gameMode?: boolean;
  /** 游戏模式建议引擎（kokoro）；非游戏为 null */
  preferredEngine?: 'kokoro' | null;
}

/** IndexTTS-2 用：data/tts-venv（桥接 ComfyUI 的 ROCm torch） */
const INDEXTTS_PYTHON_CANDIDATES = [
  process.env.STARNEST_INDEXTTS_PYTHON ?? '',
  process.env.STARNEST_TTS_PYTHON ?? '',
  path.join(PATHS.data, 'tts-venv', 'Scripts', 'python.exe'),
];

/** 探测 PATH 里的 python 是否装了 kokoro_onnx（用于自动挑选解释器） */
function pythonHasKokoro(candidate: string): boolean {
  try {
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
    execFileSync(candidate, ['-c', 'import kokoro_onnx'], { windowsHide: true, timeout: 15_000, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Kokoro 用：装了 kokoro-onnx + misaki 的 python（默认与 IndexTTS 共用 data/tts-venv） */
const KOKORO_PYTHON_CANDIDATES = [
  process.env.STARNEST_KOKORO_PYTHON ?? '',
  process.env.STARNEST_PYTHON ?? '',
  path.join(PATHS.data, 'tts-venv', 'Scripts', 'python.exe'),
  path.join(os.homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
  path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python311', 'python.exe'),
];

const TTS_DIR = path.join(PATHS.data, 'tts');
const SCRIPTS = path.join(RESOURCES_DIR, 'scripts');
const VOICES_DIR =
  process.env.STARNEST_TTS_VOICES_DIR ?? resolveResource('assets', 'tts-voices');

/** 正在合成的一次性任务（保留：一次性 kokoro 兜底会用到） */
const RUNNING = new Map<string, import('node:child_process').ChildProcess>();

function modelsDir(): string {
  return path.join(modelRoot(), 'tts');
}

function kokoroModel(): string {
  return process.env.STARNEST_KOKORO_MODEL ?? path.join(modelsDir(), 'kokoro-v1.0.onnx');
}

function kokoroVoices(): string {
  return process.env.STARNEST_KOKORO_VOICES ?? path.join(modelsDir(), 'voices-v1.0.bin');
}

function indexttsRoot(): string {
  return process.env.STARNEST_INDEXTTS_ROOT ?? path.join(PATHS.data, 'tts-engine', 'index-tts-main');
}

function indexttsModelDir(): string {
  return process.env.STARNEST_INDEXTTS_MODEL ?? path.join(PATHS.data, 'tts-engine', 'checkpoints_2');
}

function findFrom(candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (candidate.includes(path.sep) && !fs.existsSync(candidate)) continue;
      return candidate;
    } catch {
      /* ignore */
    }
  }
  // 兜底：PATH 里的 python
  for (const candidate of ['python.exe', 'python']) {
    try {
      return candidate;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function findKokoroPython(): string | null {
  return findFrom(KOKORO_PYTHON_CANDIDATES);
}

function findIndexttsPython(): string | null {
  return findFrom(INDEXTTS_PYTHON_CANDIDATES);
}

function fileExists(file: string): boolean {
  try {
    return fs.existsSync(file);
  } catch {
    return false;
  }
}

function kokoroReady(): { ok: boolean; python: string | null; reason?: string } {
  const python = findKokoroPython();
  if (!python) return { ok: false, python: null, reason: '找不到 Python（可用 STARNEST_TTS_PYTHON 指定）' };
  if (!fileExists(resolveResource('scripts', 'kokoro-sidecar.py'))) {
    return { ok: false, python, reason: '缺少 scripts/kokoro-sidecar.py' };
  }
  if (!fileExists(kokoroModel())) {
    return { ok: false, python, reason: `缺少 Kokoro 模型：${kokoroModel()}（在「部署与预算」下载）` };
  }
  if (!fileExists(kokoroVoices())) {
    return { ok: false, python, reason: `缺少 Kokoro 音色包：${kokoroVoices()}（在「部署与预算」下载）` };
  }
  return { ok: true, python };
}

function indexttsReady(): { ok: boolean; python: string | null; reason?: string } {
  const python = findIndexttsPython();
  if (!python) return { ok: false, python: null, reason: '找不到 Python' };
  if (!fileExists(resolveResource('scripts', 'indextts-sidecar.py'))) {
    return { ok: false, python, reason: '缺少 scripts/indextts-sidecar.py' };
  }
  if (!fileExists(path.join(indexttsRoot(), 'indextts', 'infer_v2.py'))) {
    return { ok: false, python, reason: `缺少 IndexTTS 仓库：${indexttsRoot()}` };
  }
  for (const name of ['config.yaml', 'gpt.pth', 's2mel.pth']) {
    if (!fileExists(path.join(indexttsModelDir(), name))) {
      return { ok: false, python, reason: `缺少 IndexTTS-2 权重：${path.join(indexttsModelDir(), name)}` };
    }
  }
  return { ok: true, python };
}

/** 参考音频（IndexTTS-2 的音色 = 一段真人样本） */
export function listReferenceVoices(): Array<{ file: string; label: string; lang: string }> {
  try {
    if (!fs.existsSync(VOICES_DIR)) return [];
    return fs
      .readdirSync(VOICES_DIR)
      .filter((name) => /\.(wav|mp3|flac)$/i.test(name))
      .sort()
      .map((name) => {
        const stem = name.replace(/\.[^.]+$/, '');
        return {
          file: path.join(VOICES_DIR, name),
          label: stem.replace(/^ref-/, '').replace(/-/g, ' '),
          lang: /zh|cn|chinese|huihui/i.test(stem) ? 'zh' : 'en',
        };
      });
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ SAPI 兜底 */

let sapiCache: { voices: string[]; at: number } | null = null;

export async function listSapiVoices(): Promise<string[]> {
  if (sapiCache && now() - sapiCache.at < 60_000) return sapiCache.voices;
  const ps = [
    'Add-Type -AssemblyName System.Speech;',
    '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
    '$s.GetInstalledVoices() | ForEach-Object { $_.VoiceInfo.Name + "|" + $_.VoiceInfo.Culture };',
    '$s.Dispose();',
  ].join(' ');
  const { spawn } = await import('node:child_process');
  const voices = await new Promise<string[]>((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
    let out = '';
    child.stdout?.on('data', (chunk) => {
      out += String(chunk);
    });
    child.once('error', () => resolve([]));
    child.once('close', () => {
      resolve(out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
    });
  });
  sapiCache = { voices, at: now() };
  return voices;
}

async function synthesizeSapi(text: string, outFile: string): Promise<{ durationMs: number }> {
  const voices = await listSapiVoices();
  const zh = voices.find((voice) => /zh-CN|Huihui/i.test(voice));
  const pick = zh ?? voices[0];
  if (!pick) throw new TtsUnavailableError('系统没有可用的语音合成音色', '在 Windows 设置里安装中文语音包');
  const voiceName = pick.split('|')[0];
  const escaped = voiceName.replace(/'/g, "''");
  const ps = [
    'Add-Type -AssemblyName System.Speech;',
    '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
    `$s.SelectVoice('${escaped}');`,
    `$s.SetOutputToWaveFile('${outFile.replace(/'/g, "''")}');`,
    '$s.Speak([Console]::In.ReadToEnd());',
    '$s.Dispose();',
  ].join(' ');
  const { spawn } = await import('node:child_process');
  const result = await new Promise<{ ok: boolean; err: string }>((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let err = '';
    child.stderr?.on('data', (chunk) => {
      err += String(chunk);
    });
    child.once('error', (e) => resolve({ ok: false, err: errorMessage(e) }));
    child.once('close', (code) => resolve({ ok: code === 0, err }));
    try {
      child.stdin?.end(text, 'utf8');
    } catch {
      /* ignore */
    }
  });
  if (!result.ok) throw new TtsUnavailableError('SAPI 合成失败', result.err.slice(0, 300) || '未知错误');
  return { durationMs: wavDurationMs(outFile) };
}

/* ------------------------------------------------------------------ 静默模式 */

/**
 * 静默模式（自动验收/自动化脚本用）：`STARNEST_MUTE=1` 或 `STARNEST_HIDDEN=1`。
 * 作用：TTS 状态里标记 muted，前端据此不自动播放；SAPI 本身只合成 wav（不朗读），无需额外处理。
 */
export function isTtsMuted(): boolean {
  return process.env.STARNEST_MUTE === '1' || process.env.STARNEST_HIDDEN === '1';
}

/* ------------------------------------------------------------------ 状态 */

export async function ttsStatus(): Promise<TtsStatus> {
  const kokoro = kokoroReady();
  const indextts = indexttsReady();
  const sapiVoices = await listSapiVoices();
  const refVoices = listReferenceVoices();
  const state = sidecarState();

  const voices: TtsVoice[] = [];
  if (indextts.ok) {
    for (const item of refVoices) {
      voices.push({
        id: `ref:${path.basename(item.file)}`,
        label: `${item.label}（真人样本）`,
        lang: item.lang,
        engine: 'indextts',
        reference: item.file,
      });
    }
  }
  if (kokoro.ok) {
    for (const [id, label] of [
      ['zf_xiaobei', '小北（女·中文·快）'],
      ['zf_xiaoni', '小妮（女·中文·快）'],
      ['zf_xiaoxiao', '小小（女·中文·快）'],
      ['zf_xiaoyi', '小艺（女·中文·快）'],
      ['zm_yunxi', '云希（男·中文·快）'],
      ['zm_yunjian', '云健（男·中文·快）'],
      ['af_sarah', 'Sarah（女·英文·快）'],
      ['am_adam', 'Adam（男·英文·快）'],
    ] as const) {
      voices.push({ id, label, lang: id.startsWith('z') ? 'zh' : 'en', engine: 'kokoro' });
    }
  }
  for (const item of sapiVoices) {
    const [name, culture] = item.split('|');
    voices.push({
      id: `sapi:${name}`,
      label: `${name}（系统音色）`,
      lang: /zh/i.test(culture ?? '') ? 'zh' : 'en',
      engine: 'sapi',
    });
  }

  const engine: TtsEngineId | null = indextts.ok ? 'indextts' : kokoro.ok ? 'kokoro' : sapiVoices.length ? 'sapi' : null;
  const engines: TtsStatus['engines'] = [
    {
      id: 'indextts',
      available: indextts.ok,
      ready: state.indextts,
      label: 'IndexTTS-2（B站 · 活人感）',
      note: indextts.ok ? '零样本克隆 + 情感控制；显存约 6GB，RTF≈1.0' : indextts.reason,
      device: 'CUDA / ROCm / CPU 自适应',
    },
    {
      id: 'kokoro',
      available: kokoro.ok,
      ready: state.kokoro,
      label: 'Kokoro（轻快）',
      note: kokoro.ok ? 'RTF≈0.22，适合长文本快速播报' : kokoro.reason,
    },
    {
      id: 'sapi',
      available: sapiVoices.length > 0,
      ready: true,
      label: '系统 SAPI（兜底）',
      note: '零依赖，音质一般',
    },
  ];

  const gameModeActive = await isGameModeActive();
  return {
    available: Boolean(engine),
    engine,
    engines,
    python: indextts.python ?? kokoro.python,
    modelPath: fileExists(kokoroModel()) ? kokoroModel() : null,
    voicesPath: fileExists(kokoroVoices()) ? kokoroVoices() : null,
    indexttsModelDir: indextts.ok ? indexttsModelDir() : null,
    voicesDir: VOICES_DIR,
    voices,
    sapiVoices,
    sidecarReady: state.indextts || state.kokoro,
    hint: engine
      ? undefined
      : `没有可用的语音引擎：${[indextts.reason, kokoro.reason].filter(Boolean).join('；')}`,
    muted: isTtsMuted(),
    gameMode: gameModeActive,
    preferredEngine: gameModeActive ? 'kokoro' : null,
  };
}

/* ------------------------------------------------------------------ 合成 */

function cleanText(raw: string, max = 600): string {
  return raw
    .replace(/```[\s\S]*?```/g, '')
    .replace(/[#*_>`]/g, '')
    .replace(/\([^)]{0,40}\)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export interface SynthesizeOptions {
  voice?: string;
  speed?: number;
  lang?: string;
  id?: string;
  /** auto = IndexTTS-2 优先（活人感） */
  engine?: 'auto' | TtsEngineId;
  /** IndexTTS-2 的自然语言情感描述，如「开心」「平静地」 */
  emotion?: string | null;
  emotionAlpha?: number;
}

async function synthIndextts(
  text: string,
  outFile: string,
  id: string,
  options: SynthesizeOptions,
  python: string,
): Promise<TtsResult> {
  const started = now();
  const refVoices = listReferenceVoices();
  const wanted = options.voice ?? '';
  let voiceFile = refVoices[0]?.file ?? '';
  if (wanted) {
    const match = refVoices.find(
      (item) =>
        item.file === wanted ||
        path.basename(item.file) === wanted ||
        `ref:${path.basename(item.file)}` === wanted,
    );
    if (match) voiceFile = match.file;
  }
  if (!voiceFile) {
    throw new TtsUnavailableError('没有可用的真人参考音频', `把一段 5–15 秒的人声 wav 放进 ${VOICES_DIR}`);
  }

  await indexttsSidecar.ensure(python, {
    STARNEST_INDEXTTS_ROOT: indexttsRoot(),
    STARNEST_INDEXTTS_MODEL: indexttsModelDir(),
    STARNEST_TTS_VOICES_DIR: VOICES_DIR,
    STARNEST_INDEXTTS_FP16: process.env.STARNEST_INDEXTTS_FP16 ?? '1',
  });
  const runSynth = (emotion: string | null) =>
    indexttsSidecar.synth({
      id,
      text,
      out: outFile,
      voice: voiceFile,
      emotion,
      emotionAlpha: options.emotionAlpha ?? 1.0,
    });

  let result: Awaited<ReturnType<typeof indexttsSidecar.synth>>;
  const retryWithoutEmotion = Boolean(options.emotion);
  try {
    result = await runSynth(options.emotion ?? null);
  } catch (err) {
    if (!retryWithoutEmotion) throw err;
    // ROCm 上情感分支偶发 hipErrorInvalidKernelFile：退回普通合成，保证能出声
    console.warn('[tts] 情感合成失败，退回无情感重试：', errorMessage(err).slice(0, 160));
    await indexttsSidecar.ensure(python, {
      STARNEST_INDEXTTS_ROOT: indexttsRoot(),
      STARNEST_INDEXTTS_MODEL: indexttsModelDir(),
      STARNEST_TTS_VOICES_DIR: VOICES_DIR,
      STARNEST_INDEXTTS_FP16: process.env.STARNEST_INDEXTTS_FP16 ?? '1',
    });
    result = await runSynth(null);
  }
  if (!fs.existsSync(outFile)) throw new TtsUnavailableError('IndexTTS-2 没有产出音频', '检查服务端日志');
  return {
    url: `/api/tts/audio/${id}.wav`,
    engine: 'indextts',
    voice: path.basename(voiceFile),
    lang: options.lang ?? 'zh',
    durationMs: result.durationMs || wavDurationMs(outFile),
    elapsedMs: now() - started,
    bytes: fs.statSync(outFile).size,
    id,
    text,
  };
}

async function synthKokoro(
  text: string,
  outFile: string,
  id: string,
  options: SynthesizeOptions,
  python: string,
): Promise<TtsResult> {
  const started = now();
  const voice = (options.voice ?? 'zf_xiaobei').replace(/^sapi:/, '').replace(/^ref:/, '');
  const lang = options.lang ?? (voice.startsWith('z') ? 'zh' : 'en');
  await kokoroSidecar.ensure(python, {
    STARNEST_KOKORO_MODEL: kokoroModel(),
    STARNEST_KOKORO_VOICES: kokoroVoices(),
  });
  const result = await kokoroSidecar.synth({
    id,
    text,
    out: outFile,
    voice,
    speed: options.speed ?? 1.0,
    lang,
  });
  if (!fs.existsSync(outFile)) throw new TtsUnavailableError('Kokoro 没有产出音频', '检查服务端日志');
  return {
    url: `/api/tts/audio/${id}.wav`,
    engine: 'kokoro',
    voice: result.voice || voice,
    lang: result.lang || lang,
    durationMs: result.durationMs || wavDurationMs(outFile),
    elapsedMs: now() - started,
    bytes: fs.statSync(outFile).size,
    id,
    text,
  };
}

export async function synthesize(rawText: string, options: SynthesizeOptions = {}): Promise<TtsResult> {
  const text = cleanText(rawText);
  if (!text) throw new TtsUnavailableError('没有可朗读的文本', '先让助手回复一句再点朗读');
  fs.mkdirSync(TTS_DIR, { recursive: true });
  const id = options.id?.trim() || uid('tts');
  const outFile = path.join(TTS_DIR, `${id}.wav`);
  const indextts = indexttsReady();
  const kokoro = kokoroReady();

  const wanted = options.engine ?? 'auto';
  const order: TtsEngineId[] =
    wanted === 'auto'
      ? [
          ...(indextts.ok ? (['indextts'] as TtsEngineId[]) : []),
          ...(kokoro.ok ? (['kokoro'] as TtsEngineId[]) : []),
          'sapi',
        ]
      : [wanted];

  const errors: string[] = [];
  const indexttsPython = indextts.python;
  const kokoroPython = kokoro.python;
  for (const engine of order) {
    try {
      if (engine === 'indextts') {
        if (!indextts.ok || !indexttsPython) {
          errors.push(`IndexTTS-2 不可用：${indextts.reason ?? '未知原因'}`);
          continue;
        }
        return await synthIndextts(text, outFile, id, options, indexttsPython);
      }
      if (engine === 'kokoro') {
        if (!kokoro.ok || !kokoroPython) {
          errors.push(`Kokoro 不可用：${kokoro.reason ?? '未知原因'}`);
          continue;
        }
        return await synthKokoro(text, outFile, id, options, kokoroPython);
      }
      const sapi = await synthesizeSapi(text, outFile);
      return {
        url: `/api/tts/audio/${id}.wav`,
        engine: 'sapi',
        voice: 'system',
        lang: 'zh',
        durationMs: sapi.durationMs,
        elapsedMs: 0,
        bytes: fs.existsSync(outFile) ? fs.statSync(outFile).size : 0,
        id,
        text,
      };
    } catch (err) {
      errors.push(`${engine}：${errorMessage(err)}`);
    }
  }

  throw new TtsUnavailableError('语音合成失败（所有引擎都不可用）', errors.join('；').slice(0, 500));
}

/** 卸载常驻语音引擎（释放显存/内存；下次合成会自动重启） */
export function unloadTtsEngines(): { kokoro: boolean; indextts: boolean } {
  const had = sidecarState();
  try {
    kokoroSidecar.stop();
  } catch {
    /* ignore */
  }
  try {
    indexttsSidecar.stop();
  } catch {
    /* ignore */
  }
  return { kokoro: had.kokoro, indextts: had.indextts };
}

/** 打断：杀掉一次性的合成进程（常驻 sidecar 由前端 stop 控制，不在这里杀） */
export function cancelSynthesis(id: string): boolean {
  const child = RUNNING.get(id);
  if (child) {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    RUNNING.delete(id);
  }
  try {
    const file = path.join(TTS_DIR, `${id}.wav`);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {
    /* ignore */
  }
  return Boolean(child);
}

/** 清理旧音频（默认保留最近 40 个） */
export function pruneTtsFiles(keep = 40): number {
  try {
    const files = fs
      .readdirSync(TTS_DIR)
      .filter((name) => name.endsWith('.wav'))
      .map((name) => ({ name, at: fs.statSync(path.join(TTS_DIR, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    let removed = 0;
    for (const file of files.slice(keep)) {
      try {
        fs.unlinkSync(path.join(TTS_DIR, file.name));
        removed += 1;
      } catch {
        /* ignore */
      }
    }
    return removed;
  } catch {
    return 0;
  }
}

export function ttsAudioPath(id: string): string | null {
  if (!/^[\w-]{1,80}$/.test(id)) return null;
  const file = path.join(TTS_DIR, `${id}.wav`);
  return fs.existsSync(file) ? file : null;
}
