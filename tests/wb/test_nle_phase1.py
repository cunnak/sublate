"""Phase 1 S1 后端专项回归（NLE 5 通道 / 工程生成 / 伴生 SRT / 服务层多选）。

本文件只读写测试自己的 fake home 与 tmp_path，不触碰真实用户剪映草稿箱、配置或源素材。
覆盖 SPEC AC-A1、AC-B1–B3、AC-B4–B8（结构面）、AC-C1–C5 与 S-17 原子写清理。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
from pathlib import Path
from types import SimpleNamespace
import xml.etree.ElementTree as ET

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core import nle
from video_workbench.infra.files import reserve_output_pair, unique_output_pair


# ---------------------------------------------------------------- 常量 / 夹具


CAPABILITIES = {
    "fcpxml": {
        "tier": "recommended",
        "compat_status": "verified",
        "compat_code": "",
        "capabilities": {
            "timeline": True,
            "subtitle_track": False,
            "multi_clip": True,
            "copy_media": False,
        },
    },
    "otio": {
        "tier": "recommended",
        "compat_status": "verified",
        "compat_code": "",
        "capabilities": {
            "timeline": True,
            "subtitle_track": False,
            "multi_clip": True,
            "copy_media": False,
        },
    },
    "premiere_xml": {
        "tier": "recommended",
        "compat_status": "verified",
        "compat_code": "",
        "capabilities": {
            "timeline": True,
            "subtitle_track": False,
            "multi_clip": True,
            "copy_media": False,
        },
    },
    "bundle": {
        "tier": "fallback",
        "compat_status": "verified",
        "compat_code": "",
        "capabilities": {
            "timeline": False,
            "subtitle_track": False,
            "multi_clip": False,
            "copy_media": True,
        },
    },
    "jianying": {
        "tier": "legacy",
        "compat_status": "version_limited",
        "compat_code": "nle.jianying.v5_limit",
        "capabilities": {
            "timeline": True,
            "subtitle_track": True,
            "multi_clip": False,
            "copy_media": False,
        },
    },
}


def _clips() -> list[dict]:
    return [
        {"name": "第一段", "start_ms": 0, "end_ms": 1500},
        {"name": "第二段", "start_ms": 1500, "end_ms": 3000},
        {"name": "第三段", "start_ms": 5000, "end_ms": 6500},
    ]


class FakeFFmpeg:
    """只提供 probe；NLE 交付不转码，但工程要写画布尺寸与源时长。"""

    def __init__(self, *, duration_ms=60_000, width=1920, height=1080, fps=30.0, has_audio=True):
        self.ffmpeg = "ffmpeg"
        self.ffprobe = "ffprobe"
        self.duration_ms = duration_ms
        self.width = width
        self.height = height
        self.fps = fps
        self.has_audio = has_audio
        self.probed: list[str] = []

    def probe(self, path):
        from video_workbench.infra.ffmpeg import MediaInfo

        self.probed.append(str(path))
        return MediaInfo(
            duration_ms=self.duration_ms,
            width=self.width,
            height=self.height,
            fps=self.fps,
            vcodec="h264",
            acodec="aac",
            has_video=True,
            has_audio=self.has_audio,
            bytes=2048,
        )


class LegacyFFmpeg:
    """旧 stub：没有 has_audio 属性；服务层应按 True 兜底，不能伪造有声/无声结论。"""

    def __init__(self):
        self.ffmpeg = "ffmpeg"
        self.ffprobe = "ffprobe"

    def probe(self, path):
        return SimpleNamespace(
            duration_ms=60_000,
            width=1920,
            height=1080,
            fps=30.0,
            vcodec="h264",
            acodec="aac",
            has_video=True,
            bytes=2048,
        )


def _use_ffmpeg(service, monkeypatch):
    fake = FakeFFmpeg()
    monkeypatch.setattr(service, "_ffmpeg", fake)
    return fake


def _make_project(service, tmp_path: Path, *, spans=None, with_subtitles=False, subdir="p1"):
    root = tmp_path / subdir / "media" / "UP" / "标题"
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(
        title="标题", up_name="UP", root_dir=str(root), stage="analyzed"
    )
    source = root / "source.mp4"
    source.write_bytes(b"x" * 2048)
    service.repo.asset_upsert(project["id"], "source", str(source), bytes=2048, duration_ms=60_000)
    spans = spans or [(0, 1500)]
    candidates = []
    for index, (start_ms, end_ms) in enumerate(spans):
        candidates.append(
            service.repo.candidate_insert(
                project["id"],
                kind="highlight",
                start_ms=start_ms,
                end_ms=end_ms,
                score=80 + index,
                title=f"候选{index + 1}",
                source="ai",
            )
        )
    if with_subtitles:
        segments = []
        for index, (start_ms, end_ms) in enumerate(spans):
            segments.append(
                {
                    "start_ms": start_ms + 100,
                    "end_ms": min(end_ms, start_ms + 600),
                    "text": f"字幕{index + 1}",
                }
            )
        service.repo.transcript_upsert(
            project["id"], segments=segments, language="zh", model="tiny", srt_path=""
        )
    return {"project": project, "root": root, "candidates": candidates, "source": source}


def _call(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert out.get("ok"), out
    return out["data"]


def _err(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert not out.get("ok"), out
    return out["error"]


def _wait_job(service, job_id, timeout=10.0):
    import time

    deadline = time.time() + timeout
    while time.time() < deadline:
        job = service.jobs.get(job_id)
        if job and job["status"] in ("succeeded", "failed", "canceled"):
            return job
        time.sleep(0.02)
    raise AssertionError(f"任务没在 {timeout}s 内结束：{service.jobs.get(job_id)}")


def _deliver(service, params):
    data = _call(service, "clip.deliver", params)
    return data, _wait_job(service, data["job"]["id"])


# ---------------------------------------------------------------- AC-A1 detect_apps


def test_detect_apps_reads_fake_home_and_versions(tmp_path: Path):
    home = tmp_path / "Local"
    (home / "JianyingPro" / "Apps" / "11.4.9").mkdir(parents=True)
    (home / "JianyingPro" / "Apps" / "11.5.3.14501").mkdir(parents=True)
    (home / "CapCut" / "Apps" / "6.0.1.100").mkdir(parents=True)
    (home / "JianyingPro" / "User Data" / "Projects" / "com.lveditor.draft").mkdir(parents=True)
    (home / "CapCut" / "User Data" / "Projects" / "com.lveditor.draft").mkdir(parents=True)
    (home / "Adobe" / "Premiere Pro" / "2026").mkdir(parents=True)
    (home / "DaVinci Resolve Welcome").mkdir(parents=True)

    apps = nle.detect_apps(home=home)

    assert apps["jianying"]["found"] is True
    assert apps["jianying"]["edition"] == "jianying"
    assert apps["jianying"]["version"] == "11.5.3.14501"
    assert apps["jianying"]["root"].endswith("com.lveditor.draft")
    assert apps["resolve"]["found"] is True
    assert apps["premiere"]["found"] is True


def test_detect_apps_capcut_only(tmp_path: Path):
    home = tmp_path / "Local"
    (home / "CapCut" / "Apps" / "5.9.0").mkdir(parents=True)
    (home / "CapCut" / "User Data" / "Projects" / "com.lveditor.draft").mkdir(parents=True)

    apps = nle.detect_apps(home=home)

    assert apps["jianying"]["found"] is True
    assert apps["jianying"]["edition"] == "capcut"
    assert apps["jianying"]["version"] == "5.9.0"


def test_detect_apps_without_draft_root_is_not_found(tmp_path: Path):
    home = tmp_path / "Local"
    (home / "JianyingPro" / "Apps" / "11.5.3.14501").mkdir(parents=True)
    (home / "Adobe" / "Premiere Pro" / "2026").mkdir(parents=True)

    apps = nle.detect_apps(home=home)

    assert nle.find_jianying_root(home=home) is None
    assert apps["jianying"] == {"found": False, "root": "", "edition": "", "version": ""}
    assert apps["premiere"]["found"] is True


def test_detect_apps_explicit_home_does_not_read_real_env(tmp_path: Path, monkeypatch):
    real_local = tmp_path / "RealLocal"
    (real_local / "JianyingPro" / "User Data" / "Projects" / "com.lveditor.draft").mkdir(
        parents=True
    )
    (real_local / "Adobe" / "Premiere Pro").mkdir(parents=True)
    monkeypatch.setenv("LOCALAPPDATA", str(real_local))
    monkeypatch.setenv("PROGRAMFILES", str(real_local / "Program Files"))
    empty = tmp_path / "Empty"
    empty.mkdir()

    apps = nle.detect_apps(home=empty)

    assert apps["jianying"]["found"] is False
    assert apps["premiere"]["found"] is False
    assert apps["resolve"]["found"] is False


# ---------------------------------------------------------------- AC-B1 注册表 / 帧率 / URI


def test_channel_registry_matches_spec():
    assert nle.DEFAULT_CHANNEL == "fcpxml"
    assert nle.CHANNELS == ("fcpxml", "otio", "premiere_xml", "bundle", "jianying")
    assert set(nle.CHANNEL_LABELS) == set(nle.CHANNELS)
    assert nle.CHANNEL_CAPABILITIES == CAPABILITIES


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("FCPXML", "fcpxml"),
        ("  Otio  ", "otio"),
        ("Premiere_XML", "premiere_xml"),
        ("bundle", "bundle"),
        ("jianying", "jianying"),
    ],
)
def test_check_channel_accepts_five(raw: str, expected: str):
    assert nle.check_channel(raw) == expected


@pytest.mark.parametrize("bad", ["", "premiere", "剪映", None])
def test_check_channel_rejects_unknown_and_lists_channels(bad):
    with pytest.raises(WBError) as exc:
        nle.check_channel(bad)
    assert exc.value.code == "VALIDATION"
    for channel in nle.CHANNELS:
        assert channel in exc.value.message


@pytest.mark.parametrize(
    ("fps", "expected"),
    [
        (23.976, (24000, 1001, True)),
        (29.97, (30000, 1001, True)),
        (59.94, (60000, 1001, True)),
        (24, (24, 1, False)),
        (25, (25, 1, False)),
        (30, (30, 1, False)),
        (50, (50, 1, False)),
        (60, (60, 1, False)),
        ("29.97", (30000, 1001, True)),
    ],
)
def test_rational_fps_maps_ntsc_and_integer(fps, expected):
    assert nle.rational_fps(fps) == expected


@pytest.mark.parametrize("bad", [0, -1, float("nan"), float("inf"), "", "abc", None])
def test_rational_fps_rejects_invalid(bad):
    with pytest.raises(WBError) as exc:
        nle.rational_fps(bad)
    assert exc.value.code == "VALIDATION"


def test_media_file_uri_encodes_windows_path_without_copying(tmp_path: Path):
    path = tmp_path / "媒体 目录" / "源 文件.mp4"
    path.parent.mkdir(parents=True, exist_ok=True)

    uri = nle.media_file_uri(path)
    assert uri.startswith("file:///")
    assert " " not in uri
    assert "媒体" not in uri
    assert "%E5%AA%92%E4%BD%93" in uri
    assert "%20" in uri
    assert not path.exists()

    premiere = nle.media_file_uri(path, style="premiere")
    assert premiere.startswith("file://localhost/")
    assert " " not in premiere
    with pytest.raises(WBError) as exc:
        nle.media_file_uri(path, style="bad")
    assert exc.value.code == "VALIDATION"


# ---------------------------------------------------------------- AC-B4 FCPXML


def test_fcpxml_multi_segment_structure():
    xml_text = nle.fcpxml_document(
        name="测试工程",
        video_path="C:/media/source.mp4",
        clips=_clips(),
        width=1920,
        height=1080,
        fps=29.97,
        source_duration_ms=10_000,
        has_audio=True,
    )
    assert xml_text.startswith('<?xml version="1.0" encoding="UTF-8"?>')
    assert xml_text.index("<!DOCTYPE fcpxml>") < xml_text.index("<fcpxml")
    root = ET.fromstring(xml_text)
    assert root.tag == "fcpxml"
    assert root.attrib["version"] == "1.10"

    fmt = root.find("./resources/format")
    assert fmt is not None and fmt.attrib["id"] == "r1"
    assert fmt.attrib["frameDuration"] == "1001/30000s"
    asset = root.find("./resources/asset")
    assert asset is not None and asset.attrib["id"] == "r2"
    assert asset.attrib["hasAudio"] == "1"
    media_rep = asset.find("media-rep")
    assert media_rep is not None and media_rep.attrib["kind"] == "original-media"
    assert media_rep.attrib["src"].startswith("file:///")

    spine = root.findall("./library/event/project/sequence/spine/asset-clip")
    assert len(spine) == 3
    num, den, _ = nle.rational_fps(29.97)
    offset = 0
    for row, clip in zip(_clips(), spine):
        _start, _end, duration = nle.align_frames(row["start_ms"], row["end_ms"], fps=29.97)
        assert clip.attrib["offset"] == nle.frames_to_rational(offset, num, den)
        assert clip.attrib["duration"] == nle.frames_to_rational(duration, num, den)
        offset += duration
    seq = root.find("./library/event/project/sequence")
    assert seq is not None
    assert seq.attrib["duration"] == nle.frames_to_rational(offset, num, den)


def test_fcpxml_audio_flag_and_chinese_path_encoding(tmp_path: Path):
    video = tmp_path / "素材 目录" / "源 文件.mp4"
    xml_text = nle.fcpxml_document(
        name="编码",
        video_path=str(video),
        clips=[{"name": "一段", "start_ms": 0, "end_ms": 1000}],
        has_audio=False,
        source_duration_ms=1000,
    )
    root = ET.fromstring(xml_text)
    asset = root.find("./resources/asset")
    assert asset is not None
    assert asset.attrib["hasAudio"] == "0"
    assert "audioSources" not in asset.attrib
    assert "audioChannels" not in asset.attrib
    assert "audioRate" not in asset.attrib
    media_rep = asset.find("media-rep")
    assert media_rep is not None
    src = media_rep.attrib["src"]
    assert "%E7%B4%A0%E6%9D%90" in src
    assert "%20" in src
    assert "素材" not in src


def test_fcpxml_escapes_malicious_text_roundtrip():
    name = "项目 <&\"' ]]> 结束"
    clips = [{"name": name, "start_ms": 0, "end_ms": 1000}]
    xml_text = nle.fcpxml_document(
        name=name, video_path="C:/media/a&b.mp4", clips=clips, source_duration_ms=1000
    )
    root = ET.fromstring(xml_text)
    event = root.find("./library/event")
    project = root.find("./library/event/project")
    clip = root.find("./library/event/project/sequence/spine/asset-clip")
    assert event is not None and event.attrib["name"] == name
    assert project is not None and project.attrib["name"] == name
    assert clip is not None and clip.attrib["name"] == name


# ---------------------------------------------------------------- AC-B5 Premiere XMEML


@pytest.mark.parametrize(
    ("fps", "timebase", "ntsc"),
    [
        (23.976, "24", "TRUE"),
        (29.97, "30", "TRUE"),
        (59.94, "60", "TRUE"),
        (24, "24", "FALSE"),
        (25, "25", "FALSE"),
        (30, "30", "FALSE"),
        (50, "50", "FALSE"),
        (60, "60", "FALSE"),
    ],
)
def test_premiere_rate_mapping(fps, timebase, ntsc):
    xml_text = nle.premiere_xml_document(
        name="帧率",
        video_path="C:/media/source.mp4",
        clips=[{"name": "一段", "start_ms": 0, "end_ms": 1000}],
        fps=fps,
        source_duration_ms=1000,
    )
    root = ET.fromstring(xml_text)
    assert root.findtext("./sequence/rate/timebase") == timebase
    assert root.findtext("./sequence/rate/ntsc") == ntsc


def test_premiere_multi_segment_audio_video_links(tmp_path: Path):
    video = tmp_path / "素材 目录" / "源 文件.mp4"
    xml_text = nle.premiere_xml_document(
        name="Premiere 工程 <&\"'>",
        video_path=str(video),
        clips=_clips(),
        width=1920,
        height=1080,
        fps=23.976,
        source_duration_ms=10_000,
        has_audio=True,
    )
    root = ET.fromstring(xml_text)
    assert root.tag == "xmeml" and root.attrib["version"] == "4"
    sequence = root.find("sequence")
    assert sequence is not None
    video_items = sequence.findall("./media/video/track/clipitem")
    audio_items = sequence.findall("./media/audio/track/clipitem")
    assert len(video_items) == 3
    assert len(audio_items) == 3
    num, den, _ntsc = nle.rational_fps(23.976); source_frames = nle.round_half_up(10_000 * num / (1000 * den)); timeline_end = max(int(item.findtext("end")) for item in video_items); total_source_frames = max(source_frames, timeline_end)
    offset = 0
    for index, (video_item, audio_item) in enumerate(zip(video_items, audio_items), 1):
        assert video_item.attrib["id"] == f"clipitem-v-{index}"
        assert audio_item.attrib["id"] == f"clipitem-a-{index}"
        assert int(video_item.findtext("start")) == offset
        assert int(video_item.findtext("duration")) == int(audio_item.findtext("duration")) == total_source_frames
        offset = int(video_item.findtext("end"))
        v_link = video_item.find("link")
        a_link = audio_item.find("link")
        assert v_link is not None and a_link is not None
        assert v_link.findtext("linkclipref") == f"clipitem-a-{index}"
        assert v_link.findtext("mediatype") == "audio"
        assert v_link.findtext("trackindex") == "1"
        assert v_link.findtext("clipindex") == str(index)
        assert a_link.findtext("linkclipref") == f"clipitem-v-{index}"
        assert a_link.findtext("mediatype") == "video"
        assert a_link.findtext("trackindex") == "1"

    first_file = video_items[0].find("file")
    assert first_file is not None and first_file.attrib["id"] == "file-1"
    file_audio = first_file.find("./media/audio")
    assert file_audio is not None
    assert file_audio.findtext("./samplecharacteristics/depth") == "16"
    assert file_audio.findtext("./samplecharacteristics/samplerate") == "48000"
    assert file_audio.findtext("channelcount") == "2"
    pathurl = first_file.findtext("pathurl")
    assert pathurl is not None and pathurl.startswith("file://localhost/")
    assert " " not in pathurl and "素材" not in pathurl
    assert "%E7%B4%A0%E6%9D%90" in pathurl
    for item in video_items[1:]:
        file_el = item.find("file")
        assert file_el is not None and file_el.attrib == {"id": "file-1"}


def test_premiere_without_audio_has_no_audio_track():
    xml_text = nle.premiere_xml_document(
        name="无声",
        video_path="C:/media/source.mp4",
        clips=[{"name": "一段", "start_ms": 0, "end_ms": 1000}],
        has_audio=False,
    )
    root = ET.fromstring(xml_text)
    assert root.find("./sequence/media/audio") is None


def test_premiere_escapes_malicious_text_roundtrip():
    name = "Premiere <&\"' ]]> 结束"
    clips = [{"name": name, "start_ms": 0, "end_ms": 1000}]
    xml_text = nle.premiere_xml_document(
        name=name, video_path="C:/media/a&b.mp4", clips=clips, source_duration_ms=1000
    )
    root = ET.fromstring(xml_text)
    assert root.findtext("./sequence/name") == name
    assert root.findtext("./sequence/media/video/track/clipitem/name") == name


# ---------------------------------------------------------------- AC-B6 OTIO


def test_otio_legacy_single_clip_arguments():
    doc = nle.otio_document(
        name="单段",
        video_path="C:/media/source.mp4",
        start_ms=2000,
        end_ms=5000,
        source_duration_ms=60_000,
    )
    children = doc["tracks"]["children"]
    assert [track["name"] for track in children] == ["V1", "A1"]
    assert children[0]["kind"] == "Video"
    assert children[1]["kind"] == "Audio"
    assert len(children[0]["children"]) == 1
    clip = children[0]["children"][0]
    assert clip["source_range"]["start_time"]["value"] == 60.0
    assert clip["source_range"]["duration"]["value"] == 90.0


def test_otio_multi_clip_v1_a1_and_source_ranges():
    doc = nle.otio_document(
        name="多段",
        video_path="C:/media/source.mp4",
        clips=_clips(),
        rate=29.97,
        source_duration_ms=10_000,
        has_audio=True,
    )
    children = doc["tracks"]["children"]
    assert [track["name"] for track in children] == ["V1", "A1"]
    assert children[0]["kind"] == "Video"
    assert children[1]["kind"] == "Audio"
    assert len(children[0]["children"]) == 3
    assert len(children[1]["children"]) == 3
    num, den, _ = nle.rational_fps(29.97)
    for row, clip in zip(_clips(), children[0]["children"]):
        start_frame, _end_frame, duration_frames = nle.align_frames(
            row["start_ms"], row["end_ms"], fps=29.97
        )
        assert clip["name"] == row["name"]
        assert clip["source_range"]["start_time"]["value"] == start_frame
        assert clip["source_range"]["duration"]["value"] == duration_frames
        assert clip["source_range"]["start_time"]["rate"] == num / den
    json.loads(json.dumps(doc, ensure_ascii=False))


def test_otio_without_audio_has_only_video_track():
    doc = nle.otio_document(
        name="无声",
        video_path="C:/media/source.mp4",
        clips=_clips(),
        has_audio=False,
    )
    assert [track["name"] for track in doc["tracks"]["children"]] == ["V1"]


# ---------------------------------------------------------------- AC-B7 SRT


def test_build_aligned_srt_single_clip_zero_point_and_clipping():
    srt = nle.build_aligned_srt(
        [
            {"start_ms": 9000, "end_ms": 10050, "text": "范围外一半"},
            {"start_ms": 10500, "end_ms": 12000, "text": "第一句"},
            {"start_ms": 14000, "end_ms": 15200, "text": "第二句"},
        ],
        [{"name": "a", "start_ms": 10000, "end_ms": 15000}],
    )
    assert srt.rstrip("\n") == (
        "1\n00:00:00,500 --> 00:00:02,000\n第一句\n\n2\n00:00:04,000 --> 00:00:05,000\n第二句"
    )


def test_build_aligned_srt_multi_clip_accumulates_offsets():
    srt = nle.build_aligned_srt(
        [
            {"start_ms": 1500, "end_ms": 2000, "text": "一"},
            {"start_ms": 5200, "end_ms": 5600, "text": "二"},
        ],
        [
            {"name": "a", "start_ms": 1000, "end_ms": 3000},
            {"name": "b", "start_ms": 5000, "end_ms": 7000},
        ],
    )
    assert "00:00:00,500 --> 00:00:01,000\n一" in srt
    assert "00:00:02,200 --> 00:00:02,600\n二" in srt
    assert srt.count("-->") == 2  # 2 条 cue，每条时间戳分隔符一次


def test_build_aligned_srt_filters_fragments_under_80ms():
    clips = [{"name": "a", "start_ms": 1000, "end_ms": 5000}]
    dropped = nle.build_aligned_srt([{"start_ms": 1000, "end_ms": 1079, "text": "短"}], clips)
    kept = nle.build_aligned_srt([{"start_ms": 1000, "end_ms": 1080, "text": "边界"}], clips)
    assert dropped == ""
    assert "00:00:00,000 --> 00:00:00,080\n边界" in kept


def test_build_aligned_srt_empty_or_out_of_range_is_empty():
    clips = [{"name": "a", "start_ms": 5000, "end_ms": 7000}]
    assert nle.build_aligned_srt([], clips) == ""
    assert nle.build_aligned_srt([{"start_ms": 0, "end_ms": 1000, "text": "范围外"}], clips) == ""
    assert nle.build_aligned_srt([{"start_ms": 5100, "end_ms": 6000, "text": "  "}], clips) == ""


def test_subtitle_file_cleans_text_before_formatting(service, tmp_path: Path):
    made = _make_project(service, tmp_path)
    project_id = made["project"]["id"]
    service.repo.transcript_upsert(
        project_id,
        segments=[
            {"start_ms": 0, "end_ms": 1000, "text": "前 --> 后"},
            {"start_ms": 1000, "end_ms": 2000, "text": "第一行\n\n第二行"},
        ],
        language="zh",
        model="tiny",
        srt_path="",
    )
    srt = Path(service._subtitle_file(project_id)).read_text(encoding="utf-8")
    assert "00:00:00,000 --> 00:00:01,000" in srt
    assert "前 --&gt; 后" in srt
    assert "第一行\n第二行" in srt
    assert "第一行\n\n第二行" not in srt


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("a\r\nb\rc", "a\nb\nc"),
        ("第一行\n\n第二行", "第一行\n第二行"),
        ("a\x00b", "ab"),
        ("前 --> 后", "前 --&gt; 后"),
        ("<!-- x -->", "&lt;!-- x --&gt;"),
        ("  \n\t", ""),
        ("普通字幕", "普通字幕"),
    ],
)
def test_normalize_cue_text(raw: str, expected: str):
    assert nle.normalize_cue_text(raw) == expected


def test_normalize_cue_text_rejects_non_string():
    with pytest.raises(WBError) as exc:
        nle.normalize_cue_text(123)
    assert exc.value.code == "VALIDATION"


# ---------------------------------------------------------------- AC-B8 / S-17 原子写


class _OsProxy:
    def __init__(self, real_os):
        self._real = real_os

    def __getattr__(self, name):
        return getattr(self._real, name)

    def replace(self, *args, **kwargs):
        raise RuntimeError("simulated replace failure")


def test_write_jianying_refuses_existing_folder_without_touching_files(tmp_path: Path):
    folder = tmp_path / "existing-draft"
    folder.mkdir()
    keep = folder / "keep.txt"
    keep.write_bytes(b"keep-bytes")
    with pytest.raises(WBError) as exc:
        nle.write_jianying(folder, {"tracks": []}, {"draft_name": "x"})
    assert exc.value.code == "CONFLICT"
    assert keep.read_bytes() == b"keep-bytes"
    assert sorted(path.name for path in folder.iterdir()) == ["keep.txt"]


@pytest.mark.parametrize("kind", ["fcpxml", "premiere_xml", "otio"])
def test_professional_writers_are_atomic(tmp_path: Path, monkeypatch, kind: str):
    import video_workbench.infra.files as files_mod

    target = tmp_path / f"out_{kind}"
    if kind == "fcpxml":

        def write():
            return nle.write_fcpxml(
                target,
                nle.fcpxml_document(
                    name="原子",
                    video_path="C:/media/source.mp4",
                    clips=[{"name": "a", "start_ms": 0, "end_ms": 1000}],
                ),
            )
    elif kind == "premiere_xml":

        def write():
            return nle.write_premiere_xml(
                target,
                nle.premiere_xml_document(
                    name="原子",
                    video_path="C:/media/source.mp4",
                    clips=[{"name": "a", "start_ms": 0, "end_ms": 1000}],
                ),
            )
    else:

        def write():
            return nle.write_otio(
                target,
                nle.otio_document(
                    name="原子",
                    video_path="C:/media/source.mp4",
                    clips=[{"name": "a", "start_ms": 0, "end_ms": 1000}],
                ),
            )

    monkeypatch.setattr(files_mod, "os", _OsProxy(files_mod.os))
    with pytest.raises(RuntimeError):
        write()
    assert not target.exists()
    assert list(tmp_path.glob("*.tmp")) == []

    target.write_text("old", encoding="utf-8")
    with pytest.raises(RuntimeError):
        write()
    assert target.read_text(encoding="utf-8") == "old"
    assert list(tmp_path.glob("*.tmp")) == []


# ---------------------------------------------------------------- AC-C1 nle_info


def test_nle_info_five_channels_and_basename_roots(service, monkeypatch):
    monkeypatch.setattr(
        nle,
        "detect_apps",
        lambda home=None: {
            "jianying": {
                "found": True,
                "root": "C:/Users/example/AppData/Local/JianyingPro/User Data/Projects/com.lveditor.draft",
                "edition": "jianying",
                "version": "11.5.3.14501",
            },
            "resolve": {"found": True, "root": "C:/Program Files/Blackmagic Design"},
            "premiere": {
                "found": True,
                "root": "C:/Program Files/Adobe/Adobe Premiere Pro 2026",
            },
        },
    )
    data = _call(service, "nle.info")
    assert [item["key"] for item in data["channels"]] == list(nle.CHANNELS)
    assert data["default_channel"] == "fcpxml"
    assert data["apps"]["jianying"]["root"] == "com.lveditor.draft"
    assert data["apps"]["resolve"]["root"] == "Blackmagic Design"
    assert data["apps"]["premiere"]["root"] == "Adobe Premiere Pro 2026"
    blob = json.dumps(data, ensure_ascii=False)
    assert "C:/Users/example" not in blob
    assert "C:/Program Files" not in blob


# ---------------------------------------------------------------- AC-C2–C5 / S-17 服务层


def test_clip_deliver_selection_order_and_timeline_sort(service, tmp_path: Path, monkeypatch):
    made = _make_project(service, tmp_path, spans=[(2000, 3000), (0, 1000), (1000, 2000)])
    _use_ffmpeg(service, monkeypatch)
    ids = [candidate["id"] for candidate in made["candidates"]]

    _data, job = _deliver(
        service,
        {
            "project_id": made["project"]["id"],
            "candidate_ids": [ids[1], ids[2], ids[0]],
            "order_mode": "timeline",
            "channel": "fcpxml",
        },
    )
    assert job["status"] == "succeeded", job
    assert job["result"]["candidate_ids"] == [ids[1], ids[2], ids[0]]

    _data, job2 = _deliver(
        service,
        {
            "project_id": made["project"]["id"],
            "candidate_ids": [ids[2], ids[0], ids[1]],
            "order_mode": "selection",
            "channel": "fcpxml",
        },
    )
    assert job2["status"] == "succeeded", job2
    assert job2["result"]["candidate_ids"] == [ids[2], ids[0], ids[1]]
    assert job2["result"]["order_mode"] == "selection"
    assert job2["result"]["clip_count"] == 3


def test_clip_deliver_dedupes_candidate_ids(service, tmp_path: Path, monkeypatch):
    made = _make_project(service, tmp_path, spans=[(0, 1000), (1000, 2000)])
    _use_ffmpeg(service, monkeypatch)
    ids = [candidate["id"] for candidate in made["candidates"]]

    _data, job = _deliver(
        service,
        {
            "project_id": made["project"]["id"],
            "candidate_ids": [ids[0], ids[1], ids[0]],
            "channel": "fcpxml",
        },
    )
    assert job["status"] == "succeeded", job
    assert job["result"]["candidate_ids"] == ids


@pytest.mark.parametrize("channel", ["bundle", "jianying"])
def test_clip_deliver_rejects_multi_on_unsupported_channels(service, tmp_path: Path, channel: str):
    made = _make_project(service, tmp_path, spans=[(0, 1000), (1000, 2000)])
    ids = [candidate["id"] for candidate in made["candidates"]]
    error = _err(
        service,
        "clip.deliver",
        {
            "project_id": made["project"]["id"],
            "candidate_ids": ids,
            "channel": channel,
        },
    )
    assert error["code"] == "VALIDATION"
    assert error["msg_code"] == "err.NLE_MULTI_CLIP_UNSUPPORTED"
    assert "FCPXML / OTIO / Premiere XML" in error["message"]


def test_clip_deliver_validation_edges(service, tmp_path: Path):
    made = _make_project(service, tmp_path)
    pid = made["project"]["id"]
    cid = made["candidates"][0]["id"]
    other = _make_project(service, tmp_path, spans=[(0, 1000)], subdir="p2")

    bad_order = _err(
        service,
        "clip.deliver",
        {"project_id": pid, "candidate_ids": [cid], "order_mode": "bad"},
    )
    assert bad_order["code"] == "VALIDATION"
    assert bad_order["msg_code"] == "err.NLE_ORDER_MODE_INVALID"

    empty = _err(service, "clip.deliver", {"project_id": pid, "candidate_ids": []})
    assert empty["code"] == "VALIDATION"
    assert "至少选择一个片段" in empty["message"]

    missing = _err(service, "clip.deliver", {"project_id": pid, "candidate_id": ""})
    assert missing["code"] == "NOT_FOUND"

    cross = _err(
        service,
        "clip.deliver",
        {
            "project_id": pid,
            "candidate_ids": [cid, other["candidates"][0]["id"]],
            "channel": "fcpxml",
        },
    )
    assert cross["code"] == "VALIDATION"
    assert "候选不属于这个项目" in cross["message"]

    bad_channel = _err(
        service,
        "clip.deliver",
        {"project_id": pid, "candidate_id": cid, "channel": "premiere"},
    )
    assert bad_channel["code"] == "VALIDATION"
    for channel in nle.CHANNELS:
        assert channel in bad_channel["message"]


def test_clip_deliver_fcpxml_writes_srt_and_registers_export(service, tmp_path: Path, monkeypatch):
    made = _make_project(service, tmp_path, spans=[(0, 1000), (1000, 2500)], with_subtitles=True)
    _use_ffmpeg(service, monkeypatch)
    pid = made["project"]["id"]
    _data, job = _deliver(
        service,
        {
            "project_id": pid,
            "candidate_ids": [c["id"] for c in made["candidates"]],
            "channel": "fcpxml",
        },
    )
    assert job["status"] == "succeeded", job
    result = job["result"]
    assert result["channel"] == "fcpxml"
    assert result["clip_count"] == 2
    assert result["path"].endswith("_fcpxml.fcpxml")
    assert result["subtitle_path"].endswith(".srt")
    assert Path(result["subtitle_path"]).is_file()
    assert (Path(result["path"]).parent / Path(result["subtitle_path"]).name).is_file()
    assert Path(result["path"]).parent.name == "nle"
    assert Path(result["path"]).parent.parent.name == "export"
    assert set(Path(p).suffix for p in result["files"]) <= {".fcpxml", ".srt"}
    for path in result["files"]:
        assert Path(path).is_file()
        assert Path(path).parent == Path(result["path"]).parent
    notes = "\n".join(result["notes"])
    assert "字幕样式不跟随" in notes
    assert "伴生 .srt" in notes
    exports = [asset for asset in service.repo.asset_list(pid) if asset.get("kind") == "export"]
    assert any(str(asset.get("path")) == result["path"] for asset in exports)


def test_clip_deliver_no_subtitles_does_not_create_empty_srt(service, tmp_path: Path, monkeypatch):
    made = _make_project(service, tmp_path)
    _use_ffmpeg(service, monkeypatch)
    _data, job = _deliver(
        service,
        {
            "project_id": made["project"]["id"],
            "candidate_id": made["candidates"][0]["id"],
            "channel": "fcpxml",
        },
    )
    assert job["status"] == "succeeded", job
    result = job["result"]
    assert result["subtitle_path"] == ""
    assert not list(Path(result["path"]).parent.glob("*.srt"))


@pytest.mark.parametrize(
    ("channel", "suffix"),
    [
        ("fcpxml", "_fcpxml.fcpxml"),
        ("premiere_xml", "_premiere_xml.xml"),
        ("otio", "_otio.otio"),
    ],
)
def test_professional_channels_write_expected_suffix(
    service, tmp_path: Path, monkeypatch, channel: str, suffix: str
):
    made = _make_project(service, tmp_path)
    _use_ffmpeg(service, monkeypatch)
    _data, job = _deliver(
        service,
        {
            "project_id": made["project"]["id"],
            "candidate_id": made["candidates"][0]["id"],
            "channel": channel,
        },
    )
    assert job["status"] == "succeeded", job
    assert job["result"]["path"].endswith(suffix)
    assert Path(job["result"]["path"]).is_file()


def _fcpxml_asset_has_audio(service, tmp_path: Path, monkeypatch, ffmpeg) -> str:
    made = _make_project(service, tmp_path)
    monkeypatch.setattr(service, "_ffmpeg", ffmpeg)
    _data, job = _deliver(
        service,
        {
            "project_id": made["project"]["id"],
            "candidate_id": made["candidates"][0]["id"],
            "channel": "fcpxml",
        },
    )
    assert job["status"] == "succeeded", job
    root = ET.fromstring(Path(job["result"]["path"]).read_text(encoding="utf-8"))
    asset = root.find("./resources/asset")
    assert asset is not None
    return asset.attrib["hasAudio"]


def test_fcpxml_uses_probe_has_audio_false(service, tmp_path: Path, monkeypatch):
    assert (
        _fcpxml_asset_has_audio(service, tmp_path, monkeypatch, FakeFFmpeg(has_audio=False)) == "0"
    )


def test_fcpxml_legacy_probe_without_has_audio_defaults_true(service, tmp_path: Path, monkeypatch):
    assert _fcpxml_asset_has_audio(service, tmp_path, monkeypatch, LegacyFFmpeg()) == "1"


def test_duplicate_deliveries_get_unique_paths(service, tmp_path: Path, monkeypatch):
    made = _make_project(service, tmp_path)
    _use_ffmpeg(service, monkeypatch)
    params = {
        "project_id": made["project"]["id"],
        "candidate_id": made["candidates"][0]["id"],
        "channel": "fcpxml",
    }
    _data, first = _deliver(service, params)
    _data, second = _deliver(service, params)
    assert first["status"] == "succeeded" and second["status"] == "succeeded"
    assert first["result"]["path"] != second["result"]["path"]
    assert Path(first["result"]["path"]).is_file()
    assert Path(second["result"]["path"]).is_file()


def test_unique_output_pair_reserves_existing_srt(tmp_path: Path):
    out = tmp_path / "out"
    out.mkdir()
    preset = out / "工程_fcpxml.srt"
    preset.write_text("preset", encoding="utf-8")

    target, srt_path, created = unique_output_pair(out, "工程", "_fcpxml.fcpxml")

    assert target.name == "工程_fcpxml-2.fcpxml"
    assert srt_path.name == "工程_fcpxml-2.srt"
    assert created == set()
    assert preset.read_text(encoding="utf-8") == "preset"


def test_unique_output_pair_concurrent_paths_differ(tmp_path: Path):
    import video_workbench.app.service as service_mod

    out = tmp_path / "out"
    out.mkdir()
    barrier = threading.Barrier(2)
    results: list[str] = []
    errors: list[BaseException] = []

    def worker(index: int):
        try:
            barrier.wait(timeout=5)
            with service_mod._NLE_EXPORT_LOCK:
                target, _srt, _created = unique_output_pair(out, "并发", "_fcpxml.fcpxml")
                target.write_text(f"x{index}", encoding="utf-8")
                results.append(target.name)
        except BaseException as exc:  # noqa: BLE001 - 线程异常要带回来断言
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=10)
    assert not errors
    assert len(results) == 2
    assert len(set(results)) == 2


def test_failed_srt_write_cleans_only_created_files(service, tmp_path: Path, monkeypatch):
    import video_workbench.app.service as service_mod

    made = _make_project(service, tmp_path, with_subtitles=True)
    _use_ffmpeg(service, monkeypatch)
    project = made["project"]
    candidate = made["candidates"][0]
    name = nle.safe_draft_name(f"{project['title']}_{candidate['title']}")
    out_dir = Path(project["root_dir"]) / "export" / "nle"
    out_dir.mkdir(parents=True, exist_ok=True)
    preset_srt = out_dir / f"{name}_fcpxml.srt"
    preset_srt.write_text("preset", encoding="utf-8")

    real_atomic = service_mod.atomic_write_text

    def flaky_atomic(path, text, encoding="utf-8"):
        if str(path).endswith(".srt"):
            raise RuntimeError("simulated srt write failure")
        return real_atomic(path, text, encoding=encoding)

    monkeypatch.setattr(service_mod, "atomic_write_text", flaky_atomic)
    _data, job = _deliver(
        service,
        {
            "project_id": project["id"],
            "candidate_id": candidate["id"],
            "channel": "fcpxml",
        },
    )
    assert job["status"] == "failed"
    assert preset_srt.read_text(encoding="utf-8") == "preset"
    assert not list(out_dir.glob("*.fcpxml"))
    assert not list(out_dir.glob("*.tmp"))


def test_reserve_output_pair_creates_empty_placeholders(tmp_path: Path):
    out = tmp_path / "out"
    target, srt_path, created = reserve_output_pair(out, "工程", "_fcpxml.fcpxml")
    assert target.is_file() and srt_path.is_file()
    assert target.stat().st_size == 0 and srt_path.stat().st_size == 0
    assert created == {target, srt_path}

    second, second_srt, second_created = reserve_output_pair(out, "工程", "_fcpxml.fcpxml")
    assert second.name == "工程_fcpxml-2.fcpxml"
    assert second_srt.name == "工程_fcpxml-2.srt"
    assert second_created == {second, second_srt}


def test_accept_p6_snapshot_covers_both_draft_roots(tmp_path: Path, monkeypatch):
    import importlib.util

    script = Path(__file__).resolve().parents[2] / "scripts" / "accept_p6_nle.py"
    spec = importlib.util.spec_from_file_location("accept_p6_nle_snapshot_test", script)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    fake_local = tmp_path / "local"
    fake_home = tmp_path / "home"
    fake_home.mkdir()
    for rel in (
        "JianyingPro/User Data/Projects/com.lveditor.draft",
        "CapCut/User Data/Projects/com.lveditor.draft",
    ):
        folder = fake_local / rel
        folder.mkdir(parents=True)
        (folder / "draft_content.json").write_text("{}", encoding="utf-8")

    monkeypatch.setattr(module, "REAL_LOCALAPPDATA", str(fake_local))
    monkeypatch.setattr(module, "REAL_HOME", fake_home)
    monkeypatch.setattr(module, "REAL_USERPROFILE", str(fake_home))
    snapshot = module._snapshot_user_files()
    names = list(snapshot)
    assert any("JianyingPro" in name for name in names)
    assert any("CapCut" in name for name in names)
    assert module._is_draft_path("<LOCALAPPDATA>\\CapCut\\x.json") is True


def test_accept_p6_allow_app_only_ignores_draft_changes(tmp_path: Path, monkeypatch):
    import importlib.util

    script = Path(__file__).resolve().parents[2] / "scripts" / "accept_p6_nle.py"
    spec = importlib.util.spec_from_file_location("accept_p6_nle_allow_app_test", script)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    before = {
        "<USER_HOME>\\config.yaml": "cfg",
        "<LOCALAPPDATA>\\JianyingPro\\draft.json": "old",
    }
    after = {
        "<USER_HOME>\\config.yaml": "cfg",
        "<LOCALAPPDATA>\\JianyingPro\\draft.json": "new",
    }
    monkeypatch.setattr(module, "_snapshot_user_files", lambda: after)

    module.FAILS.clear()
    module._assert_snapshot_unchanged(before, "fake-home", allow_draft_change=True)
    assert module.FAILS == []

    module.FAILS.clear()
    module._assert_snapshot_unchanged(before, "fake-home", allow_draft_change=False)
    assert module.FAILS == ["fake-home 前后原始字节 sha256 一致"]
    module.FAILS.clear()


def _run_accept_p6_cli(
    tmp_path: Path, *args: str
) -> tuple[subprocess.CompletedProcess[str], list[Path], Path]:
    repo = Path(__file__).resolve().parents[2]
    proj = tmp_path / "proj"
    (proj / "scripts").mkdir(parents=True)
    script = proj / "scripts" / "accept_p6_nle.py"
    shutil.copy2(repo / "scripts" / "accept_p6_nle.py", script)
    local = tmp_path / "local"
    roots: list[Path] = []
    for rel in (
        "JianyingPro/User Data/Projects/com.lveditor.draft",
        "CapCut/User Data/Projects/com.lveditor.draft",
    ):
        root = local / Path(rel)
        root.mkdir(parents=True)
        existing = root / "existing-draft"
        existing.mkdir()
        (existing / "draft_content.json").write_text(f"existing-{root.name}", encoding="utf-8")
        (existing / "draft_meta_info.json").write_text(f"meta-{root.name}", encoding="utf-8")
        roots.append(root)
    fake_home = tmp_path / "home"
    (fake_home / ".video-workbench").mkdir(parents=True)
    fake_config = fake_home / ".video-workbench" / "workbench.json"
    fake_config.write_text('{"sentinel":"keep"}', encoding="utf-8")
    env = dict(os.environ)
    env["HOME"] = str(fake_home)
    env["USERPROFILE"] = str(fake_home)
    env["LOCALAPPDATA"] = str(local)
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONPATH"] = str(repo)
    proc = subprocess.run(
        [
            sys.executable,
            "-B",
            str(script),
            *args,
            "--config",
            str(tmp_path / "workbench.json"),
        ],
        cwd=proj,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=180,
    )
    return proc, roots, fake_home


def _existing_draft_bytes(roots: list[Path]) -> dict[str, bytes]:
    result: dict[str, bytes] = {}
    for root in roots:
        label = root.parts[-4]
        folder = root / "existing-draft"
        for name in ("draft_content.json", "draft_meta_info.json"):
            result[label + "/" + name] = (folder / name).read_bytes()
    return result


def test_accept_p6_cli_fake_home_default_no_app(tmp_path: Path):
    proc, roots, fake_home = _run_accept_p6_cli(tmp_path)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "PLACE_IN_APP_SKIPPED" in proc.stdout
    assert not [
        path
        for root in roots
        for path in root.glob("*/draft_content.json")
        if path.parent.name != "existing-draft"
    ]
    assert (fake_home / ".video-workbench" / "workbench.json").read_text(
        encoding="utf-8"
    ) == '{"sentinel":"keep"}'


def test_accept_p6_cli_fake_home_allow_app_writes_only_fake_draft(tmp_path: Path):
    proc, roots, fake_home = _run_accept_p6_cli(tmp_path, "--allow-app")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "P6-04 五通道交付验收：全部通过" in proc.stdout
    assert "真实用户配置/草稿箱（配置）前后原始字节 sha256 一致" in proc.stdout
    written = [
        path
        for root in roots
        for path in root.glob("*/draft_content.json")
        if path.parent.name != "existing-draft"
    ]
    assert len(written) == 1
    assert _existing_draft_bytes(roots) == {
        "JianyingPro/draft_content.json": b"existing-com.lveditor.draft",
        "JianyingPro/draft_meta_info.json": b"meta-com.lveditor.draft",
        "CapCut/draft_content.json": b"existing-com.lveditor.draft",
        "CapCut/draft_meta_info.json": b"meta-com.lveditor.draft",
    }
    assert (fake_home / ".video-workbench" / "workbench.json").read_text(
        encoding="utf-8"
    ) == '{"sentinel":"keep"}'
