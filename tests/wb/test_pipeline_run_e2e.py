"""pipeline.run 端到端集成：只走真实执行链路，不 mock 编排器自己。

这份文件的合同（返修单 E1–E4）：

- **不许** monkeypatch `_launch` / `start_for_projects` / `_run_project` / `_run_step` / `_spawn`；
- **不许**手工调 `run.begin_step(...)` 造状态——槽状态只能由真实执行产生；
- **不许**读内存里的 `run` 当证据，断言一律读 `repo.job_get(...)` 拿到的库行。

唯一被替换的是**外部副作用**：ASR 推理、模型下载、LLM 请求、ffmpeg 烧录、网络下载。
替换方式统一走 `monkeypatch.setitem(service.jobs._handlers, "<type>", fn)`——
`JobManager.register` 本身就是后写覆盖，这是既有测试用的同一个入口，每一处都在行内
注明替换的是什么。子任务行、`payload.pipeline_id`、父卡快照全部由真实的
`JobManager.submit/_run/_finish` 与真实的 `PipelineRunTracker` 产生。
"""

from __future__ import annotations

import time
from pathlib import Path

from video_workbench.app.errors import WBError
from video_workbench.core import task_modes


# ---------------------------------------------------------------------------
# 夹具：真项目、真源文件、真字幕行
# ---------------------------------------------------------------------------


def _project(service, tmp_path, name):
    """建一个 D12 口径下"有效"的项目：库里有记录，源视频真在盘上。"""
    row = service.repo.project_create(
        title=f"端到端用例 {name}",
        source_kind="local",
        root_dir=str(Path(service.cfg.media_root) / f"e2e_{name}"),
    )
    video = tmp_path / f"{name}.mp4"
    video.write_bytes(b"e2e-bytes" * 16)
    service.repo.asset_upsert_singleton(row["id"], "source", str(video))
    return row["id"]


def _transcript(service, project_id):
    """字幕行：`subtitles.normalize` 要求 0 <= start_ms < end_ms 且递增。"""
    service.repo.transcript_upsert(
        project_id,
        language="zh",
        model="stub",
        segments=[
            {"id": "s1", "start_ms": 0, "end_ms": 12_000, "text": "第一句"},
            {"id": "s2", "start_ms": 12_000, "end_ms": 24_000, "text": "第二句"},
        ],
    )


def _steps(*specs):
    """`"module"` 或 `("module", {params})`，交给产品自己的校验器。"""
    raw = []
    for spec in specs:
        if isinstance(spec, str):
            raw.append({"module": spec, "params": {}})
        else:
            module, params = spec
            raw.append({"module": module, "params": dict(params)})
    return task_modes.validate_steps(raw)


class _StubLLM:
    """只满足"已配置"这条门；真发请求的地方全在 handler 替换里。"""

    model = "stub"
    configured = True

    def __init__(self):
        self.calls = 0

    def chat(self, _messages, **_kwargs):
        self.calls += 1
        return "{}"


# ---------------------------------------------------------------------------
# 读数工具：只读库
# ---------------------------------------------------------------------------


def _row(service, job_id):
    row = service.repo.job_get(job_id)
    assert row, f"库里没有这条任务：{job_id}"
    return row


def _groups(service, pipeline_id):
    result = _row(service, pipeline_id).get("result") or {}
    groups = result.get("groups")
    assert isinstance(groups, list) and groups, result
    return groups


def _slot(groups, module, group_key=None):
    for group in groups:
        if group_key is not None and group.get("group_key") != group_key:
            continue
        for slot in group.get("steps") or []:
            if slot.get("module") == module:
                return slot
    raise AssertionError(f"快照里找不到模块 {module}：{groups}")


def _children(service, pipeline_id):
    """库里所有 payload.pipeline_id 指向这条流水线的子任务行。"""
    out = []
    for job in service.repo.job_list(limit=300):
        payload = job.get("payload") if isinstance(job.get("payload"), dict) else {}
        if str((payload or {}).get("pipeline_id") or "") == str(pipeline_id):
            out.append(job)
    return out


