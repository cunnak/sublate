"""Regression tests for B2a backend DSH blind-review Must-Fix items."""

from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Any

from video_workbench.app.errors import WBError
from video_workbench.app.jobs import PIPELINE_JOB_TYPE
from video_workbench.core import task_modes


def _seed_project(service, tmp_path: Path, title: str = "复测视频") -> tuple[dict[str, Any], Path]:
    root = tmp_path / "media" / title
    root.mkdir(parents=True, exist_ok=True)
    src = root / "source.mp4"
    src.write_bytes(b"fake-mp4")
    proj = service.repo.project_create(title=title, source_kind="local", root_dir=str(root))
    service.repo.asset_upsert(proj["id"], "source", str(src), duration_ms=60_000)
    return proj, src


def _seed_job(
    service,
    job_id: str,
    *,
    job_type: str = "dev.demo",
    status: str = "succeeded",
    project_id: str | None = None,
    payload: dict[str, Any] | None = None,
    result: dict[str, Any] | None = None,
) -> dict[str, Any]:
    service.repo.job_create(job_id, job_type, project_id, payload or {})
    service.repo.job_update(
        job_id,
        status=status,
        progress=1.0 if status == "succeeded" else 0.0,
        result=result,
    )
    return service.repo.job_get(job_id) or {}


def _pipe_result(
    project_id: str, slots: list[dict[str, Any]], *, child_job_ids: list[str] | None = None
) -> dict[str, Any]:
    return {
        "schema_version": 1,
        "mode_id": "custom",
        "mode_name": "回归模式",
        "waiting_merge": False,
        "pending_merge_id": "",
        "waiting_review": False,
        "pending_reviews": [],
        "review_contexts": {},
        "partial_ok": False,
        "summary": task_modes._summary_of(slots),
        "child_job_ids": list(child_job_ids or []),
        "groups": [
            {
                "group_key": project_id,
                "title": "复测视频",
                "project_id": project_id,
                "steps": slots,
            }
        ],
    }


# -------------------------------------------- Must-Fix #1: Active parent guard


def test_step_rerun_rejects_active_parent_pipeline_even_for_done_or_skipped_slots(
    service, tmp_path: Path
) -> None:
    proj, _ = _seed_project(service, tmp_path)
    pid = proj["id"]
    for idx, p_status in enumerate(("running", "queued")):
        pipe_id = f"job_active_pipe_{idx}"
        done_slot = task_modes._slot(pid, "transcribe", "语音转录", project_id=pid, status="succeeded")
        skip_slot = task_modes._slot(pid, "summary.run", "内容总结", project_id=pid, status="skipped")
        _seed_job(
            service,
            pipe_id,
            job_type=PIPELINE_JOB_TYPE,
            status=p_status,
            payload={
                "steps": [{"module": "transcribe", "params": {}}, {"module": "summary.run", "params": {}}],
                "project_ids": [pid],
            },
            result=_pipe_result(pid, [done_slot, skip_slot]),
        )
        for mod in ("transcribe", "summary.run"):
            resp = service.dispatch(
                "task_mode.step.rerun",
                {"pipeline_id": pipe_id, "project_id": pid, "module": mod},
            )
            assert resp["ok"] is False
            assert resp["error"]["code"] == "CONFLICT"
            assert "流水线正在进行中" in resp["error"]["message"]


# ----------------------------- Must-Fix #2: Multi-job batch watch & aggregation


