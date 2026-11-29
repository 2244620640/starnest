#!/usr/bin/env python
"""星巢 · Kokoro TTS 合成脚本（被 Node 端 tts.ts 调用）

用法：
  python kokoro-tts.py --model <onnx> --voices <bin> --text "要读的话" --out out.wav \
      [--voice zf_xiaobei] [--speed 1.0] [--lang zh|en]

为什么中文要自己 G2P：kokoro-onnx 0.6.x 的 `create(lang='zh')` 走 phonemizer/espeak，
而 espeak 后端不支持 zh（会抛 "language zh is not supported"）。所以这里用 `misaki[zh]`
先转 IPA 音素，再用 `is_phonemes=True` 交给模型——实测 21 字约 0.95s 出 4.3s 音频。

退出码：0 成功；2 缺依赖；3 合成失败。所有提示写 stderr，结果只打印一行 JSON 到 stdout。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import wave


def fail(code: int, message: str) -> "NoReturn":  # type: ignore[name-defined]
    print(json.dumps({"ok": False, "error": message}, ensure_ascii=False))
    sys.stderr.write(message + "\n")
    raise SystemExit(code)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--voices", required=True)
    parser.add_argument("--text", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--voice", default="zf_xiaobei")
    parser.add_argument("--speed", type=float, default=1.0)
    parser.add_argument("--lang", default="zh")
    args = parser.parse_args()

    started = time.time()
    try:
        import numpy as np
        from kokoro_onnx import Kokoro
    except Exception as err:  # noqa: BLE001
        fail(2, f"缺少 Python 依赖（kokoro-onnx / numpy）：{err}")

    if not os.path.isfile(args.model):
        fail(2, f"找不到 Kokoro 模型：{args.model}（先在「部署与预算」里下载）")
    if not os.path.isfile(args.voices):
        fail(2, f"找不到 Kokoro 音色包：{args.voices}")

    try:
        kokoro = Kokoro(args.model, args.voices)
    except Exception as err:  # noqa: BLE001
        fail(3, f"加载 Kokoro 模型失败：{err}")

    lang = (args.lang or "zh").lower()
    text = args.text.strip()
    if not text:
        fail(2, "文本为空")

    # 音色不存在时回退到同语言第一个
    try:
        voices = list(kokoro.get_voices())
    except Exception:  # noqa: BLE001
        voices = []
    voice = args.voice
    if voices and voice not in voices:
        prefix = "zf" if lang.startswith("zh") else "af"
        cand = [v for v in voices if v.lower().startswith(prefix)] or voices
        voice = cand[0]

    try:
        if lang.startswith("zh"):
            # 中文：misaki 做 G2P → IPA 音素 → is_phonemes
            from misaki import zh as misaki_zh

            g2p = misaki_zh.ZHG2P()
            phonemes, _tokens = g2p(text)
            if not phonemes.strip():
                fail(3, "中文音素转换为空（文本里可能没有可读内容）")
            samples, sample_rate = kokoro.create(
                phonemes, voice=voice, speed=args.speed, is_phonemes=True
            )
        else:
            samples, sample_rate = kokoro.create(
                text, voice=voice, speed=args.speed, lang=lang
            )
    except SystemExit:
        raise
    except Exception as err:  # noqa: BLE001
        fail(3, f"合成失败：{type(err).__name__}: {err}")

    try:
        arr = (np.clip(samples, -1.0, 1.0) * 32767).astype(np.int16)
        os.makedirs(os.path.dirname(os.path.abspath(args.out)) or ".", exist_ok=True)
        with wave.open(args.out, "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(int(sample_rate))
            handle.writeframes(arr.tobytes())
    except Exception as err:  # noqa: BLE001
        fail(3, f"写 WAV 失败：{err}")

    duration_ms = int(round(len(samples) / float(sample_rate) * 1000))
    print(
        json.dumps(
            {
                "ok": True,
                "out": args.out,
                "voice": voice,
                "lang": lang,
                "sampleRate": int(sample_rate),
                "durationMs": duration_ms,
                "elapsedMs": int(round((time.time() - started) * 1000)),
                "bytes": os.path.getsize(args.out),
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
