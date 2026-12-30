"""R4 regression tests: job cleanup guards, step rerun batches, whole chapters, longform balance, partial failures."""

from __future__ import annotations

import json
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from video_workbench.app.errors import WBError
from video_workbench.app.jobs import PIPELINE_JOB_TYPE
from video_workbench.core import clip_longform, clip_longform_balance, task_modes
from video_workbench.core.modes.tracker import PipelineRunTracker


def _seed_project(service, tmp_path: Path, *, title: str = "演示视频") -> tuple[dict[str, Any], Path]:
    root = tmp_path / "media" / title
    root.mkdir(parents=True, exist_ok=True)
    src = root / "source.mp4"
    src.write_bytes(b"fake-mp4-data")
    proj = service.repo.project_create(title=title, source_kind="local", root_dir=str(root))
    service.repo.asset_upsert(proj["id"], "source", str(src), duration_ms=600_000)
    return proj, src


def _seed_job(service, job_id: str, *, job_type: str = "dev.demo", status: str = "succeeded", project_id: str | None = None, payload: dict[str, Any] | None = None, result: dict[str, Any] | None = None) -> dict[str, Any]:
    service.repo.job_create(job_id, job_type, project_id, payload or {})
    service.repo.job_update(job_id, status=status, progress=1.0 if status == "succeeded" else 0.0, result=result)
    return service.repo.job_get(job_id) or {}


def _pipeline_result(project_id: str, slots: list[dict[str, Any]], *, child_ids: list[str] | None = None) -> dict[str, Any]:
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
        "child_job_ids": list(child_ids or []),
        "groups": [{"group_key": project_id, "title": "演示视频", "project_id": project_id, "steps": slots}],
    }


