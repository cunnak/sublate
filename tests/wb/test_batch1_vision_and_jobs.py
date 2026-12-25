"""Batch 1（#4 视觉精析路由与归因 / #2 流水线子任务事件归属）专项回归。"""

from __future__ import annotations

import json
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core import clip_refine as cr
from video_workbench.core import task_modes
from video_workbench.core.task_modes import PipelineRunTracker
from video_workbench.infra.llm import ChatError

SEGS = [
    {"start_ms": 0, "end_ms": 4000, "text": "开场第一句"},
    {"start_ms": 4000, "end_ms": 9000, "text": "机制解释"},
]


def _ctx(job_id: str = "job-b1-test"):
    return SimpleNamespace(
        job_id=job_id,
        log=lambda *_args, **_kwargs: None,
        should_cancel=lambda: False,
        check_cancel=lambda: None,
    )


def _row(candidate_id: str = "cand-b1", kind: str = "highlight"):
    return {
        "id": candidate_id,
        "kind": kind,
        "start_ms": 0,
        "end_ms": 9000,
        "score": 60,
        "title": "原标题",
        "ranges": [{"start_ms": 0, "end_ms": 9000}],
    }


def _project_with_transcript(service, title: str = "视觉精析项目"):
    proj = service.repo.project_create(
        title=title, source_kind="local", root_dir=str(Path(service.cfg.media_root) / title)
    )
    service.repo.transcript_upsert(proj["id"], language="zh", model="stub", segments=list(SEGS))
    return proj


def _wait_job(service, job_id: str, timeout: float = 15.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        row = service.jobs.get(job_id)
        if row and row.get("status") in ("succeeded", "failed", "canceled"):
            return row
        time.sleep(0.02)
    raise AssertionError("job did not finish: " + job_id)


class _VisionOkClient:
    def __init__(self, model: str = "default-vl") -> None:
        self.model = model
        self.seen_messages: list = []

    def require(self) -> None:
        return None

    def chat(self, messages, **_kwargs):
        self.seen_messages.append(messages)
        return '{"score": 88, "title": "看图后的标题", "reason": "主体清晰"}'


class _StaticFFmpeg:
    available = True

    def require(self):
        return "ffmpeg", "ffprobe"

    def thumbnail(self, _src, dest, **_kw):
        out = Path(dest)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(b"\xff\xd8fake-jpeg\xff\xd9")
        return out


def _patch_no_audio(monkeypatch):
    monkeypatch.setattr(
        "video_workbench.app.service.clip_refine.extract_audio_snippet",
        lambda *a, **k: None,
    )


# ------------------------------------------------------------- #4 路由


def test_explicit_vision_client_falls_back_to_default_model(service):
    service.cfg.llm.tasks.vision = ""
    service.cfg.llm.api_key = "sk-test"
    service.cfg.llm.model = "gpt-4o-default"
    client, model, source = service._explicit_vision_client()
    assert client is not None
    assert model == "gpt-4o-default"
    assert source == "default"
    assert client.model == "gpt-4o-default"


def test_implicit_analyze_still_skips_when_tasks_vision_empty_even_with_default_key(
    service, monkeypatch
):
    service.cfg.llm.tasks.vision = ""
    service.cfg.llm.api_key = "sk-test"
    service.cfg.llm.model = "gpt-4o-default"

    def forbidden(*_a, **_k):
        raise AssertionError("implicit refine must not call vision when tasks.vision is empty")

    monkeypatch.setattr(cr, "refine_candidates", forbidden)
    notes, refined, vision_model, audio = service._refine_rows_with_vision(
        _ctx(), "proj1", [_row()], SEGS, flag=None, manual=False
    )
    assert refined == 0 and vision_model == "" and audio == 0
    assert any("没配 vision" in n for n in notes)


@pytest.mark.parametrize("flag,manual", [(True, False), (None, True), (True, True)])
def test_explicit_refine_uses_default_model_client_and_model_name(
    service, monkeypatch, flag, manual
):
    service.cfg.llm.tasks.vision = ""
    service.cfg.llm.api_key = "sk-test"
    service.cfg.llm.model = "gemini-default-vl"
    seen: dict = {}

    def fake_refine(candidates, **kwargs):
        seen.update(kwargs)
        rows = [dict(candidates[0], score=91, title="默认模型看图")]
        return {
            "candidates": rows,
            "refined": 1,
            "failed": 0,
            "notes": [],
            "model": kwargs.get("model"),
            "audio": 0,
        }

    monkeypatch.setattr(cr, "refine_candidates", fake_refine)
    notes, refined, vision_model, _audio = service._refine_rows_with_vision(
        _ctx(), "proj1", [_row()], SEGS, flag=flag, manual=manual
    )
    assert notes == []
    assert refined == 1
    assert vision_model == "gemini-default-vl"
    assert seen["model"] == "gemini-default-vl"
    assert seen["vision_source"] == "default"


def test_manual_clip_refine_rpc_end_to_end_with_default_model_and_empty_vision(
    service, monkeypatch
):
    proj = _project_with_transcript(service, "默认模型精析")
    cand = service.repo.candidate_insert(
        proj["id"], kind="highlight", start_ms=0, end_ms=9000, score=55, title="旧标题"
    )
    source = Path(service.cfg.media_root) / "默认模型精析" / "src.mp4"
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_bytes(b"fake-video")
    service.repo.asset_upsert(proj["id"], "source", str(source))

    service.cfg.llm.tasks.vision = ""
    service.cfg.llm.model = "default-vl-7b"
    llm_client = _VisionOkClient("default-vl-7b")
    calls: list[str] = []

    def fake_llm_client(task: str = "subtitle"):
        calls.append(task)
        return llm_client

    monkeypatch.setattr(service, "_llm_client", fake_llm_client)
    monkeypatch.setattr(service, "_ffmpeg", _StaticFFmpeg())
    _patch_no_audio(monkeypatch)

    submitted = service.dispatch("clip.refine", {"candidate_id": cand["id"]})
    assert submitted["ok"] is True, submitted
    done = _wait_job(service, submitted["data"]["job"]["id"])
    assert done["status"] == "succeeded", done.get("error_message")
    assert done["result"]["vision_model"] == "default-vl-7b"
    assert done["result"]["refined"] == 1
    updated = service.repo.candidate_get(cand["id"])
    assert updated["score"] == 88 and updated["title"] == "旧标题", (
        "原标题已合规（≤16 字），精析只改分不改标题"
    )
    assert "vision" in calls and llm_client.seen_messages


def test_configured_vision_model_takes_precedence_over_default(service, monkeypatch):
    service.cfg.llm.tasks.vision = "bigmodel/glm-4.5v"
    vision_client = _VisionOkClient("glm-4.5v")
    monkeypatch.setattr(service, "_vision_client", lambda: (vision_client, "glm-4.5v"))
    monkeypatch.setattr(
        service,
        "_llm_client",
        lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("must not fall back")),
    )
    client, model, source = service._explicit_vision_client()
    assert client is vision_client and model == "glm-4.5v" and source == "task"


