"""自动折行：中文长句不许横向冲出画面。

**这组用例守的是一个实测出来的真 bug。** libass 只对「按空格分词」的文本折行，
中文没有空格，整句被当成一个不可断的词——1280x720 下一句 44 字中文，渲染结果
横跨 x=0..1279（整幅贴边、两端被裁），同一句英文却正常折成两行。

所以折行由 ``format_ass`` 自己做，这些用例把它钉在三个层面：

1. **文本层**：折出来的每行估宽不超过可用宽度，且不丢字、不乱序；
2. **排版层**：禁首标点不落到行首、手写换行保留、超长单词硬折不截断；
3. **接口层**：``width`` 决定 ``PlayResX``；不给 ``width`` 时默认路径逐字不变
   （老调用方与老成片不受影响）。
"""

from __future__ import annotations

import pytest

from video_workbench.core import styles as styles_core
from video_workbench.core.subtitles import (
    _NO_LINE_START,
    ass_style_records,
    format_ass,
    normalize,
    text_width_px,
    tokenize_for_wrap,
    wrap_limit_px,
    wrap_text,
)

#: 44 个汉字。实测在 1280x720 / 字号 54 下不折行会撑满整幅（x=0..1279）。
LONG_ZH = "这是一个非常长的中文字幕句子用来测试自动折行功能是否真的生效并且绝对不会横向溢出画面"
LONG_EN = (
    "This is a very long English subtitle sentence used to verify that automatic "
    "line wrapping actually works correctly"
)


def dialogue_of(text: str) -> str:
    """从 ASS 里取出 Dialogue 正文。

    ASS 的 Dialogue 行有 10 个逗号分隔字段（Layer,Start,End,Style,Name,MarginL,
    MarginR,MarginV,Effect,Text），**正文是第 10 个**。用 split(",,", 1) 会在
    "Name,," 那处断开，把 MarginL/MarginR/MarginV 一起带进正文——测试辅助函数
    自己算错，比被测代码算错更难发现。
    """
    line = next(raw for raw in text.splitlines() if raw.startswith("Dialogue:"))
    return line.split(",", 9)[9]


def body_lines(text: str) -> list[str]:
    """Dialogue 正文按 ``\\N`` 切开，去掉行内覆盖标签。"""
    import re

    body = re.sub(r"\{[^}]*\}", "", dialogue_of(text))
    return [part for part in body.split("\\N")]


# ------------------------------------------------------------------ 文本层
def test_long_chinese_is_wrapped_into_multiple_lines():
    """不折行时这里只有一行，且它宽到装不下——这正是 bug 的形态。"""
    ass = format_ass(normalize([{"start_ms": 0, "end_ms": 2000, "text": LONG_ZH}]))
    lines = body_lines(ass)
    assert len(lines) > 1, f"中文长句没有被折行：{lines}"
    # 逐行拼回去必须与原文逐字相同：折行不许吞字、不许改字、不许调序。
    assert "".join(lines) == LONG_ZH


def test_each_wrapped_line_fits_the_usable_width():
    """每行的**估宽**都必须落在可用宽度内，否则折行等于没做。"""
    style = styles_core.default_preset()
    rec = ass_style_records(style, height=720)[0]
    limit = wrap_limit_px(rec, 1280)
    lines = wrap_text(LONG_ZH, limit, size=rec["size"], scale_x=rec["scale_x"], spacing=0)
    for line in lines:
        width = text_width_px(line, size=rec["size"], scale_x=rec["scale_x"])
        assert width <= limit * 1.08, f"{line!r} 估宽 {width:.1f} 超过可用 {limit:.1f}"


def test_english_wraps_on_word_boundaries():
    """英文按词折：不许把一个单词从中间劈开（除非它自己就超宽）。"""
    lines = wrap_text(LONG_EN, 700.0, size=54, scale_x=100)
    assert len(lines) > 1
    words = LONG_EN.split()
    rebuilt: list[str] = []
    for line in lines:
        rebuilt.extend(line.split())
    assert rebuilt == words, "英文折行改变了词序或劈开了单词"


def test_no_character_is_lost_or_reordered():
    """中英混排：折完拼回去必须与原串（去空白）逐字一致。"""
    mixed = "我们用 Libass 渲染字幕时 WrapStyle 设成 0 就不会自动折行"
    lines = wrap_text(mixed, 300.0, size=54, scale_x=100)
    assert "".join("".join(lines).split()) == "".join(mixed.split())


# ------------------------------------------------------------------ 排版层
def test_punctuation_never_starts_a_line():
    """禁首标点必须贴住前一个字：折在逗号前时，逗号要留在上一行。"""
    text = "第一段话说完了，第二段话又开始了，第三段话继续说下去，第四段话还没完"
    checked = 0
    for limit in (60.0, 90.0, 120.0, 150.0, 180.0, 240.0):
        lines = wrap_text(text, limit, size=54, scale_x=100)
        assert lines, f"limit={limit} 折出了空结果"
        # 折行不许把字吞掉：这是「标点被抢回本行」的前提，不然抢回的是空行。
        assert "".join(lines) == text, f"limit={limit} 折行后文本对不上"
        for line in lines[1:]:
            checked += 1
            assert line[0] not in _NO_LINE_START, f"limit={limit} 时 {line!r} 以标点开头"
    assert checked > 0, "没有一个 limit 折出多行，这条用例没验到东西"