def _wait(predicate, timeout: float = 4.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return bool(predicate())


# ------------------------------------------------------------------ P1-08


def test_batch_child_protected_while_parent_active_and_sql_guard(service) -> None:
    _seed_job(service, "job_batch_live", job_type="download.batch", status="running")
    _seed_job(
        service,
        "job_batch_child_done",
        status="succeeded",
        payload={"parent_job_id": "job_batch_live"},
    )
    assert service.dispatch("job.delete", {"id": "job_batch_child_done"})["error"]["code"] == "CONFLICT"
    cleared = service.dispatch("job.clear", {"scope": "terminal"})
    assert cleared["ok"] and "job_batch_child_done" not in cleared["data"]["deleted"]
    assert service.repo.job_get("job_batch_child_done") is not None
    assert service.repo.job_get("job_batch_live") is not None

    # SQL 层原子保护：即使上层状态检查与删除之间有 TOCTOU，也不能删掉活跃任务。
    assert service.repo.job_delete_many(["job_batch_live"]) == []
    assert service.repo.job_get("job_batch_live") is not None

    _seed_job(service, "job_batch_parent_done", job_type="download.batch", status="succeeded", result={"items": [{"job_id": "job_batch_child_active"}]})
    _seed_job(service, "job_batch_child_active", status="running", payload={"parent_job_id": "job_batch_parent_done"})
    assert service.dispatch("job.delete", {"id": "job_batch_parent_done"})["error"]["code"] == "CONFLICT"

    # 已取消的父批次只要仍有运行中子任务，job.clear(terminal) 不得删除父或子。
    _seed_job(service, "job_batch_canceled_parent", job_type="download.batch", status="canceled", result={"items": [{"job_id": "job_batch_canceled_child_live"}]})
    _seed_job(service, "job_batch_canceled_child_live", status="running", payload={"parent_job_id": "job_batch_canceled_parent"})
    cleared_c = service.dispatch("job.clear", {"scope": "terminal"})
    assert cleared_c["ok"]
    assert "job_batch_canceled_parent" not in cleared_c["data"]["deleted"]
    assert "job_batch_canceled_child_live" not in cleared_c["data"]["deleted"]
    assert service.repo.job_get("job_batch_canceled_parent") is not None
    assert service.repo.job_get("job_batch_canceled_child_live") is not None

    # 父任务结束后同一批子行可以随父行级联清理。
    service.repo.job_update("job_batch_live", status="succeeded")
    cleared2 = service.dispatch("job.clear", {"scope": "succeeded"})
    assert cleared2["ok"] and "job_batch_child_done" in cleared2["data"]["deleted"]
    assert service.repo.job_get("job_batch_live") is None


def test_finish_releases_reserved_output_when_job_row_missing_or_payload_lost(service, tmp_path: Path, monkeypatch) -> None:
    started = threading.Event()
    gate = threading.Event()

    def handler(ctx, payload):
        started.set()
        gate.wait(5.0)
        return {"ok": True}

    service.jobs.register("clip.export", handler)
    orig_get = service.repo.job_get
    for mode in ("missing_row", "empty_payload"):
        started.clear()
        gate.clear()
        out_dir = tmp_path / f"export_{mode}"
        out_dir.mkdir()
        reserved = service._reserve_export_output(out_dir, "out.mp4")
        job = service.jobs.submit("clip.export", None, {"output": str(reserved)})
        assert started.wait(3.0)
        jid = job["id"]

        def patched_get(job_id: str, _jid: str = jid, _mode: str = mode):
            if job_id != _jid:
                return orig_get(job_id)
            if _mode == "missing_row":
                return None
            row = dict(orig_get(job_id) or {})
            row["payload"] = {}
            return row

        monkeypatch.setattr(service.repo, "job_get", patched_get)
        gate.set()
        assert _wait(lambda: jid in service.jobs._finished_ids, 3.0)
        assert _wait(lambda: service._export_path_key(str(reserved)) not in service._export_reserved_outputs, 2.0)
        monkeypatch.setattr(service.repo, "job_get", orig_get)


# ------------------------------------------------------------------ P1-09


def test_step_rerun_batch_total_gt1_redispatches_all_targets(service, tmp_path: Path, monkeypatch) -> None:
    ran: list[tuple[str, str]] = []

    def handler(ctx, payload):
        crow = service.repo.candidate_get(str(payload.get("cid") or "")) or {}
        ran.append((str(crow.get("project_id") or ""), str(payload.get("cid"))))
        return {"ok": True}

    service.jobs.register("clip.compact", handler)
    projects = []
    for title in ("批次甲", "批次乙"):
        proj, _src = _seed_project(service, tmp_path, title=title)
        projects.append(proj["id"])
        for idx in range(2):
            service.repo.candidate_insert(proj["id"], kind="segment", start_ms=idx * 1000, end_ms=idx * 1000 + 900, title=f"第{idx + 1}章")

    def fake_compact(*, candidate_id: str = "", **kwargs):
        jid = service.repo.job_create
        # 用真实 JobManager 建任务，但把项目号放进 payload 便于断言。
        row = service.jobs.submit("clip.compact", None, {"cid": candidate_id})
        return {"job": row}

    monkeypatch.setattr(service, "clip_compact", fake_compact)
    groups = []
    for pid in projects:
        slot = task_modes._slot(pid, "clip.compact", "智能精简", project_id=pid, status="failed")
        slot.update({"job_id": "job_stale_compact", "batch_total": 2, "batch_done": 1, "can_retry": True})
        groups.append({"group_key": pid, "title": pid, "project_id": pid, "steps": [slot]})
    _seed_job(service, "job_stale_compact", job_type="clip.compact", status="succeeded", payload={"pipeline_id": "job_pipe_batch"})
    result = {"schema_version": 1, "mode_id": "custom", "mode_name": "测试", "waiting_merge": False, "pending_merge_id": "", "waiting_review": False, "pending_reviews": [], "review_contexts": {}, "partial_ok": False, "summary": task_modes._summary_of([s for g in groups for s in g["steps"]]), "child_job_ids": ["job_stale_compact"], "groups": groups}
    _seed_job(service, "job_pipe_batch", job_type=PIPELINE_JOB_TYPE, status="failed", payload={"mode_id": "custom", "steps": [{"module": "clip.compact", "params": {}}], "project_ids": projects}, result=result)

    resp = service.dispatch("task_mode.step.rerun", {"pipeline_id": "job_pipe_batch", "module": "clip.compact"})
    assert resp["ok"] is True, resp
    data = resp["data"]
    assert data["project_ids"] == projects
    assert len(data["jobs"]) == 4
    assert data["job_id"] != "job_stale_compact"
    assert _wait(lambda: len(ran) == 4)
    assert {pid for pid, _ in ran} == set(projects)
    # 两个项目各自的旧槽都已重新挂上各自新派出的批任务，而不是共享一个旧 job_id。
    row = service.repo.job_get("job_pipe_batch")
    for idx, group in enumerate(row["result"]["groups"]):
        slot = group["steps"][0]
        assert slot["job_id"] in {str(j.get("id") or "") for j in data["jobs"]}
        assert slot["batch_total"] == 2
    assert _wait(lambda: all(int(g["steps"][0]["batch_done"]) == 2 for g in service.repo.job_get("job_pipe_batch")["result"]["groups"]))


def test_step_rerun_subtitle_optimize_forces_auto_apply_and_split_translate_apply(service, tmp_path: Path, monkeypatch) -> None:
    proj, _src = _seed_project(service, tmp_path)
    pid = proj["id"]
    seen: list[dict[str, Any]] = []
    applied: list[tuple[str, str]] = []

    def opt_handler(ctx, payload):
        seen.append(dict(payload))
        return {"changes": [{"id": "s1"}], "auto_applied": bool(payload.get("auto_apply"))}

    service.jobs.register("subtitle.optimize", opt_handler)
    service.jobs.register("subtitle.split", lambda ctx, payload: {"ok": True})
    service.jobs.register("subtitle.translate", lambda ctx, payload: {"target": "en"})

    def fake_apply_split(project_id, job_id=None, **kw):
        applied.append(("split", str(job_id)))
        return {"applied": 1}

    def fake_apply_tr(project_id, target=None, **kw):
        applied.append(("translate", str(target)))
        return {"applied": 1}

    monkeypatch.setattr(service, "subtitle_split_apply", fake_apply_split)
    monkeypatch.setattr(service, "subtitle_translation_apply", fake_apply_tr)

    def make_pipe(pipe_id: str, module: str, old_job_id: str, old_type: str, payload: dict[str, Any] | None = None):
        _seed_job(service, old_job_id, job_type=old_type, status="succeeded", project_id=pid, payload={"project_id": pid, **({"pipeline_id": pipe_id} if module != "subtitle.translate" else {}), **(payload or {})})
        slot = task_modes._slot(pid, module, module, project_id=pid, status="succeeded")
        slot["job_id"] = old_job_id
        _seed_job(service, pipe_id, job_type=PIPELINE_JOB_TYPE, status="succeeded", payload={"steps": [{"module": module, "params": {}}], "project_ids": [pid]}, result=_pipeline_result(pid, [slot]))

    make_pipe("job_pipe_opt", "subtitle.optimize", "job_opt_old", "subtitle.optimize", {"auto_apply": False})
    make_pipe("job_pipe_split", "subtitle.split", "job_split_old", "subtitle.split")
    make_pipe("job_pipe_tr", "subtitle.translate", "job_tr_old", "subtitle.translate")

    r1 = service.dispatch("task_mode.step.rerun", {"pipeline_id": "job_pipe_opt", "project_id": pid, "module": "subtitle.optimize"})
    assert r1["ok"] is True, r1
    assert _wait(lambda: len(seen) == 1)
    assert seen[0].get("auto_apply") is True
    r2 = service.dispatch("task_mode.step.rerun", {"pipeline_id": "job_pipe_split", "project_id": pid, "module": "subtitle.split"})
    assert r2["ok"] is True, r2
    assert _wait(lambda: ("split", r2["data"]["job_id"]) in applied)
    r3 = service.dispatch("task_mode.step.rerun", {"pipeline_id": "job_pipe_tr", "project_id": pid, "module": "subtitle.translate"})
    assert r3["ok"] is True, r3
    assert _wait(lambda: ("translate", "en") in applied)


def test_pipeline_state_guard_serializes_concurrent_read_modify_write(service) -> None:
    _seed_job(service, "job_pipe_guard", job_type=PIPELINE_JOB_TYPE, status="succeeded", result={"counter": 0, "groups": []})
    barrier = threading.Barrier(4)

    def worker():
        barrier.wait()
        for _ in range(25):
            with service.pipelines._pipeline_state_guard("job_pipe_guard"):
                row = service.repo.job_get("job_pipe_guard") or {}
                result = dict(row.get("result") or {})
                result["counter"] = int(result.get("counter") or 0) + 1
                service.repo.job_update("job_pipe_guard", result=result)

    threads = [threading.Thread(target=worker) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert service.repo.job_get("job_pipe_guard")["result"]["counter"] == 100


# ------------------------------------------------------------------ P1-10


def test_whole_chapters_export_single_pass_isolated_candidate_and_top10_cap(service, tmp_path: Path, monkeypatch) -> None:
    proj, src = _seed_project(service, tmp_path, title="整片带章")
    pid = proj["id"]
    ids: list[str] = []
    for idx in range(12):
        dur = (idx + 1) * 1000
        row = service.repo.candidate_insert(pid, kind="segment", start_ms=idx * 50_000, end_ms=idx * 50_000 + dur, title=f"第{idx + 1}章")
        ids.append(row["id"])
    # 子小节与高光不能进入整片章节列表。
    child = service.repo.candidate_insert(pid, kind="segment", start_ms=10_000, end_ms=20_000, title="子小节", parent_id=ids[0])
    service.repo.candidate_insert(pid, kind="highlight", start_ms=10_000, end_ms=15_000, title="高光")

    class _StubFF:
        ffmpeg = "ffmpeg"
        def probe(self, path):
            return SimpleNamespace(duration_ms=600_000, fps=30.0)

    monkeypatch.setattr(service, "_ffmpeg", _StubFF())
    captured: dict[str, Any] = {}

    def fake_submit(job_type, project_id=None, payload=None, **kwargs):
        captured.update({"job_type": job_type, "project_id": project_id, "payload": dict(payload or {})})
        return {"id": "job_whole_fake", "type": job_type, "project_id": project_id, "status": "queued", "payload": payload}

    monkeypatch.setattr(service.jobs, "submit", fake_submit)
    res = service.clip_export_merged(project_id=pid, candidate_ids=None, whole_chapters=True, write_chapters=True, mode="fast")
    payload = captured["payload"]
    assert captured["job_type"] == "clip.export"
    assert payload["candidate_id"] == f"whole_{pid}"
    assert payload["start_ms"] == 0 and payload["end_ms"] == 600_000
    assert payload["ranges"] == [{"start_ms": 0, "end_ms": 600_000}]
    assert payload["seam_crossfade_ms"] == 0
    assert payload["effective_ms"] == 600_000
    assert payload["mode"] == "precise"
    assert str(payload["chapters_meta"]).endswith(f"chapters@whole_{pid}.txt")
    assert len(payload["chapter_rows"]) == 10
    assert len(res["merged_from"]) == 12 and set(res["merged_from"]) == set(ids)

    top_rows = service._clip_chapter_source_rows(pid, {"id": f"whole_{pid}", "kind": "segment", "chapter_scope": "project", "merged_from": ids, "start_ms": 0, "end_ms": 600_000}, ranges=[{"start_ms": 0, "end_ms": 600_000}])
    assert len(top_rows) == 10
    top_titles = {str(r["title"]) for r in top_rows}
    assert "子小节" not in top_titles and "高光" not in top_titles
    # 两个最短章节（1s、2s）被挤出前 10，最长的第 12 章保留。
    assert "第1章" not in top_titles and "第2章" not in top_titles
    assert "第12章" in top_titles


# ------------------------------------------------------------------ P1-11


def test_parse_chunk_time_hints_first_chunk_seconds_and_wide_relative() -> None:
    # 首块绝对秒（高覆盖度）还原成毫秒
    first = clip_longform_balance.parse_chunk_time_hints(
        [{"start_hint_ms": 0, "end_hint_ms": 150}, {"start_hint_ms": 150, "end_hint_ms": 300}],
        window_start=0,
        window_end=300_000,
    )
    assert first == [(0, 150_000), (150_000, 300_000)]
    # 首块正常毫秒（含 1000ms 与小偏移 300..400ms）绝不被错乘 1000
    normal_ch1 = clip_longform_balance.parse_chunk_time_hints(
        [{"start_hint_ms": 1000, "end_hint_ms": 300_000}, {"start_hint_ms": 300_000, "end_hint_ms": 600_000}],
        window_start=0,
        window_end=600_000,
    )
    assert normal_ch1 == [(1000, 300_000), (300_000, 600_000)]
    small_ms = clip_longform_balance.parse_chunk_time_hints(
        [{"start_ms": 300, "end_ms": 400}],
        window_start=0,
        window_end=600_000,
    )
    assert small_ms == [(300, 400)]
    # 后续块小相对毫秒不被误判成绝对秒；宽块（w_start < span）相对毫秒正常还原
    small_rel = clip_longform_balance.parse_chunk_time_hints(
        [{"start_ms": 1000, "end_ms": 1100}],
        window_start=600_000,
        window_end=1_200_000,
    )
    assert small_rel == [(601_000, 601_100)]
    wide = clip_longform_balance.parse_chunk_time_hints(
        [{"start_hint_ms": 7000, "end_hint_ms": 60_000}],
        window_start=400_000,
        window_end=1_000_000,
    )
    assert wide == [(407_000, 460_000)]
    # 后续块真正绝对秒（覆盖整块）还原为绝对毫秒
    later_sec = clip_longform_balance.parse_chunk_time_hints(
        [{"start_hint_ms": 600, "end_hint_ms": 900}, {"start_hint_ms": 900, "end_hint_ms": 1200}],
        window_start=600_000,
        window_end=1_200_000,
    )
    assert later_sec == [(600_000, 900_000), (900_000, 1_200_000)]
    assert clip_longform_balance.parse_time_hint_ms("30s", 0, 300_000) == 30_000


def test_group_sections_sorts_normalized_before_orphan_assignment() -> None:
    sections = []
    for idx in range(5):
        sections.append({"start_ms": idx * 10_000, "end_ms": idx * 10_000 + 9_000, "title": f"s{idx}", "thesis": "", "tags": [], "score": 60, "origin": "llm"})
    # LLM 给出的组顺序是 B 在前、A 在后；未按时间排序时会按旧下标把 s1/s2 并进 B。
    groups = [{"title": "B", "section_ids": [3, 4]}, {"title": "A", "section_ids": [0], "thesis": "a"}]
    out, stats = clip_longform._group_sections_with_stats(sections, groups)
    assert stats["orphan_count"] == 2 and stats["merged_orphans"] == 2
    a_ch = next(ch for ch in out if ch["title"] == "A")
    b_ch = next(ch for ch in out if ch["title"] == "B")
    a_ids = {str(m.get("title")) for m in a_ch["sections"]}
    assert a_ids == {"s0", "s1", "s2"}, a_ids
    assert {str(m.get("title")) for m in b_ch["sections"]} == {"s3", "s4"}


def test_map_exhausted_rule_fallback_and_cluster_fallback(monkeypatch) -> None:
    # 429 重试耗尽的 map 块现在必须产出规则草稿，不能整块丢弃。
    segments = [{"start_ms": i * 60_000, "end_ms": (i + 1) * 60_000, "text": f"第{i}分钟内容"} for i in range(40)]

    def fake_run(chunks, map_one, **kwargs):
        cb = kwargs["on_rate_limit_exhausted"]
        return [cb(chunk, "HTTP 429") for chunk in chunks], False

    monkeypatch.setattr(clip_longform, "run_batches_concurrently", fake_run)
    result = clip_longform.analyze_chapters(segments, client=object(), duration_ms=40 * 60_000, chunk_minutes=15)
    assert result["candidates"], "429 耗尽后仍应有规则兜底候选"
    assert any(str((c.get("notes") or {}).get("origin") or c.get("origin") or "") == "rule" for c in result["candidates"])
    assert any("429" in note for note in result["notes"])

    cands = [{"start_ms": i * 300_000, "end_ms": i * 300_000 + 299_000, "title": f"小节{i}", "thesis": "论点", "subtitle": "", "tags": ["t"], "score": 70, "notes": {"origin": "rule"}} for i in range(24)]
    empty_out, _ = clip_longform_balance.rebalance_top_chapters([], cands, max_count=10)
    assert 2 <= len(empty_out) <= 10
    covered = {idx for ch in empty_out for idx in ch["section_indexes"]}
    assert covered == set(range(24))
    giant = {"start_ms": 0, "end_ms": 24 * 300_000, "title": "全片一章", "thesis": "", "tags": [], "score": 70, "section_indexes": list(range(24)), "origin": "llm"}
    split_out, stats = clip_longform_balance.rebalance_top_chapters([giant], cands, max_count=10)
    assert 2 <= len(split_out) <= 10
    assert stats == {"split_chapters": 0, "merged_pairs": 0}
    assert {idx for ch in split_out for idx in ch["section_indexes"]} == set(range(24))
    assert all(c["notes"].get("chapter_key") is not None for c in cands)


# ------------------------------------------------------------------ P2-06


def test_partial_batch_failure_returns_failed_slot_with_retry(service, tmp_path: Path) -> None:
    proj, _src = _seed_project(service, tmp_path)
    pid = proj["id"]
    steps = [{"module": "clip.compact", "params": {}}]
    run = service.pipelines.create_pipeline(mode_id="custom", steps=steps, project_ids=[pid])
    assert run is not None
    with service.jobs.bind_pipeline(run.pipeline_id):
        group_key = run.group_key_for(pid)
        slot_key = run.begin_step(group_key, "clip.compact")
        state: dict[str, Any] = {"project_id": pid, "partial_failures": []}

        def fn(item: int) -> None:
            if item == 3:
                raise WBError("CONFLICT", "第三条失败")

        status = service.pipelines._run_batch_isolated(pid, [1, 2, 3, 4, 5], fn, module="clip.compact", label="智能精简", state=state)
        assert status == "failed"
        pf = state["partial_failures"][0]
        assert (pf["succeeded"], pf["failed"]) == (4, 1)
        assert "部分完成：4/5 条成功，1 条失败" in pf["message"]
        run.end_step(slot_key, status, pf["message"])
        slot = run.find_slot(group_key, "clip.compact")
        assert slot["status"] == "failed" and slot["can_retry"] is True
        assert "部分完成：4/5 条成功，1 条失败" in slot["stage"]
        assert state.get("failed", []) == []
    with service.pipelines._lock:
        service.pipelines._runs.pop(run.pipeline_id, None)


def test_merge_under_two_and_missing_artifact_mark_slot_failed(service, tmp_path: Path) -> None:
    proj, _src = _seed_project(service, tmp_path)
    pid = proj["id"]
    steps = [{"module": "merge.run", "params": {}}]
    # 走真实 merge-first 入口 start_for_projects：不足 2 段时不仅槽位标 failed，父流水线也必须落到终态。
    started = service.pipelines.start_for_projects([pid], steps, "custom")
    pipe_id = started["pipeline_id"]
    persisted = service.repo.job_get(pipe_id)
    assert persisted is not None and persisted["status"] == "failed"
    assert service.pipelines.get_run(pipe_id) is None
    slots = [
        s
        for g in (persisted.get("result") or {}).get("groups", [])
        for s in g.get("steps", [])
        if s.get("module") == "merge.run"
    ]
    assert slots and slots[-1]["status"] == "failed" and slots[-1]["can_retry"] is True
    assert "不足两段" in str(slots[-1].get("error_message") or slots[-1].get("stage") or "")

    run = service.pipelines.create_pipeline(mode_id="custom", steps=steps, project_ids=[pid])
    assert run is not None
    with service.jobs.bind_pipeline(run.pipeline_id):
        service.pipelines._finish_merge_inner({"post_steps": []}, {"id": ""}, "测试合并")
        merge_slots = [s for s in run.slots() if s.get("module") == "merge.run"]
        assert merge_slots[-1]["status"] == "failed"
        assert "没起来" in str(merge_slots[-1].get("error_message") or "")
    with service.pipelines._lock:
        service.pipelines._runs.pop(run.pipeline_id, None)


def test_review_selection_persisted_restored_on_resume_and_step_rerun(service, tmp_path: Path, monkeypatch) -> None:
    proj, _src = _seed_project(service, tmp_path)
    pid = proj["id"]
    service.repo.transcript_upsert(pid, language="zh", model="stub", segments=[{"id": "s1", "start_ms": 0, "end_ms": 1000, "text": "测试字幕"}])
    cids = [service.repo.candidate_insert(pid, kind="segment", start_ms=i * 1000, end_ms=i * 1000 + 900, title=f"候选{i}")["id"] for i in range(3)]
    steps = [{"module": "clip.review", "params": {}}, {"module": "clip.export", "params": {"output_mode": "batch", "scope": "picked"}}]
    run = service.pipelines.create_pipeline(mode_id="custom", steps=steps, project_ids=[pid])
    assert run is not None
    pipe_id = run.pipeline_id
    rid = "pr_r4_test"
    entry = {"review_id": rid, "pipeline_id": pipe_id, "project_id": pid, "post_steps": steps[1:], "state": {"project_id": pid, "selected_candidate_ids": []}, "mode_id": "custom", "mode_name": "测试", "collection_title": "", "out_dir": "", "skip_existing": False, "force_rerun": False}
    with service.jobs.bind_pipeline(pipe_id):
        run.begin_step(run.group_key_for(pid), "clip.review")
        run.enter_waiting_review(pid, {"review_id": rid}, review_context=entry)
    service.pipelines._pending_reviews[rid] = entry
    spawned: list[Any] = []
    monkeypatch.setattr(service.pipelines, "_spawn", lambda *a, **k: spawned.append((a, k)) or None)
    selected = [cids[0], cids[2]]
    conf = service.dispatch("task_mode.review.confirm", {"review_id": rid, "candidate_ids": selected}) if False else service.pipelines.confirm_review(rid, selected)
    assert conf["selected_count"] == 2
    row = service.repo.job_get(pipe_id)
    assert row["result"]["review_selections"][pid] == selected
    assert run.review_selections[pid] == selected

    with service.pipelines._lock:
        service.pipelines._runs.pop(pipe_id, None)
    service.repo.job_update(pipe_id, status="failed")
    monkeypatch.setattr(service.pipelines, "_launch", lambda *a, **k: None)
    resumed = service.pipelines.resume_pipeline(pipe_id)
    new_run = service.pipelines.get_run(resumed["pipeline_id"])
    assert new_run is not None and new_run.review_selections[pid] == selected
    with service.jobs.bind_pipeline(resumed["pipeline_id"]):
        state = service.pipelines._run_project(pid, [], "custom", "", return_state=True)
        assert state is not None and state["selected_candidate_ids"] == selected

    # 单步重跑 clip.export(scope=picked) 必须沿用已保存的挑选结果，不回到空选择。
    captured: list[Any] = []
    service.jobs.register("clip.export", lambda ctx, payload: {"ok": True})

    def fake_export_batch(**kwargs):
        captured.append(list(kwargs.get("candidate_ids") or []))
        job = service.jobs.submit("clip.export", pid, {"probe": True})
        return {"job": job}

    monkeypatch.setattr(service, "clip_export_batch", fake_export_batch)
    with service.pipelines._lock:
        service.pipelines._runs.pop(pipe_id, None)
    rerun = service.dispatch("task_mode.step.rerun", {"pipeline_id": pipe_id, "project_id": pid, "module": "clip.export"})
    assert rerun["ok"] is True, rerun
    assert captured == [selected]


def test_collections_done_isolated_between_runs(service, tmp_path: Path, monkeypatch) -> None:
    pids = []
    for idx in range(2):
        proj, _src = _seed_project(service, tmp_path, title=f"合集项目{idx}")
        pids.append(proj["id"])
    steps = [{"module": "summary.collection", "params": {}}]
    calls: list[str] = []
    monkeypatch.setattr(service, "summary_collection_overview", lambda collection: calls.append(str(collection)) or {})
    states = [{"project_id": pid, "has_summary": True} for pid in pids]
    runs = []
    for _ in range(2):
        run = service.pipelines.create_pipeline(mode_id="custom", steps=steps, project_ids=pids, collection_title="同一合集")
        assert run is not None
        runs.append(run)
        with service.jobs.bind_pipeline(run.pipeline_id):
            service.pipelines._finalize_collection_overview(pids, steps, "custom", "同一合集", states)
        with service.pipelines._lock:
            service.pipelines._runs.pop(run.pipeline_id, None)
    assert len(calls) == 2, "第二条独立流水线不应被上一条的 collections_done 去重"
    assert runs[0].collections_done and runs[1].collections_done
