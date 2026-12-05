# -*- coding: utf-8 -*-
"""Phase 1 S3 夹具：一个带源视频的 YouTube 项目（发布边界可见）+ 一个 B 站对照项目。"""

import json
import os
import shutil
import subprocess
from pathlib import Path

from video_workbench.app.service import WorkbenchService

cfg_path = os.environ["WB_CONFIG"]
work_dir = Path(os.environ["WB_WORK_DIR"])
media_root = Path(os.environ["WB_MEDIA_ROOT"])
yt_id = os.environ.get("WB_PROJECT_ID") or "pj_s3_ui_youtube"
yt_title = os.environ.get("WB_PROJECT_TITLE", "S3 YouTube 边界夹具")
bili_id = os.environ.get("WB_BILI_ID") or "pj_s3_ui_bili"
bili_title = os.environ.get("WB_BILI_TITLE", "S3 B 站对照夹具")

ffmpeg = shutil.which("ffmpeg") or "ffmpeg"
ffprobe = shutil.which("ffprobe") or "ffprobe"


def build_video(target: Path) -> dict:
    target.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=480x270:rate=24:duration=3",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=3",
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
        ],
        check=True,
        capture_output=True,
        timeout=120,
    )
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
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    )
    info = json.loads(probe.stdout or "{}")
    streams = info.get("streams") or []
    video = next((item for item in streams if item.get("codec_type") == "video"), {})
    audio = next((item for item in streams if item.get("codec_type") == "audio"), {})
    return {
        "path": str(target),
        "bytes": int((info.get("format") or {}).get("size") or target.stat().st_size),
        "duration_ms": round(float((info.get("format") or {}).get("duration") or 0) * 1000),
        "width": int(video.get("width") or 0),
        "height": int(video.get("height") or 0),
        "vcodec": str(video.get("codec_name") or ""),
        "acodec": str(audio.get("codec_name") or ""),
    }


def content(title: str) -> dict:
    return {
        "one_line": title,
        "summary_md": title + "：验证 YouTube 平台身份贯通与发布边界。",
        "timeline": [{"t": "00:01", "text": "开场"}, {"t": "00:02", "text": "收尾"}],
        "key_points": ["platform=youtube", "external_id 不污染 bvid"],
        "caution": "YouTube 不支持直接发布到 B 站。",
    }


def seed_project(
    svc, pid: str, title: str, platform: str, external_id: str, source_url: str, slug: str
) -> dict:
    root = media_root / "projects" / slug
    video = build_video(root / "source.mp4")
    svc.repo.project_create(
        id=pid,
        title=title,
        root_dir=str(root),
        stage="summarized",
        platform=platform,
        external_id=external_id,
        source_url=source_url,
    )
    if platform == "youtube":
        # 发布页要验证「已转载到 B站的视频号」绑定回显；这里预置一个合法绑定值。
        svc.repo.project_set_publish_video(pid, bvid="BV1xx411c7mD", aid=778899)
    svc.repo.asset_upsert_singleton(
        pid,
        "source",
        video["path"],
        bytes=video["bytes"],
        duration_ms=video["duration_ms"],
        width=video["width"],
        height=video["height"],
        fps=24.0,
        vcodec=video["vcodec"],
        acodec=video["acodec"],
        status="ready",
    )
    body = content(title)
    svc.repo.summary_insert(
        pid,
        content=body,
        content_md="# 摘要\n\n" + body["summary_md"],
        role="video-summary",
        model="s3-e2e",
    )
    return video


svc = WorkbenchService(config_path=cfg_path)
try:
    yt_video = seed_project(
        svc,
        yt_id,
        yt_title,
        "youtube",
        "dQw4w9WgXcQ",
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        "s3-youtube",
    )
    seed_project(svc, bili_id, bili_title, "bilibili", "", "", "s3-bili")
    print(
        json.dumps(
            {
                "ok": True,
                "project_id": yt_id,
                "project_title": yt_title,
                "bili_id": bili_id,
                "source": yt_video["path"],
            },
            ensure_ascii=False,
        )
    )
finally:
    svc.close()
