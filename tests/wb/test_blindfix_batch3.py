"""Blindfix Batch 3 backend regressions."""

from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest

from video_workbench.app import service as service_mod
from video_workbench.app.errors import WBError
from video_workbench.core import clip_refine, cover as cover_core
from video_workbench.workers import asr_worker, batch_worker


def _make_project(
    service, tmp_path: Path, *, count: int = 1, kind: str = "highlight", duration_ms: int = 20_000
) -> dict:
    root = tmp_path / "media" / "b3"
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(
        title="Batch3 回归", up_name="UP", root_dir=str(root), stage="analyzed"
    )
    source = root / "source.mp4"
    source.write_bytes(b"x" * 8192)
    service.repo.asset_upsert(
        project["id"], "source", str(source), bytes=source.stat().st_size, duration_ms=600_000
    )
    service.repo.transcript_upsert(
        project["id"],
        language="zh",
        model="stub",
        srt_path="",
        segments=[
            {"start_ms": 0, "end_ms": 8_000, "text": "第一段"},
            {"start_ms": 10_000, "end_ms": 18_000, "text": "第二段"},
        ],
    )
    cands = []
    for i in range(count):
        start = i * 25_000
        cands.append(
            service.repo.candidate_insert(
                project["id"],
                kind=kind,
                start_ms=start,
                end_ms=start + duration_ms,
                title=f"章节{i + 1}",
            )
        )
    return {"project": project, "cands": cands, "source": source}


def _fake_ffmpeg(service, monkeypatch) -> None:
    monkeypatch.setattr(type(service._ffmpeg), "ffmpeg", property(lambda _self: "ffmpeg-fake"))
    monkeypatch.setattr(
        service._ffmpeg,
        "probe",
        lambda *_a, **_k: SimpleNamespace(height=1080, width=1920, duration_ms=600_000),
    )


def _margin_v_values(ass_text: str) -> list[int]:
    rows = ass_text.splitlines()
    fmt = next(line for line in rows if line.startswith("Format:") and "MarginV" in line)
    cols = [c.strip() for c in fmt[len("Format:"):].split(",")]
    idx = cols.index("MarginV")
    return [int(line.split(",")[idx]) for line in rows if line.startswith("Style:")]


def test_p2_1_concurrent_output_reservation_and_failure_release(service, tmp_path, monkeypatch):
    made = _make_project(service, tmp_path, count=1)
    target_dir = tmp_path / "exports"
    target_dir.mkdir()
    with ThreadPoolExecutor(max_workers=12) as pool:
        reserved = list(
            pool.map(lambda _i: service._reserve_export_output(target_dir, "cut.mp4"), range(24))
        )
    assert len({p.name for p in reserved}) == 24, "并发预留绝不能撞名"
    assert len(service._export_reserved_outputs) == 24
    for p in reserved:
        service._release_export_output(str(p))
    assert not service._export_reserved_outputs

    payload_a = service._clip_export_plan(
        made["project"]["id"], made["cands"][0], subtitle_mode="none"
    )
    assert len(service._export_reserved_outputs) == 1
    service._on_job_finished_release_outputs(
        "j1", {"type": "clip.export", "payload": {"output": payload_a["output"]}}
    )
    assert not service._export_reserved_outputs

    monkeypatch.setattr(type(service._ffmpeg), "ffmpeg", property(lambda _self: None))
    with pytest.raises(WBError):
        service._clip_export_plan(made["project"]["id"], made["cands"][0], subtitle_mode="none")
    assert not service._export_reserved_outputs, "规划失败泄漏了路径预留"


