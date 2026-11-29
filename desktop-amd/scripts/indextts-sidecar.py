#!/usr/bin/env python
"""星巢 · IndexTTS-2 常驻 sidecar（B站开源，情感可控、零样本克隆）

为什么值得引入：Kokoro 快（RTF≈0.22）但机器味重；IndexTTS-2 用真人参考音频做零样本克隆，
带情感/韵律，明显更「活人」。代价是显存 ~6GB、RTF≈1.0。

协议（与 kokoro-sidecar.py 一致，stdin/stdout 每行一个 JSON）：
  请求：{"id":"...","cmd":"synth","text":"...","out":"x.wav","voice":"ref-xx.wav",
        "emotion":"开心"/null,"emotionAlpha":1.0,"speed":1.0,"lang":"zh"}
        {"cmd":"voices"} / {"cmd":"ping"} / {"cmd":"shutdown"}
  响应：{"id":..,"ok":true,"durationMs":..,"elapsedMs":..,"sampleRate":22050,"bytes":..,"voice":..}
        {"event":"ready","voices":[...],"loadMs":..,"device":"cuda"}
        {"event":"status","message":".."}（加载进度）

环境变量：
  STARNEST_INDEXTTS_ROOT   仓库根（含 indextts/）
  STARNEST_INDEXTTS_MODEL  模型目录（含 config.yaml/gpt.pth/s2mel.pth/hf_cache）
  STARNEST_TTS_VOICES_DIR  参考音频目录
  STARNEST_INDEXTTS_FP16   1/0（默认 1）
"""
from __future__ import annotations

import json
import os
import sys
import time
import traceback
import wave

_stdout = sys.stdout
sys.stdout = sys.stderr


def emit(payload: dict) -> None:
    _stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    _stdout.flush()


def log(message: str) -> None:
    sys.stderr.write(message.rstrip() + "\n")
    sys.stderr.flush()


def wav_duration_ms(path: str) -> int:
    try:
        with wave.open(path, "rb") as handle:
            frames = handle.getnframes()
            rate = handle.getframerate() or 1
            return int(round(frames / rate * 1000))
    except Exception:  # noqa: BLE001
        return 0


def main() -> int:
    root = os.environ.get("STARNEST_INDEXTTS_ROOT", "")
    model_dir = os.environ.get("STARNEST_INDEXTTS_MODEL", "")
    voices_dir = os.environ.get("STARNEST_TTS_VOICES_DIR", "")
    fp16 = os.environ.get("STARNEST_INDEXTTS_FP16", "1") != "0"

    if not root or not os.path.isdir(root):
        emit({"event": "error", "error": f"STARNEST_INDEXTTS_ROOT 无效：{root}"})
        return 2
    if not model_dir or not os.path.isdir(model_dir):
        emit({"event": "error", "error": f"模型目录不存在：{model_dir}（用「部署与预算」下载 IndexTTS-2）"})
        return 2

    sys.path.insert(0, root)

    # ROCm 兼容：MIOpen 的 BatchNorm 在 CAMPPlus 上会报 miopenStatusUnknownError
    os.environ.setdefault("MIOPEN_FIND_MODE", "FAST")
    os.environ.setdefault("MIOPEN_DISABLE_CACHE", "1")
    os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
    os.environ.setdefault("HF_HUB_OFFLINE", "1")

    loaded_at = time.time()
    try:
        import torch

        torch.backends.cudnn.enabled = False
        from indextts.infer_v2 import IndexTTS2
        from indextts.utils.model_download import ensure_models_available
    except Exception as err:  # noqa: BLE001
        emit({"event": "error", "error": f"导入失败：{type(err).__name__}: {err}"})
        log(traceback.format_exc())
        return 2

    emit({"event": "status", "message": "加载辅助权重…"})
    try:
        aux = ensure_models_available(model_dir)
        device = "cuda" if torch.cuda.is_available() else "cpu"
        emit({"event": "status", "message": f"加载 IndexTTS-2 主模型（{device}，fp16={fp16}）…"})
        engine = IndexTTS2(
            cfg_path=os.path.join(model_dir, "config.yaml"),
            model_dir=model_dir,
            use_fp16=bool(fp16),
            device=device,
            use_cuda_kernel=False,
            use_deepspeed=False,
            use_qwen_emo=True,
            aux_paths=aux,
        )
    except Exception as err:  # noqa: BLE001
        emit({"event": "error", "error": f"加载模型失败：{type(err).__name__}: {err}"})
        log(traceback.format_exc())
        return 2

    # CAMPPlus（说话人风格编码）放 CPU，绕开 ROCm BatchNorm 报错，开销可忽略
    try:
        class _CpuWrap(torch.nn.Module):
            def __init__(self, module):
                super().__init__()
                self.module = module.to("cpu").eval()

            def forward(self, x):
                dev = x.device
                with torch.no_grad():
                    return self.module(x.float().cpu()).to(dev)

        engine.campplus_model = _CpuWrap(engine.campplus_model)
    except Exception:  # noqa: BLE001
        log("campplus CPU 包装失败，继续使用原设备")

    voices = []
    if voices_dir and os.path.isdir(voices_dir):
        voices = sorted(name for name in os.listdir(voices_dir) if name.lower().endswith((".wav", ".mp3", ".flac")))
    vram = 0.0
    try:
        if torch.cuda.is_available():
            vram = round(torch.cuda.memory_allocated() / 1073741824, 2)
    except Exception:  # noqa: BLE001
        pass

    emit({
        "event": "ready",
        "voices": voices,
        "loadMs": int((time.time() - loaded_at) * 1000),
        "device": device,
        "vramGb": vram,
    })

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
        if cmd == "voices":
            emit({"id": rid, "ok": True, "voices": voices})
            continue
        if cmd != "synth":
            emit({"id": rid, "ok": False, "error": f"未知 cmd：{cmd}"})
            continue

        text = str(req.get("text") or "").strip()
        out = str(req.get("out") or "").strip()
        voice = str(req.get("voice") or (voices[0] if voices else "")).strip()
        if not text or not out:
            emit({"id": rid, "ok": False, "error": "text / out 不能为空"})
            continue
        # 参考音频：允许相对 voices 目录或绝对路径
        ref = voice if os.path.isabs(voice) else os.path.join(voices_dir, voice)
        if not os.path.isfile(ref):
            emit({"id": rid, "ok": False, "error": f"参考音频不存在：{ref}"})
            continue

        emotion = req.get("emotion")
        emo_text = str(emotion).strip() if emotion else None
        emo_alpha = float(req.get("emotionAlpha") or 1.0)

        started = time.time()
        try:
            os.makedirs(os.path.dirname(os.path.abspath(out)) or ".", exist_ok=True)
            kwargs = {"verbose": False, "max_text_tokens_per_segment": 120, "emo_alpha": emo_alpha}
            if emo_text:
                kwargs["use_emo_text"] = True
                kwargs["emo_text"] = emo_text
            engine.infer(ref, text, out, **kwargs)
            emit({
                "id": rid,
                "ok": True,
                "out": out,
                "voice": os.path.basename(ref),
                "durationMs": wav_duration_ms(out),
                "elapsedMs": int((time.time() - started) * 1000),
                "bytes": os.path.getsize(out) if os.path.exists(out) else 0,
                "sampleRate": 22050,
            })
        except Exception as err:  # noqa: BLE001
            emit({"id": rid, "ok": False, "error": f"合成失败：{type(err).__name__}: {err}"})
            log(traceback.format_exc())

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
