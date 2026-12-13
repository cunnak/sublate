# -*- coding: utf-8 -*-
"""批次 6（#15 切片基础 + #16 切片 4 件套 + #20 消零 3 个 placeholder + 1A 后端修复）隔离夹具。
用产品自己的 WorkbenchService 写入 %TEMP% 隔离库：
  - 主项目 proj_b6_main：
      * 真实源视频（复制 video_workbench/resources/demo_intro.mp4）登记为 kind="source"
        → 支撑 VideoPlayer、clip.cover.frames、clip.deliver 与 style.render(real_frame=True)
      * 真实 160x90 PNG 封面文件（covers/seeded_cover.png）
      * 2 条切片候选：cand_1（highlight，带 boundary=True + 完整 copy 与 cover）+ cand_2（origin=rule，供锁/删闭环）
      * focus.json + focus.subjects.json（2 个主体 subj_left / subj_right + 真实 track + cuts=[2000]）
      * 2 条 clip.export 任务共用 batch_id="batch-b6-1"（1 条 succeeded 且文件在盘 + 1 条 failed 带错误原因）
      * 1 份结构化总结（含 one_line / conclusions / watch_order / key_points / timeline / Markdown ## 标题）
  - 1 条 download.batch 任务（支撑 #20 CaptureQueuePanel 显示真实下载记录）
绝不触碰真实用户配置或真实库。
"""

import json
import os
import shutil
from pathlib import Path

from PIL import Image

from video_workbench.app.service import WorkbenchService

cfg_path = os.environ["WB_CONFIG"]
root_base = Path(os.environ["B6_ROOT"])
repo_root = Path(os.environ["B6_REPO"])
root_main = root_base / "proj_b6_main"
(root_main / "covers").mkdir(parents=True, exist_ok=True)
(root_main / "exports").mkdir(parents=True, exist_ok=True)

project_id = "proj_b6_main"

# 1. 复制真实内置视频 demo_intro.mp4 作为 source 资产
demo_src = repo_root / "video_workbench" / "resources" / "demo" / "demo_intro.mp4"
source_video = root_main / "source.mp4"
shutil.copyfile(demo_src, source_video)

# 2. 生成真实 PNG 封面文件（用于测试 wb-media:// 渲染 naturalWidth > 0）
cover_png = root_main / "covers" / "seeded_cover.png"
img = Image.new("RGB", (320, 180), color=(36, 92, 138))
img.save(cover_png, format="PNG")

# 3. 准备 1 份真实已导出切片文件（用于 clip.exports exists=True + fs.reveal）
exported_mp4 = root_main / "exports" / "clip_b6_ok.mp4"
shutil.copyfile(demo_src, exported_mp4)

# 4. 字幕分段（与 demo_intro.mp4 时长兼容）
segments = [
    {"id": "seg-1", "start_ms": 0, "end_ms": 2000, "text": "第一段：切片台候选与帧级微调验收"},
    {"id": "seg-2", "start_ms": 2000, "end_ms": 4000, "text": "第二段：竖屏安全区与多主体跟随闭环"},
    {"id": "seg-3", "start_ms": 4000, "end_ms": 6000, "text": "第三段：封面抽帧与发布文案保存"},
]
(root_main / "transcript.json").write_text(
    json.dumps({"segments": segments, "language": "zh", "model": "b6-e2e"}, ensure_ascii=False),
    encoding="utf-8",
)
(root_main / "subtitles.srt").write_text(
    "1\n00:00:00,000 --> 00:00:02,000\n批次 6 切片验收第一句\n\n"
    "2\n00:00:02,000 --> 00:00:04,000\n批次 6 切片验收第二句\n",
    encoding="utf-8",
)

# 5. focus.json + focus.subjects.json（两主体，支持 clip.focus / clip.focus.subject / clip.focus.save）
focus_points = [
    {"t_ms": 0, "x": 0.35, "manual": False},
    {"t_ms": 1000, "x": 0.38, "manual": False},
    {"t_ms": 2000, "x": 0.42, "manual": False},
    {"t_ms": 3000, "x": 0.40, "manual": False},
]
(root_main / "focus.json").write_text(
    json.dumps(
        {
            "focus": focus_points,
            "detector": "haar",
            "subject": "subj_left",
            "cuts": [2000],
            "enhance": True,
            "notes": ["已检测到 2 位人物主体"],
        },
        ensure_ascii=False,
    ),
    encoding="utf-8",
)
(root_main / "focus.subjects.json").write_text(
    json.dumps(
        {
            "detector": "haar",
            "subject": "subj_left",
            "span_ms": 5000,
            "frame_width": 1280,
            "cuts": [2000],
            "enhance": True,
            "notes": ["双主体检测完成"],
            "subjects": [
                {
                    "id": "subj_left",
                    "label": "左侧主讲人",
                    "track": [
                        {"t_ms": 0, "x": 0.35, "w": 180},
                        {"t_ms": 1000, "x": 0.38, "w": 180},
                        {"t_ms": 2500, "x": 0.40, "w": 180},
                    ],
                },
                {
                    "id": "subj_right",
                    "label": "右侧嘉宾",
                    "track": [
                        {"t_ms": 0, "x": 0.72, "w": 170},
                        {"t_ms": 1000, "x": 0.70, "w": 170},
                        {"t_ms": 2500, "x": 0.68, "w": 170},
                    ],
                },
            ],
        },
        ensure_ascii=False,
    ),
    encoding="utf-8",
)

