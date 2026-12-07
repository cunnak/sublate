"""生成 Sublate（扬弃 · Aufhebung）的多尺寸应用图标（.ico 与 256px .png）。

造型：正题左楔（Thesis）与反题右楔（Antithesis）对向收束，上方托举出升维的合题棱尖（Synthesis），
以 Studio 默认皮肤色板（深石墨底 + 钢蓝主强调色 `#5B9BD5`）作为默认静态图标真源。
运行期窗口与任务栏图标会随用户选择的皮肤与自定义调色板实时重绘。

用法：
    python scripts/make_wb_icon.py

输出（两处逐字节一致）：
    - video_workbench/resources/icon.ico（16/24/32/48/64/128/256，32bpp）
    - video_workbench/resources/icon.png（256×256）
    - desktop/build/icon.ico
    - desktop/build/icon.png
"""

from __future__ import annotations

import shutil
from pathlib import Path

from PIL import Image, ImageDraw

PROJ = Path(__file__).resolve().parents[1]
WB_OUT = PROJ / "video_workbench" / "resources" / "icon.ico"
DESKTOP_OUT = PROJ / "desktop" / "build" / "icon.ico"

# Studio 默认静态图标色板（与 desktop/src/styles/tokens.css 的 studio 皮肤对齐）
BG_TOP = (34, 36, 41)  # #222429
BG_BOT = (18, 19, 22)  # #121316
BORDER = (255, 255, 255, 36)
THESIS = (142, 150, 164, 255)  # #8E96A4
ANTITHESIS = (236, 239, 244, 235)  # #ECEFF4
SYNTH_TOP = (130, 184, 235)  # #82B8EB
SYNTH_BOT = (91, 155, 213)  # #5B9BD5
FACET_CUT = (18, 19, 22, 72)
HALO_RGB = (91, 155, 213)

SIZES = (16, 24, 32, 48, 64, 128, 256)


