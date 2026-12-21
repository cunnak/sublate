"""Tests for video_workbench.core.hud_overlay and audio_mix loudnorm."""

from __future__ import annotations

from pathlib import Path

from video_workbench.core import audio_mix, hud_overlay, reframe


def test_render_chapter_card_three_styles_and_empty_subtitle():
    full = hud_overlay.ChapterHudEntry(
        index=1,
        title="第一章：为什么大厂绩效制度总是越改越卷",
        subtitle="拆解激励相容、信息不对称与组织内耗的底层机制",
    )
    compact = hud_overlay.ChapterHudEntry(index=2, title="纯标题退化测试", subtitle="")

    for style in hud_overlay.HUD_STYLES:
        img_full, x, y = hud_overlay.render_chapter_card(
            full, width=1920, height=1080, style=style, position="top_left"
        )
        img_compact, cx, cy = hud_overlay.render_chapter_card(
            compact, width=1920, height=1080, style=style, position="top_left"
        )
        assert img_full.mode == "RGBA"
        assert img_full.width > 200 and img_full.height > 60
        assert x >= 40 and y >= 30
        assert img_compact.height < img_full.height, f"{style}: empty subtitle must shrink height"
        assert cx == x and cy == y


def test_render_mini_pill_top_right_aligns_to_right_margin():
    entry = hud_overlay.ChapterHudEntry(index=3, title="核心机制拆解", subtitle="不会出现在角标中")
    pill, x, y = hud_overlay.render_mini_pill(
        entry, width=1920, height=1080, style="dark", position="top_right"
    )
    assert pill.mode == "RGBA"
    assert pill.height == 46
    # 右缘距离画布右边界应等于 1080p 横屏安全边距 56px
    assert x + pill.width == 1920 - 56
    assert y == 48


def test_portrait_layout_respects_safe_top():
    entry = hud_overlay.ChapterHudEntry(
        index=1,
        title="竖屏安全区验证",
        subtitle="顶部避开平台 UI，底部远离硬字幕区域",
    )
    card, x, y = hud_overlay.render_chapter_card(
        entry, width=1080, height=1920, style="dark", position="top_left"
    )
    assert y >= reframe.SAFE_TOP
    assert x >= 40
    assert x + card.width <= 1080 - 40
    assert y + card.height < 1920 - reframe.SAFE_BOTTOM


def test_remap_chapters_skips_dropped_and_clamps_short_chapter(tmp_path: Path):
    chapters = [
        {"start_ms": 0, "end_ms": 4000, "title": "被剪掉的开场", "subtitle": ""},
        {"start_ms": 10000, "end_ms": 18000, "title": "保留第一章", "subtitle": "要点一"},
        {"start_ms": 20000, "end_ms": 22000, "title": "极短第二章", "subtitle": "只有两秒"},
    ]
    ranges = [
        {"start_ms": 12000, "end_ms": 18000},  # 6s（切掉前 2s 水段）
        {"start_ms": 20000, "end_ms": 22000},  # 2s
    ]
    events = hud_overlay.remap_chapters_to_timeline(
        chapters,
        ranges,
        crossfade_ms=0,
        mode="card_and_badge",
        duration_ms=4000,
        style="dark",
        position="top_left",
        width=1920,
        height=1080,
        out_dir=tmp_path,
    )
    # 第一章：0..4000 大卡 + 4000..6000 角标；第二章：6000..8000 大卡（被 2s 夹紧，无角标）
    assert len(events) == 3
    assert (events[0].start_ms, events[0].end_ms) == (0, 4000)
    assert (events[1].start_ms, events[1].end_ms) == (4000, 6000)
    assert (events[2].start_ms, events[2].end_ms) == (6000, 8000)
    for ev in events:
        assert Path(ev.image_path).is_file()


def test_build_overlay_filter_chains_orders_fade_before_setpts(tmp_path: Path):
    p1 = tmp_path / "c1.png"
    p1.write_bytes(b"png")
    ev = hud_overlay.OverlayEvent(
        image_path=str(p1), x=56, y=48, start_ms=6000, end_ms=10000, fade_in_ms=300, fade_out_ms=300
    )
    in_args, chains, out_label = hud_overlay.build_overlay_filter_chains(
        "[vpre]", [ev], first_input_index=1, fps=30.0
    )
    assert "-loop" in in_args and "-t" in in_args
    assert "4.000" in in_args
    joined = ";".join(chains)
    assert joined.index("fade=t=in:st=0:d=0.300:alpha=1") < joined.index("setpts=PTS+6.000/TB")
    assert "between(t,6.000,10.000)" in joined
    assert out_label == "[vhud]"


def test_remap_chapters_uses_short_cache_filenames(tmp_path: Path):
    """HUD 缓存 PNG 使用短编号名（001_card.png / 001_pill.png），避免超长中文标题撑长路径。"""
    chapters = [
        {
            "start_ms": 0,
            "end_ms": 10_000,
            "title": "这是一个非常非常长的中文标题用来测试缓存路径不会带上整段汉字",
            "subtitle": "",
        }
    ]
    events = hud_overlay.remap_chapters_to_timeline(
        chapters,
        [{"start_ms": 0, "end_ms": 10_000}],
        mode="card_and_badge",
        duration_ms=4_000,
        out_dir=tmp_path,
    )
    assert [Path(ev.image_path).name for ev in events] == ["001_card.png", "001_pill.png"]


def test_build_overlay_switches_to_movie_source_for_many_events(tmp_path: Path):
    """超过阈值（如 88 张卡）自动改用 movie= 源滤镜，彻底消除海量 -i 命令行参数。"""
    from video_workbench.core import exporter
    from video_workbench.infra import ffmpeg as ffmpeg_mod

    png = tmp_path / "001_card.png"
    png.write_bytes(b"png")
    events = [
        hud_overlay.OverlayEvent(
            image_path=str(png),
            x=56,
            y=48,
            start_ms=idx * 5_000,
            end_ms=idx * 5_000 + 3_000,
        )
        for idx in range(88)
    ]
    in_args, chains, out_label = hud_overlay.build_overlay_filter_chains(
        "", events, first_input_index=3, fps=30.0
    )
    assert in_args == []
    assert out_label == "[vhud]"
    joined = ";".join(chains)
    assert "movie=" in joined
    assert "loop=loop=89:size=1:start=0" in joined

    args = exporter.build_multirange_concat_args(
        "ffmpeg",
        seg_paths=[str(tmp_path / f"seg_{i:02d}.mp4") for i in range(8)],
        seg_durations_ms=[5_000] * 8,
        dest=str(tmp_path / "out.mp4"),
        hud_events=events,
        fps=30.0,
    )
    est = ffmpeg_mod.estimate_cmdline_length(args, externalize_filter_complex=True)
    assert est < 2_000, f"88 张 HUD 外置脚本后命令行应远低于 30K，实测 {est}"


def test_audio_mix_loudnorm_runs_before_bgm_ducking():
    chains, label = audio_mix.build_audio_graph(
        span_ms=10000, bgm=True, volume=0.2, duck=True, fade_ms=500, loudnorm=True
    )
    joined = ";".join(chains)
    assert audio_mix.LOUDNORM_FILTER in joined
    assert joined.index("[0:a]" + audio_mix.LOUDNORM_FILTER + "[anorm]") < joined.index(
        "[anorm]asplit=2[amain][akey]"
    )
    assert label == "[aout]"
    desc = audio_mix.describe(loudnorm=True, bgm=True, bgm_name="test.mp3")
    assert "响度均衡" in desc
