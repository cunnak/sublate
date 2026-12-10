# -*- coding: utf-8 -*-
"""批次 5（#12 总结台 + #13 发布台）隔离夹具：
用产品自己的 WorkbenchService + repo 写入隔离 %TEMP% 库：
  - 主项目（proj_b5_main）：v1（退役角色 standard，完整 5 节结构）+ v2（活跃角色，含 revise_note）
  - 合集（批次5合集验证）：2 集 + 2 版合集总览（含对象数组 watch_order/items/timeline/overlap）
  - 发布草稿（proj_b5_main）：带富文本 Quill Delta JSON（attributes.bold）的已保存草稿
  - 发布记录（proj_b5_ep2）：1 条 published（含 note_id）+ 1 条 withdrawn（muted 态）
绝不触碰真实用户配置或真实库。
"""

import json
import os
from pathlib import Path

from video_workbench.app.service import WorkbenchService

cfg_path = os.environ["WB_CONFIG"]
root_base = Path(os.environ["B5_ROOT"])
root_main = root_base / "proj_b5_main"
root_ep2 = root_base / "proj_b5_ep2"
root_col = root_base / "collection_b5"
for d in (root_main, root_ep2, root_col):
    d.mkdir(parents=True, exist_ok=True)

project_id = "proj_b5_main"
ep2_id = "proj_b5_ep2"
collection_title = "批次5合集验证"

segments = [
    {"id": "seg-1", "start_ms": 0, "end_ms": 3000, "text": "第一段：结构化总结与版本差异对比闭环"},
    {"id": "seg-2", "start_ms": 3000, "end_ms": 6000, "text": "第二段：合集总览与观看顺序渲染验收"},
    {"id": "seg-3", "start_ms": 6000, "end_ms": 9000, "text": "第三段：发布草稿富文本安全提取与门禁"},
]

for r in (root_main, root_ep2):
    (r / "transcript.json").write_text(
        json.dumps({"segments": segments, "language": "zh", "model": "b5-e2e"}, ensure_ascii=False),
        encoding="utf-8",
    )
    (r / "subtitles.srt").write_text("1\n00:00:00,000 --> 00:00:03,000\n批次 5 验收字幕\n", encoding="utf-8")

danmaku_payload = {
    "cid": 200001,
    "bvid": "BV1xx411c7mD",
    "fetched_at": "2026-12-10T00:00:00",
    "total": 12,
    "hot": 4,
    "sampled": 8,
    "items": [f"弹幕样本 #{i + 1}" for i in range(12)],
}
(root_main / "danmaku.json").write_text(json.dumps(danmaku_payload, ensure_ascii=False), encoding="utf-8")

v1_content = {
    "one_line": "第一版核心结论：建立总结台与发布台的最小业务闭环。",
    "conclusions": ["历史版本支持只读预览与一键恢复", "退役角色应标出已下线徽标"],
    "watch_order": [{"title": "基础篇", "reason": "先建立全局概念"}],
    "key_points": ["要点一：保留旧版核心锚点", "要点二：退役角色可读不报错"],
    "timeline": [{"t": "00:00", "title": "开场导览", "text": "介绍视频背景与目标"}],
    "caution": "第一版尚待补充发布门禁与撤回链路。",
    "summary_md": "# 第一版总结\n\n第一版核心结论：建立最小闭环。\n\n- 要点一：保留旧版锚点\n- 要点二：退役角色可读",
}
v2_content = {
    "one_line": "第二版核心结论：总结台 5 节结构化视图、版本对比与发布台完整操作闭环已就绪。",
    "conclusions": ["结构化 5 小节直接消费后端字段", "发布台草稿纯文本提取不吐原始 JSON"],
    "watch_order": [
        {"title": "第 1 节 · 总结结构化", "reason": "先看 5 节与版本对比"},
        {"title": "第 2 节 · 发布工作流", "reason": "再看草稿保存、门禁与撤回"},
    ],
    "key_points": ["要点一：保留旧版核心锚点", "要点二：差异面板合并整行替换", "要点三：脏状态锁定发布按钮"],
    "timeline": [
        {"t": "00:00", "title": "结构化总结", "text": "展示核心结论、观看顺序、要点、章节与待解问题"},
        {"t": "03:15", "title": "发布台全流程", "text": "支持解析视频、重生成、复制、删除与撤回"},
    ],
    "caution": "需验证 1100x720 窄视口下零横向溢出。",
    "revise_note": "补充章节时间线与发布门禁要点",
    "summary_md": "# 第二版总结\n\n第二版核心结论：全量对齐闭环已就绪。\n\n- 要点一：保留旧版核心锚点\n- 要点二：差异面板合并整行替换\n- 要点三：脏状态锁定发布按钮",
}

