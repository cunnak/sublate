"""字幕优化 RPC 的装配测试（P2-04）。

验三件事，都是"界面能不能信"的前提：

1. 没配模型时不建任务、不写库，错误码是 ``LLM_NOT_CONFIGURED``；
2. ``subtitle.optimize`` 只产 diff，**不动数据库**；
3. ``apply`` 落三处 + 存快照，``rollback`` 能原样退回去。
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from video_workbench.core.subtitles import normalize
from video_workbench.infra.llm import ChatError


class StubClient:
    def __init__(self, replies, model="stub-model"):
        self.replies = list(replies)
        self.model = model
        self.base_url = "http://stub.local/v1"
        self.calls = []

    @property
    def configured(self):
        return True

    def require(self):
        return None

    def chat(self, messages, **kwargs):
        self.calls.append(messages)
        # 共享专名抽取会先发一次「术语抽取规则」请求；它不占优化批次要用的回复。
        if any("术语抽取规则" in str(m.get("content") or "") for m in messages):
            return "{}"
        item = self.replies.pop(0) if self.replies else "[]"
        if isinstance(item, Exception):
            raise item
        return item


class FakeCtx:
    """只实现 handler 真正用到的那几个方法。"""

    def __init__(self):
        self.logs: list[str] = []
        self.steps: list[tuple[float | None, str | None]] = []
        self.cancelled = False

    def progress(self, value=None, stage=None, speed=None, eta=None):
        self.steps.append((value, stage))

    def log(self, line):
        self.logs.append(line)

    def should_cancel(self):
        return self.cancelled

    def check_cancel(self):
        if self.cancelled:
            raise RuntimeError("canceled")


def rpc(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert out.get("ok") is True, out
    return out["data"]


def err(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert out.get("ok") is False, out
    return out["error"]


def configure(service, monkeypatch, client):
    service.cfg.override_llm(base_url=client.base_url, api_key="sk-test", model="stub-model")
    service.cfg.llm.model = client.model
    monkeypatch.setattr(service, "_llm_client", lambda task="subtitle": client)
    return client


def make_project(service, tmp_path: Path, *, texts=None) -> dict:
    root = tmp_path / "media" / "UP" / "标题"
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(
        title="标题", up_name="UP", root_dir=str(root), stage="transcribed"
    )
    items = normalize(
        [
            {"start_ms": i * 1000, "end_ms": i * 1000 + 900, "text": t}
            for i, t in enumerate(texts or ["嗯那个今天讲三件事", "然后然后第一件事", "第二件事"])
        ]
    )
    (root / "transcript.json").write_text(
        json.dumps({"segments": items, "language": "zh", "model": "tiny"}, ensure_ascii=False),
        encoding="utf-8",
    )
    service.repo.transcript_upsert(
        project["id"],
        segments=items,
        language="zh",
        model="tiny",
        srt_path=str(root / "transcript.srt"),
    )
    return project


def stored_texts(service, project_id) -> list[str]:
    row = service.repo.transcript_get(project_id) or {}
    return [s["text"] for s in normalize(row.get("segments") or [])]


# ---------------------------------------------------------------- 未配置


def test_llm_test_without_config_reports_not_configured(service):
    service.cfg.llm.base_url = ""
    service.cfg.llm.api_key = ""
    service.cfg.llm.model = ""
    error = err(service, "llm.test")
    assert error["code"] == "LLM_NOT_CONFIGURED"


def test_optimize_without_config_does_not_create_job(service, tmp_path, monkeypatch):
    project = make_project(service, tmp_path)
    service.cfg.llm.base_url = ""
    service.cfg.llm.api_key = ""
    service.cfg.llm.model = ""
    submitted = []
    monkeypatch.setattr(service.jobs, "submit", lambda *a, **k: submitted.append(a) or {"id": "x"})
    error = err(service, "subtitle.optimize", {"project_id": project["id"]})
    assert error["code"] == "LLM_NOT_CONFIGURED"
    assert submitted == []


def test_optimize_unknown_project_is_not_found(service, monkeypatch):
    configure(service, monkeypatch, StubClient([]))
    assert err(service, "subtitle.optimize", {"project_id": "pj_nope"})["code"] == "NOT_FOUND"


def test_optimize_project_without_transcript_is_not_found(service, tmp_path, monkeypatch):
    configure(service, monkeypatch, StubClient([]))
    project = service.repo.project_create(
        title="空", root_dir=str(tmp_path / "none"), stage="downloaded"
    )
    assert err(service, "subtitle.optimize", {"project_id": project["id"]})["code"] == "NOT_FOUND"


# ---------------------------------------------------------------- 接线


def test_llm_test_returns_latency_and_model(service, monkeypatch):
    client = configure(service, monkeypatch, StubClient(["OK"]))
    data = rpc(service, "llm.test")
    assert data["ok"] is True
    assert data["model"] == "stub-model"
    assert data["reply"] == "OK"
    assert len(client.calls) == 1
    assert isinstance(data["latency_ms"], int)


def test_llm_test_maps_chat_error(service, monkeypatch):
    configure(service, monkeypatch, StubClient([ChatError("LLM_ERROR", "连不上")]))
    error = err(service, "llm.test")
    assert error["code"] == "LLM_ERROR"


def test_optimize_submits_job_with_clamped_batch_size(service, tmp_path, monkeypatch):
    project = make_project(service, tmp_path)
    configure(service, monkeypatch, StubClient([]))
    seen = []

    def fake_submit(job_type, project_id=None, payload=None, **kwargs):
        seen.append((job_type, project_id, payload or {}))
        return {"id": "job_x", "type": job_type, "status": "queued"}

    monkeypatch.setattr(service.jobs, "submit", fake_submit)
    data = rpc(service, "subtitle.optimize", {"project_id": project["id"], "batch_size": 999})
    assert data["segments"] == 3 and data["model"] == "stub-model"
    job_type, project_id, payload = seen[0]
    assert job_type == "subtitle.optimize" and project_id == project["id"]
    # 80 是上限：一次要太多行，模型会开始糊弄
    assert payload["batch_size"] == 80


def test_optimize_can_target_subset(service, tmp_path, monkeypatch):
    project = make_project(service, tmp_path)
    configure(service, monkeypatch, StubClient([]))
    monkeypatch.setattr(service.jobs, "submit", lambda *a, **k: {"id": "job_x"})
    data = rpc(service, "subtitle.optimize", {"project_id": project["id"], "segment_ids": ["s2"]})
    assert data["segments"] == 1


# ---------------------------------------------------------------- handler


def test_handler_returns_changes_and_leaves_db_untouched(service, tmp_path, monkeypatch):
    project = make_project(service, tmp_path)
    before = stored_texts(service, project["id"])
    client = configure(
        service,
        monkeypatch,
        StubClient(
            [
                json.dumps(
                    [
                        {"id": "s1", "text": "今天讲三件事。"},
                        {"id": "s2", "text": "第一件事。"},
                        {"id": "s3", "text": "第二件事。"},
                    ]
                ),
            ]
        ),
    )
    ctx = FakeCtx()
    result = service._optimize_job(ctx, {"project_id": project["id"], "batch_size": 30})
    assert result["changed"] == 3
    assert [c["id"] for c in result["changes"]] == ["s1", "s2", "s3"]
    assert result["failed"] == []
    assert ctx.steps and ctx.steps[-1][0] == 1.0
    # 关键断言：优化只是"看一眼"，没写库
    assert stored_texts(service, project["id"]) == before
    assert client.calls


def test_handler_reports_partial_failure_but_keeps_good_batches(service, tmp_path, monkeypatch):
    project = make_project(service, tmp_path)
    configure(
        service,
        monkeypatch,
        StubClient(
            [
                json.dumps([{"id": "s1", "text": "今天讲三件事。"}]),
                ChatError("LLM_ERROR", "超时"),
                ChatError("LLM_ERROR", "超时"),
            ]
        ),
    )
    ctx = FakeCtx()
    result = service._optimize_job(ctx, {"project_id": project["id"], "batch_size": 1})
    assert result["changed"] == 1
    assert len(result["failed"]) == 2
    assert any("2 批失败" in line for line in ctx.logs)


def test_handler_raises_when_every_batch_failed(service, tmp_path, monkeypatch):
    project = make_project(service, tmp_path)
    configure(service, monkeypatch, StubClient([ChatError("LLM_ERROR", "全挂")] * 3))
    with pytest.raises(Exception) as info:
        service._optimize_job(FakeCtx(), {"project_id": project["id"], "batch_size": 30})
    assert getattr(info.value, "code", "") == "LLM_ERROR"


# ---------------------------------------------------------------- 应用与回滚


def test_apply_writes_three_places_and_snapshot(service, tmp_path, monkeypatch):
    project = make_project(service, tmp_path)
    configure(service, monkeypatch, StubClient([]))
    changes = [
        {"id": "s1", "before": "嗯那个今天讲三件事", "after": "今天讲三件事。", "kind": "text"}
    ]
    data = rpc(
        service, "subtitle.optimize.apply", {"project_id": project["id"], "changes": changes}
    )
    assert data["applied"] == 1
    assert data["segments"][0]["text"] == "今天讲三件事。"
    root = Path(project["root_dir"])
    assert (root / "transcript.prev.json").is_file()
    assert "今天讲三件事。" in (root / "transcript.srt").read_text(encoding="utf-8")
    assert "今天讲三件事。" in (root / "transcript.json").read_text(encoding="utf-8")
    assert stored_texts(service, project["id"])[0] == "今天讲三件事。"


def test_apply_respects_accepted_subset(service, tmp_path, monkeypatch):
    project = make_project(service, tmp_path)
    configure(service, monkeypatch, StubClient([]))
    changes = [
        {"id": "s1", "before": "嗯那个今天讲三件事", "after": "今天讲三件事。", "kind": "text"},
        {"id": "s2", "before": "然后然后第一件事", "after": "第一件事。", "kind": "text"},
    ]
    data = rpc(
        service,
        "subtitle.optimize.apply",
        {"project_id": project["id"], "changes": changes, "accepted_ids": ["s1"]},
    )
    assert data["segments"][0]["text"] == "今天讲三件事。"
    assert data["segments"][1]["text"] == "然后然后第一件事"


def test_apply_without_changes_reports_zero_and_no_snapshot(service, tmp_path, monkeypatch):
    project = make_project(service, tmp_path)
    configure(service, monkeypatch, StubClient([]))
    data = rpc(service, "subtitle.optimize.apply", {"project_id": project["id"], "changes": []})
    assert data["applied"] == 0
    assert data["snapshot"] == ""
    assert not (Path(project["root_dir"]) / "transcript.prev.json").is_file()


def test_rollback_restores_previous_segments(service, tmp_path, monkeypatch):
    project = make_project(service, tmp_path)
    configure(service, monkeypatch, StubClient([]))
    original = stored_texts(service, project["id"])
    rpc(
        service,
        "subtitle.optimize.apply",
        {
            "project_id": project["id"],
            "changes": [{"id": "s1", "before": original[0], "after": "改过的。", "kind": "text"}],
        },
    )
    assert stored_texts(service, project["id"])[0] == "改过的。"
    data = rpc(service, "subtitle.rollback", {"id": project["id"]})
    assert [s["text"] for s in data["segments"]] == original
    assert stored_texts(service, project["id"]) == original
    assert data["restored_at"]


def test_rollback_without_snapshot_is_not_found(service, tmp_path):
    project = make_project(service, tmp_path)
    assert err(service, "subtitle.rollback", {"id": project["id"]})["code"] == "NOT_FOUND"


def test_rollback_rejects_empty_snapshot(service, tmp_path):
    project = make_project(service, tmp_path)
    (Path(project["root_dir"]) / "transcript.prev.json").write_text(
        json.dumps({"segments": []}), encoding="utf-8"
    )
    assert err(service, "subtitle.rollback", {"id": project["id"]})["code"] == "CONFLICT"


# ---------------------------------------------------------------- 恢复摘要 / 忽略 / 自动应用


def _seed_succeeded_optimize_job(
    service,
    project_id: str,
    *,
    job_id: str = "job_opt_seed",
    changes: list[dict] | None = None,
    failed: list[dict] | None = None,
    model: str = "stub-model",
):
    service.repo.job_create(job_id, "subtitle.optimize", project_id, {"project_id": project_id})
    if changes is None:
        changes = [
            {"id": "s1", "before": "嗯那个今天讲三件事", "after": "今天讲三件事。", "kind": "text"},
            {"id": "s2", "before": "然后然后第一件事", "after": "", "kind": "merge"},
        ]
    service.repo.job_update(
        job_id,
        status="succeeded",
        progress=1.0,
        finished_at="2026-11-26T10:00:00+00:00",
        result={
            "changes": changes,
            "failed": failed or [],
            "batches": 1,
            "segments": 3,
            "model": model,
            "changed": len(changes),
        },
    )
    return job_id


def test_subtitle_get_exposes_pending_optimize_summary(service, tmp_path):
    project = make_project(service, tmp_path)
    job_id = _seed_succeeded_optimize_job(
        service,
        project["id"],
        failed=[{"ids": ["s3"], "code": "LLM_ERROR", "message": "超时"}],
    )
    data = rpc(service, "subtitle.get", {"project_id": project["id"]})
    pending = data["pending_optimize"]
    assert pending is not None
    assert pending["job_id"] == job_id
    assert pending["model"] == "stub-model"
    assert pending["changed"] == 2
    assert pending["applicable"] == 2
    assert pending["stale"] == 0
    assert pending["failed_count"] == 1
    assert "changes" not in pending


def test_apply_by_job_id_counts_merges_and_clears_pending(service, tmp_path):
    project = make_project(service, tmp_path)
    job_id = _seed_succeeded_optimize_job(service, project["id"])
    data = rpc(
        service,
        "subtitle.optimize.apply",
        {"project_id": project["id"], "job_id": job_id},
    )
    assert data["applied"] == 2
    assert data["skipped_stale"] == 0
    assert data["job_id"] == job_id
    assert [s["text"] for s in data["segments"]] == ["今天讲三件事。", "第二件事"]
    assert stored_texts(service, project["id"]) == ["今天讲三件事。", "第二件事"]
    root = Path(project["root_dir"])
    assert (root / "transcript.prev.json").is_file()
    assert "今天讲三件事。" in (root / "transcript.srt").read_text(encoding="utf-8")

    after_get = rpc(service, "subtitle.get", {"project_id": project["id"]})
    assert after_get["pending_optimize"] is None


def test_apply_skip_stale_filters_manually_edited_segments(service, tmp_path):
    project = make_project(service, tmp_path)
    job_id = _seed_succeeded_optimize_job(service, project["id"])
    # 用户在优化任务跑完后手动改了 s1
    rpc(
        service,
        "subtitle.op",
        {"project_id": project["id"], "op": "update", "segment_id": "s1", "text": "人工改过"},
    )
    mid_get = rpc(service, "subtitle.get", {"project_id": project["id"]})
    assert mid_get["pending_optimize"]["applicable"] == 1
    assert mid_get["pending_optimize"]["stale"] == 1

    data = rpc(
        service,
        "subtitle.optimize.apply",
        {"project_id": project["id"], "job_id": job_id, "skip_stale": True},
    )
    assert data["skipped_stale"] == 1
    assert data["applied"] == 1
    assert [s["text"] for s in data["segments"]] == ["人工改过", "第二件事"]
    assert rpc(service, "subtitle.get", {"project_id": project["id"]})["pending_optimize"] is None


def test_dismiss_clears_pending_optimize_and_validates_owner(service, tmp_path):
    project = make_project(service, tmp_path)
    other = make_project(service, tmp_path, texts=["另一段"])
    job_id = _seed_succeeded_optimize_job(service, project["id"])

    assert (
        err(service, "subtitle.optimize.dismiss", {"project_id": project["id"], "job_id": "nope"})[
            "code"
        ]
        == "NOT_FOUND"
    )
    assert (
        err(
            service,
            "subtitle.optimize.dismiss",
            {"project_id": other["id"], "job_id": job_id},
        )["code"]
        == "VALIDATION"
    )

    res = rpc(
        service,
        "subtitle.optimize.dismiss",
        {"project_id": project["id"], "job_id": job_id},
    )
    assert res["job_id"] == job_id and res["dismissed_at"]
    assert rpc(service, "subtitle.get", {"project_id": project["id"]})["pending_optimize"] is None


def test_auto_apply_switch_applies_in_job_and_supports_rollback(service, tmp_path, monkeypatch):
    project = make_project(service, tmp_path)
    original = stored_texts(service, project["id"])
    service.cfg.apply({"subtitle": {"optimize_auto_apply": True}})
    configure(
        service,
        monkeypatch,
        StubClient(
            [
                json.dumps(
                    [
                        {"id": "s1", "text": "今天讲三件事。"},
                        {"id": "s2", "text": "第一件事。"},
                        {"id": "s3", "text": "第二件事。"},
                    ]
                )
            ]
        ),
    )
    submitted: list[tuple[str, str | None, dict]] = []

    def fake_submit(job_type, project_id=None, payload=None, **kwargs):
        submitted.append((job_type, project_id, payload or {}))
        return {"id": "job_auto_1", "type": job_type, "status": "queued"}

    monkeypatch.setattr(service.jobs, "submit", fake_submit)
    rpc(service, "subtitle.optimize", {"project_id": project["id"]})
    assert submitted[0][2]["auto_apply"] is True

    result = service._optimize_job(FakeCtx(), submitted[0][2])
    assert result["auto_applied"] is True
    assert result["applied"] == 3
    assert result["applied_at"]
    assert (Path(project["root_dir"]) / "transcript.prev.json").is_file()
    assert stored_texts(service, project["id"]) == ["今天讲三件事。", "第一件事。", "第二件事。"]

    # 即使将 job 结果落库后，subtitle.get 也不应再当成 pending_optimize 弹出
    service.repo.job_create("job_auto_1", "subtitle.optimize", project["id"], submitted[0][2])
    service.repo.job_update("job_auto_1", status="succeeded", progress=1.0, result=result)
    assert rpc(service, "subtitle.get", {"project_id": project["id"]})["pending_optimize"] is None

    # 仍可随时通过回滚恢复原文
    rolled = rpc(service, "subtitle.rollback", {"id": project["id"]})
    assert [s["text"] for s in rolled["segments"]] == original


def test_subtitle_get_hides_pending_optimize_when_already_applied_externally(service, tmp_path):
    project = make_project(service, tmp_path, texts=["今天讲三件事。", "第一件事。", "第二件事"])
    _seed_succeeded_optimize_job(
        service,
        project["id"],
        changes=[
            {"id": "s1", "before": "嗯那个今天讲三件事", "after": "今天讲三件事。", "kind": "text"},
            {"id": "s2", "before": "然后然后第一件事", "after": "第一件事。", "kind": "text"},
        ],
    )
    data = rpc(service, "subtitle.get", {"project_id": project["id"]})
    assert data["pending_optimize"] is None


def test_retry_job_merges_new_changes_back_into_the_original_job(service, tmp_path, monkeypatch):
    """失败批重试成功后，新改动要并回原任务，别让用户对着两个任务各点一次应用。"""
    project = make_project(service, tmp_path)
    seed_id = _seed_succeeded_optimize_job(
        service,
        project["id"],
        changes=[
            {
                "id": "s1",
                "before": "嗯那个今天讲三件事",
                "after": "今天讲三件事。",
                "kind": "text",
            }
        ],
        failed=[{"ids": ["s2"], "code": "LLM_ERROR", "message": "超时"}],
    )
    configure(
        service,
        monkeypatch,
        StubClient([json.dumps([{"id": "s2", "text": "然后第一件事。"}])]),
    )

    result = service._optimize_job(
        FakeCtx(),
        {"project_id": project["id"], "retry_job_id": seed_id, "retry_ids": ["s2"]},
    )

    assert result["merged_into"] == seed_id
    assert [c["id"] for c in result["changes"]] == ["s2"]
    prev = service.repo.job_get(seed_id)
    merged = prev["result"]["changes"]
    assert [c["id"] for c in merged] == ["s1", "s2"]
    assert merged[0]["after"] == "今天讲三件事。"
    assert prev["result"]["changed"] == 2
    assert prev["result"]["failed"] == []
    assert prev["result"]["retry_count"] == 1
    assert prev["result"]["retried_at"]
    # 落库的仍是原任务；重试那一次不产生第二条待应用记录
    assert stored_texts(service, project["id"]) == [
        "嗯那个今天讲三件事",
        "然后然后第一件事",
        "第二件事",
    ]


# ------------------------------------------------ 阶段 2B 回归（D1 / D6 / 摘要指向）


def test_cloud_high_and_local_tiers_reach_the_optimize_executor(service, tmp_path, monkeypatch):
    """云档 25/12、本地 15/1 必须一路走到 subtitle_llm.optimize 的实参（D1/D5）。"""
    from video_workbench.config import find_provider

    project = make_project(service, tmp_path)
    configure(service, monkeypatch, StubClient([]))
    seen: dict = {}
    monkeypatch.setattr(
        service.jobs,
        "submit",
        lambda t, p=None, payload=None, **k: seen.update(payload or {}) or {"id": "j"},
    )
    monkeypatch.setattr(
        service, "_subtitle_reference", lambda *a, **k: ("", service.subtitle_cache)
    )
    calls: list = []
    # subtitle_llm 是模块（service.py 里 from ... import subtitle_llm），不是服务属性：
    # 打在模块属性上，_optimize_job 里的 subtitle_llm.optimize(...) 才会走到这里。
    monkeypatch.setattr(
        "video_workbench.core.subtitle_llm.optimize",
        lambda items, client, **kw: (
            calls.append(kw)
            or {"changes": [], "failed": [], "batches": 1, "segments": len(items), "changed": 0}
        ),
    )
    card = find_provider(service.cfg.llm, service.cfg.llm.active_provider)

    card.profile = "cloud_high"
    rpc(service, "subtitle.optimize", {"project_id": project["id"]})
    service._optimize_job(FakeCtx(), dict(seen))
    assert calls[-1]["batch_size"] == 25
    assert calls[-1]["concurrency"] == 12

    seen.clear()
    card.profile = "local"
    rpc(service, "subtitle.optimize", {"project_id": project["id"]})
    service._optimize_job(FakeCtx(), dict(seen))
    assert calls[-1]["batch_size"] == 15
    assert calls[-1]["concurrency"] == 1


def test_llm_test_warns_when_thinking_is_off_but_tokens_are_spent(service, tmp_path, monkeypatch):
    """要求关思考却仍在思考：正文回了 OK 也必须有告警（D6）。"""
    client = configure(service, monkeypatch, StubClient(["OK"]))
    client.thinking_protocol = "off"
    client.reasoning_tokens = 128

    data = rpc(service, "llm.test")

    assert data["ok"] is True
    assert data["reply"] == "OK"
    assert data["warning"].strip()


def test_pending_optimize_skips_the_retry_child_and_points_at_the_original(
    service, tmp_path, monkeypatch
):
    """重试子任务的 result 带 merged_into，摘要要指向原任务（缺陷 6）。"""
    project = make_project(service, tmp_path)
    seed_id = _seed_succeeded_optimize_job(service, project["id"])
    child_id = "job_opt_retry_child"
    service.repo.job_create(
        child_id, "subtitle.optimize", project["id"], {"project_id": project["id"]}
    )
    service.repo.job_update(
        child_id,
        status="succeeded",
        progress=1.0,
        result={"changes": [], "merged_into": seed_id, "changed": 0},
    )
    child = service.repo.job_get(child_id)
    seed = service.repo.job_get(seed_id)
    assert child["result"]["merged_into"] == seed_id

    # 排序交给 job_list 决定，这里把「子任务排在最前」钉死，跳过逻辑才有东西可跳
    monkeypatch.setattr(service.repo, "job_list", lambda *a, **k: [child, seed])
    row = service.repo.transcript_get(project["id"])
    segments = normalize(row["segments"])
    pending = service._pending_optimize_summary(project["id"], segments)

    assert pending["job_id"] == seed_id
    assert pending["changed"] == 2