def test_step_rerun_multi_job_batch_tracks_all_jobs_until_last_finishes(
    service, monkeypatch, tmp_path: Path
) -> None:
    proj, _ = _seed_project(service, tmp_path)
    pid = proj["id"]
    c1 = service.repo.candidate_insert(pid, kind="segment", start_ms=0, end_ms=20_000, title="章一")
    c2 = service.repo.candidate_insert(pid, kind="segment", start_ms=20_000, end_ms=40_000, title="章二")

    gate_second = threading.Event()
    second_started = threading.Event()
    fail_second = {"flag": True}

    def fake_compact_job(ctx, payload):
        cid = payload["candidate_id"]
        if cid == c1["id"]:
            ctx.progress(1.0, "完成")
            return {"ok": True}
        second_started.set()
        ctx.progress(0.4, "去水中")
        assert gate_second.wait(timeout=5.0)
        if fail_second["flag"]:
            raise WBError("PROCESS_FAILED", "第二章去水失败")
        return {"ok": True}

    service.jobs.register("clip.compact", fake_compact_job, limit=2)
    monkeypatch.setattr(service.pipelines, "POLL_SECONDS", 0.05)

    def fake_clip_compact(candidate_id: str, **_kwargs):
        job = service.jobs.submit("clip.compact", pid, {"candidate_id": candidate_id})
        return {"job": job}

    monkeypatch.setattr(service, "clip_compact", fake_clip_compact)

    slot = task_modes._slot(pid, "clip.compact", "章节自动去水", project_id=pid, status="skipped")
    _seed_job(
        service,
        "job_pipe_batch",
        job_type=PIPELINE_JOB_TYPE,
        status="succeeded",
        payload={"steps": [{"module": "clip.compact", "params": {}}], "project_ids": [pid]},
        result=_pipe_result(pid, [slot]),
    )

    resp = service.dispatch(
        "task_mode.step.rerun",
        {"pipeline_id": "job_pipe_batch", "project_id": pid, "module": "clip.compact"},
    )
    assert resp["ok"] is True
    batch_jobs = resp["data"]["jobs"]
    assert len(batch_jobs) == 2
    ids = [j["id"] for j in batch_jobs]

    # Wait until job 1 succeeded and job 2 is still running at gate
    assert second_started.wait(timeout=5.0)
    deadline = time.time() + 3.0
    mid_slot: dict[str, Any] = {}
    while time.time() < deadline:
        j1 = service.jobs.get(ids[0])
        row = service.repo.job_get("job_pipe_batch")
        mid_slot = row["result"]["groups"][0]["steps"][0]
        if j1["status"] == "succeeded" and mid_slot["stage"].startswith("第 2/2 条"):
            break
        time.sleep(0.03)
    row = service.repo.job_get("job_pipe_batch")
    assert set(ids).issubset(set(row["result"]["child_job_ids"]))
    # Job 1 finished, but job 2 is still active -> slot MUST still be running (NOT prematurely succeeded!)
    assert mid_slot["status"] == "running"
    assert mid_slot["stage"].startswith("第 2/2 条")
    assert 0.5 <= float(mid_slot["progress"]) < 1.0

    # Release job 2 to fail -> whole slot must finalize to failed with partial summary
    gate_second.set()
    deadline = time.time() + 3.0
    final_slot: dict[str, Any] = {}
    while time.time() < deadline:
        row = service.repo.job_get("job_pipe_batch")
        final_slot = row["result"]["groups"][0]["steps"][0]
        if final_slot["status"] in ("failed", "succeeded", "canceled"):
            break
        time.sleep(0.03)
    assert final_slot["status"] == "failed"
    assert "1/2 条失败" in final_slot["error_message"]
    assert "第二章去水失败" in final_slot["error_message"]


# ----------------------- Must-Fix #3: Shared child protection across pipelines


