# -*- coding: utf-8 -*-
"""把灵犀图标裁成圆形（像豆包那样），并生成各处需要的格式。

产出：
  assets/logo.png    512px 圆形（应用内 logo / 网页 favicon）
  build/icon.png     256px 圆形（electron-builder 默认图标源）
  electron/icon.png  256px 圆形（窗口/任务栏图标）
  build/icon.ico     多尺寸 ICO（安装包 & exe 图标：256/128/64/48/32/24/16）

用法：runtime/python/python.exe scripts/make_round_icon.py
"""
import os
import sys
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "assets", "logo.png")

# 桌面/任务栏小尺寸下圆形图标四周要留呼吸空间，主体稍微放大一点点即可
ZOOM = 1.10
ICO_SIZES = [256, 128, 64, 48, 32, 24, 16]


def roundify(size):
    """从源图裁出圆形版本，返回 RGBA 图像。"""
    src = Image.open(SRC).convert("RGBA")
    side = min(src.size)
    # 主体略微放大，让头像填满圆
    crop_side = int(side / ZOOM)
    cx, cy = src.width // 2, src.height // 2
    box = (cx - crop_side // 2, cy - crop_side // 2, cx + crop_side // 2, cy + crop_side // 2)
    im = src.crop(box).resize((size, size), Image.LANCZOS)

    # 4x 超采样抗锯齿圆形蒙版
    mask = Image.new("L", (size * 4, size * 4), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, size * 4 - 1, size * 4 - 1), fill=255)
    mask = mask.resize((size, size), Image.LANCZOS)

    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.paste(im, (0, 0), mask)
    return out


def main():
    # 1) PNG 各处
    roundify(512).save(os.path.join(ROOT, "assets", "logo.png"))
    roundify(256).save(os.path.join(ROOT, "build", "icon.png"))
    roundify(256).save(os.path.join(ROOT, "electron", "icon.png"))
    # 托盘图标：圆形、透明背景。Windows 托盘区渲染尺寸小（约 16px），
    # 用 64px 输出保证缩放后仍清晰；与窗口/任务栏图标保持同一圆形标记。
    tray_path = os.path.join(ROOT, "electron", "tray.png")
    roundify(64).save(tray_path)

    # 2) 多尺寸 ICO（256 用 PNG 压缩存进 ICO，体积小）
    base = roundify(256)
    ico_path = os.path.join(ROOT, "build", "icon.ico")
    base.save(ico_path, format="ICO", sizes=[(s, s) for s in ICO_SIZES])
    print("done:", ico_path, os.path.getsize(ico_path), "bytes")
    print("tray:", tray_path, os.path.getsize(tray_path), "bytes")


if __name__ == "__main__":
    sys.exit(main())
