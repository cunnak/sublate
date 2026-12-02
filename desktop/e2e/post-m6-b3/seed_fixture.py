# -*- coding: utf-8 -*-
"""Post-M6 批次 3 E2E 夹具：真实 MP4 + 两个隔离项目。

生成：
  1. 6 秒真实可播放 MP4（ffmpeg testsrc2 640x360@30 + 440/880/440Hz 交替 AAC）；
  2. 项目一：media_root 内的标准项目（字幕台/切片台主夹具，3 条字幕 + 2 个候选）；
  3. 项目二：media_root 外的本地导入项目（外部本地视频 wb-media 白名单夹具）。

只写 %TEMP% 隔离配置指向的库与指定工作目录，不碰真实配置。
"""

import json
import os
import shutil
import subprocess
from pathlib import Path

from video_workbench.app.service import WorkbenchService

cfg_path = os.environ["WB_CONFIG"]
work_dir = Path(os.environ["B3_WORK_DIR"])
media_root = Path(os.environ["B3_MEDIA_ROOT"])
p1_id = os.environ["B3_PROJECT1_ID"]
p2_id = os.environ["B3_PROJECT2_ID"]

ffmpeg = shutil.which("ffmpeg") or "ffmpeg"
ffprobe = shutil.which("ffprobe") or "ffprobe"


def build_video(target: Path) -> dict:
    target.parent.mkdir(parents=True, exist_ok=True)
    command = [
        ffmpeg,
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=640x360:rate=30:duration=6",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=2",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=880:duration=2",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=2",
        "-filter_complex",
        "[1:a][2:a][3:a]concat=n=3:v=0:a=1[a]",
        "-map",
        "0:v",
        "-map",
        "[a]",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-shortest",
        "-movflags",
        "+faststart",
        str(target),
    ]
    completed = subprocess.run(command, capture_output=True, text=True, timeout=120)
    if completed.returncode != 0:
        raise RuntimeError("ffmpeg failed: " + completed.stderr[-2000:])
    probe = subprocess.run(
        [
            ffprobe,
            "-v",
            "error",
            "-show_entries",
            "format=duration,size",
            "-show_entries",
            "stream=codec_type,codec_name,width,height,sample_rate",
            "-of",
            "json",
            str(target),
        ],
        capture_output=True,
        text=True,
        timeout=60,
    )
    if probe.returncode != 0:
        raise RuntimeError("ffprobe failed: " + probe.stderr[-2000:])
    info = json.loads(probe.stdout or "{}")
    streams = info.get("streams") or []
    video = next((item for item in streams if item.get("codec_type") == "video"), {})
    audio = next((item for item in streams if item.get("codec_type") == "audio"), {})
    duration = float((info.get("format") or {}).get("duration") or 0)
    size = int((info.get("format") or {}).get("size") or target.stat().st_size)
    if duration < 5.5 or duration > 6.5:
        raise RuntimeError("unexpected duration: " + str(duration))
    if video.get("codec_name") != "h264" or int(video.get("width") or 0) != 640:
        raise RuntimeError("unexpected video stream: " + json.dumps(video))
    if audio.get("codec_name") != "aac":
        raise RuntimeError("unexpected audio stream: " + json.dumps(audio))
    return {
        "path": str(target),
        "bytes": size,
        "duration_ms": round(duration * 1000),
        "width": int(video.get("width") or 0),
        "height": int(video.get("height") or 0),
        "vcodec": str(video.get("codec_name") or ""),
        "acodec": str(audio.get("codec_name") or ""),
        "audio_sample_rate": int(audio.get("sample_rate") or 0),
    }


segments = [
    {"id": "seg-1", "start_ms": 0, "end_ms": 2000, "text": "第一条字幕：开场画面与波形基线"},
    {"id": "seg-2", "start_ms": 2000, "end_ms": 4000, "text": "第二条字幕：点击此行应跳到两秒"},
    {"id": "seg-3", "start_ms": 4000, "end_ms": 6000, "text": "第三条字幕：试看片段到五秒半"},
]

video1 = build_video(media_root / "projects" / "b3-standard" / "source.mp4")
video2 = build_video(work_dir / "external" / "b3-local-import" / "source.mp4")

root1 = media_root / "projects" / "b3-standard"
root2 = work_dir / "external" / "b3-local-import"


def seed_project(project_id: str, title: str, root: Path, video: dict, with_candidates: bool) -> dict:
    transcript_path = root / "transcript.json"
    transcript_path.write_text(
        json.dumps({"segments": segments, "language": "zh", "model": "b3-e2e"}, ensure_ascii=False),
        encoding="utf-8",
    )
    subtitle_path = root / "subtitles.srt"
    subtitle_path.write_text(
        "1\n00:00:00,000 --> 00:00:02,000\n第一条字幕：开场画面与波形基线\n\n"
        "2\n00:00:02,000 --> 00:00:04,000\n第二条字幕：点击此行应跳到两秒\n\n"
        "3\n00:00:04,000 --> 00:00:06,000\n第三条字幕：试看片段到五秒半\n",
        encoding="utf-8",
    )
    svc.repo.project_create(id=project_id, title=title, root_dir=str(root), stage="transcribed", status="idle")
    svc.repo.asset_upsert_singleton(
        project_id,
        "source",
        video["path"],
        bytes=video["bytes"],
        duration_ms=video["duration_ms"],
        width=video["width"],
        height=video["height"],
        fps=30.0,
        vcodec=video["vcodec"],
        acodec=video["acodec"],
        language="",
        status="ready",
    )
    svc.repo.transcript_upsert(
        project_id,
        segments=segments,
        language="zh",
        model="b3-e2e",
        srt_path=str(subtitle_path),
        status="ready",
    )
    candidate_ids = []
    if with_candidates:
        for kind, start_ms, end_ms, title_text in (
            ("highlight", 500, 2500, "候选一：前段高光"),
            ("highlight", 3000, 5500, "候选二：后段高光"),
        ):
            created = svc.clip_create(
                project_id=project_id,
                kind=kind,
                start_ms=start_ms,
                end_ms=end_ms,
                title=title_text,
            )
            candidate_ids.append(str((created.get("candidate") or {}).get("id") or ""))
    return {
        "project_id": project_id,
        "title": title,
        "root": str(root),
        "source": video["path"],
        "source_bytes": video["bytes"],
        "duration_ms": video["duration_ms"],
        "candidate_ids": candidate_ids,
        "transcript": str(transcript_path),
    }


svc = WorkbenchService(config_path=cfg_path)
try:
    one = seed_project(p1_id, "B3 标准项目（media_root 内）", root1, video1, True)
    two = seed_project(p2_id, "B3 本地导入项目（media_root 外）", root2, video2, True)
    print(
        json.dumps(
            {
                "ok": True,
                "db": svc.cfg.db_path,
                "media_root": str(media_root),
                "cache_root": str(svc.cfg.cache_root),
                "project1": one,
                "project2": two,
                "segments": len(segments),
            },
            ensure_ascii=False,
        )
    )
finally:
    svc.close()