# ------------------------------------------------------------- #4 归因


@pytest.mark.parametrize(
    "status,code,message,detail",
    [
        (
            400,
            "LLM_BAD_REQUEST",
            "大模型拒绝了这次请求（模型名或参数不对）",
            '{"error":{"message":"This model does not support image input"}}',
        ),
        (
            422,
            "LLM_BAD_REQUEST",
            "大模型拒绝了这次请求（模型名或参数不对）",
            "Invalid value: image_url; unsupported content type image_url",
        ),
        (
            400,
            "LLM_BAD_REQUEST",
            "HTTP 400 Bad Request",
            "messages: Input should be a valid string [type=string_type, input_value={'type': 'image_url'}]",
        ),
        (422, "LLM_BAD_REQUEST", "参数校验失败", "content.1.type: image_url extra_forbidden"),
        (0, "", "该模型不支持图像输入，请使用文本接口", ""),
    ],
)
def test_image_unsupported_errors_are_recognized(status, code, message, detail):
    exc = (
        ChatError(code or "LLM_BAD_REQUEST", message, detail, status)
        if code
        else RuntimeError(message)
    )
    assert cr.is_image_unsupported_error(exc) is True


@pytest.mark.parametrize(
    "exc",
    [
        ChatError("LLM_AUTH", "大模型鉴权失败（api_key 不对或没有权限）", "unauthorized", 401),
        ChatError("LLM_FORBIDDEN", "服务端拒绝了这次请求（403）", "forbidden", 403),
        ChatError("LLM_RATE_LIMIT", "大模型限流，稍后再试", "rate limit exceeded", 429),
        ChatError("LLM_TIMEOUT", "大模型响应超时", "timed out reading response"),
        ChatError("NETWORK", "连不上大模型服务", "connection refused"),
        ChatError(
            "LLM_UPSTREAM", "大模型服务端错误", "internal server error mentioning image_url", 500
        ),
        ChatError(
            "LLM_BAD_REQUEST",
            "大模型拒绝了这次请求（模型名或参数不对）",
            "model vision-foo not found",
            400,
        ),
        RuntimeError("request timeout while uploading image"),
    ],
)
def test_non_image_errors_are_never_misclassified(exc):
    assert cr.is_image_unsupported_error(exc) is False


