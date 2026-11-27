# -*- coding: utf-8 -*-
"""字幕导出 RPC（P2-06）：三种格式落盘 + 内嵌字幕任务。

这一版是重写的。上一版没跑起来的原因就两条，写在这里防止再犯：
  1. 我以为有 ``subtitles.parse_srt`` / ``format_ass(lines=..., font=...)``——
     实际 ``format_srt`` 在 ``core/transcriber.py``，``format_ass`` 收 segments 列表；
  2. 我断言「软字幕走 FFmpeg.run、硬字幕走 Popen」——实际两条都在
     ``infra/ffmpeg.py`` 的 ``subtitle_filter`` 之后统一交给一个 ``video.export`` 任务，
     RPC 这层只看得到提交的 payload。
"""

from __future__ import annotations

import os
from pathlib import Path

import yaml

from video_workbench.config import WorkbenchConfig, read_ext
from video_workbench.core.subtitles import format_ass, normalize

SEGS = [
    {"start_ms": 0, "end_ms": 2000, "text": "第一句"},
    {"start_ms": 2500, "end_ms": 5000, "text": "第二句"},
    {"start_ms": 6000, "end_ms": 9000, "text": "第三句"},
]


def make_project(service, tmp_path: Path) -> dict:
    root = tmp_path / "media" / "UP" / "标题"
    root.mkdir(parents=True, exist_ok=True)
    items = normalize(SEGS)
    project = service.repo.project_create(
        title="标题", up_name="UP", root_dir=str(root), stage="transcribed"
    )
    service.repo.transcript_upsert(
        project["id"],
        segments=items,
        language="zh",
        model="tiny",
        srt_path=str(root / "transcript.srt"),
    )
    return project


def add_source(service, project: dict, tmp_path: Path) -> Path:
    src = tmp_path / "media" / "UP" / "标题" / "source.mp4"
    src.write_bytes(b"x" * 1024)  # 只为让「源文件在」成立，不真跑 ffmpeg
    service.repo.asset_upsert(project["id"], "source", str(src), size=1024)
    return src


def rpc(service, method, params=None):
    out = service.router.dispatch(method, params or {}, "test")
    assert out.get("ok") is True, out
    return out["data"]


def style_field(text: str, index: int) -> int:
    line = next(raw for raw in text.splitlines() if raw.startswith("Style:"))
    return int(line.split(",")[index])


# ------------------------------------------------------------------ 文本格式
def test_export_writes_srt_vtt_ass(service, tmp_path):
    project = make_project(service, tmp_path)
    data = rpc(
        service, "subtitle.export", {"project_id": project["id"], "formats": ["srt", "vtt", "ass"]}
    )
    by_fmt = {f["format"]: Path(f["path"]) for f in data["files"]}
    assert set(by_fmt) == {"srt", "vtt", "ass"}, sorted(by_fmt)
    assert by_fmt["srt"].read_text(encoding="utf-8").count("-->") == 3
    assert "WEBVTT" in by_fmt["vtt"].read_text(encoding="utf-8")
    assert by_fmt["ass"].read_text(encoding="utf-8").count("Dialogue:") == 3
    # 落在项目 export/ 下，文件名带语言标记（无译文时是 orig）
    assert by_fmt["srt"].parent.name == "export"
    assert by_fmt["srt"].name == "subtitle.orig.srt"


def test_mode_none_does_not_create_a_job(service, tmp_path):
    project = make_project(service, tmp_path)
    data = rpc(service, "subtitle.export", {"project_id": project["id"], "formats": ["srt"]})
    assert data["mode"] == "none" and data["job_id"] == ""


def test_ass_font_scales_with_height(service, tmp_path):
    """720 是基准：1080 的字号必须是 1.5 倍，否则大屏上字幕会小成一坨。"""
    assert style_field(format_ass(normalize(SEGS), height=720), 2) == 54
    assert style_field(format_ass(normalize(SEGS), height=1080), 2) == 81
    project = make_project(service, tmp_path)
    data = rpc(
        service,
        "subtitle.export",
        {"project_id": project["id"], "formats": ["ass"], "height": 1080},
    )
    text = Path(data["files"][0]["path"]).read_text(encoding="utf-8")
    # v2 的参考画布是 1080P，内置 default 主字号就是 72，1080 下缩放系数 1.0
    assert style_field(text, 2) == 72
    assert data["height"] == 1080