def _drain(coordinator, timeout=25.0):
    """等编排器派出去的后台线程全部收尾（`_maybe_finish` 在 finally 里跑完）。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        with coordinator._lock:
            alive = [item for item in coordinator._threads if item.is_alive()]
        if not alive:
            return
        for thread in alive:
            thread.join(timeout=max(0.05, deadline - time.time()))
    raise AssertionError("流水线后台线程没在超时内结束")


def _wait_terminal(service, job_id, timeout=15.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = service.jobs.get(job_id)
        if str(job.get("status") or "") in ("succeeded", "failed", "canceled"):
            return job
        time.sleep(0.02)
    raise AssertionError(f"任务没在 {timeout}s 内到终态：{service.jobs.get(job_id)}")


def _wait_until(predicate, timeout=15.0, what="条件"):
    deadline = time.time() + timeout
    while time.time() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.05)
    raise AssertionError(f"{what} 没在 {timeout}s 内成立")


# ---------------------------------------------------------------------------
# E1：一条多步流水线，父卡快照必须逐格接上真实子任务
# ---------------------------------------------------------------------------


def test_e1_a_pipeline_wires_every_step_into_the_parent_card(service, monkeypatch, tmp_path):
    """E1：真跑 6 步（3 个真子任务 + 2 个同步 + 1 个失败），只读库断父卡。"""
    project_id = _project(service, tmp_path, "e1a")
    _transcript(service, project_id)
    stub = _StubLLM()
    # 替换 LLM 请求：`summary_start` / `subtitle_split` 都要先过"已配置"这道门。
    monkeypatch.setattr(service, "_llm_client", lambda task="subtitle": stub)
    monkeypatch.setattr(service, "_llm_client_for", lambda *a, **k: stub)

    # 替换 ASR 推理：转录本体不在本卡范围，这里只要它"成功"。
    monkeypatch.setitem(service.jobs._handlers, "transcribe", lambda ctx, payload: {"ok": True})
    # 替换模型下载：临时 models_root 里没有权重，真跑会去联网。
    monkeypatch.setitem(service.jobs._handlers, "model.download", lambda ctx, payload: {"path": ""})

    def _summary_job(ctx, payload):
        # 替换总结的 LLM 三轮调用：真写一行总结，下游 publish.note 才有输入。
        service.repo.summary_insert(
            payload["project_id"],
            content={"one_line": "一句话总结", "summary_md": "正文总结内容"},
            content_md="# 一句话总结\n\n正文总结内容",
            role="standard",
            model="stub",
        )
        return {"saved": True}

    monkeypatch.setitem(service.jobs._handlers, "summary.run", _summary_job)
    # 替换断句的 LLM：这一步要演"跑完了但判定不必做"，槽必须落成 skipped + 原因。
    monkeypatch.setitem(
        service.jobs._handlers,
        "subtitle.split",
        lambda ctx, payload: {"skipped": True, "reason": "字幕本来就没有标点，不用断句"},
    )

    def _clip_job(ctx, payload):
        # 替换切片分析：制造唯一一个失败步，验证失败不打断后续、也不被吞成成功。
        raise WBError("CONFLICT", "切片模型没有配置")

    monkeypatch.setitem(service.jobs._handlers, "clip.analyze", _clip_job)

    steps = _steps(
        "transcribe",
        "summary.run",
        "subtitle.split",
        "publish.note",
        ("video.export", {"export_mode": "subtitles_only"}),
        "clip.analyze",
    )
    out = service.pipelines.start_for_projects([project_id], steps, "e2e")
    assert out["started"] is True, out
    pipeline_id = out["pipeline_id"]
    _drain(service.pipelines)

    row = _row(service, pipeline_id)
    groups = _groups(service, pipeline_id)
    result = row["result"]

    # ① 每个真子任务行的 payload 都带着父号（P0-1：thread-local 绑定必须传进子线程）。
    children = _children(service, pipeline_id)
    by_type = {}
    for job in children:
        by_type.setdefault(str(job["type"]), []).append(job)
    for job_type in ("transcribe", "summary.run", "subtitle.split", "clip.analyze"):
        assert len(by_type.get(job_type, [])) == 1, (job_type, [j["type"] for j in children])

    # ② 每一格都必须挂在库里那条真子任务上，且结束后不许再显示可取消。
    for job_type, module in (
        ("transcribe", "transcribe"),
        ("summary.run", "summary.run"),
        ("subtitle.split", "subtitle.split"),
        ("clip.analyze", "clip.analyze"),
    ):
        slot = _slot(groups, module)
        child = by_type[job_type][0]
        assert slot["job_id"] == child["id"], (module, slot, child["id"])
        assert slot["can_cancel"] is False

    # 槽状态只在"子任务自己就是这一步"时等于子任务状态；断句那一步的子任务成功了，
    # 但产品判定"不必断句"，槽必须落成 skipped —— 这正是 ③ 要断的东西。
    for job_type, module in (
        ("transcribe", "transcribe"),
        ("summary.run", "summary.run"),
        ("clip.analyze", "clip.analyze"),
    ):
        assert _slot(groups, module)["status"] == by_type[job_type][0]["status"], module
    assert by_type["subtitle.split"][0]["status"] == "succeeded"

    assert _slot(groups, "transcribe")["status"] == "succeeded"
    assert _slot(groups, "transcribe")["progress"] == 1.0
    assert _slot(groups, "summary.run")["status"] == "succeeded"
    assert _slot(groups, "clip.analyze")["status"] == "failed"
    # 失败原因由产品自己那句文案给出（`_analyze_clips` 统一报"切片候选生成失败"，
    # 不透传子任务原文），这里只断"槽上有非空原因、且可重试"。
    assert _slot(groups, "clip.analyze")["error_message"] == "切片候选生成失败"
    assert _slot(groups, "clip.analyze")["can_retry"] is True

    # ③ 跳过步必须把原因留在 stage 上，而不是只留一个空白的「跳过」。
    skipped = _slot(groups, "subtitle.split")
    assert skipped["status"] == "skipped", skipped
    assert skipped["progress"] == 1.0
    assert skipped["stage"] == "字幕本来就没有标点，不用断句", skipped

    # ④ 同步步：当场完成、没有子任务号，且 subtitles_only 的 video.export 必须算 sync（P1-5）。
    publish = _slot(groups, "publish.note")
    assert publish["kind"] == "sync", publish
    assert publish["status"] == "succeeded", publish
    assert publish["job_id"] == ""
    export = _slot(groups, "video.export")
    assert export["kind"] == "sync", export
    assert export["status"] == "succeeded", export
    assert export["job_id"] == ""

    # ⑤ 有成功步 + 有失败步 = 部分完成；父卡终态是 failed + PIPELINE_PARTIAL。
    summary = result["summary"]
    assert summary["total"] == 6, summary
    assert summary["succeeded"] == 4, summary
    assert summary["skipped"] == 1, summary
    assert summary["failed"] == 1, summary
    assert result["partial_ok"] is True
    assert row["status"] == "failed"
    assert row["error_code"] == "PIPELINE_PARTIAL", row
    assert 0.0 < float(row["progress"]) <= 0.99, row["progress"]
    assert row["stage"], row


def test_e1_b_all_failed_and_skipped_is_not_partial(service, monkeypatch, tmp_path):
    """E1 的反面：只有失败 + 跳过、一步没成，不能判成「部分完成」（P1-6）。"""
    project_id = _project(service, tmp_path, "e1b")
    _transcript(service, project_id)

    monkeypatch.setitem(service.jobs._handlers, "model.download", lambda ctx, payload: {"path": ""})

    def _boom(ctx, payload):
        raise WBError("CONFLICT", "转录引擎起不来")

    monkeypatch.setitem(service.jobs._handlers, "transcribe", _boom)

    steps = _steps("transcribe", "summary.run")
    out = service.pipelines.start_for_projects([project_id], steps, "e2e")
    pipeline_id = out["pipeline_id"]
    _drain(service.pipelines)

    row = _row(service, pipeline_id)
    result = row["result"]
    groups = result["groups"]
    assert _slot(groups, "transcribe")["status"] == "failed"
    skipped = _slot(groups, "summary.run")
    assert skipped["status"] == "skipped", skipped
    assert skipped["stage"] == "前置语音转录未完成，已跳过", skipped

    summary = result["summary"]
    assert summary["succeeded"] == 0, summary
    assert summary["failed"] == 1, summary
    assert summary["skipped"] == 1, summary
    assert result["partial_ok"] is False
    assert row["status"] == "failed"
    assert row["error_code"] == "PIPELINE_FAILED", row


# ---------------------------------------------------------------------------
# E2：终结后的父卡还能接回单步重试；续跑不许重跑已成功的步
# ---------------------------------------------------------------------------


def _failed_pipeline(service, monkeypatch, tmp_path, name, calls):
    """造一条真跑出来的「第 1 步成功、第 2 步失败」的流水线。"""
    project_id = _project(service, tmp_path, name)
    _transcript(service, project_id)
    stub = _StubLLM()
    monkeypatch.setattr(service, "_llm_client", lambda task="subtitle": stub)

    def _transcribe_job(ctx, payload):
        calls["transcribe"] += 1
        return {"ok": True}

    def _split_job(ctx, payload):
        calls["subtitle.split"] += 1
        raise WBError("CONFLICT", "断句模型没有配置")

    monkeypatch.setitem(service.jobs._handlers, "model.download", lambda ctx, payload: {"path": ""})
    monkeypatch.setitem(service.jobs._handlers, "transcribe", _transcribe_job)
    monkeypatch.setitem(service.jobs._handlers, "subtitle.split", _split_job)

    steps = _steps("transcribe", "subtitle.split")
    out = service.pipelines.start_for_projects([project_id], steps, "e2e")
    pipeline_id = out["pipeline_id"]
    _drain(service.pipelines)
    return project_id, pipeline_id


def test_e2_a_retrying_a_child_re_attaches_to_the_terminal_parent_card(
    service, monkeypatch, tmp_path
):
    """E2①：父卡已终结（内存里没有 run）时，单步重试必须写回库里的快照（P0-4）。"""
    calls = {"transcribe": 0, "subtitle.split": 0}
    project_id, pipeline_id = _failed_pipeline(service, monkeypatch, tmp_path, "e2a", calls)
    row = _row(service, pipeline_id)
    assert row["status"] == "failed"
    assert service.pipelines.get_run(pipeline_id) is None, "父卡应该已经从内存里摘掉"

    old_slot = _slot(row["result"]["groups"], "subtitle.split")
    old_job_id = old_slot["job_id"]
    assert old_job_id, old_slot
    assert old_slot["status"] == "failed"
    assert old_job_id in (row["result"].get("child_job_ids") or [])

    new_job = service.job_retry(old_job_id)
    new_job_id = new_job["id"]
    assert new_job_id != old_job_id

    # 新任务本身是同一个类型、同一个父号（否则折叠栏里会多一张孤立卡）。
    assert new_job["payload"]["pipeline_id"] == pipeline_id
    _wait_terminal(service, new_job_id)

    def _patched():
        slot = _slot(_row(service, pipeline_id)["result"]["groups"], "subtitle.split")
        return slot if slot.get("job_id") == new_job_id and slot.get("status") == "failed" else None

    patched = _wait_until(_patched, what="父卡那一格接上新任务号并跟到终态")
    assert patched["retried_standalone"] is True, patched
    assert patched["can_cancel"] is False
    assert "断句模型没有配置" in patched["error_message"], patched

    after = _row(service, pipeline_id)
    assert old_job_id not in (after["result"].get("child_job_ids") or []), after["result"]
    assert new_job_id in (after["result"].get("child_job_ids") or [])
    # 回挂不复活父卡：那条失败记录必须留在原地。
    assert after["status"] == "failed"
    assert after["result"]["summary"]["failed"] == 1, after["result"]["summary"]
    # 单步重试不自动续跑下游：父卡不该被拉回 running。
    assert after["result"]["summary"]["running"] == 0, after["result"]["summary"]


def test_e2_b_retrying_the_parent_does_not_rerun_succeeded_steps(service, monkeypatch, tmp_path):
    """E2②：续跑要继承已成功的步（真调用次数 0），只补失败及其后续（P0-3）。"""
    calls = {"transcribe": 0, "subtitle.split": 0}
    project_id, pipeline_id = _failed_pipeline(service, monkeypatch, tmp_path, "e2b", calls)
    assert calls == {"transcribe": 1, "subtitle.split": 1}, calls
    assert _row(service, pipeline_id)["status"] == "failed"

    out = service.job_retry(pipeline_id)
    resumed_id = out["pipeline_id"]
    assert resumed_id != pipeline_id
    assert out["resumed_from"] == pipeline_id, out
    assert out["projects"] == [project_id], out
    assert out["skipped"] == []
    assert {"project_id": project_id, "module": "transcribe"} in out["inherited"], out
    _drain(service.pipelines)

    # 已成功的转录一步都不许再执行（真跑一次可能是几十分钟）。
    assert calls["transcribe"] == 1, calls
    assert calls["subtitle.split"] == 2, calls

    resumed_row = _row(service, resumed_id)
    groups = resumed_row["result"]["groups"]
    inherited_slot = _slot(groups, "transcribe")
    assert inherited_slot["status"] == "succeeded", inherited_slot
    assert inherited_slot["stage"] == "上次已完成", inherited_slot
    assert inherited_slot["job_id"] == _slot(_row(service, pipeline_id)["result"]["groups"], "transcribe")["job_id"], inherited_slot
    assert _slot(groups, "subtitle.split")["status"] == "failed"
    assert resumed_row["status"] == "failed"
    assert resumed_row["attempts"] == 1, resumed_row


# ---------------------------------------------------------------------------
# E3：下载发起的流水线，项目号只能从快照里捞，续跑要能接着跑
# ---------------------------------------------------------------------------


def test_e3_download_initiated_pipeline_persists_and_resumes(service, monkeypatch, tmp_path):
    """E3：下载产物后置才知道项目；`resume_pipeline` 必须从 groups 里取回项目号。"""
    project_id = _project(service, tmp_path, "e3")
    _transcript(service, project_id)
    stub = _StubLLM()
    monkeypatch.setattr(service, "_llm_client", lambda task="subtitle": stub)
    monkeypatch.setitem(service.jobs._handlers, "model.download", lambda ctx, payload: {"path": ""})
    monkeypatch.setitem(service.jobs._handlers, "transcribe", lambda ctx, payload: {"ok": True})

    def _split_job(ctx, payload):
        raise WBError("CONFLICT", "断句模型没有配置")

    monkeypatch.setitem(service.jobs._handlers, "subtitle.split", _split_job)
    # 替换网络下载：只回一个已经存在的项目号，其余全走真实链路。
    monkeypatch.setitem(
        service.jobs._handlers,
        "download.batch",
        lambda ctx, payload: {"items": [{"project_id": project_id, "status": "succeeded"}]},
    )

    steps = _steps("transcribe", "subtitle.split")
    out = service.dispatch(
        "download.start",
        {
            "url": "BV1xx411c7mD",
            "items": [{"bvid": "BV1xx411c7mD", "cid": 1, "title": "t1"}],
            "steps": steps,
        },
    )
    assert out.get("ok"), out
    data = out["data"]
    pipeline_id = data["pipeline"]["pipeline_id"]
    download_job_id = data["job"]["id"]
    assert pipeline_id, data
    _drain(service.pipelines)

    row = _row(service, pipeline_id)
    result = row["result"]
    groups = result["groups"]
    assert row["payload"]["source_kind"] == "download"
    assert download_job_id in (result.get("child_job_ids") or []), result
    download_slot = _slot(groups, "download.batch", group_key="shared_download")
    assert download_slot["status"] == "succeeded", download_slot
    assert download_slot["job_id"] == download_job_id, download_slot
    # 下载发起时项目还不存在，payload.project_ids 必然是空的；项目号只在快照里。
    assert row["payload"]["project_ids"] == [], row["payload"]
    assert [group["project_id"] for group in groups if group["group_key"] == project_id] == [
        project_id
    ], groups
    assert _slot(groups, "transcribe")["status"] == "succeeded"
    assert _slot(groups, "subtitle.split")["status"] == "failed"
    assert row["status"] == "failed"

    # 续跑：payload 里没有项目号，只能从 groups 里捞。
    resumed = service.job_retry(pipeline_id)
    assert resumed["projects"] == [project_id], resumed
    assert {"project_id": project_id, "module": "transcribe"} in resumed["inherited"], resumed
    _drain(service.pipelines)
    resumed_row = _row(service, resumed["pipeline_id"])
    assert resumed_row["payload"]["project_ids"] == [project_id], resumed_row["payload"]
    inherited_slot = _slot(resumed_row["result"]["groups"], "transcribe")
    assert inherited_slot["stage"] == "上次已完成", inherited_slot


# ---------------------------------------------------------------------------
# E4：取消待合并必须连带取消父流水线，不能让它挂在 running / waiting_merge
# ---------------------------------------------------------------------------


def test_e4_cancel_merge_also_cancels_the_parent_pipeline(service, monkeypatch, tmp_path):
    """E4：`cancel_merge` 要顺着 pending.pipeline_id 把父卡一起收掉（P1-7）。"""
    first = _project(service, tmp_path, "e4a")
    second = _project(service, tmp_path, "e4b")

    steps = _steps("merge.run", "transcribe")
    out = service.pipelines.start_for_projects([first, second], steps, "e2e")
    pipeline_id = out["pipeline_id"]

    def _find_pending():
        for item in service.pipelines.pending_merges()["items"]:
            if item.get("pipeline_id") == pipeline_id:
                return item
        return None

    pending = _wait_until(_find_pending, what="待合并记录挂上父流水线号")
    assert len(pending["segments"]) == 2, pending

    waiting = _row(service, pipeline_id)
    assert waiting["status"] == "running", waiting
    assert waiting["result"]["waiting_merge"] is True, waiting["result"]
    merge_slot = _slot(waiting["result"]["groups"], "merge.run", group_key="shared_merge")
    assert merge_slot["status"] == "waiting_merge", merge_slot
    assert waiting["result"]["pending_merge_id"] == pending["id"]

    canceled = service.dispatch("task_mode.cancel_merge", {"pending_id": pending["id"]})
    assert canceled.get("ok"), canceled
    assert canceled["data"]["canceled"] == pending["id"]

    after = _row(service, pipeline_id)
    assert after["status"] == "canceled", after
    assert after["error_code"] == "CANCELED", after
    assert after["result"]["waiting_merge"] is False, after["result"]
    assert after["result"]["pending_merge_id"] == "", after["result"]
    assert _slot(after["result"]["groups"], "merge.run")["status"] == "canceled"
    assert service.pipelines.pending_merges()["count"] == 0
    assert service.pipelines.get_run(pipeline_id) is None


# ---------------------------------------------------------------------------
# E5：多集 clip.review 独立挂起与放行闭环（D4-2A + D8-1A）
# ---------------------------------------------------------------------------


def test_e5_multi_episode_clip_review_independent_suspend_and_resume(
    service, monkeypatch, tmp_path
):
    """E5：2 集走 transcribe → clip.analyze → clip.review → clip.compact → clip.deliver，
    各自独立挂起、先放行第 1 集、再取消第 2 集，父卡全程状态机闭合。"""
    p1 = _project(service, tmp_path, "e5a")
    p2 = _project(service, tmp_path, "e5b")
    monkeypatch.setattr(service.pipelines, "POLL_SECONDS", 0.02)
    monkeypatch.setattr(task_modes, "_model_ready", lambda _svc, _name: True)

    compact_seen: list[str] = []
    deliver_seen: list[tuple[str, list[str]]] = []
    seeded_by_project: dict[str, list[str]] = {}

    def _stub_transcribe(ctx, payload):
        _transcript(service, str(payload["project_id"]))
        return {"project_id": payload["project_id"]}

    def _stub_analyze(ctx, payload):
        pid = str(payload["project_id"])
        rows = [
            service.repo.candidate_insert(
                pid,
                kind="segment",
                start_ms=i * 30_000,
                end_ms=(i + 1) * 30_000,
                title=f"片段{i}",
                score=80 + i,
            )
            for i in range(1, 4)
        ]
        seeded_by_project[pid] = [str(r["id"]) for r in rows]
        return {"count": len(rows)}

    def _stub_compact(ctx, payload):
        compact_seen.append(str(payload["candidate_id"]))
        return {"candidate_id": payload["candidate_id"]}

    def _stub_deliver(ctx, payload):
        cids = list(payload.get("candidate_ids") or [])
        if not cids and payload.get("candidate_id"):
            cids = [str(payload["candidate_id"])]
        deliver_seen.append((str(payload.get("project_id") or ctx.project_id or ""), cids))
        return {"delivered": len(cids)}

    monkeypatch.setitem(service.jobs._handlers, "transcribe", _stub_transcribe)
    monkeypatch.setitem(service.jobs._handlers, "clip.analyze", _stub_analyze)
    monkeypatch.setitem(service.jobs._handlers, "clip.compact", _stub_compact)
    monkeypatch.setitem(service.jobs._handlers, "clip.deliver", _stub_deliver)

    steps = _steps(
        "transcribe",
        "clip.analyze",
        "clip.review",
        ("clip.compact", {"compact_level": "light", "scope": "picked"}),
        ("clip.deliver", {"channel": "jianying", "scope": "picked"}),
    )
    out = service.pipelines.start_for_projects([p1, p2], steps, "e2e_review")
    pipeline_id = out["pipeline_id"]

    def _both_waiting():
        res = service.dispatch("task_mode.pending_reviews", {})
        assert res.get("ok"), res
        items = [it for it in res["data"]["items"] if it["pipeline_id"] == pipeline_id]
        return items if len(items) == 2 else None

    reviews = _wait_until(_both_waiting, what="两集各自进入 waiting_review")
    by_pid = {it["project_id"]: it for it in reviews}
    assert set(by_pid) == {p1, p2}
    assert by_pid[p1]["candidate_count"] == 3
    assert by_pid[p1]["remaining_steps"] == ["clip.compact", "clip.deliver"]

    waiting_row = _row(service, pipeline_id)
    assert waiting_row["status"] == "running", waiting_row
    assert waiting_row["result"]["waiting_review"] is True, waiting_row["result"]
    assert waiting_row["result"]["summary"]["waiting_review"] == 2
    assert _slot(waiting_row["result"]["groups"], "clip.review", group_key=p1)["can_cancel"] is (
        False
    )

    # 空 candidate_ids 与非法候选 ID 均应被 VALIDATION 拦截
    empty_res = service.dispatch(
        "task_mode.confirm_review",
        {"review_id": by_pid[p1]["review_id"], "candidate_ids": []},
    )
    assert not empty_res.get("ok") and empty_res["error"]["code"] == "VALIDATION", empty_res

    bad_res = service.dispatch(
        "task_mode.confirm_review",
        {"review_id": by_pid[p1]["review_id"], "candidate_ids": ["cand_not_exist"]},
    )
    assert not bad_res.get("ok") and bad_res["error"]["code"] == "VALIDATION", bad_res

    # 放行第 1 集（仅勾选前 2 条候选），第 2 集应继续挂起互不阻塞
    chosen_p1 = seeded_by_project[p1][:2]
    confirm_res = service.dispatch(
        "task_mode.confirm_review",
        {"review_id": by_pid[p1]["review_id"], "candidate_ids": chosen_p1},
    )
    assert confirm_res.get("ok"), confirm_res
    assert confirm_res["data"]["selected_count"] == 2
    assert confirm_res["data"]["resumed"] is True

    def _p1_delivered():
        groups = _groups(service, pipeline_id)
        return _slot(groups, "clip.deliver", group_key=p1)["status"] == "succeeded"

    _wait_until(_p1_delivered, what="第 1 集续跑完成 clip.compact 与 clip.deliver")
    assert compact_seen == chosen_p1
    assert all(pid == p1 for pid, _ in deliver_seen)
    assert [cid for _, cids in deliver_seen for cid in cids] == chosen_p1

    mid_row = _row(service, pipeline_id)
    assert mid_row["status"] == "running", mid_row
    assert mid_row["result"]["waiting_review"] is True
    assert _slot(mid_row["result"]["groups"], "clip.review", group_key=p2)["status"] == (
        "waiting_review"
    )

    # 取消第 2 集的挑片确认 → 第 2 集后续步骤标 skipped，父卡正常收尾为 succeeded
    cancel_res = service.dispatch("task_mode.cancel_review", {"review_id": by_pid[p2]["review_id"]})
    assert cancel_res.get("ok"), cancel_res
    assert cancel_res["data"]["canceled"] == by_pid[p2]["review_id"]
    assert cancel_res["data"]["count"] == 0

    _drain(service.pipelines)
    done_row = _row(service, pipeline_id)
    assert done_row["status"] == "succeeded", done_row
    assert done_row["result"]["waiting_review"] is False
    assert done_row["result"]["pending_reviews"] == []
    done_groups = done_row["result"]["groups"]
    assert _slot(done_groups, "clip.review", group_key=p1)["status"] == "succeeded"
    assert _slot(done_groups, "clip.review", group_key=p2)["status"] == "skipped"
    assert _slot(done_groups, "clip.compact", group_key=p2)["status"] == "skipped"
    assert _slot(done_groups, "clip.deliver", group_key=p2)["status"] == "skipped"


# ---------------------------------------------------------------------------
# E6：重启后原样自动恢复 waiting_review（D4 跨重启恢复）
# ---------------------------------------------------------------------------


def test_e6_shutdown_and_resume_returns_to_waiting_review_without_rerunning_pre_steps(
    service, monkeypatch, tmp_path
):
    """E6：在 waiting_review 时正常退出 shutdown() 并重启恢复，保留原待挑片项且不重跑前置步。"""
    pid = _project(service, tmp_path, "e6")
    monkeypatch.setattr(service.pipelines, "POLL_SECONDS", 0.02)
    monkeypatch.setattr(task_modes, "_model_ready", lambda _svc, _name: True)

    calls = {"transcribe": 0, "analyze": 0}

    def _stub_transcribe(ctx, payload):
        calls["transcribe"] += 1
        _transcript(service, str(payload["project_id"]))
        return {"project_id": payload["project_id"]}

    def _stub_analyze(ctx, payload):
        calls["analyze"] += 1
        service.repo.candidate_insert(
            str(payload["project_id"]),
            kind="segment",
            start_ms=0,
            end_ms=30_000,
            title="章1",
            score=90,
        )
        return {"count": 1}

    monkeypatch.setitem(service.jobs._handlers, "transcribe", _stub_transcribe)
    monkeypatch.setitem(service.jobs._handlers, "clip.analyze", _stub_analyze)

    steps = _steps("transcribe", "clip.analyze", "clip.review", "clip.deliver")
    out = service.pipelines.start_for_projects([pid], steps, "e2e_resume_review")
    old_pipeline_id = out["pipeline_id"]

    def _find_old_review():
        items = service.pipelines.pending_reviews()["items"]
        return next((it for it in items if it["pipeline_id"] == old_pipeline_id), None)

    old_review = _wait_until(_find_old_review, what="首轮进入 waiting_review")
    assert calls == {"transcribe": 1, "analyze": 1}

    # 模拟程序正常退出并重启（D4：waiting_review 在库中保留，不被 shutdown/job_mark_interrupted 杀掉）
    service.pipelines.shutdown()
    assert service.pipelines.pending_reviews()["count"] == 0
    old_row = _row(service, old_pipeline_id)
    assert old_row["status"] == "running", old_row
    assert old_row["result"]["waiting_review"] is True, old_row["result"]
    # 模拟重开软件启动扫描：owner 已死（跨进程重启）时仍豁免 waiting_review 父任务
    service.repo.conn.execute("UPDATE wb_job SET owner_pid=0x7FFFFFF0 WHERE id=?", (old_pipeline_id,))
    assert service.repo.job_mark_interrupted() == 0
    calls["transcribe"] = 0
    calls["analyze"] = 0
    reloaded = task_modes.PipelineCoordinator(service)
    reloaded.POLL_SECONDS = 0.02
    restored = reloaded.restore_waiting_reviews()
    assert restored >= 1

    items = reloaded.pending_reviews()["items"]
    restored_review = next((it for it in items if it["pipeline_id"] == old_pipeline_id), None)
    assert restored_review is not None
    assert restored_review["review_id"] == old_review["review_id"]
    assert calls == {"transcribe": 0, "analyze": 0}
    row_after = _row(service, old_pipeline_id)
    assert row_after["status"] == "running"
    assert row_after["result"]["waiting_review"] is True

    # 清理挂起项，避免后台残留
    reloaded.cancel_review(restored_review["review_id"])
    _drain(reloaded)


# ---------------------------------------------------------------------------
# E3（Sublate v3 Batch 1 · D3）：下载接续的四个边界与 retry_failed 续跑
# ---------------------------------------------------------------------------


def test_e3b_new_download_success_runs_the_following_step(service, monkeypatch, tmp_path):
    """新下载（reused=False）不能被 skip_existing 误伤：后续步骤要真的跑。"""
    pid = _project(service, tmp_path, "e3b")
    calls = []

    def _transcribe(ctx, payload):
        calls.append(str(payload.get("project_id") or ""))
        return {"ok": True}

    monkeypatch.setitem(service.jobs._handlers, "transcribe", _transcribe)
    monkeypatch.setitem(service.jobs._handlers, "model.download", lambda ctx, payload: {"path": ""})
    monkeypatch.setitem(
        service.jobs._handlers,
        "download.batch",
        lambda ctx, payload: {
            "items": [{"project_id": pid, "status": "succeeded", "reused": False}]
        },
    )
    out = service.dispatch(
        "download.start",
        {
            "url": "BV1xx411c7mD",
            "items": [{"bvid": "BV1xx411c7mD", "cid": 1, "title": "t1"}],
            "steps": _steps("transcribe"),
        },
    )
    assert out.get("ok"), out
    pipeline_id = out["data"]["pipeline"]["pipeline_id"]
    _drain(service.pipelines)
    row = _row(service, pipeline_id)
    assert row["status"] == "succeeded", row
    groups = _groups(service, pipeline_id)
    assert _slot(groups, "transcribe")["status"] == "succeeded", _slot(groups, "transcribe")
    assert calls == [pid], calls


def test_e3c_reused_download_skips_only_the_old_project(service, monkeypatch, tmp_path):
    """D7-6b：同批旧项目按项目粒度 skip；新项目照常跑（不能把全批一起跳过）。"""
    old_pid = _project(service, tmp_path, "e3c_old")
    new_pid = _project(service, tmp_path, "e3c_new")
    _transcript(service, old_pid)
    calls = []

    def _transcribe(ctx, payload):
        calls.append(str(payload.get("project_id") or ""))
        return {"ok": True}

    monkeypatch.setitem(service.jobs._handlers, "transcribe", _transcribe)
    monkeypatch.setitem(service.jobs._handlers, "model.download", lambda ctx, payload: {"path": ""})
    monkeypatch.setitem(
        service.jobs._handlers,
        "download.batch",
        lambda ctx, payload: {
            "items": [
                {"project_id": old_pid, "status": "succeeded", "reused": True},
                {"project_id": new_pid, "status": "succeeded", "reused": False},
            ]
        },
    )
    out = service.dispatch(
        "download.start",
        {
            "url": "BV1xx411c7mD",
            "items": [
                {"bvid": "BV1xx411c7mD", "cid": 1, "title": "t1"},
                {"bvid": "BV1xx411c7mD", "cid": 2, "title": "t2"},
            ],
            "steps": _steps("transcribe"),
        },
    )
    assert out.get("ok"), out
    pipeline_id = out["data"]["pipeline"]["pipeline_id"]
    _drain(service.pipelines)
    groups = _groups(service, pipeline_id)
    old_group = next(g for g in groups if g.get("group_key") == old_pid)
    new_group = next(g for g in groups if g.get("group_key") == new_pid)
    assert _slot([old_group], "transcribe")["status"] == "skipped", old_group
    assert _slot([new_group], "transcribe")["status"] == "succeeded", new_group
    assert calls == [new_pid], calls


def test_e3d_partial_download_only_runs_the_successful_projects(service, monkeypatch, tmp_path):
    """下载批次部分失败：失败条目不能带 project_id 混进后续流水线。"""
    good = _project(service, tmp_path, "e3d_good")
    calls = []

    def _transcribe(ctx, payload):
        calls.append(str(payload.get("project_id") or ""))
        return {"ok": True}

    monkeypatch.setitem(service.jobs._handlers, "transcribe", _transcribe)
    monkeypatch.setitem(service.jobs._handlers, "model.download", lambda ctx, payload: {"path": ""})
    monkeypatch.setitem(
        service.jobs._handlers,
        "download.batch",
        lambda ctx, payload: {
            "items": [
                {"project_id": good, "status": "succeeded", "reused": False},
                {"project_id": "p_ghost_failed", "status": "failed", "reused": False},
            ]
        },
    )
    out = service.dispatch(
        "download.start",
        {
            "url": "BV1xx411c7mD",
            "items": [
                {"bvid": "BV1xx411c7mD", "cid": 1, "title": "ok"},
                {"bvid": "BV1xx411c7mD", "cid": 2, "title": "bad"},
            ],
            "steps": _steps("transcribe"),
        },
    )
    assert out.get("ok"), out
    pipeline_id = out["data"]["pipeline"]["pipeline_id"]
    _drain(service.pipelines)
    groups = _groups(service, pipeline_id)
    keys = [g.get("group_key") for g in groups]
    assert good in keys and "p_ghost_failed" not in keys, keys
    assert calls == [good], calls


def test_e3e_download_success_with_zero_valid_project_ids_fails_pipeline(
    service, monkeypatch, tmp_path
):
    """下载说成功、却没有任何可用 project_id：pipeline.run 必须明确 failed，不能假 succeeded。"""
    monkeypatch.setitem(
        service.jobs._handlers,
        "download.batch",
        lambda ctx, payload: {
            "items": [{"bvid": "BV1xx411c7mD", "status": "succeeded", "project_id": ""}]
        },
    )
    out = service.dispatch(
        "download.start",
        {
            "url": "BV1xx411c7mD",
            "items": [{"bvid": "BV1xx411c7mD", "cid": 1, "title": "t1"}],
            "steps": _steps("transcribe"),
        },
    )
    assert out.get("ok"), out
    pipeline_id = out["data"]["pipeline"]["pipeline_id"]
    _drain(service.pipelines)
    row = _row(service, pipeline_id)
    assert row["status"] == "failed", row
    slot = _slot(_groups(service, pipeline_id), "download.batch", group_key="shared_download")
    assert slot["status"] == "failed", slot
    assert "0 个有效 project_id" in str(slot.get("error_message") or ""), slot


def test_e3f_retry_failed_resumes_the_original_download_pipeline(service, monkeypatch, tmp_path):
    """D3：真 batch_worker 全灭（ALL_FAILED）与部分失败后，download.retry_failed 均接续原处理模式。"""
    from video_workbench.core.downloader import DownloadResult
    from video_workbench.workers import download_worker as W

    out_dir = str(Path(service.cfg.storage.media_root) / "e3f-out")
    Path(out_dir).mkdir(parents=True, exist_ok=True)
    fail_bvids = {"BV1all411c7mD", "BV1bad411c7mD"}
    transcribed: list[str] = []

    def fake_download(**kwargs):
        url = str(kwargs.get("url") or "")
        if any(b in url for b in fail_bvids):
            raise RuntimeError(f"simulated failure for {url}")
        target = Path(kwargs["home"]) / "source.mp4"
        target.write_bytes(b"x" * (W.MIN_REUSE_BYTES + 1))
        return DownloadResult(
            path=target, height=1080, format_id="137+140", quality_requested="1080P"
        )

    dl_handler = W.make_download_handler(
        repo=service.repo, media_root=tmp_path / "media", downloader=fake_download
    )
    monkeypatch.setitem(service.jobs._handlers, "download.item", dl_handler)
    monkeypatch.setitem(
        service.jobs._handlers,
        "transcribe",
        lambda ctx, payload: (
            transcribed.append(str(payload.get("project_id") or "")),
            {"ok": True},
        )[1],
    )
    monkeypatch.setitem(service.jobs._handlers, "model.download", lambda ctx, payload: {"path": ""})

    # 1) 单集全灭（真实 ALL_FAILED）：result_json 必须保留 items，retry_failed 可接续原模式
    first_all_fail = service.dispatch(
        "download.start",
        {
            "url": "BV1all411c7mD",
            "items": [
                {
                    "bvid": "BV1all411c7mD",
                    "cid": 3001,
                    "title": "全灭集",
                    "part_title": "",
                    "page": 1,
                    "aid": 301,
                }
            ],
            "steps": _steps("transcribe"),
            "out_dir": out_dir,
        },
    )
    assert first_all_fail.get("ok"), first_all_fail
    all_fail_batch_id = first_all_fail["data"]["job"]["id"]
    all_fail_pipe_id = first_all_fail["data"]["pipeline"]["pipeline_id"]
    _drain(service.pipelines)
    failed_batch_row = service.jobs.get(all_fail_batch_id)
    assert failed_batch_row["status"] == "failed", failed_batch_row
    assert failed_batch_row["error_code"] == "ALL_FAILED", failed_batch_row
    assert failed_batch_row["result"] and len(failed_batch_row["result"]["items"]) == 1, (
        failed_batch_row
    )
    assert _row(service, all_fail_pipe_id)["status"] == "failed"

    fail_bvids.discard("BV1all411c7mD")
    retry_all = service.download_retry_failed(all_fail_batch_id)
    assert retry_all["count"] == 1
    retry_all_pipe_id = retry_all["pipeline"]["pipeline_id"]
    assert retry_all_pipe_id != all_fail_pipe_id
    _drain(service.pipelines)
    retry_all_row = _row(service, retry_all_pipe_id)
    assert retry_all_row["status"] == "succeeded", retry_all_row
    assert [s["module"] for s in retry_all_row["payload"]["steps"]] == ["transcribe"]
    assert retry_all_row["payload"]["out_dir"] == str(Path(out_dir).resolve())
    assert _slot(_groups(service, retry_all_pipe_id), "transcribe")["status"] == "succeeded"

    # 2) 部分失败（1 成功 + 1 失败）：retry_failed 只重跑失败那 1 集并接续原模式
    partial_start = service.dispatch(
        "download.start",
        {
            "url": "BV1ok411c7mD",
            "items": [
                {
                    "bvid": "BV1ok411c7mD",
                    "cid": 4001,
                    "title": "成功集",
                    "part_title": "",
                    "page": 1,
                    "aid": 401,
                },
                {
                    "bvid": "BV1bad411c7mD",
                    "cid": 4002,
                    "title": "部分失败集",
                    "part_title": "",
                    "page": 2,
                    "aid": 402,
                },
            ],
            "steps": _steps("transcribe"),
            "out_dir": out_dir,
        },
    )
    assert partial_start.get("ok"), partial_start
    partial_batch_id = partial_start["data"]["job"]["id"]
    partial_pipe_id = partial_start["data"]["pipeline"]["pipeline_id"]
    _drain(service.pipelines)
    assert len(transcribed) == 2

    fail_bvids.discard("BV1bad411c7mD")
    retry_partial = service.download_retry_failed(partial_batch_id)
    assert retry_partial["count"] == 1
    retry_partial_pipe_id = retry_partial["pipeline"]["pipeline_id"]
    assert retry_partial_pipe_id != partial_pipe_id
    _drain(service.pipelines)
    assert _row(service, retry_partial_pipe_id)["status"] == "succeeded"
    assert _slot(_groups(service, retry_partial_pipe_id), "transcribe")["status"] == "succeeded"
    assert len(transcribed) == 3


def test_e3g_legacy_1x1_clip_export_aspect_falls_back_to_16x9(service, monkeypatch, tmp_path):
    """已下线的 1x1 假选项留在老配置里：clip.export 不炸，按 16x9 传给导出服务。"""
    pid = _project(service, tmp_path, "e3g")
    _transcript(service, pid)
    service.repo.candidate_insert(
        pid, kind="segment", start_ms=0, end_ms=30_000, score=80, title="章1"
    )
    seen = []
    monkeypatch.setattr(
        service,
        "clip_export_batch",
        lambda **kw: (seen.append(dict(kw)), {"jobs": [{"job_id": "jb_aspect"}]})[1],
    )
    monkeypatch.setattr(
        service.pipelines, "_wait_job", lambda jid: {"id": jid, "status": "succeeded", "result": {}}
    )
    state = service.pipelines._run_project(
        pid,
        [{"module": "clip.export", "params": {"output_mode": "batch", "aspect": "1x1"}}],
        "e3g_mode",
        "",
        return_state=True,
    )
    assert state is not None and state["failed"] == [], state
    assert seen and seen[0]["aspect"] == "16x9", (
        seen,
        state.get("skipped"),
        state.get("notes"),
        state.get("failed"),
    )


def test_e3h_real_download_batch_handler_hands_off_to_the_pipeline(service, monkeypatch, tmp_path):
    """不替换 download.batch：真 batch 步+真 download.item（只假底层 downloader）接续成功。"""
    from video_workbench.core.downloader import DownloadResult
    from video_workbench.workers import download_worker as W

    calls = []

    def fake_download(**kwargs):
        calls.append(kwargs)
        target = Path(kwargs["home"]) / "source.mp4"
        target.write_bytes(b"x" * (W.MIN_REUSE_BYTES + 1))
        return DownloadResult(
            path=target, height=1080, format_id="137+140", quality_requested="1080P"
        )

    handler = W.make_download_handler(
        repo=service.repo, media_root=tmp_path / "media", downloader=fake_download
    )
    monkeypatch.setitem(service.jobs._handlers, "download.item", handler)
    monkeypatch.setitem(service.jobs._handlers, "transcribe", lambda ctx, payload: {"ok": True})
    monkeypatch.setitem(service.jobs._handlers, "model.download", lambda ctx, payload: {"path": ""})
    out = service.dispatch(
        "download.start",
        {
            "url": "BV1xx411c7mD",
            "items": [
                {
                    "bvid": "BV1xx411c7mD",
                    "cid": 1001,
                    "title": "第一讲 · 引论",
                    "part_title": "",
                    "page": 1,
                    "aid": 42,
                }
            ],
            "steps": _steps("transcribe"),
        },
    )
    assert out.get("ok"), out
    pipeline_id = out["data"]["pipeline"]["pipeline_id"]
    _drain(service.pipelines)
    row = _row(service, pipeline_id)
    assert row["status"] == "succeeded", row
    groups = _groups(service, pipeline_id)
    assert _slot(groups, "download.batch", group_key="shared_download")["status"] == "succeeded"
    assert _slot(groups, "transcribe")["status"] == "succeeded"
    assert len(calls) == 1
    assert any(
        group.get("project_id") for group in groups if group.get("group_key") != "shared_download"
    )


# ---------------------------------------------------------------------------
# E4b：直接本地合并发起（source_kind="merge"）的流水线中断后，从失败处续跑
# ---------------------------------------------------------------------------


def test_e4b_merge_initiated_pipeline_resumes_from_merged_project(service, monkeypatch, tmp_path):
    """直接合并本地片段发起的流水线 payload.project_ids 为空，真实项目号只挂在 merged 组。

    重启中断（status=failed, error_code=INTERRUPTED，无单步 failed、剩余步均为 pending）后，
    点「从失败处续跑」必须从 merged 组取回成片项目，继承已成功步，并只跑剩余步骤；
    续跑再次失败时二次续跑也必须畅通。
    """
    merged_id = _project(service, tmp_path, "merged_rec")
    _transcript(service, merged_id)
    calls: list[tuple[str, str]] = []
    fail_split = {"flag": False}

    def _stub_transcribe(ctx, payload):
        calls.append(("transcribe", str(payload.get("project_id") or "")))
        return {"ok": True}

    def _stub_opt(ctx, payload):
        calls.append(("subtitle.optimize", str(payload.get("project_id") or "")))
        return {"ok": True}

    def _stub_split(ctx, payload):
        calls.append(("subtitle.split", str(payload.get("project_id") or "")))
        if fail_split["flag"]:
            raise WBError("CONFLICT", "模拟断句失败")
        return {"ok": True}

    monkeypatch.setattr(service, "_llm_client", lambda task="subtitle": _StubLLM())
    monkeypatch.setattr(service, "subtitle_split_apply", lambda project_id, job_id="": {"ok": True})
    monkeypatch.setitem(service.jobs._handlers, "model.download", lambda ctx, payload: {"path": ""})
    monkeypatch.setitem(service.jobs._handlers, "transcribe", _stub_transcribe)
    monkeypatch.setitem(service.jobs._handlers, "subtitle.optimize", _stub_opt)
    monkeypatch.setitem(service.jobs._handlers, "subtitle.split", _stub_split)

    steps = _steps("merge.run", "transcribe", "subtitle.optimize", "subtitle.split")
    run = service.pipelines.create_pipeline(
        mode_id="record_mode",
        mode_name="录播",
        source_kind="merge",
        title="录播成片",
        steps=steps,
        project_ids=[],
    )
    assert run is not None
    run.merged_project(merged_id, "录播成片")
    run.mark("merged", "transcribe", status="succeeded", progress=1.0, stage="写入字幕")
    run.mark("merged", "subtitle.optimize", status="succeeded", progress=1.0, stage="优化中 55/55")
    run.push(force=True)
    # 模拟进程异常退出：内存 run 消失，父卡由 job_mark_interrupted 标 failed，剩余步仍为 pending。
    service.pipelines._runs.pop(run.pipeline_id, None)
    service.repo.job_update(
        run.pipeline_id,
        status="failed",
        error_code="INTERRUPTED",
        error_message="上次退出时这个任务还没跑完（可以重试）",
        result=run.snapshot(),
    )

    # 第一次续跑：先让 subtitle.split 失败，验证已继承步绝不重跑。
    fail_split["flag"] = True
    resumed1 = service.dispatch("job.retry", {"id": run.pipeline_id})
    assert resumed1.get("ok"), resumed1
    data1 = resumed1["data"]
    assert data1["projects"] == [merged_id], data1
    assert data1["resumed_from"] == run.pipeline_id
    inherited_mods = {(item["project_id"], item["module"]) for item in data1["inherited"]}
    assert (merged_id, "transcribe") in inherited_mods
    assert (merged_id, "subtitle.optimize") in inherited_mods
    _drain(service.pipelines)
    assert calls == [("subtitle.split", merged_id)], calls
    row1 = _row(service, data1["pipeline_id"])
    assert row1["status"] == "failed", row1
    assert (
        _slot(row1["result"]["groups"], "merge.run", group_key="shared_merge")["status"]
        == "succeeded"
    )
    assert (
        _slot(row1["result"]["groups"], "transcribe", group_key="merged")["stage"] == "上次已完成"
    )

    # 第二次续跑（source_kind 已变为 "resume"，project_ids 仍为空）：恢复正常并跑完。
    calls.clear()
    fail_split["flag"] = False
    resumed2 = service.dispatch("job.retry", {"id": data1["pipeline_id"]})
    assert resumed2.get("ok"), resumed2
    data2 = resumed2["data"]
    assert data2["projects"] == [merged_id], data2
    _drain(service.pipelines)
    assert calls == [("subtitle.split", merged_id)], calls
    row2 = _row(service, data2["pipeline_id"])
    assert row2["status"] == "succeeded", row2
    assert (
        _slot(row2["result"]["groups"], "subtitle.split", group_key="merged")["status"]
        == "succeeded"
    )


def test_e4c_merge_initiated_pipeline_resume_rejects_unmerged_or_deleted(service, tmp_path):
    """合并未产出项目报 CONFLICT；成片源被删报 NOT_FOUND；仅 merge.run 无后续步报 CONFLICT。"""
    # 1. 合并未产出项目
    steps = _steps("merge.run", "transcribe")
    unmerged = service.pipelines.create_pipeline(
        mode_id="record_mode",
        source_kind="merge",
        title="未成片",
        steps=steps,
        project_ids=[],
    )
    assert unmerged is not None
    service.pipelines._runs.pop(unmerged.pipeline_id, None)
    service.repo.job_update(unmerged.pipeline_id, status="failed", error_code="INTERRUPTED")
    err1 = service.dispatch("job.retry", {"id": unmerged.pipeline_id})
    assert not err1.get("ok"), err1
    assert err1["error"]["code"] == "CONFLICT", err1
    assert "合并还没产出成片项目" in err1["error"]["message"]

    # 2. 成片项目/源视频已被删除
    deleted_run = service.pipelines.create_pipeline(
        mode_id="record_mode",
        source_kind="merge",
        title="已删成片",
        steps=steps,
        project_ids=[],
    )
    assert deleted_run is not None
    deleted_run.merged_project("pj_deleted_merged", "已删成片")
    deleted_run.push(force=True)
    service.pipelines._runs.pop(deleted_run.pipeline_id, None)
    service.repo.job_update(deleted_run.pipeline_id, status="failed", error_code="INTERRUPTED")
    err2 = service.dispatch("job.retry", {"id": deleted_run.pipeline_id})
    assert not err2.get("ok"), err2
    assert err2["error"]["code"] == "NOT_FOUND", err2

    # 3. 仅有 merge.run 且已成，无后续步骤可续跑
    merged_id = _project(service, tmp_path, "merge_only")
    only_merge = service.pipelines.create_pipeline(
        mode_id="merge_only",
        source_kind="merge",
        title="仅合并",
        steps=_steps("merge.run"),
        project_ids=[],
    )
    assert only_merge is not None
    only_merge.merged_project(merged_id, "仅合并")
    only_merge.push(force=True)
    service.pipelines._runs.pop(only_merge.pipeline_id, None)
    service.repo.job_update(only_merge.pipeline_id, status="failed", error_code="INTERRUPTED")
    err3 = service.dispatch("job.retry", {"id": only_merge.pipeline_id})
    assert not err3.get("ok"), err3
    assert err3["error"]["code"] == "CONFLICT", err3