def test_written_line_breaks_are_preserved():
    r"""用户手写的 ``\\N`` 是排版意图，折行不许把它抹平或合并。"""
    ass = format_ass(normalize([{"start_ms": 0, "end_ms": 2000, "text": "上一句\\N下一句"}]))
    lines = body_lines(ass)
    assert lines == ["上一句", "下一句"]


def test_overlong_word_is_hard_cut_not_truncated():
    """单个超宽 token 硬折：**完整显示**，一个字符都不许丢。"""
    word = "Supercalifragilisticexpialidocious"
    lines = wrap_text(word, 100.0, size=54, scale_x=100)
    assert len(lines) > 1
    assert "".join(lines) == word


def test_tokenizer_keeps_latin_words_whole():
    """切分策略：西文整词、空白独立、CJK 逐字——这是折行成立的前提。"""
    tokens = tokenize_for_wrap("你好 world")
    assert "world" in tokens
    assert "你" in tokens and "好" in tokens


# ------------------------------------------------------------------ 双语
def test_bilingual_switches_style_once_after_primary_block():
    """样式切换只能插一次，且必须在主字幕**整块之后**。

    折行引入的新风险：主字幕折成 2 行时，若在第一个 ``\\N`` 后就插
    ``\\rSecondary``，主字幕第 2 行会被染成副字幕的字号。
    """
    style = styles_core.default_preset()
    ass = format_ass(
        normalize([{"start_ms": 0, "end_ms": 2000, "lines": [LONG_ZH, LONG_EN]}]),
        style=style,
        height=1080,
        width=1920,
    )
    body = dialogue_of(ass)
    assert body.count("\\rSecondary") == 1
    head, _, tail = body.partition("\\rSecondary")
    # 主字幕那一块里不许再出现样式切换；副字幕那一块也不许。
    assert "\\r" not in head.replace("\\rSecondary", "")
    assert tail.strip()


def test_bilingual_both_languages_are_wrapped():
    """主副两条都要折：只折主字幕会让副字幕照样溢出。"""
    style = styles_core.default_preset()
    ass = format_ass(
        normalize([{"start_ms": 0, "end_ms": 2000, "lines": [LONG_ZH, LONG_EN]}]),
        style=style,
        height=1080,
        width=1920,
    )
    body = dialogue_of(ass)
    head, _, tail = body.partition("\\rSecondary")
    assert len(head.split("\\N")) > 1, "主字幕没折行"
    assert len(tail.split("\\N")) > 1, "副字幕没折行"


# ------------------------------------------------------------------ 接口层
@pytest.mark.parametrize(
    ("width", "height"), [(1280, 720), (1920, 1080), (720, 1280), (1080, 1920)]
)
def test_width_drives_play_res(width, height):
    """``width`` 必须原样写进 PlayResX——折行按它算，写错就是按假宽度折。"""
    ass = format_ass(
        normalize([{"start_ms": 0, "end_ms": 2000, "text": "短"}]), height=height, width=width
    )
    assert f"PlayResX: {width}" in ass
    assert f"PlayResY: {height}" in ass


def test_portrait_needs_explicit_width():
    """竖屏的宽度不能从高度反推。

    **这是第二个真 bug**：横屏样式（参考画幅 16:9）配 ``height=1920`` 且不给
    ``width`` 时，PlayResX 会被反推成 3413，于是 1080 宽的画面按 3413 的假宽度
    折行——只折成两行，实际上照样溢出。竖屏调用点必须显式传 1080。
    """
    style = styles_core.default_preset()  # 参考画幅是 landscape
    segs = normalize([{"start_ms": 0, "end_ms": 2000, "text": LONG_ZH}])
    wrong = format_ass(segs, style=style, height=1920)
    assert "PlayResX: 3413" in wrong, "反推宽度这一行为变了，本用例的前提要重写"
    right = format_ass(segs, style=style, height=1920, width=1080)
    assert "PlayResX: 1080" in right
    assert len(body_lines(right)) > len(body_lines(wrong)), "给了真实宽度反而折得更少"


def test_narrower_canvas_wraps_more():
    """同样的文本，画布越窄折出来的行数越多（折行真的跟着宽度走）。"""
    segs = normalize([{"start_ms": 0, "end_ms": 2000, "text": LONG_ZH}])
    style = styles_core.default_preset()
    wide = format_ass(segs, style=style, height=1080, width=1920)
    narrow = format_ass(segs, style=style, height=1080, width=720)
    assert len(body_lines(narrow)) > len(body_lines(wide))


