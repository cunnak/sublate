# -*- coding: utf-8 -*-
"""Post-M6 批次 1 E2E 夹具：用产品自己的 WorkbenchService + repo 写真实项目、
全类型资产（source/thumb/audio/subtitle/transcript/summary/export/proxy/danmaku）、
转录、总结、切片与发布草稿。只写 %TEMP% 隔离配置指向的库，不碰真实配置。
"""

import json
import os
from pathlib import Path

from video_workbench.app.service import WorkbenchService

cfg_path = os.environ["WB_CONFIG"]
project_id = os.environ["B1_PROJECT_ID"]
title = os.environ["B1_PROJECT_TITLE"]
source = os.environ["B1_SOURCE"]
root = Path(os.environ["B1_ROOT"])
root.mkdir(parents=True, exist_ok=True)

segments = [
    {"id": "seg-1", "start_ms": 0, "end_ms": 1800, "text": "批次 1 验收片段一：卡片与画布分层"},
    {"id": "seg-2", "start_ms": 1800, "end_ms": 3600, "text": "命令面板关闭键与素材类型中文化"},
    {"id": "seg-3", "start_ms": 3600, "end_ms": 5600, "text": "合并导出宽高输入与上下键微调"},
    {"id": "seg-4", "start_ms": 5600, "end_ms": 8000, "text": "采集链接与画质并排零重叠"},
]
transcript_path = root / "transcript.json"
transcript_path.write_text(
    json.dumps({"segments": segments, "language": "zh", "model": "b1-e2e"}, ensure_ascii=False),
    encoding="utf-8",
)
subtitle_path = root / "subtitles.srt"
subtitle_path.write_text("1\n00:00:00,000 --> 00:00:01,800\n批次 1 验收\n", encoding="utf-8")

# 全类型资产占位文件（library detail 按 kind 渲染中文徽标，不依赖真实媒体可读）
asset_files = {
    "thumb": root / "封面.png",
    "audio": root / "音轨.m4a",
    "subtitle": subtitle_path,
    "transcript": root / "转录稿.json",
    "summary": root / "总结.md",
    "export": root / "成片.mp4",
    "proxy": root / "代理视频.mp4",
    "danmaku": root / "弹幕.json",
}
for kind, file in asset_files.items():
    if kind == "subtitle":
        continue
    if not file.exists():
        file.write_bytes(b"b1-e2e-" + kind.encode("ascii"))

summary_content = {
    "one_line": "批次 1 验收：CSS 断链清零、卡片层级与交互缺陷修复。",
    "summary_md": "## 验收摘要\n\n批次 1 六项修复完成，等待真窗与视觉复核。\n\n- #1 命令面板关闭键\n- #3 素材类型中文化\n- #7 合并宽高\n- #10 采集链接\n- #12 卡片层级",
    "key_points": ["CSS 断链清零", "卡片层级", "交互修复"],
    "timeline": [{"t": "00:00", "text": "开场"}, {"t": "00:04", "text": "收尾"}],
    "caution": "",
    "comment_short": "",
    "chunks": 1,
    "model": "b1-e2e",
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
        # B1-1R 最坏样本：135.8 KB（139059 B），用于守住素材库「大小」列不截断
        bytes=139059,
        duration_ms=8000,
        width=640,
        height=360,
        fps=30,
        vcodec="h264",
        acodec="aac",
        language="",
        status="ready",
    )
    for kind, file in asset_files.items():
        svc.repo.asset_upsert(
            project_id,
            kind,
            str(file),
            # B1-1R 最坏样本：135.8 KB（139059 B），用于守住素材库「大小」列不截断
            bytes=139059,
            status="ready",
        )
    svc.repo.transcript_upsert(
        project_id,
        segments=segments,
        language="zh",
        model="b1-e2e",
        srt_path=str(subtitle_path),
        status="ready",
    )
    summary = svc.repo.summary_insert(
        project_id,
        content=summary_content,
        content_md=summary_content["summary_md"],
        role="standard",
        model="b1-e2e",
        status="done",
    )
    candidate = svc.clip_create(
        project_id=project_id,
        kind="highlight",
        start_ms=0,
        end_ms=8000,
        title="批次 1 初始候选",
    )["candidate"]
    note = svc.publish_note(project_id=project_id, title="批次 1 发布草稿")["note"]
    print(
        json.dumps(
            {
                "ok": True,
                "project_id": project_id,
                "db": svc.cfg.db_path,
                "root": str(root),
                "asset_kinds": ["source", *asset_files.keys()],
                "asset_count": len(asset_files) + 1,
                "candidate_id": candidate.get("id"),
                "summary_id": summary.get("id"),
                "draft_id": note.get("id"),
            },
            ensure_ascii=False,
        )
    )
finally:
    svc.close()
