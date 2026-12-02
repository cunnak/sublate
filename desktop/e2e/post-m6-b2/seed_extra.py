# -*- coding: utf-8 -*-
"""批次 2 E2E 追加夹具：在已存在的隔离库里再插一版 v3，供自动刷新断言用。"""

import json
import os

from video_workbench.app.service import WorkbenchService

cfg_path = os.environ["WB_CONFIG"]
project_id = os.environ["B2_PROJECT_ID"]

v3_md = """# 第三版总结正文

这是后台任务完成后自动刷新的 v3 正文。

- 要点戊：不用手动点刷新

<img src=x onerror="window.__b2Xss=1">
"""
v3_usage = {
    "calls": 1,
    "prompt_tokens": 300,
    "completion_tokens": 200,
    "total_tokens": 500,
    "seconds": 5,
    "chunks": 1,
}

svc = WorkbenchService(config_path=cfg_path)
try:
    v3 = svc.repo.summary_insert(
        project_id,
        content={"summary_md": v3_md, "chunks": 1, "model": "stub-summary", "role": "standard"},
        content_md=v3_md,
        role="standard",
        model="stub-summary",
        usage=v3_usage,
        status="done",
    )
    print(
        json.dumps(
            {"ok": True, "v3_id": v3.get("id"), "version": v3.get("version")}, ensure_ascii=False
        )
    )
finally:
    svc.close()
