"""星巢 · RapidOCR 常驻 sidecar（纯 CPU、零显存）

协议（stdin/stdout 每行一个 JSON）：
  启动后先输出  {"event":"ready","engine":"rapidocr","loadMs":123}
  请求           {"id":"x","image":"C:\\\\tmp\\\\shot.png"}
  响应           {"id":"x","ok":true,"text":"...","lines":["..."],"ms":120}
  出错           {"id":"x","ok":false,"error":"..."}

为什么用它：PaddleOCR 的 ONNX 版，离线、中文准、CPU 单帧 100–300ms，
比 Windows OCR(WinRT) 好集成，比 VLM 便宜两个数量级（游戏时 GPU 为 0）。
"""
import json
import sys
import time
import os

os.environ.setdefault("OMP_NUM_THREADS", "4")
os.environ.setdefault("ORT_NUM_THREADS", "4")

t0 = time.time()
try:
    from rapidocr_onnxruntime import RapidOCR
except Exception as err:  # noqa: BLE001
    print(json.dumps({"event": "error", "error": f"rapidocr import failed: {err}"}), flush=True)
    raise SystemExit(2)

# 性能调参（2026-11-30 基准实测）：
#   RapidOCR 默认 intra_op_num_threads=-1 会在 24 核上开满线程池（吃 86% CPU、单帧 36.6 core·秒）；
#   det_limit_type=min 会把 371px 的小窗口图放大近 2 倍；use_cls 每行多跑一次分类。
#   改成 8 线程 + max + 关 cls：单帧 1639ms → 71ms，OCR 文本与默认配置逐字一致（20/20 张实测）。
#   STARNEST_OCR_SAFE=1 只调线程数（219ms），给"不敢关 cls"的场景留保险档。
threads = int(os.environ.get("STARNEST_OCR_THREADS", "8") or "8")
safe = os.environ.get("STARNEST_OCR_SAFE", "0") == "1"
kwargs = {"intra_op_num_threads": threads}
if not safe:
    kwargs["det_limit_type"] = "max"
    kwargs["use_cls"] = False
try:
    engine = RapidOCR(**kwargs)
except Exception as err:  # noqa: BLE001
    print(json.dumps({"event": "error", "error": f"engine init failed: {err}"}), flush=True)
    raise SystemExit(3)

print(json.dumps({"event": "ready", "engine": "rapidocr", "loadMs": int((time.time() - t0) * 1000)}), flush=True)

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
    except Exception as err:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": f"bad json: {err}"}), flush=True)
        continue

    rid = req.get("id")
    path = req.get("image") or req.get("path")
    started = time.time()
    if not path or not os.path.isfile(path):
        print(json.dumps({"id": rid, "ok": False, "error": f"image not found: {path}"}), flush=True)
        continue

    try:
        result, _elapse = engine(path)
        lines = []
        items = []
        if result:
            for item in result:
                # item: [box, text, score]；box 为 4 个角点
                if not (isinstance(item, (list, tuple)) and len(item) >= 2):
                    continue
                text = str(item[1]).strip()
                if not text:
                    continue
                lines.append(text)
                box = item[0] if isinstance(item[0], (list, tuple)) else None
                score = float(item[2]) if len(item) > 2 and isinstance(item[2], (int, float)) else None
                rect = None
                if box and len(box) >= 4:
                    xs = [float(pt[0]) for pt in box]
                    ys = [float(pt[1]) for pt in box]
                    rect = {
                        "x": int(min(xs)),
                        "y": int(min(ys)),
                        "w": int(max(xs) - min(xs)),
                        "h": int(max(ys) - min(ys)),
                    }
                items.append({"text": text, "rect": rect, "score": score})
        print(
            json.dumps(
                {
                    "id": rid,
                    "ok": True,
                    "text": "\n".join(lines),
                    "lines": lines,
                    "items": items,
                    "ms": int((time.time() - started) * 1000),
                },
                ensure_ascii=False,
            ),
            flush=True,
        )
    except Exception as err:  # noqa: BLE001
        print(json.dumps({"id": rid, "ok": False, "error": str(err)[:300]}), flush=True)
