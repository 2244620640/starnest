#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""星巢 · 本地 OCR sidecar（RapidOCR / ONNXRuntime）

用途：游戏字幕/剧情文本读取（不依赖云端、不造轮子）。
协议：stdin/stdout JSONL，一行一个请求/响应：
  {"id":1,"cmd":"ping"}
  {"id":2,"cmd":"ocr","image":"<base64 png>","region":[x,y,w,h]?}  # region 为图像像素坐标，可选
  {"id":3,"cmd":"exit"}
响应：{"id":2,"ok":true,"texts":[{"text":"...","score":0.98,"box":[[x,y],...]}],"ms":123}
"""
from __future__ import annotations

import base64
import io
import json
import sys
import time

import numpy as np
from PIL import Image

_engine = None


def get_engine():
    global _engine
    if _engine is None:
        from rapidocr_onnxruntime import RapidOCR

        _engine = RapidOCR()
    return _engine


def decode_image(b64: str) -> np.ndarray:
    raw = base64.b64decode(b64)
    img = Image.open(io.BytesIO(raw)).convert("RGB")
    return np.array(img)


def crop(arr: np.ndarray, region):
    if not region:
        return arr
    h, w = arr.shape[:2]
    x, y, rw, rh = [int(v) for v in region]
    x = max(0, min(x, w - 1))
    y = max(0, min(y, h - 1))
    return arr[y : min(h, y + rh), x : min(w, x + rw)]


def handle(req: dict) -> dict:
    cmd = req.get("cmd")
    rid = req.get("id")
    if cmd == "ping":
        return {"id": rid, "ok": True, "pong": True}
    if cmd == "exit":
        return {"id": rid, "ok": True, "bye": True}
    if cmd == "ocr":
        started = time.time()
        arr = decode_image(req["image"])
        region = req.get("region")
        arr = crop(arr, region)
        # 小图放大，字幕小字更准
        if arr.shape[1] < 900:
            scale = 900 / arr.shape[1]
            arr = np.array(Image.fromarray(arr).resize((int(arr.shape[1] * scale), int(arr.shape[0] * scale))))
        result, _ = get_engine()(arr)
        texts = []
        for item in result or []:
            box, text, score = item[0], item[1], item[2]
            if score is None or float(score) < 0.35:
                continue
            texts.append({"text": str(text), "score": round(float(score), 3), "box": [[int(p[0]), int(p[1])] for p in box]})
        texts.sort(key=lambda t: (min(p[1] for p in t["box"]), min(p[0] for p in t["box"])))
        return {"id": rid, "ok": True, "texts": texts, "ms": int((time.time() - started) * 1000)}
    return {"id": rid, "ok": False, "error": f"unknown cmd: {cmd}"}


def main() -> None:
    # Windows 下 Python stdout 默认 GBK，必须强制 UTF-8，否则 Node 读到乱码
    try:
        sys.stdin.reconfigure(encoding="utf-8")
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    out = sys.stdout
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            resp = handle(req)
        except Exception as exc:  # noqa: BLE001
            resp = {"id": None, "ok": False, "error": str(exc)[:300]}
        out.write(json.dumps(resp, ensure_ascii=False) + "\n")
        out.flush()
        if req.get("cmd") == "exit":
            break


if __name__ == "__main__":
    main()
