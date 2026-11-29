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

try:
    engine = RapidOCR()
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
        if result:
            for item in result:
                # item: [box, text, score]
                if isinstance(item, (list, tuple)) and len(item) >= 2:
                    text = str(item[1]).strip()
                    if text:
                        lines.append(text)
        print(
            json.dumps(
                {
                    "id": rid,
                    "ok": True,
                    "text": "\n".join(lines),
                    "lines": lines,
                    "ms": int((time.time() - started) * 1000),
                },
                ensure_ascii=False,
            ),
            flush=True,
        )
    except Exception as err:  # noqa: BLE001
        print(json.dumps({"id": rid, "ok": False, "error": str(err)[:300]}), flush=True)