def test_p2_2_export_signature_and_batch_skip_share_owner(service, tmp_path, monkeypatch):
    svc_cls = type(service)
    base = {
        "candidate_id": "c1", "mode": "precise", "subtitle_mode": "none",
        "aspect": "9x16", "vertical_mode": "center", "bgm": "", "fade_ms": 100,
        "style_hash": "s", "ranges_hash": "r", "seam_crossfade_ms": 0,
        "hud_mode": "", "hud_style": "dark", "hud_position": "top_left",
        "loudnorm": False, "chapters_meta": "", "strip_punctuation": False,
        "out_dir": "", "crop_x": 0.5, "bgm_volume": 0.18, "bgm_duck": True, "hud_duration_sec": 5.0,
    }
    sig = svc_cls._export_signature
    assert sig({"payload": dict(base)}) == sig({**base, "aspect": "9:16"})
    hud_fast = {**base, "mode": "fast", "hud_mode": "chapter_card"}
    hud_precise = {**base, "mode": "precise", "hud_mode": "chapter_card"}
    assert sig({"payload": hud_fast}) == sig({"payload": hud_precise}), "fast→precise 归一缺失"
    assert sig({"payload": {**base, "mode": "fast"}}) != sig({"payload": base})
    for key, val in (
        ("crop_x", 0.8),
        ("bgm_volume", 0.42),
        ("bgm_duck", False),
        ("hud_duration_sec", 9.5),
    ):
        assert sig({"payload": {**base, key: val}}) != sig({"payload": base}), f"{key} 未参与签名"

    made = _make_project(service, tmp_path, count=1, kind="segment")
    _fake_ffmpeg(service, monkeypatch)
    pid = made["project"]["id"]
    cand = made["cands"][0]
    preview = service._clip_export_plan(
        pid, cand, subtitle_mode="none", aspect="9:16", mode="fast", hud_enabled=True
    )
    Path(preview["output"]).write_bytes(b"fake-render")
    service._release_export_output(str(preview["output"]))
    monkeypatch.setattr(
        service.repo,
        "job_list",
        lambda **_k: [{
            "type": "clip.export", "status": "succeeded",
            "result": {"path": preview["output"]}, "payload": preview,
        }],
    )
    out_skip = service.clip_export_batch(
        project_id=pid, candidate_ids=[cand["id"]], mode="fast", aspect="9x16",
        subtitle_mode="none", hud_enabled=True, skip_exported=True,
    )
    assert out_skip["submitted"] == 0 and len(out_skip["skipped"]) == 1
    assert not service._export_reserved_outputs, "skip 预检泄漏了预留路径"

    submitted_payloads = []

    def _fake_submit_batch(_type, _pid, payloads, batch_id=""):
        submitted_payloads.extend(payloads)
        return [{"id": f"j{i}", "payload": p} for i, p in enumerate(payloads)]

    monkeypatch.setattr(service.jobs, "submit_batch", _fake_submit_batch)
    monkeypatch.setattr(service, "_export_estimate", lambda *_a: 0)
    monkeypatch.setattr(service_mod, "ensure_free_space", lambda *_a, **_k: None)
    out_diff = service.clip_export_batch(
        project_id=pid, candidate_ids=[cand["id"]], mode="fast", aspect="9:16",
        subtitle_mode="none", hud_enabled=True, bgm_volume=0.77, skip_exported=True,
    )
    assert out_diff["submitted"] == 1 and submitted_payloads
    for item in submitted_payloads:
        service._release_export_output(str(item.get("output") or ""))


def test_p2_3_compact_merged_includes_top_level_chapters_and_reason(service, tmp_path):
    made = _make_project(service, tmp_path, count=5, kind="segment", duration_ms=8_000)
    pid = made["project"]["id"]
    ids = [str(c["id"]) for c in made["cands"]]
    res = service.clip_chapters_compact(project_id=pid, candidate_ids=ids, max_count=2)
    assert res["merged_pairs"] == 3, res
    assert res["after_count"] == 2 and res["remaining_over_limit"] == 0, res
    for cid in res["survivor_candidate_ids"]:
        row = service.repo.candidate_get(cid)
        assert row is not None and not row.get("parent_id")
        assert (row.get("notes") or {}).get("tier") == "chapter"

    out_proj = service.clip_chapters_compact(project_id=pid, max_count=1)
    assert out_proj["merged_pairs"] >= 1
    top = [
        r for r in service.repo.candidate_list(pid)
        if r.get("kind") == "segment" and not r.get("parent_id")
    ]
    assert any(
        "收敛合并" in str(r.get("reason") or "") and "手工合并" not in str(r.get("reason") or "")
        for r in top
    )