def _lerp_rgb(c0: tuple[int, int, int], c1: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    t = max(0.0, min(1.0, t))
    return (
        int(round(c0[0] + (c1[0] - c0[0]) * t)),
        int(round(c0[1] + (c1[1] - c0[1]) * t)),
        int(round(c0[2] + (c1[2] - c0[2]) * t)),
    )


def _vertical_gradient(
    width: int, height: int, top: tuple[int, int, int], bot: tuple[int, int, int]
) -> Image.Image:
    grad = Image.new("RGBA", (1, height))
    px = grad.load()
    denom = max(1, height - 1)
    for y in range(height):
        r, g, b = _lerp_rgb(top, bot, y / denom)
        px[0, y] = (r, g, b, 255)
    return grad.resize((width, height), Image.BILINEAR)


def _scale_pts(pts: list[tuple[float, float]], side: int) -> list[tuple[float, float]]:
    k = side / 256.0
    return [(x * k, y * k) for x, y in pts]


def draw(size: int) -> Image.Image:
    """按目标尺寸高倍超采样绘制 Sublate 图标，小尺寸适当精简微细节保持锐利。"""
    scale = 8 if size <= 64 else 4
    side = size * scale
    compact = size <= 32

    canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))

    # 1. 圆角渐变底板（16/24px 用略小外边距与圆角，提升任务栏实寸饱满度）
    pad = int(round(side * (6 / 256.0)))
    rx = int(round(side * ((44 if compact else 56) / 256.0)))
    tile_box = [pad, pad, side - 1 - pad, side - 1 - pad]

    tile_mask = Image.new("L", (side, side), 0)
    ImageDraw.Draw(tile_mask).rounded_rectangle(tile_box, radius=rx, fill=255)

    bg_grad = _vertical_gradient(side, side, BG_TOP, BG_BOT)
    canvas.paste(bg_grad, (0, 0), tile_mask)

    # 2. 柔和中心强调光晕（仅 >= 48px，避免小图发灰）
    if not compact:
        halo = Image.new("RGBA", (side, side), (0, 0, 0, 0))
        hd = ImageDraw.Draw(halo)
        cx, cy = side / 2.0, side / 2.0
        max_r = side * (108 / 256.0)
        steps = 28
        for i in range(steps, 0, -1):
            frac = i / steps
            r = max_r * frac
            a = int(round(26 * ((1.0 - frac) ** 1.6)))
            if a <= 0:
                continue
            hd.ellipse(
                [cx - r, cy - r, cx + r, cy + r],
                fill=(HALO_RGB[0], HALO_RGB[1], HALO_RGB[2], a),
            )
        halo_clipped = Image.new("RGBA", (side, side), (0, 0, 0, 0))
        halo_clipped.paste(halo, (0, 0), tile_mask)
        canvas = Image.alpha_composite(canvas, halo_clipped)

    # 3. 精细描边与顶缘高光
    border_layer = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    bd = ImageDraw.Draw(border_layer)
    stroke_w = max(1, int(round(side * ((6 if compact else 3) / 256.0))))
    bd.rounded_rectangle(tile_box, radius=rx, outline=BORDER, width=stroke_w)
    canvas = Image.alpha_composite(canvas, border_layer)

    # 4. 正题左楔（Thesis）与反题右楔（Antithesis）
    geom = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    gd = ImageDraw.Draw(geom)
    thesis_pts = _scale_pts([(44, 198), (108, 198), (124, 152), (68, 152)], side)
    anti_pts = _scale_pts([(148, 198), (212, 198), (188, 152), (132, 152)], side)
    gd.polygon(thesis_pts, fill=THESIS)
    gd.polygon(anti_pts, fill=ANTITHESIS)
    canvas = Image.alpha_composite(canvas, geom)

    # 5. 升维合题棱尖（Synthesis Apex，带竖向微渐变）
    synth_pts = _scale_pts([(128, 46), (192, 142), (64, 142)], side)
    synth_mask = Image.new("L", (side, side), 0)
    ImageDraw.Draw(synth_mask).polygon(synth_pts, fill=255)
    synth_grad = _vertical_gradient(side, side, SYNTH_TOP, SYNTH_BOT)
    synth_layer = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    synth_layer.paste(synth_grad, (0, 0), synth_mask)
    canvas = Image.alpha_composite(canvas, synth_layer)

    # 6. 内切几何暗面（>= 48px，增加建筑雕塑感）
    if not compact:
        facet = Image.new("RGBA", (side, side), (0, 0, 0, 0))
        facet_pts = _scale_pts([(128, 86), (152, 126), (104, 126)], side)
        ImageDraw.Draw(facet).polygon(facet_pts, fill=FACET_CUT)
        canvas = Image.alpha_composite(canvas, facet)

    return canvas.resize((size, size), Image.LANCZOS)


def main() -> int:
    WB_OUT.parent.mkdir(parents=True, exist_ok=True)
    DESKTOP_OUT.parent.mkdir(parents=True, exist_ok=True)

    frames = [draw(size) for size in SIZES]
    biggest = frames[-1]
    # Pillow save(..., append_images=...) 显式写入每一层超采样精调帧，
    # 避免让 ICO 编码器从 256 直接二次缩放破坏 16/24/32px 锐度。
    biggest.save(
        WB_OUT,
        format="ICO",
        sizes=[(s, s) for s in SIZES],
        append_images=frames[:-1],
    )
    wb_png = WB_OUT.with_suffix(".png")
    biggest.save(wb_png, format="PNG")

    desktop_png = DESKTOP_OUT.with_suffix(".png")
    shutil.copyfile(WB_OUT, DESKTOP_OUT)
    shutil.copyfile(wb_png, desktop_png)

    print(f"[icon] {WB_OUT}  ({WB_OUT.stat().st_size} B, {len(SIZES)} 个尺寸)")
    print(f"[icon] {wb_png}  ({wb_png.stat().st_size} B)")
    print(f"[icon] {DESKTOP_OUT}  ({DESKTOP_OUT.stat().st_size} B, synced)")
    print(f"[icon] {desktop_png}  ({desktop_png.stat().st_size} B, synced)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
