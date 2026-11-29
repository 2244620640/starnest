#!/usr/bin/env python3
"""星巢 · 三视图参考拼图生成器

把一张角色插画变成「三格参考图」：左=正面、中=横向压扁 0.55（提示侧面/转动）、右=镜像。
用途：ComfyUI 的 sdxl-char-sheet / sdxl-char-sheet-batch 模板（img2img）——单图直接 img2img
出不了三视图，用三格参考可稳定得到「正面+侧面」。

用法：
  python scripts/make-multiview-reference.py --input 立绘.png --output ref-3view.png [--gap 16]
"""
from __future__ import annotations
import argparse
import os
import sys

try:
    from PIL import Image
except Exception:
    print("需要 Pillow", file=sys.stderr)
    raise


def main() -> int:
    parser = argparse.ArgumentParser(description="生成角色三视图参考拼图")
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--gap", type=int, default=16)
    parser.add_argument("--bg", default="#141413")
    args = parser.parse_args()

    src = Image.open(args.input).convert("RGB")
    h = src.height
    front = src
    side = src.resize((max(1, int(src.width * 0.55)), h), Image.LANCZOS)
    back = src.transpose(Image.FLIP_LEFT_RIGHT)
    gap = max(0, args.gap)
    width = front.width + side.width + back.width + gap * 2
    canvas = Image.new("RGB", (width, h), args.bg)
    x = 0
    for img in (front, side, back):
        canvas.paste(img, (x, 0))
        x += img.width + gap
    os.makedirs(os.path.dirname(os.path.abspath(args.output)) or ".", exist_ok=True)
    canvas.save(args.output, "PNG")
    print(f"已保存 {args.output}（{canvas.width}x{canvas.height}）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
