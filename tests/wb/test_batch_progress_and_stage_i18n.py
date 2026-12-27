"""Batch step progress aggregation (#8) and pipeline stage localization (#3) tests."""

from __future__ import annotations

import queue
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from video_workbench.core import task_modes
from video_workbench.core.modes.slots import _format_batch_stage, _localize_skip_reason


def _make_project(service, tmp_path: Path, name: str) -> str:
    row = service.repo.project_create(
        title=f"批次测试 {name}",
        source_kind="local",
        root_dir=str(Path(service.cfg.media_root) / f"b2b_{name}"),
    )
    video = tmp_path / f"{name}.mp4"
    video.write_bytes(b"b2b-video-bytes" * 32)
    service.repo.asset_upsert_singleton(row["id"], "source", str(video))
    service.repo.transcript_upsert(
        row["id"],
        language="zh",
        model="stub",
        segments=[
            {"id": "s1", "start_ms": 0, "end_ms": 10_000, "text": "第一段没有词级时间戳"},
            {"id": "s2", "start_ms": 10_000, "end_ms": 20_000, "text": "第二段没有词级时间戳"},
        ],
    )
    return str(row["id"])


def _seed_candidates(service, project_id: str, count: int) -> list[str]:
    ids: list[str] = []
    for idx in range(count):
        row = service.repo.candidate_insert(
            project_id,
            title=f"片段 {idx + 1}",
            start_ms=idx * 5_000,
            end_ms=(idx + 1) * 5_000,
            kind="segment",
            score=80 + idx,
        )
        ids.append(str(row["id"]))
    return ids


def _slot_of(snapshot: dict[str, Any], module: str) -> dict[str, Any]:
    for group in snapshot.get("groups") or []:
        for slot in group.get("steps") or []:
            if slot.get("module") == module:
                return slot
    raise AssertionError(f"找不到模块槽 {module}: {snapshot}")


def _wait_until(predicate, timeout: float = 12.0, desc: str = "条件"):
    deadline = time.time() + timeout
    while time.time() < deadline:
        val = predicate()
        if val:
            return val
        time.sleep(0.02)
    raise AssertionError(f"{desc} 未在 {timeout}s 内满足")


