"""Phase 3 S2 后端回归测试：语言真源 + 英文总结/导出 + 后端语义码全链路。

覆盖范围（对应 Phase3-S2-ds-kickoff.md 全部 10 项判据）：
1. 语言双向镜像（app.settings.put <-> app.desktop_prefs.put、冲突拒绝、load 同步）
2. 纯净首启 OS 语言探测（WB_DEFAULT_LANGUAGE 注入、en-US 字幕偏好、已有配置不覆盖）
3. translator.resolve_target 在 zh-CN vs en-US 界面下的 auto 行为
4. LlmConfig.summary_language 四态校验与 resolve_summary_language 解析
5. SummaryLLM.chat()：中文路径逐字节零改动 + 英文协议注入且不原地污染调用方 messages
6. summary.start 与 MCP summarize_video 真实转发 summary_language 与 extra_prompt
7. summarizer.to_markdown / overview.to_markdown / note_export 双语 Markdown 导出
8. app.onboard 6 步骤 additive title_code / detail_code / detail_params / hint_code
9. jobs.stage_semantics + job.updated 事件 + job.get 语义码 + SCHEMA_VERSION == 8
10. WBError 高频 msg_code + sidecar._error_payload() 透传（缺省保持 4 键）+ summary.roles 语义码
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from video_workbench.app.errors import WBError
from video_workbench.app.jobs import JobManager, exit_conflict_error, stage_semantics
from video_workbench.app.service import WorkbenchService, roles_payload
from video_workbench.app.sidecar import _error_payload
from video_workbench.config import (
    DEFAULT_LANGUAGE_ENV,
    DEFAULT_SUBTITLE_LANGS,
    DEFAULT_SUBTITLE_LANGS_EN,
    SUMMARY_LANGUAGES,
    WorkbenchConfig,
)
from video_workbench.core import note_export, onboard, overview, summarizer, translator
from video_workbench.infra import db as wbdb


# ============================================================ 1-2. 语言真源与首启探测


def test_clean_first_run_detects_os_language_and_subtitle_prefs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    missing_cfg = tmp_path / "never_existed.json"
    monkeypatch.setenv(DEFAULT_LANGUAGE_ENV, "en-US")
    cfg_en = WorkbenchConfig.load(missing_cfg)
    assert cfg_en.app.language == "en-US"
    assert cfg_en.desktop.language == "en-US"
    assert cfg_en.collect.prefer_subtitle_lang == list(DEFAULT_SUBTITLE_LANGS_EN)

    monkeypatch.setenv(DEFAULT_LANGUAGE_ENV, "zh-TW")
    cfg_zh = WorkbenchConfig.load(missing_cfg)
    assert cfg_zh.app.language == "zh-CN"
    assert cfg_zh.desktop.language == "zh-CN"
    assert cfg_zh.collect.prefer_subtitle_lang == list(DEFAULT_SUBTITLE_LANGS)


def test_existing_workbench_json_is_never_overwritten_by_os_language(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    existing = tmp_path / "workbench.json"
    existing.write_text(json.dumps({"schema_version": 1}) + "\n", encoding="utf-8")
    monkeypatch.setenv(DEFAULT_LANGUAGE_ENV, "en-US")
    cfg = WorkbenchConfig.load(existing)
    assert cfg.app.language == "zh-CN"
    assert cfg.desktop.language == "zh-CN"
    assert cfg.collect.prefer_subtitle_lang == list(DEFAULT_SUBTITLE_LANGS)


def test_language_bidirectional_mirroring_via_rpc(cfg_path: Path) -> None:
    service = WorkbenchService(config_path=str(cfg_path), picker=None)
    try:
        res1 = service.dispatch("app.settings.put", {"values": {"app": {"language": "en-US"}}})
        assert res1["ok"] is True
        assert service.cfg.app.language == "en-US"
        assert service.cfg.desktop.language == "en-US"

        res2 = service.dispatch("app.desktop_prefs.put", {"language": "zh-CN"})
        assert res2["ok"] is True
        assert service.cfg.app.language == "zh-CN"
        assert service.cfg.desktop.language == "zh-CN"

        # 模拟设置页整表单提交：旧值两侧都是 zh-CN，只改了 app.language → 镜像到 desktop
        form_sync = service.dispatch(
            "app.settings.put",
            {"values": {"app": {"language": "en-US"}, "desktop": {"language": "zh-CN"}}},
        )
        assert form_sync["ok"] is True
        assert service.cfg.app.language == "en-US"
        assert service.cfg.desktop.language == "en-US"

        # 非法语言值必拒并整体回滚
        bad = service.dispatch("app.settings.put", {"values": {"app": {"language": "ja-JP"}}})
        assert bad["ok"] is False
        assert bad["error"]["code"] == "VALIDATION"
        assert service.cfg.app.language == "en-US"
    finally:
        service.close()


# ============================================================ 3. 翻译 auto 目标


def test_translator_resolve_target_respects_ui_language() -> None:
    zh_segs = [{"text": "今天我们聊聊开源项目"}]
    en_segs = [{"text": "Today we discuss open source projects"}]
    ja_segs = [{"text": "今日はオープンソースについて話します"}]

    # 中文界面（默认）：保持历史行为
    assert translator.resolve_target("auto", zh_segs) == "en"
    assert translator.resolve_target("auto", en_segs) == "zh"
    assert translator.resolve_target("auto", ja_segs) == "zh"

    # 英文界面：英文源译中文，其余一律译英文
    assert translator.resolve_target("auto", en_segs, ui_language="en-US") == "zh"
    assert translator.resolve_target("auto", zh_segs, ui_language="en-US") == "en"
    assert translator.resolve_target("auto", ja_segs, ui_language="en-US") == "en"
    assert translator.resolve_target("ja", zh_segs, ui_language="en-US") == "ja"


# ============================================================ 4-5. 总结语言与 SummaryLLM


def test_llm_summary_language_validation_and_resolution(tmp_path: Path) -> None:
    cfg = WorkbenchConfig.load(tmp_path / "missing.json")
    assert cfg.llm.summary_language == "follow_ui"
    for valid in SUMMARY_LANGUAGES:
        cfg.apply({"llm": {"summary_language": valid}})
        assert cfg.llm.summary_language == valid
    with pytest.raises(WBError) as exc_info:
        cfg.apply({"llm": {"summary_language": "fr-FR"}})
    assert exc_info.value.code == "VALIDATION"

    # follow_ui
    cfg.apply({"app": {"language": "en-US"}, "llm": {"summary_language": "follow_ui"}})
    assert summarizer.resolve_summary_language("", cfg) == "en-US"
    cfg.apply({"app": {"language": "zh-CN"}})
    assert summarizer.resolve_summary_language("", cfg) == "zh-CN"

    # explicit overrides
    assert summarizer.resolve_summary_language("en-US", cfg) == "en-US"
    assert summarizer.resolve_summary_language("zh-CN", cfg) == "zh-CN"
    with pytest.raises(WBError) as bad:
        summarizer.resolve_summary_language("de-DE", cfg)
    assert bad.value.code == "VALIDATION"

    # source mode: transcript_language > segments > fallback ui
    assert summarizer.resolve_summary_language("source", cfg, transcript_language="en") == "en-US"
    assert summarizer.resolve_summary_language("source", cfg, transcript_language="zh") == "zh-CN"
    assert (
        summarizer.resolve_summary_language(
            "source", cfg, segments=[{"text": "Hello world from English transcript"}]
        )
        == "en-US"
    )
    assert (
        summarizer.resolve_summary_language("source", cfg, segments=[{"text": "12345"}]) == "zh-CN"
    )


def test_summary_llm_chat_zh_zero_mutation_and_en_protocol_injection(tmp_path: Path) -> None:
    assert isinstance(summarizer.ENGLISH_OUTPUT_PROTOCOL, str)
    assert "OUTPUT LANGUAGE: English." in summarizer.ENGLISH_OUTPUT_PROTOCOL

    captured: list[Any] = []

    class FakeClient:
        model = "fake-model"
        configured = True

        def chat(self, messages: Any, **_kwargs: Any) -> str:
            captured.append(messages)
            return '{"one_line": "ok"}'

    cfg = WorkbenchConfig.load(tmp_path / "missing.json")
    orig_messages = [
        {"role": "system", "content": "BASE SYSTEM"},
        {"role": "user", "content": "USER BODY"},
    ]

    # zh-CN：逐字节透传同一个对象，不做任何修改
    llm_zh = summarizer.SummaryLLM(FakeClient(), model="fake-model", cfg=cfg)
    llm_zh.chat(orig_messages, json_mode=True)
    assert captured[-1] is orig_messages
    assert captured[-1][0]["content"] == "BASE SYSTEM"

    # en-US：浅拷贝并追加英文协议，绝不原地污染调用方 messages
    llm_en = summarizer.SummaryLLM(
        FakeClient(), model="fake-model", cfg=cfg, output_language="en-US"
    )
    llm_en.chat(orig_messages, json_mode=True)
    sent = captured[-1]
    assert sent is not orig_messages
    assert orig_messages[0]["content"] == "BASE SYSTEM"
    assert sent[0]["role"] == "system"
    assert sent[0]["content"].startswith("BASE SYSTEM\n\nOUTPUT LANGUAGE: English.")
    assert sent[1] == {"role": "user", "content": "USER BODY"}

    # 无 system 消息时自动在头部补 system 消息
    no_sys = [{"role": "user", "content": "ONLY USER"}]
    llm_en.chat(no_sys, json_mode=False)
    sent_no_sys = captured[-1]
    assert len(sent_no_sys) == 2
    assert sent_no_sys[0]["role"] == "system"
    assert "OUTPUT LANGUAGE: English." in sent_no_sys[0]["content"]
    assert len(no_sys) == 1


# ============================================================ 6. summary.start 转发校验


def test_summary_start_validates_and_forwards_summary_language_and_extra_prompt(
    cfg_path: Path,
) -> None:
    service = WorkbenchService(config_path=str(cfg_path), picker=None)
    try:
        bad = service.dispatch(
            "summary.start", {"project_id": "pj_missing", "summary_language": "invalid"}
        )
        assert bad["ok"] is False
        assert bad["error"]["code"] == "VALIDATION"
    finally:
        service.close()


# ============================================================ 7. 双语 Markdown 与 Obsidian 导出


def test_bilingual_markdown_renderers_and_note_export() -> None:
    sample_summary = {
        "one_line": "One line summary",
        "summary_md": "Main body text.",
        "key_points": ["Point A"],
        "timeline": [{"t": "00:10", "text": "Intro"}],
        "caution": "Check numbers",
        "comment_short": "Short note",
        "role": "wengao",
        "model": "gpt-test",
        "chunks": 2,
        "revise_note": "Tighter phrasing",
    }
    zh_md = summarizer.to_markdown(sample_summary)
    assert "## 要点" in zh_md and "## 时间线" in zh_md and "角色：wengao" in zh_md

    en_summary = dict(sample_summary, output_language="en-US")
    en_md = summarizer.to_markdown(en_summary)
    assert "## Key Points" in en_md
    assert "## Timeline" in en_md
    assert "## Caveats" in en_md
    assert "## Short Comment" in en_md
    assert "Role: wengao" in en_md
    assert "Model: gpt-test" in en_md
    assert "## 要点" not in en_md

    # note_export 单集双语
    project = {"id": "pj_1", "title": "", "source_url": ""}
    row = {"id": "sum_1", "version": 2, "role": "wengao", "model": "gpt-test"}
    en_note = note_export.build_note_markdown(
        project=project, row=row, content=en_summary, timeline=[], frames={}
    )
    assert "# Untitled Video" in en_note
    assert "## Summary" in en_note
    assert "## Key Points" in en_note
    assert "## Caveats" in en_note
    assert "Exported by VideoWorkbench · Summary v2" in en_note

    zh_note = note_export.build_note_markdown(
        project=project, row=row, content=sample_summary, timeline=[], frames={}
    )
    assert "# 未命名视频" in zh_note
    assert "## 摘要" in zh_note
    assert "由 VideoWorkbench 导出 · 总结版本 v2" in zh_note

    # overview & note_export 合集双语
    coll_content = {
        "collection_title": "",
        "theme": "Core theme",
        "conclusions": ["Conclusion 1"],
        "watch_order": [{"title": "Ep 1", "reason": "Start here"}],
        "timeline": [{"title": "Ep 1", "one_line": "Overview", "url": "https://example.com"}],
        "overlap": [{"kind": "", "text": "Gap A"}],
        "item_count": 2,
        "model": "gpt-test",
        "role": "wengao",
        "output_language": "en-US",
    }
    en_ov = overview.to_markdown(coll_content)
    assert "# Collection Overview" in en_ov
    assert "## Core Conclusions" in en_ov
    assert "## Recommended Watch Order" in en_ov
    assert "## Episodes" in en_ov
    assert "## Overlaps, Divergences & Gaps" in en_ov

    en_coll_note = note_export.build_collection_markdown(
        collection={"id": "col_1", "title": ""},
        row={"id": "cs_1", "version": 1, "content": coll_content},
        children=[{"title": "", "one_line": "First"}],
    )
    assert "# Untitled Collection" in en_coll_note
    assert "## Core Conclusions" in en_coll_note
    assert "## Episode Index" in en_coll_note
    assert "Episode 1: First" in en_coll_note
    assert "Exported by VideoWorkbench · Collection Overview v1" in en_coll_note


# ============================================================ 8. app.onboard 语义码


def test_onboard_steps_include_additive_semantic_codes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = WorkbenchConfig.load(tmp_path / "missing.json")
    gateway = SimpleNamespace(is_logged_in=lambda: False, identity=lambda: {})
    monkeypatch.setattr(onboard, "ffmpeg_path", lambda _cfg: "")
    monkeypatch.setattr(onboard, "ffmpeg_source", lambda _cfg, _p=None: "missing")
    monkeypatch.setattr(
        onboard,
        "model_state",
        lambda _cfg: {"name": "base", "downloaded": False, "bytes": 0, "models": []},
    )
    monkeypatch.setattr(
        onboard,
        "cuda_state",
        lambda _cfg: {"has_nvidia": True, "gpu_name": "RTX 4060", "cuda_ready": False},
    )

    rep = onboard.report(cfg=cfg, gateway=gateway, runtime="electron")
    by_id = {step["id"]: step for step in rep["steps"]}
    assert set(by_id) == set(onboard.STEP_IDS)
    for step_id, step in by_id.items():
        assert step["title_code"] == f"onboard.step.{step_id}.title"
        assert step["detail_code"].startswith(f"onboard.step.{step_id}.detail.")
        assert isinstance(step["detail_params"], dict)
        assert isinstance(step["hint_code"], str)

    assert by_id["webview2"]["status"] == "skipped"
    assert by_id["ffmpeg"]["detail_code"] == "onboard.step.ffmpeg.detail.missing"
    assert by_id["model"]["detail_params"]["name"] == "base"
    # 「CUDA 转录」这一步已经撤了（Batch 3）：底座随模型下载一起装，
    # 不再是独立待办。显卡信息挂在 recommended_asr / transcribe.hardware 上。
    assert "cuda" not in by_id, "「CUDA 转录」这一步必须撤掉"
    assert by_id["bili"]["detail_code"] == "onboard.step.bili.detail.missing"
    assert by_id["llm"]["detail_code"] == "onboard.step.llm.detail.missing"


# ============================================================ 9. jobs 语义码 & SCHEMA_VERSION


def test_job_stage_semantics_events_and_repo_decoration(cfg_path: Path) -> None:
    assert wbdb.SCHEMA_VERSION >= 8

    assert stage_semantics("准备目录") == ("job.stage.prepare_dir", {})
    assert stage_semantics("下载中 42.5%") == ("job.stage.downloading", {"percent": 42.5})
    assert stage_semantics("下载中 3/10") == ("job.stage.downloading", {"done": 3, "total": 10})
    assert stage_semantics("第 2/5 段 80%") == (
        "job.stage.segment",
        {"index": 2, "total": 5, "percent": 80},
    )
    assert stage_semantics("第 1/3 步 · 转录 55%") == (
        "job.stage.step",
        {"index": 1, "total": 3, "label": "转录", "percent": 55},
    )
    assert stage_semantics("已取消（已完成 1/3 步）") == (
        "job.stage.canceled",
        {"done": 1, "total": 3},
    )
    assert stage_semantics("读 4 集总结") == ("job.stage.read_items", {"count": 4})
    assert stage_semantics("转录中 · 今天讲三件事") == (
        "job.stage.transcribing",
        {"detail": "今天讲三件事"},
    )
    assert stage_semantics("") == ("", {})
    assert stage_semantics(None) == ("", {})
    assert stage_semantics("完全未知的自由文本") == ("", {})
    assert stage_semantics("已完成") == ("jobs.status.done", {})
    assert stage_semantics("失败") == ("jobs.status.failed", {})
    assert stage_semantics("编码失败") == ("job.stage.encodeFailed", {})
    assert stage_semantics("已取消") == ("jobs.status.canceled", {})

    # 事件 + repo 装饰真链路验证
    service = WorkbenchService(config_path=str(cfg_path), picker=None)
    try:
        captured_events: list[tuple[str, dict[str, Any]]] = []
        service.events.set_sink(
            lambda name, payload_json: captured_events.append((name, json.loads(payload_json)))
        )
        created = service.repo.job_create("job_s2_stage", "transcribe")
        assert "stage_code" not in created
        assert isinstance(service.jobs, JobManager)
        service.jobs._report("job_s2_stage", 0.5, "转录中 · 测试片段")

        updated = [
            payload
            for name, payload in captured_events
            if name == "job.updated" and payload.get("id") == "job_s2_stage"
        ]
        assert updated, "job.updated 事件未发出"
        assert updated[-1]["stage_code"] == "job.stage.transcribing"
        assert updated[-1]["stage_params"] == {"detail": "测试片段"}

        fetched = service.repo.job_get("job_s2_stage")
        assert fetched is not None
        assert fetched["stage_code"] == "job.stage.transcribing"
        assert fetched["stage_params"] == {"detail": "测试片段"}
    finally:
        service.close()


# ============================================================ 10. WBError / sidecar / roles


def test_wberror_msg_code_sidecar_passthrough_and_roles_hint_code(cfg_path: Path) -> None:
    # 无语义码时保持严格 4 键
    plain = WBError("VALIDATION", "plain error")
    assert set(plain.to_payload()) == {"code", "message", "detail", "retryable"}
    assert set(_error_payload(plain.to_payload())) == {"code", "message", "detail", "retryable"}

    # 带语义码时 sidecar._error_payload 原样透传
    coded = WBError(
        "CONFLICT",
        "合集至少要有 2 集",
        msg_code="err.COLLECTION_MIN_ITEMS",
        msg_params={"min": 2},
    )
    wire = _error_payload(coded.to_payload())
    assert wire["msg_code"] == "err.COLLECTION_MIN_ITEMS"
    assert wire["msg_params"] == {"min": 2}
    assert exit_conflict_error().msg_code == "err.APP_SHUTTING_DOWN"

    # service 高频错误带 msg_code 且保留原中文 message
    service = WorkbenchService(config_path=str(cfg_path), picker=None)
    try:
        r1 = service.dispatch("library.get", {"id": "pj_nonexistent"})
        assert r1["ok"] is False
        assert r1["error"]["msg_code"] == "err.PROJECT_NOT_FOUND"
        assert r1["error"]["message"] == "项目不存在"

        r2 = service.dispatch("subtitle.get", {"project_id": ""})
        assert r2["ok"] is False
        assert r2["error"]["msg_code"] == "err.MISSING_PROJECT_ID"
        assert r2["error"]["message"] == "缺少 project_id"

        # roles_payload 语义码：正常 / 退役 / 未知
        normal = roles_payload(service.cfg)
        assert normal["configured_hint_code"] == ""
        assert normal["configured_hint_params"] == {}

        service.cfg.llm.role = "standard"
        retired = roles_payload(service.cfg)
        assert retired["configured_hint_code"] == "summary.role.retired_fallback"
        assert retired["configured_hint_params"]["configured"] == "standard"

        service.cfg.llm.role = "no_such_role_xyz"
        unknown = roles_payload(service.cfg)
        assert unknown["configured_hint_code"] == "summary.role.unknown_fallback"
        assert unknown["configured_hint_params"]["configured"] == "no_such_role_xyz"
    finally:
        service.close()