# ------------------------------------------------------------------ 默认路径不回归
def test_default_call_keeps_legacy_play_res():
    """无 style / 无 height / 无 width 的裸调用必须还是 1280x720。

    ``tests/wb/test_translator.py`` 与老调用方都按这个断言，改默认值会让
    「升级后老成片突然变样」。
    """
    ass = format_ass(normalize([{"start_ms": 0, "end_ms": 2000, "text": "你好"}]))
    assert "PlayResX: 1280" in ass
    assert "PlayResY: 720" in ass


def test_short_text_is_not_touched():
    """短句不该被折行「顺手改掉」：不超宽就逐字原样输出。"""
    ass = format_ass(normalize([{"start_ms": 0, "end_ms": 2000, "text": "你好世界"}]))
    assert body_lines(ass) == ["你好世界"]


def test_legacy_v1_style_still_scales():
    """v1 平铺样式走老映射：720 基准字号 54，1080 变 81。"""
    from video_workbench.core.subtitles import format_ass as fa

    def size_field(text: str) -> int:
        line = next(raw for raw in text.splitlines() if raw.startswith("Style:"))
        return int(line.split(",")[2])

    segs = normalize([{"start_ms": 0, "end_ms": 2000, "text": "短"}])
    assert size_field(fa(segs, height=720)) == 54
    assert size_field(fa(segs, height=1080)) == 81


def test_monolingual_ass_respects_primary_margin_v_and_bilingual_lifts_it():
    """单语内容在 v2 original_top/translated_top 下严格遵守 primary.margin_v，双语仍抬高。"""
    style = styles_core.default_preset()
    style["primary"]["margin_v"] = 12
    style["secondary"]["margin_v"] = 20
    style["secondary"]["size"] = 40
    style["vertical_gap"] = 10

    mono_ass = format_ass(
        normalize([{"start_ms": 0, "end_ms": 2000, "text": "单语字幕"}]),
        style=style,
        height=1080,
    )
    mono_styles = [line for line in mono_ass.splitlines() if line.startswith("Style:")]
    assert len(mono_styles) == 1
    assert int(mono_styles[0].split(",")[21]) == 12

    bi_ass = format_ass(
        normalize([{"start_ms": 0, "end_ms": 2000, "text": "中文", "lines": ["中文", "English"]}]),
        style=style,
        height=1080,
    )
    bi_styles = [line for line in bi_ass.splitlines() if line.startswith("Style:")]
    assert len(bi_styles) == 2
    assert int(bi_styles[0].split(",")[21]) == 20 + 40 + 10


def test_border_style_1_vs_3_and_monolingual_blur_alpha_tags():
    """BorderStyle=1 不发 \\3a 且用 outline_color/opacity；BorderStyle=3 用 background_*；单语保留 \\blur/\\alpha。"""
    style_bs1 = styles_core.default_preset()
    style_bs1["primary"]["border_style"] = 1
    style_bs1["primary"]["outline_color"] = "#112233"
    style_bs1["primary"]["outline_opacity"] = 1.0
    style_bs1["primary"]["background_color"] = "#445566"
    style_bs1["primary"]["background_opacity"] = 0.5
    style_bs1["primary"]["opacity"] = 0.8
    style_bs1["primary"]["blur"] = 2.0

    ass_bs1 = format_ass(
        normalize([{"start_ms": 0, "end_ms": 2000, "text": "描边模式"}]),
        style=style_bs1,
        height=1080,
    )
    style_line_1 = next(line for line in ass_bs1.splitlines() if line.startswith("Style:"))
    cols_1 = style_line_1.split(",")
    # OutlineColour = &H00332211 (100% 不透明，不被 background_opacity=0.5 污染)
    assert cols_1[5] == "&H00332211"
    assert cols_1[15] == "1"
    dialogue_1 = next(line for line in ass_bs1.splitlines() if line.startswith("Dialogue:"))
    assert "\\3a" not in dialogue_1
    assert "\\alpha" in dialogue_1
    assert "\\blur2" in dialogue_1

    style_bs3 = styles_core.default_preset()
    style_bs3["primary"]["border_style"] = 3
    style_bs3["primary"]["background_color"] = "#112233"
    style_bs3["primary"]["background_opacity"] = 0.6
    style_bs3["primary"]["outline_color"] = "#FF0000"
    style_bs3["primary"]["outline_opacity"] = 1.0

    ass_bs3 = format_ass(
        normalize([{"start_ms": 0, "end_ms": 2000, "text": "底框模式"}]),
        style=style_bs3,
        height=1080,
    )
    style_line_3 = next(line for line in ass_bs3.splitlines() if line.startswith("Style:"))
    cols_3 = style_line_3.split(",")
    # alpha=0.6 -> aa = round(0.4*255) = 102 = 0x66 -> &H66332211
    assert cols_3[5] == "&H66332211"
    assert cols_3[15] == "3"
    dialogue_3 = next(line for line in ass_bs3.splitlines() if line.startswith("Dialogue:"))
    assert "\\3a" not in dialogue_3
