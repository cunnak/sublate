# -*- coding: utf-8 -*-
"""Phase 1 S2 总结台夹具：单集总结 + 同合集两集 + 已生成合集总览。

只写 WB_CONFIG 指向的隔离库与 WB_WORK_DIR / WB_MEDIA_ROOT；不碰真实配置。
"""

import json
import os
import shutil
import subprocess
from pathlib import Path

from video_workbench.app.service import WorkbenchService
from video_workbench.core import overview as overview_core

cfg_path = os.environ["WB_CONFIG"]
work_dir = Path(os.environ["WB_WORK_DIR"])
media_root = Path(os.environ["WB_MEDIA_ROOT"])
project_id = os.environ.get("WB_PROJECT_ID") or "pj_s2_ui_main"
project_title = os.environ.get("WB_PROJECT_TITLE", "S2 总结导出夹具")
collection_title = os.environ.get("WB_COLLECTION_TITLE", "S2 合集夹具")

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
            "testsrc2=size=640x360:rate=30:duration=6",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=6",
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


def summary_content(one_line: str, prefix: str) -> dict:
    return {
        "one_line": one_line,
        "summary_md": prefix + "：验证总结台原地导出的笔记包，包含 Frontmatter、时间线反链和配图。",
        "timeline": [
            {"t": "00:01", "text": prefix + " 开场"},
            {"t": "00:03", "text": prefix + " 中段"},
            {"t": "00:05", "text": prefix + " 收尾"},
        ],
        "key_points": ["导出目录可自选", "ZIP 内统一 POSIX 路径"],
        "caution": "没有源视频时会降级成纯文本。",
    }


root = media_root / "projects" / "s2-main"
video = build_video(root / "source.mp4")

svc = WorkbenchService(config_path=cfg_path)
try:
    svc.repo.project_create(
        id=project_id,
        title=project_title,
        root_dir=str(root),
        stage="summarized",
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
        status="ready",
    )
    content = summary_content("单集带图导出夹具", "第一集")
    svc.repo.summary_insert(
        project_id,
        content=content,
        content_md="# 摘要\n\n" + content["summary_md"],
        role="video-summary",
        model="s2-e2e",
    )

    for index, title in enumerate(("S2 合集第二集", "S2 合集第一集"), start=2):
        child_root = media_root / "projects" / ("s2-collection-" + str(index))
        child_root.mkdir(parents=True, exist_ok=True)
        child_id = "pj_s2_ui_col_" + str(index)
        svc.repo.project_create(
            id=child_id,
            title=title,
            root_dir=str(child_root),
            stage="summarized",
            collection_title=collection_title,
        )
        child_content = summary_content(title, title)
        svc.repo.summary_insert(
            child_id,
            content=child_content,
            content_md="# 摘要\n\n" + child_content["summary_md"],
            role="video-summary",
            model="s2-e2e",
        )

    record = svc.repo.collection_upsert(
        title=collection_title, root_dir=str(media_root / "projects")
    )
    collection_content = {
        "collection_title": collection_title,
        "item_count": 2,
        "model": "s2-e2e",
        "role": "collection-overview",
        "theme": "两集夹具共同验证合集综述导出",
        "conclusions": ["先看第一集，再看第二集", "两集都指向同一套笔记结构"],
        "watch_order": [
            {"title": "S2 合集第一集", "reason": "先看概念"},
            {"title": "S2 合集第二集", "reason": "再看落地"},
        ],
        "overlap": [{"kind": "缺口", "text": "暂无第三集"}],
    }
    svc.repo.collection_summary_insert(
        str(record["id"]),
        content=collection_content,
        content_md=overview_core.to_markdown(collection_content),
        role="collection-overview",
        model="s2-e2e",
    )

    print(
        json.dumps(
            {
                "ok": True,
                "project_id": project_id,
                "project_title": project_title,
                "collection_id": str(record["id"]),
                "collection_title": collection_title,
                "source": video["path"],
            },
            ensure_ascii=False,
        )
    )
finally:
    svc.close()