def test_export_always_produces_ass_for_embed(service, tmp_path):
    """软/硬字幕必须有 ASS 源；只勾 srt 时后端会补一份 ass，不让人对着黑屏猜。"""
    project = make_project(service, tmp_path)
    add_source(service, project, tmp_path)
    data = rpc(
        service,
        "subtitle.export",
        {"project_id": project["id"], "formats": ["srt"], "mode": "soft"},
    )
    assert {f["format"] for f in data["files"]} == {"srt", "ass"}, data["files"]


def test_export_without_transcript_is_conflict(service, tmp_path):
    project = service.repo.project_create(
        title="空", root_dir=str(tmp_path / "none"), stage="downloaded"
    )
    out = service.router.dispatch(
        "subtitle.export", {"project_id": project["id"], "formats": ["srt"]}, "test"
    )
    assert out["ok"] is False and out["error"]["code"] == "CONFLICT", out


def test_export_unknown_project_is_not_found(service):
    out = service.router.dispatch(
        "subtitle.export", {"project_id": "pj_不存在", "formats": ["srt"]}, "test"
    )
    assert out["ok"] is False and out["error"]["code"] == "NOT_FOUND", out


def test_export_needs_a_form(service):
    out = service.router.dispatch("subtitle.export", {"project_id": "pj_x", "formats": []}, "test")
    assert out["ok"] is False and out["error"]["code"] == "VALIDATION", out


# -------------------------------------------------------------------- 内嵌
def test_soft_subtitle_submits_mov_text_job(service, tmp_path, monkeypatch):
    seen = {}
    monkeypatch.setattr(
        service.jobs, "submit", lambda *a, **k: seen.update(args=a) or {"id": "job_soft"}
    )
    project = make_project(service, tmp_path)
    src = add_source(service, project, tmp_path)
    data = rpc(
        service,
        "subtitle.export",
        {"project_id": project["id"], "formats": ["ass"], "mode": "soft"},
    )
    assert data["job"]["id"] == "job_soft"
    job_type, project_arg, payload = seen["args"][:3]
    assert job_type == "video.export" and project_arg == project["id"]
    assert payload["mode"] == "soft"
    assert Path(payload["subtitle"]).suffix == ".ass"
    assert payload["source"] == str(src)
    assert Path(payload["output"]).parent == src.parent / "export"


def test_hard_subtitle_submits_same_job_with_hard_mode(service, tmp_path, monkeypatch):
    seen = {}
    monkeypatch.setattr(
        service.jobs, "submit", lambda *a, **k: seen.update(args=a) or {"id": "job_hard"}
    )
    project = make_project(service, tmp_path)
    add_source(service, project, tmp_path)
    rpc(
        service,
        "subtitle.export",
        {"project_id": project["id"], "formats": ["ass"], "mode": "hard"},
    )
    payload = seen["args"][2]
    assert payload["mode"] == "hard", payload
    # 硬字幕的滤镜选型归 subtitle_filter（.ass→ass=，其余→subtitles=），这层只交文件
    assert Path(payload["subtitle"]).is_file()


def test_embed_without_source_video_is_not_found(service, tmp_path):
    project = make_project(service, tmp_path)
    out = service.router.dispatch(
        "subtitle.export", {"project_id": project["id"], "formats": ["ass"], "mode": "soft"}, "test"
    )
    assert out["ok"] is False and out["error"]["code"] == "NOT_FOUND", out
    assert "源视频" in out["error"]["message"], out["error"]


# ---------------------------------------------------------------- 自定义导出目录


