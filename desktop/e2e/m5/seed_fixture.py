# -*- coding: utf-8 -*-
"""M5 E2E 夹具：用产品自己的 WorkbenchService + repo 写真实项目、源资产与字幕。"""

import json
import os
from pathlib import Path

from video_workbench.app.service import WorkbenchService

cfg_path = os.environ["WB_CONFIG"]
project_id = os.environ["M5_PROJECT_ID"]
title = os.environ["M5_PROJECT_TITLE"]
source = os.environ["M5_SOURCE"]
root = Path(os.environ["M5_ROOT"])
root.mkdir(parents=True, exist_ok=True)

segments = [
    {"id": "seg-1", "start_ms": 0, "end_ms": 1800, "text": "M5 专业剪辑核心验收片段一"},
    {"id": "seg-2", "start_ms": 1800, "end_ms": 3600, "text": "Proxy 缓存色条与无极缩放时间轴"},
    {"id": "seg-3", "start_ms": 3600, "end_ms": 5600, "text": "历史栈跨步与崩溃恢复现场"},
    {"id": "seg-4", "start_ms": 5600, "end_ms": 8000, "text": "导出队列软解降级与底栏硬件状态"},
]
(root / "transcript.json").write_text(
    json.dumps({"segments": segments, "language": "zh", "model": "m5-e2e"}, ensure_ascii=False),
    encoding="utf-8",
)
(root / "subtitles.srt").write_text("1\n00:00:00,000 --> 00:00:01,800\nM5 E2E\n", encoding="utf-8")

svc = WorkbenchService(config_path=cfg_path)
try:
    svc.repo.project_create(
        id=project_id, title=title, root_dir=str(root), stage="transcribed", status="idle"
    )
    svc.repo.asset_upsert_singleton(
        project_id,
        "source",
        source,
        bytes=os.path.getsize(source),
        duration_ms=8000,
        width=640,
        height=360,
        fps=30,
        vcodec="h264",
        acodec="aac",
        language="",
        status="ready",
    )
    svc.repo.transcript_upsert(
        project_id,
        segments=segments,
        language="zh",
        model="m5-e2e",
        srt_path=str(root / "subtitles.srt"),
        status="ready",
    )
    candidate = svc.clip_create(
        project_id=project_id,
        kind="highlight",
        start_ms=0,
        end_ms=8000,
        title="M5 初始候选",
    )["candidate"]
    print(
        json.dumps(
            {
                "ok": True,
                "project_id": project_id,
                "db": svc.cfg.db_path,
                "root": str(root),
                "candidate_count": 1,
                "candidate_id": candidate.get("id"),
            },
            ensure_ascii=False,
        )
    )
finally:
    svc.close()