summary_content = {
    "one_line": "批次 6 总结大纲测试：展示结构化小节、Markdown 标题与时间线。",
    "conclusions": ["切片四件套与 NLE 异步交付已打通", "工作台 3 个占位面板全部替换为真实组件"],
    "watch_order": [{"title": "先看切片基础", "reason": "验证候选锁删与批量导出"}],
    "key_points": ["要点一：竖屏安全区与多主体跟随", "要点二：封面与发布文案落库"],
    "timeline": [
        {"t": "00:00", "title": "开场切片", "text": "展示候选列表与帧级微调"},
        {"t": "00:02", "title": "竖屏构图", "text": "展示安全区参考线与主体切换"},
    ],
    "caution": "需确认窄视口下工作台面板无溢出。",
    "summary_md": "# 批次 6 总览\n\n## 第一节 切片交付\n\n验证批量导出与 NLE 工程。\n\n## 第二节 工作台真面板\n\n验证采集源、解析队列与结构大纲。",
}

svc = WorkbenchService(config_path=cfg_path)
try:
    svc.repo.project_create(
        id=project_id,
        title="批次6切片验收主项目",
        root_dir=str(root_main),
        stage="summarized",
        status="idle",
        bvid="BV1b6411c7mD",
        aid=180001,
        cid=210001,
        up_name="Sublate 测试号",
    )
    svc.repo.asset_upsert(
        project_id,
        "source",
        str(source_video),
        bytes=source_video.stat().st_size,
        status="ready",
        duration_ms=5000,
    )
    svc.repo.asset_upsert(
        project_id,
        "export",
        str(exported_mp4),
        bytes=exported_mp4.stat().st_size,
        status="ready",
        duration_ms=2000,
    )
    svc.repo.transcript_upsert(
        project_id,
        segments=segments,
        language="zh",
        model="b6-e2e",
        srt_path=str(root_main / "subtitles.srt"),
        status="ready",
    )
    sum_row = svc.repo.summary_insert(
        project_id,
        content=summary_content,
        content_md=summary_content["summary_md"],
        role="wengao",
        model="b6-stub",
        status="done",
    )
    svc.repo.summary_set_current(project_id, str(sum_row["id"]), "video")

    cand1 = svc.repo.candidate_insert(
        project_id,
        start_ms=400,
        end_ms=2400,
        title="批次6主候选片段",
        score=92,
        kind="highlight",
        reason="结构清晰适合竖屏二次剪辑",
        status="draft",
        notes={"origin": "llm", "boundary": True, "edited_ms": 0},
        copy={
            "title": "主候选初始文案标题",
            "description": "这是种子夹具写入的初始发布简介。",
            "tags": ["切片测试", "Sublate"],
            "cover": {"path": str(cover_png), "at_ms": 800, "source": "frame"},
        },
    )
    cand2 = svc.repo.candidate_insert(
        project_id,
        start_ms=2400,
        end_ms=4400,
        title="批次6待删候选片段",
        score=78,
        kind="segment",
        reason="规则兜底切分",
        status="draft",
        notes={"origin": "rule", "boundary": False, "edited_ms": 0},
    )

    # 6. 写入 2 条同批次 clip.export 记录（1 成功 + 1 失败）
    j_ok = svc.repo.job_create(
        "job_b6_ok",
        "clip.export",
        project_id=project_id,
        payload={
            "project_id": project_id,
            "candidate_id": str(cand1["id"]),
            "batch_id": "batch-b6-1",
            "aspect": "9x16",
            "vertical_mode": "follow",
            "mode": "precise",
            "subtitle_mode": "soft",
        },
    )
    svc.repo.job_update(
        str(j_ok["id"]),
        status="succeeded",
        progress=1.0,
        result={
            "path": str(exported_mp4),
            "bytes": exported_mp4.stat().st_size,
            "duration_ms": 2000,
            "expected_ms": 2000,
            "offset_ms": 0,
            "mode": "precise",
            "subtitle_mode": "soft",
            "aspect": "9x16",
            "vertical_mode": "follow",
            "note": "种子成功导出",
        },
    )

    j_fail = svc.repo.job_create(
        "job_b6_fail",
        "clip.export",
        project_id=project_id,
        payload={
            "project_id": project_id,
            "candidate_id": str(cand2["id"]),
            "batch_id": "batch-b6-1",
            "aspect": "16x9",
            "mode": "fast",
            "subtitle_mode": "none",
        },
    )
    svc.repo.job_update(
        str(j_fail["id"]),
        status="failed",
        progress=0.3,
        error_code="FFMPEG_FAILED",
        error_message="模拟编码中断（供重试按钮闭环）",
    )

    # 7. 写入 1 条 download.batch 任务（供 #20 CaptureQueuePanel 显示）
    j_dl = svc.repo.job_create(
        "job_b6_dl",
        "download.batch",
        project_id=project_id,
        payload={"url": "https://www.bilibili.com/video/BV1b6411c7mD", "title": "批次6队列验证视频"},
    )
    svc.repo.job_update(
        str(j_dl["id"]),
        status="succeeded",
        progress=1.0,
        stage="已完成",
        result={"count": 1},
    )

    print(
        json.dumps(
            {
                "ok": True,
                "project_id": project_id,
                "cand1_id": str(cand1["id"]),
                "cand2_id": str(cand2["id"]),
                "job_ok_id": str(j_ok["id"]),
                "job_fail_id": str(j_fail["id"]),
                "job_dl_id": str(j_dl["id"]),
                "source_video": str(source_video),
                "cover_png": str(cover_png),
                "db": svc.cfg.db_path,
            },
            ensure_ascii=False,
        )
    )
finally:
    svc.close()
    import logging
    logging.shutdown()