def test_global_export_dir_writes_prefixed_files_and_unique_path_on_collision(
    service, tmp_path, tmp_path_factory, monkeypatch
):
    export_dir = tmp_path_factory.mktemp("global_export")
    rpc(service, "app.settings.put", {"values": {"storage": {"export_dir": str(export_dir)}}})
    monkeypatch.setattr(type(service._ffmpeg), "available", property(lambda _self: True))
    monkeypatch.setattr(
        service._ffmpeg,
        "probe",
        lambda _path: type("Info", (), {"height": 1080})(),
    )

    submitted: list[dict] = []
    monkeypatch.setattr(
        service.jobs,
        "submit",
        lambda job_type, pid, payload: (
            submitted.append({"type": job_type, "project_id": pid, "payload": payload})
            or {"id": f"job_{len(submitted)}"}
        ),
    )

    project = make_project(service, tmp_path)
    add_source(service, project, tmp_path)

    first = rpc(
        service,
        "subtitle.export",
        {"project_id": project["id"], "formats": ["srt", "ass"], "mode": "soft"},
    )
    assert first["out_dir"] == str(export_dir)
    assert first["custom_dir"] is True
    first_by_fmt = {f["format"]: Path(f["path"]) for f in first["files"]}
    assert first_by_fmt["srt"].parent == export_dir
    assert first_by_fmt["srt"].name == "标题.orig.srt"
    assert first_by_fmt["ass"].name == "标题.orig.ass"
    first_srt_text = first_by_fmt["srt"].read_text(encoding="utf-8")

    first_video = Path(first["output"])
    assert first_video.parent == export_dir
    assert first_video.name == "标题.1080p.soft.mp4"
    assert submitted[0]["payload"]["output"] == str(first_video)
    first_video.write_bytes(b"first-video-bytes")

    second = rpc(
        service,
        "subtitle.export",
        {"project_id": project["id"], "formats": ["srt"], "mode": "soft"},
    )
    second_by_fmt = {f["format"]: Path(f["path"]) for f in second["files"]}
    assert second_by_fmt["srt"].parent == export_dir
    assert second_by_fmt["srt"] != first_by_fmt["srt"]
    assert first_by_fmt["srt"].read_text(encoding="utf-8") == first_srt_text

    second_video = Path(second["output"])
    assert second_video.parent == export_dir
    assert second_video != first_video
    assert first_video.read_bytes() == b"first-video-bytes"


def test_manual_out_dir_overrides_global_export_dir(service, tmp_path, tmp_path_factory):
    global_dir = tmp_path_factory.mktemp("global_export")
    manual_dir = tmp_path_factory.mktemp("manual_export")
    rpc(service, "app.settings.put", {"values": {"storage": {"export_dir": str(global_dir)}}})
    service.picker = lambda _kind: str(manual_dir)
    rpc(service, "fs.pick", {"kind": "dir"})

    project = make_project(service, tmp_path)
    data = rpc(
        service,
        "subtitle.export",
        {
            "project_id": project["id"],
            "formats": ["srt", "ass"],
            "mode": "none",
            "out_dir": str(manual_dir),
        },
    )
    assert data["out_dir"] == str(manual_dir)
    assert data["custom_dir"] is True
    assert {Path(f["path"]).parent for f in data["files"]} == {manual_dir}
    assert list(global_dir.iterdir()) == []


def test_custom_export_dir_isolates_style_snapshot_ass(
    service, tmp_path, tmp_path_factory, monkeypatch
):
    export_dir = tmp_path_factory.mktemp("isolated_export")
    rpc(service, "app.settings.put", {"values": {"storage": {"export_dir": str(export_dir)}}})
    monkeypatch.setattr(type(service._ffmpeg), "available", property(lambda _self: True))
    monkeypatch.setattr(
        service._ffmpeg,
        "probe",
        lambda _path: type("Info", (), {"height": 720})(),
    )

    seen: dict = {}
    monkeypatch.setattr(
        service.jobs,
        "submit",
        lambda _job_type, _pid, payload: seen.update(payload=payload) or {"id": "job_iso"},
    )

    project = make_project(service, tmp_path)
    add_source(service, project, tmp_path)
    rpc(
        service,
        "subtitle.export",
        {"project_id": project["id"], "formats": ["ass"], "mode": "hard"},
    )

    job_ass = Path(seen["payload"]["subtitle"])
    assert job_ass.parent == Path(project["root_dir"]) / "export"
    assert "@" in job_ass.name and job_ass.suffix == ".ass"
    assert job_ass.is_file()
    assert not any("@" in p.name for p in export_dir.iterdir())