def test_job_delete_and_clear_protect_child_inherited_by_surviving_pipeline(
    service, tmp_path: Path
) -> None:
    proj, _ = _seed_project(service, tmp_path)
    pid = proj["id"]
    service.jobs.register("transcribe", lambda ctx, payload: {"ok": True})

    # Shared succeeded child originally owned by pipeline A (failed)
    _seed_job(
        service,
        "job_shared_tr",
        job_type="transcribe",
        status="succeeded",
        project_id=pid,
        payload={"project_id": pid, "pipeline_id": "job_pipe_A"},
    )
    _seed_job(
        service,
        "job_a_only_fail",
        job_type="summary.run",
        status="failed",
        project_id=pid,
        payload={"project_id": pid, "pipeline_id": "job_pipe_A"},
    )
    a_s1 = task_modes._slot(pid, "transcribe", "语音转录", project_id=pid, status="succeeded")
    a_s1["job_id"] = "job_shared_tr"
    a_s2 = task_modes._slot(pid, "summary.run", "内容总结", project_id=pid, status="failed")
    a_s2["job_id"] = "job_a_only_fail"
    _seed_job(
        service,
        "job_pipe_A",
        job_type=PIPELINE_JOB_TYPE,
        status="failed",
        payload={"steps": [{"module": "transcribe", "params": {}}], "project_ids": [pid]},
        result=_pipe_result(pid, [a_s1, a_s2], child_job_ids=["job_shared_tr", "job_a_only_fail"]),
    )

    # Pipeline B (succeeded) inherited job_shared_tr in its slot (NOT in B's child_job_ids)
    _seed_job(
        service,
        "job_b_sum",
        job_type="summary.run",
        status="succeeded",
        project_id=pid,
        payload={"project_id": pid, "pipeline_id": "job_pipe_B"},
    )
    b_s1 = task_modes._slot(pid, "transcribe", "语音转录", project_id=pid, status="succeeded")
    b_s1["job_id"] = "job_shared_tr"
    b_s1["stage"] = "上次已完成"
    b_s2 = task_modes._slot(pid, "summary.run", "内容总结", project_id=pid, status="succeeded")
    b_s2["job_id"] = "job_b_sum"
    _seed_job(
        service,
        "job_pipe_B",
        job_type=PIPELINE_JOB_TYPE,
        status="succeeded",
        payload={"steps": [{"module": "transcribe", "params": {}}], "project_ids": [pid]},
        result=_pipe_result(pid, [b_s1, b_s2], child_job_ids=["job_b_sum"]),
    )

    # 1) job.clear(failed_canceled) clears A + A's own failed child, MUST preserve job_shared_tr for B
    res_clear = service.dispatch("job.clear", {"scope": "failed_canceled"})
    assert res_clear["ok"] is True
    assert set(res_clear["data"]["deleted"]) == {"job_pipe_A", "job_a_only_fail"}
    assert service.repo.job_get("job_shared_tr") is not None
    assert service.repo.job_get("job_pipe_B") is not None

    # 2) Recreate pipeline C (failed) also referencing job_shared_tr, then job.delete(C)
    c_s1 = task_modes._slot(pid, "transcribe", "语音转录", project_id=pid, status="succeeded")
    c_s1["job_id"] = "job_shared_tr"
    _seed_job(
        service,
        "job_pipe_C",
        job_type=PIPELINE_JOB_TYPE,
        status="failed",
        result=_pipe_result(pid, [c_s1], child_job_ids=["job_shared_tr"]),
    )
    res_del = service.dispatch("job.delete", {"id": "job_pipe_C"})
    assert res_del["ok"] is True
    assert res_del["data"]["deleted"] == ["job_pipe_C"]
    assert service.repo.job_get("job_shared_tr") is not None

    # B's inherited step can STILL be rerun via task_mode.step.rerun without NOT_FOUND
    rerun = service.dispatch(
        "task_mode.step.rerun",
        {"pipeline_id": "job_pipe_B", "project_id": pid, "module": "transcribe"},
    )
    assert rerun["ok"] is True
    assert rerun["data"]["job_id"] != "job_shared_tr"
    deadline = time.time() + 3.0
    while time.time() < deadline:
        if service.jobs.get(rerun["data"]["job_id"])["status"] == "succeeded":
            break
        time.sleep(0.03)
    assert service.jobs.get(rerun["data"]["job_id"])["status"] == "succeeded"

    # 3) Once ALL pipelines (including B) are cleared via scope="terminal", shared child is deleted too
    res_term = service.dispatch("job.clear", {"scope": "terminal"})
    assert res_term["ok"] is True
    assert "job_pipe_B" in res_term["data"]["deleted"]
    assert "job_shared_tr" in res_term["data"]["deleted"]
    assert service.repo.job_get("job_shared_tr") is None
