"""章节 HUD 的通用图文 overlay 底座（Pillow 渲染 + FFmpeg 合成）。

**为什么单独开一个模块。** 章节标题卡（章首大卡 + 迷你常驻角标）是本期的目标，
但它需要的东西——「按画幅自适应排版的中文图文块」+「按时间区间淡入淡出的 FFmpeg
合成」——将来右侧精炼注释卡（Phase 3 候选）要的是同一套。所以这里不写「章节卡
渲染函数」，而是写：

1. :class:`OverlayEvent` —— 一张图在某段时间里出现在某个坐标。**不含任何章节语义**，
   章节只是它的第一个生产者；
2. :func:`render_chapter_card` / :func:`render_mini_pill` —— 同一个 Pillow 排版器
   的两个版式，直接产出透明 PNG；
3. :func:`remap_chapters_to_timeline` —— 把原片坐标的章节重映射到去水/拼接后的新
   时间轴，产出 :class:`OverlayEvent` 列表；
4. :func:`build_overlay_filter_chains` —— 把事件列表翻成 FFmpeg 输入参数与滤镜链。

**为什么用 Pillow 预渲染 PNG 而不是 FFmpeg 的 drawtext。** drawtext 没有圆角、没有
半透明卡片底、没有左侧强调竖条，且中文字体路径在不同平台上要额外处理转义；
Pillow 一次渲染好一张 RGBA PNG，FFmpeg 只负责 `overlay`，两边职责清晰，同一张图
既能当「导出前预览样张」给人看，也能直接烧进成片——**预览与成片必然一致**，
这是本模块最重要的性质。

**合成顺序铁律**：画幅裁剪/竖屏追踪 → HUD overlay → 硬字幕。HUD 在字幕之前，
因为 HUD 的位置是设计好的安全区，字幕要压在它下面那条带里；反过来会让字幕被
HUD 半透明底染色。
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Sequence

from PIL import Image, ImageDraw, ImageFilter, ImageFont

from . import clip_ranges, reframe

# ------------------------------------------------------------------ 对外常量

#: HUD 触发模式。
#: - ``chapter_card``：只在每章开头弹出 N 秒，其余时间不显示（默认，最克制）；
#: - ``card_and_badge``：章首大卡 N 秒 + 其余时间收缩成角落迷你角标（信息密度高）。
HUD_MODES: tuple[str, ...] = ("chapter_card", "card_and_badge")

#: 卡片位置。只给左右两侧：底部要留给硬字幕，顶部中间会挡住画面主体。
HUD_POSITIONS: tuple[str, ...] = ("top_left", "top_right")

#: 视觉风格。
HUD_STYLES: tuple[str, ...] = ("dark", "light", "minimal")

#: 章首大卡停留时长（秒）。3 秒以下来不及读，10 秒以上会烦人。
HUD_DURATION_MIN_SEC = 3
HUD_DURATION_MAX_SEC = 10
HUD_DEFAULT_DURATION_SEC = 5

#: 淡入淡出时长（毫秒）。短到不拖沓、长到不突兀。
HUD_FADE_MS = 300

#: 超采样倍率。2× 渲染再 LANCZOS 缩回：圆角、1px 描边、中文字形边缘都靠它。
#: 1× 直接画的话圆角和细线会有明显台阶，中文小字号的横画会糊成一片。
SUPERSAMPLE = 2

#: 16:9 与 9:16 的基准画幅。尺寸一律按「短边比例」缩放，任意分辨率都能用。
BASE_LANDSCAPE = (1920, 1080)
BASE_PORTRAIT = (1080, 1920)

#: 三套风格的配色。数值是 ``(r, g, b, a)``，直接给 Pillow 用。
#:
#: 取向是**广播级克制**：不出现荧光色与高饱和糖果色。参考 B 站长视频的
#: 精制章节卡——底色接近纯黑但带一点蓝调、强调色是偏暗的暖金/深青墨，
#: 靠**明度对比**而不是靠饱和度抓眼睛。
STYLE_PALETTE: dict[str, dict[str, tuple[int, int, int, int]]] = {
    "dark": {
        "bg": (15, 19, 25, 218),
        "border": (255, 255, 255, 38),
        "accent": (229, 184, 75, 245),
        "index": (214, 174, 96, 235),
        "title": (248, 250, 252, 255),
        "subtitle": (198, 206, 218, 235),
    },
    "light": {
        "bg": (248, 249, 251, 232),
        "border": (15, 23, 42, 34),
        "accent": (32, 92, 86, 245),
        "index": (32, 92, 86, 235),
        "title": (17, 24, 39, 255),
        "subtitle": (71, 85, 105, 240),
    },
    "minimal": {
        # 极简：完全透明底，只留竖线与文字，靠投影保证在杂乱画面上可读。
        "bg": (0, 0, 0, 0),
        "border": (0, 0, 0, 0),
        "accent": (235, 200, 95, 240),
        "index": (235, 200, 95, 235),
        "title": (255, 255, 255, 255),
        "subtitle": (226, 232, 240, 240),
    },
}

#: 迷你角标的高度（1080p 基准像素）。44–50 之间：太矮字会糊，太高抢主体。
PILL_BASE_HEIGHT = 46

# ------------------------------------------------------------------ 数据结构


@dataclass(frozen=True)
class OverlayEvent:
    """一张 PNG 在成片时间轴的某一段里出现在某个坐标。

    **刻意不含章节字段。** 章节卡是它的第一个生产者，但右侧注释卡、水印、
    任何「按时间出现的图」都是同一个形状。加上 ``chapter_title`` 之类的字段，
    将来做注释卡就得再开一个平行的 dataclass，底座就白抽象了。

    ``fade_in_ms`` / ``fade_out_ms`` 为 0 表示硬切（不做 alpha 淡变）。
    ``layer`` 目前只有 ``"hud"`` 一个取值，留着是为了将来分「HUD 层 / 注释层」
    时能按层排序与避让，不必改数据结构。
    """

    image_path: str
    x: int
    y: int
    start_ms: int
    end_ms: int
    fade_in_ms: int = HUD_FADE_MS
    fade_out_ms: int = HUD_FADE_MS
    layer: str = "hud"

    @property
    def span_ms(self) -> int:
        return max(0, int(self.end_ms) - int(self.start_ms))

    def as_dict(self) -> dict[str, Any]:
        return {
            "image_path": self.image_path,
            "x": int(self.x),
            "y": int(self.y),
            "start_ms": int(self.start_ms),
            "end_ms": int(self.end_ms),
            "fade_in_ms": int(self.fade_in_ms),
            "fade_out_ms": int(self.fade_out_ms),
            "layer": self.layer,
        }


@dataclass(frozen=True)
class ChapterHudEntry:
    """一章的 HUD 内容（渲染用，不含时间）。

    ``index`` 是展示用序号（从 1 开始），``title`` 是主标题，``subtitle`` 是简介/
    副标题（留空则退化为紧凑单行卡）。
    """

    index: int
    title: str
    subtitle: str = ""


@dataclass(frozen=True)
class HudLayout:
    """一个画幅下的 HUD 尺寸与坐标。所有渲染函数只认它，不自己算像素。

    抽出来的理由：卡片宽高取决于标题折行结果，而折行取决于字号与可用宽，
    而可用宽又取决于位置（左上/右上）与安全边距。把这串依赖收进一个不可变
    对象，测试就能直接断言「9:16 的 y 一定 >= SAFE_TOP」而不用真渲染。
    """

    width: int
    height: int
    #: 卡片最大宽度（像素）
    max_width: int
    #: 卡片左上角锚点
    x: int
    y: int
    #: 字号（标题 / 副标题 / 序号），都已按画幅缩放
    title_size: int
    subtitle_size: int
    index_size: int
    #: 内边距与圆角
    pad: int
    radius: int
    #: 左侧强调竖条宽度
    bar_width: int
    #: 迷你角标高度
    pill_height: int


# ------------------------------------------------------------------ 字体解析

#: 候选字体（按优先级）。每项是「粗体路径列表 / 常规体路径列表」。
#:
#: 顺序取向：**先要中文黑体的现代感，再要系统自带**。Noto Sans SC 是开源里
#: 字形最接近广播字幕的一套；微软雅黑是 Windows 上最稳的；Deng（等线）在
#: 小字号下比雅黑更清瘦；simhei 是最后的保底。
#:
#: 跨平台路径都列上：Linux 的 Noto/文泉驿、macOS 的 PingFang/华文，
#: 找不到就逐级回落，最后 `ImageFont.load_default()`——**绝不因为没字体而崩**，
#: 导出一条片不该死在字体上。
_FONT_CANDIDATES: tuple[tuple[tuple[str, ...], tuple[str, ...]], ...] = (
    (
        (
            "C:/Windows/Fonts/NotoSansSC-VF.ttf",
            "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
            "/usr/share/fonts/opentype/noto/NotoSansCJKsc-Bold.otf",
            "/System/Library/Fonts/PingFang.ttc",
        ),
        (
            "C:/Windows/Fonts/NotoSansSC-VF.ttf",
            "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf",
            "/System/Library/Fonts/PingFang.ttc",
        ),
    ),
    (
        ("C:/Windows/Fonts/msyhbd.ttc", "C:/Windows/Fonts/msyh.ttc"),
        ("C:/Windows/Fonts/msyh.ttc", "C:/Windows/Fonts/msyhl.ttc"),
    ),
    (
        ("C:/Windows/Fonts/Dengb.ttf", "C:/Windows/Fonts/Deng.ttf"),
        ("C:/Windows/Fonts/Deng.ttf", "C:/Windows/Fonts/Dengl.ttf"),
    ),
    (
        ("C:/Windows/Fonts/simhei.ttf",),
        ("C:/Windows/Fonts/simhei.ttf", "C:/Windows/Fonts/simsun.ttc"),
    ),
    (
        (
            "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
            "/usr/share/fonts/truetype/arphic/uming.ttc",
        ),
        (
            "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
            "/usr/share/fonts/truetype/arphic/uming.ttc",
        ),
    ),
)

#: 解析结果缓存。字体文件不变，字号每次不同，所以缓存的是**路径**不是 Font 对象。
_FONT_PATH_CACHE: dict[bool, str] = {}


def _resolve_cjk_font(bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    """找一个能显示中文的字体。**永不抛异常**——找不到就退回 Pillow 内置字体。

    ``bold=True`` 给标题用（要 SemiBold/Bold 的视觉重量），``False`` 给副标题/
    序号用。粗细层次分明是这套 HUD 显得专业的关键之一：标题全粗会闷，
    全细会散，必须一粗一细。
    """
    return _load_font(bold, 0)


def _font_path(bold: bool) -> str:
    """挑一个存在的字体路径，找不到返回空串（调用方回落内置字体）。"""
    cached = _FONT_PATH_CACHE.get(bold)
    if cached is not None:
        return cached
    found = ""
    for bold_list, regular_list in _FONT_CANDIDATES:
        for path in bold_list if bold else regular_list:
            if path and os.path.isfile(path):
                found = path
                break
        if found:
            break
    _FONT_PATH_CACHE[bold] = found
    return found


def _load_font(bold: bool, size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    """按字号取字体对象。字号 <= 0 时给一个 10px 的探测用实例。

    对 Variable Font（如 NotoSansSC-VF.ttf）显式设置字重轴，保证标题 SemiBold/Bold
    与副标题 Regular 层次分明，不因可变字体默认落到 Thin/Regular 而失去粗细对比。
    """
    px = max(1, int(size or 10))
    path = _font_path(bold)
    if path:
        try:
            font = ImageFont.truetype(path, px)
            if "VF" in os.path.basename(path).upper() and hasattr(font, "set_variation_by_axes"):
                try:
                    font.set_variation_by_axes([680 if bold else 400])
                except (OSError, ValueError):
                    pass
            return font
        except OSError:  # 字体文件损坏/权限不足：回落，不要炸掉整条导出
            pass
    try:
        return ImageFont.load_default(size=px)
    except TypeError:  # Pillow < 10.1 没有 size 参数
        return ImageFont.load_default()


# ------------------------------------------------------------------ 排版度量


def _text_width(font: Any, text: str) -> float:
    """文本像素宽。优先 ``getlength``（Pillow 8+），退化到 ``getbbox``。"""
    if not text:
        return 0.0
    try:
        return float(font.getlength(text))
    except AttributeError:
        left, _, right, _ = font.getbbox(text)
        return float(right - left)


def _wrap_to_width(font: Any, text: str, limit: float, *, max_lines: int) -> list[str]:
    """按像素宽折行，最多 ``max_lines`` 行，超出用省略号收尾。

    **与 `subtitles.wrap_text` 分开写**，因为这里的宽度来自**真实字体度量**
    （``font.getlength``），而字幕那边只能估——两者目标不同：字幕要保证
    播放器里不溢出（估宽偏保守），HUD 是自己渲染自己烧，量真字体才准。

    中文没有空格，所以逐字切；英文按词切。禁首标点规则与字幕保持一致：
    句读不许掉到下一行行首。
    """
    text = str(text or "").strip()
    if not text or limit <= 0:
        return []
    tokens: list[str] = []
    buffer = ""
    for char in text:
        if char.isascii() and (char.isalnum() or char in "'\u2019"):
            buffer += char
            continue
        if buffer:
            tokens.append(buffer)
            buffer = ""
        tokens.append(char)
    if buffer:
        tokens.append(buffer)

    lines: list[str] = []
    current = ""
    for token in tokens:
        candidate = current + token
        if not current or _text_width(font, candidate) <= limit:
            current = candidate
            continue
        if token[0] in _NO_LINE_START:
            # 禁首标点抢回本行：宁可这一行超一点，也不让下一行以「，」开头。
            current = candidate
            continue
        lines.append(current.rstrip())
        current = token.lstrip()
        if len(lines) >= max_lines:
            break
    if current.strip() and len(lines) < max_lines:
        lines.append(current.strip())

    if not lines:
        return []
    # 超出行数上限：最后一行截断加省略号，**不静默丢内容**。
    consumed = "".join(lines)
    if len(consumed) < len(text.replace(" ", "")) and lines:
        tail = lines[-1]
        while tail and _text_width(font, tail + "…") > limit:
            tail = tail[:-1]
        lines[-1] = (tail + "…") if tail else "…"
    return lines


#: 折行时不许出现在行首的字符（与 ``core/subtitles.py`` 同一张表）。
#: 两处都用到「中文标点不落行首」，但一边是估宽一边是量真字体，不能合并实现。
_NO_LINE_START = "，。、；：！？）》】」』”’,.!?;:)]}％‰℃"


# ------------------------------------------------------------------ 画幅布局


def _is_portrait(width: int, height: int) -> bool:
    return int(height) > int(width)


def layout_for(
    width: int,
    height: int,
    *,
    position: str = "top_left",
    style: str = "dark",
) -> HudLayout:
    """按画幅算出 HUD 的尺寸与锚点。**所有像素只在这里算一次。**

    缩放的依据是**短边比例**而不是高度：9:16 的短边是宽（1080），16:9 的短边
    是高（1080），两者基准短边都是 1080，于是同一套数字在两种画幅下观感一致。
    若按高度缩，竖屏的字会大到荒谬（1920/1080 = 1.78 倍）。

    竖屏的顶部锚点**必须避开** :data:`reframe.SAFE_TOP`：那是平台 UI（顶部
    标题/关注栏）会盖住的区域，HUD 放进去等于白做。
    """
    w = max(1, int(width))
    h = max(1, int(height))
    portrait = _is_portrait(w, h)
    base_w, base_h = BASE_PORTRAIT if portrait else BASE_LANDSCAPE
    # 短边比例：16:9 与 9:16 的短边都是 1080，所以两者 factor 相同，观感一致。
    factor = min(w, h) / float(min(base_w, base_h))
    factor = max(0.25, factor)

    pos = position if position in HUD_POSITIONS else HUD_POSITIONS[0]

    if portrait:
        # 竖屏：严守 SAFE_TOP。160 * H/1920 在 1080x1920 上是 160px，
        # 已经高过 SAFE_TOP(120)，再留 40px 呼吸。这里再与 reframe.SAFE_TOP 取 max，
        # 是为了「将来有人把 160 调低也不会掉进平台 UI 区」——两个常量各自演进时，
        # 这条 max 就是它们之间的契约。
        margin_x = int(round(44 * factor))
        margin_y = max(int(round(160 * factor)), int(round(reframe.SAFE_TOP * factor)))
        max_width = min(w - margin_x * 2, int(round(860 * factor)))
    else:
        margin_x = int(round(56 * factor))
        margin_y = int(round(48 * factor))
        max_width = int(round(620 * factor))

    x = margin_x if pos == "top_left" else max(0, w - max_width - margin_x)
    return HudLayout(
        width=w,
        height=h,
        max_width=max(1, max_width),
        x=max(0, x),
        y=max(0, margin_y),
        title_size=max(10, int(round(38 * factor))),
        subtitle_size=max(8, int(round(23 * factor))),
        index_size=max(8, int(round(19 * factor))),
        pad=max(6, int(round(26 * factor))),
        radius=max(4, int(round(14 * factor))),
        bar_width=max(2, int(round(4 * factor))),
        pill_height=max(20, int(round(PILL_BASE_HEIGHT * factor))),
    )


def _palette(style: str) -> dict[str, tuple[int, int, int, int]]:
    return STYLE_PALETTE.get(style) or STYLE_PALETTE["dark"]


# ------------------------------------------------------------------ 绘制原语


def _rounded_rect(
    draw: ImageDraw.ImageDraw,
    box: tuple[int, int, int, int],
    *,
    radius: int,
    fill: tuple[int, int, int, int] | None = None,
    outline: tuple[int, int, int, int] | None = None,
    width: int = 1,
) -> None:
    """圆角矩形。``radius`` 超过半高时自动收窄，避免 Pillow 画出畸角。"""
    x0, y0, x1, y1 = box
    limit = max(0, min(x1 - x0, y1 - y0) // 2)
    draw.rounded_rectangle(
        box,
        radius=min(max(0, int(radius)), limit),
        fill=fill,
        outline=outline,
        width=max(1, int(width)),
    )


def _soft_shadow(
    size: tuple[int, int],
    box: tuple[int, int, int, int],
    *,
    radius: int,
    blur: int,
    alpha: int,
) -> Image.Image:
    """给一块圆角区域生成柔光投影（独立 RGBA 图层，最后合成）。

    ``minimal`` 风格没有实心底，文字直接压在画面上；不做投影的话在浅色或
    杂乱的背景上会读不出来。投影只在文字/竖条下方，不铺满整块。
    """
    layer = Image.new("RGBA", size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)
    _rounded_rect(draw, box, radius=radius, fill=(0, 0, 0, alpha))
    return layer.filter(ImageFilter.GaussianBlur(blur))


def _draw_bar(
    draw: ImageDraw.ImageDraw,
    *,
    x: int,
    y0: int,
    y1: int,
    width: int,
    color: tuple[int, int, int, int],
) -> None:
    """左侧强调竖条。用圆角矩形画，两端是半圆（不是方头）。

    方头的竖条看着像裁切事故；圆头（``radius = width/2``）才有「设计过的」
    质感。宽度 4px 时圆头在 2× 超采样下才不会糊。
    """
    _rounded_rect(
        draw,
        (int(x), int(y0), int(x + width), int(y1)),
        radius=max(1, int(width) // 2),
        fill=color,
    )


# ------------------------------------------------------------------ 卡片渲染


def _index_label(index: int, *, style: str) -> str:
    """序号徽标文案。两位数字补零（``01`` 比 ``1`` 有节奏感）。

    超过 99 章不补零（``100`` 本身就是三位，补了反而错位）。
    """
    number = max(1, int(index))
    return f"{number:02d}" if number < 100 else str(number)


def render_chapter_card(
    entry: ChapterHudEntry,
    *,
    width: int,
    height: int,
    style: str = "dark",
    position: str = "top_left",
) -> tuple[Image.Image, int, int]:
    """渲染章首大卡，返回 ``(RGBA 图, 左上角 x, 左上角 y)``。

    版式（从左到右）：

    ```
    ┃ 01            ← 序号（小号、强调色）
    ┃ 主标题第一行    ← 标题（大号、粗体、最多 2 行）
    ┃ 主标题第二行
    ┃ 副标题一行      ← 副标题（小号、柔灰、最多 2 行，留空则整块不画）
    ```

    左侧那条是强调竖条，高度跟随内容块（不是固定值）——内容只有一行时竖条
    也短，卡片才显得紧凑而不是「下面空一块」。

    **副标题留空时**：整块不画，卡片高度随之收紧。这是 Q7 明确要求的
    「退化为单行标题卡，绝不留空行」。
    """
    lay = layout_for(width, height, position=position, style=style)
    pal = _palette(style)
    minimal = style == "minimal"
    pos = position if position in HUD_POSITIONS else HUD_POSITIONS[0]
    portrait = _is_portrait(lay.width, lay.height)
    base_w, base_h = BASE_PORTRAIT if portrait else BASE_LANDSCAPE
    factor = max(0.25, min(lay.width, lay.height) / float(min(base_w, base_h)))
    margin_x = int(round((44 if portrait else 56) * factor))

    title_font = _load_font(True, lay.title_size)
    sub_font = _load_font(False, lay.subtitle_size)
    index_font = _load_font(False, lay.index_size)

    bar = lay.bar_width
    gap_bar = max(6, lay.pad // 2)
    inner_left = bar + gap_bar
    pad_x = lay.pad if not minimal else max(6, lay.pad // 3)
    text_limit = max(1, lay.max_width - inner_left - pad_x * 2)

    index_text = _index_label(entry.index, style=style)
    title_lines = _wrap_to_width(title_font, entry.title, text_limit, max_lines=2)
    subtitle_lines = (
        _wrap_to_width(sub_font, entry.subtitle, text_limit, max_lines=2)
        if str(entry.subtitle or "").strip()
        else []
    )

    line_h_title = int(round(lay.title_size * 1.32))
    line_h_sub = int(round(lay.subtitle_size * 1.42))
    index_h = int(round(lay.index_size * 1.25))

    content_h = index_h
    if title_lines:
        content_h += int(round(lay.title_size * 0.22)) + line_h_title * len(title_lines)
    if subtitle_lines:
        content_h += int(round(lay.subtitle_size * 0.36)) + line_h_sub * len(subtitle_lines)

    # 自适应宽度：短标题紧凑不拖一条空尾巴，长标题封顶 max_width
    max_text_w = max(
        [_text_width(index_font, index_text)]
        + [_text_width(title_font, line) for line in title_lines]
        + [_text_width(sub_font, line) for line in subtitle_lines]
    )
    min_card_w = min(lay.max_width, int(round(300 * factor)))
    card_w = min(lay.max_width, max(min_card_w, int(round(max_text_w)) + inner_left + pad_x * 2))
    pad_y = lay.pad if not minimal else max(8, lay.pad // 2)
    card_h = content_h + pad_y * 2

    # 2× 超采样画布：所有坐标与字号均乘 SUPERSAMPLE，最后 LANCZOS 缩回 1× 保证锐利无锯齿。
    ss = SUPERSAMPLE
    title_font_ss = _load_font(True, lay.title_size * ss)
    sub_font_ss = _load_font(False, lay.subtitle_size * ss)
    index_font_ss = _load_font(False, lay.index_size * ss)

    canvas = Image.new("RGBA", (card_w * ss, card_h * ss), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)

    if not minimal:
        _rounded_rect(
            draw,
            (0, 0, card_w * ss - 1, card_h * ss - 1),
            radius=lay.radius * ss,
            fill=pal["bg"],
            outline=pal["border"],
            width=max(1, ss),
        )

    bar_x = pad_x * ss
    bar_top = pad_y * ss
    bar_bottom = bar_top + content_h * ss
    text_x = (pad_x + inner_left) * ss

    def _draw_foreground(target_draw: ImageDraw.ImageDraw, *, shadow_mode: bool = False) -> None:
        ox = int(round(1.5 * ss)) if shadow_mode else 0
        oy = int(round(2.0 * ss)) if shadow_mode else 0
        sc = (0, 0, 0, 185)
        _draw_bar(
            target_draw,
            x=bar_x + ox,
            y0=bar_top + oy,
            y1=bar_bottom + oy,
            width=bar * ss,
            color=sc if shadow_mode else pal["accent"],
        )
        cur = pad_y * ss
        target_draw.text(
            (text_x + ox, cur + oy),
            index_text,
            font=index_font_ss,
            fill=sc if shadow_mode else pal["index"],
        )
        cur += index_h * ss
        if title_lines:
            cur += int(round(lay.title_size * 0.22)) * ss
            for line in title_lines:
                target_draw.text(
                    (text_x + ox, cur + oy),
                    line,
                    font=title_font_ss,
                    fill=sc if shadow_mode else pal["title"],
                )
                cur += line_h_title * ss
        if subtitle_lines:
            cur += int(round(lay.subtitle_size * 0.36)) * ss
            for line in subtitle_lines:
                target_draw.text(
                    (text_x + ox, cur + oy),
                    line,
                    font=sub_font_ss,
                    fill=sc if shadow_mode else pal["subtitle"],
                )
                cur += line_h_sub * ss

    if minimal:
        # 极简纯字：仅对文字与细竖线做柔光文字阴影，底面完全透明通透
        shadow_layer = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
        _draw_foreground(ImageDraw.Draw(shadow_layer), shadow_mode=True)
        shadow_layer = shadow_layer.filter(ImageFilter.GaussianBlur(max(2, int(round(3 * ss)))))
        canvas.alpha_composite(shadow_layer)
        draw = ImageDraw.Draw(canvas)

    _draw_foreground(draw, shadow_mode=False)

    card = canvas.resize((card_w, card_h), Image.LANCZOS)
    x = margin_x if pos == "top_left" else max(0, lay.width - card_w - margin_x)
    return card, x, lay.y


def render_mini_pill(
    entry: ChapterHudEntry,
    *,
    width: int,
    height: int,
    style: str = "dark",
    position: str = "top_left",
) -> tuple[Image.Image, int, int]:
    """渲染迷你常驻角标，返回 ``(RGBA 图, 左上角 x, 左上角 y)``。

    单行胶囊：``┃ 01 · 章节标题``。超长**省略号截断，绝不换行**——角标一旦
    变成两行就不再是「角标」而是第二个大卡了。

    **与大卡共享同一锚点**（``layout_for`` 的 ``x``/``y``），所以模式切换时
    视觉上角标是「大卡缩小原地留下」而不是「跳走了」，这是它不突兀的原因。
    """
    lay = layout_for(width, height, position=position, style=style)
    pal = _palette(style)
    minimal = style == "minimal"
    pos = position if position in HUD_POSITIONS else HUD_POSITIONS[0]
    portrait = _is_portrait(lay.width, lay.height)
    base_w, base_h = BASE_PORTRAIT if portrait else BASE_LANDSCAPE
    factor = max(0.25, min(lay.width, lay.height) / float(min(base_w, base_h)))
    margin_x = int(round((44 if portrait else 56) * factor))

    ss = SUPERSAMPLE
    pill_h = lay.pill_height
    # 角标字号比大卡标题小一档，清晰易读。
    text_size = max(10, int(round(lay.subtitle_size * 0.96)))
    font = _load_font(False, text_size)
    font_ss = _load_font(False, text_size * ss)
    bar = max(2, int(round(lay.bar_width * 0.85)))
    gap = max(6, int(round(lay.pad * 0.42)))
    pad_x = max(10, int(round(lay.pad * 0.65)))

    index_text = _index_label(entry.index, style=style)
    prefix = f"{index_text} · "
    title = str(entry.title or "").strip()

    inner_left = bar + gap
    max_w = max(80, int(lay.max_width * 0.72))
    text_limit = max(24, max_w - inner_left - pad_x * 2)
    body = prefix + title
    if _text_width(font, body) > text_limit:
        ellipsis = "…"
        keep = body
        while keep and _text_width(font, keep + ellipsis) > text_limit:
            keep = keep[:-1]
        body = (keep + ellipsis) if keep else ellipsis

    pill_w = int(round(_text_width(font, body))) + inner_left + pad_x * 2
    pill_w = max(60, min(max_w, pill_w))

    canvas = Image.new("RGBA", (pill_w * ss, pill_h * ss), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)

    if not minimal:
        _rounded_rect(
            draw,
            (0, 0, pill_w * ss - 1, pill_h * ss - 1),
            radius=(pill_h // 2) * ss,
            fill=pal["bg"],
            outline=pal["border"],
            width=max(1, ss),
        )

    bar_h = int(pill_h * 0.48)
    bar_top = (pill_h - bar_h) // 2
    bbox_ss = font_ss.getbbox(body)
    text_h_ss = bbox_ss[3] - bbox_ss[1]
    text_y_ss = int(round((pill_h * ss - text_h_ss) / 2.0 - bbox_ss[1]))
    text_x_ss = (pad_x + inner_left) * ss

    def _draw_pill_fg(target_draw: ImageDraw.ImageDraw, *, shadow_mode: bool = False) -> None:
        ox = int(round(1.5 * ss)) if shadow_mode else 0
        oy = int(round(2.0 * ss)) if shadow_mode else 0
        sc = (0, 0, 0, 185)
        _draw_bar(
            target_draw,
            x=pad_x * ss + ox,
            y0=bar_top * ss + oy,
            y1=(bar_top + bar_h) * ss + oy,
            width=bar * ss,
            color=sc if shadow_mode else pal["accent"],
        )
        target_draw.text(
            (text_x_ss + ox, text_y_ss + oy),
            body,
            font=font_ss,
            fill=sc if shadow_mode else pal["title"],
        )

    if minimal:
        shadow_layer = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
        _draw_pill_fg(ImageDraw.Draw(shadow_layer), shadow_mode=True)
        shadow_layer = shadow_layer.filter(ImageFilter.GaussianBlur(max(2, int(round(2.5 * ss)))))
        canvas.alpha_composite(shadow_layer)
        draw = ImageDraw.Draw(canvas)

    _draw_pill_fg(draw, shadow_mode=False)

    x = margin_x if pos == "top_left" else max(0, lay.width - pill_w - margin_x)
    return canvas.resize((pill_w, pill_h), Image.LANCZOS), x, lay.y


def render_overlay_png(
    path: str | Path,
    image: Image.Image,
) -> str:
    """把渲染结果落盘成 PNG。父目录不存在就建。返回路径字符串。"""
    target = Path(path)
    if target.parent and not target.parent.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
    image.save(str(target), format="PNG")
    return str(target)


def compose_preview(
    background: Image.Image,
    image: Image.Image,
    x: int,
    y: int,
) -> Image.Image:
    """把 overlay 贴到一张背景上，返回新图（**预览样张专用**）。

    成片走 FFmpeg 的 ``overlay`` 滤镜，不用这条路径；但预览样张要能让人
    直接看到「压在真实画面上的效果」，所以这里复刻一次 ``overlay`` 的语义
    （左上角对齐、alpha 合成）。**用的是同一张 PNG**，所以预览与成片一致。
    """
    canvas = background.convert("RGBA")
    canvas.alpha_composite(image.convert("RGBA"), (int(x), int(y)))
    return canvas


# ------------------------------------------------------------------ 时间重映射


def _coerce_chapter(item: Any, fallback_index: int) -> dict[str, Any] | None:
    """把一条章节（dict / (start, end, title) 序列）规整成内部形状。

    只认 ``start_ms`` / ``end_ms`` / ``title`` / ``subtitle``（``summary`` 与
    ``description`` 也当副标题的别名——AI 分析结果与用户手改用的是不同字段名，
    这里一次收口，下游不必到处 ``or``）。
    """
    if isinstance(item, dict):
        start = clip_ranges._as_int(item.get("start_ms"), 0)
        end = clip_ranges._as_int(item.get("end_ms"), 0)
        title = str(item.get("title") or item.get("label") or "").strip()
        subtitle = str(
            item.get("subtitle") or item.get("summary") or item.get("description") or ""
        ).strip()
    elif isinstance(item, (list, tuple)) and len(item) >= 2:
        start = clip_ranges._as_int(item[0], 0)
        end = clip_ranges._as_int(item[1], 0)
        title = str(item[2]).strip() if len(item) > 2 else ""
        subtitle = ""
    else:
        return None
    if end - start < 1:
        return None
    return {
        "start_ms": max(0, start),
        "end_ms": max(0, end),
        "title": title,
        "subtitle": subtitle,
        "index": fallback_index,
    }


def _timeline_offsets(ranges: Sequence[Any], crossfade_ms: int = 0) -> list[tuple[int, int, int]]:
    """每段在成片时间轴上的 ``(原片起点, 原片终点, 新轴起点)``。

    **与 :func:`clip_ranges.remap_segments_for_ranges` 逐字同一套累计偏移口径**：
    第 k 段的新轴起点 = ``sum(L_j for j < k) - k * crossfade``，夹到非负。
    字幕与 HUD 必须用同一套偏移，否则「字幕说第 3 章、HUD 说第 2 章」——
    这类错位用户一眼就能看见，而且极难归因。
    """
    norm = clip_ranges.normalize_ranges(ranges)
    fade = max(0, int(crossfade_ms or 0))
    out: list[tuple[int, int, int]] = []
    acc = 0
    for index, row in enumerate(norm):
        offset = max(0, acc - index * fade)
        out.append((int(row["start_ms"]), int(row["end_ms"]), offset))
        acc += int(row["end_ms"]) - int(row["start_ms"])
    return out


def timeline_duration_ms(ranges: Sequence[Any], *, crossfade_ms: int = 0) -> int:
    """多段拼接后的成片总时长（含交叉淡化吃掉的接缝）。"""
    norm = clip_ranges.normalize_ranges(ranges)
    if not norm:
        return 0
    fade = max(0, int(crossfade_ms or 0))
    total = sum(int(r["end_ms"]) - int(r["start_ms"]) for r in norm)
    total -= max(0, len(norm) - 1) * fade
    return max(0, total)


@dataclass(frozen=True)
class ChapterSlot:
    """一章在成片时间轴上的落位。

    ``start_ms`` 是这一章**在成片里第一次出现**的时刻（不是原片时刻）；
    ``span_ms`` 是它在成片里实际占用的总长（可能跨多个 range，也可能被剪得
    只剩一点）。``index`` 是展示序号（按成片顺序从 1 重新编号——原片的
    「第 5 章」被剪掉前 4 章后，观众看到的第一章就该是 01）。
    """

    index: int
    title: str
    subtitle: str
    start_ms: int
    span_ms: int


def map_chapters_to_timeline(
    chapters: Sequence[Any],
    ranges: Sequence[Any],
    *,
    crossfade_ms: int = 0,
) -> list[ChapterSlot]:
    """把原片坐标的章节落到去水/拼接后的成片时间轴上。

    规则（对应 Q6 的「章节空降简介 + 小节卡」）：

    1. **完全被剪掉的章节跳过**：它在成片里一秒都不出现，弹一张卡只会让观众
       困惑「这讲的是哪段」。
    2. **部分保留的章节从首次出现的时刻触发**：被剪掉的是开头的水段，观众
       看到的第一帧内容就是这一章，所以卡要跟着这个时刻。
    3. **序号按成片顺序重编**：原片第 5 章若前面全被剪掉，它就是成片的第 1 章。

    ``span_ms`` 用「这一章在成片里实际占用的总长」而不是「首次出现到下一章
    出现」——跨 range 的章节中间可能夹着别的内容，用后者会算错。
    """
    slots: list[ChapterSlot] = []
    offsets = _timeline_offsets(ranges, crossfade_ms)
    if not offsets:
        return slots

    norm: list[dict[str, Any]] = []
    for position, raw in enumerate(chapters or []):
        coerced = _coerce_chapter(raw, position + 1)
        if coerced is not None:
            norm.append(coerced)
    norm.sort(key=lambda row: (row["start_ms"], row["end_ms"]))

    next_index = 1
    for chapter in norm:
        c_start = int(chapter["start_ms"])
        c_end = int(chapter["end_ms"])
        first_ms: int | None = None
        span = 0
        for r_start, r_end, offset in offsets:
            clip_start = max(c_start, r_start)
            clip_end = min(c_end, r_end)
            if clip_end - clip_start < 1:
                continue
            mapped = offset + (clip_start - r_start)
            if first_ms is None or mapped < first_ms:
                first_ms = mapped
            span += clip_end - clip_start
        if first_ms is None or span < 1:
            continue  # 整章被剪掉：不弹卡
        slots.append(
            ChapterSlot(
                index=next_index,
                title=str(chapter["title"]),
                subtitle=str(chapter["subtitle"]),
                start_ms=int(first_ms),
                span_ms=int(span),
            )
        )
        next_index += 1
    slots.sort(key=lambda slot: slot.start_ms)
    return slots


#: 单个导出里 HUD 事件数超过此阈值时，改用 ``movie=`` 滤镜从 filter_complex 内部加载 PNG，
#: 不再往命令行追加海量 ``-loop 1 -i`` 参数（彻底解除 Windows 32,767 字符命令行上限与并发句柄压力）。
#: 小规模（≤16 张）维持 ``-loop 1 -i`` 以兼容既有命令形状。
MOVIE_SOURCE_THRESHOLD = 16


# ------------------------------------------------------------------ 事件生成


def remap_chapters_to_timeline(
    chapters: Sequence[Any],
    ranges: Sequence[Any],
    *,
    crossfade_ms: int = 0,
    mode: str = "chapter_card",
    duration_ms: int = HUD_DEFAULT_DURATION_SEC * 1000,
    style: str = "dark",
    position: str = "top_left",
    width: int = BASE_LANDSCAPE[0],
    height: int = BASE_LANDSCAPE[1],
    out_dir: str | Path,
    fade_in_ms: int = HUD_FADE_MS,
    fade_out_ms: int = HUD_FADE_MS,
) -> list[OverlayEvent]:
    """章节 → 成片时间轴上的 overlay 事件（**同时把 PNG 渲染落盘**）。

    两件事放在一个函数里，因为事件的 ``image_path`` 就是渲染产物，拆开调用方
    要自己维护「第几个章节对应哪个文件名」的映射，容易错位。

    时长规则（Q7 的两种模式）：

    - ``chapter_card``：每章开头弹 ``duration_ms``，之后不显示。
    - ``card_and_badge``：大卡 ``duration_ms``，随后迷你角标**无缝接到下一章
      开始或片尾**。若某章总时长比大卡停留还短（比如被剪得只剩 2 秒），
      大卡夹紧到这一章的实际长度，**绝不越界压到下一章**。

    ``duration_ms`` 先夹到 3–10 秒：小于 3 秒读不完标题，大于 10 秒观众会烦。
    """
    if mode not in HUD_MODES:
        mode = HUD_MODES[0]
    style = style if style in HUD_STYLES else HUD_STYLES[0]
    position = position if position in HUD_POSITIONS else HUD_POSITIONS[0]
    card_ms = _clamp_duration_ms(duration_ms)

    slots = map_chapters_to_timeline(chapters, ranges, crossfade_ms=crossfade_ms)
    if not slots:
        return []

    total_ms = timeline_duration_ms(ranges, crossfade_ms=crossfade_ms)
    directory = Path(out_dir)
    directory.mkdir(parents=True, exist_ok=True)

    events: list[OverlayEvent] = []
    for order, slot in enumerate(slots):
        # 下一章的起点（没有下一章就是片尾）——角标的结束时间靠它。
        next_start = slots[order + 1].start_ms if order + 1 < len(slots) else total_ms
        if total_ms > 0:
            next_start = min(next_start, total_ms)
        chapter_end = max(slot.start_ms, next_start)

        entry = ChapterHudEntry(index=slot.index, title=slot.title, subtitle=slot.subtitle)
        card, card_x, card_y = render_chapter_card(
            entry, width=width, height=height, style=style, position=position
        )
        card_path = directory / f"{order + 1:03d}_card.png"
        render_overlay_png(card_path, card)

        # 大卡时长：不超过这一章的实际长度（短章夹紧），也不越过下一章。
        card_end = slot.start_ms + card_ms
        card_end = min(card_end, chapter_end)
        if total_ms > 0:
            card_end = min(card_end, total_ms)
        if card_end <= slot.start_ms:
            continue
        events.append(
            OverlayEvent(
                image_path=str(card_path),
                x=int(card_x),
                y=int(card_y),
                start_ms=int(slot.start_ms),
                end_ms=int(card_end),
                fade_in_ms=max(0, int(fade_in_ms)),
                fade_out_ms=max(0, int(fade_out_ms)),
            )
        )

        if mode != "card_and_badge":
            continue
        # 角标从大卡结束接到下一章开始（或片尾）。夹紧后若没有剩余时间就不画。
        pill_start = card_end
        if chapter_end - pill_start < 200:  # 不足 0.2 秒的角标只会闪一下，不如不画
            continue
        pill, pill_x, pill_y = render_mini_pill(
            entry, width=width, height=height, style=style, position=position
        )
        pill_path = directory / f"{order + 1:03d}_pill.png"
        render_overlay_png(pill_path, pill)
        events.append(
            OverlayEvent(
                image_path=str(pill_path),
                x=int(pill_x),
                y=int(pill_y),
                start_ms=int(pill_start),
                end_ms=int(chapter_end),
                # 角标是「原地留下」而不是「新出现」，淡入淡出会看着像闪烁；
                # 但完全硬切又会在切换瞬间跳一下，所以给很短的淡变。
                fade_in_ms=min(160, max(0, int(fade_in_ms))),
                fade_out_ms=min(160, max(0, int(fade_out_ms))),
            )
        )

    events.sort(key=lambda item: (item.start_ms, item.end_ms))
    return events


def _clamp_duration_ms(value: Any) -> int:
    """停留秒数夹到 3–10 秒。非数字/非法值回默认。"""
    try:
        ms = int(value)
    except (TypeError, ValueError):
        return HUD_DEFAULT_DURATION_SEC * 1000
    if ms <= 0:
        return HUD_DEFAULT_DURATION_SEC * 1000
    return max(HUD_DURATION_MIN_SEC * 1000, min(HUD_DURATION_MAX_SEC * 1000, ms))


# ------------------------------------------------------------------ FFmpeg 合成


def _overlay_input_args(event: OverlayEvent, *, fps: float) -> list[str]:
    """一个 overlay 事件的输入参数。

    **必须带 ``-t`` 把图片流限长。** ``-loop 1 -i card.png`` 是一个**无限**图像流；
    不封顶的话 FFmpeg 会一直读一直编，直到磁盘写满或人手动中断——这是本模块
    最容易踩的坑，实测确认过：不加 ``-t`` 的 12 秒成片会一路编码下去不退出。

    ``-framerate`` 与成片帧率对齐，避免 image2 默认 25fps 与 30fps 输出之间
    产生时基抖动（抖动本身不致命，但会让淡入淡出落在非整数帧上，观感略毛）。
    """
    span = max(1, event.span_ms) / 1000.0
    return [
        "-loop",
        "1",
        "-framerate",
        f"{max(1.0, float(fps)):.6f}",
        "-t",
        f"{span:.3f}",
        "-i",
        str(event.image_path),
    ]


def _overlay_fade_and_shift_steps(event: OverlayEvent) -> list[str]:
    """淡入淡出 + 时间平移：与输入来源（``-i`` 或 ``movie=``）无关的公共尾部。"""
    fade_in = max(0, int(event.fade_in_ms)) / 1000.0
    fade_out = max(0, int(event.fade_out_ms)) / 1000.0
    span = max(0.001, event.span_ms / 1000.0)
    start = max(0, int(event.start_ms)) / 1000.0

    steps: list[str] = []
    if fade_in > 0:
        steps.append(f"fade=t=in:st=0:d={fade_in:.3f}:alpha=1")
    if fade_out > 0:
        # 淡出从「总时长 - 淡出长度」开始；两者相加超过总长时夹到 0。
        out_start = max(0.0, span - fade_out)
        steps.append(f"fade=t=out:st={out_start:.3f}:d={fade_out:.3f}:alpha=1")
    steps.append(f"setpts=PTS+{start:.3f}/TB")
    return steps


def _overlay_apply_chain(
    event: OverlayEvent,
    *,
    index: int,
    base_label: str,
) -> tuple[str, str, str]:
    start = max(0, int(event.start_ms)) / 1000.0
    end = max(start + 0.001, int(event.end_ms) / 1000.0)
    ov_label = f"[ov{index}]"
    next_label = f"[vhud{index}]"
    window = "between(t," + f"{start:.3f}" + "," + f"{end:.3f}" + ")"
    overlay_line = (
        f"{base_label}{ov_label}overlay="
        f"x={int(event.x)}:y={int(event.y)}"
        f":eof_action=pass:enable='" + window + "'" + next_label
    )
    return ov_label, next_label, overlay_line


def _overlay_event_chain(
    event: OverlayEvent,
    *,
    index: int,
    base_label: str,
    input_index: int,
) -> tuple[list[str], str]:
    """单个事件的滤镜链：淡入淡出 → 时间平移 → overlay → 输出标签。

    **顺序很关键**：``fade`` 必须在 ``setpts`` **之前**。fade 的时间参数是相对
    该输入流自身的 PTS，图片流的 PTS 从 0 开始，所以 ``st=0`` 就是「这张图刚出现」；
    若先 ``setpts`` 平移再 fade，``st`` 就得写绝对时间，一旦算错淡变会落在窗口外，
    表现为「卡片直接硬切出现」（实测踩过：写成绝对时间时第 2 章完全不淡入）。

    ``enable`` 的 ``between(t,S,E)`` 是**第二道保险**：即使 ``eof_action=pass`` 与
    ``setpts`` 的配合在某些 FFmpeg 版本上表现不同，``enable`` 也保证这张图只在
    自己的窗口内被画上去。两道保险同时失效的概率极低，代价只是多一个表达式。
    """
    steps = ["format=rgba", *_overlay_fade_and_shift_steps(event)]
    ov_label, next_label, overlay_line = _overlay_apply_chain(
        event, index=index, base_label=base_label
    )
    chains = [f"[{input_index}:v]" + ",".join(steps) + ov_label, overlay_line]
    return chains, next_label


def _overlay_movie_event_chain(
    event: OverlayEvent,
    *,
    index: int,
    base_label: str,
    fps: float,
) -> tuple[list[str], str]:
    """用 ``movie=`` 源滤镜在 filter_complex 内部加载单张 PNG（不占命令行 ``-i``）。

    大章长录播往往有几十到上百张章节卡/角标：全走 ``-loop 1 -i`` 会把 FFmpeg 命令行
    撑爆 Windows 32,767 字符硬上限（``WinError 206``），同时并发打开几十上百路输入。
    走 ``movie=`` + ``loop=loop=N-1:size=1`` 配合执行层外置 filtergraph 脚本：
    无论 88 张还是 500 张卡，命令行长度恒定在几百字符，且只缓存单帧内存。
    """
    from ..infra.ffmpeg import filter_path

    safe_fps = max(1.0, float(fps or 0.0) or 30.0)
    span = max(0.001, event.span_ms / 1000.0)
    frame_count = max(1, int(round(span * safe_fps)))
    steps = [
        f"movie={filter_path(event.image_path)}",
        "format=rgba",
        f"loop=loop={frame_count - 1}:size=1:start=0",
        "settb=AVTB",
        f"setpts=N/({safe_fps:.6f}*TB)",
        *_overlay_fade_and_shift_steps(event),
    ]
    ov_label, next_label, overlay_line = _overlay_apply_chain(
        event, index=index, base_label=base_label
    )
    chains = [",".join(steps) + ov_label, overlay_line]
    return chains, next_label


def build_overlay_filter_chains(
    base_video_label: str,
    events: Sequence[OverlayEvent],
    first_input_index: int,
    *,
    fps: float = 30.0,
    output_label: str = "[vhud]",
    use_movie_source: bool | None = None,
) -> tuple[list[str], list[str], str]:
    """把事件列表翻成 ``(额外输入参数, 滤镜链列表, 输出标签)``。

    ``base_video_label`` 是**已经做完画幅裁剪/竖屏追踪**的那一路（比如 ``[vpre]``
    或 ``[vout]``）。合成顺序铁律：画幅 → HUD → 硬字幕。HUD 若在字幕之后叠，
    半透明卡底会把字幕染灰；若在画幅裁剪之前叠，9:16 裁切会把卡片裁掉一半。

    没有事件时返回 ``([], [], base_video_label)``——调用方可以无脑拼，不必先判空。
    事件数超过 :data:`MOVIE_SOURCE_THRESHOLD` 时默认切到 ``movie=`` 源滤镜，避免
    海量 ``-i`` 撑爆 Windows 命令行。
    """
    items = [item for item in (events or []) if item.span_ms > 0 and item.image_path]
    if not items:
        return [], [], base_video_label

    # 按层 + 时间排序：同一时刻多个 overlay 时，先画的在下面。目前只有 hud 一层，
    # 但排序规则先定好，Phase 3 加注释层时不用改这里。
    items = sorted(items, key=lambda item: (item.layer, item.start_ms, item.end_ms))
    via_movie = (
        len(items) > MOVIE_SOURCE_THRESHOLD if use_movie_source is None else bool(use_movie_source)
    )

    input_args: list[str] = []
    chains: list[str] = []
    label = base_video_label
    for order, event in enumerate(items):
        if via_movie:
            event_chains, label = _overlay_movie_event_chain(
                event,
                index=order + 1,
                base_label=label,
                fps=fps,
            )
        else:
            input_args += _overlay_input_args(event, fps=fps)
            event_chains, label = _overlay_event_chain(
                event,
                index=order + 1,
                base_label=label,
                input_index=first_input_index + order,
            )
        chains += event_chains
    if output_label and label != base_video_label:
        chains.append(f"{label}null{output_label}")
        label = output_label
    return input_args, chains, label


def describe(
    *,
    mode: str = "chapter_card",
    style: str = "dark",
    position: str = "top_left",
    duration_ms: int = HUD_DEFAULT_DURATION_SEC * 1000,
    chapter_count: int = 0,
) -> str:
    """给人看的一句说明，写进导出结果与界面。"""
    bits: list[str] = []
    mode_name = "章首大卡" if mode != "card_and_badge" else "章首大卡 + 迷你角标"
    bits.append(f"章节 HUD：{mode_name}")
    if chapter_count > 0:
        bits.append(f"{chapter_count} 章")
    bits.append(f"停留 {_clamp_duration_ms(duration_ms) // 1000} 秒")
    style_name = {"dark": "暗色卡片", "light": "浅色卡片", "minimal": "极简纯字"}
    bits.append(style_name.get(style, style_name["dark"]))
    position_name = {"top_left": "左上", "top_right": "右上"}
    bits.append(position_name.get(position, position_name["top_left"]))
    return "；".join(bits)