def test_invalid_export_dir_and_unpicked_out_dir_raise_validation_without_fallback(
    service, tmp_path, tmp_path_factory
):
    missing_dir = tmp_path_factory.mktemp("missing_parent") / "does_not_exist"
    rpc(service, "app.settings.put", {"values": {"storage": {"export_dir": str(missing_dir)}}})

    project = make_project(service, tmp_path)
    default_export_dir = Path(project["root_dir"]) / "export"

    out_missing = service.router.dispatch(
        "subtitle.export", {"project_id": project["id"], "formats": ["srt"]}, "test"
    )
    assert out_missing["ok"] is False and out_missing["error"]["code"] == "VALIDATION"
    assert not default_export_dir.exists()

    rpc(service, "app.settings.put", {"values": {"storage": {"export_dir": ""}}})
    unpicked_dir = tmp_path_factory.mktemp("unpicked_export")
    out_unpicked = service.router.dispatch(
        "subtitle.export",
        {"project_id": project["id"], "formats": ["srt"], "out_dir": str(unpicked_dir)},
        "test",
    )
    assert out_unpicked["ok"] is False and out_unpicked["error"]["code"] == "VALIDATION"
    assert not default_export_dir.exists()
    assert list(unpicked_dir.iterdir()) == []


def test_subtitle_reveal_export_allows_authorized_external_dir_while_fs_reveal_rejects(
    service, tmp_path, tmp_path_factory, monkeypatch
):
    picked_dir = tmp_path_factory.mktemp("picked_reveal")
    stranger_dir = tmp_path_factory.mktemp("stranger_reveal")
    service.picker = lambda _kind: str(picked_dir)
    rpc(service, "fs.pick", {"kind": "dir"})

    project = make_project(service, tmp_path)
    data = rpc(
        service,
        "subtitle.export",
        {
            "project_id": project["id"],
            "formats": ["srt"],
            "mode": "none",
            "out_dir": str(picked_dir),
        },
    )
    exported_file = data["files"][0]["path"]

    opened: list[str] = []
    if os.name == "nt":
        monkeypatch.setattr(os, "startfile", lambda p: opened.append(str(p)))

    res_file = rpc(service, "subtitle.reveal_export", {"path": exported_file})
    res_dir = rpc(service, "subtitle.reveal_export", {"path": str(picked_dir)})
    assert res_file["path"] == str(picked_dir)
    assert res_dir["path"] == str(picked_dir)
    if os.name == "nt":
        assert opened == [str(picked_dir), str(picked_dir)]

    # fs.reveal 白名单仍然只认工作区根目录，外部已授权导出目录会被拒
    fs_out_file = service.router.dispatch("fs.reveal", {"path": exported_file}, "test")
    assert fs_out_file["ok"] is False and fs_out_file["error"]["code"] == "VALIDATION"
    fs_out_dir = service.router.dispatch("fs.reveal", {"path": str(picked_dir)}, "test")
    assert fs_out_dir["ok"] is False and fs_out_dir["error"]["code"] == "VALIDATION"

    # subtitle.reveal_export 对未授权外部路径同样拒收
    bad_reveal = service.router.dispatch(
        "subtitle.reveal_export", {"path": str(stranger_dir)}, "test"
    )
    assert bad_reveal["ok"] is False and bad_reveal["error"]["code"] == "VALIDATION"


def test_export_dir_persists_in_sidecar_only_not_shared_yaml(service, cfg_path, tmp_path_factory):
    export_dir = tmp_path_factory.mktemp("persisted_export")
    rpc(service, "app.settings.put", {"values": {"storage": {"export_dir": str(export_dir)}}})

    shared_yaml = yaml.safe_load(Path(cfg_path).read_text(encoding="utf-8"))
    assert "export_dir" not in (shared_yaml.get("storage") or {})

    saved_ext = read_ext(cfg_path)
    assert saved_ext["storage"]["export_dir"] == str(export_dir)

    reloaded = WorkbenchConfig.load(cfg_path)
    assert reloaded.storage.export_dir == str(export_dir)
    assert reloaded.export_dir == str(export_dir.resolve())


