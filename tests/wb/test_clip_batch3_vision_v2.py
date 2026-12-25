"""Batch 3（Q5 1A+2A）：视觉精析 v2 与整片画面避让的常驻测试。

覆盖：
- 本地静态帧预筛（不调 VLM）与动态帧精析、临时目录 finally 清理（含取消）；
- 16 字标题保护、视觉字段契约、封面 best_cover_ms 消费与手选/上传封面保护；
- copywriter / repo 副标题消费 visual_terms / visual_summary；
- _refine_rows_with_vision 写回 notes、发 clip.updated、自动版式缓存；
- clip.visual.layout RPC 缓存命中 / force / 指纹失效，及底部原生字幕边距抬升。
"""

from __future__ import annotations

import json
import math
import struct
import time
import wave
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image, ImageDraw

from video_workbench.app.errors import WBError
from video_workbench.infra.llm import ChatError
from video_workbench.core import clip_refine as cr
from video_workbench.core import copywriter, cover as cover_core
from video_workbench.core import subtitles as subtitles_mod


SEGS = [
    {"id": "s1", "start_ms": 0, "end_ms": 4000, "text": "开场介绍架构"},
    {"id": "s2", "start_ms": 4000, "end_ms": 8000, "text": "展开讲数据流"},
    {"id": "s3", "start_ms": 8000, "end_ms": 12000, "text": "总结与例子"},
]


def _cand(start=0, end=7000, score=60, title="旧标题", kind="highlight", **extra):
    row = {
        "kind": kind,
        "start_ms": start,
        "end_ms": end,
        "score": score,
        "title": title,
        "reason": "旧理由",
        "ranges": [{"start_ms": start, "end_ms": end}],
    }
    row.update(extra)
    return row


def _ctx(job_id="job-b3-test"):
    return SimpleNamespace(
        job_id=job_id,
        log=lambda *_a, **_k: None,
        should_cancel=lambda: False,
        check_cancel=lambda: None,
    )


