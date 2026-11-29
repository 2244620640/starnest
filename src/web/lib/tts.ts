import { loadLocal, post, saveLocal } from './api.ts';

/**
 * 语音播报 + **打断** + **按句流式播放**（星巢前端统一入口）
 *
 * 三条契约：
 * 1. `speakTts` / `speakStream` 都会**先打断**当前播放（stopTts），再开始新的；
 * 2. `speakStream` 把长文本**按句切分**，边播边合成下一句（预取深度 1），
 *    这样首句出声时间 ≈ 一句的合成时间，而不是整段的合成时间；
 * 3. 用户发新消息 / 开口说话 / 点 ⏹ → `stopTts()` 立即静音、清队列、并通知后端取消。
 *
 * 状态全部放 localStorage（`tts.enabled` / `tts.voice`），刷新后保持。
 */

export interface TtsSpeakOptions {
  voice?: string;
  speed?: number;
  lang?: 'zh' | 'en' | 'en-us' | 'en-gb';
  /** 指定引擎（默认读本地偏好，auto = IndexTTS-2 优先） */
  engine?: TtsEnginePref;
  /** IndexTTS-2 自然语言情感（「开心」「平静地」），其它引擎忽略 */
  emotion?: string | null;
  /** 句子来源标记（'pet' / 'chat' / 'manual'），便于调试 */
  source?: string;
}

export interface TtsSpeakResult {
  engine: 'kokoro' | 'sapi';
  voice: string;
  durationMs: number;
  elapsedMs: number;
  id: string;
}

type Listener = (state: { speaking: boolean; text: string; queueLength?: number }) => void;

const listeners = new Set<Listener>();
let audio: HTMLAudioElement | null = null;
let currentId: string | null = null;
let currentText = '';
let token = 0;
let speaking = false;
let queueLength = 0;

function emit(): void {
  for (const listener of listeners) {
    try {
      listener({ speaking, text: currentText, queueLength });
    } catch {
      /* 忽略订阅者异常 */
    }
  }
}

export function subscribeTts(listener: Listener): () => void {
  listeners.add(listener);
  listener({ speaking, text: currentText, queueLength });
  return () => {
    listeners.delete(listener);
  };
}

export function isTtsEnabled(): boolean {
  return loadLocal<boolean>('tts.enabled', false) === true;
}

export function setTtsEnabled(enabled: boolean): void {
  saveLocal('tts.enabled', enabled);
}

/** 引擎偏好：auto=IndexTTS-2 优先（活人感），kokoro=快，sapi=兜底 */
export type TtsEnginePref = 'auto' | 'indextts' | 'kokoro' | 'sapi';

export function getTtsEngine(): TtsEnginePref {
  const raw = String(loadLocal<string>('tts.engine', 'auto') ?? 'auto');
  return raw === 'indextts' || raw === 'kokoro' || raw === 'sapi' ? raw : 'auto';
}

export function setTtsEngine(engine: TtsEnginePref): void {
  saveLocal('tts.engine', engine);
}

export function getTtsVoice(): string {
  return String(loadLocal('tts.voice', 'zf_xiaobei') ?? 'zf_xiaobei');
}

export function setTtsVoice(voice: string): void {
  saveLocal('tts.voice', voice);
}

/* ------------------------------------------------------------------ 句子切分 */

/**
 * 按中英文标点切句，并合并过短的片段（避免「好。」「嗯。」这种一句一合成）。
 * 代码块/列表会先被压平，太长（>120 字）的句子再按逗号二次切。
 */