def test_pipeline_coordinator_export_uses_global_export_dir(
    service, tmp_path, tmp_path_factory, monkeypatch
):
    export_dir = tmp_path_factory.mktemp("pipeline_export")
    rpc(service, "app.settings.put", {"values": {"storage": {"export_dir": str(export_dir)}}})
    monkeypatch.setattr(type(service._ffmpeg), "available", property(lambda _self: True))
    monkeypatch.setattr(
        service._ffmpeg,
        "probe",
        lambda _path: type("Info", (), {"height": 1080})(),
    )

    jobs_store: dict[str, dict] = {}

    def fake_submit(job_type, pid, payload):
        job_id = f"job_pipe_{len(jobs_store) + 1}"
        out_path = Path(payload["output"])
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_bytes(b"exported-mp4")
        jobs_store[job_id] = {
            "id": job_id,
            "type": job_type,
            "project_id": pid,
            "status": "succeeded",
            "result": {"output": str(out_path)},
        }
        return {"id": job_id}

    monkeypatch.setattr(service.jobs, "submit", fake_submit)
    monkeypatch.setattr(service.jobs, "get", lambda jid: jobs_store[jid])

    project = make_project(service, tmp_path)
    add_source(service, project, tmp_path)

    output = service.pipelines._export(project["id"], {"export_mode": "soft"}, "")
    out_path = Path(output)
    assert out_path.parent == export_dir
    assert out_path.name == "标题.1080p.soft.mp4"
    assert out_path.is_file()
    assert (export_dir / "标题.orig.srt").is_file()
    assert (export_dir / "标题.orig.ass").is_file()


# ------------------------------------------------------------------ 智能断句与缓存
#
# P2-05：断句结果先落成任务产物，再由用户「应用」。这里钉四件事：
# 应用能落库并留下可回滚的快照、accepted_ids 只留选中的行、skipped 任务不碰字幕、
# pending_split 横幅在应用/忽略后消失。L549 还要求旧版 kind="merge" 的改动
# 走同一条应用+回滚链路 —— 那条改动的 after 是空串，语义是「并进前一段」。


def _finish_job(service, project_id: str, job_type: str, job_id: str, result: dict) -> str:
    """造一条已成功的任务行，形状对齐 JobManager 落库后的样子。"""
    service.repo.job_create(job_id, job_type, project_id=project_id)
    service.repo.job_update(job_id, status="succeeded", result=result)
    return job_id


def _split_segments() -> list[dict]:
    return [
        {"start_ms": 0, "end_ms": 1000, "text": "第一"},
        {"start_ms": 1000, "end_ms": 2000, "text": "句。"},
        {"start_ms": 2000, "end_ms": 3000, "text": "第二句"},
        {"start_ms": 3000, "end_ms": 4000, "text": "第三句"},
    ]


def _split_result(*, before_count: int = 3) -> dict:
    return {
        "skipped": False,
        "segments": _split_segments(),
        "before_count": before_count,
        "after_count": 4,
        "long_before": 3,
        "long_after": 0,
        "failed": [],
        "estimated_timestamps": False,
        "model": "qwen-test",
    }


