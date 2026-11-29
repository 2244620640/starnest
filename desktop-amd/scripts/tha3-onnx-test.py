#!/usr/bin/env python
"""
THA3/THA4 ONNX 皮套推理冒烟测试（EasyVtuber / ezvtuber-rt 内核）

用途：验证「一张立绘 → 可动 2D 皮套帧」这条链路在你的机器上能跑通，并给出
每帧耗时、哪一维姿态控制嘴型等实测数据（不依赖任何 B 站/第三方素材）。

前置：
  1) 下载 ezvtuber-rt 的 ONNX 模型包（release 0.0.1 / 20241220.zip，1.53GB）并解压，
     模型根目录应形如 <model>/tha3/seperable/fp16/*.onnx
  2) 装依赖：
       N 卡（含 RTX 50 系 / Blackwell）：pip install onnxruntime-gpu onnx opencv-python-headless pyanime4k brotli
       未装 TensorRT 时会自动回退到 CUDA EP
       A 卡 / I 卡 / 无独显：pip install onnxruntime-directml（会走 DmlExecutionProvider）
  3) 把 ezvtuber-rt 仓库放到 PYTHONPATH（或安装：pip install .）：
       set STARNEST_EZRT=<path>\ezvtuber-rt

用法：
  python scripts/tha3-onnx-test.py --model "D:\models\20241220" --image ".\assets\avatars\variants\A-q-round.png" --out ".\.tmp\tha3-out"
"""
import argparse
import glob
import json
import os
import sys
import time

import numpy as np
import cv2

def main() -> int:
    parser = argparse.ArgumentParser(description="THA3/THA4 ONNX 皮套推理冒烟测试")
    parser.add_argument("--model", required=True, help="模型根目录（包含 tha3/ 或 tha4/ 子目录）")
    parser.add_argument("--image", required=True, help="角色立绘（512×512 RGBA 最佳）")
    parser.add_argument("--out", default=os.path.join(".tmp", "tha3-out"), help="输出目录")
    parser.add_argument("--version", default="v3", choices=["v3", "v4", "v4_student"], help="THA 模型版本")
    parser.add_argument("--fp16", action="store_true", default=True, help="用 fp16 模型（更快）")
    parser.add_argument("--fp32", dest="fp16", action="store_false", help="用 fp32 模型")
    parser.add_argument("--sweep", action="store_true", help="逐维扫描 45 维姿态，找出影响最大的维度")
    args = parser.parse_args()

    ezrt = os.environ.get("STARNEST_EZRT")
    if ezrt:
        sys.path.insert(0, ezrt)

    try:
        import onnxruntime as ort
        from ezvtb_rt import init_model_path
        from ezvtb_rt.core_ort import CoreORT
    except ImportError as err:
        print(f"导入失败：{err}")
        print("请先安装 onnxruntime(opencv/pyanime4k/brotli/onnx) 并把 ezvtuber-rt 放到 PYTHONPATH（STARNEST_EZRT）")
        return 2

    print("onnxruntime:", ort.__version__, "| providers:", ort.get_available_providers())
    init_model_path(args.model)
    sub = "tha3/seperable/fp16" if args.version == "v3" and args.fp16 else "tha3/seperable/fp32" if args.version == "v3" else "tha4"
    sample = glob.glob(os.path.join(args.model, sub.replace("/", os.sep), "*.onnx"))
    print(f"模型目录 {sub}: {len(sample)} 个 onnx", "(空！检查解压路径)" if not sample else "")

    started = time.time()
    core = CoreORT(
        tha_model_version=args.version,
        tha_model_seperable=True,
        tha_model_fp16=args.fp16,
        use_eyebrow=True,
    )
    init_ms = int((time.time() - started) * 1000)
    print(f"CoreORT 初始化：{init_ms} ms")

    img = cv2.imread(args.image, cv2.IMREAD_UNCHANGED)
    if img is None:
        print(f"读不到立绘：{args.image}")
        return 3
    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGRA)
    elif img.shape[2] == 3:
        img = cv2.cvtColor(img, cv2.COLOR_BGR2BGRA)
    img = cv2.resize(img, (512, 512), interpolation=cv2.INTER_AREA)
    core.setImage(img)
    print("立绘已加载：", img.shape)

    os.makedirs(args.out, exist_ok=True)

    def run(vec45):
        pose = np.array(vec45, dtype=np.float32).reshape((1, 45))
        t0 = time.time()
        frame = core.inference([pose])[0]
        return frame, (time.time() - t0) * 1000

    neutral, neutral_ms = run(np.zeros(45))
    cv2.imwrite(os.path.join(args.out, "frame-neutral.png"), neutral)
    alpha = float((neutral[:, :, 3] > 8).mean()) * 100 if neutral.shape[-1] == 4 else 0.0
    print(f"中立帧：{neutral_ms:.1f} ms（{neutral.shape}），非透明像素 {alpha:.1f}%")

    report = {
        "onnxruntime": ort.__version__,
        "providers": ort.get_available_providers(),
        "modelDir": args.model,
        "modelVersion": args.version,
        "fp16": bool(args.fp16),
        "coreInitMs": init_ms,
        "neutralMs": round(neutral_ms, 1),
        "alphaPercent": round(alpha, 1),
        "image": os.path.basename(args.image),
    }

    if args.sweep:
        dims = []
        for idx in range(45):
            vec = np.zeros(45)
            vec[idx] = 1.0
            frame, ms = run(vec)
            diff = float(np.abs(frame.astype(np.int16) - neutral.astype(np.int16)).mean())
            dims.append({"index": idx, "diff": round(diff, 3), "ms": round(ms, 1)})
        dims.sort(key=lambda item: -item["diff"])
        report["topDims"] = dims[:8]
        print("影响最大的姿态维度：", [(d["index"], d["diff"]) for d in dims[:8]])
        top = dims[0]["index"]
        for k, level in enumerate([0.0, 0.5, 1.0, 0.5, 0.0]):
            vec = np.zeros(45)
            vec[top] = level
            frame, _ = run(vec)
            cv2.imwrite(os.path.join(args.out, f"frame-talk-{k}.png"), frame)
        print(f"已生成口型序列 5 帧（驱动维度 {top}）")

    with open(os.path.join(args.out, "summary.json"), "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=2)
    print("SUCCESS →", os.path.abspath(args.out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