def test_p2_4_style_ass_checks_source_fingerprint(service, tmp_path):
    made = _make_project(service, tmp_path, count=1)
    pid = made["project"]["id"]
    root = Path(str(made["project"]["root_dir"]))
    layout_file = root / clip_refine.VISUAL_LAYOUT_FILENAME
    layout_file.write_text(
        json.dumps({
            "has_bottom_hardsub": True,
            "safe_subtitle_margin_v": 360,
            "source_fingerprint": {"size": 1, "mtime_ns": 1},
        }),
        encoding="utf-8",
    )
    kw = dict(height=1080, width=1920, start_ms=0, end_ms=18_000)
    stale_ass = Path(service._clip_style_ass(pid, "", **kw)).read_text(encoding="utf-8")
    assert max(_margin_v_values(stale_ass)) < 360, "过期源指纹仍套用了 safe_subtitle_margin_v"

    fp = clip_refine._source_fingerprint(str(made["source"]))
    layout_file.write_text(
        json.dumps({
            "has_bottom_hardsub": True,
            "safe_subtitle_margin_v": 360,
            "source_fingerprint": fp,
        }),
        encoding="utf-8",
    )
    fresh_ass = Path(service._clip_style_ass(pid, "", **kw)).read_text(encoding="utf-8")
    assert max(_margin_v_values(fresh_ass)) >= 360


def test_p2_5_vision_refine_reports_wberror_and_counts_real_writes(service, tmp_path, monkeypatch):
    made = _make_project(service, tmp_path, count=2, kind="highlight", duration_ms=20_000)
    pid = made["project"]["id"]
    rows = [service.repo.candidate_get(c["id"]) for c in made["cands"]]
    monkeypatch.setattr(
        service, "_explicit_vision_client",
        lambda: (SimpleNamespace(), "vision-m", "test"),
    )

    def _boom_layout(*_a, **_k):
        raise WBError("LLM_BAD_REQUEST", "图片尺寸超出模型上限，请先换小图")

    monkeypatch.setattr(clip_refine, "analyze_video_layout", _boom_layout)
    fake_candidates = [
        {
            **dict(r),
            "score": int(r.get("score") or 0) + 10,
            "refine_status": "vision",
            "best_cover_ms": 2000,
        }
        for r in rows
    ]
    monkeypatch.setattr(
        clip_refine,
        "refine_candidates",
        lambda *_a, **_k: {
            "candidates": fake_candidates, "refined": 2, "failed": 0,
            "notes": [], "model": "vision-m", "audio": 0,
        },
    )
    real_update = service.repo.candidate_update
    fail_id = str(rows[0]["id"])

    def _flaky_update(cid, **patch):
        if str(cid) == fail_id:
            raise WBError("CONFLICT", "候选已被锁定")
        return real_update(cid, **patch)

    monkeypatch.setattr(service.repo, "candidate_update", _flaky_update)
    job_id = "job_b3_refine"
    tmp_dir = Path(service.cfg.cache_root) / "tmp" / job_id
    (tmp_dir / "layout_frames").mkdir(parents=True)
    ctx = SimpleNamespace(
        job_id=job_id, log=lambda *_a, **_k: None, should_cancel=lambda: False
    )
    notes, refined, _model, _audio = service._refine_rows_with_vision(
        ctx, pid, rows, [{"start_ms": 0, "end_ms": 18_000, "text": "字"}], manual=True
    )
    assert refined == 1, f"refined 应只统计写库成功条数，得到 {refined}"
    joined = "\n".join(notes)
    assert fail_id in joined and "候选已被锁定" in joined
    assert "图片尺寸超出模型上限" in joined and "LLM_BAD_REQUEST" not in joined.split("：")[-1][:1]
    assert not tmp_dir.exists(), "空的任务临时目录未清理"


def test_p2_6_cover_frames_cleans_orphan_jpgs(service, tmp_path, monkeypatch):
    made = _make_project(service, tmp_path, count=1)
    root = str(made["project"]["root_dir"])
    cand = made["cands"][0]
    frames_dir = cover_core.cover_dir(root) / "frames"
    frames_dir.mkdir(parents=True)
    keep_a = frames_dir / "keep_a.jpg"
    keep_b = frames_dir / "keep_b.jpg"
    orphan = frames_dir / "old_orphan_999.jpg"
    pinned = frames_dir / "pinned_cover.jpg"
    for p in (keep_a, keep_b, orphan, pinned):
        p.write_bytes(b"jpeg-bytes")
    outside = Path(root) / "user_cover.png"
    outside.write_bytes(b"png")
    service.repo.candidate_update(
        cand["id"], copy={"cover": {"path": str(pinned), "source": "frame"}}
    )
    monkeypatch.setattr(
        cover_core,
        "frames_for",
        lambda *_a, **_k: {
            "frames": [
                {"path": str(keep_a), "at_ms": 1, "bytes": 10},
                {"path": str(keep_b), "at_ms": 2, "bytes": 10},
            ],
            "count": 2,
        },
    )
    out = service.clip_cover_frames(cand["id"], count=2)
    assert len(out["frames"]) == 2
    assert keep_a.is_file() and keep_b.is_file() and outside.is_file()
    assert pinned.is_file(), "当前封面引用的帧不能被回收"
    assert not orphan.exists(), "旧孤儿换帧 JPG 未被回收"