def _drain(coordinator, timeout: float = 15.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        with coordinator._lock:
            alive = [t for t in coordinator._threads if t.is_alive()]
        if not alive:
            return
        for thread in alive:
            thread.join(timeout=max(0.05, deadline - time.time()))
    raise AssertionError("流水线后台线程超时未结束")


def test_batch_clip_export_progress_monotonic_and_registers_all_children(
    service, monkeypatch, tmp_path
):
    """4 条 clip.export 批量导出：子任务号立即全登记、进度单调递增不锯齿、绝不提前 succeeded。"""
    project_id = _make_project(service, tmp_path, "export4")
    cand_ids = _seed_candidates(service, project_id, 4)

    monkeypatch.setattr(service.pipelines, "POLL_SECONDS", 0.02)
    monkeypatch.setattr(task_modes, "_PIPELINE_PUSH_SECONDS", 0.0)
    monkeypatch.setattr(
        service,
        "_clip_export_plan",
        lambda pid, cand, **kw: {
            "project_id": pid,
            "candidate_id": str(cand["id"]),
            "batch_id": str(kw.get("batch_id") or ""),
            "output": str(tmp_path / f"out_{cand['id']}.mp4"),
            "mode": "precise",
        },
    )

    started_q: queue.Queue[int] = queue.Queue()
    allow_finish = [threading.Event() for _ in range(4)]

    def _stub_export(ctx, payload):
        cid = str(payload.get("candidate_id") or "")
        idx = cand_ids.index(cid)
        ctx.progress(0.5, stage="编码中")
        started_q.put(idx)
        assert allow_finish[idx].wait(timeout=10.0), f"clip {idx} 未收到放行信号"
        out = Path(str(payload.get("output") or (tmp_path / f"fallback_{idx}.mp4")))
        out.write_bytes(b"mp4")
        return {"path": str(out), "candidate_id": cid}

    monkeypatch.setitem(service.jobs._handlers, "clip.export", _stub_export)

    events_lock = threading.Lock()
    slot_history: list[tuple[str, float, str, int, int]] = []
    orig_emit = service.events.emit

    def _capture_emit(
        name: str, payload: dict[str, Any] | None = None, key: str | None = None
    ) -> None:
        if name in ("job.updated", "job.finished") and isinstance(payload, dict):
            res = payload.get("result")
            if isinstance(res, dict) and isinstance(res.get("groups"), list):
                try:
                    slot = _slot_of(res, "clip.export")
                except AssertionError:
                    slot = None
                if slot is not None:
                    with events_lock:
                        slot_history.append(
                            (
                                str(slot.get("status") or ""),
                                float(slot.get("progress") or 0.0),
                                str(slot.get("stage") or ""),
                                int(slot.get("batch_total") or 0),
                                int(slot.get("batch_done") or 0),
                            )
                        )
        orig_emit(name, payload, key=key)

    monkeypatch.setattr(service.events, "emit", _capture_emit)

    steps = task_modes.validate_steps(
        [
            {"module": "transcribe", "params": {}},
            {"module": "clip.analyze", "params": {}},
            {"module": "clip.export", "params": {"output_mode": "batch"}},
        ]
    )
    started_info = service.pipelines.start_for_projects(
        [project_id],
        steps=steps,
        mode_id="test_b2b_export",
        source_kind="local",
        skip_existing=True,
    )
    pipeline_id = str(started_info["pipeline_id"])
    assert pipeline_id

    try:
        # 1) 第 1 条跑到 50% 时：4 个子任务号必须已经全部写进 child_job_ids！
        first_idx = started_q.get(timeout=8.0)

        def _child_ids_ready():
            row = service.repo.job_get(pipeline_id) or {}
            res = row.get("result") or {}
            cids = list(res.get("child_job_ids") or [])
            slot = _slot_of(res, "clip.export")
            if len(cids) == 4 and float(slot.get("progress") or 0.0) > 0.0:
                return res, slot
            return None

        res1, slot1 = _wait_until(_child_ids_ready, desc="4 个子任务号立即登记且第 1 条推进")
        assert len(res1["child_job_ids"]) == 4
        assert slot1["batch_total"] == 4
        assert slot1["status"] == "running"
        assert 0.05 <= float(slot1["progress"]) < 0.30
        assert "第 1/4 条" in str(slot1["stage"])

        # 2) 放行第 1 条完成；此时第 2 条仍卡在 50%（或刚启动）：
        #    绝不能变成 succeeded / 1.0，也不能跌回 0！
        allow_finish[first_idx].set()

        def _after_first():
            row = service.repo.job_get(pipeline_id) or {}
            slot = _slot_of(row.get("result") or {}, "clip.export")
            if int(slot.get("batch_done") or 0) >= 1:
                return slot
            return None

        slot_after_1 = _wait_until(_after_first, desc="第 1 条完成后的聚合快照")
        assert slot_after_1["status"] == "running"
        assert 0.25 <= float(slot_after_1["progress"]) < 0.60
        assert slot_after_1["batch_total"] == 4
        assert "第 2/4 条" in str(slot_after_1["stage"])

        # 3) 依次放行第 2、3、4 条（按 heavy 池实际调度顺序），检查中间里程碑
        second_idx = started_q.get(timeout=8.0)
        allow_finish[second_idx].set()
        slot_after_2 = _wait_until(
            lambda: (
                s
                if int(
                    (s := _slot_of((service.repo.job_get(pipeline_id) or {}).get("result") or {}, "clip.export")).get(
                        "batch_done"
                    )
                    or 0
                )
                >= 2
                else None
            ),
            desc="第 2 条完成后的聚合快照",
        )
        assert slot_after_2["status"] == "running"
        assert 0.50 <= float(slot_after_2["progress"]) < 0.85
        assert "第 3/4 条" in str(slot_after_2["stage"])

        third_idx = started_q.get(timeout=8.0)
        allow_finish[third_idx].set()
        slot_after_3 = _wait_until(
            lambda: (
                s
                if int(
                    (s := _slot_of((service.repo.job_get(pipeline_id) or {}).get("result") or {}, "clip.export")).get(
                        "batch_done"
                    )
                    or 0
                )
                >= 3
                else None
            ),
            desc="第 3 条完成后的聚合快照",
        )
        assert slot_after_3["status"] == "running"
        assert 0.75 <= float(slot_after_3["progress"]) <= 0.99
        assert "第 4/4 条" in str(slot_after_3["stage"])

        fourth_idx = started_q.get(timeout=8.0)
        allow_finish[fourth_idx].set()
        _drain(service.pipelines)
    finally:
        for ev in allow_finish:
            ev.set()

    final_row = service.repo.job_get(pipeline_id) or {}
    assert final_row["status"] == "succeeded"
    final_slot = _slot_of(final_row["result"], "clip.export")
    assert final_slot["status"] == "succeeded"
    assert final_slot["progress"] == pytest.approx(1.0)
    assert final_slot["batch_total"] == 4
    assert final_slot["batch_done"] == 4
    assert len(final_row["result"]["child_job_ids"]) == 4

    # 校验全过程事件历史：进度严格单调不回退、未完成前绝不出现 succeeded 或 1.0
    with events_lock:
        history = list(slot_history)
    assert history, "应捕获到批量导出快照事件"
    progresses = [p for _st, p, _stg, _bt, _bd in history]
    for prev, curr in zip(progresses, progresses[1:]):
        assert curr >= prev - 1e-9, f"进度发生回退：{progresses}"
    for status, prog, _stage, btotal, bdone in history:
        if btotal == 4 and bdone < 4:
            assert status != "succeeded", f"未完成前提前 succeeded: {history}"
            assert prog < 1.0, f"未完成前提前 1.0: {history}"


def test_batch_clip_export_out_of_order_completion_stays_smooth(service, tmp_path):
    """预提交批量子任务乱序执行（第 2 条先跑、第 1 条仍排队）时，聚合状态与进度依然平滑准确。"""
    project_id = _make_project(service, tmp_path, "ooo")
    steps = task_modes.validate_steps(
        [
            {"module": "transcribe", "params": {}},
            {"module": "clip.analyze", "params": {}},
            {"module": "clip.export", "params": {"output_mode": "batch"}},
        ]
    )
    run = service.pipelines.create_pipeline(
        mode_id="test_ooo",
        source_kind="local",
        steps=steps,
        project_ids=[project_id],
    )
    assert run is not None
    slot_key = run.begin_step(project_id, "clip.export")

    job_ids: list[str] = []
    for idx in range(4):
        jid = f"job_ooo_{idx}"
        service.repo.job_create(jid, "clip.export", project_id, {"index": idx})
        job_ids.append(jid)

    run.begin_batch(slot_key, 4, job_ids=job_ids)
    snap0 = run.snapshot()
    assert snap0["child_job_ids"] == job_ids
    slot0 = _slot_of(snap0, "clip.export")
    assert slot0["batch_total"] == 4
    assert slot0["status"] == "queued"
    assert slot0["progress"] == pytest.approx(0.0)
    assert slot0["stage"] == "第 1/4 条"

    # job_2 先开始跑（50%），job_0 仍在排队
    service.repo.job_update(job_ids[1], status="running", progress=0.5, stage="压制中")
    run.note_child(slot_key, service.jobs.get(job_ids[0]))
    slot1 = _slot_of(run.snapshot(), "clip.export")
    assert slot1["status"] == "running"
    assert slot1["progress"] == pytest.approx(0.125)
    assert slot1["batch_done"] == 0
    assert slot1["stage"] == "第 1/4 条 · 压制中"

    # job_2 跑完（succeeded），job_0 仍在排队 -> 25%，保持 running，显示第 2/4 条
    service.repo.job_update(job_ids[1], status="succeeded", progress=1.0, stage="完成")
    run.note_child(slot_key, service.jobs.get(job_ids[0]))
    slot2 = _slot_of(run.snapshot(), "clip.export")
    assert slot2["status"] == "running"
    assert slot2["progress"] == pytest.approx(0.25)
    assert slot2["batch_done"] == 1
    assert slot2["stage"] == "第 2/4 条"

    run.end_batch(slot_key)
    run.end_step(slot_key, "succeeded")
    run.finish("succeeded")


def test_sequential_batch_isolated_progress_monotonic_no_sawtooth(
    service, monkeypatch, tmp_path
):
    """逐条提交的 _run_batch_isolated（如 clip.copy 3 条）：进度 0 -> 0.33 -> 0.67 -> 1.0 无锯齿。"""
    project_id = _make_project(service, tmp_path, "seq3")
    cand_ids = _seed_candidates(service, project_id, 3)

    monkeypatch.setattr(service.pipelines, "POLL_SECONDS", 0.02)
    monkeypatch.setattr(task_modes, "_PIPELINE_PUSH_SECONDS", 0.0)

    def _fake_clip_copy(candidate_id: str, regenerate: bool = False):
        job = service.jobs.submit(
            "clip.copy",
            project_id,
            {"candidate_id": candidate_id, "regenerate": regenerate},
        )
        return {"job": job}

    monkeypatch.setattr(service, "clip_copy", _fake_clip_copy)

    started = [threading.Event() for _ in range(3)]
    allow_finish = [threading.Event() for _ in range(3)]

    def _stub_copy_job(ctx, payload):
        idx = cand_ids.index(str(payload["candidate_id"]))
        ctx.progress(0.5, stage="生成标题")
        started[idx].set()
        assert allow_finish[idx].wait(timeout=10.0)
        return {"candidate_id": payload["candidate_id"], "title": f"标题 {idx + 1}"}

    monkeypatch.setitem(service.jobs._handlers, "clip.copy", _stub_copy_job)

    events_lock = threading.Lock()
    history: list[tuple[str, float, str, int, int]] = []
    orig_emit = service.events.emit

    def _capture_emit(
        name: str, payload: dict[str, Any] | None = None, key: str | None = None
    ) -> None:
        if name in ("job.updated", "job.finished") and isinstance(payload, dict):
            res = payload.get("result")
            if isinstance(res, dict) and isinstance(res.get("groups"), list):
                try:
                    slot = _slot_of(res, "clip.copy")
                except AssertionError:
                    slot = None
                if slot is not None:
                    with events_lock:
                        history.append(
                            (
                                str(slot.get("status") or ""),
                                float(slot.get("progress") or 0.0),
                                str(slot.get("stage") or ""),
                                int(slot.get("batch_total") or 0),
                                int(slot.get("batch_done") or 0),
                            )
                        )
        orig_emit(name, payload, key=key)

    monkeypatch.setattr(service.events, "emit", _capture_emit)

    steps = task_modes.validate_steps(
        [
            {"module": "transcribe", "params": {}},
            {"module": "clip.analyze", "params": {}},
            {"module": "clip.copy", "params": {"scope": "all"}},
        ]
    )
    started_info = service.pipelines.start_for_projects(
        [project_id],
        steps=steps,
        mode_id="test_seq_copy",
        source_kind="local",
        skip_existing=True,
    )
    pipeline_id = str(started_info["pipeline_id"])
    assert pipeline_id

    try:
        assert started[0].wait(timeout=8.0)
        slot0 = _wait_until(
            lambda: (
                s
                if float(
                    (s := _slot_of((service.repo.job_get(pipeline_id) or {}).get("result") or {}, "clip.copy")).get(
                        "progress"
                    )
                    or 0.0
                )
                >= 0.10
                else None
            ),
            desc="第 1 条 clip.copy 进度",
        )
        assert slot0["batch_total"] == 3
        assert slot0["status"] == "running"
        assert slot0["stage"] == "第 1/3 条 · 生成标题"

        allow_finish[0].set()
        assert started[1].wait(timeout=8.0)
        slot1 = _wait_until(
            lambda: (
                s
                if float(
                    (s := _slot_of((service.repo.job_get(pipeline_id) or {}).get("result") or {}, "clip.copy")).get(
                        "progress"
                    )
                    or 0.0
                )
                >= 0.45
                else None
            ),
            desc="第 2 条 clip.copy 进度",
        )
        assert slot1["status"] == "running"
        assert slot1["batch_done"] == 1
        assert slot1["stage"] == "第 2/3 条 · 生成标题"

        allow_finish[1].set()
        assert started[2].wait(timeout=8.0)
        allow_finish[2].set()
        _drain(service.pipelines)
    finally:
        for ev in allow_finish:
            ev.set()

    final_row = service.repo.job_get(pipeline_id) or {}
    assert final_row["status"] == "succeeded"
    final_slot = _slot_of(final_row["result"], "clip.copy")
    assert final_slot["status"] == "succeeded"
    assert final_slot["progress"] == pytest.approx(1.0)
    assert final_slot["batch_total"] == 3
    assert final_slot["batch_done"] == 3
    assert len(final_row["result"]["child_job_ids"]) == 3

    with events_lock:
        snapshot_seq = list(history)
    progresses = [p for _st, p, _stg, _bt, _bd in snapshot_seq]
    for prev, curr in zip(progresses, progresses[1:]):
        assert curr >= prev - 1e-9, f"逐条批量进度回退：{progresses}"
    for status, prog, _stage, btotal, bdone in snapshot_seq:
        if btotal == 3 and bdone < 3:
            assert status != "succeeded"
            assert prog < 1.0


def test_sync_batch_isolated_updates_batch_progress(service, monkeypatch, tmp_path):
    """同步批量步骤（clip.cover，不经过 _wait_job）同样更新 batch_total/batch_done。"""
    project_id = _make_project(service, tmp_path, "cover3")
    _seed_candidates(service, project_id, 3)

    monkeypatch.setattr(task_modes, "_PIPELINE_PUSH_SECONDS", 0.0)
    called: list[str] = []
    monkeypatch.setattr(
        service,
        "clip_cover_frames",
        lambda candidate_id, count=4: called.append(str(candidate_id)) or {"frames": []},
    )

    steps = task_modes.validate_steps(
        [
            {"module": "transcribe", "params": {}},
            {"module": "clip.analyze", "params": {}},
            {"module": "clip.cover", "params": {"scope": "all", "count": 4}},
        ]
    )
    started_info = service.pipelines.start_for_projects(
        [project_id],
        steps=steps,
        mode_id="test_cover3",
        source_kind="local",
        skip_existing=True,
    )
    pipeline_id = str(started_info["pipeline_id"])
    assert pipeline_id
    _drain(service.pipelines)

    assert len(called) == 3
    row = service.repo.job_get(pipeline_id) or {}
    assert row["status"] == "succeeded"
    slot = _slot_of(row["result"], "clip.cover")
    assert slot["status"] == "succeeded"
    assert slot["progress"] == pytest.approx(1.0)
    assert slot["batch_total"] == 3
    assert slot["batch_done"] == 3


def test_subtitle_split_no_word_timestamps_localized_in_pipeline_slot(
    service, monkeypatch, tmp_path
):
    """subtitle.split 返回 skipped/no_word_timestamps 时，流水线槽位显示中文且保留原始 JSON reason。"""
    project_id = _make_project(service, tmp_path, "split_skip")

    class _StubLLM:
        model = "stub-llm"
        configured = True

        def require(self) -> None:
            return None

    monkeypatch.setattr(service, "_llm_client", lambda task="subtitle": _StubLLM())
    monkeypatch.setattr(service.pipelines, "POLL_SECONDS", 0.02)

    steps = task_modes.validate_steps(
        [
            {"module": "transcribe", "params": {}},
            {"module": "subtitle.split", "params": {"allow_no_words": "skip"}},
        ]
    )
    started_info = service.pipelines.start_for_projects(
        [project_id],
        steps=steps,
        mode_id="test_split_i18n",
        source_kind="local",
        skip_existing=True,
    )
    pipeline_id = str(started_info["pipeline_id"])
    assert pipeline_id
    _drain(service.pipelines)

    row = service.repo.job_get(pipeline_id) or {}
    assert row["status"] == "succeeded"
    slot = _slot_of(row["result"], "subtitle.split")
    assert slot["status"] == "skipped"
    assert slot["stage"] == "缺少词级时间戳，已跳过断句"
    assert "no_word_timestamps" not in slot["stage"]

    # 原始子任务 result.reason 必须保持英文码，供前端 SplitReviewPanel.tsx 判断
    child_id = str(slot.get("job_id") or "")
    assert child_id
    child_row = service.repo.job_get(child_id) or {}
    assert (child_row.get("result") or {}).get("skipped") is True
    assert (child_row.get("result") or {}).get("reason") == "no_word_timestamps"
    assert child_row.get("stage") == "缺少词级时间戳，已跳过断句"


def test_localize_skip_reason_and_format_batch_stage_helpers():
    assert _localize_skip_reason("no_word_timestamps") == "缺少词级时间戳，已跳过断句"
    assert _localize_skip_reason("自定义中文原因") == "自定义中文原因"
    assert _localize_skip_reason("") == ""
    assert _format_batch_stage(2, 4, "") == "第 2/4 条"
    assert _format_batch_stage(2, 4, "烧录字幕") == "第 2/4 条 · 烧录字幕"
    assert _format_batch_stage(2, 4, "完成") == "第 2/4 条"
    assert _format_batch_stage(2, 4, "第 2/4 条") == "第 2/4 条"
