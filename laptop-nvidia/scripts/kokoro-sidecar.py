#!/usr/bin/env python
"""星巢 · Kokoro TTS 常驻 sidecar

为什么要常驻：一次性 `python kokoro-tts.py` 每次都要重新 import onnxruntime + 加载 310MB 模型
（约 0.3–0.6s）。常驻后模型只加载一次，之后每句只需 G2P + 推理。

协议（和 independentInput 的 sidecar 同款）：
  - stdin 每行一个 JSON 请求：{"id":"...","cmd":"synth","text":"...","out":"...","voice":"...",
    "speed":1.0,"lang":"zh"}
  - stdout 每行一个 JSON 响应：{"id":"...","ok":true,"durationMs":..,"elapsedMs":..,"voice":"..",
    "sampleRate":24000,"bytes":..} 或 {"id":"...","ok":false,"error":".."}
  - 启动先输出一行 {"event":"ready","voices":[...]},若依赖/模型缺失输出 {"event":"error",...} 后退出
  - {"cmd":"ping"} / {"cmd":"shutdown"}
  - 所有日志走 stderr（不污染协议流）

退出码：0 正常；2 依赖/模型缺失。
"""
from __future__ import annotations

import json
import os
import sys
import time
import wave

# 协议要求 stdout 只输出 JSON 行
_stdout = sys.stdout
sys.stdout = sys.stderr  # 把意外 print 全部赶到 stderr


def emit(payload: dict) -> None:
    _stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    _stdout.flush()


def main() -> int:
    model = os.environ.get("STARNEST_KOKORO_MODEL", "")
    voices_path = os.environ.get("STARNEST_KOKORO_VOICES", "")
    if not model or not voices_path:
        emit({"event": "error", "error": "缺少 STARNEST_KOKORO_MODEL / STARNEST_KOKORO_VOICES"})
        return 2
    if not os.path.isfile(model):
        emit({"event": "error", "error": f"模型不存在：{model}"})
        return 2
    if not os.path.isfile(voices_path):
        emit({"event": "error", "error": f"音色包不存在：{voices_path}"})
        return 2

    t0 = time.time()
    try:
        import numpy as np
        from kokoro_onnx import Kokoro
    except Exception as err:  # noqa: BLE001
        emit({"event": "error", "error": f"缺少依赖：{err}"})
        return 2
    try:
        kokoro = Kokoro(model, voices_path)
    except Exception as err:  # noqa: BLE001
        emit({"event": "error", "error": f"加载失败：{err}"})
        return 2

    # misaki 中文 G2P（懒加载，第一次中文请求时初始化 ~0.2s）
    zh_g2p = None
    voices = []
    try:
        voices = list(kokoro.get_voices())
    except Exception:  # noqa: BLE001
        voices = []

    emit({"event": "ready", "loadMs": int((time.time() - t0) * 1000), "voices": voices})

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:  # noqa: BLE001
            emit({"id": None, "ok": False, "error": "请求不是合法 JSON"})
            continue

        cmd = req.get("cmd") or "synth"
        rid = req.get("id")
        if cmd == "ping":
            emit({"id": rid, "ok": True, "pong": True})
            continue
        if cmd == "shutdown":
            emit({"id": rid, "ok": True})
            return 0
        if cmd != "synth":
            emit({"id": rid, "ok": False, "error": f"未知 cmd：{cmd}"})
            continue

        text = str(req.get("text") or "").strip()
        out = str(req.get("out") or "").strip()
        voice = str(req.get("voice") or "zf_xiaobei")
        lang = str(req.get("lang") or ("zh" if voice.startswith("z") else "en")).lower()
        speed = float(req.get("speed") or 1.0)
        if not text or not out:
            emit({"id": rid, "ok": False, "error": "text / out 不能为空"})
            continue

        started = time.time()
        try:
            if voices and voice not in voices:
                prefix = "zf" if lang.startswith("zh") else "af"
                cand = [v for v in voices if v.lower().startswith(prefix)] or voices
                voice = cand[0]

            if lang.startswith("zh"):
                if zh_g2p is None:
                    from misaki import zh as misaki_zh

                    zh_g2p = misaki_zh.ZHG2P()
                phonemes, _tokens = zh_g2p(text)
                if not phonemes.strip():
                    emit({"id": rid, "ok": False, "error": "中文音素为空"})
                    continue
                samples, sample_rate = kokoro.create(phonemes, voice=voice, speed=speed, is_phonemes=True)
            else:
                samples, sample_rate = kokoro.create(text, voice=voice, speed=speed, lang=lang)
        except Exception as err:  # noqa: BLE001
            emit({"id": rid, "ok": False, "error": f"{type(err).__name__}: {err}"})
            continue

        try:
            arr = (np.clip(samples, -1.0, 1.0) * 32767).astype(np.int16)
            os.makedirs(os.path.dirname(os.path.abspath(out)) or ".", exist_ok=True)
            with wave.open(out, "wb") as handle:
                handle.setnchannels(1)
                handle.setsampwidth(2)
                handle.setframerate(int(sample_rate))
                handle.writeframes(arr.tobytes())
            duration_ms = int(round(len(samples) / float(sample_rate) * 1000))
            emit(
                {
                    "id": rid,
                    "ok": True,
                    "out": out,
                    "voice": voice,
                    "lang": lang,
                    "sampleRate": int(sample_rate),
                    "durationMs": duration_ms,
                    "elapsedMs": int(round((time.time() - started) * 1000)),
                    "bytes": os.path.getsize(out),
                }
            )
        except Exception as err:  # noqa: BLE001
            emit({"id": rid, "ok": False, "error": f"写 WAV 失败：{err}"})

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