class _MissingChildManager:
    def __init__(self, all_missing: bool = False):
        self.all_missing = all_missing

    def submit(self, job_type, project_id=None, payload=None):
        idx = getattr(self, "n", 0)
        self.n = idx + 1
        return {"id": f"j{idx}"}

    def get(self, job_id):
        idx = int(str(job_id).lstrip("j"))
        if self.all_missing or idx == 0:
            raise WBError("NOT_FOUND", "子任务记录已不存在")
        return {
            "id": job_id, "status": "succeeded", "progress": 1.0,
            "project_id": f"p{idx}", "result": {}, "error_message": "",
        }

    def cancel(self, job_id):
        return {"id": job_id, "status": "canceled"}


def test_p2_7_batch_worker_counts_get_wberror_as_done():
    ctx = SimpleNamespace(
        job_id="jp", progress=lambda *_a, **_k: None, log=lambda *_a: None,
        should_cancel=lambda: False, check_cancel=lambda: None,
    )
    items = [{"bvid": "BV1", "title": "a", "page": 1}, {"bvid": "BV2", "title": "b", "page": 1}]
    handler = batch_worker.make_batch_handler(
        manager=_MissingChildManager(False), poll=0.001
    )
    res = handler(ctx, {"items": items})
    assert res["ok"] == 1 and res["failed"] == 1 and res["total"] == 2
    failed_items = [i for i in res["items"] if i["status"] == "failed"]
    assert failed_items and "子任务记录已不存在" in failed_items[0]["error"]

    all_handler = batch_worker.make_batch_handler(
        manager=_MissingChildManager(True), poll=0.001
    )
    with pytest.raises(WBError) as err:
        all_handler(ctx, {"items": items})
    assert err.value.code == "ALL_FAILED"


def test_p3_3_grab_cover_does_not_early_return_for_missing_file(service, tmp_path, monkeypatch):
    made = _make_project(service, tmp_path, count=1)
    cand = made["cands"][0]
    cand["copy"] = {
        "cover": {"source": "manual", "path": str(tmp_path / "deleted_manual_cover.jpg")}
    }
    monkeypatch.setattr(service, "_source_file", lambda _pid: str(made["source"]))
    monkeypatch.setattr(
        cover_core,
        "grab_frame",
        lambda *_a, **_k: {
            "path": str(tmp_path / "fresh.jpg"), "at_ms": 100, "bytes": 123,
        },
    )
    got = service._grab_cover(cand)
    assert got.get("path") == str(tmp_path / "fresh.jpg") and got.get("source") == "frame"


def test_p3_4_srt_numbering_and_write_error_event(tmp_path, monkeypatch):
    srt = asr_worker.format_srt([
        {"start_ms": 0, "end_ms": 1000, "text": "甲"},
        {"start_ms": 1000, "end_ms": 2000, "text": "   "},
        {"start_ms": 2000, "end_ms": 3000, "text": "乙"},
    ])
    text_lines = [x for x in srt.splitlines() if x]
    assert text_lines[0] == "1" and "2" in [x for x in text_lines if x.isdigit()]
    assert "3" not in [x for x in text_lines if x.isdigit()]

    monkeypatch.setattr(
        asr_worker,
        "transcribe",
        lambda _spec: {
            "segments": [{"start_ms": 0, "end_ms": 1000, "text": "好"}],
            "language": "zh", "language_probability": 1.0, "duration_ms": 1000,
        },
    )
    events = []
    monkeypatch.setattr(asr_worker, "emit", lambda ev: events.append(ev))
    bad_target = tmp_path / "i_am_a_dir"
    bad_target.mkdir()
    spec_file = tmp_path / "spec.json"
    spec_file.write_text(json.dumps({"out_srt": str(bad_target)}), encoding="utf-8")
    rc = asr_worker.main([str(spec_file)])
    assert rc == 1
    err_events = [e for e in events if e.get("event") == "error"]
    assert err_events and err_events[-1]["code"] in ("IO", "INTERNAL")
    assert "写入失败" in err_events[-1]["message"]