def test_refine_candidates_reraises_only_image_capability_errors(tmp_path, monkeypatch):
    _patch_no_audio(monkeypatch)
    base = dict(
        segments=SEGS,
        ffmpeg=_StaticFFmpeg(),
        source_path=__file__,
        work_dir=str(tmp_path),
        model="text-only-default",
        vision_source="default",
    )

    class _Boom:
        def __init__(self, err):
            self.err = err

        def chat(self, *_a, **_k):
            raise self.err

    with pytest.raises(WBError) as caught:
        cr.refine_candidates(
            [_row()],
            client=_Boom(
                ChatError("LLM_BAD_REQUEST", "HTTP 400", "model does not support images", 400)
            ),
            **base,
        )
    err = caught.value
    assert err.msg_code == "err.VISION_DEFAULT_MODEL_NOT_MULTIMODAL"
    assert err.msg_params == {"model": "text-only-default"}
    assert "当前默认模型（text-only-default）不支持图像输入" in err.message
    assert "图像理解（视觉精析）" in err.message

    # 非图像错误仍按既有策略记 notes 降级，不误报为不支持图像。
    out = cr.refine_candidates(
        [_row()],
        client=_Boom(ChatError("LLM_AUTH", "大模型鉴权失败", "invalid api key", 401)),
        **base,
    )
    assert out["refined"] == 0 and out["failed"] == 1
    assert any("精析请求失败" in n for n in out["notes"])


def test_manual_clip_refine_default_text_model_fails_with_guiding_error_in_job(
    service, monkeypatch
):
    proj = _project_with_transcript(service, "纯文本默认模型项目")
    cand = service.repo.candidate_insert(
        proj["id"], kind="highlight", start_ms=0, end_ms=9000, score=55, title="旧标题"
    )
    source = Path(service.cfg.media_root) / "纯文本默认模型项目" / "src.mp4"
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_bytes(b"fake-video")
    service.repo.asset_upsert(proj["id"], "source", str(source))
    service.cfg.llm.tasks.vision = ""
    service.cfg.llm.model = "deepseek-text-only"

    class _RejectImagesClient:
        model = "deepseek-text-only"

        def require(self):
            return None

        def chat(self, *_a, **_k):
            raise ChatError(
                "LLM_BAD_REQUEST",
                "大模型拒绝了这次请求（模型名或参数不对）",
                '{"error":{"message":"This model does not support image_url"}}',
                400,
            )

    monkeypatch.setattr(service, "_llm_client", lambda task="": _RejectImagesClient())
    monkeypatch.setattr(service, "_ffmpeg", _StaticFFmpeg())
    _patch_no_audio(monkeypatch)

    submitted = service.dispatch("clip.refine", {"candidate_id": cand["id"]})
    assert submitted["ok"] is True, submitted
    done = _wait_job(service, submitted["data"]["job"]["id"])
    assert done["status"] == "failed"
    assert done["error_code"] == "LLM_BAD_REQUEST"
    msg = str(done["error_message"] or "")
    assert "当前默认模型（deepseek-text-only）不支持图像输入" in msg
    assert "按任务指定模型" in msg and "图像理解（视觉精析）" in msg

    # 直接走 _refine_job 验证结构化 msg_code / msg_params 随 WBError 载荷透出。
    with pytest.raises(WBError) as caught:
        service._refine_job(_ctx(), {"candidate_id": cand["id"]})
    payload = caught.value.to_payload()
    assert payload["msg_code"] == "err.VISION_DEFAULT_MODEL_NOT_MULTIMODAL"
    assert payload["msg_params"]["model"] == "deepseek-text-only"


