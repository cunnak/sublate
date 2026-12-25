"""Batch 1（#1 + #5）闭环验收：HUD 首卡 01、去水兜底、合并 2 级树与保留去水区间。"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

from PIL import Image

from video_workbench.core import clip_ranges, hud_overlay


def rpc(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert out.get("ok") is True, out
    return out["data"]


def _make_source_project(service, tmp_path: Path, *, title: str = "Batch1") -> tuple[dict, Path]:
    root = tmp_path / title
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(
        title=title, up_name="UP", root_dir=str(root), stage="analyzed"
    )
    source = root / "source.mp4"
    ffmpeg = str(getattr(service._ffmpeg, "ffmpeg", None) or shutil.which("ffmpeg"))
    assert ffmpeg and ffmpeg != "None", "本机没有 ffmpeg"
    subprocess.run(
        [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=640x360:rate=30",
            "-t",
            "4",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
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
    return project, source


def _seg(service, pid: str, start: int, end: int, title: str, **kw):
    notes = {"tier": "section", **(kw.pop("notes", None) or {})}
    return service.repo.candidate_insert(
        pid, kind="segment", start_ms=start, end_ms=end, title=title, notes=notes, **kw
    )


def _assert_card_matches(png_path: str, *, index: int, title: str, width: int, height: int) -> None:
    expected, _, _ = hud_overlay.render_chapter_card(
        hud_overlay.ChapterHudEntry(index=index, title=title, subtitle=""),
        width=width,
        height=height,
        style="dark",
        position="top_left",
    )
    with Image.open(png_path) as got_img:
        got = got_img.convert("RGBA")
    assert got.size == expected.size
    assert got.tobytes() == expected.convert("RGBA").tobytes()


def _hud(service, pid: str, row: dict, ranges: list[dict], source: Path) -> list[dict]:
    return service._clip_hud_events(
        pid,
        row,
        ranges=ranges,
        crossfade_ms=0,
        hud_mode="chapter_card",
        hud_style="dark",
        hud_position="top_left",
        duration_sec=2,
        aspect="16x9",
        source=str(source),
    )


def test_hud_parent_with_children_renders_01_not_02(service, tmp_path: Path) -> None:
    project, source = _make_source_project(service, tmp_path)
    pid = project["id"]
    parent = _seg(service, pid, 0, 12_000, "父大章", notes={"tier": "chapter"})
    titles = ["第一节甲", "第二节乙", "第三节丙"]
    for i, name in enumerate(titles):
        _seg(service, pid, i * 4_000, (i + 1) * 4_000, name, parent_id=parent["id"])

    ranges = [{"start_ms": 0, "end_ms": 12_000}]
    events = _hud(service, pid, parent, ranges, source)
    assert len(events) == 3
    assert [e["start_ms"] for e in events] == [0, 4_000, 8_000]
    assert all(e["kind"] == "card" for e in events)
    for i, (name, event) in enumerate(zip(titles, events), start=1):
        path = Path(event["image_path"])
        assert path.is_file() and path.stat().st_size > 0
        _assert_card_matches(str(path), index=i, title=name, width=640, height=360)

    # 反向牙齿：首卡若仍是旧实现的 index=2，像素必须不同（本用例上面就会红）。
    wrong_two, _, _ = hud_overlay.render_chapter_card(
        hud_overlay.ChapterHudEntry(index=2, title=titles[0], subtitle=""),
        width=640,
        height=360,
        style="dark",
        position="top_left",
    )
    with Image.open(events[0]["image_path"]) as got_img:
        assert got_img.convert("RGBA").tobytes() != wrong_two.convert("RGBA").tobytes()

    text_data = rpc(
        service, "clip.chapters.text", {"project_id": pid, "candidate_id": parent["id"]}
    )
    assert [r["title"] for r in text_data["rows"]] == titles


def test_hud_falls_back_to_parent_01_when_children_cut_by_ranges(service, tmp_path: Path) -> None:
    project, source = _make_source_project(service, tmp_path, title="兜底")
    pid = project["id"]
    parent = _seg(service, pid, 0, 12_000, "父大章兜底", notes={"tier": "chapter"})
    _seg(service, pid, 6_000, 12_000, "后半小节", parent_id=parent["id"])

    events = _hud(service, pid, parent, [{"start_ms": 0, "end_ms": 5_000}], source)
    assert len(events) == 1
    assert events[0]["start_ms"] == 0
    _assert_card_matches(
        events[0]["image_path"], index=1, title="父大章兜底", width=640, height=360
    )


def test_chapter_merge_keeps_two_levels_ranges_highlights_and_all_sections(
    service, tmp_path: Path
) -> None:
    project, source = _make_source_project(service, tmp_path, title="合并")
    pid = project["id"]
    a_ranges = [{"start_ms": 0, "end_ms": 20_000}, {"start_ms": 30_000, "end_ms": 60_000}]
    b_ranges = [{"start_ms": 60_000, "end_ms": 90_000}, {"start_ms": 100_000, "end_ms": 120_000}]
    ch_a = _seg(service, pid, 0, 60_000, "大章A", ranges=a_ranges, notes={"tier": "chapter"})
    _seg(service, pid, 0, 20_000, "A1", parent_id=ch_a["id"])
    _seg(service, pid, 30_000, 60_000, "A2", parent_id=ch_a["id"])
    hl_a = service.repo.candidate_insert(
        pid, kind="highlight", start_ms=5_000, end_ms=9_000, title="高光A", parent_id=ch_a["id"]
    )
    ch_b = _seg(service, pid, 60_000, 120_000, "大章B", ranges=b_ranges, notes={"tier": "chapter"})
    _seg(service, pid, 60_000, 90_000, "B1", parent_id=ch_b["id"])
    _seg(service, pid, 90_000, 120_000, "B2", parent_id=ch_b["id"])
    hl_b = service.repo.candidate_insert(
        pid, kind="highlight", start_ms=65_000, end_ms=70_000, title="高光B", parent_id=ch_b["id"]
    )

    # 2B：临时勾选两个带子小节的大章，简介必须展开全部子小节，且回显真实 candidate_ids。
    pre = rpc(
        service,
        "clip.chapters.text",
        {"project_id": pid, "candidate_ids": [ch_a["id"], ch_b["id"]]},
    )
    assert pre["candidate_ids"] == [ch_a["id"], ch_b["id"]]
    assert [r["title"] for r in pre["rows"]] == ["A1", "A2", "B1", "B2"]

    out = rpc(
        service,
        "clip.chapter.merge",
        {"project_id": pid, "section_ids": [ch_a["id"], ch_b["id"]], "title": "合成大章M"},
    )
    mid = out["chapter"]["id"]
    assert service.repo.candidate_get(ch_a["id"]) is None
    assert service.repo.candidate_get(ch_b["id"]) is None

    merged = service.repo.candidate_get(mid)
    assert merged["parent_id"] in (None, "")
    assert (merged.get("notes") or {}).get("tier") == "chapter"
    expected_ranges = clip_ranges.normalize_ranges(a_ranges + b_ranges)
    assert merged["ranges"] == expected_ranges
    assert int(merged["start_ms"]) == 0 and int(merged["end_ms"]) == 120_000
    effective = clip_ranges.effective_duration_ms(merged["ranges"])
    assert effective == 100_000 < (int(merged["end_ms"]) - int(merged["start_ms"]))

    all_rows = service.repo.candidate_list(pid)
    by_id = {str(r["id"]): r for r in all_rows}
    direct = [r for r in all_rows if str(r.get("parent_id") or "") == mid]
    seg_kids = [r for r in direct if r["kind"] == "segment"]
    assert sorted(r["title"] for r in seg_kids) == ["A1", "A2", "B1", "B2"]
    assert all((r.get("notes") or {}).get("tier") == "section" for r in seg_kids)
    expected_sec_ids = [
        str(r["id"]) for r in sorted(seg_kids, key=lambda r: (int(r["start_ms"]), int(r["end_ms"])))
    ]
    assert list((merged.get("notes") or {}).get("section_ids") or []) == expected_sec_ids
    assert list((out["chapter"].get("notes") or {}).get("section_ids") or []) == expected_sec_ids
    assert all(sid in by_id and str(by_id[sid].get("parent_id")) == mid for sid in expected_sec_ids)
    for seg in (r for r in all_rows if r["kind"] == "segment"):
        pid_of_seg = str(seg.get("parent_id") or "")
        if pid_of_seg:
            assert not by_id[pid_of_seg].get("parent_id"), "合并后仍存在 3 级 segment 树"
    assert service.repo.candidate_get(hl_a["id"])["parent_id"] == mid
    assert service.repo.candidate_get(hl_b["id"])["parent_id"] == mid

    text_data = rpc(service, "clip.chapters.text", {"project_id": pid, "candidate_id": mid})
    assert [r["title"] for r in text_data["rows"]] == ["A1", "A2", "B1", "B2"]

    events = _hud(service, pid, merged, merged["ranges"], source)
    assert len(events) == 4
    for i, (name, event) in enumerate(zip(["A1", "A2", "B1", "B2"], events), start=1):
        _assert_card_matches(event["image_path"], index=i, title=name, width=640, height=360)


def test_legacy_three_level_tree_expands_and_merges_to_leaves(service, tmp_path: Path) -> None:
    project, _source = _make_source_project(service, tmp_path, title="三级")
    pid = project["id"]
    x = _seg(service, pid, 0, 20_000, "大章X", notes={"tier": "chapter"})
    x1 = _seg(service, pid, 0, 10_000, "中层X1", parent_id=x["id"])
    _seg(service, pid, 0, 5_000, "孙小节X1a", parent_id=x1["id"])
    _seg(service, pid, 5_000, 10_000, "孙小节X1b", parent_id=x1["id"])
    y = _seg(service, pid, 20_000, 30_000, "叶子大章Y")

    pre = rpc(
        service, "clip.chapters.text", {"project_id": pid, "candidate_ids": [x["id"], y["id"]]}
    )
    assert [r["title"] for r in pre["rows"]] == ["孙小节X1a", "孙小节X1b", "叶子大章Y"]

    out = rpc(
        service,
        "clip.chapter.merge",
        {"project_id": pid, "section_ids": [x["id"], y["id"]], "title": "展平M"},
    )
    mid = out["chapter"]["id"]
    assert service.repo.candidate_get(x["id"]) is None
    assert service.repo.candidate_get(x1["id"]) is None
    assert service.repo.candidate_get(y["id"]) is not None, "叶子被并节点必须保留为小节"
    mid_sec_ids = list(
        (service.repo.candidate_get(mid).get("notes") or {}).get("section_ids") or []
    )
    live_ids = {str(r["id"]) for r in service.repo.candidate_list(pid)}
    assert len(mid_sec_ids) == 3 and all(sid in live_ids for sid in mid_sec_ids)
    rows = rpc(service, "clip.chapters.text", {"project_id": pid, "candidate_id": mid})
    assert [r["title"] for r in rows["rows"]] == ["孙小节X1a", "孙小节X1b", "叶子大章Y"]


def test_export_plan_mp4_chapters_match_hud_children_without_parent_duplicate(
    service, tmp_path: Path
) -> None:
    """MP4 章节元数据与 HUD 必须共用 prefer_children=True，避免 MP4 多出父大章错位 1 章。"""
    project, _source = _make_source_project(service, tmp_path, title="MP4对齐")
    pid = project["id"]
    parent = _seg(service, pid, 0, 12_000, "父大章", notes={"tier": "chapter"})
    titles = ["子节一", "子节二", "子节三"]
    for i, name in enumerate(titles):
        _seg(service, pid, i * 4_000, (i + 1) * 4_000, name, parent_id=parent["id"])

    plan = service._clip_export_plan(
        pid,
        parent,
        mode="precise",
        hud_enabled=True,
        hud_mode="chapter_card",
        write_chapters=True,
    )
    assert [r["title"] for r in plan["chapter_rows"]] == titles
    assert len(plan["hud_events"]) == len(plan["chapter_rows"]) == 3
    meta_path = Path(str(plan["chapters_meta"]))
    assert meta_path.is_file()
    meta_text = meta_path.read_text(encoding="utf-8")
    assert "title=父大章" not in meta_text
    for name in titles:
        assert f"title={name}" in meta_text