col_v1_content = {
    "theme": "合集第一版总览：梳理两集视频的共性方法论。",
    "conclusions": ["第 1 集重概念，第 2 集重实操"],
    "watch_order": [{"title": "主项目（第 1 集）", "reason": "建立概念框架"}],
    "items": [{"title": "主项目（第 1 集）", "one_line": "总结与发布机制"}],
    "timeline": [{"t": "00:00", "title": "合集导读", "text": "快速了解两集结构"}],
    "overlap": [{"kind": "repeat", "text": "两集开场均介绍了基础背景"}],
    "notes": ["第一版草稿"],
}
col_v2_content = {
    "theme": "合集第二版总览：打通从视频总结到 B 站专栏发布的完整路径。",
    "conclusions": ["两集串联覆盖总结结构化与发布门禁", "支持按需导出合集笔记并定位目录"],
    "watch_order": [
        {"title": "主项目（第 1 集）", "reason": "先掌握结构化总结与版本对比"},
        {"title": "扩展案例（第 2 集）", "reason": "再看多集总览与发布记录管理"},
    ],
    "items": [
        {"title": "主项目（第 1 集）", "one_line": "单集 5 节结构化与发布草稿"},
        {"title": "扩展案例（第 2 集）", "one_line": "合集总览与已发布/已撤回记录"},
    ],
    "timeline": [
        {"t": "00:00", "title": "第一阶段：总结台", "text": "单集结构化与历史版本对比"},
        {"t": "05:20", "title": "第二阶段：发布台", "text": "草稿编辑、门禁校验与发布撤回"},
    ],
    "overlap": [
        {"kind": "concept", "text": "两集均解释了发布前门禁校验流程"},
        {"kind": "tip", "text": "两集结尾均提醒导出前检查目录"},
    ],
    "notes": ["建议先看第 1 集再看第 2 集，避免概念断层。"],
}

saved_delta = json.dumps(
    [
        {"insert": "核心结论", "attributes": {"bold": True}},
        {"insert": "\n这是已落库的富文本草稿正文，装载时绝不能被新鲜预览覆盖，也不得把 JSON 原串吐进输入框。\n"},
    ],
    ensure_ascii=False,
)