class PilFFmpeg:
    """thumbnail 写真 JPEG；static 模式全部同画面，dynamic 模式相邻帧大色块变化。"""

    available = True

    def __init__(self, mode="static"):
        self.mode = mode
        self.thumbs: list[tuple[float, str]] = []
        self.wav_runs = 0

    def require(self):
        return "ffmpeg", "ffprobe"

    def probe(self, _src):
        return SimpleNamespace(duration_ms=60_000, height=1080)

    def thumbnail(self, src, dest, *, at=1.0, width=480, quality=4):
        out = Path(dest)
        out.parent.mkdir(parents=True, exist_ok=True)
        self.thumbs.append((float(at), out.name))
        name = out.name
        if self.mode == "static" and not name.startswith("layout_"):
            gray = 120
        elif name.startswith("layout_"):
            gray = 130
        else:
            palette = (24, 228, 36, 214, 48, 236)
            gray = palette[len(self.thumbs) % len(palette)]
        im = Image.new("RGB", (width, max(90, int(width * 9 / 16))), (gray, gray, gray))
        im.save(out, format="JPEG", quality=85)
        return out

    def run(self, args, timeout=None, **kwargs):
        self.wav_runs += 1
        dest = Path(args[-1])
        dest.parent.mkdir(parents=True, exist_ok=True)
        rate = 16000
        frames = b"".join(
            struct.pack("<h", int(10000 * math.sin(2 * math.pi * 440 * i / rate)))
            for i in range(rate // 4)
        )
        with wave.open(str(dest), "wb") as fh:
            fh.setnchannels(1)
            fh.setsampwidth(2)
            fh.setframerate(rate)
            fh.writeframes(frames)
        return ""


LAYOUT_REPLY = json.dumps(
    {
        "occupied_corners": ["top_right"],
        "recommended_hud_position": "top_left",
        "has_bottom_hardsub": True,
        "safe_subtitle_margin_v": 110,
        "summary": "右上角固定水印，底部有原生字幕",
    },
    ensure_ascii=False,
)

REFINE_REPLY = json.dumps(
    {
        "score": 91,
        "title": "白板架构讲解精析标题",
        "reason": "画面有白板讲解",
        "visual_terms": ["讲者", "白板", "讲者", " 架构图 "],
        "visual_summary": "讲者站在白板前讲解架构图",
        "best_frame_index": 1,
    },
    ensure_ascii=False,
)


class FakeVisionClient:
    def __init__(self, reply=REFINE_REPLY, layout_reply=LAYOUT_REPLY, error=None):
        self.reply = reply
        self.layout_reply = layout_reply
        self.error = error
        self.layout_calls = 0
        self.refine_calls = 0
        self.refine_messages: list = []

    def chat(self, messages, **kwargs):
        content = messages[-1]["content"]
        text = (
            " ".join(str(p.get("text") or "") for p in content if isinstance(p, dict))
            if isinstance(content, list)
            else str(content)
        )
        if "occupied_corners" in text:
            self.layout_calls += 1
            if self.error:
                raise self.error
            return self.layout_reply
        self.refine_calls += 1
        self.refine_messages.append(messages)
        if self.error:
            raise self.error
        return self.reply


def _write_gray(path: Path, gray: int) -> Path:
    Image.new("RGB", (160, 90), (gray, gray, gray)).save(path, format="JPEG")
    return path


# ------------------------------------------------------------- 方向 3：本地预筛


def test_local_static_detection_and_dark_bright_avoidance(tmp_path):
    static_paths = [_write_gray(tmp_path / f"s{i}.jpg", 120) for i in range(3)]
    st = cr.analyze_frames_local(static_paths, [100, 500, 900])
    assert st["is_static"] is True and st["decoded_count"] == 3
    assert st["max_change"] < cr.STATIC_CHANGE_THRESHOLD
    assert st["best_cover_ms"] in (100, 500, 900)

    # 纯黑 + 全白 + 正常亮度的画面里，封面首选不选过暗/过曝帧
    dark = _write_gray(tmp_path / "dark.jpg", 3)
    bright = _write_gray(tmp_path / "bright.jpg", 253)
    normal = _write_gray(tmp_path / "normal.jpg", 130)
    # 给 normal 加一点边缘让它拉普拉斯方差非零
    im = Image.new("RGB", (160, 90), (130, 130, 130))
    ImageDraw.Draw(im).rectangle([40, 20, 120, 70], fill=(220, 220, 220))
    im.save(normal, format="JPEG")
    info = cr.analyze_frames_local([dark, bright, normal], [100, 500, 900])
    assert info["is_static"] is False, "亮度差异很大的帧不能判静态"
    assert info["best_cover_ms"] == 900, "封面应优先亮度正常的清晰帧"

    fake = tmp_path / "fake.jpg"
    fake.write_bytes(b"\xff\xd8fake\xff\xd9")
    bad = cr.analyze_frames_local([fake, fake], [100, 500])
    assert bad["decoded_count"] == 0 and bad["is_static"] is False


def test_refine_pure_static_skips_vlm_and_cleans_tmp(tmp_path):
    src = tmp_path / "src.mp4"
    src.write_bytes(b"fake-video")
    ff = PilFFmpeg("static")
    client = FakeVisionClient()
    work_dir = tmp_path / "jobwork"
    out = cr.refine_candidates(
        [_cand()],
        client=client,
        segments=SEGS,
        ffmpeg=ff,
        source_path=str(src),
        work_dir=str(work_dir),
    )
    assert client.refine_calls == 0 and client.layout_calls == 0
    assert ff.wav_runs == 0, "静态候选跳过 VLM 时也不该去截音频"
    assert out["refined"] == 0 and out["audio"] == 0
    row = out["candidates"][0]
    assert row["refine_status"] == "skipped_static"
    assert isinstance(row["best_cover_ms"], int) and 0 <= row["best_cover_ms"] < 7000
    assert row["visual_terms"] == [] and row["visual_summary"] == ""
    assert row["score"] == 60 and row["title"] == "旧标题"
    assert not (work_dir / "refine").exists(), "work_dir/refine 必须在 finally 清掉"


def test_refine_dynamic_runs_vlm_maps_best_frame_and_cleans_tmp(tmp_path):
    src = tmp_path / "src.mp4"
    src.write_bytes(b"fake-video")
    ff = PilFFmpeg("dynamic")
    client = FakeVisionClient()
    work_dir = tmp_path / "jobwork"
    out = cr.refine_candidates(
        [_cand(title="合规原标题")],
        client=client,
        segments=SEGS,
        ffmpeg=ff,
        source_path=str(src),
        work_dir=str(work_dir),
    )
    assert client.refine_calls == 1 and out["refined"] == 1
    row = out["candidates"][0]
    assert row["refine_status"] == "vision"
    assert row["score"] == 91 and row["title"] == "合规原标题"
    assert row["visual_terms"] == ["讲者", "白板", "架构图"]
    assert row["visual_summary"] == "讲者站在白板前讲解架构图"
    offsets = cr.candidate_frame_offsets(0, 7000)
    assert row["best_cover_ms"] == offsets[1], "best_frame_index=1 应对应第 2 个抽帧点"
    user_content = client.refine_messages[0][1]["content"]
    assert "[帧 1 |" in user_content[0]["text"]
    assert user_content[1]["type"] == "image_url"
    assert not (work_dir / "refine").exists()


def test_refine_tmp_cleanup_on_midway_cancel_and_model_error(tmp_path):
    src = tmp_path / "src.mp4"
    src.write_bytes(b"fake-video")
    work_dir = tmp_path / "jobwork"
    checks = {"n": 0}

    def cancel():
        checks["n"] += 1
        return checks["n"] > 1

    with pytest.raises(WBError) as exc:
        cr.refine_candidates(
            [_cand(), _cand(start=8000, end=15000)],
            client=FakeVisionClient(),
            segments=SEGS,
            ffmpeg=PilFFmpeg("dynamic"),
            source_path=str(src),
            work_dir=str(work_dir),
            should_cancel=cancel,
        )
    assert exc.value.code == "CANCELED"
    assert checks["n"] >= 2 and not (work_dir / "refine").exists(), "取消前已抽的第一条临时帧也要清"

    # 模型非图像异常：单条失败降级、临时目录仍清
    client_err = FakeVisionClient(error=RuntimeError("network down"))
    out = cr.refine_candidates(
        [_cand()],
        client=client_err,
        segments=SEGS,
        ffmpeg=PilFFmpeg("dynamic"),
        source_path=str(src),
        work_dir=str(work_dir),
    )
    assert out["failed"] == 1 and out["refined"] == 0
    assert not (work_dir / "refine").exists()


# ------------------------------------------------------------- 方向 1：契约与保护


def test_parse_reply_v2_fields_and_legacy_shape():
    full = cr.parse_reply(REFINE_REPLY)
    assert full["score"] == 91 and len(full["title"]) <= cr.TITLE_MAX
    assert full["best_frame_index"] == 1
    assert full["visual_terms"] == ["讲者", "白板", "架构图"]
    assert full["visual_summary"] == "讲者站在白板前讲解架构图"
    punct = cr.parse_reply(
        json.dumps({"title": "这是一段非常非常长而且结尾带标点、" + "字" * 20}, ensure_ascii=False)
    )
    assert len(punct["title"]) <= 16 and not punct["title"].endswith("、")
    legacy = cr.parse_reply('{"score": 88, "title": "这条能单独发", "reason": "话讲完了"}')
    assert legacy == {"score": 88, "title": "这条能单独发", "reason": "话讲完了"}


def test_title_guard_preserves_compliant_and_updates_empty_or_long():
    rows = [
        _cand(start=0, title="合规短标题", score=60),
        _cand(start=10000, title="", score=60),
        _cand(start=20000, title="这个旧标题实在是太长了早就超过十六个字啦", score=60),
    ]
    packed = cr.apply(
        rows,
        [
            {"title": "模型想改的新标题甲"},
            {"title": "补上的新标题"},
            {"title": "换上的超长标题甲" * 3},
        ],
    )
    by_start = {r["start_ms"]: r for r in packed["candidates"]}
    assert by_start[0]["title"] == "合规短标题" and "refined" not in by_start[0]
    assert by_start[10000]["title"] == "补上的新标题" and by_start[10000]["refined"] is True
    assert 0 < len(by_start[20000]["title"]) <= 16


def test_cover_uses_best_cover_ms_and_service_protects_manual_upload(
    service, tmp_path, monkeypatch
):
    ff = PilFFmpeg("dynamic")
    cand = _cand(start=1000, end=9000, notes={"best_cover_ms": 4321}, id="cand-cover")
    info = cover_core.grab_frame(ff, __file__, cand, tmp_path, at_ms=None)
    assert info["at_ms"] == 4321 and ff.thumbs[-1][0] == pytest.approx(4.321)
    frames = cover_core.frames_for(ff, __file__, cand, tmp_path, count=4)["frames"]
    assert frames[0]["at_ms"] == 4321 and frames[0]["recommended"] is True
    assert all(not f["recommended"] for f in frames[1:])
    assert len(frames) <= 4
    # 推荐点落在被剪掉的水段时要夹回保留区间
    ranged = dict(
        cand, ranges=[{"start_ms": 1000, "end_ms": 2000}, {"start_ms": 5000, "end_ms": 6000}]
    )
    assert cover_core.grab_frame(ff, __file__, ranged, tmp_path, at_ms=None)["at_ms"] in range(
        1000, 2000
    )

    proj = service.repo.project_create(
        title="封面保护",
        source_kind="local",
        root_dir=str(tmp_path / "coverproj"),
    )
    src = tmp_path / "cover-src.mp4"
    src.write_bytes(b"fake")
    service.repo.asset_upsert(proj["id"], "source", str(src))
    manual_path = tmp_path / "manual-cover.jpg"
    manual_path.write_bytes(b"user-picked")
    c = service.repo.candidate_insert(
        proj["id"],
        kind="highlight",
        start_ms=1000,
        end_ms=9000,
        score=70,
        title="封面用例",
        notes={"best_cover_ms": 5000},
        copy={"cover": {"path": str(manual_path), "source": "manual", "at_ms": 1500}},
    )
    monkeypatch.setattr(service, "_ffmpeg", ff)
    fresh = service.repo.candidate_get(c["id"])
    thumbs_before = len(ff.thumbs)
    got_manual = service._grab_cover(fresh, at_ms=None)
    assert got_manual["path"] == str(manual_path) and len(ff.thumbs) == thumbs_before

    up_copy = {"cover": {"path": str(manual_path), "source": "upload", "at_ms": 1500}}
    service.repo.candidate_update(c["id"], copy=up_copy)
    got_upload = service._grab_cover(service.repo.candidate_get(c["id"]), at_ms=None)
    assert got_upload["source"] == "upload" and len(ff.thumbs) == thumbs_before

    auto_copy = {
        "cover": {"path": str(tmp_path / "old-auto.jpg"), "source": "frame", "at_ms": 1100}
    }
    service.repo.candidate_update(c["id"], copy=auto_copy)
    got_auto = service._grab_cover(service.repo.candidate_get(c["id"]), at_ms=None)
    assert got_auto and got_auto["at_ms"] == 5000 and got_auto["source"] == "frame"


def test_copywriter_and_repo_consume_visual_notes(service):
    cand_notes = {"visual_terms": ["白板", "架构图"], "visual_summary": "讲者在白板前画架构图"}
    rc = copywriter.rule_copy(
        {"title": "章节", "quote": "", "reason": "", "notes": cand_notes},
        project_title="项目",
    )
    assert rc["tags"][:2] == ["白板", "架构图"]
    assert "讲者在白板前画架构图" in rc["description"]
    prompt = copywriter.build_prompt(
        {"title": "章节", "quote": "", "reason": "", "notes": cand_notes},
        SEGS,
    )
    assert "白板" in prompt and "讲者在白板前画架构图" in prompt

    proj = service.repo.project_create(
        title="副标题兜底",
        source_kind="local",
        root_dir=str(Path(service.cfg.media_root) / "subfb"),
    )
    c = service.repo.candidate_insert(
        proj["id"],
        kind="highlight",
        start_ms=0,
        end_ms=5000,
        score=60,
        notes={"visual_summary": "视觉摘要兜底副标题"},
    )
    assert service.repo.candidate_get(c["id"])["subtitle"] == "视觉摘要兜底副标题"
    service.repo.candidate_update(
        c["id"],
        notes={"visual_summary": "视觉摘要兜底副标题", "subtitle": "手填副标题"},
    )
    assert service.repo.candidate_get(c["id"])["subtitle"] == "手填副标题"


def test_service_refine_writes_notes_emits_event_and_static_skip(service, monkeypatch, tmp_path):
    project_root = tmp_path / "refine-proj"
    project_root.mkdir(parents=True, exist_ok=True)
    proj = service.repo.project_create(
        title="服务精析",
        source_kind="local",
        root_dir=str(project_root),
    )
    src = tmp_path / "refine-src.mp4"
    src.write_bytes(b"fake-video")
    service.repo.asset_upsert(proj["id"], "source", str(src))
    c1 = service.repo.candidate_insert(
        proj["id"],
        kind="highlight",
        start_ms=0,
        end_ms=7000,
        score=60,
        title="合规的短标题",
    )
    c2 = service.repo.candidate_insert(
        proj["id"],
        kind="highlight",
        start_ms=8000,
        end_ms=15000,
        score=60,
        title="",
    )
    service.cfg.llm.tasks.vision = "vision-x"
    client = FakeVisionClient()
    ff_dyn = PilFFmpeg("dynamic")
    monkeypatch.setattr(service, "_vision_client", lambda: (client, "vision-x"))
    monkeypatch.setattr(service, "_ffmpeg", ff_dyn)
    monkeypatch.setattr(
        "video_workbench.app.service.clip_refine.extract_audio_snippet",
        lambda *a, **k: None,
    )
    emitted: list[tuple[str, dict]] = []
    orig_emit = service.events.emit_now
    monkeypatch.setattr(
        service.events,
        "emit_now",
        lambda name, payload: (emitted.append((name, payload)), orig_emit(name, payload)),
    )

    rows = service.repo.candidate_list(proj["id"])
    notes, refined, vmodel, audio = service._refine_rows_with_vision(
        _ctx(),
        proj["id"],
        rows,
        SEGS,
        flag=True,
        manual=False,
    )
    assert vmodel == "vision-x" and refined == 2
    assert client.layout_calls == 1 and client.refine_calls == 2, "先做一次整片版式，再逐条精析"
    assert (project_root / cr.VISUAL_LAYOUT_FILENAME).is_file()
    r1 = service.repo.candidate_get(c1["id"])
    r2 = service.repo.candidate_get(c2["id"])
    assert r1["title"] == "合规的短标题" and len(r2["title"]) <= 16 and r2["title"]
    for r in (r1, r2):
        assert r["notes"]["refined"] is True and r["notes"]["refine_status"] == "vision"
        assert r["notes"]["visual_model"] == "vision-x"
        assert r["notes"]["visual_terms"] == ["讲者", "白板", "架构图"]
        assert r["notes"]["visual_summary"] == "讲者站在白板前讲解架构图"
        assert isinstance(r["notes"]["best_cover_ms"], int)
    assert any(
        name == "clip.updated"
        and body.get("reason") == "refine"
        and body.get("project_id") == proj["id"]
        for name, body in emitted
    )

    # 静态批次：写回 skipped_static 与 best_cover_ms，不再调用 VLM
    ff_sta = PilFFmpeg("static")
    monkeypatch.setattr(service, "_ffmpeg", ff_sta)
    client.refine_calls = 0
    before_layout = client.layout_calls
    service._refine_rows_with_vision(
        _ctx("job-static"),
        proj["id"],
        service.repo.candidate_list(proj["id"]),
        SEGS,
        flag=True,
        manual=True,
    )
    assert client.refine_calls == 0 and client.layout_calls == before_layout, (
        "版式缓存命中不重跑且静态跳 VLM"
    )
    for row in service.repo.candidate_list(proj["id"]):
        assert row["notes"]["refine_status"] == "skipped_static"
        assert isinstance(row["notes"]["best_cover_ms"], int)


# ------------------------------------------------------------- 方向 2：整片版式


def test_visual_layout_rpc_cache_force_fingerprint_and_candidates(service, monkeypatch, tmp_path):
    project_root = tmp_path / "layout-proj"
    project_root.mkdir(parents=True, exist_ok=True)
    proj = service.repo.project_create(
        title="版式缓存",
        source_kind="local",
        root_dir=str(project_root),
    )
    src = tmp_path / "layout-src.mp4"
    src.write_bytes(b"video-bytes-v1")
    service.repo.asset_upsert(proj["id"], "source", str(src))

    client = FakeVisionClient()
    monkeypatch.setattr(service, "_explicit_vision_client", lambda: (client, "vl-test", "task"))
    monkeypatch.setattr(service, "_ffmpeg", PilFFmpeg("dynamic"))
    monkeypatch.setattr(service, "_clip_duration", lambda _pid: 60_000)

    first = service.dispatch("clip.visual.layout", {"project_id": proj["id"]})
    assert first["ok"] is True, first
    assert first["data"]["cache_hit"] is False
    layout = first["data"]["visual_layout"]
    assert layout["recommended_hud_position"] in ("top_left", "top_right")
    assert layout["recommended_hud_position"] not in layout["occupied_corners"]
    assert layout["has_bottom_hardsub"] is True and layout["safe_subtitle_margin_v"] == 110
    assert client.layout_calls == 1
    cache_file = project_root / cr.VISUAL_LAYOUT_FILENAME
    assert cache_file.is_file() and cr.read_visual_layout(project_root)["model"] == "vl-test"
    assert not (project_root / "_layout_tmp").exists(), "项目根目录不许残留 _layout_tmp 空目录"
    layout_job_tmp = Path(service.cfg.cache_root) / "tmp" / f"layout-{proj['id']}"
    assert not (layout_job_tmp / "layout_frames").exists(), "版式抽帧临时目录要清理"
    assert not layout_job_tmp.exists(), "空的 layout-<pid> 临时目录也应清掉"

    second = service.dispatch("clip.visual.layout", {"project_id": proj["id"]})
    assert second["data"]["cache_hit"] is True and client.layout_calls == 1

    third = service.dispatch("clip.visual.layout", {"project_id": proj["id"], "force": True})
    assert third["data"]["cache_hit"] is False and client.layout_calls == 2

    # 改源文件大小 → 指纹不匹配 → 缓存自动失效
    src.write_bytes(b"video-bytes-v1-plus-more")
    fourth = service.dispatch("clip.visual.layout", {"project_id": proj["id"]})
    assert fourth["data"]["cache_hit"] is False and client.layout_calls == 3
    assert fourth["data"]["visual_layout"]["source_fingerprint"]["size"] == src.stat().st_size

    cand_resp = service.dispatch("clip.candidates", {"id": proj["id"]})
    assert cand_resp["ok"] is True and cand_resp["data"]["visual_layout"] is not None
    assert cand_resp["data"]["visual_layout"]["source_fingerprint"]["size"] == src.stat().st_size

    # 无占用冲突与归一夹紧：边距夹在 36–160，避开已占用角
    norm = cr.normalize_visual_layout(
        {
            "recommended_hud_position": "top_left",
            "occupied_corners": ["top_left", "bad"],
            "has_bottom_hardsub": True,
            "safe_subtitle_margin_v": 999,
            "summary": "x",
        }
    )
    assert (
        norm["occupied_corners"] == ["top_left"] and norm["recommended_hud_position"] == "top_right"
    )
    assert norm["safe_subtitle_margin_v"] == 160
    no_hardsub = cr.normalize_visual_layout(
        {"has_bottom_hardsub": False, "safe_subtitle_margin_v": 90}
    )
    assert no_hardsub["safe_subtitle_margin_v"] is None


def test_clip_style_ass_lifts_bottom_margin_only_for_hardsub(service, monkeypatch, tmp_path):
    project_root = tmp_path / "style-proj"
    project_root.mkdir(parents=True, exist_ok=True)
    proj = service.repo.project_create(
        title="字幕避让",
        source_kind="local",
        root_dir=str(project_root),
    )
    service.repo.transcript_upsert(
        proj["id"],
        language="zh",
        model="stub",
        segments=[{"id": "s1", "start_ms": 0, "end_ms": 3000, "text": "测试一句字幕"}],
    )
    base_style, _ = service.effective_style(project_id=proj["id"], style_id="")

    captured: list[dict] = []
    orig_format = subtitles_mod.format_ass

    def capture_ass(segments, **kwargs):
        captured.append(kwargs.get("style") or {})
        return orig_format(segments, **kwargs)

    monkeypatch.setattr(subtitles_mod, "format_ass", capture_ass)

    def run_with(margin_v: int, layout_payload: dict | None) -> dict:
        import copy as _copy

        style = _copy.deepcopy(base_style)
        style["primary"]["margin_v"] = margin_v
        style["primary"]["alignment"] = 2
        monkeypatch.setattr(
            service,
            "effective_style",
            lambda project_id="", style_id="": (style, "test"),
        )
        cache_file = project_root / cr.VISUAL_LAYOUT_FILENAME
        if layout_payload is None:
            if cache_file.exists():
                cache_file.unlink()
        else:
            cache_file.write_text(json.dumps(layout_payload, ensure_ascii=False), encoding="utf-8")
        captured.clear()
        out_path = service._clip_style_ass(proj["id"], "", height=1080, width=1920)
        assert Path(out_path).is_file() and captured
        return captured[-1]

    assert run_with(20, None)["primary"]["margin_v"] == 20
    hardsub_120 = {
        "recommended_hud_position": "top_left",
        "occupied_corners": [],
        "has_bottom_hardsub": True,
        "safe_subtitle_margin_v": 120,
        "summary": "底部原生字幕",
    }
    assert run_with(20, hardsub_120)["primary"]["margin_v"] == 120, (
        "原生底字幕存在且当前边距偏低时抬升"
    )
    assert run_with(200, hardsub_120)["primary"]["margin_v"] == 200, "用户更高边距不许被压低"
    no_hard = dict(hardsub_120, has_bottom_hardsub=False, safe_subtitle_margin_v=None)
    assert run_with(20, no_hard)["primary"]["margin_v"] == 20, "无原生底字幕时不抬升"


# ------------------------------------------------------------- 审查补强的两条闭环


def _wait_job(service, job_id, timeout=8.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = service.jobs.get(job_id)
        if job and job["status"] in ("succeeded", "failed", "canceled"):
            return job
        time.sleep(0.02)
    raise AssertionError(f"任务没在 {timeout}s 内结束：{service.jobs.get(job_id)}")


def test_manual_clip_refine_auto_generates_and_caches_layout(service, monkeypatch, tmp_path):
    """手动 clip.refine（manual=True）首次也自动生成版式缓存，二次命中缓存 0 次版式 VLM。"""
    project_root = tmp_path / "manual-layout-proj"
    project_root.mkdir(parents=True, exist_ok=True)
    proj = service.repo.project_create(
        title="手动精析版式",
        source_kind="local",
        root_dir=str(project_root),
    )
    src = tmp_path / "manual-layout-src.mp4"
    src.write_bytes(b"fake-video")
    service.repo.asset_upsert(proj["id"], "source", str(src))
    service.repo.transcript_upsert(
        proj["id"],
        language="zh",
        model="stub",
        segments=SEGS,
    )
    cand = service.repo.candidate_insert(
        proj["id"],
        kind="highlight",
        start_ms=0,
        end_ms=7000,
        score=60,
        title="合规短标题",
    )
    service.cfg.llm.tasks.vision = "vision-x"
    client = FakeVisionClient()
    monkeypatch.setattr(service, "_vision_client", lambda: (client, "vision-x"))
    monkeypatch.setattr(
        service,
        "_explicit_vision_client",
        lambda: (client, "vision-x", "task"),
    )
    monkeypatch.setattr(service, "_ffmpeg", PilFFmpeg("dynamic"))
    monkeypatch.setattr(
        "video_workbench.app.service.clip_refine.extract_audio_snippet",
        lambda *a, **k: None,
    )

    first = service.dispatch("clip.refine", {"candidate_id": cand["id"]})
    assert first["ok"] is True, first
    job1 = _wait_job(service, first["data"]["job"]["id"])
    assert job1["status"] == "succeeded", job1.get("error_message")
    assert client.layout_calls == 1, "手动精析首次必须自动生成整片版式"
    cache_file = project_root / cr.VISUAL_LAYOUT_FILENAME
    assert cache_file.is_file() and cr.read_visual_layout(project_root) is not None
    assert not (project_root / "_layout_tmp").exists()
    refine_after_first = client.refine_calls
    assert refine_after_first >= 1

    second = service.dispatch("clip.refine", {"candidate_id": cand["id"]})
    assert second["ok"] is True, second
    job2 = _wait_job(service, second["data"]["job"]["id"])
    assert job2["status"] == "succeeded", job2.get("error_message")
    assert client.layout_calls == 1, "源指纹未变，第二次手动精析应命中版式缓存"
    assert client.refine_calls > refine_after_first, "缓存只省整片版式调用，候选精析照常执行"
    assert not list(Path(service.cfg.cache_root).glob("tmp/**/layout_frames")), (
        "缓存目录不留抽帧残留"
    )


def test_clip_visual_layout_default_text_model_reject_raises_guiding_error_and_cleans_tmp(
    service,
    monkeypatch,
    tmp_path,
):
    project_root = tmp_path / "layout-reject-proj"
    project_root.mkdir(parents=True, exist_ok=True)
    proj = service.repo.project_create(
        title="拒图版式",
        source_kind="local",
        root_dir=str(project_root),
    )
    src = tmp_path / "layout-reject-src.mp4"
    src.write_bytes(b"fake-video")
    service.repo.asset_upsert(proj["id"], "source", str(src))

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
    monkeypatch.setattr(service, "_ffmpeg", PilFFmpeg("dynamic"))

    with pytest.raises(WBError) as caught:
        service.clip_visual_layout(project_id=proj["id"])
    err = caught.value
    assert err.msg_code == "err.VISION_DEFAULT_MODEL_NOT_MULTIMODAL"
    assert err.msg_params == {"model": "deepseek-text-only"}
    assert "deepseek-text-only" in err.message

    env = service.dispatch("clip.visual.layout", {"project_id": proj["id"], "force": True})
    assert env["ok"] is False and not env["ok"]
    assert not (project_root / "_layout_tmp").exists(), "项目根不得留 _layout_tmp"
    assert not (project_root / cr.VISUAL_LAYOUT_FILENAME).exists(), "失败不落版式缓存"
    layout_tmp = Path(service.cfg.cache_root) / "tmp" / f"layout-{proj['id']}"
    assert not layout_tmp.exists(), "layout-<pid> 临时目录连同 layout_frames 一起清干净"
