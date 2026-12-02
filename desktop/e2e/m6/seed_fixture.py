# -*- coding: utf-8 -*-
"""M6 E2E 夹具：用产品自己的 WorkbenchService + repo 写真实项目、源资产、字幕、总结、切片与任务行。"""

import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

from video_workbench.app.service import WorkbenchService

cfg_path = os.environ["WB_CONFIG"]
project_id = os.environ["M6_PROJECT_ID"]
title = os.environ["M6_PROJECT_TITLE"]
source = os.environ["M6_SOURCE"]
root = Path(os.environ["M6_ROOT"])
root.mkdir(parents=True, exist_ok=True)

segments = [
    {"id": "seg-1", "start_ms": 0, "end_ms": 1800, "text": "M6 收官验收片段一：采集与素材库"},
    {"id": "seg-2", "start_ms": 1800, "end_ms": 3600, "text": "字幕台逐行编辑与历史栈"},
    {"id": "seg-3", "start_ms": 3600, "end_ms": 5600, "text": "总结台项目与轻量双模式"},
    {"id": "seg-4", "start_ms": 5600, "end_ms": 8000, "text": "切片台 NLE 交付与合并发布"},
]
(root / "transcript.json").write_text(
    json.dumps({"segments": segments, "language": "zh", "model": "m6-e2e"}, ensure_ascii=False),
    encoding="utf-8",
)
(root / "subtitles.srt").write_text("1\n00:00:00,000 --> 00:00:01,800\nM6 E2E\n", encoding="utf-8")

summary_content = {
    "one_line": "M6 收官验收：七页迁移与图 1-6 清零。",
    "summary_md": "## 验收摘要\n\n七业务页迁移完成，图 1-6 瑕疵清零。\n\n- 采集与素材库\n- 字幕与总结\n- 切片与发布",
    "key_points": ["七页迁移", "图 1-6 清零", "预埋 5 落地"],
    "timeline": [{"t": "00:00", "text": "开场"}, {"t": "00:04", "text": "收尾"}],
    "caution": "",
    "comment_short": "",
    "chunks": 1,
    "model": "m6-e2e",
    "role": "standard",
}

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
        model="m6-e2e",
        srt_path=str(root / "subtitles.srt"),
        status="ready",
    )
    summary = svc.repo.summary_insert(
        project_id,
        content=summary_content,
        content_md=summary_content["summary_md"],
        role="standard",
        model="m6-e2e",
        status="done",
    )
    candidate = svc.clip_create(
        project_id=project_id,
        kind="highlight",
        start_ms=0,
        end_ms=8000,
        title="M6 初始候选",
    )["candidate"]
    note = svc.publish_note(project_id=project_id, title="M6 E2E 发布草稿")["note"]

    stamp = datetime.now(timezone.utc)
    started = (stamp - timedelta(seconds=4.2)).isoformat().replace("+00:00", "Z")
    finished = stamp.isoformat().replace("+00:00", "Z")
    svc.repo.job_create("job_m6_done", "download", project_id, {"title": "M6 采集任务"})
    svc.repo.job_update(
        "job_m6_done",
        status="done",
        started_at=started,
        finished_at=finished,
        result={"output_path": str(root / "m6-source.mp4")},
    )
    svc.repo.job_create("job_m6_succeeded", "summary", project_id, {"title": "M6 总结任务"})
    svc.repo.job_update(
        "job_m6_succeeded",
        status="succeeded",
        started_at=started,
        finished_at=finished,
        result={"output_path": str(root / "m6-summary.md")},
    )
    svc.repo.job_create("job_m6_failed", "export", project_id, {"title": "M6 导出任务"})
    svc.repo.job_update(
        "job_m6_failed",
        status="failed",
        started_at=started,
        finished_at=finished,
        error_code="HWENC_SESSION_LIMIT",
        error_message="显卡并发编码会话数已达上限",
    )
    print(
        json.dumps(
            {
                "ok": True,
                "project_id": project_id,
                "db": svc.cfg.db_path,
                "root": str(root),
                "candidate_count": 1,
                "candidate_id": candidate.get("id"),
                "summary_id": summary.get("id"),
                "draft_id": note.get("id"),
                "jobs": ["job_m6_done", "job_m6_succeeded", "job_m6_failed"],
            },
            ensure_ascii=False,
        )
    )
finally:
    svc.close()
