"""Phase 2 Q8：章节 HUD、响度均衡、章节元数据与合并导出的闭环验收。

分四层，全部走真链路（真 ffmpeg / ffprobe，不 mock）：

1. 纯函数：`chapters_export` 的时间码、B 站文本、ffmetadata 转义；
2. 命令拼装：`exporter.build_args` 的合成顺序（画幅 → HUD → 淡变 → 硬字幕）
   与输入序号分配（BGM / 元数据 / HUD 图共用同一个计数器）；
3. 服务规划：`clip.export` 的 HUD 校验、fast 静默升级 precise、非章节拒绝加卡；
4. 真成片：`clip.export.merged` 合并两章 + HUD + loudnorm + 章节元数据，
   `ffprobe -show_chapters` 逐项核对。
"""

from __future__ import annotations

import json
import shutil
import subprocess
import time
from pathlib import Path

from video_workbench.core import chapters_export, exporter, hud_overlay


def rpc(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert out.get("ok") is True, out
    return out["data"]


def err(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert out.get("ok") is False, out
    return out["error"]


def wait_job(service, job_id, timeout=180.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = service.jobs.get(job_id)
        if job and job.get("status") in ("succeeded", "failed", "canceled"):
            return job
        time.sleep(0.05)
    raise AssertionError(f"任务没在 {timeout}s 内结束：{service.jobs.get(job_id)}")


def _ffmpeg_bin(service) -> str:
    binary = getattr(service._ffmpeg, "ffmpeg", None) or shutil.which("ffmpeg")
    assert binary, "本机没有 ffmpeg"
    return str(binary)


def make_real_video(service, path: Path, *, seconds: float, frequency: float = 440.0) -> None:
    subprocess.run(
        [
            _ffmpeg_bin(service),
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=640x360:rate=30",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency={frequency}:sample_rate=48000",
            "-t",
            str(seconds),
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-crf",
            "28",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "96k",
            "-shortest",
            str(path),
        ],
        check=True,
        capture_output=True,
    )


def probe_chapters(service, path: Path) -> list[dict]:
    binary = getattr(service._ffmpeg, "ffprobe", None) or shutil.which("ffprobe")
    assert binary, "本机没有 ffprobe"
    out = subprocess.run(
        [str(binary), "-v", "error", "-print_format", "json", "-show_chapters", str(path)],
        check=True,
        capture_output=True,
    )
    return json.loads(out.stdout.decode("utf-8", "replace")).get("chapters") or []


def probe_streams(service, path: Path) -> dict:
    binary = getattr(service._ffmpeg, "ffprobe", None) or shutil.which("ffprobe")
    out = subprocess.run(
        [str(binary), "-v", "error", "-print_format", "json", "-show_streams", str(path)],
        check=True,
        capture_output=True,
    )
    return json.loads(out.stdout.decode("utf-8", "replace"))


def make_chaptered_project(service, tmp_path: Path) -> dict:
    """一个源片 + 两个章节；第 1 章带 2 个去水子段。"""
    root = tmp_path / "media" / "UP" / "HUD 项目"
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(
        title="HUD 项目", up_name="UP", root_dir=str(root), stage="analyzed"
    )
    source = root / "source.mp4"
    make_real_video(service, source, seconds=12.0)
    service.repo.asset_upsert(
        project["id"], "source", str(source), bytes=source.stat().st_size, duration_ms=12_000
    )
    first = service.repo.candidate_insert(
        project["id"],
        kind="segment",
        start_ms=0,
        end_ms=6_000,
        title="开场",
        score=90,
        source="ai",
        notes={"subtitle": "先说结论", "thesis": "开场先给结论"},
    )
    second = service.repo.candidate_insert(
        project["id"],
        kind="segment",
        start_ms=6_000,
        end_ms=12_000,
        title="正题",
        score=80,
        source="ai",
        notes={"subtitle": "拆开讲机制"},
    )
    # 第 1 章的两个去水子段：验证「多段章节」在合并时不被压成单段
    service.repo.candidate_insert(
        project["id"],
        kind="segment",
        start_ms=0,
        end_ms=3_000,
        title="开场·上半",
        score=70,
        source="ai",
        parent_id=first["id"],
        ranges=[{"start_ms": 0, "end_ms": 2_000}, {"start_ms": 4_000, "end_ms": 6_000}],
        notes={"subtitle": "两句就说清"},
    )
    return {
        "project": project,
        "root": root,
        "source": source,
        "first": first,
        "second": second,
    }


# ---------------------------------------------------------------- 1. 纯函数


def test_timecode_rolls_over_to_hours():
    assert chapters_export.timecode(0) == "00:00"
    assert chapters_export.timecode(59_999) == "00:59"
    assert chapters_export.timecode(204_000) == "03:24"
    assert chapters_export.timecode(3_723_000) == "01:02:03"


def test_bilibili_text_defaults_to_short_titles_and_supports_subtitle_mode():
    slots = [
        {"index": 1, "start_ms": 0, "end_ms": 204_000, "title": "开场", "subtitle": "先说结论"},
        {"index": 2, "start_ms": 204_000, "end_ms": 400_000, "title": "正题", "subtitle": ""},
    ]
    # 默认适配 B 站章节文本编辑器：不拼副标题，避免超 16 字被拒收
    assert chapters_export.format_bilibili_chapters(slots) == "00:00 开场\n03:24 正题"
    # 显式要求带副标题时才使用全角竖线拼接，副标题为空不留尾巴
    assert (
        chapters_export.format_bilibili_chapters(slots, include_subtitle=True)
        == "00:00 开场｜先说结论\n03:24 正题"
    )


def test_bilibili_text_truncates_overlong_titles_and_reports_short_gaps():
    slots = [
        {
            "index": 1,
            "start_ms": 0,
            "end_ms": 3_000,
            "title": "C站虚实场景、虚拟漫游与规模化评审",  # 17 字
            "subtitle": "",
        },
        {
            "index": 2,
            "start_ms": 3_000,  # 与上一章仅隔 3 秒 (< 5s)
            "end_ms": 60_000,
            "title": "钢琴分工、工农杯赛事与AI工作室模式",  # 18 字
            "subtitle": "",
        },
        {
            "index": 3,
            "start_ms": 60_000,
            "end_ms": 120_000,
            "title": "香蕉猫AI宠物硬件与感知交互系统",  # 正好 16 字，不截断
            "subtitle": "",
        },
    ]
    text = chapters_export.format_bilibili_chapters(slots)
    lines = text.splitlines()
    assert len(lines) == 3
    for line in lines:
        _, title = line.split(" ", 1)
        assert len(title) <= chapters_export.BILIBILI_CHAPTER_TITLE_MAX
    assert lines[2] == "01:00 香蕉猫AI宠物硬件与感知交互系统"
    # 截断后不应残留末尾标点
    assert not lines[0].endswith(("、", "，", "。"))
    lint = chapters_export.analyze_bilibili_chapters(slots)
    assert lint == {
        "truncated_count": 2,
        "short_gap_count": 1,
        "max_count": 10,
        "over_limit_count": 0,
    }


def test_normalize_slots_renumbers_after_sorting():
    slots = [
        {"index": 9, "start_ms": 5_000, "end_ms": 9_000, "title": "后", "subtitle": ""},
        {"index": 3, "start_ms": 1_000, "end_ms": 4_000, "title": "前", "subtitle": ""},
    ]
    rows = chapters_export.normalize_slots(slots)
    assert [row["index"] for row in rows] == [1, 2]
    assert [row["title"] for row in rows] == ["前", "后"]


def test_ffmetadata_escapes_reserved_characters():
    slots = [{"index": 1, "start_ms": 0, "end_ms": 1_000, "title": "A=B;C#D", "subtitle": ""}]
    body = chapters_export.build_ffmetadata(slots, 1_000)
    assert "title=A\\=B\\;C\\#D" in body
    assert "TIMEBASE=1/1000" in body
    assert "START=0" in body and "END=1000" in body


# ---------------------------------------------------------------- 2. 命令拼装


def _card(tmp_path: Path) -> tuple[str, int, int]:
    image, x, y = hud_overlay.render_chapter_card(
        hud_overlay.ChapterHudEntry(1, "测试章节", "副标题"),
        width=1920,
        height=1080,
    )
    path = tmp_path / "card.png"
    image.save(path)
    return str(path), x, y


def test_build_args_puts_hud_before_fade_and_subtitle_last(tmp_path: Path):
    """合成顺序铁律：画幅 → HUD → 淡变 → 硬字幕。

    HUD 在淡变之前，卡片才会跟着画面一起暗下去；字幕在最后，才不会被半透明
    卡底染色。顺序错了画面上看不出来（都能出片），所以必须靠命令文本钉死。
    """
    path, x, y = _card(tmp_path)
    args = exporter.build_args(
        "ffmpeg",
        src="s.mp4",
        dest="d.mp4",
        start_ms=0,
        end_ms=10_000,
        subtitle="n.srt",
        subtitle_mode="hard",
        fade_ms=300,
        hud_events=[hud_overlay.OverlayEvent(path, x, y, 0, 3_000)],
        chapters_meta="m.txt",
    )
    graph = args[args.index("-filter_complex") + 1]
    chains = graph.split(";")
    overlay_at = next(i for i, c in enumerate(chains) if "overlay=" in c)
    # 画面淡变：作用在 [vhud*] 上、带 [vfinal] 输出的那一条。卡片的 alpha fade
    # 在 overlay **之前**（那是卡片自己的出入场），两者不能混为一谈。
    picture_fade_at = next(
        i for i, c in enumerate(chains) if c.startswith("[vhud") and "fade=t=in" in c
    )
    subtitle_at = next(i for i, c in enumerate(chains) if "subtitles=" in c)
    assert overlay_at < picture_fade_at < subtitle_at
    assert chains[subtitle_at].endswith("[vsub]")


def test_build_args_allocates_input_indices_with_one_counter(tmp_path: Path):
    """BGM / 章节元数据 / HUD 图共用同一个计数器，且 `-map`/`-t` 全在所有 `-i` 之后。

    这是实测抓出来的真 bug：改造前 `-map` 与 `-t` 写在后续 `-i` 之前，ffmpeg
    会把 `-t` 当成下一个输入的限长选项（HUD 图只存在 0 秒）。
    """
    path, x, y = _card(tmp_path)
    args = exporter.build_args(
        "ffmpeg",
        src="s.mp4",
        dest="d.mp4",
        start_ms=0,
        end_ms=10_000,
        bgm="b.mp3",
        hud_events=[hud_overlay.OverlayEvent(path, x, y, 0, 3_000)],
        chapters_meta="m.txt",
        loudnorm=True,
    )
    inputs = [i for i, token in enumerate(args) if token == "-i"]
    maps = [i for i, token in enumerate(args) if token in ("-map", "-map_metadata")]
    # `-t` 只允许出现在 `-i` 之前（HUD 图自己的限长），成片的 `-t` 必须在最后
    tail = [i for i, token in enumerate(args) if token == "-t"]
    assert tail[-1] > max(inputs)
    assert min(maps) > max(inputs)
    # 章节元数据是第 2 个输入（0=源、1=BGM），HUD 图从第 3 个起
    assert args[args.index("-map_metadata") + 1] == "2"
    graph = args[args.index("-filter_complex") + 1]
    assert "[3:v]" in graph


def test_build_args_hard_subtitle_alone_keeps_plain_vf():
    """没有 HUD/音频图时不许退化成 filter_complex：命令要与改造前逐字一致。

    这是本次改动第一版真踩的回归——`need_graph` 写成「有字幕就要图」，于是
    纯硬字幕那条命令变成 `-filter_complex`，既有的 `-vf` 断言全红。
    """
    args = exporter.build_args(
        "ffmpeg",
        src="s.mp4",
        dest="d.mp4",
        start_ms=0,
        end_ms=5_000,
        subtitle="n.srt",
        subtitle_mode="hard",
    )
    assert "-filter_complex" not in args
    assert "subtitles=" in args[args.index("-vf") + 1]


def test_concat_args_carry_hud_loudnorm_and_metadata(tmp_path: Path):
    path, x, y = _card(tmp_path)
    args = exporter.build_multirange_concat_args(
        "ffmpeg",
        seg_paths=["a.mp4", "b.mp4"],
        seg_durations_ms=[3_000, 3_000],
        dest="o.mp4",
        hud_events=[hud_overlay.OverlayEvent(path, x, y, 0, 2_000)],
        loudnorm=True,
        chapters_meta="m.txt",
        fps=30.0,
    )
    graph = args[args.index("-filter_complex") + 1]
    assert "loudnorm=" in graph
    assert "overlay=" in graph
    assert args[args.index("-map_metadata") + 1] == "2"


# ---------------------------------------------------------------- 3. 服务规划


def test_export_plan_rejects_hud_on_non_segment(service, tmp_path: Path):
    made = make_chaptered_project(service, tmp_path)
    highlight = service.repo.candidate_insert(
        made["project"]["id"],
        kind="highlight",
        start_ms=0,
        end_ms=4_000,
        title="高光",
        score=60,
        source="ai",
    )
    error = err(
        service,
        "clip.export",
        {
            "project_id": made["project"]["id"],
            "candidate_id": highlight["id"],
            "hud_enabled": True,
        },
    )
    assert "章节" in error["message"]


def test_export_plan_rejects_bad_hud_style(service, tmp_path: Path):
    made = make_chaptered_project(service, tmp_path)
    error = err(
        service,
        "clip.export",
        {
            "project_id": made["project"]["id"],
            "candidate_id": made["first"]["id"],
            "hud_enabled": True,
            "hud_style": "neon",
        },
    )
    assert "样式" in error["message"]


def test_fast_mode_is_silently_upgraded_when_hud_or_loudnorm(service, tmp_path: Path):
    """勾了 HUD / 响度均衡就自动走 precise，不报错。

    用户勾「加章节卡」却因为忘了改模式而被拒，是纯粹的坏体验；fast 的语义
    本来就是「能快就快」，快不了就老实重编码。
    """
    made = make_chaptered_project(service, tmp_path)
    started = rpc(
        service,
        "clip.export",
        {
            "project_id": made["project"]["id"],
            "candidate_id": made["first"]["id"],
            "mode": "fast",
            "hud_enabled": True,
            "loudnorm": True,
        },
    )
    # 计划阶段就该已经是 precise；不必等任务跑完
    job = service.jobs.get(started["job"]["id"])
    assert job["payload"]["mode"] == "precise"


def test_leaf_segment_gets_its_own_card(service, tmp_path: Path):
    """叶子章节本身也算一章：没有子小节时，卡片讲的就是它自己。

    这里钉的是「空章节」判据的边界——**没有章节**才该拒，**只有自己**不该拒。
    把它写成「必须有子节点」会让所有单层分章的项目加不了卡。
    """
    made = make_chaptered_project(service, tmp_path)
    leaf = service.repo.candidate_insert(
        made["project"]["id"],
        kind="segment",
        start_ms=7_000,
        end_ms=9_000,
        title="孤立叶子",
        score=50,
        source="ai",
        notes={"subtitle": "就讲这一件事"},
    )
    data = rpc(
        service,
        "clip.chapters.text",
        {"project_id": made["project"]["id"], "candidate_id": leaf["id"]},
    )
    assert [row["title"] for row in data["rows"]] == ["孤立叶子"]
    assert data["rows"][0]["subtitle"] == "就讲这一件事"
    assert data["text"] == "00:00 孤立叶子"


def test_chapters_text_rpc_returns_bilibili_ready_text(service, tmp_path: Path):
    made = make_chaptered_project(service, tmp_path)
    data = rpc(
        service,
        "clip.chapters.text",
        {"project_id": made["project"]["id"], "candidate_id": made["first"]["id"]},
    )
    assert data["text"] == "00:00 开场·上半"
    assert [row["title"] for row in data["rows"]] == ["开场·上半"]
    assert data["rows"][0]["subtitle"] == "两句就说清"
    assert [row["index"] for row in data["rows"]] == list(range(1, len(data["rows"]) + 1))


def test_hud_preview_rpc_writes_a_png(service, tmp_path: Path):
    made = make_chaptered_project(service, tmp_path)
    data = rpc(
        service,
        "clip.hud.preview",
        {
            "project_id": made["project"]["id"],
            "candidate_id": made["first"]["id"],
            "hud_mode": "card_and_badge",
            "hud_style": "light",
            "hud_position": "top_right",
        },
    )
    path = Path(data["path"])
    assert path.is_file() and path.stat().st_size > 0
    assert data["canvas_width"] == 1920 and data["canvas_height"] == 1080
    assert data["card_width"] > 0 and data["card_height"] > 0
    # 右上角：卡片右缘贴齐画幅右侧（留 margin），x 必须明显大于 0
    assert data["x"] > 1920 // 2
    assert "章节" in data["description"]


def test_subtitle_field_round_trips_through_clip_update(service, tmp_path: Path):
    made = make_chaptered_project(service, tmp_path)
    updated = rpc(
        service,
        "clip.update",
        {"id": made["first"]["id"], "subtitle": "换个副标题"},
    )
    assert updated["candidate"]["subtitle"] == "换个副标题"
    # 空串 = 明确清空；回退链不能让它掉到 summary/description 上
    cleared = rpc(service, "clip.update", {"id": made["first"]["id"], "subtitle": ""})
    assert cleared["candidate"]["subtitle"] == ""


def test_clip_create_persists_subtitle(service, tmp_path: Path):
    made = make_chaptered_project(service, tmp_path)
    created = rpc(
        service,
        "clip.create",
        {
            "project_id": made["project"]["id"],
            "kind": "segment",
            "start_ms": 1_000,
            "end_ms": 3_000,
            "title": "新章节",
            "subtitle": "新建就带副标题",
        },
    )
    assert created["candidate"]["subtitle"] == "新建就带副标题"


# ---------------------------------------------------------------- 4. 真成片


def test_merged_export_with_hud_loudnorm_and_chapters(service, tmp_path: Path):
    """真 ffmpeg：两章合并 + HUD + loudnorm + 章节元数据，ffprobe 逐项核对。"""
    made = make_chaptered_project(service, tmp_path)
    project_id = made["project"]["id"]
    started = rpc(
        service,
        "clip.export.merged",
        {
            "project_id": project_id,
            # 显式点名两个大章：不传会取全部 segment（含子节点），那就成了 3 条
            "candidate_ids": [made["first"]["id"], made["second"]["id"]],
            "mode": "fast",  # 必须被静默升级成 precise
            "subtitle_mode": "none",
            "hud_enabled": True,
            "hud_mode": "card_and_badge",
            "hud_style": "dark",
            "hud_position": "top_left",
            "hud_duration_sec": 2,
            "loudnorm": True,
            "write_chapters": True,
            "fade_ms": 300,
        },
    )
    assert len(started["merged_from"]) == 2
    job = wait_job(service, started["job"]["id"])
    assert job["status"] == "succeeded", job.get("error")
    result = job["result"]
    output = Path(result["path"])
    assert output.is_file() and output.stat().st_size > 0

    # ① 静默升级到 precise：fast 的 `-c copy` 做不了滤镜
    assert result["mode"] == "precise"
    # ② card_and_badge：两章各一张大卡 + 各一条迷你角标
    assert result["hud"]["enabled"] is True
    assert result["hud"]["cards"] == 2
    assert result["hud"]["badges"] == 2
    assert result["hud"]["total"] == 4
    # ③ 响度均衡进了描述
    assert result["loudnorm"] is True
    assert "响度" in result["audio"]
    # ④ 章节元数据真的写进容器
    chapters = probe_chapters(service, output)
    assert len(chapters) == len(result["chapters"])
    assert [row["tags"]["title"] for row in chapters] == [
        row["title"] for row in result["chapters"]
    ]
    # ⑤ 成片带音轨（loudnorm 之后不能只剩画面）
    streams = probe_streams(service, output)
    kinds = [s["codec_type"] for s in streams["streams"]]
    assert "video" in kinds and "audio" in kinds


def test_merged_export_without_chapters_has_no_chapter_atoms(service, tmp_path: Path):
    """不勾章节时不许塞空章节表——空 atom 会让某些播放器显示「0 个章节」入口。"""
    made = make_chaptered_project(service, tmp_path)
    started = rpc(
        service,
        "clip.export.merged",
        {"project_id": made["project"]["id"], "subtitle_mode": "none"},
    )
    job = wait_job(service, started["job"]["id"])
    assert job["status"] == "succeeded", job.get("error")
    result = job["result"]
    assert result["chapters"] == []
    assert result["chapters_meta"] == ""
    assert probe_chapters(service, Path(result["path"])) == []


# ------------------------------------- 5. AGY 审查回归：模式语义 / 画幅 / 三种范围


def _hud_events(service, made: dict, **kwargs) -> list[dict]:
    """直接调规划层拿 HUD 事件，不跑 ffmpeg——快，且能逐字段看。"""
    pid = made["project"]["id"]
    candidate = service.repo.candidate_get(made["first"]["id"])
    return service._clip_hud_events(
        pid,
        candidate,
        ranges=[{"start_ms": 0, "end_ms": 6_000}],
        crossfade_ms=0,
        aspect=kwargs.pop("aspect", "16x9"),
        source=str(made["source"]),
        **kwargs,
    )


def test_chapter_card_mode_emits_only_big_cards(service, tmp_path: Path):
    """chapter_card：每章一张大卡，不许出现角标。"""
    made = make_chaptered_project(service, tmp_path)
    events = _hud_events(
        service,
        made,
        hud_mode="chapter_card",
        hud_style="dark",
        hud_position="top_left",
        duration_sec=2,
    )
    kinds = [e["kind"] for e in events]
    assert kinds == ["card"], kinds
    # 大卡明显高于角标（角标是细长条）：用高度钉住「渲的是大卡」
    from PIL import Image

    with Image.open(events[0]["image_path"]) as img:
        assert img.height > 60, f"chapter_card 出的是角标，高度只有 {img.height}"


def test_card_and_badge_mode_emits_both_kinds(service, tmp_path: Path):
    """card_and_badge：大卡 + 迷你角标两类事件都要有，且角标接着大卡走。"""
    made = make_chaptered_project(service, tmp_path)
    events = _hud_events(
        service,
        made,
        hud_mode="card_and_badge",
        hud_style="dark",
        hud_position="top_left",
        duration_sec=2,
    )
    cards = [e for e in events if e["kind"] == "card"]
    badges = [e for e in events if e["kind"] == "badge"]
    assert len(cards) == 1 and len(badges) == 1, [e["kind"] for e in events]
    # 角标必须从大卡结束处开始，不许重叠也不许留空
    assert badges[0]["start_ms"] == cards[0]["end_ms"]
    # 角标确实更矮（细长条）
    from PIL import Image

    with Image.open(cards[0]["image_path"]) as c, Image.open(badges[0]["image_path"]) as b:
        assert b.height < c.height


def test_hud_events_carry_fade_values(service, tmp_path: Path):
    """fade 参数必须落到事件里：丢了它角标会闪、短章大卡会被硬切。"""
    made = make_chaptered_project(service, tmp_path)
    events = _hud_events(
        service,
        made,
        hud_mode="card_and_badge",
        hud_style="dark",
        hud_position="top_left",
        duration_sec=2,
    )
    for event in events:
        assert event["fade_in_ms"] >= 0
        assert event["fade_out_ms"] >= 0
    # 角标的淡变被夹到 ≤160ms（它是「原地留下」，长淡变会看着像闪烁）
    badge = [e for e in events if e["kind"] == "badge"][0]
    assert badge["fade_in_ms"] <= 160 and badge["fade_out_ms"] <= 160


def test_vertical_aspect_uses_1080x1920_canvas(service, tmp_path: Path):
    """9:16 必须按 1080×1920 渲卡片，否则卡片小一半、坐标全错。"""
    made = make_chaptered_project(service, tmp_path)
    events = _hud_events(
        service,
        made,
        aspect="9x16",
        hud_mode="chapter_card",
        hud_style="dark",
        hud_position="top_right",
        duration_sec=2,
    )
    event = events[0]
    from PIL import Image

    with Image.open(event["image_path"]) as img:
        card_w, card_h = img.width, img.height
    # 右下角：卡片必须完整落在 1080×1920 之内
    assert event["x"] + card_w <= 1080, (event["x"], card_w)
    assert event["y"] + card_h <= 1920, (event["y"], card_h)


def test_720p_source_top_right_card_stays_inside_frame(service, tmp_path: Path):
    """1280×720 源片用 top_right：卡片不许飞出画面（这是漏传真实宽高的后果）。"""
    root = tmp_path / "media" / "UP" / "720p"
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(
        title="720p", up_name="UP", root_dir=str(root), stage="analyzed"
    )
    source = root / "source.mp4"
    # 造一条真的 1280×720 源片，让 probe 读到真实宽高
    subprocess.run(
        [
            _ffmpeg_bin(service),
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=1280x720:rate=30",
            "-t",
            "4",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-crf",
            "30",
            "-pix_fmt",
            "yuv420p",
            str(source),
        ],
        check=True,
        capture_output=True,
    )
    service.repo.asset_upsert(
        project["id"], "source", str(source), bytes=source.stat().st_size, duration_ms=4_000
    )
    candidate = service.repo.candidate_insert(
        project["id"],
        kind="segment",
        start_ms=0,
        end_ms=4_000,
        title="唯一章",
        score=80,
        source="ai",
        notes={"subtitle": "就一节"},
    )
    events = service._clip_hud_events(
        project["id"],
        candidate,
        ranges=[{"start_ms": 0, "end_ms": 4_000}],
        crossfade_ms=0,
        hud_mode="chapter_card",
        hud_style="dark",
        hud_position="top_right",
        duration_sec=2,
        aspect="16x9",
        source=str(source),
    )
    event = events[0]
    from PIL import Image

    with Image.open(event["image_path"]) as img:
        card_w, card_h = img.width, img.height
    # 成片是 1280×720，卡片必须完整落在里面
    assert event["x"] + card_w <= 1280, (event["x"], card_w)
    assert event["y"] + card_h <= 720, (event["y"], card_h)


def test_hud_preview_returns_badge_only_for_card_and_badge(service, tmp_path: Path):
    """预览也要分模式：chapter_card 无角标，card_and_badge 两个都有。"""
    made = make_chaptered_project(service, tmp_path)
    plain = rpc(
        service,
        "clip.hud.preview",
        {
            "project_id": made["project"]["id"],
            "candidate_id": made["first"]["id"],
            "hud_mode": "chapter_card",
            "hud_style": "dark",
            "hud_position": "top_left",
        },
    )
    assert plain["badge_path"] == ""
    assert plain["badge_width"] == 0 and plain["badge_height"] == 0
    from PIL import Image

    with Image.open(plain["path"]) as img:
        assert img.height > 60, "chapter_card 预览出的是角标"

    both = rpc(
        service,
        "clip.hud.preview",
        {
            "project_id": made["project"]["id"],
            "candidate_id": made["first"]["id"],
            "hud_mode": "card_and_badge",
            "hud_style": "dark",
            "hud_position": "top_left",
        },
    )
    assert both["badge_path"] and Path(both["badge_path"]).is_file()
    assert both["badge_width"] > 0 and both["badge_height"] > 0
    with Image.open(both["badge_path"]) as pill, Image.open(both["path"]) as card:
        assert pill.height < card.height


def test_chapters_text_three_scopes(service, tmp_path: Path):
    """全片 / 单候选 / candidate_ids 合并，三种范围各给一份正确文本。"""
    made = make_chaptered_project(service, tmp_path)
    pid = made["project"]["id"]

    # ① 单候选：有子小节时优先输出子小节，避免与大章同起点双出 00:00
    one = rpc(
        service, "clip.chapters.text", {"project_id": pid, "candidate_id": made["first"]["id"]}
    )
    assert one["scope"] == "candidate"
    assert [row["title"] for row in one["rows"]] == ["开场·上半"]

    # ② 合并范围：两章按传入顺序接起来
    merged = rpc(
        service,
        "clip.chapters.text",
        {"project_id": pid, "candidate_ids": [made["first"]["id"], made["second"]["id"]]},
    )
    assert merged["scope"] == "merged"
    assert merged["total_ms"] == 12_000
    titles = [row["title"] for row in merged["rows"]]
    assert titles[0] == "开场·上半", "勾选合并带子小节的大章应展开子小节（Q4 2B）"
    assert "正题" in titles
    assert merged["text"].startswith("00:00 ")

    # ③ 全片：只给 project_id，取顶层章节（子小节不重复成章）
    whole = rpc(service, "clip.chapters.text", {"project_id": pid})
    assert whole["scope"] == "project"
    top_titles = [row["title"] for row in whole["rows"]]
    assert "开场" in top_titles and "正题" in top_titles
    # 「开场·上半」有 parent_id，属于「开场」的区间，不许单独占一行
    assert "开场·上半" not in top_titles


def test_merged_export_with_soft_subtitle_keeps_subtitle_stream(service, tmp_path: Path):
    """合并 + 软字幕 + HUD：真 ffmpeg 跑一遍，ffprobe 必须看到 subtitle 流。

    这是最脆的组合——多段 + 软字幕 + 跨章节偏移，Phase 1 在这里错过好几次。
    """
    made = make_chaptered_project(service, tmp_path)
    pid = made["project"]["id"]
    # 多段软字幕必须基于**转录句**重映射（拿整片 SRT 会错位），所以写真转录。
    service.repo.transcript_upsert(
        pid,
        segments=[
            {"start_ms": 0, "end_ms": 3_000, "text": "第一句"},
            {"start_ms": 3_000, "end_ms": 6_000, "text": "第二句"},
            {"start_ms": 6_000, "end_ms": 9_000, "text": "第三句"},
            {"start_ms": 9_000, "end_ms": 12_000, "text": "第四句"},
        ],
        language="zh",
        model="fixture",
    )
    started = rpc(
        service,
        "clip.export.merged",
        {
            "project_id": pid,
            "candidate_ids": [made["first"]["id"], made["second"]["id"]],
            "mode": "precise",
            "subtitle_mode": "soft",
            "hud_enabled": True,
            "hud_mode": "card_and_badge",
            "hud_duration_sec": 2,
        },
    )
    job = wait_job(service, started["job"]["id"])
    assert job["status"] == "succeeded", job.get("error")
    output = Path(job["result"]["path"])
    streams = probe_streams(service, output)
    kinds = [s["codec_type"] for s in streams["streams"]]
    assert "subtitle" in kinds, kinds
    # HUD 也真的叠上了
    assert job["result"]["hud"]["cards"] >= 1


def test_export_job_result_carries_chapters_text(service, tmp_path: Path):
    """导出完直接把 B 站简介文本带回来，前端不用再调一次接口。"""
    made = make_chaptered_project(service, tmp_path)
    started = rpc(
        service,
        "clip.export",
        {
            "project_id": made["project"]["id"],
            "candidate_id": made["first"]["id"],
            "write_chapters": True,
        },
    )
    job = wait_job(service, started["job"]["id"])
    assert job["status"] == "succeeded", job.get("error")
    text = job["result"]["chapters_text"]
    assert text.startswith("00:00 ")
    assert "开场·上半" in text
    assert all(
        len(line.split(" ", 1)[1]) <= chapters_export.BILIBILI_CHAPTER_TITLE_MAX
        for line in text.splitlines()
    )


def test_batch_export_forwards_hud_and_loudnorm(service, tmp_path: Path):
    """批量导出不许是降级入口：HUD/响度/章节要透传到 payload。"""
    made = make_chaptered_project(service, tmp_path)
    out = rpc(
        service,
        "clip.export.batch",
        {
            "project_id": made["project"]["id"],
            "candidate_ids": [made["first"]["id"]],
            "mode": "fast",
            "hud_enabled": True,
            "hud_mode": "card_and_badge",
            "hud_style": "light",
            "hud_position": "top_right",
            "hud_duration_sec": 3,
            "loudnorm": True,
            "write_chapters": True,
        },
    )
    assert out["submitted"] == 1
    job = service.jobs.get(out["jobs"][0]["job_id"])
    payload = job["payload"]
    assert payload["mode"] == "precise"  # 勾了 HUD 就静默升级
    assert payload["hud_mode"] == "card_and_badge"
    assert payload["hud_style"] == "light"
    assert payload["hud_position"] == "top_right"
    assert payload["loudnorm"] is True
    assert payload["chapters_meta"]


def test_export_signature_changes_with_hud_params():
    """改了 HUD/响度参数必须换签名，否则 skip_exported 会误跳过。"""
    from video_workbench.app.service import WorkbenchService

    base = {
        "candidate_id": "c1",
        "mode": "precise",
        "subtitle_mode": "none",
        "aspect": "16x9",
        "vertical_mode": "center",
        "bgm": "",
        "fade_ms": 300,
        "style_hash": "h",
        "ranges_hash": "r",
        "seam_crossfade_ms": 50,
        "hud_mode": "chapter_card",
        "hud_style": "dark",
        "hud_position": "top_left",
        "loudnorm": False,
        "chapters_meta": "",
    }
    sig = WorkbenchService._export_signature({"payload": base})
    for key, value in (
        ("hud_mode", "card_and_badge"),
        ("hud_style", "light"),
        ("hud_position", "top_right"),
        ("loudnorm", True),
        ("chapters_meta", "/tmp/x.txt"),
    ):
        changed = dict(base)
        changed[key] = value
        assert WorkbenchService._export_signature({"payload": changed}) != sig, key


def test_fast_mode_upgrades_silently_for_hud(service, tmp_path: Path):
    """勾了 HUD 的 fast 不报错，静默走 precise。"""
    made = make_chaptered_project(service, tmp_path)
    started = rpc(
        service,
        "clip.export",
        {
            "project_id": made["project"]["id"],
            "candidate_id": made["first"]["id"],
            "mode": "fast",
            "hud_enabled": True,
            "hud_duration_sec": 2,
        },
    )
    assert service.jobs.get(started["job"]["id"])["payload"]["mode"] == "precise"


def test_leaf_segment_counts_as_its_own_chapter(service, tmp_path: Path):
    """叶子章节本身也算一章：没有子小节时卡片讲它自己，不该被判成空章节。"""
    made = make_chaptered_project(service, tmp_path)
    data = rpc(
        service,
        "clip.chapters.text",
        {"project_id": made["project"]["id"], "candidate_id": made["second"]["id"]},
    )
    assert [row["title"] for row in data["rows"]] == ["正题"]
    assert data["rows"][0]["subtitle"] == "拆开讲机制"
    assert data["text"] == "00:00 正题"


def _make_three_level_chapter_tree(service, tmp_path: Path, *, ranges=None) -> dict:
    """构造 1 大章 + 3 子小节 + 挂在第 2 小节下的高光。"""
    root = tmp_path / "media" / "UP" / "当前大章回归"
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(
        title="当前大章回归", up_name="UP", root_dir=str(root), stage="analyzed"
    )
    pid = project["id"]
    chapter = service.repo.candidate_insert(
        pid,
        kind="segment",
        start_ms=100_000,
        end_ms=700_000,
        title="第一大章",
        score=90,
        source="ai",
        ranges=ranges,
    )
    sec1 = service.repo.candidate_insert(
        pid,
        kind="segment",
        start_ms=100_000,
        end_ms=220_000,
        title="小节一",
        score=80,
        source="ai",
        parent_id=chapter["id"],
    )
    sec2 = service.repo.candidate_insert(
        pid,
        kind="segment",
        start_ms=220_000,
        end_ms=460_000,
        title="小节二",
        score=80,
        source="ai",
        parent_id=chapter["id"],
    )
    sec3 = service.repo.candidate_insert(
        pid,
        kind="segment",
        start_ms=460_000,
        end_ms=700_000,
        title="小节三",
        score=80,
        source="ai",
        parent_id=chapter["id"],
    )
    highlight = service.repo.candidate_insert(
        pid,
        kind="highlight",
        start_ms=300_000,
        end_ms=356_000,
        title="第2小节高光",
        score=75,
        source="ai",
        parent_id=sec2["id"],
    )
    return {
        "project": project,
        "chapter": chapter,
        "sec1": sec1,
        "sec2": sec2,
        "sec3": sec3,
        "highlight": highlight,
    }


def test_chapters_text_current_chapter_resolves_three_level_tree(service, tmp_path: Path):
    """三级树：传大章 / 子小节 / 高光 ID 均追溯到顶层大章并输出 3 段递增小节。"""
    tree = _make_three_level_chapter_tree(service, tmp_path)
    pid = tree["project"]["id"]
    chapter_id = tree["chapter"]["id"]

    for target_id in (chapter_id, tree["sec2"]["id"], tree["highlight"]["id"]):
        data = rpc(
            service,
            "clip.chapters.text",
            {"project_id": pid, "candidate_id": target_id},
        )
        assert data["scope"] == "candidate"
        assert data["candidate_id"] == chapter_id
        assert len(data["rows"]) == 3
        assert [row["timecode"] for row in data["rows"]] == ["00:00", "02:00", "06:00"]
        assert [row["title"] for row in data["rows"]] == ["小节一", "小节二", "小节三"]
        assert "第一大章" not in data["text"]


def test_chapters_text_orphan_highlight_matches_top_chapter_by_overlap(service, tmp_path: Path):
    """孤立高光（parent_id=None）按时间重叠匹配顶层大章并输出同样 3 段递增时间码。"""
    tree = _make_three_level_chapter_tree(service, tmp_path)
    pid = tree["project"]["id"]
    orphan = service.repo.candidate_insert(
        pid,
        kind="highlight",
        start_ms=300_000,
        end_ms=356_000,
        title="孤立高光",
        score=70,
        source="ai",
        parent_id=None,
    )
    data = rpc(
        service,
        "clip.chapters.text",
        {"project_id": pid, "candidate_id": orphan["id"]},
    )
    assert data["scope"] == "candidate"
    assert data["candidate_id"] == tree["chapter"]["id"]
    assert len(data["rows"]) == 3
    assert [row["timecode"] for row in data["rows"]] == ["00:00", "02:00", "06:00"]
    assert [row["title"] for row in data["rows"]] == ["小节一", "小节二", "小节三"]


def test_chapters_text_dewatered_multirange_chapter_remaps_children(service, tmp_path: Path):
    """大章带多段去水 ranges（删掉中间一段）时，子小节按成片累计时长正确重映射。"""
    tree = _make_three_level_chapter_tree(
        service,
        tmp_path,
        ranges=[
            {"start_ms": 100_000, "end_ms": 220_000},
            {"start_ms": 460_000, "end_ms": 700_000},
        ],
    )
    pid = tree["project"]["id"]
    data = rpc(
        service,
        "clip.chapters.text",
        {"project_id": pid, "candidate_id": tree["chapter"]["id"]},
    )
    assert data["scope"] == "candidate"
    assert data["candidate_id"] == tree["chapter"]["id"]
    assert [row["title"] for row in data["rows"]] == ["小节一", "小节三"]
    assert data["rows"][0]["start_ms"] == 0
    assert data["rows"][0]["timecode"] == "00:00"
    assert data["rows"][1]["start_ms"] > 0
    assert data["rows"][1]["timecode"] != "00:00"
    assert all(row["start_ms"] >= 0 for row in data["rows"])
    assert [row["start_ms"] for row in data["rows"]] == sorted(
        row["start_ms"] for row in data["rows"]
    )


def test_resolve_chapter_candidate_handles_parent_cycles(service, tmp_path: Path):
    """极端脏数据（parent_id 自环或互指）时，_resolve_chapter_candidate 正常退出不死循环。"""
    root = tmp_path / "media" / "UP" / "环引用防御"
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(
        title="环引用防御", up_name="UP", root_dir=str(root), stage="analyzed"
    )
    pid = project["id"]
    self_loop = service.repo.candidate_insert(
        pid,
        kind="segment",
        start_ms=0,
        end_ms=60_000,
        title="自环节点",
        score=80,
        source="ai",
    )
    mutual_a = service.repo.candidate_insert(
        pid,
        kind="segment",
        start_ms=60_000,
        end_ms=120_000,
        title="互指A",
        score=80,
        source="ai",
    )
    mutual_b = service.repo.candidate_insert(
        pid,
        kind="segment",
        start_ms=120_000,
        end_ms=180_000,
        title="互指B",
        score=80,
        source="ai",
        parent_id=mutual_a["id"],
    )
    service.repo._exec(
        "UPDATE wb_candidate SET parent_id = ? WHERE id = ?",
        (self_loop["id"], self_loop["id"]),
    )
    service.repo._exec(
        "UPDATE wb_candidate SET parent_id = ? WHERE id = ?",
        (mutual_b["id"], mutual_a["id"]),
    )
    service.repo.conn.commit()

    resolved_self = service._resolve_chapter_candidate(
        pid, service.repo.candidate_get(self_loop["id"])
    )
    assert resolved_self["id"] == self_loop["id"]

    resolved_mutual = service._resolve_chapter_candidate(
        pid, service.repo.candidate_get(mutual_a["id"])
    )
    assert resolved_mutual["id"] in {mutual_a["id"], mutual_b["id"]}


def test_multirange_export_88_hud_cards_runs_real_ffmpeg_without_winerror_206(
    service, tmp_path: Path
):
    """88 张 HUD 卡片 + 多段拼接真机 FFmpeg 闭环：自动 movie= + 外置 filter_complex 脚本，零 WinError 206 且清理临时脚本。"""
    import tempfile

    made = make_chaptered_project(service, tmp_path)
    card_img, x, y = hud_overlay.render_chapter_card(
        hud_overlay.ChapterHudEntry(1, "第1章 长录播测试", "验证 88 张卡片不再触发 WinError 206"),
        width=640,
        height=360,
    )
    hud_dir = tmp_path / "hud_88"
    hud_dir.mkdir()
    card_path = hud_dir / "001_card.png"
    card_img.save(card_path)

    hud_events = [
        {
            "kind": "card",
            "image_path": str(card_path),
            "x": x,
            "y": y,
            "start_ms": idx * 500,
            "end_ms": idx * 500 + 400,
            "fade_in_ms": 100,
            "fade_out_ms": 100,
            "layer": "hud",
        }
        for idx in range(88)
    ]
    out_file = made["root"] / "export" / "multirange_88_hud.mp4"
    out_file.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "project_id": made["project"]["id"],
        "candidate_id": made["first"]["id"],
        "source": str(made["source"]),
        "output": str(out_file),
        "start_ms": 0,
        "end_ms": 4_000,
        "ranges": [{"start_ms": 0, "end_ms": 2_000}, {"start_ms": 4_000, "end_ms": 6_000}],
        "effective_ms": 4_000,
        "seam_crossfade_ms": 50,
        "mode": "precise",
        "subtitle": "",
        "subtitle_mode": "none",
        "aspect": "16x9",
        "vertical_mode": "center",
        "crop_x": 0.5,
        "fade_ms": 200,
        "hud_events": hud_events,
    }
    before_scripts = set(Path(tempfile.gettempdir()).glob("wb-fc-*.txt"))
    job = service.jobs.submit("clip.export", made["project"]["id"], payload)
    done = wait_job(service, job["id"], timeout=120.0)
    assert done["status"] == "succeeded", done
    assert out_file.is_file() and out_file.stat().st_size > 0
    probed = probe_streams(service, out_file)
    assert any(s.get("codec_type") == "video" for s in probed.get("streams") or [])
    after_scripts = set(Path(tempfile.gettempdir()).glob("wb-fc-*.txt"))
    assert after_scripts - before_scripts == set()


def test_multirange_export_fails_fast_before_step_a_when_cmdline_exceeds_limit(
    service, tmp_path: Path, monkeypatch
):
    """无法外置脚本且 Step B 命令超限时，在 Step A 第 1 段开切前 0 秒熔断。"""
    import os

    from video_workbench.infra import ffmpeg as ffmpeg_mod

    if os.name != "nt":
        return

    made = make_chaptered_project(service, tmp_path)
    card_path = tmp_path / "c.png"
    card_path.write_bytes(b"png")
    # 模拟探测不到脚本标志且命令行估算超限，验证 Step A 一次都不跑
    monkeypatch.setattr(ffmpeg_mod, "detect_filter_complex_file_flag", lambda _b: None)
    monkeypatch.setattr(ffmpeg_mod, "estimate_cmdline_length", lambda *_a, **_kw: 99_999)
    step_a_calls: list[int] = []
    orig_fallback = service._ffmpeg._run_with_fallback

    def spy_fallback(*args, **kwargs):
        step_a_calls.append(1)
        return orig_fallback(*args, **kwargs)

    monkeypatch.setattr(service._ffmpeg, "_run_with_fallback", spy_fallback)

    payload = {
        "project_id": made["project"]["id"],
        "candidate_id": made["first"]["id"],
        "source": str(made["source"]),
        "output": str(made["root"] / "export" / "abort_early.mp4"),
        "start_ms": 0,
        "end_ms": 4_000,
        "ranges": [{"start_ms": 0, "end_ms": 2_000}, {"start_ms": 4_000, "end_ms": 6_000}],
        "effective_ms": 4_000,
        "seam_crossfade_ms": 50,
        "mode": "precise",
        "subtitle": "",
        "subtitle_mode": "none",
        "aspect": "16x9",
        "vertical_mode": "center",
        "crop_x": 0.5,
        "hud_events": [
            {
                "kind": "card",
                "image_path": str(card_path),
                "x": 10,
                "y": 10,
                "start_ms": 0,
                "end_ms": 1_000,
            }
        ],
    }
    job = service.jobs.submit("clip.export", made["project"]["id"], payload)
    done = wait_job(service, job["id"], timeout=30.0)
    assert done["status"] == "failed"
    assert done["error_code"] == "VALIDATION"
    assert "Windows 长度上限" in (done.get("error_message") or "")
    assert step_a_calls == [], "熔断必须在 Step A 之前触发，不许先切分段"


def test_ffmpeg_run_translates_winerror_206_into_structured_error(monkeypatch):
    """Popen 抛出 WinError 206 时转为 PROCESS_FAILED 而非透传成模糊的 INTERNAL。"""
    import subprocess as sp

    from video_workbench.app.errors import WBError
    from video_workbench.infra.ffmpeg import FFmpeg

    def boom(*_args, **_kwargs):
        exc = FileNotFoundError(2, "文件名或扩展名太长。")
        exc.winerror = 206
        raise exc

    monkeypatch.setattr(sp, "Popen", boom)
    ff = FFmpeg()
    try:
        ff.run(["ffmpeg", "-version"])
    except WBError as exc:
        assert exc.code == "PROCESS_FAILED"
        assert "WinError 206" in exc.message
    else:  # pragma: no cover
        raise AssertionError("必须抛出 WBError")
