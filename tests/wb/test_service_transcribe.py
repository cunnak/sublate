"""转录相关 RPC 的装配测试（P2-01 的接口面）。

只验接线：参数放不放行、任务交给谁、模型状态怎么报。真转录在
``scripts/accept_p2_transcribe.py`` 里跑一次真模型。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from video_workbench.infra import models as models_mod


def err_code(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert out.get("ok") is False, out
    return out["error"]["code"]


@pytest.fixture
def spied(service, monkeypatch):
    calls: list[tuple[str, str | None, dict]] = []

    def fake_submit(job_type, project_id=None, payload=None):
        calls.append((job_type, project_id, payload or {}))
        return {"id": f"job_{len(calls)}", "type": job_type, "status": "queued", "payload": payload}

    monkeypatch.setattr(service.jobs, "submit", fake_submit)
    return calls


def make_project(
    service, tmp_path: Path, *, stage: str = "downloaded", status: str = "ready"
) -> dict:
    root = tmp_path / "media" / "UP" / "标题"
    root.mkdir(parents=True, exist_ok=True)
    (root / "source.mp4").write_bytes(b"fake")
    project = service.repo.project_create(
        title="标题", up_name="UP", root_dir=str(root), stage=stage, status=status
    )
    return project


def test_transcribe_start_creates_one_job_per_project(service, spied, tmp_path):
    first = make_project(service, tmp_path)
    second = make_project(service, tmp_path / "b")
    data = service.dispatch(
        "transcribe.start", {"project_ids": [first["id"], second["id"]], "model": "base"}
    )["data"]
    assert data["count"] == 2
    assert [c[0] for c in spied] == ["transcribe", "transcribe"]
    assert spied[0][1] == first["id"], "job 要带 project_id，重试和取消都靠它"
    assert spied[0][2]["model"] == "base"
    assert spied[0][2]["project_id"] == first["id"]


def test_transcribe_start_rejects_empty(service, spied):
    assert err_code(service, "transcribe.start", {"project_ids": []}) == "VALIDATION"
    assert spied == []


def test_transcribe_start_skips_downloading_project(service, spied, tmp_path):
    project = make_project(service, tmp_path, status="downloading")
    assert err_code(service, "transcribe.start", {"project_ids": [project["id"]]}) == "CONFLICT"
    assert spied == []


def test_transcribe_start_skips_missing_project(service, spied):
    assert err_code(service, "transcribe.start", {"project_ids": ["pj_nope"]}) == "CONFLICT"


def test_transcribe_models_lists_every_engine(service):
    """清单要跨引擎。多引擎之后这里是唯一一处"用户能看到哪些模型"。"""
    data = service.dispatch("transcribe.models", {})["data"]
    names = [i["name"] for i in data["items"]]
    # **5 个主模型，不是 9 个。** 旧清单里 Whisper 有六档（tiny / small / medium /
    # large-v3 都在），那是 CTranslate2 时代的多尺寸矩阵。CrispASR 只带两档 Whisper
    # 权重（large-v3-turbo 与 base），其余四档随矩阵一起退役。
    assert names == [
        "qwen3-asr-1.7b",
        "qwen3-asr-0.6b",
        "parakeet-tdt-0.6b-v3",
        "large-v3-turbo",
        "base",
    ]
    assert data["current"] == "large-v3-turbo"
    assert data["engine"] == "whisper"
    assert data["engines"] == ["auto", "whisper", "parakeet", "qwen3-asr"]
    assert all(i["downloaded"] is False for i in data["items"])
    # 伴生组件（对齐器 / LID / VAD）不许混进用户可见清单
    assert not {"qwen3-forced-aligner-0.6b", "lid-whisper-tiny", "silero-vad"} & set(names)


def test_transcribe_models_filters_by_engine(service):
    data = service.dispatch("transcribe.models", {"engine": "qwen3-asr"})["data"]
    assert [i["name"] for i in data["items"]] == ["qwen3-asr-1.7b", "qwen3-asr-0.6b"]
    # 配置里的 current（large-v3-turbo）不在筛选结果里，不许回报一个不存在的行
    assert data["current"] == ""
    assert data["engine_filter"] == "qwen3-asr"


def _make_model(service, name: str) -> None:
    """按新版布局造一份「已下载」的权重（含全部伴生组件）。

    ``is_downloaded`` 要求「主模型 + 全部伴生都齐了」，所以只造主权重会得到
    「明明写进去了却说没下载」这种最难查的假失败。
    """
    root = Path(service.cfg.models_root)
    found = models_mod.spec(name)
    for item in (found.name, *found.companions):
        one = models_mod.spec(item)
        target = models_mod.model_file_path(root, one.name)
        target.parent.mkdir(parents=True, exist_ok=True)
        with open(target, "wb") as handle:
            handle.truncate(one.size_bytes)


def test_transcribe_models_reports_downloaded_engines(service, tmp_path):
    _make_model(service, "base")
    data = service.dispatch("transcribe.models", {})["data"]
    assert data["downloaded_engines"] == ["whisper"]


def test_model_download_skips_when_present_and_the_runtime_is_ready(
    service, spied, tmp_path, monkeypatch
):
    """权重齐了**且底座就绪**才空返。

    两个条件缺一不可：``model.download`` 是「下模型 + 顺手装底座」二合一，底座没装
    时它还有活要干。
    """
    _make_model(service, "base")
    monkeypatch.setattr(service, "_runtime_status", lambda: {"ready": True})
    data = service.dispatch("transcribe.model.download", {"name": "base"})["data"]
    assert data["downloaded"] is True and data["job"] is None
    assert spied == [], "已下载且底座就绪就不该建任务"


def test_model_download_still_submits_when_the_runtime_is_missing(
    service, spied, tmp_path, monkeypatch
):
    """**权重在盘上、但底座没装 ⇒ 仍要提交 job。**

    这是本地导入那一类机器：``transcribe.model.import`` 只拷权重、不碰底座。旧写法
    只看权重就空返，用户点「下载模型」得到「已下载」，然后点转录撞上「底座未安装」
    ——而按钮上写的就是下载，他没有任何理由怀疑是底座。
    """
    _make_model(service, "base")
    monkeypatch.setattr(service, "_runtime_status", lambda: {"ready": False})
    data = service.dispatch("transcribe.model.download", {"name": "base"})["data"]
    assert data["downloaded"] is True, "权重确实在盘上，这个事实要如实报"
    assert data["job"] is not None, "底座没装却空返了 job——用户永远装不上底座"
    assert spied and spied[0][0] == "model.download"
    assert spied[0][2]["name"] == "base"


def test_model_download_submits_job(service, spied):
    data = service.dispatch("transcribe.model.download", {"name": "qwen3-asr-0.6b"})["data"]
    assert data["downloaded"] is False
    assert spied and spied[0][0] == "model.download"
    assert spied[0][2]["name"] == "qwen3-asr-0.6b"


def test_model_download_rejects_unknown(service, spied):
    assert err_code(service, "transcribe.model.download", {"name": "whisper-9000"}) == "UNSUPPORTED"


def test_model_remove_requires_name(service):
    assert err_code(service, "transcribe.model.remove", {"name": ""}) == "VALIDATION"


def test_transcribe_cancel_delegates(service, monkeypatch):
    seen: list[str] = []

    def fake_cancel(job_id):
        seen.append(job_id)
        return {"id": job_id, "status": "canceled"}

    monkeypatch.setattr(service.jobs, "cancel", fake_cancel)
    data = service.dispatch("transcribe.cancel", {"id": "job_1"})["data"]
    assert data["status"] == "canceled" and seen == ["job_1"]


def test_library_get_exposes_transcript_meta(service, tmp_path):
    project = make_project(service, tmp_path)
    data = service.dispatch("library.get", {"id": project["id"]})["data"]
    assert data["project"]["transcript"] is None
    assert data["project"]["has_transcript"] is False

    service.repo.transcript_upsert(
        project["id"],
        segments=[{"id": "s1", "text": "hi"}],
        language="zh",
        model="tiny",
        srt_path="x.srt",
    )
    data = service.dispatch("library.get", {"id": project["id"]})["data"]
    meta = data["project"]["transcript"]
    assert meta["segments"] == 1 and meta["language"] == "zh"
    assert "segments_json" not in meta, "列表接口不该把整段字幕吐给前端"


def test_app_info_reports_the_asr_runtime(service):
    """``deps`` 里报的是**推理底座装好没有**，不是某个 Python 包在不在。

    Batch 3 之后不再安装 ``faster_whisper``，继续用 ``find_spec`` 判它会**恒为 False**，
    底栏就一直挂着「缺少 faster-whisper」——那是个真 bug，不是文案问题。新键叫
    ``asr_runtime``；旧键保留并指向同一个值，读它的旧代码拿到的布尔也终于是对的。
    """
    data = service.dispatch("app.info", {})["data"]
    assert "asr_runtime" in data["deps"]
    assert "faster_whisper" in data["deps"], "旧键不许删：外部脚本按它读"
    assert data["deps"]["asr_runtime"] == data["deps"]["faster_whisper"], (
        "两个键必须同源，否则界面和诊断包会报出互相矛盾的两句话"
    )
    assert models_mod.DEFAULT_MODEL == "large-v3-turbo"


# ----------------------------------------------------------------- 源语言


def test_transcribe_start_rejects_unknown_language(service, spied, tmp_path):
    project = make_project(service, tmp_path)
    code = err_code(
        service, "transcribe.start", {"project_ids": [project["id"]], "language": "zh-CN"}
    )
    assert code == "VALIDATION"
    assert spied == [], "校验必须发生在提交任务之前，否则队列里会多一条注定失败的 job"


def test_transcribe_start_normalizes_language_into_payload(service, spied, tmp_path):
    project = make_project(service, tmp_path)
    service.dispatch("transcribe.start", {"project_ids": [project["id"]], "language": " ZH "})
    assert spied[0][2]["language"] == "zh", "大小写和空格要在入口吃掉，下游只认裸码"


def test_transcribe_start_keeps_auto_empty(service, spied, tmp_path):
    project = make_project(service, tmp_path)
    service.dispatch("transcribe.start", {"project_ids": [project["id"]], "language": "auto"})
    assert spied[0][2]["language"] == "", "auto 归一成空串，worker 靠它切换成 None 去探测"


def test_transcribe_languages_lists_common_and_all(service):
    from video_workbench.infra import languages

    data = service.dispatch("transcribe.languages", {})["data"]
    assert data["common"][0]["code"] == ""
    assert len(data["common"]) == len(languages.COMMON)
    assert data["count"] == len(languages.CODES)
    assert len(data["all"]) > 50, "长尾要给全，用户在弹窗里可能就要那一个"
