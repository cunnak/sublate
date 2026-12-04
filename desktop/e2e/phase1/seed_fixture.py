# -*- coding: utf-8 -*-
"""Phase 1 S1 UI 多选夹具：一个隔离项目 + 3 个切片候选 + 一段真实可播放 MP4。

只写 WB_CONFIG 指向的隔离库与 WB_WORK_DIR / WB_MEDIA_ROOT；不碰真实配置与用户剪映草稿箱。
"""

import json
import os
import shutil
import subprocess
from pathlib import Path

from video_workbench.app.service import WorkbenchService

cfg_path = os.environ["WB_CONFIG"]
work_dir = Path(os.environ["WB_WORK_DIR"])
media_root = Path(os.environ["WB_MEDIA_ROOT"])
project_id = os.environ["WB_PROJECT_ID"]
project_title = os.environ.get("WB_PROJECT_TITLE", "S1 多选夹具项目")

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
        "testsrc2=size=320x180:rate=30:duration=4",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=4",
        "-map",
        "0:v",
        "-map",
        "1:a",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "96k",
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
            "stream=codec_type,codec_name,width,height",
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
    if not (3.5 <= duration <= 4.5):
        raise RuntimeError("unexpected duration: " + str(duration))
    if video.get("codec_name") != "h264" or int(video.get("width") or 0) != 320:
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
    }


segments = [
    {"id": "seg-1", "start_ms": 0, "end_ms": 1200, "text": "第一段：开场"},
    {"id": "seg-2", "start_ms": 1200, "end_ms": 2600, "text": "第二段：中段"},
    {"id": "seg-3", "start_ms": 2600, "end_ms": 4000, "text": "第三段：收尾"},
]

root = media_root / "projects" / "s1-multi"
video = build_video(root / "source.mp4")
transcript_path = root / "transcript.json"
transcript_path.write_text(
    json.dumps({"segments": segments, "language": "zh", "model": "s1-e2e"}, ensure_ascii=False),
    encoding="utf-8",
)
subtitle_path = root / "subtitles.srt"
subtitle_path.write_text(
    "1\n00:00:00,000 --> 00:00:01,200\n第一段：开场\n\n"
    "2\n00:00:01,200 --> 00:00:02,600\n第二段：中段\n\n"
    "3\n00:00:02,600 --> 00:00:04,000\n第三段：收尾\n",
    encoding="utf-8",
)

svc = WorkbenchService(config_path=cfg_path)
try:
    svc.repo.project_create(
        id=project_id, title=project_title, root_dir=str(root), stage="transcribed", status="idle"
    )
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
        model="s1-e2e",
        srt_path=str(subtitle_path),
        status="ready",
    )
    candidate_ids = []
    for start_ms, end_ms, title in (
        (0, 1200, "候选一：开场"),
        (1200, 2600, "候选二：中段"),
        (2600, 4000, "候选三：收尾"),
    ):
        created = svc.clip_create(
            project_id=project_id, kind="highlight", start_ms=start_ms, end_ms=end_ms, title=title
        )
        candidate_ids.append(str((created.get("candidate") or {}).get("id") or ""))
    print(
        json.dumps(
            {
                "ok": True,
                "project_id": project_id,
                "title": project_title,
                "root": str(root),
                "source": video["path"],
                "duration_ms": video["duration_ms"],
                "candidate_ids": candidate_ids,
            },
            ensure_ascii=False,
        )
    )
finally:
    svc.close()
