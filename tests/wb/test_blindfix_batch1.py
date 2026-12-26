"""Blindfix Batch 1 backend regressions: subtitle export names, merged ranges, style guard."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace


def _rpc(service, method: str, params: dict) -> dict:
    out = service.dispatch(method, params)
    assert out.get("ok") is True, out
    return out["data"]


def _make_project(service, tmp_path: Path, *, with_transcript: bool = True) -> dict:
    root = tmp_path / "media" / "UP" / "blindfix"
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(
        title="盲测修复", up_name="UP", root_dir=str(root), stage="analyzed"
    )
    source = root / "source.mp4"
    source.write_bytes(b"x" * 4096)
    service.repo.asset_upsert(
        project["id"], "source", str(source), bytes=source.stat().st_size, duration_ms=60_000
    )
    if with_transcript:
        service.repo.transcript_upsert(
            project["id"],
            segments=[
                {"start_ms": 12_500, "end_ms": 15_500, "text": "第一句字幕"},
                {"start_ms": 20_000, "end_ms": 23_000, "text": "第二句字幕"},
                {"start_ms": 26_000, "end_ms": 27_500, "text": "第三句字幕"},
            ],
            language="zh",
            model="tiny",
            srt_path="",
        )
    cand_a = service.repo.candidate_insert(
        project["id"], kind="highlight", start_ms=12_400, end_ms=24_800, title="候选甲"
    )
    cand_b = service.repo.candidate_insert(
        project["id"], kind="highlight", start_ms=12_400, end_ms=28_800, title="候选乙"
    )
    return {"project": project, "cand_a": cand_a, "cand_b": cand_b}


def _prepare_fake_ffmpeg(service, monkeypatch) -> None:
    monkeypatch.setattr(type(service._ffmpeg), "ffmpeg", property(lambda _self: "ffmpeg-fake"))
    monkeypatch.setattr(
        service._ffmpeg,
        "probe",
        lambda *_args, **_kw: SimpleNamespace(height=1080, width=1920),
    )


def test_p1_1_ass_and_srt_names_do_not_collide(service, tmp_path, monkeypatch) -> None:
    made = _make_project(service, tmp_path, with_transcript=True)
    pid = made["project"]["id"]
    ca, cb = made["cand_a"], made["cand_b"]
    _prepare_fake_ffmpeg(service, monkeypatch)

    def plan(cand: dict, mode: str, aspect: str = "16x9", strip: bool = False) -> dict:
        return service._clip_export_plan(
            pid,
            cand,
            mode="precise",
            subtitle_mode=mode,
            aspect=aspect,
            strip_punctuation=strip,
        )

    ass_a_wide = plan(ca, "hard", "16x9")["subtitle"]
    ass_b_wide = plan(cb, "hard", "16x9")["subtitle"]
    ass_a_tall = plan(ca, "hard", "9x16")["subtitle"]
    ass_a_strip = plan(ca, "hard", "16x9", True)["subtitle"]

    ass_paths = [ass_a_wide, ass_b_wide, ass_a_tall, ass_a_strip]
    assert len(set(ass_paths)) == 4, ass_paths
    for item in ass_paths:
        assert Path(item).is_file(), item
        assert ".ass" in item and item.endswith(".ass")
    assert ca["id"] in Path(ass_a_wide).name and cb["id"] in Path(ass_b_wide).name
    assert "12400-24800" in Path(ass_a_wide).name
    assert "1920x1080" in Path(ass_a_wide).name
    assert "1080x1920" in Path(ass_a_tall).name
    assert ass_a_strip.endswith(".nopunct.ass")
    body_a_wide = Path(ass_a_wide).read_text(encoding="utf-8")
    assert "第二句字幕" in body_a_wide and "第三句字幕" not in body_a_wide

    srt_a = plan(ca, "soft", "16x9")["subtitle"]
    body_srt_a = Path(srt_a).read_text(encoding="utf-8")
    srt_b = plan(cb, "soft", "16x9")["subtitle"]
    body_srt_b = Path(srt_b).read_text(encoding="utf-8")
    assert srt_a != srt_b
    assert ca["id"] in Path(srt_a).name and cb["id"] in Path(srt_b).name
    assert "12400ms-24800ms" in Path(srt_a).name
    assert "12400ms-28800ms" in Path(srt_b).name
    # Planning the second candidate must not overwrite the first candidate SRT on disk.
    assert Path(srt_a).read_text(encoding="utf-8") == body_srt_a
    assert body_srt_a != body_srt_b


def test_p1_2_merged_candidate_top_level_and_parent_child_dedupe(
    service, tmp_path, monkeypatch
) -> None:
    made = _make_project(service, tmp_path, with_transcript=False)
    pid = made["project"]["id"]
    pa = service.repo.candidate_insert(
        pid, kind="segment", start_ms=0, end_ms=12_000, title="父大章一"
    )
    ca1 = service.repo.candidate_insert(
        pid, kind="segment", start_ms=0, end_ms=6_000, title="子节一一", parent_id=pa["id"]
    )
    ca2 = service.repo.candidate_insert(
        pid, kind="segment", start_ms=6_000, end_ms=12_000, title="子节一二", parent_id=pa["id"]
    )
    pb = service.repo.candidate_insert(
        pid, kind="segment", start_ms=20_000, end_ms=30_000, title="父大章二"
    )
    cb1 = service.repo.candidate_insert(
        pid, kind="segment", start_ms=20_000, end_ms=25_000, title="子节二一", parent_id=pb["id"]
    )
    service.repo.candidate_insert(
        pid, kind="highlight", start_ms=40_000, end_ms=45_000, title="非章节高光"
    )

    submitted: list[dict] = []
    monkeypatch.setattr(
        service.jobs,
        "submit",
        lambda _type, _pid, payload: (
            submitted.append(payload) or {"id": "job_fake_merged", "status": "queued"}
        ),
    )

    out_all = service.clip_export_merged(project_id=pid, candidate_ids=None, subtitle_mode="none")
    assert out_all["merged_from"] == [pa["id"], pb["id"]]
    payload_all = submitted[-1]
    assert payload_all["ranges"] == [
        {"start_ms": 0, "end_ms": 12_000},
        {"start_ms": 20_000, "end_ms": 30_000},
    ]
    total_ms = sum(int(r["end_ms"]) - int(r["start_ms"]) for r in payload_all["ranges"])
    assert total_ms == 22_000  # not 44_000 or longer from doubled child ranges
    assert ca1 and ca2 and cb1

    # Child listed before its parent must still be deduplicated.
    out_explicit = service.clip_export_merged(
        project_id=pid,
        candidate_ids=[ca1["id"], pa["id"], cb1["id"], pb["id"], pa["id"]],
        subtitle_mode="none",
    )
    assert out_explicit["merged_from"] == [pa["id"], pb["id"]]
    assert submitted[-1]["ranges"] == payload_all["ranges"]


def test_p1_3_none_subtitle_mode_ignores_deleted_style_id(service, tmp_path, monkeypatch) -> None:
    made = _make_project(service, tmp_path, with_transcript=True)
    pid = made["project"]["id"]
    cid = made["cand_a"]["id"]
    _prepare_fake_ffmpeg(service, monkeypatch)

    submitted: list[dict] = []
    monkeypatch.setattr(
        service.jobs,
        "submit",
        lambda _type, _pid, payload: (
            submitted.append(payload) or {"id": "job_fake_none_style", "status": "queued"}
        ),
    )

    out = _rpc(
        service,
        "clip.export",
        {
            "project_id": pid,
            "candidate_id": cid,
            "subtitle_mode": "none",
            "style_id": "deleted-style-xyz",
        },
    )
    assert out["job"]["id"] == "job_fake_none_style"
    assert submitted[0]["style_snapshot"] == {}
    assert submitted[0]["style_hash"] == ""

    # subtitle_mode != none still validates an explicitly supplied missing style.
    err_out = service.dispatch(
        "clip.export",
        {
            "project_id": pid,
            "candidate_id": cid,
            "subtitle_mode": "hard",
            "style_id": "deleted-style-xyz",
        },
    )
    assert err_out.get("ok") is False, err_out
    assert err_out["error"]["code"] == "NOT_FOUND", err_out