export function splitSentences(raw: string, maxLen = 120): string[] {
  const text = String(raw ?? '')
    .replace(/```[\s\S]*?```/g, '（代码略）')
    .replace(/`[^`]*`/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_#>~|]/g, '')
    .replace(/\r/g, '');
  const pieces = text
    .split(/(?<=[。！？!?；;\n])/g)
    .map((item) => item.trim())
    .filter(Boolean);

  const merged: string[] = [];
  let buffer = '';
  for (const piece of pieces) {
    if (!buffer) {
      buffer = piece;
    } else if ((buffer + piece).length <= maxLen) {
      buffer += piece;
    } else {
      merged.push(buffer);
      buffer = piece;
    }
    // 攒够一句（>=12 字）就先收
    if (buffer.length >= 12 && /[。！？!?；;\n]$/.test(buffer)) {
      merged.push(buffer);
      buffer = '';
    }
  }
  if (buffer.trim()) merged.push(buffer.trim());

  // 二次切：仍然过长的按逗号切
  const out: string[] = [];
  for (const sentence of merged) {
    if (sentence.length <= maxLen) {
      out.push(sentence);
      continue;
    }
    let chunk = '';
    for (const part of sentence.split(/(?<=[，,、])/g)) {
      if ((chunk + part).length > maxLen && chunk) {
        out.push(chunk);
        chunk = part;
      } else {
        chunk += part;
      }
    }
    if (chunk.trim()) out.push(chunk.trim());
  }
  return out.filter((item) => item.replace(/[\s。！？!?，,、；;：:]/g, '').length > 0);
}

/* ------------------------------------------------------------------ 播放器 */

function ensureAudio(): HTMLAudioElement {
  if (audio) return audio;
  audio = new Audio();
  audio.preload = 'auto';
  audio.addEventListener('ended', () => {
    speaking = false;
    currentText = '';
    currentId = null;
    emit();
  });
  audio.addEventListener('error', () => {
    speaking = false;
    currentText = '';
    emit();
  });
  // 注意：不要监听 pause —— 切换 src 时浏览器会异步触发 pause，会把刚开始播的新句误标为停止
  return audio;
}

/** 停止播放 + 清队列 + 取消后端未完成的合成（打断） */
export function stopTts(options: { cancelServer?: boolean } = {}): void {
  token += 1;
  const id = currentId;
  if (audio) {
    try {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    } catch {
      /* ignore */
    }
  }
  speaking = false;
  currentText = '';
  currentId = null;
  queueLength = 0;
  emit();
  if (id && options.cancelServer !== false) {
    void post(`/api/tts/cancel`, { id }).catch(() => undefined);
  }
}

/** 合成一句话（不播放），供流式预取用 */
async function synthesizeOnly(text: string, options: TtsSpeakOptions): Promise<{ url: string; id: string; durationMs: number; elapsedMs: number; voice: string; engine: 'kokoro' | 'sapi' }> {
  return post<{ url: string; id: string; durationMs: number; elapsedMs: number; voice: string; engine: 'kokoro' | 'sapi' }>(
    '/api/tts/speak',
    {
      text: text.slice(0, 1200),
      voice: options.voice ?? getTtsVoice(),
      lang: options.lang,
      engine: options.engine === undefined ? getTtsEngine() : options.engine,
      speed: options.speed,
    },
  );
}

/** 播放一个已经合成好的 URL，直到播完或被打断 */
function playUrl(url: string, myToken: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const player = ensureAudio();
    const onEnd = () => {
      cleanup();
      resolve();
    };
    const onErr = () => {
      cleanup();
      reject(new Error('音频播放失败'));
    };
    const cleanup = () => {
      player.removeEventListener('ended', onEnd);
      player.removeEventListener('error', onErr);
    };
    player.addEventListener('ended', onEnd);
    player.addEventListener('error', onErr);
    player.src = url;
    // 静默模式（自动验收/自动化）：把音量压掉，仍走状态机
  if ((window as unknown as { __STARNEST_MUTED__?: boolean }).__STARNEST_MUTED__ === true) {
    player.muted = true;
    player.volume = 0;
  }
  void player.play().catch((err: unknown) => {
      cleanup();
      reject(err instanceof Error ? err : new Error('播放失败'));
    });
    // 被打断：轮询 token
    const timer = window.setInterval(() => {
      if (myToken !== token) {
        window.clearInterval(timer);
        cleanup();
        resolve();
      }
    }, 150);
    player.addEventListener('ended', () => window.clearInterval(timer), { once: true });
  });
}

/**
 * 朗读一句话（会先打断上一句）。
 * 返回 Promise：成功播放时 resolved；被新的一句打断时 rejected('interrupted')。
 */
export async function speakTts(text: string, options: TtsSpeakOptions = {}): Promise<TtsSpeakResult> {
  const clean = String(text ?? '').trim();
  if (!clean) throw new Error('没有可朗读的文本');
  stopTts();
  const myToken = token;

  const res = await synthesizeOnly(clean, options);
  if (myToken !== token) {
    void post('/api/tts/cancel', { id: res.id }).catch(() => undefined);
    throw new Error('interrupted');
  }

  currentId = res.id;
  currentText = clean;
  speaking = true;
  queueLength = 1;
  emit();

  await playUrl(res.url, myToken);
  if (myToken === token) {
    speaking = false;
    currentText = '';
    queueLength = 0;
    emit();
  }
  return { engine: res.engine, voice: res.voice, durationMs: res.durationMs, elapsedMs: res.elapsedMs, id: res.id };
}

/**
 * **按句流式朗读**：长文本切句 → 播第 1 句的同时合成第 2 句 → 依此类推。
 * 首句出声时间 ≈ 一句的合成时间（实测常驻 sidecar 下 ~0.5s）。
 */
export async function speakStream(rawText: string, options: TtsSpeakOptions = {}): Promise<{ sentences: number }> {
  const sentences = splitSentences(rawText);
  if (!sentences.length) throw new Error('没有可朗读的文本');
  if (sentences.length === 1) {
    await speakTts(sentences[0], options);
    return { sentences: 1 };
  }

  stopTts();
  const myToken = token;
  queueLength = sentences.length;
  currentText = sentences[0];
  emit();

  const started = Date.now();
  try {
    // 预取第 0 句
    let next = synthesizeOnly(sentences[0], options);
    for (let index = 0; index < sentences.length; index += 1) {
      if (myToken !== token) break;
      const current = await next;
      if (myToken !== token) {
        void post('/api/tts/cancel', { id: current.id }).catch(() => undefined);
        break;
      }
      // 立刻开始合成下一句（与播放并行）
      const following = index + 1 < sentences.length ? synthesizeOnly(sentences[index + 1], options) : null;

      currentId = current.id;
      currentText = sentences[index];
      speaking = true;
      queueLength = sentences.length - index;
      emit();

      await playUrl(current.url, myToken);
      if (myToken !== token) break;
      next = following ?? Promise.reject(new Error('done'));
    }
  } finally {
    if (myToken === token) {
      speaking = false;
      currentText = '';
      currentId = null;
      queueLength = 0;
      emit();
    }
    void started;
  }
  return { sentences: sentences.length };
}

/** 给「打断」用：把 Markdown 回复变成可朗读纯文本 */
export function speechTextOf(markdown: string, max = 320): string {
  return splitSentences(markdown)
    .join(' ')
    .slice(0, max)
    .trim();
}

/* ------------------------------------------------------------------ 音量包络（给皮套口型用） */

interface AnalyserBundle {
  ctx: AudioContext;
  analyser: AnalyserNode;
  data: Uint8Array<ArrayBuffer>;
}

let analyserBundle: AnalyserBundle | null = null;

/**
 * 给当前音频元素挂一个 AnalyserNode，返回实时音量（0–1，RMS）。
 * - 首次调用会创建 AudioContext（浏览器要求用户手势后才能 resume，失败时返回 0，不抛错）
 * - MediaElementSource 必须连到 destination，否则会把声音"吃掉"
 */
export function getTtsLevel(): number {
  if (!audio) return 0;
  try {
    if (!analyserBundle) {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return 0;
      const ctx = new Ctor();
      const source = ctx.createMediaElementSource(audio);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.6;
      source.connect(analyser);
      analyser.connect(ctx.destination);
      analyserBundle = { ctx, analyser, data: new Uint8Array(analyser.fftSize) };
    }
    if (analyserBundle.ctx.state === 'suspended') void analyserBundle.ctx.resume();
    const { analyser, data } = analyserBundle;
    analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i += 1) {
      const v = (data[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / data.length);
    // 放大到 0–1（语音 RMS 通常 0.05–0.3）
    return Math.min(1, rms * 4);
  } catch {
    return 0;
  }
}

/** 当前是否正在播放（供口型判断） */
export function isTtsSpeaking(): boolean {
  return speaking;
}
