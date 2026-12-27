"""Tests for Batch B2a backend: job.delete, job.clear, inherit job_id, and task_mode.step.rerun."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

from video_workbench.app.jobs import PIPELINE_JOB_TYPE
from video_workbench.core import task_modes


def _capture_events(service) -> list[tuple[str, dict[str, Any]]]:
    events: list[tuple[str, dict[str, Any]]] = []
    service.events.set_sink(lambda name, raw: events.append((name, json.loads(raw))))
    return events


def _seed_job(
    service,
    job_id: str,
    *,
    job_type: str = "dev.demo",
    status: str = "succeeded",
    project_id: str | None = None,
    payload: dict[str, Any] | None = None,
    result: dict[str, Any] | None = None,
    error_code: str | None = None,
) -> dict[str, Any]:
    service.repo.job_create(job_id, job_type, project_id, payload or {})
    service.repo.job_update(
        job_id,
        status=status,
        progress=1.0 if status == "succeeded" else 0.0,
        result=result,
        error_code=error_code,
    )
    return service.repo.job_get(job_id) or {}


def _seed_project(service, tmp_path: Path, *, title: str = "演示视频") -> tuple[dict[str, Any], Path]:
    root = tmp_path / "media" / title
    root.mkdir(parents=True, exist_ok=True)
    src = root / "source.mp4"
    src.write_bytes(b"fake-mp4-data")
    proj = service.repo.project_create(title=title, source_kind="local", root_dir=str(root))
    service.repo.asset_upsert(proj["id"], "source", str(src), duration_ms=10_000)
    return proj, src


def _pipeline_result(
    project_id: str,
    slots: list[dict[str, Any]],
    *,
    child_job_ids: list[str] | None = None,
) -> dict[str, Any]:
    return {
        "schema_version": 1,
        "mode_id": "custom",
        "mode_name": "测试模式",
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
                "title": "演示视频",
                "project_id": project_id,
                "steps": slots,
            }
        ],
    }


def _wait_terminal(service, job_id: str, timeout: float = 5.0) -> dict[str, Any]:
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = service.jobs.get(job_id)
        if job["status"] in ("succeeded", "failed", "canceled"):
            return job
        time.sleep(0.05)
    return service.jobs.get(job_id)


# ------------------------------------------------------------------ job.delete


def test_job_delete_standalone_and_preserves_disk_files(service, tmp_path: Path) -> None:
    events = _capture_events(service)
    proj, src = _seed_project(service, tmp_path)
    export_file = Path(proj["root_dir"]) / "export" / "out.srt"
    export_file.parent.mkdir(parents=True, exist_ok=True)
    export_file.write_text("1\n00:00:00,000 --> 00:00:01,000\nhello\n", encoding="utf-8")

    _seed_job(
        service,
        "job_done_1",
        status="succeeded",
        project_id=proj["id"],
        result={"output": str(export_file)},
    )
    resp = service.dispatch("job.delete", {"id": "job_done_1"})
    assert resp["ok"] is True
    assert resp["data"] == {"deleted": ["job_done_1"], "count": 1}
    assert service.repo.job_get("job_done_1") is None
    assert src.is_file() and export_file.is_file()
    assert ("job.deleted", {"ids": ["job_done_1"]}) in events


def test_job_delete_rejects_missing_and_active_jobs(service) -> None:
    missing = service.dispatch("job.delete", {"id": "job_nonexistent"})
    assert missing["ok"] is False
    assert missing["error"]["code"] == "NOT_FOUND"

    for idx, status in enumerate(("queued", "running")):
        jid = f"job_active_{idx}"
        _seed_job(service, jid, status=status)
        resp = service.dispatch("job.delete", {"id": jid})
        assert resp["ok"] is False
        assert resp["error"]["code"] == "CONFLICT"
        assert "进行中的任务不能删除" in resp["error"]["message"]
        assert service.repo.job_get(jid) is not None


def test_job_delete_pipeline_cascades_children_and_blocks_active_child(service) -> None:
    events = _capture_events(service)
    _seed_job(service, "job_child_result", status="succeeded")
    _seed_job(
        service,
        "job_child_payload",
        status="failed",
        payload={"pipeline_id": "job_pipe_1"},
    )
    _seed_job(
        service,
        "job_pipe_1",
        job_type=PIPELINE_JOB_TYPE,
        status="failed",
        result={"child_job_ids": ["job_child_result", "job_already_gone"]},
    )

    resp = service.dispatch("job.delete", {"id": "job_pipe_1"})
    assert resp["ok"] is True
    assert resp["data"]["count"] == 3
    assert set(resp["data"]["deleted"]) == {"job_pipe_1", "job_child_result", "job_child_payload"}
    assert service.repo.job_get("job_pipe_1") is None
    assert service.repo.job_get("job_child_result") is None
    assert service.repo.job_get("job_child_payload") is None
    deleted_events = [payload["ids"] for name, payload in events if name == "job.deleted"]
    assert deleted_events and set(deleted_events[-1]) == {
        "job_pipe_1",
        "job_child_result",
        "job_child_payload",
    }

    # Active child must block deleting even a terminal parent pipeline
    _seed_job(service, "job_child_running", status="running", payload={"pipeline_id": "job_pipe_2"})
    _seed_job(
        service,
        "job_pipe_2",
        job_type=PIPELINE_JOB_TYPE,
        status="failed",
        result={"child_job_ids": ["job_child_running"]},
    )
    blocked = service.dispatch("job.delete", {"id": "job_pipe_2"})
    assert blocked["ok"] is False
    assert blocked["error"]["code"] == "CONFLICT"
    assert service.repo.job_get("job_pipe_2") is not None
    assert service.repo.job_get("job_child_running") is not None


# ------------------------------------------------------------------- job.clear


def test_job_clear_scopes_and_pipeline_protection(service, tmp_path: Path) -> None:
    events = _capture_events(service)
    _, src = _seed_project(service, tmp_path)

    bad = service.dispatch("job.clear", {"scope": "all"})
    assert bad["ok"] is False
    assert bad["error"]["code"] == "VALIDATION"

    # Active pipeline + terminal child (must be protected in ALL scopes)
    _seed_job(service, "job_act_child", status="succeeded", payload={"pipeline_id": "job_act_pipe"})
    _seed_job(
        service,
        "job_act_pipe",
        job_type=PIPELINE_JOB_TYPE,
        status="running",
        result={"child_job_ids": ["job_act_child"]},
    )
    # Succeeded pipeline with a failed-then-retried child (protected under failed_canceled)
    _seed_job(service, "job_ok_child_fail", status="failed", payload={"pipeline_id": "job_ok_pipe"})
    _seed_job(
        service,
        "job_ok_pipe",
        job_type=PIPELINE_JOB_TYPE,
        status="succeeded",
        result={"child_job_ids": ["job_ok_child_fail"]},
    )
    # Failed pipeline with a succeeded child (cascaded under failed_canceled, protected under succeeded)
    _seed_job(
        service, "job_fail_child_ok", status="succeeded", payload={"pipeline_id": "job_fail_pipe"}
    )
    _seed_job(
        service,
        "job_fail_pipe",
        job_type=PIPELINE_JOB_TYPE,
        status="failed",
        result={"child_job_ids": ["job_fail_child_ok"]},
    )
    # Standalone jobs across statuses
    _seed_job(service, "job_solo_ok", status="succeeded")
    _seed_job(service, "job_solo_fail", status="failed")
    _seed_job(service, "job_solo_cancel", status="canceled")
    _seed_job(service, "job_solo_run", status="running")

    # 1) scope = failed_canceled
    res_fc = service.dispatch("job.clear", {"scope": "failed_canceled"})
    assert res_fc["ok"] is True
    assert set(res_fc["data"]["deleted"]) == {
        "job_fail_pipe",
        "job_fail_child_ok",
        "job_solo_fail",
        "job_solo_cancel",
    }
    assert res_fc["data"]["count"] == 4
    # Active pipeline, succeeded pipeline + its child, solo ok, solo run remain intact
    for keep_id in (
        "job_act_pipe",
        "job_act_child",
        "job_ok_pipe",
        "job_ok_child_fail",
        "job_solo_ok",
        "job_solo_run",
    ):
        assert service.repo.job_get(keep_id) is not None

    # 2) scope = succeeded
    res_ok = service.dispatch("job.clear", {"scope": "succeeded"})
    assert res_ok["ok"] is True
    assert set(res_ok["data"]["deleted"]) == {"job_ok_pipe", "job_ok_child_fail", "job_solo_ok"}
    assert service.repo.job_get("job_act_pipe") is not None
    assert service.repo.job_get("job_act_child") is not None
    assert service.repo.job_get("job_solo_run") is not None

    # 3) scope = terminal with nothing left deletable -> count=0, no extra event
    before_events = len(events)
    res_empty = service.dispatch("job.clear", {"scope": "terminal"})
    assert res_empty["ok"] is True
    assert res_empty["data"] == {"deleted": [], "count": 0}
    assert len(events) == before_events
    assert src.is_file()


# ---------------------------------------------- inherit() job_id preservation


def test_resume_pipeline_preserves_inherited_job_id_and_allows_step_rerun(
    service, monkeypatch, tmp_path: Path
) -> None:
    proj, _src = _seed_project(service, tmp_path)
    pid = proj["id"]
    service.repo.transcript_upsert(
        pid,
        language="zh",
        segments=[{"id": "s1", "start_ms": 0, "end_ms": 1500, "text": "已有字幕"}],
    )

    # Register fast stub handlers for transcribe + summary.run
    executed: list[tuple[str, dict[str, Any]]] = []
    service.jobs.register(
        "transcribe",
        lambda ctx, payload: (executed.append(("transcribe", dict(payload))), {"ok": True})[1],
    )
    service.jobs.register(
        "summary.run",
        lambda ctx, payload: (executed.append(("summary.run", dict(payload))), {"ok": True})[1],
    )

    _seed_job(
        service,
        "job_old_tr",
        job_type="transcribe",
        status="succeeded",
        project_id=pid,
        payload={"project_id": pid, "pipeline_id": "job_old_pipe", "engine": "whisper"},
    )
    steps = [
        {"module": "transcribe", "params": {"engine": "whisper"}},
        {"module": "summary.run", "params": {}},
    ]
    tr_slot = task_modes._slot(
        pid, "transcribe", "语音转录", project_id=pid, status="succeeded", step_index=1, step_total=2
    )
    tr_slot.update({"progress": 1.0, "stage": "完成", "job_id": "job_old_tr"})
    sum_slot = task_modes._slot(
        pid, "summary.run", "内容总结", project_id=pid, status="failed", step_index=2, step_total=2
    )
    sum_slot.update({"error_message": "boom", "job_id": "job_old_sum", "can_retry": True})
    slots = [tr_slot, sum_slot]
    _seed_job(
        service,
        "job_old_pipe",
        job_type=PIPELINE_JOB_TYPE,
        status="failed",
        payload={"mode_id": "custom", "steps": steps, "project_ids": [pid]},
        result=_pipeline_result(pid, slots, child_job_ids=["job_old_tr", "job_old_sum"]),
    )

    # Stub _launch so resume_pipeline doesn't actually race background threads
    monkeypatch.setattr(service.pipelines, "_launch", lambda *a, **k: None)
    resumed = service.pipelines.resume_pipeline("job_old_pipe")
    new_pipe_id = resumed["pipeline_id"]
    new_pipe_row = service.repo.job_get(new_pipe_id)
    assert new_pipe_row is not None
    tr_slot = new_pipe_row["result"]["groups"][0]["steps"][0]
    assert tr_slot["status"] == "succeeded"
    assert tr_slot["stage"] == "上次已完成"
    assert tr_slot["job_id"] == "job_old_tr"

    # While new_pipe_id is still active (running), step_rerun must reject with CONFLICT
    active_blocked = service.dispatch(
        "task_mode.step.rerun",
        {"pipeline_id": new_pipe_id, "project_id": pid, "module": "transcribe"},
    )
    assert active_blocked["ok"] is False
    assert active_blocked["error"]["code"] == "CONFLICT"

    # Finish the resumed pipeline, then rerun the inherited step: new job binds to new_pipe_id
    run = service.pipelines.get_run(new_pipe_id)
    assert run is not None
    with service.pipelines._lock:
        service.pipelines._runs.pop(new_pipe_id, None)
    run.finish("failed")
    rerun = service.dispatch(
        "task_mode.step.rerun",
        {"pipeline_id": new_pipe_id, "project_id": pid, "module": "transcribe"},
    )
    assert rerun["ok"] is True
    new_job_id = rerun["data"]["job_id"]
    assert new_job_id and new_job_id != "job_old_tr"
    done = _wait_terminal(service, new_job_id)
    assert done["status"] == "succeeded"
    assert done["payload"]["pipeline_id"] == new_pipe_id
    # Old pipeline's slot must remain untouched
    old_pipe_after = service.repo.job_get("job_old_pipe")
    assert old_pipe_after["result"]["groups"][0]["steps"][0]["job_id"] == "job_old_tr"


# ------------------------------------------------------- task_mode.step.rerun


def test_step_rerun_validation_manual_gates_and_active_rejection(service, tmp_path: Path) -> None:
    proj, _src = _seed_project(service, tmp_path)
    pid = proj["id"]
    slots = [
        task_modes._slot(pid, "transcribe", "语音转录", project_id=pid, status="running"),
        task_modes._slot(
            pid, "clip.review", "人工挑片", project_id=pid, kind="manual_review", status="skipped"
        ),
    ]
    _seed_job(
        service,
        "job_pipe_val",
        job_type=PIPELINE_JOB_TYPE,
        status="failed",
        payload={"steps": [{"module": "transcribe", "params": {}}], "project_ids": [pid]},
        result=_pipeline_result(pid, slots),
    )

    assert service.dispatch(
        "task_mode.step.rerun", {"pipeline_id": "job_missing", "project_id": pid, "module": "transcribe"}
    )["error"]["code"] == "NOT_FOUND"

    for manual_mod in ("clip.review", "merge.run", "download.batch"):
        res = service.dispatch(
            "task_mode.step.rerun",
            {"pipeline_id": "job_pipe_val", "project_id": pid, "module": manual_mod},
        )
        assert res["ok"] is False
        assert res["error"]["code"] == "CONFLICT"

    active_res = service.dispatch(
        "task_mode.step.rerun",
        {"pipeline_id": "job_pipe_val", "project_id": pid, "module": "transcribe"},
    )
    assert active_res["ok"] is False
    assert active_res["error"]["code"] == "CONFLICT"


def test_step_rerun_backed_step_delegates_without_downstream(service, tmp_path: Path) -> None:
    proj, _src = _seed_project(service, tmp_path)
    pid = proj["id"]
    ran: list[str] = []
    service.jobs.register("transcribe", lambda ctx, payload: (ran.append("transcribe"), {"ok": 1})[1])
    service.jobs.register("summary.run", lambda ctx, payload: (ran.append("summary.run"), {"ok": 1})[1])

    _seed_job(
        service,
        "job_backed_tr",
        job_type="transcribe",
        status="succeeded",
        project_id=pid,
        payload={"project_id": pid, "pipeline_id": "job_pipe_backed"},
    )
    tr_slot = task_modes._slot(pid, "transcribe", "语音转录", project_id=pid, status="succeeded")
    tr_slot["job_id"] = "job_backed_tr"
    sum_slot = task_modes._slot(pid, "summary.run", "内容总结", project_id=pid, status="pending")
    _seed_job(
        service,
        "job_pipe_backed",
        job_type=PIPELINE_JOB_TYPE,
        status="succeeded",
        payload={
            "steps": [{"module": "transcribe", "params": {}}, {"module": "summary.run", "params": {}}],
            "project_ids": [pid],
        },
        result=_pipeline_result(pid, [tr_slot, sum_slot], child_job_ids=["job_backed_tr"]),
    )

    resp = service.dispatch(
        "task_mode.step.rerun",
        {"pipeline_id": "job_pipe_backed", "project_id": pid, "module": "transcribe"},
    )
    assert resp["ok"] is True
    new_jid = resp["data"]["job_id"]
    assert new_jid and new_jid != "job_backed_tr"
    assert _wait_terminal(service, new_jid)["status"] == "succeeded"
    assert ran == ["transcribe"]

    # Wait briefly for watcher thread to persist updated slot
    deadline = time.time() + 3.0
    while time.time() < deadline:
        row = service.repo.job_get("job_pipe_backed")
        slot = row["result"]["groups"][0]["steps"][0]
        if slot["job_id"] == new_jid and slot["status"] == "succeeded":
            break
        time.sleep(0.05)
    row = service.repo.job_get("job_pipe_backed")
    assert row["result"]["groups"][0]["steps"][0]["job_id"] == new_jid
    assert row["result"]["groups"][0]["steps"][1]["status"] == "pending"


def test_step_rerun_unbacked_skipped_transcribe_forces_asr_and_attaches_slot(
    service, tmp_path: Path
) -> None:
    events = _capture_events(service)
    proj, _src = _seed_project(service, tmp_path)
    pid = proj["id"]
    captured_payloads: list[dict[str, Any]] = []
    service.jobs.register(
        "transcribe",
        lambda ctx, payload: (captured_payloads.append(dict(payload)), {"ok": True})[1],
    )

    tr_slot = task_modes._slot(pid, "transcribe", "语音转录", project_id=pid, status="skipped")
    tr_slot["stage"] = "已复用平台字幕，跳过本机转录"
    sum_slot = task_modes._slot(pid, "summary.run", "内容总结", project_id=pid, status="skipped")
    _seed_job(
        service,
        "job_pipe_skip",
        job_type=PIPELINE_JOB_TYPE,
        status="succeeded",
        payload={
            "steps": [
                {"module": "transcribe", "params": {"engine": "whisper", "language": "zh"}},
                {"module": "summary.run", "params": {}},
            ],
            "project_ids": [pid],
        },
        result=_pipeline_result(pid, [tr_slot, sum_slot]),
    )

    resp = service.dispatch(
        "task_mode.step.rerun",
        {"pipeline_id": "job_pipe_skip", "project_id": pid, "module": "transcribe"},
    )
    assert resp["ok"] is True
    new_jid = resp["data"]["job_id"]
    assert new_jid
    done = _wait_terminal(service, new_jid)
    assert done["status"] == "succeeded"
    assert captured_payloads and captured_payloads[0].get("force") is True
    assert captured_payloads[0].get("pipeline_id") == "job_pipe_skip"

    row = service.repo.job_get("job_pipe_skip")
    assert new_jid in row["result"]["child_job_ids"]
    assert row["result"]["groups"][0]["steps"][0]["job_id"] == new_jid
    # Downstream step stays untouched (never auto-run)
    assert row["result"]["groups"][0]["steps"][1]["status"] == "skipped"
    assert any(name == "job.updated" and p.get("id") == "job_pipe_skip" for name, p in events)


def test_step_rerun_unbacked_sync_step_trusts_out_dir_and_surfaces_missing_prereq(
    service, tmp_path: Path
) -> None:
    proj, src = _seed_project(service, tmp_path)
    pid = proj["id"]
    service.repo.transcript_upsert(
        pid,
        language="zh",
        segments=[{"id": "s1", "start_ms": 0, "end_ms": 2000, "text": "第一句字幕"}],
    )
    ext_out = tmp_path / "external_out"
    ext_out.mkdir(parents=True, exist_ok=True)

    exp_slot = task_modes._slot(
        pid, "subtitle.export", "导出字幕", project_id=pid, kind="sync", status="skipped"
    )
    split_slot = task_modes._slot(
        pid, "subtitle.split", "智能断句", project_id=pid, status="skipped"
    )
    _seed_job(
        service,
        "job_pipe_sync",
        job_type=PIPELINE_JOB_TYPE,
        status="succeeded",
        payload={
            "out_dir": str(ext_out),
            "steps": [
                {"module": "subtitle.export", "params": {"formats": "srt"}},
                {"module": "subtitle.split", "params": {}},
            ],
            "project_ids": [pid],
        },
        result=_pipeline_result(pid, [exp_slot, split_slot]),
    )

    # 1) Sync step succeeds using persisted external out_dir without manual re-pick
    sync_res = service.dispatch(
        "task_mode.step.rerun",
        {"pipeline_id": "job_pipe_sync", "project_id": pid, "module": "subtitle.export"},
    )
    assert sync_res["ok"] is True
    assert sync_res["data"]["job"] is None
    assert sync_res["data"]["status"] == "succeeded"
    assert list(ext_out.glob("*.srt"))
    row = service.repo.job_get("job_pipe_sync")
    assert row["result"]["groups"][0]["steps"][0]["status"] == "succeeded"

    # 2) Prerequisite failure (LLM not configured for subtitle.split) surfaces real WBError
    split_res = service.dispatch(
        "task_mode.step.rerun",
        {"pipeline_id": "job_pipe_sync", "project_id": pid, "module": "subtitle.split"},
    )
    assert split_res["ok"] is False
    assert split_res["error"]["code"] == "LLM_NOT_CONFIGURED"

    # 3) Missing source video rejects with NOT_FOUND
    src.unlink()
    missing_src = service.dispatch(
        "task_mode.step.rerun",
        {"pipeline_id": "job_pipe_sync", "project_id": pid, "module": "subtitle.export"},
    )
    assert missing_src["ok"] is False
    assert missing_src["error"]["code"] == "NOT_FOUND"


def test_b2a_rpc_baseline_contains_new_routes(service) -> None:
    baseline_path = Path(__file__).with_name("rpc_baseline.txt")
    expected = [
        line.strip()
        for line in baseline_path.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    assert expected == sorted(expected)
    for route in ("job.clear", "job.delete", "task_mode.step.rerun"):
        assert route in expected
        assert route in service.router.names()
    assert sorted(service.router.names()) == expected
