import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * 语音输入按钮：直接用浏览器原生语音识别（Web Speech API），零依赖、零密钥。
 *
 * 隐私提示（如实告知）：Web Speech 由浏览器厂商的语音服务处理音频——Edge 走微软、
 * Chrome 走谷歌；星巢自身不额外保存或上传录音，但语音内容会经过浏览器厂商的识别服务。
 * 若要完全离线的本地识别，需另接 Whisper 本地引擎（后续轮次）。
 * 浏览器不支持时按钮降级为禁用并给出明确提示，不做假实现。
 */

type SpeechRecognitionLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
};

type SpeechRecognitionEventLike = {
  resultIndex: number;
  results: ArrayLike<{ 0: { transcript: string }; isFinal: boolean }>;
};

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export interface VoiceInputButtonProps {
  /** 识别到的最终文本（已去首尾空格） */
  onText: (text: string) => void;
  /** 中间结果，用于实时预览 */
  onInterim?: (text: string) => void;
  disabled?: boolean;
  /** 开始收音时回调（用于打断正在播放的 TTS） */
  onStart?: () => void;
  /** 语言，默认中文 */
  lang?: string;
  className?: string;
}

export function VoiceInputButton({
  onText,
  onInterim,
  onStart,
  disabled,
  lang = 'zh-CN',
  className = '',
}: VoiceInputButtonProps) {
  const [supported] = useState(() => getRecognitionCtor() !== null);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState('');
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const finalRef = useRef('');

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.abort();
      } catch {
        /* 忽略 */
      }
    };
  }, []);

  const stop = useCallback(() => {
    try {
      recognitionRef.current?.stop();
    } catch {
      /* 忽略 */
    }
    setListening(false);
  }, []);

  const start = useCallback(() => {
    const Ctor = getRecognitionCtor();
    if (!Ctor) {
      setError('当前浏览器不支持语音识别，请用 Edge / Chrome');
      return;
    }
    if (listening) {
      stop();
      return;
    }
    setError('');
    finalRef.current = '';
    const recognition = new Ctor();
    recognition.lang = lang;
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => setListening(true);
    recognition.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const item = event.results[i];
        const text = item[0]?.transcript ?? '';
        if (item.isFinal) finalRef.current += text;
        else interim += text;
      }
      if (interim) onInterim?.(interim);
    };
    recognition.onerror = (event) => {
      const code = event.error ?? '';
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        setError('麦克风权限被拒绝，请在浏览器地址栏允许麦克风');
      } else if (code === 'no-speech') {
        setError('没听到声音，再说一次试试');
      } else if (code !== 'aborted') {
        setError(`语音识别出错：${code}`);
      }
      setListening(false);
    };
    recognition.onend = () => {
      setListening(false);
      const text = finalRef.current.trim();
      finalRef.current = '';
      if (text) onText(text);
      onInterim?.('');
    };

    recognitionRef.current = recognition;
    try {
      onStart?.();
      recognition.start();
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法启动语音识别');
      setListening(false);
    }
  }, [lang, listening, onInterim, onStart, onText, stop]);

  return (
    <span className={`voice-input ${className}`.trim()}>
      <button
        type="button"
        className={`btn btn-ghost btn-sm voice-input-btn ${listening ? 'listening' : ''}`.trim()}
        onClick={start}
        disabled={disabled || !supported}
        aria-pressed={listening}
        title={
          supported
            ? listening
              ? '正在听，点一下结束'
              : '语音输入（浏览器原生识别 · 音频经 Edge/Chrome 语音服务处理）'
            : '当前浏览器不支持语音识别'
        }
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3Z"
            stroke="currentColor"
            strokeWidth="1.8"
          />
          <path d="M5 11a7 7 0 0 0 14 0" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          <path d="M12 18v3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
        {listening ? '收音中' : '语音'}
      </button>
      {error ? <span className="voice-input-error tiny">{error}</span> : null}
    </span>
  );
}