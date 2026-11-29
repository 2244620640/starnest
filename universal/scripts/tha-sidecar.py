#!/usr/bin/env python
"""
星巢 2D 皮套 sidecar（THA3/THA4 ONNX，EasyVtuber / ezvtuber-rt 内核）

协议：stdin/stdout 逐行 JSON（JSONL），一次一行请求/一行响应。不占端口、不做网络。

请求：
  {"cmd":"ping"}
  {"cmd":"load","image":"<绝对路径>"}                # 512×512 RGBA 立绘
  {"cmd":"pose","vec":[45 个 float]}                  # 返回一帧 PNG(base64)
  {"cmd":"pose","vec":[...],"format":"raw"}           # 返回 base64 原始 BGRA
  {"cmd":"reset"}
  {"cmd":"info"}
  {"cmd":"exit"}

响应：
  {"ok":true, ...} / {"ok":false, "error":"中文原因"}

环境变量：
  STARNEST_EZRT       ezvtuber-rt 源码目录（或已 pip install）
  STARNEST_THA_MODEL  ONNX 模型根目录（包含 tha3/ 或 tha4/）
  STARNEST_THA_VERSION v3 / v4 / v4_student（默认 v3）
  STARNEST_THA_FP16   1/0（默认 1）
"""
import base64
import json
import os
import sys
import time
import traceback

import cv2
import numpy as np

CORE = None
IMAGE = None
INIT_MS = 0


def log(msg: str) -> None:
    print(f"[sidecar] {msg}", file=sys.stderr, flush=True)


def respond(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def init_core() -> None:
    global CORE, INIT_MS
    ezrt = os.environ.get("STARNEST_EZRT")
    if ezrt and ezrt not in sys.path:
        sys.path.insert(0, ezrt)
    from ezvtb_rt import init_model_path
    from ezvtb_rt.core_ort import CoreORT

    model_dir = os.environ.get("STARNEST_THA_MODEL", "")
    if not model_dir or not os.path.isdir(model_dir):
        raise RuntimeError(f"模型目录不存在：{model_dir}（设置 STARNEST_THA_MODEL）")
    version = os.environ.get("STARNEST_THA_VERSION", "v3")
    fp16 = os.environ.get("STARNEST_THA_FP16", "1") == "1"
    init_model_path(model_dir)
    started = time.time()
    CORE = CoreORT(tha_model_version=version, tha_model_seperable=True, tha_model_fp16=fp16, use_eyebrow=True)
    INIT_MS = int((time.time() - started) * 1000)
    log(f"CoreORT 就绪：{version} fp16={fp16} 初始化 {INIT_MS}ms")


def handle_load(payload: dict) -> None:
    global IMAGE
    if CORE is None:
        raise RuntimeError("模型尚未初始化")
    path = payload.get("image") or ""
    if not os.path.isfile(path):
        raise RuntimeError(f"立绘不存在：{path}")
    img = cv2.imread(path, cv2.IMREAD_UNCHANGED)
    if img is None:
        raise RuntimeError(f"读不到立绘（格式不支持）：{path}")
    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGRA)
    elif img.shape[2] == 3:
        img = cv2.cvtColor(img, cv2.COLOR_BGR2BGRA)
    img = cv2.resize(img, (512, 512), interpolation=cv2.INTER_AREA)
    CORE.setImage(img)
    IMAGE = path
    alpha = float((img[:, :, 3] > 8).mean()) * 100
    respond({"ok": True, "image": os.path.basename(path), "size": [512, 512], "alphaPercent": round(alpha, 1)})


def handle_pose(payload: dict) -> None:
    if CORE is None or IMAGE is None:
        raise RuntimeError("还没加载立绘（先发 load）")
    vec = payload.get("vec")
    if not isinstance(vec, list) or len(vec) != 45:
        raise RuntimeError("vec 必须是 45 个数字（THA3 姿态向量）")
    pose = np.array(vec, dtype=np.float32).reshape((1, 45))
    started = time.time()
    frame = CORE.inference([pose])[0]
    ms = round((time.time() - started) * 1000, 1)
    fmt = payload.get("format", "png")
    if fmt == "raw":
        data = base64.b64encode(frame.tobytes()).decode()
        respond({"ok": True, "ms": ms, "shape": list(frame.shape), "raw": data})
    else:
        ok, buf = cv2.imencode(".png", frame)
        if not ok:
            raise RuntimeError("PNG 编码失败")
        respond({"ok": True, "ms": ms, "png": base64.b64encode(buf.tobytes()).decode()})


def handle_reset() -> None:
    global IMAGE
    IMAGE = None
    respond({"ok": True, "note": "已卸载立绘（模型仍在内存）"})


def handle_info() -> None:
    respond(
        {
            "ok": True,
            "coreReady": CORE is not None,
            "image": os.path.basename(IMAGE) if IMAGE else None,
            "initMs": INIT_MS,
            "model": os.environ.get("STARNEST_THA_MODEL"),
            "version": os.environ.get("STARNEST_THA_VERSION", "v3"),
            "fp16": os.environ.get("STARNEST_THA_FP16", "1") == "1",
            "python": sys.version.split()[0],
            "opencv": cv2.__version__,
        }
    )


def main() -> int:
    log("启动，等待命令（JSONL stdin）")
    try:
        init_core()
        respond({"ok": True, "event": "ready", "initMs": INIT_MS})
    except Exception as err:  # noqa: BLE001
        respond({"ok": False, "event": "init-failed", "error": f"{err}"})
        log(traceback.format_exc())
        return 1

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            payload = json.loads(line)
            cmd = payload.get("cmd")
            if cmd == "ping":
                respond({"ok": True, "pong": True})
            elif cmd == "load":
                handle_load(payload)
            elif cmd == "pose":
                handle_pose(payload)
            elif cmd == "reset":
                handle_reset()
            elif cmd == "info":
                handle_info()
            elif cmd == "exit":
                respond({"ok": True, "bye": True})
                return 0
            else:
                respond({"ok": False, "error": f"未知命令：{cmd}"})
        except Exception as err:  # noqa: BLE001
            respond({"ok": False, "error": f"{err}"})
            log(traceback.format_exc())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
