# -*- coding: utf-8 -*-
"""Post-M6 批次 2 E2E 夹具：用产品自己的 WorkbenchService + repo 写真实项目、
两版总结（v1/v2，各有不同正文与 token/seconds/chunks）、字幕与弹幕缓存。
只写 %TEMP% 隔离配置指向的库，不碰真实配置。
"""

import json
import os
from pathlib import Path

from video_workbench.app.service import WorkbenchService

cfg_path = os.environ["WB_CONFIG"]
project_id = os.environ["B2_PROJECT_ID"]
title = os.environ["B2_PROJECT_TITLE"]
source = os.environ["B2_SOURCE"]
root = Path(os.environ["B2_ROOT"])
root.mkdir(parents=True, exist_ok=True)

segments = [
    {"id": "seg-1", "start_ms": 0, "end_ms": 1800, "text": "批次 2 验收片段一：六阶段顶栏收口"},
    {
        "id": "seg-2",
        "start_ms": 1800,
        "end_ms": 3600,
        "text": "批次 2 验收片段二：自动弹幕状态投影",
    },
    {
        "id": "seg-3",
        "start_ms": 3600,
        "end_ms": 5600,
        "text": "批次 2 验收片段三：历史版本只读切换",
    },
    {
        "id": "seg-4",
        "start_ms": 5600,
        "end_ms": 7600,
        "text": "批次 2 验收片段四：双段 Token 用量卡",
    },
    {
        "id": "seg-5",
        "start_ms": 7600,
        "end_ms": 9600,
        "text": "批次 2 验收片段五：轻量总结角色与模型",
    },
    {
        "id": "seg-6",
        "start_ms": 9600,
        "end_ms": 12000,
        "text": "批次 2 验收片段六：发布面板并入总结台",
    },
]
transcript_path = root / "transcript.json"
transcript_path.write_text(
    json.dumps({"segments": segments, "language": "zh", "model": "b2-e2e"}, ensure_ascii=False),
    encoding="utf-8",
)
subtitle_path = root / "subtitles.srt"
subtitle_path.write_text("1\n00:00:00,000 --> 00:00:01,800\n批次 2 验收\n", encoding="utf-8")

# 项目级弹幕缓存：summary.get 只读探测，必须 0 网络请求就能给出 available/cached/count。
danmaku_items = ["前排放置", "这段讲得好", "六阶段顶栏清爽", "自动弹幕省事", "v1/v2 切换不丢数据"]
danmaku_payload = {
    "cid": 0,
    "bvid": "",
    "fetched_at": "2026-01-01T00:00:00",
    "total": 68,
    "hot": 20,
    "sampled": 48,
    "items": [
        danmaku_items[index % len(danmaku_items)] + " #" + str(index + 1) for index in range(68)
    ],
}
(root / "danmaku.json").write_text(
    json.dumps(danmaku_payload, ensure_ascii=False), encoding="utf-8"
)

v1_md = """# 第一版总结正文

这是 v1 的正文段落，用于历史预览断言。

- 要点甲：历史版本只读
- 要点乙：恢复按钮出现
"""
v2_md = """# 第二版总结正文

这是 v2 的正文段落，用于默认展示断言。

## 小标题

- 要点丙：默认展示当前版
- 要点丁：全版本累计不变
"""
v1_usage = {
    "calls": 3,
    "prompt_tokens": 1200,
    "completion_tokens": 800,
    "total_tokens": 2000,
    "seconds": 13,
    "chunks": 1,
}
v2_usage = {
    "calls": 5,
    "prompt_tokens": 2200,
    "completion_tokens": 1500,
    "total_tokens": 3700,
    "seconds": 21,
    "chunks": 3,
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
        bytes=os.path.getsize(source) if os.path.isfile(source) else 0,
        duration_ms=12000,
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
        model="b2-e2e",
        srt_path=str(subtitle_path),
        status="ready",
    )
    v1 = svc.repo.summary_insert(
        project_id,
        content={"summary_md": v1_md, "chunks": 1, "model": "stub-summary", "role": "standard"},
        content_md=v1_md,
        role="standard",
        model="stub-summary",
        usage=v1_usage,
        status="done",
    )
    v2 = svc.repo.summary_insert(
        project_id,
        content={"summary_md": v2_md, "chunks": 3, "model": "stub-summary", "role": "standard"},
        content_md=v2_md,
        role="standard",
        model="stub-summary",
        usage=v2_usage,
        status="done",
    )
    # v2 最后插入，summary_insert 已把当前指针指向 v2；显式再钉一次，防止实现变更。
    svc.repo.summary_set_current(project_id, str(v2.get("id") or ""), "video")
    print(
        json.dumps(
            {
                "ok": True,
                "project_id": project_id,
                "db": svc.cfg.db_path,
                "root": str(root),
                "v1_id": v1.get("id"),
                "v2_id": v2.get("id"),
                "versions": 2,
                "danmaku_count": len(danmaku_payload["items"]),
            },
            ensure_ascii=False,
        )
    )
finally:
    svc.close()
