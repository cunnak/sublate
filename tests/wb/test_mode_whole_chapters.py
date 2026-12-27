"""Defect #4: Task Mode `clip.export` `output_mode="whole_chapters"` (整片带章)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from video_workbench.app.errors import WBError
from video_workbench.app.jobs import PIPELINE_JOB_TYPE
from video_workbench.core import task_modes


def _seed_project(service: Any, tmp_path: Path, title: str = "整片带章用例") -> tuple[dict[str, Any], Path]:
    proj = service.repo.project_create(
        title=title,
        source_kind="local",
        root_dir=str(tmp_path / "proj"),
    )
    src = tmp_path / f"{proj['id']}.mp4"
    src.write_bytes(b"fake-mp4-data")
    service.repo.asset_upsert(proj["id"], "source", str(src), bytes=src.stat().st_size, status="ready")
    service.repo.transcript_upsert(
        proj["id"],
        language="zh",
        model="stub",
        segments=[{"id": "s1", "start_ms": 0, "end_ms": 180_000, "text": "测试字幕"}],
    )
    return proj, src


def _seed_candidates(service: Any, project_id: str, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    created: list[dict[str, Any]] = []
    for item in items:
        row = service.repo.candidate_insert(
            project_id,
            kind=item["kind"],
            start_ms=item["start_ms"],
            end_ms=item["end_ms"],
            title=item.get("title", ""),
            score=item.get("score", 80),
            parent_id=item.get("parent_id"),
        )
        created.append(row)
    return created


def _fake_job(job_id: str, status: str = "succeeded", error_message: str = "") -> dict[str, Any]:
    return {
        "id": job_id,
        "type": "clip.export",
        "status": status,
        "progress": 1.0 if status == "succeeded" else 0.0,
        "error_message": error_message,
    }


def test_clip_export_spec_includes_whole_chapters_and_validates(service: Any) -> None:
    spec = task_modes.MODULE_SPECS["clip.export"]["params"]["output_mode"]
    options = spec["options"]
    values = [opt["value"] for opt in options]
    assert values == ["batch", "merged", "whole_chapters"]
    assert options[2] == {"value": "whole_chapters", "label": "整片带章"}

    # modules_view() exposes the option cleanly
    mod_view = {m["module"]: m for m in task_modes.modules_view()}
    view_values = [opt["value"] for opt in mod_view["clip.export"]["params"]["output_mode"]["options"]]
    assert "whole_chapters" in view_values

    # validate_steps + task_mode.save accept whole_chapters
    steps = [
        {"module": "transcribe", "params": {}},
        {"module": "clip.analyze", "params": {}},
        {
            "module": "clip.export",
            "params": {"output_mode": "whole_chapters", "output_name": "full_chapters.mp4"},
        },
    ]
    validated = task_modes.validate_steps(steps)
    assert validated[-1]["params"]["output_mode"] == "whole_chapters"

    saved = service.dispatch(
        "task_mode.save",
        {"name": "整片带章测试模式", "steps": steps},
    )
    assert saved["ok"], saved
    export_step = next(s for s in saved["data"]["mode"]["steps"] if s["module"] == "clip.export")
    assert export_step["params"]["output_mode"] == "whole_chapters"


def test_clip_export_step_whole_chapters_ignores_highlights_and_forces_write_chapters(
    service: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    proj, _src = _seed_project(service, tmp_path)
    pid = proj["id"]
    ch2 = _seed_candidates(
        service,
        pid,
        [{"kind": "segment", "start_ms": 60_000, "end_ms": 120_000, "title": "第二章"}],
    )[0]
    ch1 = _seed_candidates(
        service,
        pid,
        [{"kind": "segment", "start_ms": 0, "end_ms": 60_000, "title": "第一章"}],
    )[0]
    _seed_candidates(
        service,
        pid,
        [
            {
                "kind": "segment",
                "start_ms": 10_000,
                "end_ms": 30_000,
                "title": "子小节",
                "parent_id": ch1["id"],
            },
            {"kind": "highlight", "start_ms": 15_000, "end_ms": 25_000, "title": "高光1"},
            {"kind": "highlight", "start_ms": 80_000, "end_ms": 95_000, "title": "高光2"},
        ],
    )

    # Confirm canonical _clip_merged_candidate(pid, None) selects ONLY top-level chapters sorted by start_ms
    merged = service._clip_merged_candidate(pid, None)
    assert merged["merged_from"] == [ch1["id"], ch2["id"]]

    merged_calls: list[dict[str, Any]] = []
    batch_calls: list[dict[str, Any]] = []

    def fake_merged(**kwargs: Any) -> dict[str, Any]:
        merged_calls.append(dict(kwargs))
        return {"job": {"id": f"jb_whole_{len(merged_calls)}"}}

    def fake_batch(**kwargs: Any) -> dict[str, Any]:
        batch_calls.append(dict(kwargs))
        return {"jobs": [{"id": "jb_batch_unexpected"}]}

    monkeypatch.setattr(service, "clip_export_merged", fake_merged)
    monkeypatch.setattr(service, "clip_export_batch", fake_batch)
    monkeypatch.setattr(service.pipelines, "_wait_job", lambda jid: _fake_job(jid, "succeeded"))

    # Case 1: scope="highlights", mode="fast", write_chapters=False, explicit output_name
    state_1: dict[str, Any] = {"skipped": [], "notes": [], "out_dir": ""}
    status_1 = service.pipelines._clip_export_step(
        pid,
        {
            "output_mode": "whole_chapters",
            "scope": "highlights",
            "mode": "fast",
            "write_chapters": False,
            "output_name": "lecture_whole.mp4",
        },
        state_1,
    )
    assert status_1 == "succeeded"
    assert state_1["skipped"] == []
    assert not batch_calls
    assert len(merged_calls) == 1
    call_1 = merged_calls[0]
    assert call_1["project_id"] == pid
    assert call_1["candidate_ids"] is None
    assert call_1["write_chapters"] is True
    assert call_1["mode"] == "precise"
    assert call_1["output_name"] == "lecture_whole.mp4"

    # Case 2: preset with write_chapters=False + scope="picked" with empty selection
    state_2: dict[str, Any] = {
        "skipped": [],
        "notes": [],
        "out_dir": "",
        "selected_candidate_ids": [],
    }
    status_2 = service.pipelines._clip_export_step(
        pid,
        {
            "output_mode": "whole_chapters",
            "export_preset_id": "cep_builtin_short_vertical",
            "scope": "picked",
            "write_chapters": False,
        },
        state_2,
    )
    assert status_2 == "succeeded"
    assert len(merged_calls) == 2
    call_2 = merged_calls[1]
    assert call_2["candidate_ids"] is None
    assert call_2["write_chapters"] is True
    assert call_2["mode"] == "precise"


def test_clip_export_step_whole_chapters_skips_when_no_top_level_chapters(
    service: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    proj, _src = _seed_project(service, tmp_path, title="无顶层章")
    pid = proj["id"]
    # Seed only highlights + an orphaned child section (non-empty parent_id)
    _seed_candidates(
        service,
        pid,
        [
            {"kind": "highlight", "start_ms": 0, "end_ms": 15_000, "title": "纯高光"},
            {
                "kind": "segment",
                "start_ms": 15_000,
                "end_ms": 45_000,
                "title": "子节",
                "parent_id": "missing_parent",
            },
        ],
    )

    called = {"merged": 0, "batch": 0}
    monkeypatch.setattr(
        service,
        "clip_export_merged",
        lambda **_kw: (called.__setitem__("merged", called["merged"] + 1), {"job": {"id": "jb_x"}})[1],
    )
    monkeypatch.setattr(
        service,
        "clip_export_batch",
        lambda **_kw: (called.__setitem__("batch", called["batch"] + 1), {"jobs": []})[1],
    )

    state: dict[str, Any] = {"skipped": [], "notes": [], "out_dir": ""}
    status = service.pipelines._clip_export_step(
        pid,
        {"output_mode": "whole_chapters", "scope": "all"},
        state,
    )
    assert status == "skipped"
    assert called == {"merged": 0, "batch": 0}
    assert state["skipped"] == [
        {
            "module": "clip.export",
            "reason": "这个项目还没有可用于整片带章导出的顶层章节，已跳过",
        }
    ]


def test_clip_export_step_whole_chapters_raises_on_failed_job(
    service: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    proj, _src = _seed_project(service, tmp_path, title="失败测试")
    pid = proj["id"]
    _seed_candidates(
        service,
        pid,
        [{"kind": "segment", "start_ms": 0, "end_ms": 60_000, "title": "第一章"}],
    )
    monkeypatch.setattr(service, "clip_export_merged", lambda **_kw: {"job": {"id": "jb_fail"}})
    monkeypatch.setattr(
        service.pipelines,
        "_wait_job",
        lambda jid: _fake_job(jid, "failed", error_message="ffmpeg 编码失败"),
    )

    with pytest.raises(WBError) as exc_info:
        service.pipelines._clip_export_step(
            pid, {"output_mode": "whole_chapters"}, {"skipped": [], "notes": [], "out_dir": ""}
        )
    assert exc_info.value.code == "CONFLICT"
    assert "ffmpeg 编码失败" in exc_info.value.message


def _seed_job(
    service: Any,
    job_id: str,
    job_type: str,
    project_id: str,
    *,
    payload: dict[str, Any],
    status: str = "succeeded",
    result: dict[str, Any] | None = None,
) -> dict[str, Any]:
    service.repo.job_create(job_id, job_type, project_id, payload)
    service.repo.job_update(
        job_id,
        status=status,
        progress=1.0 if status == "succeeded" else 0.0,
        result=result,
    )
    return service.repo.job_get(job_id) or {}


def test_step_rerun_whole_chapters_calls_merged_and_rejects_when_no_top_chapters(
    service: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    proj, _src = _seed_project(service, tmp_path, title="单步重跑整片带章")
    pid = proj["id"]
    _seed_candidates(
        service,
        pid,
        [
            {"kind": "segment", "start_ms": 0, "end_ms": 60_000, "title": "第一章"},
            {"kind": "highlight", "start_ms": 10_000, "end_ms": 20_000, "title": "高光"},
        ],
    )

    export_slot = task_modes._slot(pid, "clip.export", "切片视频导出", project_id=pid, status="skipped")
    _seed_job(
        service,
        "job_pipe_whole",
        PIPELINE_JOB_TYPE,
        pid,
        payload={
            "steps": [
                {
                    "module": "clip.export",
                    "params": {
                        "output_mode": "whole_chapters",
                        "scope": "highlights",
                        "mode": "fast",
                        "write_chapters": False,
                        "output_name": "rerun_whole.mp4",
                    },
                }
            ],
            "project_ids": [pid],
        },
        status="succeeded",
        result={
            "groups": [
                {"group_key": pid, "project_id": pid, "title": proj["title"], "steps": [export_slot]}
            ],
            "child_job_ids": [],
        },
    )

    captured: list[dict[str, Any]] = []

    def fake_merged(**kwargs: Any) -> dict[str, Any]:
        captured.append(dict(kwargs))
        job = _seed_job(
            service,
            "jb_rerun_whole_1",
            "clip.export",
            pid,
            payload={"pipeline_id": "job_pipe_whole"},
            status="succeeded",
            result={"ok": True},
        )
        return {"job": job}

    monkeypatch.setattr(service, "clip_export_merged", fake_merged)

    resp = service.dispatch(
        "task_mode.step.rerun",
        {"pipeline_id": "job_pipe_whole", "project_id": pid, "module": "clip.export"},
    )
    assert resp["ok"] is True, resp
    assert resp["data"]["job_id"] == "jb_rerun_whole_1"
    assert len(captured) == 1
    assert captured[0]["project_id"] == pid
    assert captured[0]["candidate_ids"] is None
    assert captured[0]["write_chapters"] is True
    assert captured[0]["mode"] == "precise"
    assert captured[0]["output_name"] == "rerun_whole.mp4"

    # Project with zero top-level chapters -> CONFLICT error on rerun
    proj_empty, _src2 = _seed_project(service, tmp_path, title="重跑无章节")
    pid2 = proj_empty["id"]
    _seed_candidates(
        service,
        pid2,
        [{"kind": "highlight", "start_ms": 0, "end_ms": 10_000, "title": "高光"}],
    )
    slot2 = task_modes._slot(pid2, "clip.export", "切片视频导出", project_id=pid2, status="skipped")
    _seed_job(
        service,
        "job_pipe_whole_empty",
        PIPELINE_JOB_TYPE,
        pid2,
        payload={
            "steps": [{"module": "clip.export", "params": {"output_mode": "whole_chapters"}}],
            "project_ids": [pid2],
        },
        status="succeeded",
        result={
            "groups": [
                {"group_key": pid2, "project_id": pid2, "title": proj_empty["title"], "steps": [slot2]}
            ],
            "child_job_ids": [],
        },
    )
    err_resp = service.dispatch(
        "task_mode.step.rerun",
        {"pipeline_id": "job_pipe_whole_empty", "project_id": pid2, "module": "clip.export"},
    )
    assert err_resp["ok"] is False
    assert err_resp["error"]["code"] == "CONFLICT"
    assert len(captured) == 1