def test_configured_task_vision_rejecting_images_gets_task_specific_guidance(service, monkeypatch):
    service.cfg.llm.tasks.vision = "specific-text-only-vl"
    proj = _project_with_transcript(service, "指定模型拒收图像")
    source = Path(service.cfg.media_root) / "指定模型拒收图像" / "src.mp4"
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_bytes(b"fake-video")
    service.repo.asset_upsert(proj["id"], "source", str(source))

    class _RejectClient:
        def chat(self, *_a, **_k):
            raise ChatError("LLM_BAD_REQUEST", "HTTP 422", "image_url not supported by model", 422)

    monkeypatch.setattr(
        service, "_vision_client", lambda: (_RejectClient(), "specific-text-only-vl")
    )
    monkeypatch.setattr(service, "_ffmpeg", _StaticFFmpeg())
    _patch_no_audio(monkeypatch)
    with pytest.raises(WBError) as caught:
        service._refine_rows_with_vision(_ctx(), proj["id"], [_row()], SEGS, flag=True, manual=True)
    err = caught.value
    assert err.msg_code == "err.VISION_TASK_MODEL_NOT_MULTIMODAL"
    assert "specific-text-only-vl" in err.message
    assert "不支持图像输入" in err.message


def test_vision_copy_is_aligned_across_module_desc():
    desc = task_modes.MODULE_SPECS["clip.refine"]["desc"]
    assert "跟随默认模型" in desc and "需支持看图" in desc


# ------------------------------------------------------------- #2 事件载荷


def test_job_events_carry_pipeline_id_and_type_for_child_jobs(service):
    events: list[tuple[str, dict]] = []

    def sink(name: str, body: str) -> None:
        events.append((name, json.loads(body)))

    service.events.set_sink(sink)

    def handler(ctx, _payload):
        ctx.progress(0.5, "进行中")
        return {"ok": True}

    service.jobs.register("batch1.child", handler)
    with service.jobs.bind_pipeline("pipe-b1-001"):
        job = service.jobs.submit("batch1.child", None, {"step": "transcribe"})
    done = _wait_job(service, job["id"])
    assert done["status"] == "succeeded"
    service.events._flush_due()

    created = [
        p for n, p in events if n == "job.created" and (p.get("job") or {}).get("id") == job["id"]
    ]
    assert created and created[0]["job"]["pipeline_id"] == "pipe-b1-001"
    assert created[0]["job"]["payload"]["pipeline_id"] == "pipe-b1-001"

    updates = [
        p
        for n, p in events
        if n == "job.updated" and p.get("id") == job["id"] and p.get("pipeline_id") == "pipe-b1-001"
    ]
    assert updates and all(p.get("type") == "batch1.child" for p in updates)

    finished = [p for n, p in events if n == "job.finished" and p.get("id") == job["id"]]
    assert finished and finished[-1]["pipeline_id"] == "pipe-b1-001"
    assert finished[-1]["type"] == "batch1.child"
    assert finished[-1]["job"]["pipeline_id"] == "pipe-b1-001"
    service.events.set_sink(None)


def test_pipeline_run_tracker_emits_waiting_review_edges_in_job_updated(service):
    events: list[tuple[str, dict]] = []

    def sink(name: str, body: str) -> None:
        events.append((name, json.loads(body)))

    service.events.set_sink(sink)
    pipeline_id = "pipe-wr-b1"
    service.repo.job_create(pipeline_id, "pipeline.run", None, {"title": "测试模式"})
    run = PipelineRunTracker(
        service.pipelines,
        pipeline_id,
        mode_id="m1",
        mode_name="测试模式",
        steps=[{"module": "clip.review", "title": "人工挑片", "project_id": "proj-wr"}],
        project_ids=["proj-wr"],
    )
    review_item = {
        "review_id": "rev-b1-1",
        "pipeline_id": pipeline_id,
        "project_id": "proj-wr",
        "project_title": "等待挑片的视频",
        "candidate_count": 6,
    }
    run.enter_waiting_review("proj-wr", review_item)
    run.leave_waiting_review("proj-wr", status="succeeded", stage="已确认")

    updated = [p for n, p in events if n == "job.updated" and p.get("id") == pipeline_id]
    waiting_updates = [p for p in updated if p.get("result", {}).get("waiting_review") is True]
    assert waiting_updates, updated
    first = waiting_updates[0]
    assert first["type"] == "pipeline.run"
    assert first["pipeline_id"] == pipeline_id
    assert first["result"]["pending_reviews"][0]["project_id"] == "proj-wr"
    assert first["result"]["pending_reviews"][0]["review_id"] == "rev-b1-1"

    leaving = updated[-1]
    assert leaving["result"]["waiting_review"] is False
    assert leaving["result"]["pending_reviews"] == []
    service.events.set_sink(None)
