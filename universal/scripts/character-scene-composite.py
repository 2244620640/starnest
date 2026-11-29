#!/usr/bin/env python3
"""星巢 · 角色场景合成（保留官方立绘，AI 换背景）

思路：角色一致性最高优先级 → 直接从官方立绘抠出角色（黑底/纯色底自动键控 + 羽化），
再与 AI 生成的背景合成；角色像素 100% 保留，背景可任意创作。

用法：
  python scripts/character-scene-composite.py \
      --character progress/comfy/fidelity/reference-official-full.png \
      --background progress/comfy/fidelity/bg-cherry.png \
      --output progress/comfy/fidelity/scene-composite.png \
      [--scale 0.82] [--bottom 0.03] [--threshold 26] [--crop-bottom 0.06]

注意：仅用于本机个人素材；官方立绘版权归原画师/发行方，请勿商用。
"""
from __future__ import annotations

import argparse
import os
import sys

try:
    from PIL import Image, ImageDraw, ImageFilter
except Exception:
    print("需要 Pillow：pip install pillow", file=sys.stderr)
    raise


def cutout(character: Image.Image, threshold: int, crop_bottom: float) -> Image.Image:
    """黑底/深色底角色的 alpha 抠图：亮度阈值 + 羽化 + 轻微收边。"""
    image = character.convert("RGBA")
    if crop_bottom > 0:
        keep = max(1, int(image.height * (1 - crop_bottom)))
        image = image.crop((0, 0, image.width, keep))
    alpha = image.convert("L").point(lambda value: 255 if value > threshold else 0)
    alpha = alpha.filter(ImageFilter.MaxFilter(5)).filter(ImageFilter.GaussianBlur(2))
    alpha = alpha.filter(ImageFilter.MinFilter(3))
    image.putalpha(alpha)
    return image


def composite(
    background: Image.Image,
    character: Image.Image,
    scale: float,
    bottom: float,
) -> Image.Image:
    background = background.convert("RGBA")
    bw, bh = background.size
    target_h = max(1, int(bh * scale))
    ratio = target_h / character.height
    cw = max(1, int(character.width * ratio))
    resized = character.resize((cw, target_h), Image.LANCZOS)
    x = (bw - cw) // 2
    y = int(bh - target_h - bh * bottom)

    shadow = Image.new("RGBA", background.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(shadow)
    draw.ellipse(
        (x + cw * 0.16, y + target_h * 0.965, x + cw * 0.84, y + target_h * 1.015),
        fill=(0, 0, 0, 85),
    )
    shadow = shadow.filter(ImageFilter.GaussianBlur(8))
    merged = Image.alpha_composite(background, shadow)
    merged.alpha_composite(resized, (x, y))
    return merged


def main() -> int:
    parser = argparse.ArgumentParser(description="角色立绘 + AI 背景合成（保角色一致）")
    parser.add_argument("--character", required=True, help="角色立绘（黑底/纯色底最佳）")
    parser.add_argument("--background", required=True, help="AI 生成的背景图")
    parser.add_argument("--output", required=True, help="输出图片路径")
    parser.add_argument("--scale", type=float, default=0.82, help="角色高度占画面比例，默认 0.82")
    parser.add_argument("--bottom", type=float, default=0.03, help="角色距底部留白比例，默认 0.03")
    parser.add_argument("--threshold", type=int, default=26, help="亮度阈值（黑底建议 20–40）")
    parser.add_argument("--crop-bottom", type=float, default=0.06, help="裁掉底部水印比例，默认 0.06")
    args = parser.parse_args()

    character = Image.open(args.character)
    background = Image.open(args.background)
    cut = cutout(character, args.threshold, args.crop_bottom)
    merged = composite(background, cut, args.scale, args.bottom)

    os.makedirs(os.path.dirname(os.path.abspath(args.output)) or ".", exist_ok=True)
    merged.convert("RGB").save(args.output, "PNG")
    print(f"已保存 {args.output}（{merged.width}x{merged.height}）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