svc = WorkbenchService(config_path=cfg_path)
try:
    svc.repo.project_create(
        id=project_id,
        title="批次5验收主项目",
        root_dir=str(root_main),
        stage="summarized",
        status="idle",
        bvid="BV1xx411c7mD",
        aid=170001,
        cid=200001,
        up_name="Sublate 测试号",
        collection_title=collection_title,
    )
    svc.repo.transcript_upsert(
        project_id,
        segments=segments,
        language="zh",
        model="b5-e2e",
        srt_path=str(root_main / "subtitles.srt"),
        status="ready",
    )
    v1 = svc.repo.summary_insert(
        project_id,
        content=v1_content,
        content_md=v1_content["summary_md"],
        role="standard",
        model="b5-stub-v1",
        usage={"calls": 2, "prompt_tokens": 900, "completion_tokens": 500, "total_tokens": 1400, "seconds": 9, "chunks": 1},
        status="done",
    )
    v2 = svc.repo.summary_insert(
        project_id,
        content=v2_content,
        content_md=v2_content["summary_md"],
        role="wengao",
        model="b5-stub-v2",
        usage={"calls": 4, "prompt_tokens": 1800, "completion_tokens": 1100, "total_tokens": 2900, "seconds": 16, "chunks": 2},
        status="done",
    )
    svc.repo.summary_set_current(project_id, str(v2["id"]), "video")

    svc.repo.project_create(
        id=ep2_id,
        title="批次5合集第二集",
        root_dir=str(root_ep2),
        stage="summarized",
        status="idle",
        bvid="BV1yy411c7mE",
        aid=170002,
        cid=200002,
        up_name="Sublate 测试号",
        collection_title=collection_title,
    )
    svc.repo.transcript_upsert(
        ep2_id,
        segments=segments,
        language="zh",
        model="b5-e2e",
        srt_path=str(root_ep2 / "subtitles.srt"),
        status="ready",
    )
    ep2_v1 = svc.repo.summary_insert(
        ep2_id,
        content=v1_content,
        content_md=v1_content["summary_md"],
        role="wengao",
        model="b5-stub-v2",
        status="done",
    )
    svc.repo.summary_set_current(ep2_id, str(ep2_v1["id"]), "video")

    col = svc.repo.collection_upsert(
        title=collection_title,
        kind="collection",
        up_name="Sublate 测试号",
        root_dir=str(root_col),
    )
    col_id = str(col["id"])
    svc.repo.collection_summary_insert(
        col_id,
        content=col_v1_content,
        content_md="# 合集总览 v1\n\n第一版合集总览正文。",
        role="standard",
        model="b5-stub-v1",
        status="done",
    )
    col_v2 = svc.repo.collection_summary_insert(
        col_id,
        content=col_v2_content,
        content_md="# 合集总览 v2\n\n## 核心结论\n\n打通总结与发布完整路径。\n\n## 推荐观看顺序\n\n1. 主项目（第 1 集）\n2. 扩展案例（第 2 集）",
        role="wengao",
        model="b5-stub-v2",
        status="done",
    )

    draft = svc.repo.publish_note_upsert(
        project_id,
        bvid="BV1xx411c7mD",
        aid=170001,
        title="批次5已保存草稿标题",
        summary="",
        content=saved_delta,
    )

    # 发布记录：1 条已发布（含 note_id，可触发撤回确认框）+ 1 条已撤回（muted 徽标）
    svc.repo._exec(
        "INSERT INTO wb_publish_note (id, project_id, bvid, aid, note_id, title, summary, content, status, error, published_at, updated_at, withdrawn_at, created_at)"
        " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "draft_b5_pub",
            ep2_id,
            "BV1yy411c7mE",
            170002,
            "987654321",
            "已发布测试专栏记录",
            "",
            json.dumps([{"insert": "已发布的专栏正文\n"}], ensure_ascii=False),
            "published",
            "",
            "2026-12-09T10:00:00Z",
            "2026-12-09T10:00:00Z",
            None,
            "2026-12-09T09:50:00Z",
        ),
    )
    svc.repo._exec(
        "INSERT INTO wb_publish_note (id, project_id, bvid, aid, note_id, title, summary, content, status, error, published_at, updated_at, withdrawn_at, created_at)"
        " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "draft_b5_wd",
            ep2_id,
            "BV1yy411c7mE",
            170002,
            "123456789",
            "已撤回测试专栏记录",
            "",
            json.dumps([{"insert": "已撤回的专栏正文\n"}], ensure_ascii=False),
            "withdrawn",
            "",
            "2026-12-08T10:00:00Z",
            "2026-12-09T12:00:00Z",
            "2026-12-09T12:00:00Z",
            "2026-12-08T09:50:00Z",
        ),
    )

    print(
        json.dumps(
            {
                "ok": True,
                "project_id": project_id,
                "ep2_id": ep2_id,
                "v1_id": v1["id"],
                "v2_id": v2["id"],
                "collection_id": col_id,
                "collection_title": collection_title,
                "col_v2_id": col_v2["id"],
                "draft_id": draft["id"],
                "published_id": "draft_b5_pub",
                "withdrawn_id": "draft_b5_wd",
                "db": svc.cfg.db_path,
            },
            ensure_ascii=False,
        )
    )
finally:
    svc.close()
