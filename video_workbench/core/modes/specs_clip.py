"""Module specifications for clip analysis, review, editing, and delivery."""

from __future__ import annotations

from typing import Any

from video_workbench.core.modes.catalog_helpers import (
    _PICKED_SCOPE_OPTION,
    _PICKED_WITH_HL_SCOPE_OPTION,
    _bool,
    _export_preset,
    _file_audio,
    _number,
    _range,
    _select,
    _text,
)

CLIP_MODULE_SPECS: dict[str, dict[str, Any]] = {
    "clip.focus": {
        "group": "clip",
        "label": "主体检测",
        "desc": "检测画面主体位置，供竖屏裁切与封面取景使用。",
        "requires": [],
        "manual": False,
        "params": {
            "enhance": _bool(True, label="主体增强", tier="primary"),
            "subject": _text("", label="跟随对象", tier="advanced"),
        },
    },
    "clip.analyze": {
        "group": "clip",
        "label": "AI 章节 / 切片分析",
        "desc": "基于字幕分析章节结构与高光片段，有内容总结时自动作为软参考。",
        "requires": ["transcribe"],
        "manual": False,
        "params": {
            "stage": _select(
                [("chapters", "仅章节树"), ("full", "全片含高光")],
                "full",
                label="分析阶段",
                tier="primary",
            ),
            "chapter_granularity": _select(
                [
                    ("", "跟随设置"),
                    ("compact", "紧凑（15-30m）"),
                    ("long", "长章（30-60m）"),
                    ("natural", "按主题自然分章"),
                ],
                "",
                label="章节粒度",
                tier="primary",
            ),
            "mode": _select(
                [("", "跟随设置"), ("auto", "自动"), ("single", "单次"), ("chunked", "分块")],
                "",
                label="分析方式",
                tier="advanced",
            ),
            "kinds": _select(
                [("all", "高光 + 片段"), ("highlight", "只要高光"), ("segment", "只要片段")],
                "all",
                label="候选类型",
                tier="advanced",
            ),
            "count": _number("", label="候选数量", min=1, max=50, step=1, tier="advanced"),
            "refine": _select(
                [("", "跟随设置"), ("on", "开"), ("off", "关")],
                "",
                label="视觉精修",
                tier="advanced",
            ),
        },
    },
    "clip.review": {
        "group": "clip",
        "label": "人工挑片确认",
        "desc": "在切片精加工或导出前预留人工挑片确认节点。",
        "requires": ["transcribe", "clip.analyze"],
        "manual": True,
        "params": {},
    },
    "clip.compact": {
        "group": "clip",
        "label": "章节自动去水",
        "desc": "按强度自动删去章节中的口水段与长时间停顿。",
        "requires": ["transcribe", "clip.analyze"],
        "manual": False,
        "params": {
            "compact_level": _select(
                [
                    ("", "跟随设置"),
                    ("light", "轻度"),
                    ("standard", "标准"),
                    ("aggressive", "强力"),
                ],
                "",
                label="去水强度",
                tier="primary",
            ),
            "scope": _select(
                [
                    _PICKED_SCOPE_OPTION,
                    ("chapters", "顶层大章"),
                    ("sections", "小节"),
                    ("all_segments", "全部章节"),
                ],
                "chapters",
                label="作用范围",
                tier="advanced",
            ),
            "min_keep_sec": _number(
                "", label="最小保留时长", min=1, max=300, step=1, unit="秒", tier="advanced"
            ),
            "min_cut_gap_sec": _number(
                "", label="最小合并间隔", min=0, max=60, step=1, unit="秒", tier="advanced"
            ),
        },
    },
    "clip.highlights": {
        "group": "clip",
        "label": "提取短高光",
        "desc": "在已分好的章节内进一步提取适合短视频传播的精彩高光。",
        "requires": ["transcribe", "clip.analyze"],
        "manual": False,
        "params": {
            "count": _number(5, label="高光数量", min=1, max=10, step=1, tier="primary"),
            "scope": _select(
                [
                    _PICKED_SCOPE_OPTION,
                    ("chapters", "顶层大章"),
                    ("all_segments", "全部章节"),
                ],
                "chapters",
                label="作用范围",
                tier="advanced",
            ),
            "refine": _select(
                [("", "跟随设置"), ("on", "开"), ("off", "关")],
                "",
                label="视觉精修",
                tier="advanced",
            ),
        },
    },
    "clip.refine": {
        "group": "clip",
        "label": "视觉精析",
        "desc": "用视觉模型检查画面并微调分数与标题；未单独指定时跟随默认模型（需支持看图）。",
        "requires": ["transcribe", "clip.analyze"],
        "manual": False,
        "params": {
            "scope": _select(
                [
                    _PICKED_SCOPE_OPTION,
                    _PICKED_WITH_HL_SCOPE_OPTION,
                    ("highlights", "仅高光"),
                    ("short", "短候选"),
                    ("all", "全部"),
                ],
                "highlights",
                label="作用范围",
                tier="advanced",
            ),
        },
    },
    "clip.copy": {
        "group": "clip",
        "label": "生成切片文案",
        "desc": "为选定切片批量生成标题、简介与发布文案。",
        "requires": ["transcribe", "clip.analyze"],
        "manual": False,
        "params": {
            "scope": _select(
                [
                    _PICKED_SCOPE_OPTION,
                    _PICKED_WITH_HL_SCOPE_OPTION,
                    ("chapters", "顶层大章"),
                    ("highlights", "仅高光"),
                    ("all", "全部"),
                    ("top_5", "评分前 5"),
                ],
                "all",
                label="作用范围",
                tier="advanced",
            ),
            "regenerate": _bool(False, label="重新生成已有文案", tier="advanced"),
        },
    },
    "clip.cover": {
        "group": "clip",
        "label": "抽取封面候选帧",
        "desc": "为切片候选抽取封面图或一组候选帧供后续挑选。",
        "requires": ["transcribe", "clip.analyze"],
        "manual": False,
        "params": {
            "count": _select(
                [("4", "4 帧候选"), ("6", "6 帧候选"), ("1", "默认首帧")],
                "4",
                label="候选帧数",
                tier="primary",
            ),
            "scope": _select(
                [
                    _PICKED_SCOPE_OPTION,
                    _PICKED_WITH_HL_SCOPE_OPTION,
                    ("chapters", "顶层大章"),
                    ("highlights", "仅高光"),
                    ("all", "全部"),
                    ("top_5", "评分前 5"),
                ],
                "all",
                label="作用范围",
                tier="advanced",
            ),
        },
    },
    "clip.chapters.text": {
        "group": "clip",
        "label": "导出章节时间轴文本",
        "desc": "生成可直接粘贴到视频简介的章节时间戳文本文件。",
        "requires": ["transcribe", "clip.analyze"],
        "manual": False,
        "params": {
            "scope": _select(
                [
                    _PICKED_SCOPE_OPTION,
                    ("all", "全部"),
                ],
                "all",
                label="作用范围",
                tier="primary",
            ),
        },
    },
    "clip.export": {
        "group": "clip",
        "label": "切片视频导出",
        "desc": "按所选比例、字幕与编码选项批量或合并导出切片成片。",
        "requires": ["transcribe", "clip.analyze"],
        "manual": False,
        "params": {
            "export_preset_id": _export_preset("", label="导出规格预设", tier="primary"),
            "output_mode": _select(
                [
                    ("batch", "逐条批量"),
                    ("merged", "合并为一条"),
                    ("whole_chapters", "整片带章"),
                ],
                "batch",
                label="输出方式",
                tier="primary",
            ),
            "aspect": _select(
                [("16x9", "横屏 16:9"), ("9x16", "竖屏 9:16")],
                "16x9",
                label="画面比例",
                tier="advanced",
            ),
            "mode": _select(
                [("precise", "精确重编码"), ("fast", "快速直剪")],
                "precise",
                label="导出模式",
                tier="advanced",
            ),
            "subtitle_mode": _select(
                [("none", "不带字幕"), ("soft", "软字幕"), ("hard", "硬字幕")],
                "none",
                label="字幕嵌入",
                tier="advanced",
            ),
            "style_id": {
                "kind": "style",
                "default": "",
                "label": "字幕样式",
                "tier": "advanced",
            },
            "vertical_mode": _select(
                [
                    ("", "跟随设置"),
                    ("center", "居中裁切"),
                    ("follow", "主体跟随"),
                    ("blur", "背景模糊"),
                ],
                "",
                label="竖屏构图",
                tier="advanced",
            ),
            "crop_x": _range(
                50, label="竖屏裁切横坐标", min=0, max=100, step=1, unit="%", tier="advanced"
            ),
            "hud_mode": _select(
                [("chapter_card", "开场章节卡"), ("card_and_badge", "开场卡 + 常驻角标")],
                "chapter_card",
                label="章节卡模式",
                tier="advanced",
            ),
            "hud_style": _select(
                [("dark", "深色磨砂"), ("light", "浅色磨砂"), ("minimal", "极简细线")],
                "dark",
                label="章节卡样式",
                tier="advanced",
            ),
            "hud_position": _select(
                [("top_left", "左上角"), ("top_right", "右上角")],
                "top_left",
                label="章节卡位置",
                tier="advanced",
            ),
            "hud_duration_sec": _number(
                4, label="章节卡时长", min=3, max=10, step=0.5, unit="秒", tier="advanced"
            ),
            "bgm": _file_audio(
                "", label="背景音乐", tier="advanced", placeholder="本地音频文件路径"
            ),
            "bgm_volume": _range(
                25, label="背景音乐音量", min=0, max=100, step=1, unit="%", tier="advanced"
            ),
            "bgm_duck": _bool(True, label="人声闪避", tier="advanced"),
            "fade_ms": _number(
                200, label="BGM 淡入淡出", min=0, max=3000, step=50, unit="ms", tier="advanced"
            ),
            "skip_exported": _bool(False, label="跳过已导出", tier="advanced"),
            "output_name": _text("", label="合并输出文件名", tier="advanced"),
            "strip_punctuation": _bool(False, label="去除末尾标点", tier="advanced"),
            "loudnorm": _bool(False, label="音频响度均衡", tier="advanced"),
            "hud_enabled": _bool(False, label="开启章节 HUD", tier="advanced"),
            "write_chapters": _bool(False, label="写入 MP4 章节标记", tier="advanced"),
            "scope": _select(
                [
                    _PICKED_SCOPE_OPTION,
                    _PICKED_WITH_HL_SCOPE_OPTION,
                    ("chapters", "顶层大章"),
                    ("highlights", "仅高光"),
                    ("all", "全部"),
                    ("top_5", "评分前 5"),
                ],
                "all",
                label="作用范围",
                tier="advanced",
            ),
        },
    },
    "clip.deliver": {
        "group": "clip",
        "label": "交付剪辑软件 (NLE)",
        "desc": "导出为剪映草稿、达芬奇 OTIO、FCPXML、Premiere XML 或通用包。",
        "requires": ["transcribe", "clip.analyze"],
        "manual": False,
        "params": {
            "channel": _select(
                [
                    ("jianying", "剪映草稿"),
                    ("otio", "达芬奇 OTIO"),
                    ("fcpxml", "FCPXML 工程"),
                    ("premiere_xml", "Premiere XML"),
                    ("bundle", "通用降级包"),
                ],
                "jianying",
                label="目标软件",
                tier="primary",
            ),
            "place_in_app": _bool(False, label="放入软件草稿目录", tier="advanced"),
            "order_mode": _select(
                [("timeline", "按原片时间"), ("selection", "按勾选顺序")],
                "timeline",
                label="片段顺序",
                tier="advanced",
            ),
            "scope": _select(
                [
                    _PICKED_SCOPE_OPTION,
                    _PICKED_WITH_HL_SCOPE_OPTION,
                    ("chapters", "顶层大章"),
                    ("highlights", "仅高光"),
                    ("all", "全部"),
                    ("top_5", "评分前 5"),
                ],
                "chapters",
                label="作用范围",
                tier="advanced",
            ),
        },
    },
}
