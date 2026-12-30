"""Batch 2 切片人工挑片闭环后端专项测试（D1 / D2 / D4 / D5 / D6）。

覆盖点：
1. 显式 scope 选项与默认值：`picked`、`picked_with_highlights`、`longform_to_nle`、
   老自定义模式省略 scope 时的优雅默认；
2. `_resolve_clip_scope` 严格遵守显式 scope：不再静默覆盖显式 `all`/`chapters`/`highlights`，
   `picked` 与 `picked_with_highlights` 清晰分层；
3. 类型不匹配非阻断跳过（D5-2a）：仅勾选高光时 `clip.compact` / `clip.highlights` /
   `clip.chapters.text` 标 `skipped` 并写清中文原因，不阻断 `clip.copy` / `clip.export`；
4. 暂停态内编辑/新建/删除候选再确认放行（D2）：验证实时数据库 ID 校验生效；
5. 跨重启自动恢复（D4，零 DB 迁移）：`job_mark_interrupted()` 豁免 `waiting_review` 父任务、
   全新 `WorkbenchService` / `PipelineCoordinator` 实例恢复待挑片队列并成功确认续跑；
6. 孤儿项目删除保护：重启前源项目被删时不挂死，自动标 `skipped` 并收尾父任务；
7. 多集批次独立挑片：确认第 1 集后第 2 集继续留在 `pending_reviews()`，互不阻塞；
8. `remaining_step_details` 元数据契约验证（与前端 `PendingReviewBanner` 锁定）。
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any

from video_workbench.app.service import WorkbenchService
from video_workbench.core import task_modes


def _wait_until(predicate, *, timeout: float = 10.0, what: str = "条件") -> Any:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.02)
    raise AssertionError(f"等待 {what} 超时（{timeout}s）")


def _drain(coordinator: task_modes.PipelineCoordinator, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with coordinator._lock:
            threads = [t for t in coordinator._threads if t.is_alive()]
        if not threads:
            return
        for thread in threads:
            thread.join(timeout=0.05)


def _seed_project(service: WorkbenchService, tmp_path: Path, name: str = "ep1") -> str:
    root = tmp_path / f"proj_{name}"
    root.mkdir(parents=True, exist_ok=True)
    video = root / f"{name}.mp4"
    video.write_bytes(b"\x00\x00\x00\x18ftypmp42")
    proj = service.repo.project_create(title=f"测试视频-{name}", root_dir=str(root))
    service.repo.asset_upsert_singleton(proj["id"], "source", str(video))
    service.repo.transcript_upsert(
        proj["id"],
        language="zh",
        model="stub",
        segments=[
            {"start_ms": 0, "end_ms": 15_000, "text": "开场导语内容"},
            {"start_ms": 15_000, "end_ms": 45_000, "text": "核心讨论段内容"},
            {"start_ms": 45_000, "end_ms": 75_000, "text": "结尾总结段内容"},
        ],
    )
    return str(proj["id"])


def _seed_candidates(
    service: WorkbenchService, project_id: str, specs: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for item in specs:
        rows.append(
            service.repo.candidate_insert(
                project_id,
                kind=item.get("kind", "segment"),
                parent_id=item.get("parent_id"),
                start_ms=item["start_ms"],
                end_ms=item["end_ms"],
                title=item["title"],
                score=item.get("score", 80),
            )
        )
    return rows


def _fake_job(
    service: WorkbenchService, job_id: str, status: str = "succeeded", error_message: str = ""
) -> dict[str, Any]:
    return {
        "id": job_id,
        "status": status,
        "progress": 1.0 if status == "succeeded" else 0.0,
        "stage": "",
        "error_message": error_message,
        "result": {},
    }


# ---------------------------------------------------------------------------
# 1. 模块目录显式 scope 选项、longform_to_nle 默认 picked 与老模式兼容
# ---------------------------------------------------------------------------


def test_module_specs_expose_explicit_picked_and_picked_with_highlights_scopes():
    picked_all = {
        "clip.compact",
        "clip.highlights",
        "clip.refine",
        "clip.copy",
        "clip.cover",
        "clip.chapters.text",
        "clip.export",
        "clip.deliver",
    }
    hl_capable = {"clip.refine", "clip.copy", "clip.cover", "clip.export", "clip.deliver"}
    seg_only = {"clip.compact", "clip.highlights", "clip.chapters.text"}

    for mod in picked_all:
        scope_spec = task_modes.MODULE_SPECS[mod]["params"].get("scope")
        assert scope_spec is not None, f"{mod} 缺少 scope 参数"
        values = [opt["value"] for opt in scope_spec["options"]]
        labels = {opt["value"]: opt["label"] for opt in scope_spec["options"]}
        assert "picked" in values, (mod, values)
        assert labels["picked"] == "跟随人工挑片（仅已选）"
        if mod in hl_capable:
            assert "picked_with_highlights" in values, (mod, values)
            assert labels["picked_with_highlights"] == "跟随人工挑片（含派生高光）"
        if mod in seg_only:
            assert "picked_with_highlights" not in values, (mod, values)

    # longform_to_nle 内置模式在 clip.review 之后的 clip.compact / clip.deliver 均显式 picked
    longform = task_modes.builtin_mode("longform_to_nle")
    assert longform is not None
    by_mod = {s["module"]: s["params"] for s in longform["steps"]}
    assert by_mod["clip.compact"]["scope"] == "picked"
    assert by_mod["clip.deliver"]["scope"] == "picked"


def test_normalize_steps_defaults_omitted_post_review_scope_to_picked_without_clobbering_explicit():
    # 老自定义模式：clip.review 后省略 scope → 自动归为 picked；显式写 all/highlights 则保留。
    normalized = task_modes.normalize_steps(
        [
            {"module": "transcribe"},
            {"module": "clip.analyze"},
            {"module": "clip.review"},
            {"module": "clip.compact", "params": {"compact_level": "light"}},
            {"module": "clip.copy", "params": {"scope": "all"}},
            {"module": "clip.chapters.text"},
            {"module": "clip.deliver", "params": {"channel": "jianying", "scope": "highlights"}},
        ]
    )
    by_mod = {s["module"]: s["params"] for s in normalized}
    assert by_mod["clip.compact"]["scope"] == "picked"
    assert by_mod["clip.chapters.text"]["scope"] == "picked"
    assert by_mod["clip.copy"]["scope"] == "all"
    assert by_mod["clip.deliver"]["scope"] == "highlights"

    # 无 clip.review 的模式保持既有模块默认 scope（100% 向后兼容）
    without_review = task_modes.normalize_steps(
        [
            {"module": "transcribe"},
            {"module": "clip.analyze"},
            {"module": "clip.compact"},
            {"module": "clip.copy"},
            {"module": "clip.chapters.text"},
            {"module": "clip.deliver"},
        ]
    )
    by_mod_plain = {s["module"]: s["params"] for s in without_review}
    assert by_mod_plain["clip.compact"]["scope"] == "chapters"
    assert by_mod_plain["clip.copy"]["scope"] == "all"
    assert by_mod_plain["clip.chapters.text"]["scope"] == "all"
    assert by_mod_plain["clip.deliver"]["scope"] == "chapters"


# ---------------------------------------------------------------------------
# 2. _resolve_clip_scope 显式作用域（D1 + D5-3a）
# ---------------------------------------------------------------------------


def test_resolve_clip_scope_respects_explicit_non_picked_and_picked_variants(service, tmp_path):
    pid = _seed_project(service, tmp_path, "scope_rules")
    rows = _seed_candidates(
        service,
        pid,
        [
            {"kind": "segment", "start_ms": 0, "end_ms": 30_000, "title": "章1", "score": 80},
            {"kind": "segment", "start_ms": 30_000, "end_ms": 60_000, "title": "章2", "score": 90},
            {
                "kind": "highlight",
                "start_ms": 5_000,
                "end_ms": 20_000,
                "title": "高光1",
                "score": 95,
            },
            {
                "kind": "highlight",
                "start_ms": 35_000,
                "end_ms": 50_000,
                "title": "派生高光",
                "score": 88,
            },
        ],
    )
    ch1, ch2, hl1, hl_gen = [str(r["id"]) for r in rows]
    state = {
        "selected_candidate_ids": [ch1],
        "generated_highlight_ids": [hl_gen],
    }

    # picked：仅已选（不混入派生高光）
    assert service.pipelines._resolve_clip_scope(
        pid,
        {"scope": "picked"},
        state,
        default_scope="all",
        eligible_kinds={"segment", "highlight"},
    ) == [ch1]

    # picked_with_highlights：已选 ∪ 派生高光（仍不含未选的 ch2/hl1）
    assert service.pipelines._resolve_clip_scope(
        pid,
        {"scope": "picked_with_highlights"},
        state,
        default_scope="all",
        eligible_kinds={"segment", "highlight"},
    ) == [ch1, hl_gen]

    # 显式 all：即使经过 clip.review，也绝不静默覆盖，按全片返回全部 4 条
    assert set(
        service.pipelines._resolve_clip_scope(
            pid,
            {"scope": "all"},
            state,
            default_scope="all",
            eligible_kinds={"segment", "highlight"},
        )
    ) == {ch1, ch2, hl1, hl_gen}

    # 显式 highlights：返回全片所有高光，不受 selected_candidate_ids=[ch1] 干扰
    assert set(
        service.pipelines._resolve_clip_scope(
            pid,
            {"scope": "highlights"},
            state,
            default_scope="all",
            eligible_kinds={"segment", "highlight"},
        )
    ) == {hl1, hl_gen}

    # 显式 chapters：返回全片全部顶层章节（ch1 + ch2）
    assert service.pipelines._resolve_clip_scope(
        pid, {"scope": "chapters"}, state, default_scope="chapters", eligible_kinds={"segment"}
    ) == [ch1, ch2]

    # 配置了 picked 但前置未跑 clip.review（selected_candidate_ids 为空）：回退 default_scope
    empty_state = {"selected_candidate_ids": [], "generated_highlight_ids": []}
    assert service.pipelines._resolve_clip_scope(
        pid, {"scope": "picked"}, empty_state, default_scope="chapters", eligible_kinds={"segment"}
    ) == [ch1, ch2]


# ---------------------------------------------------------------------------
# 3. 类型不匹配非阻断跳过（D5-2a）+ clip.chapters.text scope 支持
# ---------------------------------------------------------------------------


def test_kind_mismatch_gracefully_skips_segment_only_steps_without_blocking_downstream(
    service, monkeypatch, tmp_path
):
    pid = _seed_project(service, tmp_path, "kind_mismatch")
    rows = _seed_candidates(
        service,
        pid,
        [
            {"kind": "segment", "start_ms": 0, "end_ms": 30_000, "title": "章1", "score": 80},
            {
                "kind": "highlight",
                "start_ms": 5_000,
                "end_ms": 20_000,
                "title": "高光1",
                "score": 95,
            },
        ],
    )
    hl1 = str(rows[1]["id"])

    compact_called: list[str] = []
    copy_called: list[str] = []
    export_called: list[list[str]] = []

    monkeypatch.setattr(
        service, "clip_compact", lambda candidate_id="", **_kw: compact_called.append(candidate_id)
    )
    monkeypatch.setattr(
        service,
        "clip_copy",
        lambda candidate_id="", **_kw: (
            copy_called.append(candidate_id) or {"candidate_id": candidate_id, "reused": True}
        ),
    )
    monkeypatch.setattr(
        service,
        "clip_export_batch",
        lambda **kw: (
            export_called.append(list(kw.get("candidate_ids") or []))
            or {"jobs": [{"job_id": "jb_exp_hl"}]}
        ),
    )
    monkeypatch.setattr(
        service.pipelines, "_wait_job", lambda jid: _fake_job(service, jid, "succeeded")
    )

    steps = [
        {"module": "clip.compact", "params": {"scope": "picked", "compact_level": "light"}},
        {"module": "clip.highlights", "params": {"scope": "picked", "count": 3}},
        {"module": "clip.chapters.text", "params": {"scope": "picked"}},
        {"module": "clip.copy", "params": {"scope": "picked"}},
        {"module": "clip.export", "params": {"scope": "picked", "output_mode": "batch"}},
    ]
    run = service.pipelines.create_pipeline(
        mode_id="custom_hl_only",
        source_kind="local",
        title="仅高光挑片测试",
        steps=steps,
        project_ids=[pid],
    )
    assert run is not None
    monkeypatch.setattr(service.pipelines, "_current_run", lambda: run)
    state = service.pipelines._run_project(
        pid,
        steps,
        mode_id="custom_hl_only",
        collection_title="",
        return_state=True,
        initial_state={
            "project_id": pid,
            "has_source": True,
            "has_transcript": True,
            "selected_candidate_ids": [hl1],
        },
    )
    monkeypatch.setattr(service.pipelines, "_current_run", lambda: None)

    assert state is not None
    assert state["failed"] == []
    skipped_by_mod = {item["module"]: item["reason"] for item in state["skipped"]}
    assert set(skipped_by_mod) == {"clip.compact", "clip.highlights", "clip.chapters.text"}
    assert "不含章节" in skipped_by_mod["clip.compact"]
    assert "不含章节" in skipped_by_mod["clip.highlights"]
    assert "不含章节" in skipped_by_mod["clip.chapters.text"]

    # 槽位状态准确：前 3 步 skipped 且带原因，后 2 步 succeeded 且仅处理高光 hl1
    assert run.find_slot(pid, "clip.compact")["status"] == "skipped"
    assert "不含章节" in run.find_slot(pid, "clip.compact")["stage"]
    assert run.find_slot(pid, "clip.copy")["status"] == "succeeded"
    assert run.find_slot(pid, "clip.export")["status"] == "succeeded"
    assert compact_called == []
    assert copy_called == [hl1]
    assert export_called == [[hl1]]


def test_clip_chapters_text_respects_explicit_picked_vs_all_scope(service, tmp_path):
    pid = _seed_project(service, tmp_path, "chapters_scope")
    rows = _seed_candidates(
        service,
        pid,
        [
            {
                "kind": "segment",
                "start_ms": 0,
                "end_ms": 30_000,
                "title": "第一章开场",
                "score": 80,
            },
            {
                "kind": "segment",
                "start_ms": 30_000,
                "end_ms": 60_000,
                "title": "第二章尾声",
                "score": 90,
            },
        ],
    )
    ch1 = str(rows[0]["id"])
    out_dir = tmp_path / "ch_out"
    out_dir.mkdir(parents=True, exist_ok=True)

    # scope=picked：仅导出被挑中的第一章
    state_picked = service.pipelines._run_project(
        pid,
        [{"module": "clip.chapters.text", "params": {"scope": "picked"}}],
        mode_id="test_ch",
        collection_title="",
        out_dir=str(out_dir),
        return_state=True,
        initial_state={
            "project_id": pid,
            "has_source": True,
            "has_transcript": True,
            "selected_candidate_ids": [ch1],
        },
    )
    assert state_picked is not None and state_picked["failed"] == []
    content_picked = Path(state_picked["last_chapters_path"]).read_text(encoding="utf-8")
    assert "第一章开场" in content_picked
    assert "第二章尾声" not in content_picked

    # scope=all：即便 selected_candidate_ids=[ch1]，也输出全片两章
    state_all = service.pipelines._run_project(
        pid,
        [{"module": "clip.chapters.text", "params": {"scope": "all"}}],
        mode_id="test_ch",
        collection_title="",
        out_dir=str(out_dir),
        return_state=True,
        initial_state={
            "project_id": pid,
            "has_source": True,
            "has_transcript": True,
            "selected_candidate_ids": [ch1],
        },
    )
    assert state_all is not None and state_all["failed"] == []
    content_all = Path(state_all["last_chapters_path"]).read_text(encoding="utf-8")
    assert "第一章开场" in content_all
    assert "第二章尾声" in content_all


# ---------------------------------------------------------------------------
# 4. 暂停态内编辑 / 新建 / 删除候选后放行（D2）+ remaining_step_details 契约
# ---------------------------------------------------------------------------


def test_pause_state_edit_create_delete_candidates_and_remaining_step_details(
    service, monkeypatch, tmp_path
):
    service.pipelines.POLL_SECONDS = 0.02
    pid = _seed_project(service, tmp_path, "d2_edit")
    monkeypatch.setattr(task_modes, "_model_ready", lambda _svc, _name: True)

    seeded_ids: list[str] = []
    compact_seen: list[str] = []
    copy_seen: list[str] = []

    def _stub_analyze(ctx, payload):
        rows = _seed_candidates(
            service,
            str(payload["project_id"]),
            [
                {"kind": "segment", "start_ms": 0, "end_ms": 30_000, "title": "原章1", "score": 80},
                {
                    "kind": "segment",
                    "start_ms": 30_000,
                    "end_ms": 60_000,
                    "title": "废章2",
                    "score": 50,
                },
            ],
        )
        seeded_ids.extend(str(r["id"]) for r in rows)
        return {"count": len(rows)}

    def _stub_compact(ctx, payload):
        compact_seen.append(str(payload["candidate_id"]))
        return {"candidate_id": payload["candidate_id"]}

    monkeypatch.setitem(service.jobs._handlers, "clip.analyze", _stub_analyze)
    monkeypatch.setitem(service.jobs._handlers, "clip.compact", _stub_compact)
    monkeypatch.setattr(
        service,
        "clip_copy",
        lambda candidate_id="", **_kw: (
            copy_seen.append(candidate_id) or {"candidate_id": candidate_id, "reused": True}
        ),
    )

    steps = [
        {"module": "transcribe", "params": {}},
        {"module": "clip.analyze", "params": {"stage": "chapters"}},
        {"module": "clip.review", "params": {}},
        {"module": "clip.compact", "params": {"compact_level": "light", "scope": "picked"}},
        {"module": "clip.copy", "params": {"scope": "picked_with_highlights"}},
    ]
    out = service.pipelines.start_for_projects([pid], steps, "custom_d2", skip_existing=True)
    pipeline_id = out["pipeline_id"]

    review = _wait_until(
        lambda: next(
            (
                it
                for it in service.pipelines.pending_reviews()["items"]
                if it["pipeline_id"] == pipeline_id
            ),
            None,
        ),
        what="进入 clip.review 暂停态",
    )

    # 校验 remaining_step_details 锁定契约
    assert review["remaining_step_details"] == [
        {
            "module": "clip.compact",
            "label": "章节自动去水",
            "scope": "picked",
            "eligible_kinds": ["segment"],
        },
        {
            "module": "clip.copy",
            "label": "生成切片文案",
            "scope": "picked_with_highlights",
            "eligible_kinds": ["segment", "highlight"],
        },
    ]

    # D2：暂停态内修改原章1入出点、删除废章2、手动新建高光3
    ch1_id, ch2_id = seeded_ids[0], seeded_ids[1]
    service.repo.candidate_update(ch1_id, start_ms=2_000, end_ms=28_000, title="微调后章1")
    service.repo.candidate_delete(ch2_id)
    manual_hl = service.repo.candidate_insert(
        pid,
        kind="highlight",
        start_ms=10_000,
        end_ms=25_000,
        title="手动补切高光",
        score=99,
    )
    manual_hl_id = str(manual_hl["id"])

    # 已删除的废章2 必须被 confirm_review 拦截
    bad = service.dispatch(
        "task_mode.confirm_review",
        {"review_id": review["review_id"], "candidate_ids": [ch2_id]},
    )
    assert not bad.get("ok") and bad["error"]["code"] == "VALIDATION"

    # 勾选微调后章1 + 手动补切高光放行
    ok = service.dispatch(
        "task_mode.confirm_review",
        {"review_id": review["review_id"], "candidate_ids": [ch1_id, manual_hl_id]},
    )
    assert ok.get("ok") and ok["data"]["selected_count"] == 2

    _wait_until(
        lambda: (service.repo.job_get(pipeline_id) or {}).get("status") == "succeeded",
        what="确认放行后下游完成",
    )
    _drain(service.pipelines)

    # clip.compact 仅支持 segment → 只跑微调后章1；clip.copy 支持两者 → 跑两者
    assert compact_seen == [ch1_id]
    assert copy_seen == [ch1_id, manual_hl_id]


# ---------------------------------------------------------------------------
# 5. 跨重启自动恢复（D4，零 DB 迁移）+ job_mark_interrupted 豁免
# ---------------------------------------------------------------------------


def test_cross_restart_recovery_preserves_waiting_review_and_resumes_on_new_service(
    cfg_path: Path, tmp_path: Path, monkeypatch
):
    monkeypatch.setattr(task_modes, "_model_ready", lambda _svc, _name: True)

    svc1 = WorkbenchService(config_path=cfg_path)
    svc1.pipelines.POLL_SECONDS = 0.02
    pid = _seed_project(svc1, tmp_path, "restart_d4")
    rows = _seed_candidates(
        svc1,
        pid,
        [
            {"kind": "segment", "start_ms": 0, "end_ms": 30_000, "title": "章A", "score": 85},
            {"kind": "segment", "start_ms": 30_000, "end_ms": 60_000, "title": "章B", "score": 75},
        ],
    )
    ch_a, ch_b = str(rows[0]["id"]), str(rows[1]["id"])

    # 再造一条普通 running 任务，证明 job_mark_interrupted 仍然照常把它标 INTERRUPTED
    other_job = svc1.repo.job_create("job_normal_inflight", "dev.demo", pid, {"seconds": 5}, owner_pid=0x7FFFFFF0)
    svc1.repo.job_update(other_job["id"], status="running")
    steps = [
        {"module": "transcribe", "params": {}},
        {"module": "clip.analyze", "params": {"stage": "chapters"}},
        {"module": "clip.review", "params": {}},
        {"module": "clip.compact", "params": {"compact_level": "light", "scope": "picked"}},
        {"module": "clip.copy", "params": {"scope": "picked"}},
    ]
    out = svc1.pipelines.start_for_projects([pid], steps, "longform_to_nle", skip_existing=True)
    pipeline_id = out["pipeline_id"]

    review_before = _wait_until(
        lambda: next(
            (
                it
                for it in svc1.pipelines.pending_reviews()["items"]
                if it["pipeline_id"] == pipeline_id
            ),
            None,
        ),
        what="svc1 进入 waiting_review",
    )
    assert review_before["candidate_count"] == 2
    assert review_before["remaining_steps"] == ["clip.compact", "clip.copy"]

    # 验证持久化了 review_contexts
    row_before = svc1.repo.job_get(pipeline_id)
    assert row_before is not None
    assert row_before["status"] == "running"
    assert row_before["result"]["waiting_review"] is True
    assert review_before["review_id"] in row_before["result"]["review_contexts"]
    # 模拟进程关闭（clean close）后再全新启动 WorkbenchService（内部自动跑 job_mark_interrupted + restore_waiting_reviews）
    svc1.repo.conn.execute("UPDATE wb_job SET owner_pid=0x7FFFFFF0 WHERE id=?", (pipeline_id,))  # 死 owner 模拟跨进程重启
    svc1.close()

    svc2 = WorkbenchService(config_path=cfg_path)
    svc2.pipelines.POLL_SECONDS = 0.02
    try:
        # 普通运行中任务被正确标为 failed/INTERRUPTED
        other_after = svc2.repo.job_get("job_normal_inflight")
        assert other_after is not None
        assert other_after["status"] == "failed"
        assert other_after["error_code"] == "INTERRUPTED"

        # waiting_review 父任务被豁免，仍为 running 且原样恢复进 pending_reviews()
        row_after = svc2.repo.job_get(pipeline_id)
        assert row_after is not None
        assert row_after["status"] == "running"
        assert row_after["result"]["waiting_review"] is True

        listed = svc2.dispatch("task_mode.pending_reviews", {})
        assert listed.get("ok"), listed
        restored = next(
            (it for it in listed["data"]["items"] if it["pipeline_id"] == pipeline_id), None
        )
        assert restored is not None
        assert restored["review_id"] == review_before["review_id"]
        assert restored["project_id"] == pid
        assert restored["remaining_steps"] == ["clip.compact", "clip.copy"]
        assert len(restored["remaining_step_details"]) == 2

        # 挂桩下游执行器，验证 confirm_review 仅在勾选的 ch_a 上续跑并收尾
        compact_seen: list[str] = []
        copy_seen: list[str] = []
        monkeypatch.setitem(
            svc2.jobs._handlers,
            "clip.compact",
            lambda ctx, payload: (
                compact_seen.append(str(payload["candidate_id"]))
                or {"candidate_id": payload["candidate_id"]}
            ),
        )
        monkeypatch.setattr(
            svc2,
            "clip_copy",
            lambda candidate_id="", **_kw: (
                copy_seen.append(candidate_id) or {"candidate_id": candidate_id, "reused": True}
            ),
        )

        confirmed = svc2.dispatch(
            "task_mode.confirm_review",
            {"review_id": restored["review_id"], "candidate_ids": [ch_a]},
        )
        assert confirmed.get("ok") and confirmed["data"]["resumed"] is True

        _wait_until(
            lambda: (svc2.repo.job_get(pipeline_id) or {}).get("status") == "succeeded",
            what="重启恢复后确认放行并收尾",
        )
        _drain(svc2.pipelines)

        assert compact_seen == [ch_a]
        assert copy_seen == [ch_a]
        assert ch_b not in compact_seen and ch_b not in copy_seen

        # 确认放行后 review_contexts 已清空，再次重启不会复活已处理项
        final_row = svc2.repo.job_get(pipeline_id)
        assert final_row is not None
        assert final_row["result"]["waiting_review"] is False
        assert final_row["result"]["review_contexts"] == {}
    finally:
        svc2.close()

    # 第三次启动确认不会复活已完成的 review
    svc3 = WorkbenchService(config_path=cfg_path)
    try:
        assert svc3.pipelines.pending_reviews()["count"] == 0
    finally:
        svc3.close()


def test_crash_recovery_via_job_mark_interrupted_and_new_coordinator(
    cfg_path: Path, tmp_path: Path, monkeypatch
):
    """硬崩溃（未走 shutdown）：直接调用 job_mark_interrupted() 后，
    waiting_review 父任务不被标失败，全新 PipelineCoordinator 可原样恢复并取消。"""
    monkeypatch.setattr(task_modes, "_model_ready", lambda _svc, _name: True)

    svc = WorkbenchService(config_path=cfg_path)
    svc.pipelines.POLL_SECONDS = 0.02
    try:
        pid = _seed_project(svc, tmp_path, "crash_d4")
        _seed_candidates(
            svc,
            pid,
            [{"kind": "segment", "start_ms": 0, "end_ms": 20_000, "title": "崩溃章", "score": 88}],
        )
        steps = [
            {"module": "transcribe", "params": {}},
            {"module": "clip.analyze", "params": {"stage": "chapters"}},
            {"module": "clip.review", "params": {}},
            {"module": "clip.copy", "params": {"scope": "picked"}},
        ]
        out = svc.pipelines.start_for_projects([pid], steps, "crash_mode", skip_existing=True)
        pipeline_id = out["pipeline_id"]

        review_before = _wait_until(
            lambda: next(
                (
                    it
                    for it in svc.pipelines.pending_reviews()["items"]
                    if it["pipeline_id"] == pipeline_id
                ),
                None,
            ),
            what="崩溃用例进入 waiting_review",
        )

        # 不调 shutdown()：模拟强杀后库里留着普通 running 任务与 waiting_review 父任务（死 owner）。
        svc.repo.job_create("job_crash_sibling", "dev.demo", pid, {"seconds": 3}, owner_pid=0x7FFFFFF0)
        svc.repo.job_update("job_crash_sibling", status="running")
        svc.repo.conn.execute("UPDATE wb_job SET owner_pid=0x7FFFFFF0 WHERE id=?", (pipeline_id,))

        marked = svc.repo.job_mark_interrupted()
        assert marked == 1
        assert svc.repo.job_get("job_crash_sibling")["status"] == "failed"
        assert svc.repo.job_get("job_crash_sibling")["error_code"] == "INTERRUPTED"
        assert svc.repo.job_get(pipeline_id)["status"] == "running"

        # 实例化全新 PipelineCoordinator 并触发启动恢复
        fresh_coord = task_modes.PipelineCoordinator(svc)
        fresh_coord.POLL_SECONDS = 0.02
        assert fresh_coord.restore_waiting_reviews() == 1
        items = fresh_coord.pending_reviews()["items"]
        assert len(items) == 1
        assert items[0]["review_id"] == review_before["review_id"]

        # 取消恢复出来的待挑片项应干净收尾父任务
        fresh_coord.cancel_review(review_before["review_id"])
        _drain(fresh_coord)
        final_row = svc.repo.job_get(pipeline_id)
        assert final_row is not None
        assert final_row["status"] == "succeeded"
        assert final_row["result"]["waiting_review"] is False
        assert final_row["result"]["review_contexts"] == {}
    finally:
        svc.close()


# ---------------------------------------------------------------------------
# 6. 孤儿项目删除保护（重启前删掉源项目不挂死）
# ---------------------------------------------------------------------------


def test_orphan_project_deletion_finalizes_pipeline_cleanly_on_restart(
    cfg_path: Path, tmp_path: Path, monkeypatch
):
    monkeypatch.setattr(task_modes, "_model_ready", lambda _svc, _name: True)

    svc1 = WorkbenchService(config_path=cfg_path)
    svc1.pipelines.POLL_SECONDS = 0.02
    pid = _seed_project(svc1, tmp_path, "orphan_del")
    _seed_candidates(
        svc1,
        pid,
        [{"kind": "segment", "start_ms": 0, "end_ms": 30_000, "title": "孤儿章", "score": 80}],
    )
    steps = [
        {"module": "transcribe", "params": {}},
        {"module": "clip.analyze", "params": {"stage": "chapters"}},
        {"module": "clip.review", "params": {}},
        {"module": "clip.compact", "params": {"scope": "picked"}},
    ]
    out = svc1.pipelines.start_for_projects([pid], steps, "orphan_mode", skip_existing=True)
    pipeline_id = out["pipeline_id"]

    _wait_until(
        lambda: any(
            it["pipeline_id"] == pipeline_id for it in svc1.pipelines.pending_reviews()["items"]
        ),
        what="孤儿测试进入 waiting_review",
    )

    # 关停前删除项目记录（模拟关软件期间或外部清理后源项目已不存在）
    svc1.pipelines.shutdown()
    svc1.repo.project_delete(pid)
    svc1.close()

    svc2 = WorkbenchService(config_path=cfg_path)
    try:
        # 绝不恢复已删项目的 review，且父卡干净收尾不再卡在 running
        assert svc2.pipelines.pending_reviews()["count"] == 0
        row = svc2.repo.job_get(pipeline_id)
        assert row is not None
        assert row["status"] == "succeeded", row
        assert row["result"]["waiting_review"] is False
        slots = {
            slot["module"]: slot
            for g in row["result"]["groups"]
            for slot in g["steps"]
            if g.get("project_id") == pid
        }
        assert slots["clip.review"]["status"] == "skipped"
        assert "源项目已删除" in slots["clip.review"]["stage"]
        assert slots["clip.compact"]["status"] == "skipped"
    finally:
        svc2.close()


# ---------------------------------------------------------------------------
# 7. 多集批次双项目暂停：确认第 1 集后第 2 集保持待挑片
# ---------------------------------------------------------------------------


def test_multi_project_batch_confirm_first_keeps_second_pending(service, monkeypatch, tmp_path):
    service.pipelines.POLL_SECONDS = 0.02
    p1 = _seed_project(service, tmp_path, "batch_1")
    p2 = _seed_project(service, tmp_path, "batch_2")
    monkeypatch.setattr(task_modes, "_model_ready", lambda _svc, _name: True)

    c1 = _seed_candidates(
        service,
        p1,
        [
            {"kind": "segment", "start_ms": 0, "end_ms": 20_000, "title": "集1章1", "score": 85},
            {
                "kind": "segment",
                "start_ms": 20_000,
                "end_ms": 40_000,
                "title": "集1章2",
                "score": 70,
            },
        ],
    )
    c2 = _seed_candidates(
        service,
        p2,
        [{"kind": "segment", "start_ms": 0, "end_ms": 25_000, "title": "集2章1", "score": 90}],
    )

    copy_seen: list[str] = []
    monkeypatch.setattr(
        service,
        "clip_copy",
        lambda candidate_id="", **_kw: (
            copy_seen.append(candidate_id) or {"candidate_id": candidate_id, "reused": True}
        ),
    )

    steps = [
        {"module": "transcribe", "params": {}},
        {"module": "clip.analyze", "params": {"stage": "chapters"}},
        {"module": "clip.review", "params": {}},
        {"module": "clip.copy", "params": {"scope": "picked"}},
    ]
    out = service.pipelines.start_for_projects([p1, p2], steps, "batch_review", skip_existing=True)
    pipeline_id = out["pipeline_id"]

    reviews = _wait_until(
        lambda: (
            items
            if len(
                items := [
                    it
                    for it in service.pipelines.pending_reviews()["items"]
                    if it["pipeline_id"] == pipeline_id
                ]
            )
            == 2
            else None
        ),
        what="两集同时进入 waiting_review",
    )
    by_pid = {it["project_id"]: it for it in reviews}
    assert set(by_pid) == {p1, p2}

    # 确认第 1 集仅选第 1 条
    res1 = service.dispatch(
        "task_mode.confirm_review",
        {"review_id": by_pid[p1]["review_id"], "candidate_ids": [str(c1[0]["id"])]},
    )
    assert res1.get("ok")

    _wait_until(lambda: str(c1[0]["id"]) in copy_seen, what="第 1 集完成 clip.copy")
    assert copy_seen == [str(c1[0]["id"])]

    # 第 2 集必须仍在 pending_reviews() 中
    still_pending = service.pipelines.pending_reviews()["items"]
    assert [it["project_id"] for it in still_pending if it["pipeline_id"] == pipeline_id] == [p2]

    # 再确认第 2 集，整条流水线收尾
    res2 = service.dispatch(
        "task_mode.confirm_review",
        {"review_id": by_pid[p2]["review_id"], "candidate_ids": [str(c2[0]["id"])]},
    )
    assert res2.get("ok")

    _wait_until(
        lambda: (service.repo.job_get(pipeline_id) or {}).get("status") == "succeeded",
        what="两集全部确认后父卡收尾",
    )
    _drain(service.pipelines)
    assert copy_seen == [str(c1[0]["id"]), str(c2[0]["id"])]
    assert service.pipelines.pending_reviews()["count"] == 0
