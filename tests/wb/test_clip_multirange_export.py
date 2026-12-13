"""Batch 4：多段 FFmpeg 精确导出、接缝微淡化与 NLE 展平。

验收面分三层：
1. 真 ffmpeg/ffprobe：三段子区间拼成一条，时长要扣掉 (N-1)×50ms；
2. 纯函数/服务规划：多段导出只允许 precise，fast 必须 VALIDATION；
3. 下游：四条 NLE 通道按子段展平，字幕/封面/文案都不许落回被删掉的水段。
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import time
from pathlib import Path

from video_workbench.app.service import WorkbenchService
from video_workbench.core import clip_ranges, copywriter
from video_workbench.core.subtitles import normalize

RANGES = [
    {"start_ms": 1_000, "end_ms": 4_000},
    {"start_ms": 7_000, "end_ms": 10_000},
    {"start_ms": 13_000, "end_ms": 16_000},
]
WATER = {"start_ms": 4_000, "end_ms": 7_000, "text": "这段必须被删掉"}


def rpc(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert out.get("ok") is True, out
    return out["data"]


def err(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert out.get("ok") is False, out
    return out["error"]


def wait_job(service, job_id, timeout=90.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = service.jobs.get(job_id)
        if job and job.get("status") in ("succeeded", "failed", "canceled"):
            return job
        time.sleep(0.04)
    raise AssertionError(f"任务没在 {timeout}s 内结束：{service.jobs.get(job_id)}")


def make_project(service, tmp_path: Path, *, ranges=None, title="多段切片") -> dict:
    root = tmp_path / "media" / "UP" / title
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(
        title=title, up_name="UP", root_dir=str(root), stage="analyzed"
    )
    source = root / "source.mp4"
    source.write_bytes(b"x" * 2048)
    service.repo.asset_upsert(project["id"], "source", str(source), bytes=2048, duration_ms=18_000)
    segments = normalize(
        [
            {"start_ms": 1_000, "end_ms": 3_000, "text": "第一段话"},
            {"start_ms": 7_000, "end_ms": 9_000, "text": "第二段话"},
            {"start_ms": 13_000, "end_ms": 15_000, "text": "第三段话"},
            WATER,
        ]
    )
    service.repo.transcript_upsert(
        project["id"],
        segments=segments,
        language="zh",
        model="tiny",
        srt_path=str(root / "transcript.srt"),
    )
    candidate = service.repo.candidate_insert(
        project["id"],
        kind="highlight",
        start_ms=1_000,
        end_ms=16_000,
        score=88,
        title="三段精华",
        source="ai",
        ranges=ranges if ranges is not None else RANGES,
    )
    return {"project": project, "root": root, "source": source, "candidate": candidate}


def _ffmpeg_bin(service) -> str:
    binary = getattr(service._ffmpeg, "ffmpeg", None)
    if not binary:
        binary = shutil.which("ffmpeg")
    assert binary, "本机没有 ffmpeg"
    return str(binary)


def make_real_video(service, path: Path, *, seconds: float, frequency: float = 440.0) -> None:
    command = [
        _ffmpeg_bin(service),
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=640x360:rate=30",
        "-f",
        "lavfi",
        "-i",
        f"sine=frequency={frequency}:sample_rate=48000",
        "-t",
        str(seconds),
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "28",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "96k",
        "-shortest",
        str(path),
    ]
    subprocess.run(command, check=True, capture_output=True)


def test_real_ffmpeg_three_ranges_exports_with_seam_math_and_hard_subtitles(
    service, tmp_path: Path
):
    """真 ffmpeg：3 段×3s，扣 2×50ms 接缝 → 8900ms；临时目录必须清掉。"""
    made = make_project(service, tmp_path)
    source = made["source"]
    make_real_video(service, source, seconds=18.0)
    bgm = tmp_path / "bgm.m4a"
    make_real_video(service, bgm, seconds=4.0, frequency=880.0)

    started = rpc(
        service,
        "clip.export",
        {
            "project_id": made["project"]["id"],
            "candidate_id": made["candidate"]["id"],
            "mode": "precise",
            "subtitle_mode": "hard",
            "aspect": "9x16",
            "vertical_mode": "follow",
            "bgm": str(bgm),
        },
    )
    job_id = started["job"]["id"]
    job = wait_job(service, job_id)
    assert job["status"] == "succeeded", job
    result = job["result"]
    assert result["ranges_count"] == 3
    assert result["effective_ms"] == 9_000
    assert result["seam_crossfade_ms"] == service.cfg.clip.seam_crossfade_ms

    got = service._ffmpeg.probe(result["path"])
    expected = 9_000 - 2 * service.cfg.clip.seam_crossfade_ms
    assert abs(int(got.duration_ms) - expected) <= 200, (got.duration_ms, expected)
    tmp_dir = Path(service.cfg.storage.cache_root) / "tmp" / job_id
    assert not tmp_dir.exists(), f"导出临时目录没清干净：{tmp_dir}"

    subtitle = Path(started["job"]["payload"]["subtitle"])
    assert subtitle.is_file()
    body = subtitle.read_text(encoding="utf-8")
    assert "这段必须被删掉" not in body
    assert "第一段话" in body and "第二段话" in body and "第三段话" in body

    def to_ms(text: str) -> int:
        h, m, rest = text.split(":")
        s, cs = rest.split(".")
        return int(h) * 3_600_000 + int(m) * 60_000 + int(s) * 1_000 + int(cs) * 10

    events = [
        (to_ms(a), to_ms(b))
        for a, b in re.findall(r"Dialogue:\s*\d+,(\d+:\d+:\d+\.\d\d),(\d+:\d+:\d+\.\d\d)", body)
    ]
    assert len(events) == 3, body
    # 第三段起点 = 3000 + 3000 − 2×50（两条接缝都吃 50ms）
    assert events[2][0] == 5_900, events


def test_fast_mode_rejects_multirange_but_single_fast_still_works(service, tmp_path, monkeypatch):
    made = make_project(service, tmp_path)
    fake = FakeFFmpeg()
    monkeypatch.setattr(service, "_ffmpeg", fake)
    error = err(
        service,
        "clip.export",
        {
            "project_id": made["project"]["id"],
            "candidate_id": made["candidate"]["id"],
            "mode": "fast",
        },
    )
    assert error["code"] == "VALIDATION"
    assert "多段" in error["message"] and "精确" in error["message"]

    single = service.repo.candidate_insert(
        made["project"]["id"],
        kind="highlight",
        start_ms=2_000,
        end_ms=5_000,
        score=70,
        title="单段",
        source="ai",
    )
    ok = rpc(
        service,
        "clip.export",
        {"project_id": made["project"]["id"], "candidate_id": single["id"], "mode": "fast"},
    )
    wait_job(service, ok["job"]["id"])


def test_export_signature_changes_when_ranges_change():
    base = {
        "payload": {
            "start_ms": 1000,
            "end_ms": 16000,
            "mode": "precise",
            "subtitle_mode": "none",
            "aspect": "16x9",
            "vertical_mode": "center",
            "bgm": "",
            "fade_ms": 80,
            "style_hash": "st",
            "ranges_hash": "aaa111",
            "seam_crossfade_ms": 50,
        }
    }
    first = WorkbenchService._export_signature(base)
    altered = {**base, "payload": {**base["payload"], "ranges_hash": "bbb222"}}
    assert first != WorkbenchService._export_signature(altered)


class FakeProbe:
    def __init__(self):
        self.ffmpeg = "ffmpeg"
        self.ffprobe = "ffprobe"

    def probe(self, path):
        class Info:
            pass

        info = Info()
        info.width = 1920
        info.height = 1080
        info.duration_ms = 18_000
        info.fps = 30.0
        info.has_audio = True
        return info


class FakeFFmpeg(FakeProbe):
    def export_clip(self, src, dest, **kwargs):
        Path(dest).parent.mkdir(parents=True, exist_ok=True)
        Path(dest).write_bytes(b"x" * 1024)
        return Path(dest)


def test_nle_four_channels_flatten_ranges_and_remap_subtitles(service, tmp_path, monkeypatch):
    made = make_project(service, tmp_path)
    monkeypatch.setattr(service, "_ffmpeg", FakeProbe())
    pid = made["project"]["id"]
    cid = made["candidate"]["id"]
    outputs = {}
    for channel in ("jianying", "fcpxml", "premiere_xml", "otio"):
        started = rpc(
            service, "clip.deliver", {"project_id": pid, "candidate_id": cid, "channel": channel}
        )
        job = wait_job(service, started["job"]["id"])
        assert job["status"] == "succeeded", job
        outputs[channel] = job["result"]

    jy = Path(outputs["jianying"]["path"]) / "draft_content.json"
    doc = json.loads(jy.read_text(encoding="utf-8"))
    video_track = next(track for track in doc["tracks"] if track["type"] == "video")
    assert len(video_track["segments"]) == 3
    durations = [seg["target_timerange"]["duration"] for seg in video_track["segments"]]
    assert durations == [3_000_000, 3_000_000, 3_000_000]
    text_track = next(track for track in doc["tracks"] if track["type"] == "text")
    text_materials = {str(item["id"]): item for item in doc["materials"].get("texts") or []}
    texts = [
        json.loads(text_materials[str(seg["material_id"])]["content"])["text"]
        for seg in text_track["segments"]
    ]
    assert "这段必须被删掉" not in "".join(texts)
    assert texts == ["第一段话", "第二段话", "第三段话"]
    # 展平后的字幕目标起点也按累计 3s 对齐
    assert [seg["target_timerange"]["start"] for seg in text_track["segments"]] == [
        0,
        3_000_000,
        6_000_000,
    ]

    for channel in ("fcpxml", "premiere_xml", "otio"):
        data = outputs[channel]
        doc_path = Path(data["path"])
        text = doc_path.read_text(encoding="utf-8")
        assert "这段必须被删掉" not in text
        if channel in ("fcpxml", "premiere_xml"):
            for index in (1, 2, 3):
                assert f"三段精华 ({index}/3)" in text
        srt_path = Path(data.get("subtitle_path") or "")
        if srt_path.is_file():
            srt = srt_path.read_text(encoding="utf-8")
            assert "这段必须被删掉" not in srt
            assert srt.count("-->") == 3, srt


def test_copy_and_cover_frames_never_use_water_ranges(service, tmp_path, monkeypatch):
    made = make_project(service, tmp_path)
    cid = made["candidate"]["id"]
    seen: dict[str, list[str]] = {}

    def fake_generate(candidate, segments, **kwargs):
        seen["texts"] = [str(item.get("text") or "") for item in segments]
        return {
            "copy": {"title": "标题够长", "description": "描述", "tags": ["甲", "乙", "丙"]},
            "source": "rule",
            "notes": [],
        }

    monkeypatch.setattr(copywriter, "generate", fake_generate)
    monkeypatch.setattr(service, "_grab_cover", lambda *a, **k: {})
    started = rpc(service, "clip.copy", {"candidate_id": cid})
    job = wait_job(service, started["job"]["id"])
    assert job["status"] == "succeeded", job
    assert "这段必须被删掉" not in "".join(seen["texts"])
    assert len(seen["texts"]) == 3

    class FrameFFmpeg(FakeProbe):
        def __init__(self):
            super().__init__()
            self.points = []

        def thumbnail(self, source, dest, *, at, width, quality):
            Path(dest).parent.mkdir(parents=True, exist_ok=True)
            Path(dest).write_bytes(b"jpg")
            self.points.append(int(round(float(at) * 1000)))

    fake = FrameFFmpeg()
    monkeypatch.setattr(service, "_ffmpeg", fake)
    out = rpc(service, "clip.cover.frames", {"candidate_id": cid, "count": 4})
    assert len(out["frames"]) == 4
    kept = clip_ranges.normalize_ranges(RANGES)
    for point in fake.points:
        assert any(int(row["start_ms"]) <= point < int(row["end_ms"]) for row in kept), point


def test_multirange_hard_subtitle_never_falls_back_to_full_srt(service, tmp_path, monkeypatch):
    ranges = [
        {"start_ms": 17_000, "end_ms": 17_300},
        {"start_ms": 17_400, "end_ms": 17_700},
        {"start_ms": 17_800, "end_ms": 18_000},
    ]
    made = make_project(service, tmp_path, ranges=ranges)
    full_srt = made["root"] / "full.srt"
    full_srt.write_text(
        "1\n00:00:00,000 --> 00:00:01,000\n全片水段\n",
        encoding="utf-8",
    )
    service.repo.asset_upsert(made["project"]["id"], "subtitle", str(full_srt))
    monkeypatch.setattr(service, "_ffmpeg", FakeProbe())
    error = err(
        service,
        "clip.export",
        {
            "project_id": made["project"]["id"],
            "candidate_id": made["candidate"]["id"],
            "mode": "precise",
            "subtitle_mode": "hard",
        },
    )
    assert error["code"] == "CONFLICT"


def test_multirange_soft_subtitle_is_remapped_and_filename_carries_seam(
    service, tmp_path, monkeypatch
):
    made = make_project(service, tmp_path)
    monkeypatch.setattr(service, "_ffmpeg", FakeProbe())
    plan = service._clip_export_plan(made["project"]["id"], made["candidate"], subtitle_mode="soft")
    assert plan["seam_crossfade_ms"] == 50
    srt_path = Path(plan["subtitle"])
    assert srt_path.name.endswith("_50ms.srt")
    srt = srt_path.read_text(encoding="utf-8")
    assert "这段必须被删掉" not in srt
    assert "00:00:05,900 -->" in srt


def test_multirange_without_audio_does_not_apply_audio_seam(service, tmp_path, monkeypatch):
    made = make_project(service, tmp_path)

    class NoAudioProbe(FakeProbe):
        def probe(self, path):
            info = super().probe(path)
            info.has_audio = False
            return info

    fake = NoAudioProbe()
    monkeypatch.setattr(service, "_ffmpeg", fake)
    no_sub = service._clip_export_plan(
        made["project"]["id"], made["candidate"], subtitle_mode="none"
    )
    assert Path(no_sub["output"]).parent.is_dir()
    plan = service._clip_export_plan(made["project"]["id"], made["candidate"], subtitle_mode="soft")
    assert plan["seam_crossfade_ms"] == 0
    assert plan["effective_ms"] == 9_000
    srt = Path(plan["subtitle"]).read_text(encoding="utf-8")
    assert "00:00:06,000 -->" in srt

    def fake_run(ctx, payload, **kwargs):
        dest = Path(payload["output"])
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(b"x" * 32)
        return 0

    monkeypatch.setattr(service, "_run_multirange_export", fake_run)
    started = rpc(
        service,
        "clip.export",
        {
            "project_id": made["project"]["id"],
            "candidate_id": made["candidate"]["id"],
            "mode": "precise",
            "subtitle_mode": "none",
        },
    )
    job = wait_job(service, started["job"]["id"])
    assert job["status"] == "succeeded", job
    assert job["result"]["expected_ms"] == 9_000
    assert job["result"]["seam_crossfade_ms"] == 0


def test_jianying_multi_candidate_delivery_does_not_leak_full_transcript(
    service, tmp_path, monkeypatch
):
    made = make_project(service, tmp_path)
    project_id = made["project"]["id"]
    empty = service.repo.candidate_insert(
        project_id,
        kind="highlight",
        start_ms=17_000,
        end_ms=18_000,
        score=70,
        title="空章",
        source="ai",
        ranges=[{"start_ms": 17_000, "end_ms": 18_000}],
    )
    monkeypatch.setattr(service, "_ffmpeg", FakeProbe())

    class Ctx:
        def log(self, *_args, **_kwargs):
            pass

        def progress(self, *_args, **_kwargs):
            pass

    result = service._clip_deliver_job(
        Ctx(),
        {
            "project_id": project_id,
            "candidate_ids": [empty["id"], made["candidate"]["id"]],
            "channel": "jianying",
        },
    )
    assert result["clip_count"] == 4
    doc_path = Path(result["path"]) / "draft_content.json"
    doc = json.loads(doc_path.read_text(encoding="utf-8"))
    text_track = next(track for track in doc["tracks"] if track["type"] == "text")
    text_materials = {str(item["id"]): item for item in doc["materials"].get("texts") or []}
    texts = [
        json.loads(text_materials[str(seg["material_id"])]["content"])["text"]
        for seg in text_track["segments"]
    ]
    assert texts == ["第一段话", "第二段话", "第三段话"]
    assert "这段必须被删掉" not in "".join(texts)


def test_focus_window_clips_anchors_inside_points_and_cuts():
    focus = [
        {"t_ms": 500, "x": 0.1},
        {"t_ms": 2_500, "x": 0.2},
        {"t_ms": 4_500, "x": 0.3},
        {"t_ms": 7_000, "x": 0.4},
    ]
    points, cuts = WorkbenchService._focus_window(focus, [1_000, 3_000, 4_500, 6_000], 2_000, 5_000)
    assert points == [
        {"t_ms": 0, "x": 0.1},
        {"t_ms": 500, "x": 0.2},
        {"t_ms": 2_500, "x": 0.3},
    ]
    assert cuts == [1_000, 2_500]