def test_split_apply_writes_segments_snapshot_and_job_state(service, tmp_path):
    project = make_project(service, tmp_path)
    job_id = _finish_job(
        service, project["id"], "subtitle.split", "job_split_apply", _split_result()
    )

    data = rpc(service, "subtitle.split.apply", {"project_id": project["id"], "job_id": job_id})

    assert data["applied"] == 4
    assert data["before"] == 3
    assert [seg["text"] for seg in data["segments"]] == ["第一", "句。", "第二句", "第三句"]
    assert data["stats"]["count"] == 4

    snapshot = Path(data["snapshot"])
    assert snapshot.is_file()
    payload = yaml.safe_load(snapshot.read_text(encoding="utf-8"))
    assert payload["reason"] == "subtitle.split"
    assert [seg["text"] for seg in payload["segments"]] == ["第一句", "第二句", "第三句"]

    job = service.repo.job_get(job_id)
    assert job["status"] == "succeeded"
    assert job["result"]["applied_at"] == data["applied_at"]
    assert job["result"]["applied_count"] == 4

    got = rpc(service, "subtitle.get", {"project_id": project["id"]})
    assert [seg["text"] for seg in got["segments"]] == ["第一", "句。", "第二句", "第三句"]
    assert got["pending_split"] is None


def test_split_apply_keeps_only_accepted_ids(service, tmp_path):
    project = make_project(service, tmp_path)
    job_id = _finish_job(
        service, project["id"], "subtitle.split", "job_split_accept", _split_result()
    )

    data = rpc(
        service,
        "subtitle.split.apply",
        {
            "project_id": project["id"],
            "job_id": job_id,
            "accepted_ids": ["s1", "s4"],
        },
    )

    assert data["applied"] == 2
    assert [seg["text"] for seg in data["segments"]] == ["第一", "第三句"]
    assert service.repo.job_get(job_id)["result"]["applied_count"] == 2


def test_split_apply_on_skipped_job_leaves_subtitles_alone(service, tmp_path):
    project = make_project(service, tmp_path)
    job_id = _finish_job(
        service,
        project["id"],
        "subtitle.split",
        "job_split_skipped",
        {"skipped": True, "reason": "no_word_timestamps", "segments": []},
    )

    data = rpc(service, "subtitle.split.apply", {"project_id": project["id"], "job_id": job_id})

    assert data == {
        "project_id": project["id"],
        "applied": 0,
        "skipped": True,
        "reason": "no_word_timestamps",
    }
    got = rpc(service, "subtitle.get", {"project_id": project["id"]})
    assert [seg["text"] for seg in got["segments"]] == ["第一句", "第二句", "第三句"]


def test_split_apply_rejects_missing_project_or_empty_segments(service, tmp_path):
    project = make_project(service, tmp_path)

    out = service.router.dispatch("subtitle.split.apply", {}, "test")
    assert out["ok"] is False and out["error"]["code"] == "VALIDATION", out

    out = service.router.dispatch(
        "subtitle.split.apply", {"project_id": project["id"], "segments": []}, "test"
    )
    assert out["ok"] is False and out["error"]["code"] == "VALIDATION", out


def test_pending_split_shows_up_then_disappears_after_apply_or_dismiss(service, tmp_path):
    project = make_project(service, tmp_path)
    job_id = _finish_job(
        service, project["id"], "subtitle.split", "job_split_pending", _split_result()
    )

    before = rpc(service, "subtitle.get", {"project_id": project["id"]})
    assert before["pending_split"]["job_id"] == job_id
    assert before["pending_split"]["stale"] == 0
    assert before["pending_split"]["after_count"] == 4

    dismissed = rpc(
        service, "subtitle.split.dismiss", {"project_id": project["id"], "job_id": job_id}
    )
    assert dismissed["job_id"] == job_id and dismissed["dismissed_at"]
    assert rpc(service, "subtitle.get", {"project_id": project["id"]})["pending_split"] is None

    other_job = _finish_job(
        service, project["id"], "subtitle.split", "job_split_pending2", _split_result()
    )
    rpc(service, "subtitle.split.apply", {"project_id": project["id"], "job_id": other_job})
    assert rpc(service, "subtitle.get", {"project_id": project["id"]})["pending_split"] is None


def test_pending_split_turns_stale_when_transcript_no_longer_matches(service, tmp_path):
    project = make_project(service, tmp_path)
    _finish_job(
        service, project["id"], "subtitle.split", "job_split_stale", _split_result(before_count=3)
    )
    service.repo.transcript_upsert(project["id"], segments=normalize(SEGS[:2]))

    got = rpc(service, "subtitle.get", {"project_id": project["id"]})
    assert got["pending_split"]["stale"] == 1


