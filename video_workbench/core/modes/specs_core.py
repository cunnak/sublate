"""Module specifications for intake, subtitle, and summary modules."""

from __future__ import annotations

from typing import Any

from video_workbench.core.modes.catalog_helpers import (
    _bool,
    _select,
)

CORE_MODULE_SPECS: dict[str, dict[str, Any]] = {
    "merge.run": {
        "group": "intake",
        "label": "合并片段",
        "desc": "把多段素材按顺序拼成一条视频，作为后续所有模块的源。",
        "requires": [],
        "manual": True,
        "params": {
            "mode": _select(
                [
                    ("auto", "自动识别（推荐）"),
                    ("quick", "快速（直接拼接）"),
                    ("precise", "精确（重新编码）"),
                ],
                "auto",
                label="合并方式",
                tier="primary",
            ),
        },
    },
    "media.proxy": {
        "group": "intake",
        "label": "生成编辑代理",
        "desc": "为源视频生成低码率编辑代理，加快时间轴预览与挑片流畅度。",
        "requires": [],
        "manual": False,
        "params": {},
    },
    "transcribe": {
        "group": "subtitle",
        "label": "语音转录",
        "desc": "识别语音生成字幕，是字幕、总结、切片等模块的共同前置。",
        "requires": [],
        "manual": False,
        "params": {
            "engine": _select(
                [
                    ("", "跟随设置"),
                    ("auto", "自动路由"),
                    ("whisper", "Whisper"),
                    ("parakeet", "Parakeet"),
                    ("qwen3-asr", "Qwen3-ASR"),
                ],
                "",
                label="转录引擎",
                tier="primary",
            ),
            "language": _select(
                [
                    ("", "跟随设置"),
                    ("auto", "自动检测"),
                    ("zh", "中文"),
                    ("en", "英文"),
                    ("ja", "日文"),
                ],
                "",
                label="音频语言",
                tier="primary",
            ),
        },
    },
    "subtitle.split": {
        "group": "subtitle",
        "label": "智能断句",
        "desc": "把过长字幕按语义重新断句，词级时间戳优先，没有时按字数估算。",
        "requires": ["transcribe"],
        "manual": False,
        "params": {
            "allow_no_words": _select(
                [
                    ("", "跟随设置（默认）"),
                    ("skip", "仅含词级时间戳时执行"),
                    ("estimate", "无词级时按字数估算切分"),
                ],
                "",
                label="无词级时间戳时",
                tier="primary",
            ),
        },
    },
    "subtitle.optimize": {
        "group": "subtitle",
        "label": "字幕优化",
        "desc": "调用模型校对断句与错别字，产出可应用的修改建议。",
        "requires": ["transcribe"],
        "manual": False,
        "params": {},
    },
    "subtitle.translate": {
        "group": "subtitle",
        "label": "字幕翻译",
        "desc": "把字幕翻译成目标语言，导出时可直接使用译文字幕。",
        "requires": ["transcribe"],
        "manual": False,
        "params": {
            "target": _select(
                [("", "跟随设置"), ("zh", "中文"), ("en", "英文"), ("ja", "日文")],
                "",
                label="目标语言",
                tier="primary",
            ),
            "mode": _select(
                [("standard", "标准翻译"), ("reflect", "反思精译")],
                "standard",
                label="翻译模式",
                tier="primary",
            ),
        },
    },
    "video.export": {
        "group": "subtitle",
        "label": "字幕 / 视频导出",
        "desc": "导出字幕文件，或把字幕烧进视频 / 生成软字幕视频。",
        "requires": ["transcribe"],
        "manual": False,
        "params": {
            "export_mode": _select(
                [
                    ("hard", "硬字幕视频"),
                    ("soft", "软字幕视频"),
                    ("subtitles_only", "仅字幕文件"),
                ],
                "hard",
                label="导出形式",
                tier="primary",
            ),
            "style_id": {
                "kind": "style",
                "default": "",
                "label": "字幕样式",
                "tier": "primary",
            },
            "height": _select(
                [("", "跟随原画"), ("1080", "1080p"), ("720", "720p")],
                "",
                label="视频分辨率",
                tier="advanced",
            ),
            "strip_punctuation": _select(
                [("", "跟随设置"), ("on", "开"), ("off", "关")],
                "",
                label="去除末尾标点",
                tier="advanced",
            ),
            "formats": _select(
                [
                    ("srt+ass", "SRT + ASS"),
                    ("srt", "仅 SRT"),
                    ("ass", "仅 ASS"),
                    ("vtt", "仅 VTT"),
                    ("all", "全部（SRT+ASS+VTT）"),
                ],
                "srt+ass",
                label="字幕格式",
                tier="advanced",
            ),
        },
    },
    "summary.run": {
        "group": "summary",
        "label": "内容总结",
        "desc": "按角色提示词生成内容总结，可作为发布草稿与笔记包的基础。",
        "requires": ["transcribe"],
        "manual": False,
        "params": {
            "role": {
                "kind": "role",
                "default": "",
                "label": "总结角色",
                "tier": "primary",
            },
            "model": {
                "kind": "model",
                "default": "",
                "label": "指定模型",
                "tier": "advanced",
            },
            "use_danmaku": _select(
                [("", "跟随设置"), ("on", "开"), ("off", "关")],
                "",
                label="附带弹幕",
                tier="advanced",
            ),
        },
    },
    "summary.export": {
        "group": "summary",
        "label": "导出 Obsidian 笔记包",
        "desc": "把总结内容打包导出为 Obsidian 笔记文件夹或压缩包。",
        "requires": ["transcribe", "summary.run"],
        "manual": False,
        "params": {
            "format": _select(
                [("folder", "文件夹"), ("zip", "压缩包")],
                "folder",
                label="导出格式",
                tier="primary",
            ),
            "include_frames": _bool(True, label="含关键帧截图", tier="advanced"),
        },
    },
    "publish.note": {
        "group": "summary",
        "label": "生成发布草稿",
        "desc": "用总结内容生成标题、简介与标签草稿，可直接进发布页。",
        "requires": ["transcribe", "summary.run"],
        "manual": False,
        "params": {},
    },
    "summary.collection": {
        "group": "summary",
        "label": "合集总览",
        "desc": "多条视频共用合集时，额外生成一篇跨视频的合集总览。",
        "requires": ["transcribe", "summary.run"],
        "manual": False,
        "params": {},
    },
}
