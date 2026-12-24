"""自定义处理模式：模块目录、步骤校验、持久化与流水线编排。

这里压两件事：模块依赖不能靠前端记住（后端必须自己校验并补前置），
以及「保存了模式」必须真能在下一次任务里原样读回来。错误只看信封，不抓异常。
"""

from __future__ import annotations

import json
import threading
import time
from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core import clipper, task_modes


def call(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert out.get("ok"), out
    return out["data"]


def err(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert not out.get("ok"), out
    return out["error"]


def _saved_config(cfg_path):
    """读单文件 workbench.json 的落盘内容（D2.1 唯一配置真源）。"""
    return json.loads(Path(cfg_path).read_text(encoding="utf-8"))


def _project(service, with_transcript=True):
    row = service.repo.project_create(
        title="模式用例",
        source_kind="local",
        root_dir=str(Path(service.cfg.media_root) / "modecase"),
    )
    if with_transcript:
        service.repo.transcript_upsert(
            row["id"],
            language="zh",
            model="stub",
            segments=[{"id": "s1", "start_ms": 0, "end_ms": 20_000, "text": "第一句"}],
        )
    return row


def wait_job(service, job_id, timeout=8.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = service.jobs.get(job_id)
        if job and job["status"] in ("succeeded", "failed", "canceled"):
            return job
        time.sleep(0.02)
    raise AssertionError(f"任务没在 {timeout}s 内结束：{service.jobs.get(job_id)}")


class StubClient:
    def __init__(self, reply):
        self.reply = reply
        self.model = "stub"
        self.calls = 0

    def chat(self, _messages, **_kwargs):
        self.calls += 1
        return self.reply


def _good_reply():
    return json.dumps(
        {
            "candidates": [
                {
                    "kind": "highlight",
                    "start_hint_ms": 0,
                    "end_hint_ms": 18_000,
                    "title": "第一段",
                    "reason": "开门见山",
                    "quote": "第一句",
                    "score": 80,
                }
            ]
        },
        ensure_ascii=False,
    )


def _steps(*modules):
    return [{"module": name} for name in modules]


def _save(service, name, modules):
    return call(service, "task_mode.save", {"name": name, "steps": _steps(*modules)})


# ---------------------------------------------------------------------------
# 1. 模块目录与步骤校验（纯函数，不装配服务）
# ---------------------------------------------------------------------------


def test_builtin_modes_are_the_five_documented_ones():
    ids = [mode["id"] for mode in task_modes.BUILTIN_TASK_MODES]
    names = [mode["name"] for mode in task_modes.BUILTIN_TASK_MODES]
    assert ids == [
        "download_only",
        "transcribe_summary",
        "refine_sub_summary",
        "summary_clips",
        "merge_full",
        "longform_to_nle",
        "bilingual_hardsub",
        "knowledge_obsidian",
    ]
    assert names == [
        "仅下载 / 导入",
        "转录与总结",
        "精修字幕与总结",
        "总结与切片候选",
        "合并片段并全套处理",
        "长录播分章进剪映",
        "外语双语硬字幕出片",
        "知识视频出笔记包",
    ]
    assert all(mode["builtin"] is True for mode in task_modes.BUILTIN_TASK_MODES)
    assert task_modes.DEFAULT_TASK_MODE_ID == "transcribe_summary"


def test_module_catalog_is_ordered_and_marks_manual_modules():
    view = task_modes.modules_view()
    assert len(view) == 22
    assert [item["module"] for item in view] == list(task_modes.MODULE_ORDER)
    groups = task_modes.groups_view()
    assert [g["key"] for g in groups] == ["intake", "subtitle", "summary", "clip"]
    merge = task_modes.MODULE_SPECS["merge.run"]
    assert merge["manual"] is True
    assert merge["requires"] == []
    assert task_modes.MODULE_SPECS["clip.review"]["manual"] is True
    assert task_modes.MODULE_SPECS["clip.analyze"]["requires"] == ["transcribe"]


def test_module_label_and_default_params():
    assert task_modes.module_label("transcribe") == "语音转录"
    assert task_modes.default_params("transcribe") == {"engine": "", "language": ""}
    assert task_modes.default_params("merge.run") == {"mode": "auto"}
    assert task_modes.default_params("subtitle.translate") == {"target": "", "mode": "standard"}
    with pytest.raises(WBError) as info:
        task_modes.default_params("nope")
    assert info.value.code == "VALIDATION"
    assert "未知模块" in info.value.message


def test_normalize_steps_fills_module_and_default_params():
    steps = task_modes.normalize_steps(
        [{"module": "merge.run"}, {"module": "clip.analyze", "params": {"count": 3}}]
    )
    assert steps == [
        {"module": "merge.run", "params": {"mode": "auto"}},
        {
            "module": "clip.analyze",
            "params": {
                "stage": "full",
                "chapter_granularity": "",
                "mode": "",
                "kinds": "all",
                "count": 3,
                "refine": "",
            },
        },
    ]


@pytest.mark.parametrize(
    ("raw", "message"),
    [
        ("merge.run", "处理步骤必须是数组"),
        ([{"module": ""}], "处理步骤里有空模块"),
        ([{"module": "nope"}], "未知模块「nope」"),
        ([42], "处理步骤的每一项必须是模块名或对象"),
    ],
)
def test_normalize_steps_rejects_bad_input(raw, message):
    with pytest.raises(WBError) as info:
        task_modes.normalize_steps(raw)
    assert info.value.code == "VALIDATION"
    assert message in info.value.message


def test_validate_steps_requires_prerequisites_in_order():
    task_modes.validate_steps(_steps("transcribe", "summary.run", "clip.analyze"))
    with pytest.raises(WBError) as info:
        task_modes.validate_steps(_steps("summary.run", "transcribe"))
    assert info.value.message == "「内容总结」需要先执行「语音转录」（且排在它前面）"
    with pytest.raises(WBError) as info2:
        task_modes.validate_steps(_steps("clip.analyze", "transcribe", "summary.run"))
    assert "「AI 章节 / 切片分析」需要先执行「语音转录」" in info2.value.message


def test_validate_steps_rejects_duplicate_module():
    with pytest.raises(WBError) as info:
        task_modes.validate_steps(_steps("transcribe", "transcribe"))
    assert info.value.message == "模块「语音转录」不能重复"


def test_merge_step_resets_the_done_set():
    # 合并之后是新视频，合并前的转录对后面的总结不算数。
    task_modes.validate_steps(_steps("merge.run", "transcribe", "summary.run"))
    with pytest.raises(WBError):
        task_modes.validate_steps(_steps("transcribe", "merge.run", "summary.run"))


def test_ensure_prerequisites_adds_missing_modules_in_order():
    out = task_modes.ensure_prerequisites(_steps("merge.run"), "clip.analyze")
    assert [item["module"] for item in out["steps"]] == [
        "merge.run",
        "transcribe",
        "clip.analyze",
    ]
    assert out["auto_added"] == ["transcribe"]

    out_pub = task_modes.ensure_prerequisites(_steps("merge.run"), "publish.note")
    assert [item["module"] for item in out_pub["steps"]] == [
        "merge.run",
        "transcribe",
        "summary.run",
        "publish.note",
    ]
    assert out_pub["auto_added"] == ["transcribe", "summary.run"]


def test_ensure_prerequisites_appends_new_module_last():
    out = task_modes.ensure_prerequisites(_steps("merge.run", "transcribe"), "summary.run")
    assert [item["module"] for item in out["steps"]] == [
        "merge.run",
        "transcribe",
        "summary.run",
    ]
    assert out["auto_added"] == []


def test_ensure_prerequisites_is_noop_when_present():
    steps = _steps("transcribe", "summary.run")
    out = task_modes.ensure_prerequisites(steps, "summary.run")
    assert [step["module"] for step in out["steps"]] == [step["module"] for step in steps]
    assert out["auto_added"] == []


def test_ensure_prerequisites_rejects_unknown_module():
    with pytest.raises(WBError) as info:
        task_modes.ensure_prerequisites([], "nope")
    assert info.value.code == "VALIDATION"
    assert info.value.message == "未知模块「nope」"


@pytest.mark.parametrize(
    ("modes", "message"),
    [
        ("x", "task_modes 必须是数组"),
        (["x"], "task_modes 的每一项必须是对象"),
        ([{"id": "bad", "name": "x", "steps": []}], "自定义模式 id 不合法：bad"),
        ([{"id": "tm_1", "name": "", "steps": []}], "自定义模式必须有名称"),
        (
            [
                {"id": "tm_1", "name": "x", "steps": []},
                {"id": "tm_1", "name": "y", "steps": []},
            ],
            "自定义模式 id 重复：tm_1",
        ),
        (
            [
                {"id": "tm_1", "name": "x", "steps": []},
                {"id": "tm_2", "name": "x", "steps": []},
            ],
            "自定义模式名称重复：x",
        ),
        (
            [{"id": "tm_1", "name": "x", "steps": [{"module": "summary.run"}]}],
            "自定义模式「x」：「内容总结」需要先执行「语音转录」（且排在它前面）",
        ),
    ],
)
def test_validate_config_modes_error_paths(modes, message):
    with pytest.raises(WBError) as info:
        task_modes.validate_config_modes(modes)
    assert info.value.code == "VALIDATION"
    assert info.value.message == message


def test_validate_config_modes_accepts_none_and_valid_list():
    task_modes.validate_config_modes(None)
    task_modes.validate_config_modes(
        [{"id": "tm_1", "name": "x", "steps": [{"module": "transcribe"}]}]
    )


# ---------------------------------------------------------------------------
# 2. 服务端：模式列表 / 保存 / 选择 / 删除，以及 workbench.json 落盘
# ---------------------------------------------------------------------------


def test_task_mode_list_returns_builtins_and_module_catalog(service):
    data = call(service, "task_mode.list")
    assert [mode["id"] for mode in data["modes"]] == [
        "download_only",
        "transcribe_summary",
        "refine_sub_summary",
        "summary_clips",
        "merge_full",
        "longform_to_nle",
        "bilingual_hardsub",
        "knowledge_obsidian",
    ]
    assert data["active_id"] == "transcribe_summary"
    assert [item["module"] for item in data["modules"]] == list(task_modes.MODULE_ORDER)
    assert [g["key"] for g in data["groups"]] == ["intake", "subtitle", "summary", "clip"]
    assert data["roles"]
    assert isinstance(data["styles"], list)
    assert isinstance(data["models"], list)
    assert [e["id"] for e in data["engines"]] == ["auto", "whisper", "parakeet", "qwen3-asr"]


def test_task_mode_save_creates_custom_mode_and_persists(service, cfg_path):
    data = _save(service, "我的流程", ["transcribe", "summary.run"])
    custom = data["mode"]
    assert custom["id"].startswith("tm_")
    assert custom["name"] == "我的流程"
    assert data["active_id"] == custom["id"]
    saved = next(mode for mode in data["modes"] if mode["id"] == custom["id"])
    assert saved["builtin"] is False
    assert [step["module"] for step in saved["steps"]] == ["transcribe", "summary.run"]

    saved_json = _saved_config(cfg_path)
    assert saved_json["app"]["active_task_mode"] == custom["id"]
    assert [item["name"] for item in saved_json["app"]["task_modes"]] == ["我的流程"]
    # D2.1 单文件：自定义模式直接落在 workbench.json 里，不再有第二份 sidecar。
    assert Path(cfg_path).name == "workbench.json"
    assert not Path(cfg_path).with_name("workbench.llm.json").exists()


def test_task_mode_save_gives_duplicate_names_a_serial(service):
    first = _save(service, "我的流程", ["transcribe"])["mode"]
    second = _save(service, "我的流程", ["transcribe"])["mode"]
    assert first["name"] == "我的流程"
    assert second["name"] == "我的流程 2"
    assert second["id"] != first["id"]


def test_task_mode_save_uses_module_labels_for_an_empty_name(service):
    mode = _save(service, "   ", ["transcribe", "summary.run"])["mode"]
    assert mode["name"] == "语音转录 + 内容总结"


def test_task_mode_save_refuses_to_overwrite_a_builtin(service):
    error = err(
        service,
        "task_mode.save",
        {"id": "transcribe_summary", "name": "x", "steps": _steps("transcribe")},
    )
    assert error["code"] == "CONFLICT"
    assert "内置处理模式不可直接覆盖" in error["message"]


def test_task_mode_save_requires_at_least_one_module(service):
    error = err(service, "task_mode.save", {"name": "空流程", "steps": []})
    assert error["code"] == "VALIDATION"
    assert error["message"] == "处理模式至少要有一个模块"


def test_task_mode_save_overwrites_an_existing_custom_mode_in_place(service):
    first = _save(service, "我的流程", ["transcribe"])["mode"]
    second = call(
        service,
        "task_mode.save",
        {"id": first["id"], "name": "我的流程", "steps": _steps("transcribe", "summary.run")},
    )["mode"]
    assert second["id"] == first["id"]
    assert second["name"] == "我的流程"
    assert [step["module"] for step in second["steps"]] == ["transcribe", "summary.run"]


def test_task_mode_select_switches_and_persists(service, cfg_path):
    data = call(service, "task_mode.select", {"mode_id": "summary_clips"})
    assert data["active_id"] == "summary_clips"
    assert _saved_config(cfg_path)["app"]["active_task_mode"] == "summary_clips"
    error = err(service, "task_mode.select", {"mode_id": "nope"})
    assert error["code"] == "NOT_FOUND"


def test_task_mode_delete_keeps_builtins_and_resets_active(service, cfg_path):
    mode = _save(service, "临时流程", ["transcribe"])["mode"]
    data = call(service, "task_mode.delete", {"id": mode["id"]})
    assert data["deleted"] == mode["id"]
    assert mode["id"] not in [item["id"] for item in data["modes"]]
    assert data["active_id"] == task_modes.DEFAULT_TASK_MODE_ID
    assert _saved_config(cfg_path)["app"]["task_modes"] == []
    builtin_error = err(service, "task_mode.delete", {"id": "merge_full"})
    assert builtin_error["code"] == "CONFLICT"
    missing_error = err(service, "task_mode.delete", {"id": "tm_missing"})
    assert missing_error["code"] == "NOT_FOUND"


# ---------------------------------------------------------------------------
# 3. 流水线协调器与手动合并门禁
# ---------------------------------------------------------------------------


def test_pipeline_coordinator_handles_empty_selections_and_unknown_pending(service):
    coord = service.pipelines
    assert coord.start_for_projects([]) == {"started": False, "projects": [], "mode_id": ""}
    pending = coord.pending_merges()
    assert pending["items"] == [] and pending["pending"] == [] and pending["count"] == 0
    error = err(service, "task_mode.cancel_merge", {"pending_id": "pm_missing"})
    assert error["code"] == "NOT_FOUND"
    assert "待合并任务不存在" in error["message"]


def test_pipeline_coordinator_resolves_the_active_mode_and_falls_back(service):
    coord = service.pipelines
    call(service, "task_mode.select", {"mode_id": "summary_clips"})
    steps = coord._resolve_steps(None, "")
    expected = task_modes.builtin_mode("summary_clips")["steps"]
    assert [step["module"] for step in steps] == [step["module"] for step in expected]
    fallback = coord._resolve_steps(None, "no_such_mode")
    default_steps = task_modes.builtin_mode(task_modes.DEFAULT_TASK_MODE_ID)["steps"]
    assert [step["module"] for step in fallback] == [step["module"] for step in default_steps]
    explicit = coord._resolve_steps([{"module": "transcribe"}], "summary_clips")
    assert [step["module"] for step in explicit] == ["transcribe"]


def test_confirm_merge_rejects_unknown_pending_and_short_lists(service):
    error = err(service, "task_mode.confirm_merge", {"pending_id": "pm_missing"})
    assert error["code"] == "NOT_FOUND"
    assert "待合并任务不存在" in error["message"]
    short = err(service, "task_mode.confirm_merge", {"paths": ["C:/only-one.mp4"]})
    assert short["code"] == "VALIDATION"
    assert short["message"] == "合并至少需要两段素材"


def test_confirm_merge_starts_the_merge_job(service, monkeypatch):
    seen = {}

    def fake_merge_start(paths=None, mode="", out_name=""):
        seen.update({"paths": list(paths or []), "mode": mode, "out_name": out_name})
        return {"job": {"id": "job_stub", "kind": "merge.run", "status": "queued"}}

    monkeypatch.setattr(service, "merge_start", fake_merge_start)
    monkeypatch.setattr(service.pipelines, "_finish_merge", lambda *args, **kwargs: None)
    data = call(
        service,
        "task_mode.confirm_merge",
        {"paths": ["C:/a.mp4", "C:/b.mp4"], "mode": "precise", "title": "合并片段"},
    )
    assert data["started"] is True
    assert data["job"]["id"] == "job_stub"
    assert seen == {"paths": ["C:/a.mp4", "C:/b.mp4"], "mode": "precise", "out_name": "合并片段"}


# ---------------------------------------------------------------------------
# 4. 切片候选注入内容总结大纲（D9）
# ---------------------------------------------------------------------------


def _spy_generate(monkeypatch):
    seen = {}
    real = clipper.generate

    def spy(segments, **kwargs):
        seen.update(kwargs)
        return real(segments, **kwargs)

    monkeypatch.setattr(clipper, "generate", spy)
    return seen


def _run_analyze(service, project_id, **kwargs):
    service._clip_client = lambda: (StubClient(_good_reply()), "stub")
    job = service.clip_analyze(project_id, **kwargs)["job"]
    return wait_job(service, job["id"])


def test_clip_analyze_keeps_summary_context_empty_without_a_summary(service, monkeypatch):
    project = _project(service)
    seen = _spy_generate(monkeypatch)
    row = _run_analyze(service, project["id"])
    assert row["status"] == "succeeded", row
    assert seen["summary_context"] == ""


def test_clip_analyze_injects_the_latest_summary_outline(service, monkeypatch):
    project = _project(service)
    service.repo.summary_insert(
        project["id"],
        content={
            "one_line": "讲怎么搭一个本地视频工作台",
            "key_points": ["模块自由组合", "手动合并门禁"],
            "timeline": [{"timestamp": "00:10", "title": "开场", "summary": "先讲目标"}],
        },
        content_md="# 总结",
    )
    seen = _spy_generate(monkeypatch)
    row = _run_analyze(service, project["id"])
    assert row["status"] == "succeeded", row
    context = seen["summary_context"]
    assert "【全片内容总结大纲" in context
    assert "讲怎么搭一个本地视频工作台" in context
    assert "手动合并门禁" in context


def test_clip_analyze_require_summary_fails_without_one(service, monkeypatch):
    project = _project(service)
    seen = _spy_generate(monkeypatch)
    row = _run_analyze(service, project["id"], require_summary=True)
    assert row["status"] == "failed"
    assert "这个项目还没有内容总结" in (row.get("error_message") or "")
    assert seen == {}


def test_clip_analyze_require_summary_passes_with_one(service, monkeypatch):
    project = _project(service)
    service.repo.summary_insert(
        project["id"],
        content={"one_line": "有总结", "key_points": [], "timeline": []},
        content_md="",
    )
    seen = _spy_generate(monkeypatch)
    row = _run_analyze(service, project["id"], require_summary=True)
    assert row["status"] == "succeeded", row
    assert "有总结" in seen["summary_context"]


# ---------------------------------------------------------------------------
# 5. 合集总览：整批跑完统一补一次，失败不落键
# ---------------------------------------------------------------------------


def _wait_until(predicate, timeout=5.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return predicate()


def _collection_steps():
    return task_modes.validate_steps(
        [
            {"module": "transcribe"},
            {"module": "summary.run"},
            {"module": "summary.collection"},
        ]
    )


def _spy_overview(service, monkeypatch):
    calls = []

    def spy(collection="", role="", extra="", model=""):
        calls.append({"collection": collection})
        return {"collection": collection}

    monkeypatch.setattr(service, "summary_collection_overview", spy)
    return calls


def test_collection_overview_runs_once_after_a_batch_where_every_project_has_a_summary(
    service, monkeypatch
):
    first = _project(service)
    second = _project(service)
    calls = _spy_overview(service, monkeypatch)
    started = threading.Event()
    counter = {"n": 0}

    def fake_run_project(project_id, steps, mode_id, collection_title, return_state=False):
        counter["n"] += 1
        if counter["n"] == 2:
            started.set()
        return {"project_id": project_id, "has_summary": True}

    monkeypatch.setattr(service.pipelines, "_run_project", fake_run_project)
    service.pipelines.start_for_projects(
        [first["id"], second["id"]],
        steps=_collection_steps(),
        mode_id="tm_batch",
        collection_title="合集A",
    )
    assert started.wait(5.0), "两条项目线程没有都跑起来"
    assert _wait_until(lambda: len(calls) == 1), calls
    assert calls == [{"collection": "合集A"}]
    time.sleep(0.1)
    assert len(calls) == 1, "同一批只该补一次合集总览"


def test_collection_overview_waits_for_every_project_in_the_batch(service, monkeypatch):
    first = _project(service)
    second = _project(service)
    calls = _spy_overview(service, monkeypatch)

    def fake_run_project(project_id, steps, mode_id, collection_title, return_state=False):
        return {"project_id": project_id, "has_summary": project_id == first["id"]}

    monkeypatch.setattr(service.pipelines, "_run_project", fake_run_project)
    service.pipelines._run_batch(
        [first["id"], second["id"]], _collection_steps(), "tm_batch", "合集B"
    )
    assert calls == [], "还有项目没出总结就不该生成合集总览"


def test_a_single_project_never_triggers_a_collection_overview(service, monkeypatch):
    only = _project(service)
    calls = _spy_overview(service, monkeypatch)
    batches = []
    monkeypatch.setattr(
        service.pipelines, "_run_batch", lambda *args, **kwargs: batches.append(args)
    )
    ran = threading.Event()

    def fake_run_project(project_id, steps, mode_id, collection_title, return_state=False):
        ran.set()
        return None

    monkeypatch.setattr(service.pipelines, "_run_project", fake_run_project)
    service.pipelines.start_for_projects(
        [only["id"]], steps=_collection_steps(), mode_id="tm_batch", collection_title="单条"
    )
    assert ran.wait(5.0), "单条项目线程没有跑起来"
    assert batches == []
    assert calls == []


def test_a_failed_collection_overview_is_retried_by_the_next_batch(service, monkeypatch):
    first = _project(service)
    second = _project(service)
    attempts = []

    def fake_overview(collection="", role="", extra="", model=""):
        attempts.append(collection)
        if len(attempts) == 1:
            raise WBError("CONFLICT", "合集内容不足")
        return {"collection": collection}

    monkeypatch.setattr(service, "summary_collection_overview", fake_overview)
    steps = _collection_steps()
    states = [
        {"project_id": first["id"], "has_summary": True},
        {"project_id": second["id"], "has_summary": True},
    ]
    coord = service.pipelines
    coord._finalize_collection_overview(
        [first["id"], second["id"]], steps, "tm_retry", "合集C", states
    )
    assert attempts == ["合集C"], "第一次尝试就该真的调用总览"
    coord._finalize_collection_overview(
        [first["id"], second["id"]], steps, "tm_retry", "合集C", states
    )
    assert attempts == ["合集C", "合集C"], "上次失败过，下一批必须能重试成功"
    coord._finalize_collection_overview(
        [first["id"], second["id"]], steps, "tm_retry", "合集C", states
    )
    assert attempts == ["合集C", "合集C"], "成功过的那一批不该再补一次"


def test_local_import_batch_resolves_and_persists_the_collection_title(service, monkeypatch):
    first = _project(service)
    second = _project(service)
    captured = {}
    monkeypatch.setattr(
        service.pipelines,
        "_run_batch",
        lambda ids, steps, mode_id, title: captured.update({"ids": ids, "title": title}),
    )
    out = service.pipelines.start_for_projects(
        [first["id"], second["id"]], steps=_collection_steps(), mode_id="tm_batch"
    )
    assert out["started"] is True
    assert captured["title"] == first["title"], "没有合集名时该借用第一条项目的标题"
    assert service.repo.project_get(first["id"])["collection_title"] == first["title"]
    assert service.repo.project_get(second["id"])["collection_title"] == first["title"]


# ---------------------------------------------------------------------------
# 6. 真实 _finish_merge 闭环、项目 id 提取与 out_dir 校验透传
# ---------------------------------------------------------------------------


def _join_pipeline_threads(coord, timeout: float = 15.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        with coord._lock:
            alive = [t for t in coord._threads if t.is_alive()]
        if not alive:
            return
        for thread in alive:
            remaining = max(0.05, deadline - time.time())
            thread.join(timeout=remaining)
    raise AssertionError("流水线后台线程未在超时内结束")


def test_confirm_merge_real_finish_merge_end_to_end(service, tmp_path, monkeypatch):
    from video_workbench.infra.ffmpeg import MediaInfo

    seg_a = tmp_path / "seg_a.mp4"
    seg_b = tmp_path / "seg_b.mp4"
    seg_a.write_bytes(b"seg-a-bytes" * 32)
    seg_b.write_bytes(b"seg-b-bytes" * 32)
    out_dir = tmp_path / "custom_out"
    out_dir.mkdir()
    service._remember_picked_dir(str(out_dir))

    class StubFFmpeg:
        def __init__(self) -> None:
            self.copy_calls: list[Path] = []
            self.precise_calls: list[Path] = []

        def probe(self, path):
            name = Path(str(path)).name
            return MediaInfo(
                duration_ms=5000 if name.startswith("合并_") else 2500,
                width=1280,
                height=720,
                fps=25.0,
                vcodec="h264",
                acodec="aac",
                has_video=True,
                has_audio=True,
                bytes=2048,
                pix_fmt="yuv420p",
                sample_rate=44100,
                channels=2,
            )

        def merge_copy(self, _list_path, dest, **_kwargs):
            target = Path(dest)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(b"merged-mp4-payload" * 64)
            self.copy_calls.append(target)
            return target

        def merge_precise(self, **kwargs):
            target = Path(kwargs["dest"])
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(b"merged-precise-mp4" * 64)
            self.precise_calls.append(target)
            return target

    fake_ffmpeg = StubFFmpeg()
    monkeypatch.setattr(service, "_ffmpeg", fake_ffmpeg)
    monkeypatch.setattr(task_modes, "_model_ready", lambda *_a, **_kw: True)
    monkeypatch.setattr(service, "_probe", lambda p: fake_ffmpeg.probe(p))
    monkeypatch.setattr(service, "_thumb", lambda *_a, **_kw: None)

    transcribe_calls: list[list[str]] = []
    export_calls: list[dict] = []

    def fake_transcribe_start(project_ids=None, **_kwargs):
        pids = list(project_ids or [])
        transcribe_calls.append(pids)
        for pid in pids:
            service.repo.transcript_upsert(
                pid,
                language="zh",
                model="stub",
                segments=[{"id": "s1", "start_ms": 0, "end_ms": 2000, "text": "端到端测试字幕"}],
            )
        return {"jobs": [], "count": len(pids), "skipped": []}

    def fake_subtitle_export(project_id="", **kwargs):
        export_calls.append({"project_id": project_id, **kwargs})
        return {"files": []}

    monkeypatch.setattr(service, "transcribe_start", fake_transcribe_start)
    monkeypatch.setattr(service, "subtitle_export", fake_subtitle_export)

    data = call(
        service,
        "task_mode.confirm_merge",
        {
            "paths": [str(seg_a), str(seg_b)],
            "mode": "auto",
            "title": "",
            "out_dir": str(out_dir),
            "post_steps": [
                {"module": "transcribe"},
                {"module": "video.export", "params": {"export_mode": "subtitles_only"}},
            ],
        },
    )
    assert data["started"] is True
    merge_job = wait_job(service, data["job"]["id"])
    assert merge_job["status"] == "succeeded", merge_job

    _join_pipeline_threads(service.pipelines)

    merged_files = list(out_dir.glob("合并_*.mp4"))
    assert len(merged_files) == 1, list(out_dir.iterdir())
    merged_file = merged_files[0]
    assert merged_file.stat().st_size > 0
    assert merged_file.name.startswith("合并_")
    assert not merged_file.stem.startswith("合并视频")

    projects = service.repo.project_list(limit=20)
    imported = [p for p in projects if p.get("title") == merged_file.stem]
    assert len(imported) == 1, projects
    merged_project_id = imported[0]["id"]

    assert transcribe_calls == [[merged_project_id]]
    assert len(export_calls) == 1
    assert export_calls[0]["project_id"] == merged_project_id
    assert export_calls[0]["mode"] == "none"
    assert export_calls[0]["out_dir"] == str(out_dir)


def test_extract_project_ids_covers_imported_and_skipped():
    assert task_modes._extract_project_ids({"imported": [{"project_id": "p1"}, {"id": "p2"}]}) == [
        "p1",
        "p2",
    ]
    assert task_modes._extract_project_ids(
        {"imported": [], "skipped": [{"project_id": "p3", "reason": "已导入"}]}
    ) == ["p3"]
    assert task_modes._extract_project_ids({"skipped": [{"id": "p4"}]}) == ["p4"]


def test_download_and_import_validate_and_forward_out_dir(service, tmp_path, monkeypatch):
    outside = tmp_path.parent / "unpicked_outside_dir"
    outside.mkdir(exist_ok=True)
    video = tmp_path / "clip.mp4"
    video.write_bytes(b"video-bytes")

    dl_err = err(
        service,
        "download.start",
        {
            "url": "BV1xx411c7mD",
            "items": [{"bvid": "BV1xx411c7mD", "cid": 1, "title": "t1"}],
            "out_dir": str(outside),
        },
    )
    assert dl_err["code"] == "VALIDATION"

    imp_err = err(
        service,
        "import.local",
        {"paths": [str(video)], "out_dir": str(outside)},
    )
    assert imp_err["code"] == "VALIDATION"

    picked = tmp_path / "picked_dir"
    picked.mkdir()
    service._remember_picked_dir(str(picked))
    monkeypatch.setattr(service, "_probe", lambda _p: None)
    monkeypatch.setattr(service, "_thumb", lambda *_a, **_kw: None)

    dl_forwarded: list[dict] = []
    imp_forwarded: list[dict] = []

    # 入口会把父任务号一起递下去（**kwargs 接住即可，本用例只关心 out_dir 有没有被解析）。
    def spy_start_for_download(job_id, steps=None, mode_id="", *, out_dir="", **_kw):
        dl_forwarded.append({"job_id": job_id, "mode_id": mode_id, "out_dir": out_dir})
        return {"started": True, "job_id": job_id, "mode_id": mode_id}

    def spy_start_for_projects(
        project_ids, steps=None, mode_id="", *, collection_title="", out_dir="", **_kw
    ):
        imp_forwarded.append(
            {"project_ids": list(project_ids), "mode_id": mode_id, "out_dir": out_dir}
        )
        return {"started": True, "projects": list(project_ids), "mode_id": mode_id}

    monkeypatch.setattr(service.pipelines, "start_for_download", spy_start_for_download)
    monkeypatch.setattr(service.pipelines, "start_for_projects", spy_start_for_projects)

    dl_ok = call(
        service,
        "download.start",
        {
            "url": "BV1xx411c7mD",
            "items": [{"bvid": "BV1xx411c7mD", "cid": 1, "title": "t1"}],
            "mode_id": "transcribe_summary",
            "out_dir": str(picked),
        },
    )
    assert dl_ok["job"]["id"]
    assert len(dl_forwarded) == 1
    assert dl_forwarded[0]["out_dir"] == str(picked.resolve())

    imp_ok = call(
        service,
        "import.local",
        {
            "paths": [str(video)],
            "mode_id": "transcribe_summary",
            "out_dir": str(picked),
        },
    )
    assert imp_ok["total"] == 1
    assert len(imp_forwarded) == 1
    assert imp_forwarded[0]["out_dir"] == str(picked.resolve())


# ---------------------------------------------------------------------------
# 7. subtitle.split：目录登记、按需估算、跳过透传与失败信封
# ---------------------------------------------------------------------------


def _split_state(*, has_transcript: bool = True) -> dict:
    return {
        "has_transcript": has_transcript,
        "has_summary": False,
        "has_source": True,
        "last_video_path": "",
        "skipped": [],
        "failed": [],
        "translated_lang": "",
    }


def test_subtitle_split_is_in_the_module_catalog_and_the_refine_mode():
    assert "subtitle.split" in task_modes.MODULE_ORDER
    assert task_modes.MODULE_ORDER.index("subtitle.split") == (
        task_modes.MODULE_ORDER.index("transcribe") + 1
    )
    spec = task_modes.MODULE_SPECS["subtitle.split"]
    assert spec["requires"] == ["transcribe"]
    assert spec["manual"] is False
    assert spec["params"]["allow_no_words"]["default"] == ""

    refine = next(m for m in task_modes.BUILTIN_TASK_MODES if m["id"] == "refine_sub_summary")
    assert [step["module"] for step in refine["steps"]] == [
        "transcribe",
        "subtitle.split",
        "subtitle.optimize",
        "summary.run",
        "publish.note",
    ]


def test_run_step_split_estimates_when_asked_and_applies_the_finished_job(service, monkeypatch):
    state = _split_state()
    submitted: list[dict] = []
    applied: list[dict] = []

    def fake_split(project_id="", segment_ids=None, allow_no_words=None):
        submitted.append({"project_id": project_id, "allow_no_words": allow_no_words})
        return {"job": {"id": "job_split_ok"}, "segments": 3, "model": "stub"}

    def fake_wait(job_id):
        assert job_id == "job_split_ok"
        return {"status": "succeeded", "result": {"skipped": False, "segments": [{"id": "a"}]}}

    def fake_apply(project_id="", segments=None, accepted_ids=None, job_id=""):
        applied.append({"project_id": project_id, "job_id": job_id})
        return {"applied": 2}

    monkeypatch.setattr(service, "subtitle_split", fake_split)
    monkeypatch.setattr(service, "subtitle_split_apply", fake_apply)
    monkeypatch.setattr(service.pipelines, "_wait_job", fake_wait)

    status = service.pipelines._run_step(
        "p1", "subtitle.split", {"allow_no_words": "estimate"}, state
    )

    assert status == "succeeded"
    assert submitted == [{"project_id": "p1", "allow_no_words": True}]
    assert applied == [{"project_id": "p1", "job_id": "job_split_ok"}]
    assert state["skipped"] == []


def test_run_step_split_follows_the_setting_when_no_param(service, monkeypatch):
    state = _split_state()
    submitted: list[dict] = []
    service.cfg.subtitle.split_allow_no_words = True

    def fake_split(project_id="", segment_ids=None, allow_no_words=None):
        submitted.append({"project_id": project_id, "allow_no_words": allow_no_words})
        return {"job": {"id": "job_split_ok"}, "segments": 1, "model": "stub"}

    monkeypatch.setattr(service, "subtitle_split", fake_split)
    monkeypatch.setattr(
        service.pipelines,
        "_wait_job",
        lambda _jid: {
            "status": "succeeded",
            "result": {"skipped": False, "segments": [{"id": "a"}]},
        },
    )
    monkeypatch.setattr(service, "subtitle_split_apply", lambda *a, **k: {"applied": 1})

    status = service.pipelines._run_step("p1", "subtitle.split", {}, state)

    assert status == "succeeded"
    assert submitted == [{"project_id": "p1", "allow_no_words": True}]


def test_run_step_split_passes_the_skipped_reason_through(service, monkeypatch):
    state = _split_state()
    applied: list[dict] = []

    monkeypatch.setattr(
        service,
        "subtitle_split",
        lambda *a, **k: {"job": {"id": "job_split_skip"}, "segments": 3, "model": "stub"},
    )
    monkeypatch.setattr(
        service.pipelines,
        "_wait_job",
        lambda _jid: {
            "status": "succeeded",
            "result": {"skipped": True, "reason": "no_word_timestamps"},
        },
    )
    monkeypatch.setattr(service, "subtitle_split_apply", lambda **k: applied.append(k))

    status = service.pipelines._run_step("p1", "subtitle.split", {}, state)

    assert status == "skipped"
    assert state["skipped"] == [{"module": "subtitle.split", "reason": "no_word_timestamps"}]
    assert applied == []


def test_run_step_split_reports_a_failed_job_as_a_conflict(service, monkeypatch):
    state = _split_state()
    monkeypatch.setattr(service, "subtitle_split", lambda *a, **k: {"job": {"id": "job_split_bad"}})
    monkeypatch.setattr(
        service.pipelines, "_wait_job", lambda _jid: {"status": "failed", "result": {}}
    )

    with pytest.raises(WBError) as info:
        service.pipelines._run_step("p1", "subtitle.split", {}, state)

    assert info.value.code == "CONFLICT"
    assert "智能断句失败" in info.value.message


def test_run_step_split_needs_a_transcript_before_it_starts(service, monkeypatch):
    state = _split_state(has_transcript=False)
    called: list[str] = []
    monkeypatch.setattr(service, "subtitle_split", lambda *a, **k: called.append("x"))

    status = service.pipelines._run_step("p1", "subtitle.split", {}, state)

    assert status == "skipped"
    assert state["skipped"] == [
        {"module": "subtitle.split", "reason": "前置语音转录未完成，已跳过"}
    ]
    assert called == []


def test_subtitle_split_parses_allow_no_words_into_a_bool(service, monkeypatch):
    """allow_no_words 的三种入参：skip 判 False，省略则跟配置（缺陷 4）。"""
    project = _project(service)
    # subtitle_split 先查 client.configured；本地桩只加这一个属性，不动共享 StubClient。
    stub = StubClient("[]")
    stub.configured = True
    monkeypatch.setattr(service, "_llm_client", lambda task="subtitle": stub)
    seen: dict = {}
    monkeypatch.setattr(
        service.jobs,
        "submit",
        lambda t, p=None, payload=None, **k: seen.update(payload or {}) or {"id": "j"},
    )

    service.subtitle_split(project["id"], allow_no_words="skip")
    assert seen["allow_no_words"] is False

    service.cfg.subtitle.split_allow_no_words = True
    seen.clear()
    service.subtitle_split(project["id"])
    assert seen["allow_no_words"] is True


# ---------------------------------------------------------------------------
# 8. pipeline.run 父任务建模：快照、等权进度、终态、取消、续跑与重试回挂
# ---------------------------------------------------------------------------


def _pipeline_steps(*modules):
    return task_modes.validate_steps(_steps(*modules))


def _project_with_source(service, tmp_path, name="pipe"):
    """建一个 D12 口径下"有效"的项目：记录在库 + 源视频真在盘上。"""
    row = service.repo.project_create(
        title=f"流水线用例 {name}",
        source_kind="local",
        root_dir=str(Path(service.cfg.media_root) / f"pipe_{name}"),
    )
    video = tmp_path / f"{name}.mp4"
    video.write_bytes(b"pipe-bytes" * 16)
    service.repo.asset_upsert_singleton(row["id"], "source", str(video))
    return row["id"]


def _capture_events(service):
    """把事件总线接到本地列表上：创建时序只能从事件顺序上看出来。"""
    seen: list[dict] = []

    def sink(name, body):
        try:
            payload = json.loads(body)
        except Exception:  # noqa: BLE001 - 载荷不是 JSON 时只关心事件名
            payload = {}
        seen.append({"name": name, "payload": payload})

    service.events.set_sink(sink)
    return seen


def _created_ids(seen):
    ids = []
    for item in seen:
        if item["name"] != "job.created":
            continue
        job = item["payload"].get("job") or {}
        if job.get("id"):
            ids.append(str(job["id"]))
    return ids


def _pipeline_rows(service):
    return [job for job in service.repo.job_list(limit=200) if job["type"] == "pipeline.run"]


def test_download_start_persists_the_parent_before_its_first_child(service, monkeypatch):
    """D 组红线 2：父卡先落库并推 job.created，子任务才允许提交。

    顺序反了「全部」视图会先画一张孤立卡片、几百毫秒后才被折叠栏吞掉。
    这里只看两件事：job.created 的先后，以及子任务 payload 里带没带上父号。
    """
    seen = _capture_events(service)
    # 真下载会联网，这里只关心时序：把 handler 换成空跑。
    monkeypatch.setitem(service.jobs._handlers, "download.batch", lambda ctx, payload: {"ok": 0})
    forwarded = []
    monkeypatch.setattr(
        service.pipelines,
        "start_for_download",
        lambda job_id, steps=None, mode_id="", **_kw: forwarded.append(job_id) or {"started": True},
    )

    out = call(
        service,
        "download.start",
        {
            "url": "BV1xx411c7mD",
            "items": [{"bvid": "BV1xx411c7mD", "cid": 1, "title": "t1"}],
            "mode_id": "transcribe_summary",
        },
    )

    created = _created_ids(seen)
    assert len(created) == 2, seen
    parent = service.jobs.get(created[0])
    child = service.jobs.get(created[1])
    assert parent["type"] == "pipeline.run"
    assert child["type"] == "download.batch"
    assert child["payload"]["pipeline_id"] == created[0]
    assert out["job"]["id"] == created[1]
    assert forwarded == [created[1]]


def test_download_only_creates_no_parent_pipeline(service, monkeypatch):
    """D4-D1：「仅下载 / 导入」步骤为空，不该凭空多一张永远跑不起来的自动化卡。"""
    seen = _capture_events(service)
    monkeypatch.setitem(service.jobs._handlers, "download.batch", lambda ctx, payload: {"ok": 0})

    out = call(
        service,
        "download.start",
        {
            "url": "BV1xx411c7mD",
            "items": [{"bvid": "BV1xx411c7mD", "cid": 1, "title": "t1"}],
            "mode_id": "download_only",
        },
    )

    assert "pipeline" not in out
    assert _pipeline_rows(service) == []
    assert [service.jobs.get(job_id)["type"] for job_id in _created_ids(seen)] == ["download.batch"]


def test_import_local_persists_the_parent_before_starting_the_run(service, tmp_path, monkeypatch):
    video = tmp_path / "imported.mp4"
    video.write_bytes(b"video-bytes")
    other = tmp_path / "imported_two.mp4"
    other.write_bytes(b"video-bytes-2")
    monkeypatch.setattr(service, "_probe", lambda _p: None)
    monkeypatch.setattr(service, "_thumb", lambda *_a, **_kw: None)

    observed: list[dict] = []

    def spy_start_for_projects(
        project_ids,
        steps=None,
        mode_id="",
        *,
        collection_title="",
        out_dir="",
        pipeline_id="",
        **_kw,
    ):
        parents = [job["id"] for job in _pipeline_rows(service)]
        observed.append(
            {
                "project_ids": list(project_ids),
                "pipeline_id": pipeline_id,
                "parents": parents,
            }
        )
        return {"started": True}

    monkeypatch.setattr(service.pipelines, "start_for_projects", spy_start_for_projects)

    out = call(service, "import.local", {"paths": [str(video)], "mode_id": "transcribe_summary"})
    assert out["total"] == 1
    assert len(observed) == 1
    # 派线程那一刻父卡已经在库里了——这就是「无闪现」的机械证据。
    assert observed[0]["pipeline_id"]
    assert observed[0]["pipeline_id"] in observed[0]["parents"]

    plain = call(service, "import.local", {"paths": [str(other)]})
    assert "pipeline" not in plain
    assert len(_pipeline_rows(service)) == 1


def test_pipeline_snapshot_uses_equal_weight_continuous_progress(service, tmp_path):
    """D6-6A：每一步等权、进行中按真实进度、未开始算 0，进行中上限 0.99。"""
    project_id = _project_with_source(service, tmp_path, "progress")
    run = service.pipelines.create_pipeline(
        mode_id="transcribe_summary",
        source_kind="local",
        title="进度用例",
        steps=_pipeline_steps("transcribe", "summary.run"),
        project_ids=[project_id],
    )
    assert run is not None

    snapshot = run.snapshot()
    assert snapshot["schema_version"] == task_modes._PIPELINE_SCHEMA_VERSION
    assert snapshot["summary"] == {
        "total": 2,
        "succeeded": 0,
        "running": 0,
        "queued": 0,
        "waiting_merge": 0,
        "waiting_review": 0,
        "failed": 0,
        "canceled": 0,
        "skipped": 0,
        "pending": 2,
    }
    assert [group["group_key"] for group in snapshot["groups"]] == [project_id]
    assert run.progress() == 0.0

    first = run.begin_step(project_id, "transcribe")
    assert run.find_slot(project_id, "transcribe")["status"] == "running"
    run.note_child(first, {"id": "job_a", "status": "running", "progress": 0.5})
    assert run.progress() == pytest.approx(0.25)
    # 进行中要说清「第几步、哪一步、走到哪」：只报「已完成 0/2 步」时，
    # 用户看不出这条流水线此刻卡在哪一格。
    assert run.stage_text() == "第 1/2 步 · 语音转录 50%"

    run.end_step(first, "succeeded")
    assert run.progress() == pytest.approx(0.5)

    second = run.begin_step(project_id, "summary.run")
    run.note_child(second, {"id": "job_b", "status": "running", "progress": 0.9})
    assert run.progress() == pytest.approx(0.95)
    run.note_child(second, {"id": "job_b", "status": "running", "progress": 1.0})
    assert run.progress() == pytest.approx(0.99)

    run.end_step(second, "succeeded")
    assert run.progress() == 1.0
    stored = service.jobs.get(run.pipeline_id)
    assert stored["status"] == "running"
    assert stored["progress"] == pytest.approx(1.0)
    assert stored["result"]["summary"]["succeeded"] == 2


def test_waiting_merge_keeps_the_parent_running(service, tmp_path):
    """D6-W1：等用户确认合并不是终态，父卡必须留在 running 上等人。"""
    project_id = _project_with_source(service, tmp_path, "merge")
    run = service.pipelines.create_pipeline(
        mode_id="merge_full",
        source_kind="local",
        title="待合并用例",
        steps=_pipeline_steps("merge.run", "transcribe"),
        project_ids=[project_id],
    )
    assert run is not None

    run.enter_waiting_merge("pm_test")
    stored = service.jobs.get(run.pipeline_id)
    assert stored["status"] == "running"
    assert stored["result"]["waiting_merge"] is True
    assert stored["result"]["pending_merge_id"] == "pm_test"
    assert stored["stage"] == "待确认合并 · 点击展开处理"
    assert stored["result"]["summary"]["waiting_merge"] == 1
    assert run.progress() == 0.0

    run.leave_waiting_merge()
    assert service.jobs.get(run.pipeline_id)["result"]["waiting_merge"] is False


def test_pipeline_partial_and_total_failure_use_different_error_codes(service, tmp_path):
    """D6-P1：有成功步 = PARTIAL，一步没成 = FAILED；两者都是 failed 但码不同。"""
    project_id = _project_with_source(service, tmp_path, "partial")
    steps = _pipeline_steps("transcribe", "summary.run")

    partial = service.pipelines.create_pipeline(
        mode_id="transcribe_summary",
        source_kind="local",
        title="部分完成",
        steps=steps,
        project_ids=[project_id],
    )
    ok_key = partial.begin_step(project_id, "transcribe")
    partial.end_step(ok_key, "succeeded")
    bad_key = partial.begin_step(project_id, "summary.run")
    partial.end_step(bad_key, "failed", "模型返回了坏 JSON")
    partial.finish()

    row = service.jobs.get(partial.pipeline_id)
    assert row["status"] == "failed"
    assert row["error_code"] == "PIPELINE_PARTIAL"
    assert row["result"]["partial_ok"] is True
    assert row["error_message"] == "部分完成：1/2 步成功，1 步失败"
    assert row["stage"] == "已完成 1/2 步，1 步失败"

    total = service.pipelines.create_pipeline(
        mode_id="transcribe_summary",
        source_kind="local",
        title="全败",
        steps=steps,
        project_ids=[project_id],
    )
    first_key = total.begin_step(project_id, "transcribe")
    total.end_step(first_key, "failed", "语音转录失败")
    total.finish()

    row = service.jobs.get(total.pipeline_id)
    assert row["status"] == "failed"
    assert row["error_code"] == "PIPELINE_FAILED"
    assert row["result"]["partial_ok"] is False
    assert row["error_message"] == "语音转录失败"
    assert row["progress"] < 1.0


def test_cancel_pipeline_stops_children_and_cancels_unstarted_steps(service, tmp_path):
    project_id = _project_with_source(service, tmp_path, "cancel")
    run = service.pipelines.create_pipeline(
        mode_id="transcribe_summary",
        source_kind="local",
        title="取消用例",
        steps=_pipeline_steps("transcribe", "summary.run"),
        project_ids=[project_id],
    )
    assert run is not None
    slot_key = run.begin_step(project_id, "transcribe")
    child = service.jobs.submit("dev.demo", payload={"seconds": 3.0})
    run.attach_job(slot_key, child["id"])

    job = call(service, "job.cancel", {"id": run.pipeline_id})
    assert job["status"] == "canceled"
    assert job["error_code"] == "CANCELED"
    assert job["result"]["summary"]["canceled"] == 2
    assert job["stage"] == "已取消（已完成 0/2 步）"
    assert service.pipelines.get_run(run.pipeline_id) is None
    assert wait_job(service, child["id"], timeout=6.0)["status"] == "canceled"

    # 已终结再取消是幂等的，不该把状态改回去。
    again = call(service, "job.cancel", {"id": run.pipeline_id})
    assert again["status"] == "canceled"


def test_shutdown_marks_running_pipelines_without_waiting(service, tmp_path):
    project_id = _project_with_source(service, tmp_path, "shutdown")
    run = service.pipelines.create_pipeline(
        mode_id="transcribe_summary",
        source_kind="local",
        title="退出用例",
        steps=_pipeline_steps("transcribe"),
        project_ids=[project_id],
    )
    assert run is not None

    started = time.time()
    service.pipelines.shutdown()
    assert time.time() - started < 1.0

    row = service.jobs.get(run.pipeline_id)
    assert row["status"] == "canceled"
    assert row["error_code"] == "CANCELED"
    assert row["stage"] == "已取消（程序退出）"
    assert service.pipelines.get_run(run.pipeline_id) is None
    assert service.pipelines.pending_merges()["count"] == 0


def test_resume_pipeline_rejects_when_every_source_is_gone(service):
    """D12 上半：全部失效 ⇒ 抛 NOT_FOUND，不建新父任务、不发 job.created、原卡不动。"""
    seen = _capture_events(service)
    run = service.pipelines.create_pipeline(
        mode_id="transcribe_summary",
        source_kind="local",
        title="全失效",
        steps=_pipeline_steps("transcribe"),
        project_ids=["pj_missing"],
    )
    assert run is not None
    service.repo.job_update(run.pipeline_id, status="failed", error_code="PIPELINE_FAILED")
    before = [job["id"] for job in service.repo.job_list(limit=200)]
    seen.clear()

    error = err(service, "job.retry", {"id": run.pipeline_id})
    assert error["code"] == "NOT_FOUND"
    assert error["message"] == "项目或源视频已删除，无法续跑"
    assert [job["id"] for job in service.repo.job_list(limit=200)] == before
    assert _created_ids(seen) == []
    old = service.jobs.get(run.pipeline_id)
    assert old["status"] == "failed"
    assert old["attempts"] == 0


def test_resume_pipeline_skips_only_the_dead_projects(service, tmp_path, monkeypatch):
    """D12 下半：多集里只失效一集 ⇒ 那一组标 skipped，其余照跑。"""
    alive = _project_with_source(service, tmp_path, "alive")
    run = service.pipelines.create_pipeline(
        mode_id="transcribe_summary",
        source_kind="local",
        title="部分失效",
        steps=_pipeline_steps("transcribe"),
        project_ids=[alive, "pj_missing"],
    )
    assert run is not None
    service.repo.job_update(run.pipeline_id, status="failed", error_code="PIPELINE_FAILED")

    launched: list[dict] = []
    monkeypatch.setattr(
        service.pipelines,
        "_launch",
        lambda project_ids, steps, mode_id, collection_title, out_dir="": launched.append(
            {"project_ids": list(project_ids), "out_dir": out_dir}
        ),
    )

    out = call(service, "job.retry", {"id": run.pipeline_id})
    assert out["projects"] == [alive]
    assert out["skipped"] == ["pj_missing"]
    assert out["resumed_from"] == run.pipeline_id
    assert launched == [{"project_ids": [alive], "out_dir": ""}]

    new_id_value = out["pipeline_id"]
    assert new_id_value != run.pipeline_id
    assert service.jobs.get(new_id_value)["attempts"] == 1
    snapshot = service.jobs.get(new_id_value)["result"]
    dead_group = next(g for g in snapshot["groups"] if g["project_id"] == "pj_missing")
    assert dead_group["steps"][0]["status"] == "skipped"
    assert dead_group["steps"][0]["error_message"] == "项目或源视频已删除"
    assert snapshot["summary"]["skipped"] == 1
    # 原失败卡不被改写：它自己就是「同一素材反复失败」的信号。
    assert service.jobs.get(run.pipeline_id)["status"] == "failed"


def test_attach_retried_child_rebinds_without_running_downstream(service, tmp_path, monkeypatch):
    """D5-5A：单步重试只把新任务号接回原槽，不自动续跑后面的步骤。"""
    project_id = _project_with_source(service, tmp_path, "retry")
    run = service.pipelines.create_pipeline(
        mode_id="transcribe_summary",
        source_kind="local",
        title="重试回挂",
        steps=_pipeline_steps("transcribe"),
        project_ids=[project_id],
    )
    assert run is not None
    slot_key = run.begin_step(project_id, "transcribe")
    with service.jobs.bind_pipeline(run.pipeline_id):
        old_job = service.jobs.submit("dev.demo", payload={"seconds": 0.1})
    wait_job(service, old_job["id"], timeout=6.0)
    run.attach_job(slot_key, old_job["id"])
    run.end_step(slot_key, "failed", "语音转录失败")
    monkeypatch.setattr(service.pipelines, "POLL_SECONDS", 0.02)

    before = {job["id"] for job in service.repo.job_list(limit=200)}
    new_job = service.job_retry(old_job["id"])
    _join_pipeline_threads(service.pipelines, timeout=10.0)

    slot = run.find_slot(project_id, "transcribe")
    assert slot["retried_standalone"] is True
    assert slot["job_id"] == new_job["id"]
    assert slot["status"] == "succeeded"
    assert new_job["id"] in service.jobs.get(run.pipeline_id)["result"]["child_job_ids"]
    # 除了这条重试任务，父卡没有偷偷再派任何下游任务。
    assert {job["id"] for job in service.repo.job_list(limit=200)} - before == {new_job["id"]}
    assert service.pipelines.get_run(run.pipeline_id) is None
    assert service.jobs.get(run.pipeline_id)["status"] == "succeeded"


# ---------------------------------------------------------------------------
# 5. 处理模式 v2 Batch 1：22 模块目录、D5 解绑、作用域解析、单条隔离容错与新执行器
# ---------------------------------------------------------------------------


def _fake_job(
    service, job_id: str, status: str = "succeeded", result=None, error_message: str = ""
):
    return {
        "id": job_id,
        "status": status,
        "result": result or {},
        "error_message": error_message,
    }


def _seed_candidates(service, project_id: str, rows: list[dict]) -> list[dict]:
    inserted: list[dict] = []
    for row in rows:
        inserted.append(
            service.repo.candidate_insert(
                project_id,
                kind=row.get("kind", "segment"),
                start_ms=int(row.get("start_ms", 0)),
                end_ms=int(row.get("end_ms", 10_000)),
                score=int(row.get("score", 80)),
                title=str(row.get("title", "")),
                parent_id=row.get("parent_id"),
            )
        )
    return inserted


def test_v2_module_catalog_groups_tiers_and_kinds():
    from video_workbench.core import nle

    view = task_modes.modules_view()
    assert len(view) == 22
    group_keys = {g["key"] for g in task_modes.groups_view()}
    assert group_keys == {"intake", "subtitle", "summary", "clip"}
    assert task_modes.MODULE_ORDER.index("subtitle.split") == (
        task_modes.MODULE_ORDER.index("transcribe") + 1
    )
    assert {"publish.note", "summary.export", "clip.chapters.text", "clip.cover"} <= set(
        task_modes._SYNC_MODULES
    )
    assert task_modes._slot_kind("clip.review") == "manual_review"
    assert task_modes._slot_kind("summary.export") == "sync"
    assert task_modes._slot_kind("clip.chapters.text") == "sync"
    assert task_modes._slot_kind("clip.cover") == "sync"

    allowed_kinds = {
        "select",
        "role",
        "style",
        "model",
        "bool",
        "number",
        "range",
        "text",
        "file_audio",
        "export_preset",
    }
    for item in view:
        assert item["group"] in group_keys
        normalized = task_modes.normalize_steps([item["module"]])
        assert normalized[0]["module"] == item["module"]
        primary_count = 0
        for pkey, pspec in (item["params"] or {}).items():
            assert pspec.get("tier") in ("primary", "advanced"), (item["module"], pkey)
            assert pspec.get("kind") in allowed_kinds, (item["module"], pkey)
            assert "default" in pspec
            assert pspec.get("label")
            if pspec["tier"] == "primary":
                primary_count += 1
        assert primary_count <= 2, item["module"]

    assert "bgm_enabled" not in task_modes.MODULE_SPECS["clip.export"]["params"]
    deliver_channels = [
        opt["value"]
        for opt in task_modes.MODULE_SPECS["clip.deliver"]["params"]["channel"]["options"]
    ]
    assert set(deliver_channels) == set(nle.CHANNELS)


def test_clip_review_does_not_reset_done_or_act_as_anchor():
    task_modes.validate_steps(
        _steps("transcribe", "clip.analyze", "clip.review", "clip.compact", "clip.deliver")
    )
    task_modes.validate_steps(_steps("transcribe", "clip.analyze", "clip.review", "summary.run"))

    added = task_modes.ensure_prerequisites([], "clip.deliver")
    assert [s["module"] for s in added["steps"]] == ["transcribe", "clip.analyze", "clip.deliver"]
    assert added["auto_added"] == ["transcribe", "clip.analyze"]

    keep = task_modes.ensure_prerequisites(
        _steps("transcribe", "clip.analyze", "clip.review"), "summary.run"
    )
    assert [s["module"] for s in keep["steps"]] == [
        "transcribe",
        "clip.analyze",
        "clip.review",
        "summary.run",
    ]
    assert keep["auto_added"] == []


def test_clip_analyze_d5_soft_reference_without_summary(service, monkeypatch):
    project = _project(service, with_transcript=True)
    captured: list[dict] = []

    def fake_clip_analyze(**kwargs):
        captured.append(dict(kwargs))
        return {"job": {"id": "jb_an"}}

    monkeypatch.setattr(service, "clip_analyze", fake_clip_analyze)
    monkeypatch.setattr(
        service.pipelines,
        "_wait_job",
        lambda jid: _fake_job(service, jid, "succeeded"),
    )
    state = service.pipelines._run_project(
        project["id"],
        [
            {
                "module": "clip.analyze",
                "params": {
                    "stage": "chapters",
                    "chapter_granularity": "compact",
                    "mode": "chunked",
                    "kinds": "segment",
                },
            }
        ],
        mode_id="longform_to_nle",
        collection_title="",
        return_state=True,
    )
    assert state is not None
    assert state["skipped"] == []
    assert state["failed"] == []
    assert captured == [
        {
            "project_id": project["id"],
            "kinds": ["segment"],
            "count": None,
            "refine": None,
            "require_summary": False,
            "stage": "chapters",
            "chapter_granularity": "compact",
            "mode": "chunked",
        }
    ]


def test_summary_export_and_clip_chapters_text_write_real_files(service, tmp_path):
    project = _project(service, with_transcript=True)
    service.repo.summary_insert(
        project["id"],
        content={"one_line": "测试总结", "summary_md": "这里是正文内容。"},
        content_md="# 测试总结\n\n这里是正文内容。\n",
        role="general",
        model="stub",
    )
    _seed_candidates(
        service,
        project["id"],
        [
            {
                "id": "ch1",
                "kind": "segment",
                "start_ms": 0,
                "end_ms": 60_000,
                "title": "开场白",
                "score": 85,
            },
            {
                "id": "ch2",
                "kind": "segment",
                "start_ms": 60_000,
                "end_ms": 120_000,
                "title": "核心观点",
                "score": 90,
            },
        ],
    )
    out_dir = tmp_path / "exported_out"
    out_dir.mkdir(parents=True, exist_ok=True)
    state = service.pipelines._run_project(
        project["id"],
        [
            {"module": "summary.export", "params": {"format": "folder", "include_frames": False}},
            {"module": "clip.chapters.text", "params": {}},
        ],
        mode_id="knowledge_obsidian",
        collection_title="",
        out_dir=str(out_dir),
        return_state=True,
    )
    assert state is not None
    assert state["failed"] == []
    assert state["skipped"] == []
    chapters_path = Path(state["last_chapters_path"])
    assert chapters_path.is_file()
    chapters_content = chapters_path.read_text(encoding="utf-8")
    assert "00:00" in chapters_content
    assert "开场白" in chapters_content
    exported_md = list(out_dir.rglob("*.md"))
    assert exported_md
    assert any("这里是正文内容" in p.read_text(encoding="utf-8") for p in exported_md)


def test_clip_highlights_auto_merges_into_downstream_scope(service, monkeypatch):
    project = _project(service, with_transcript=True)
    seeded = _seed_candidates(
        service,
        project["id"],
        [
            {
                "kind": "segment",
                "start_ms": 0,
                "end_ms": 180_000,
                "title": "第一章",
                "score": 80,
            },
            {
                "kind": "segment",
                "start_ms": 180_000,
                "end_ms": 360_000,
                "title": "第二章",
                "score": 70,
            },
        ],
    )
    ch1 = seeded[0]["id"]
    created_hl_ids: list[str] = []

    def fake_clip_highlights(candidate_id="", **_kwargs):
        hl = service.repo.candidate_insert(
            project["id"],
            kind="highlight",
            parent_id=candidate_id,
            start_ms=10_000,
            end_ms=40_000,
            title="新提取高光",
            score=95,
        )
        created_hl_ids.append(hl["id"])
        return {"job": {"id": f"jb_hl_{candidate_id}"}}

    copy_seen: list[str] = []
    export_seen: list[list[str]] = []

    def fake_clip_copy(candidate_id="", regenerate=False):
        copy_seen.append(candidate_id)
        return {"candidate_id": candidate_id, "reused": True}

    def fake_clip_export_batch(**kwargs):
        export_seen.append(list(kwargs.get("candidate_ids") or []))
        return {"jobs": [{"job_id": "jb_exp_1"}]}

    monkeypatch.setattr(service, "clip_highlights", fake_clip_highlights)
    monkeypatch.setattr(service, "clip_copy", fake_clip_copy)
    monkeypatch.setattr(service, "clip_export_batch", fake_clip_export_batch)
    monkeypatch.setattr(
        service.pipelines,
        "_wait_job",
        lambda jid: _fake_job(service, jid, "succeeded"),
    )

    state: dict = {
        "project_id": project["id"],
        "has_source": True,
        "has_transcript": True,
        "has_summary": False,
        "translated_lang": "",
        "last_video_path": "",
        "out_dir": "",
        "skipped": [],
        "failed": [],
        "selected_candidate_ids": [ch1],
        "generated_highlight_ids": [],
        "partial_failures": [],
        "notes": [],
        "last_chapters_path": "",
    }
    assert (
        service.pipelines._run_step(project["id"], "clip.highlights", {"scope": "picked"}, state)
        == "succeeded"
    )
    hl_new = created_hl_ids[0]
    assert state["generated_highlight_ids"] == [hl_new]

    # D5-3a：picked 严格只处理已选（不混入派生高光）；picked_with_highlights 显式并入派生高光；
    # 显式 all 则按全片规则运行（不再被 selected_candidate_ids 静默覆盖）。
    assert (
        service.pipelines._run_step(project["id"], "clip.copy", {"scope": "picked"}, state)
        == "succeeded"
    )
    assert copy_seen == [ch1]

    copy_seen.clear()
    assert (
        service.pipelines._run_step(
            project["id"], "clip.copy", {"scope": "picked_with_highlights"}, state
        )
        == "succeeded"
    )
    assert copy_seen == [ch1, hl_new]

    assert (
        service.pipelines._run_step(
            project["id"],
            "clip.export",
            {"scope": "picked_with_highlights", "output_mode": "batch"},
            state,
        )
        == "succeeded"
    )
    assert export_seen == [[ch1, hl_new]]

    copy_seen.clear()
    assert (
        service.pipelines._run_step(project["id"], "clip.copy", {"scope": "all"}, state)
        == "succeeded"
    )
    assert set(copy_seen) == {ch1, seeded[1]["id"], hl_new}


def test_batch_isolated_partial_failure_and_all_failure(service, monkeypatch):
    project = _project(service, with_transcript=True)
    seeded = _seed_candidates(
        service,
        project["id"],
        [
            {
                "kind": "segment",
                "start_ms": i * 30_000,
                "end_ms": (i + 1) * 30_000,
                "title": f"章{i}",
                "score": 80 + i,
            }
            for i in range(1, 6)
        ],
    )
    fail_cid = seeded[2]["id"]

    def fake_compact(candidate_id="", level="", **_kwargs):
        return {"job": {"id": f"jb_cmp_{candidate_id}"}}

    copy_called: list[str] = []

    def fake_copy(candidate_id="", regenerate=False):
        copy_called.append(candidate_id)
        return {"candidate_id": candidate_id, "reused": True}

    def fake_wait(jid):
        if jid == f"jb_cmp_{fail_cid}":
            return _fake_job(service, jid, "failed", error_message="第3条超时")
        return _fake_job(service, jid, "succeeded")

    monkeypatch.setattr(service, "clip_compact", fake_compact)
    monkeypatch.setattr(service, "clip_copy", fake_copy)
    monkeypatch.setattr(service.pipelines, "_wait_job", fake_wait)

    steps = [
        {"module": "clip.compact", "params": {"compact_level": "light", "scope": "chapters"}},
        {"module": "clip.copy", "params": {"scope": "all"}},
    ]
    run = service.pipelines.create_pipeline(
        mode_id="longform_to_nle",
        source_kind="local",
        title="部分失败测试",
        steps=steps,
        project_ids=[project["id"]],
    )
    assert run is not None
    monkeypatch.setattr(service.pipelines, "_current_run", lambda: run)
    state = service.pipelines._run_project(
        project["id"],
        steps,
        mode_id="longform_to_nle",
        collection_title="",
        return_state=True,
    )
    monkeypatch.setattr(service.pipelines, "_current_run", lambda: None)

    assert state is not None
    assert state["failed"] == []
    assert len(state["partial_failures"]) == 1
    assert state["partial_failures"][0]["module"] == "clip.compact"
    assert state["partial_failures"][0]["succeeded"] == 4
    assert state["partial_failures"][0]["failed"] == 1
    assert run.partial_ok is True
    slot = run.find_slot(project["id"], "clip.compact")
    assert slot is not None
    assert "部分完成：4/5 条成功，1 条失败" in slot["stage"]
    assert len(copy_called) == 5

    # clip.export 批量 1 失败 4 成功同样容错
    monkeypatch.setattr(
        service,
        "clip_export_batch",
        lambda **_kw: {"jobs": [{"job_id": f"jb_ex_{i}"} for i in range(1, 6)]},
    )
    monkeypatch.setattr(
        service.pipelines,
        "_wait_job",
        lambda jid: _fake_job(
            service, jid, "failed" if jid == "jb_ex_2" else "succeeded", error_message="导出失败"
        ),
    )
    exp_state = service.pipelines._run_project(
        project["id"],
        [{"module": "clip.export", "params": {"output_mode": "batch", "scope": "all"}}],
        mode_id="longform_to_nle",
        collection_title="",
        return_state=True,
    )
    assert exp_state is not None
    assert exp_state["failed"] == []
    assert exp_state["partial_failures"][0]["succeeded"] == 4
    assert exp_state["partial_failures"][0]["failed"] == 1

    # 5 条全失败：抛 WBError("CONFLICT") 并记录 failed
    monkeypatch.setattr(
        service.pipelines,
        "_wait_job",
        lambda jid: _fake_job(service, jid, "failed", error_message="全部炸了"),
    )
    all_fail_state = service.pipelines._run_project(
        project["id"],
        [{"module": "clip.compact", "params": {"scope": "chapters"}}],
        mode_id="longform_to_nle",
        collection_title="",
        return_state=True,
    )
    assert all_fail_state is not None
    assert len(all_fail_state["failed"]) == 1
    assert "全部失败（5 条）" in all_fail_state["failed"][0]["reason"]


def test_clip_deliver_channel_routing_and_isolation(service, monkeypatch):
    project = _project(service, with_transcript=True)
    seeded = _seed_candidates(
        service,
        project["id"],
        [
            {
                "kind": "segment",
                "start_ms": 0,
                "end_ms": 60_000,
                "title": "章1",
                "score": 80,
            },
            {
                "kind": "segment",
                "start_ms": 60_000,
                "end_ms": 120_000,
                "title": "章2",
                "score": 85,
            },
        ],
    )
    ch1, ch2 = seeded[0]["id"], seeded[1]["id"]
    calls: list[dict] = []

    def fake_deliver(**kwargs):
        calls.append(dict(kwargs))
        cid = kwargs.get("candidate_id") or "multi"
        return {"job": {"id": f"jb_del_{cid}"}}

    monkeypatch.setattr(service, "clip_deliver", fake_deliver)
    monkeypatch.setattr(
        service.pipelines,
        "_wait_job",
        lambda jid: _fake_job(service, jid, "succeeded"),
    )

    state_fcpx = service.pipelines._run_project(
        project["id"],
        [
            {
                "module": "clip.deliver",
                "params": {"channel": "fcpxml", "order_mode": "selection", "scope": "chapters"},
            }
        ],
        mode_id="longform_to_nle",
        collection_title="",
        return_state=True,
    )
    assert state_fcpx is not None
    assert state_fcpx["failed"] == []
    assert len(calls) == 1
    assert calls[0]["candidate_ids"] == [ch1, ch2]
    assert calls[0]["channel"] == "fcpxml"
    assert calls[0]["order_mode"] == "selection"

    # jianying multi_clip=False：拆成逐条且支持单条容错
    calls.clear()
    monkeypatch.setattr(
        service.pipelines,
        "_wait_job",
        lambda jid: _fake_job(
            service,
            jid,
            "failed" if jid == f"jb_del_{ch2}" else "succeeded",
            error_message="草稿写入失败",
        ),
    )
    state_jy = service.pipelines._run_project(
        project["id"],
        [{"module": "clip.deliver", "params": {"channel": "jianying", "scope": "chapters"}}],
        mode_id="longform_to_nle",
        collection_title="",
        return_state=True,
    )
    assert state_jy is not None
    assert state_jy["failed"] == []
    assert [c["candidate_id"] for c in calls] == [ch1, ch2]
    assert len(state_jy["partial_failures"]) == 1
    assert state_jy["partial_failures"][0]["succeeded"] == 1
    assert state_jy["partial_failures"][0]["failed"] == 1


def test_clip_export_9x16_follow_focus_guardrail(service, monkeypatch):
    project = _project(service, with_transcript=True)
    _seed_candidates(
        service,
        project["id"],
        [
            {
                "kind": "segment",
                "start_ms": 0,
                "end_ms": 30_000,
                "title": "章1",
                "score": 80,
            }
        ],
    )
    service.cfg.clip.vertical_mode = "follow"
    seen_export: list[dict] = []
    warnings: list[str] = []
    monkeypatch.setattr(service, "clip_focus", lambda _pid: {"project_id": _pid, "focus": []})
    monkeypatch.setattr(
        service,
        "clip_export_batch",
        lambda **kw: (seen_export.append(dict(kw)), {"jobs": [{"job_id": "jb_e1"}]})[1],
    )
    monkeypatch.setattr(
        service.pipelines,
        "_wait_job",
        lambda jid: _fake_job(service, jid, "succeeded"),
    )
    monkeypatch.setattr(
        task_modes.logger,
        "warning",
        lambda msg, *args: warnings.append(msg % args if args else str(msg)),
    )

    state = service.pipelines._run_project(
        project["id"],
        [
            {
                "module": "clip.export",
                "params": {"output_mode": "batch", "aspect": "9x16", "vertical_mode": ""},
            }
        ],
        mode_id="longform_to_nle",
        collection_title="",
        return_state=True,
    )
    assert state is not None
    assert state["failed"] == []
    assert seen_export[0]["vertical_mode"] == "follow"
    assert state["notes"]
    assert "主体检测" in state["notes"][0]
    assert any("主体轨迹缓存" in w for w in warnings)


def test_upgraded_module_param_passthrough(service, tmp_path, monkeypatch):
    project_id = _project_with_source(service, tmp_path, "passthrough")
    service.repo.transcript_upsert(
        project_id,
        language="zh",
        model="stub",
        segments=[{"id": "s1", "start_ms": 0, "end_ms": 20_000, "text": "第一句"}],
    )
    seeded = _seed_candidates(
        service,
        project_id,
        [
            {
                "kind": "segment",
                "start_ms": 0,
                "end_ms": 20_000,
                "title": "章1",
                "score": 80,
            }
        ],
    )
    c1 = seeded[0]["id"]

    recorded: dict[str, list] = {
        "proxy": [],
        "transcribe": [],
        "translate": [],
        "export": [],
        "summary": [],
        "cover": [],
        "cover_frames": [],
        "wait": [],
    }

    monkeypatch.setattr(
        service,
        "media_proxy_ensure",
        lambda **kw: (recorded["proxy"].append(kw), {"job_id": ""})[1],
    )
    monkeypatch.setattr(
        service,
        "transcribe_start",
        lambda **kw: (recorded["transcribe"].append(kw), {"jobs": []})[1],
    )
    monkeypatch.setattr(
        service,
        "subtitle_translate",
        lambda pid, **kw: (recorded["translate"].append(kw), {"job": {"id": "jb_tr"}})[1],
    )
    monkeypatch.setattr(service, "subtitle_translation_apply", lambda *_a, **_kw: None)
    monkeypatch.setattr(
        service,
        "subtitle_export",
        lambda pid, **kw: (recorded["export"].append(kw), {"job": {"id": "jb_ex"}})[1],
    )
    monkeypatch.setattr(
        service,
        "summary_start",
        lambda **kw: (recorded["summary"].append(kw), {"job": {"id": "jb_sm"}})[1],
    )
    monkeypatch.setattr(
        service,
        "clip_copy",
        lambda **kw: {"candidate_id": kw["candidate_id"], "reused": True},
    )
    monkeypatch.setattr(
        service,
        "clip_cover",
        lambda **kw: (recorded["cover"].append(kw), {"candidate_id": kw["candidate_id"]})[1],
    )
    monkeypatch.setattr(
        service,
        "clip_cover_frames",
        lambda **kw: (recorded["cover_frames"].append(kw), {"frames": ["a.jpg"]})[1],
    )
    monkeypatch.setattr(
        service.pipelines,
        "_wait_job",
        lambda jid: (recorded["wait"].append(jid), _fake_job(service, jid, "succeeded"))[1],
    )

    state = service.pipelines._run_project(
        project_id,
        [
            {"module": "media.proxy", "params": {}},
            {"module": "transcribe", "params": {"engine": "parakeet", "language": "ja"}},
            {"module": "subtitle.translate", "params": {"target": "en", "mode": "reflect"}},
            {
                "module": "video.export",
                "params": {
                    "export_mode": "hard",
                    "style_id": "st_1",
                    "height": "720",
                    "strip_punctuation": "on",
                    "formats": "all",
                },
            },
            {
                "module": "summary.run",
                "params": {"role": "tech", "model": "p1/m1", "use_danmaku": "on"},
            },
            {"module": "clip.copy", "params": {"scope": "all"}},
            {"module": "clip.cover", "params": {"count": "1", "scope": "all"}},
        ],
        mode_id="bilingual_hardsub",
        collection_title="",
        return_state=True,
    )
    assert state is not None
    assert state["failed"] == []
    assert recorded["proxy"] == [{"project_id": project_id}]
    assert recorded["transcribe"] == [
        {"project_ids": [project_id], "engine": "parakeet", "language": "ja"}
    ]
    assert recorded["translate"] == [{"target": "en", "mode": "reflect"}]
    assert recorded["export"] == [
        {
            "formats": ["srt", "ass", "vtt"],
            "mode": "hard",
            "height": 720,
            "style_id": "st_1",
            "language": "en",
            "out_dir": "",
            "strip_punctuation": True,
        }
    ]
    assert recorded["summary"] == [
        {
            "project_id": project_id,
            "role": "tech",
            "model": "p1/m1",
            "use_danmaku": True,
        }
    ]
    assert recorded["cover"] == [{"candidate_id": c1}]
    assert "jb_copy" not in recorded["wait"]

    # count="4" 走 clip_cover_frames
    service.pipelines._run_project(
        project_id,
        [{"module": "clip.cover", "params": {"count": "4", "scope": "all"}}],
        mode_id="bilingual_hardsub",
        collection_title="",
        return_state=True,
    )
    assert recorded["cover_frames"] == [{"candidate_id": c1, "count": 4}]


def test_run_projects_smart_skip_and_force_rerun(service, monkeypatch, tmp_path):
    """D1 + D6-1A：素材库已有项目套跑默认跳过已有代理与字幕、仍执行导出；force_rerun=True 强制重跑。"""
    src = tmp_path / "lib_skip.mp4"
    src.write_bytes(b"fake-video" * 16)
    project = service.repo.project_create(
        title="素材库智能跳过",
        source_kind="local",
        root_dir=str(tmp_path / "proj_skip"),
    )
    pid = project["id"]
    service.repo.asset_upsert_singleton(pid, "source", str(src))
    service.repo.transcript_upsert(
        pid,
        language="zh",
        model="stub",
        segments=[{"id": "s1", "start_ms": 0, "end_ms": 5000, "text": "已有字幕"}],
    )

    calls = {"proxy": [], "transcribe": [], "export": []}

    def _drain_threads(coordinator) -> None:
        while True:
            alive = [t for t in list(coordinator._threads) if t.is_alive()]
            if not alive:
                return
            for t in alive:
                t.join(timeout=5.0)

    monkeypatch.setattr(task_modes, "_model_ready", lambda _svc, _name: True)
    monkeypatch.setattr(service, "media_proxy_status", lambda _pid: {"status": "ready"})
    monkeypatch.setattr(
        service,
        "media_proxy_ensure",
        lambda **kw: (calls["proxy"].append(kw), {"job_id": "jb_px"})[1],
    )
    monkeypatch.setattr(
        service,
        "transcribe_start",
        lambda **kw: (calls["transcribe"].append(kw), {"jobs": [{"id": "jb_tr"}]})[1],
    )
    monkeypatch.setattr(
        service,
        "subtitle_export",
        lambda _pid, **kw: (calls["export"].append(kw), {"files": []})[1],
    )
    monkeypatch.setattr(
        service.pipelines,
        "_wait_job",
        lambda jid: _fake_job(service, jid, "succeeded"),
    )

    steps = [
        {"module": "media.proxy", "params": {}},
        {"module": "transcribe", "params": {}},
        {"module": "video.export", "params": {"export_mode": "subtitles_only", "formats": "srt"}},
    ]

    # 1) 默认 force_rerun=False：media.proxy 与 transcribe 智能跳过，video.export 真实执行
    res1 = service.dispatch(
        "task_mode.run_projects",
        {"project_ids": [pid], "steps": steps, "force_rerun": False},
    )
    assert res1.get("ok"), res1
    pipeline_id_1 = res1["data"]["pipeline_id"]
    assert res1["data"]["count"] == 1
    _drain_threads(service.pipelines)

    assert calls["proxy"] == []
    assert calls["transcribe"] == []
    assert len(calls["export"]) == 1

    job1 = service.repo.job_get(pipeline_id_1)
    assert job1 is not None and job1["status"] == "succeeded", job1
    slots1 = {slot["module"]: slot for group in job1["result"]["groups"] for slot in group["steps"]}
    assert slots1["media.proxy"]["status"] == "skipped"
    assert slots1["transcribe"]["status"] == "skipped"
    assert slots1["video.export"]["status"] == "succeeded"

    # 2) force_rerun=True：media.proxy 与 transcribe(..., force=True) 均被真实调用
    res2 = service.dispatch(
        "task_mode.run_projects",
        {"project_ids": [pid], "steps": steps, "force_rerun": True},
    )
    assert res2.get("ok"), res2
    _drain_threads(service.pipelines)

    assert calls["proxy"] == [{"project_id": pid}]
    assert len(calls["transcribe"]) == 1
    assert calls["transcribe"][0].get("force") is True
    assert calls["transcribe"][0].get("project_ids") == [pid]
    assert len(calls["export"]) == 2


def test_run_projects_with_merge_validation_and_prefill(service, tmp_path):
    """D6-2A：含 merge.run 时 1 项目抛 VALIDATION；2 项目预填待合并清单并可由 pending_merges 查到。"""
    p1_src = tmp_path / "m1.mp4"
    p2_src = tmp_path / "m2.mp4"
    p1_src.write_bytes(b"video1" * 16)
    p2_src.write_bytes(b"video2" * 16)
    p1 = service.repo.project_create(
        title="片段甲", source_kind="local", root_dir=str(tmp_path / "pm1")
    )
    p2 = service.repo.project_create(
        title="片段乙", source_kind="local", root_dir=str(tmp_path / "pm2")
    )
    service.repo.asset_upsert_singleton(p1["id"], "source", str(p1_src))
    service.repo.asset_upsert_singleton(p2["id"], "source", str(p2_src))

    merge_steps = [
        {"module": "merge.run", "params": {"mode": "auto"}},
        {"module": "transcribe", "params": {}},
    ]

    # 单项目触发 VALIDATION
    err_res = service.dispatch(
        "task_mode.run_projects",
        {"project_ids": [p1["id"]], "steps": merge_steps},
    )
    assert not err_res.get("ok") and err_res["error"]["code"] == "VALIDATION", err_res

    # 双项目预填 pending_merge
    ok_res = service.dispatch(
        "task_mode.run_projects",
        {"project_ids": [p1["id"], p2["id"]], "steps": merge_steps},
    )
    assert ok_res.get("ok"), ok_res
    data = ok_res["data"]
    assert data["count"] == 2
    pending = data.get("pending_merge")
    assert isinstance(pending, dict), data
    assert [seg["path"] for seg in pending["segments"]] == [str(p1_src), str(p2_src)]
    assert [seg["name"] for seg in pending["segments"]] == ["片段甲", "片段乙"]

    listed = service.dispatch("task_mode.pending_merges", {})
    assert listed.get("ok"), listed
    assert any(item["id"] == pending["id"] for item in listed["data"]["items"])

    # 清理待合并挂起项
    service.dispatch("task_mode.cancel_merge", {"pending_id": pending["id"]})


def test_batch2_rpc_baseline_sync(service):
    """验证 Batch 2 新增 4 条 RPC 已注册进 router 且与 tests/wb/rpc_baseline.txt 完全同步。"""
    baseline_path = Path(__file__).with_name("rpc_baseline.txt")
    expected = sorted(
        line.strip()
        for line in baseline_path.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.strip().startswith("#")
    )
    actual = sorted(service.router.names())
    for rpc in (
        "task_mode.run_projects",
        "task_mode.pending_reviews",
        "task_mode.confirm_review",
        "task_mode.cancel_review",
        "clip.export_preset.list",
        "clip.export_preset.save",
        "clip.export_preset.delete",
    ):
        assert rpc in actual
        assert rpc in expected
    assert len(expected) == 178
    assert actual == expected


def test_clip_export_aspect_options_drop_the_removed_1x1_value():
    """1x1 是已下线的假选项：模块参数目录里不许再拿它骗用户选。"""
    aspect = task_modes.MODULE_SPECS["clip.export"]["params"]["aspect"]
    values = [opt["value"] for opt in aspect["options"]]
    assert values == ["16x9", "9x16"], values