def test_split_dismiss_rejects_missing_job_id(service, tmp_path):
    project = make_project(service, tmp_path)
    out = service.router.dispatch("subtitle.split.dismiss", {"project_id": project["id"]}, "test")
    assert out["ok"] is False and out["error"]["code"] == "VALIDATION", out


def test_cache_stats_and_clear_report_real_disk_numbers(service):
    namespace = service.subtitle_cache.root / "split"
    namespace.mkdir(parents=True, exist_ok=True)
    (namespace / "k1.json").write_text(
        '{"v": 1, "expires_at": 9999999999, "data": {"k": "v"}}', encoding="utf-8"
    )

    stats = rpc(service, "subtitle.cache.stats")
    assert stats["root"] == str(service.subtitle_cache.root)
    assert stats["files"] >= 1 and stats["bytes"] > 0

    cleared = rpc(service, "subtitle.cache.clear")
    assert cleared["root"] == stats["root"]
    assert cleared["removed"] >= 1 and cleared["freed_bytes"] > 0
    assert rpc(service, "subtitle.cache.stats")["files"] == 0


def test_legacy_merge_change_applies_and_rolls_back(service, tmp_path):
    """L549：旧版 after="" 的 merge 改动必须能应用（并进前一段）再回滚。"""
    project = make_project(service, tmp_path)
    job_id = _finish_job(
        service,
        project["id"],
        "subtitle.optimize",
        "job_opt_merge",
        {
            "changes": [
                {
                    "id": "s2",
                    "start_ms": 2500,
                    "end_ms": 5000,
                    "before": "第二句",
                    "after": "",
                    "kind": "merge",
                }
            ],
            "model": "qwen-test",
        },
    )

    data = rpc(service, "subtitle.optimize.apply", {"project_id": project["id"], "job_id": job_id})

    assert data["applied"] == 1
    assert data["stats"]["count"] == 2
    first, second = data["segments"]
    assert first["text"] == "第一句" and first["end_ms"] == 5000
    assert second["text"] == "第三句"

    restored = rpc(service, "subtitle.rollback", {"id": project["id"]})
    assert [seg["text"] for seg in restored["segments"]] == ["第一句", "第二句", "第三句"]
    assert restored["stats"]["count"] == 3
    assert restored["restored_at"]


def test_strip_punctuation_rewrites_export_files_only(service, tmp_path):
    """导出层「去行尾标点」只该改文件，不该回写字幕库。"""
    root = tmp_path / "media" / "UP" / "标点"
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(
        title="标点", up_name="UP", root_dir=str(root), stage="transcribed"
    )
    raw_texts = ["第一句，", "第二句。", "第三句；"]
    service.repo.transcript_upsert(
        project["id"],
        segments=normalize(
            [
                {"start_ms": i * 1000, "end_ms": i * 1000 + 900, "text": text}
                for i, text in enumerate(raw_texts)
            ]
        ),
        language="zh",
        model="tiny",
    )

    plain = rpc(service, "subtitle.export", {"project_id": project["id"], "formats": ["srt"]})
    plain_srt = Path(plain["files"][0]["path"]).read_text(encoding="utf-8")
    assert "第一句，" in plain_srt and "第二句。" in plain_srt

    stripped = rpc(
        service,
        "subtitle.export",
        {
            "project_id": project["id"],
            "formats": ["srt", "vtt", "ass"],
            "strip_punctuation": True,
        },
    )
    by_fmt = {f["format"]: Path(f["path"]).read_text(encoding="utf-8") for f in stripped["files"]}
    assert "第一句" in by_fmt["srt"] and "第一句，" not in by_fmt["srt"]
    assert "第二句" in by_fmt["vtt"] and "第二句。" not in by_fmt["vtt"]
    assert "第三句" in by_fmt["ass"] and "第三句；" not in by_fmt["ass"]
    # 库里的原文没被动过：去标点是导出选项，不是编辑
    row = service.repo.transcript_get(project["id"]) or {}
    assert [seg["text"] for seg in normalize(row["segments"])] == raw_texts
