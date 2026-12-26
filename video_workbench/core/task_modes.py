"""自定义处理模式：模块目录、前置依赖校验与流水线编排。

这一层只做三件事，别把业务实现抄进来：
1. 模块目录：哪些模块能拼、谁依赖谁、每个模块吃什么参数（MODULE_SPECS）。
2. 校验：用户把模块拖成什么顺序算合法（validate_steps），拖进来时该自动补哪些前置
   （ensure_prerequisites），以及落盘的配置里那批自定义模式是否还站得住
   （validate_config_modes）。
3. 编排：真正按顺序把每个模块跑完（PipelineCoordinator）。

为什么顺序校验要"合并后重置"：merge.run 产出的是**另一条视频**，合并前那条时间轴上的
字幕/总结对它一律无效。所以校验器在遇到 merge.run 时把已完成集合收成只有它自己，
这样"合并 → 转录 → 总结"合法，而"转录 → 合并 → 总结"会因为总结缺转录被拦下——
后者正是最容易让用户困惑的形状：界面上看着都排好了，跑起来总结直接读空字幕。

编排层坚持"一条项目一条线程 + 轮询任务终态"，不引入队列：现有的 JobManager 已经是
唯一的任务执行器，这里再包一层队列会出现两套重试/取消语义，排障时分不清任务到底在谁手里。
"""

from __future__ import annotations

import copy
import json
import logging
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from video_workbench.app.errors import WBError
from video_workbench.app.jobs import PIPELINE_JOB_TYPE
from video_workbench.core import clip_presets
from video_workbench.infra.files import atomic_write_text, sanitize_name
from video_workbench.infra.repo import new_id

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# 1. 模块目录
# ---------------------------------------------------------------------------

# 有序模块分组：前端按此顺序渲染分组折叠区。
MODULE_GROUPS: tuple[dict[str, str], ...] = (
    {"key": "intake", "label": "素材与准备"},
    {"key": "subtitle", "label": "字幕"},
    {"key": "summary", "label": "总结与发布"},
    {"key": "clip", "label": "切片与交付"},
)


def groups_view() -> list[dict[str, str]]:
    return [dict(g) for g in MODULE_GROUPS]


# 顺序即界面上的默认展示顺序：先取素材，再转录，再派生一切。
MODULE_ORDER: tuple[str, ...] = (
    "merge.run",
    "media.proxy",
    "transcribe",
    "subtitle.split",
    "subtitle.optimize",
    "subtitle.translate",
    "video.export",
    "summary.run",
    "summary.export",
    "publish.note",
    "summary.collection",
    "clip.focus",
    "clip.analyze",
    "clip.review",
    "clip.compact",
    "clip.highlights",
    "clip.refine",
    "clip.copy",
    "clip.cover",
    "clip.chapters.text",
    "clip.export",
    "clip.deliver",
)


def _select(
    options: list[tuple[str, str]],
    default: str,
    *,
    label: str = "",
    tier: str = "primary",
) -> dict[str, Any]:
    return {
        "kind": "select",
        "default": default,
        "label": label,
        "tier": tier,
        "options": [{"value": value, "label": label_} for value, label_ in options],
    }


def _bool(default: bool, *, label: str, tier: str = "advanced") -> dict[str, Any]:
    return {
        "kind": "bool",
        "default": bool(default),
        "label": label,
        "tier": tier,
    }


def _number(
    default: int | float | str,
    *,
    label: str,
    tier: str = "advanced",
    min: float | None = None,
    max: float | None = None,
    step: float | None = None,
    unit: str = "",
) -> dict[str, Any]:
    meta: dict[str, Any] = {
        "kind": "number",
        "default": default,
        "label": label,
        "tier": tier,
    }
    if min is not None:
        meta["min"] = min
    if max is not None:
        meta["max"] = max
    if step is not None:
        meta["step"] = step
    if unit:
        meta["unit"] = unit
    return meta


def _range(
    default: int | float,
    *,
    label: str,
    min: float,
    max: float,
    step: float = 1,
    unit: str = "",
    tier: str = "advanced",
) -> dict[str, Any]:
    return {
        "kind": "range",
        "default": default,
        "label": label,
        "tier": tier,
        "min": min,
        "max": max,
        "step": step,
        "unit": unit,
    }


def _text(
    default: str = "",
    *,
    label: str,
    tier: str = "advanced",
    placeholder: str = "",
) -> dict[str, Any]:
    meta: dict[str, Any] = {
        "kind": "text",
        "default": default,
        "label": label,
        "tier": tier,
    }
    if placeholder:
        meta["placeholder"] = placeholder
    return meta


def _file_audio(
    default: str = "",
    *,
    label: str,
    tier: str = "advanced",
    placeholder: str = "",
) -> dict[str, Any]:
    meta: dict[str, Any] = {
        "kind": "file_audio",
        "default": default,
        "label": label,
        "tier": tier,
    }
    if placeholder:
        meta["placeholder"] = placeholder
    return meta


def _export_preset(default: str = "", *, label: str, tier: str = "primary") -> dict[str, Any]:
    return {
        "kind": "export_preset",
        "default": default,
        "label": label,
        "tier": tier,
    }


def _seconds_to_ms(value: Any) -> int | None:
    """把秒（数字或数字串）换成毫秒；空 / 非法返回 None（交给调用方回落）。"""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, str) and not value.strip():
        return None
    try:
        seconds = float(value)
    except (TypeError, ValueError):
        return None
    if seconds != seconds:  # NaN
        return None
    return int(round(seconds * 1000))


def _to_bool(value: Any, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return default
    if isinstance(value, str):
        raw = value.strip().lower()
        if raw == "":
            return default
        if raw in ("1", "true", "on", "yes"):
            return True
        if raw in ("0", "false", "off", "no"):
            return False
        return default
    return bool(value)


def _tri_bool(value: Any, default: bool | None = None) -> bool | None:
    if isinstance(value, bool):
        return value
    raw = str(value or "").strip().lower()
    if raw in ("on", "true", "1", "yes"):
        return True
    if raw in ("off", "false", "0", "no"):
        return False
    return default


#: 支持显式 ``picked`` 作用域的切片下游模块。
_PICKED_SCOPE_MODULES: frozenset[str] = frozenset(
    {
        "clip.compact",
        "clip.highlights",
        "clip.refine",
        "clip.copy",
        "clip.cover",
        "clip.chapters.text",
        "clip.export",
        "clip.deliver",
    }
)

#: 仅支持章节（segment）类型的切片下游模块（不支持 highlight）。
_SEGMENT_ONLY_CLIP_MODULES: frozenset[str] = frozenset(
    {
        "clip.compact",
        "clip.highlights",
        "clip.chapters.text",
    }
)

_PICKED_SCOPE_OPTION: tuple[str, str] = ("picked", "跟随人工挑片（仅已选）")
_PICKED_WITH_HL_SCOPE_OPTION: tuple[str, str] = (
    "picked_with_highlights",
    "跟随人工挑片（含派生高光）",
)


def _eligible_kinds_for(module: str) -> list[str]:
    if module in _SEGMENT_ONLY_CLIP_MODULES:
        return ["segment"]
    return ["segment", "highlight"]


def _build_remaining_step_details(post_steps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    details: list[dict[str, Any]] = []
    for step in post_steps or []:
        if not isinstance(step, dict):
            continue
        mod_id = str(step.get("module") or "").strip()
        if not mod_id:
            continue
        params = step.get("params") if isinstance(step.get("params"), dict) else {}
        spec = MODULE_SPECS.get(mod_id) or {}
        scope_spec = (spec.get("params") or {}).get("scope")
        default_scope = str(scope_spec.get("default") or "") if isinstance(scope_spec, dict) else ""
        resolved_scope = str(params.get("scope") or default_scope).strip()
        details.append(
            {
                "module": mod_id,
                "label": module_label(mod_id),
                "scope": resolved_scope,
                "eligible_kinds": _eligible_kinds_for(mod_id),
            }
        )
    return details


def _serialize_review_context(entry: dict[str, Any]) -> dict[str, Any]:
    """把待挑片上下文收敛成纯 JSON 可落盘结构，供跨重启原样恢复（D4）。"""
    post_steps = [
        {"module": str(s.get("module") or ""), "params": copy.deepcopy(dict(s.get("params") or {}))}
        for s in (entry.get("post_steps") or [])
        if isinstance(s, dict) and str(s.get("module") or "").strip()
    ]
    raw_state = entry.get("state") if isinstance(entry.get("state"), dict) else {}
    details = entry.get("remaining_step_details")
    if not isinstance(details, list):
        details = _build_remaining_step_details(post_steps)
    return {
        "review_id": str(entry.get("review_id") or ""),
        "pipeline_id": str(entry.get("pipeline_id") or ""),
        "project_id": str(entry.get("project_id") or ""),
        "project_title": str(entry.get("project_title") or ""),
        "post_steps": post_steps,
        "state": copy.deepcopy(raw_state),
        "mode_id": str(entry.get("mode_id") or ""),
        "mode_name": str(entry.get("mode_name") or ""),
        "collection_title": str(entry.get("collection_title") or ""),
        "out_dir": str(entry.get("out_dir") or ""),
        "skip_existing": bool(entry.get("skip_existing")),
        "force_rerun": bool(entry.get("force_rerun")),
        "created_at": str(entry.get("created_at") or ""),
        "candidate_count": int(entry.get("candidate_count") or 0),
        "remaining_steps": [str(s) for s in (entry.get("remaining_steps") or [])],
        "remaining_labels": [str(s) for s in (entry.get("remaining_labels") or [])],
        "remaining_step_details": [dict(d) for d in details if isinstance(d, dict)],
    }


MODULE_SPECS: dict[str, dict[str, Any]] = {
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
                [("batch", "逐条批量"), ("merged", "合并为一条")],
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


def default_params(module: str) -> dict[str, Any]:
    """取某模块的默认参数（只保留有默认值的键）。"""
    spec = MODULE_SPECS.get(module)
    if not spec:
        raise WBError("VALIDATION", f"未知模块「{module}」")
    out: dict[str, Any] = {}
    for key, meta in (spec.get("params") or {}).items():
        if "default" in meta:
            out[key] = meta["default"]
    return out


def module_label(module: str) -> str:
    spec = MODULE_SPECS.get(module)
    return str((spec or {}).get("label") or module)


def normalize_steps(steps: Any) -> list[dict[str, Any]]:
    """把任意来源的步骤列表洗成 [{"module": str, "params": dict}]。

    不抛错的部分（缺 params、多余键）在这里就地收敛，好让校验器只关心顺序与依赖，
    报错信息也就能保持"人话"。
    """
    if not isinstance(steps, list):
        raise WBError("VALIDATION", "处理步骤必须是数组")
    out: list[dict[str, Any]] = []
    seen_review = False
    for item in steps:
        if isinstance(item, str):
            module, params = item, {}
        elif isinstance(item, dict):
            module = str(item.get("module") or "").strip()
            raw = item.get("params")
            params = dict(raw) if isinstance(raw, dict) else {}
        else:
            raise WBError("VALIDATION", "处理步骤的每一项必须是模块名或对象")
        if not module:
            raise WBError("VALIDATION", "处理步骤里有空模块")
        if module not in MODULE_SPECS:
            raise WBError("VALIDATION", f"未知模块「{module}」")
        if module == "merge.run":
            seen_review = False
        explicit_scope = str(params.get("scope") or "").strip()
        if module == "clip.export" and str(params.get("export_preset_id") or "").strip():
            # 绑定了导出规格预设的 clip.export：只保留显式给出的键，不注入默认值。
            # 否则预设里被用户改过的项会被默认值盖掉（例如 fade_ms 默认 200）。
            merged = dict(params)
            if seen_review and not explicit_scope:
                merged["scope"] = "picked"
        else:
            merged = default_params(module)
            merged.update(params)
            if seen_review and module in _PICKED_SCOPE_MODULES and not explicit_scope:
                # 兼容老自定义模式：位于 clip.review 之后且未显式指定 scope 的下游步骤默认跟随人工挑片。
                merged["scope"] = "picked"
        if module == "clip.review":
            seen_review = True
        out.append({"module": module, "params": merged})
    return out


def validate_steps(steps: Any) -> list[dict[str, Any]]:
    """校验顺序是否满足硬前置依赖，返回规范化后的步骤。

    错误文案必须点名"谁需要谁"，因为用户是在拖拽排序，光说"顺序不对"他改不动。
    """
    items = normalize_steps(steps)
    done: set[str] = set()
    seen: set[str] = set()
    for item in items:
        module = item["module"]
        if module in seen:
            raise WBError("VALIDATION", f"模块「{module_label(module)}」不能重复")
        for req in MODULE_SPECS[module]["requires"]:
            if req not in done:
                raise WBError(
                    "VALIDATION",
                    f"「{module_label(module)}」需要先执行「{module_label(req)}」（且排在它前面）",
                )
        seen.add(module)
        if module == "merge.run":
            # 合并产出的是另一条视频，之前的转录/总结对新的它不算数。
            done = {"merge.run"}
        else:
            done.add(module)
    return items


def ensure_prerequisites(steps: Any, new_module: str) -> dict[str, Any]:
    """把一个模块加入步骤列表时，自动在它前面补齐缺失的前置。

    返回 {"steps": [...], "auto_added": [模块名, ...]}；auto_added 是给界面
    提示"我顺手替你加了两个模块"用的，不参与执行。
    """
    if new_module not in MODULE_SPECS:
        raise WBError("VALIDATION", f"未知模块「{new_module}」")
    items = normalize_steps(steps)
    if any(item["module"] == new_module for item in items):
        return {"steps": items, "auto_added": []}

    # 插入点固定在最后一个 merge.run 之后：合并之前的模块对新视频无效。
    anchor = 0
    for index, item in enumerate(items):
        if item["module"] == "merge.run":
            anchor = index + 1

    present = {item["module"] for item in items}
    ordered: list[str] = []

    def collect(module: str) -> None:
        for req in MODULE_SPECS[module]["requires"]:
            collect(req)
            if req not in present and req not in ordered:
                ordered.append(req)

    collect(new_module)

    auto_added: list[str] = []
    insert_at = anchor
    for module in ordered:
        items.insert(insert_at, {"module": module, "params": default_params(module)})
        insert_at += 1
        auto_added.append(module)
    new_params = default_params(new_module)
    if new_module in _PICKED_SCOPE_MODULES and any(
        item["module"] == "clip.review" for item in items[anchor:]
    ):
        new_params["scope"] = "picked"
    items.append({"module": new_module, "params": new_params})
    return {"steps": items, "auto_added": auto_added}


def validate_config_modes(modes: Any) -> None:
    """校验落盘的自定义模式。配置层只认这一份判据，别再抄第二份。"""
    if modes is None:
        return
    if not isinstance(modes, list):
        raise WBError("VALIDATION", "task_modes 必须是数组")
    seen_ids: set[str] = set()
    seen_names: set[str] = set()
    for item in modes:
        if not isinstance(item, dict):
            raise WBError("VALIDATION", "task_modes 的每一项必须是对象")
        mode_id = str(item.get("id") or "").strip()
        name = str(item.get("name") or "").strip()
        if not mode_id or not mode_id.startswith("tm_"):
            raise WBError("VALIDATION", f"自定义模式 id 不合法：{mode_id or '(空)'}")
        if not name:
            raise WBError("VALIDATION", "自定义模式必须有名称")
        if mode_id in seen_ids:
            raise WBError("VALIDATION", f"自定义模式 id 重复：{mode_id}")
        if name in seen_names:
            raise WBError("VALIDATION", f"自定义模式名称重复：{name}")
        seen_ids.add(mode_id)
        seen_names.add(name)
        try:
            validate_steps(item.get("steps") or [])
        except WBError as exc:
            raise WBError("VALIDATION", f"自定义模式「{name}」：{_err_text(exc)}") from exc


def _err_text(exc: Exception) -> str:
    return str(getattr(exc, "message", "") or exc)


# ---------------------------------------------------------------------------
# 2. 内置模式
# ---------------------------------------------------------------------------

BUILTIN_TASK_MODES: list[dict[str, Any]] = [
    {
        "id": "download_only",
        "name": "仅下载 / 导入",
        "desc": "只把素材拿进项目库，不做任何处理。",
        "steps": [],
        "builtin": True,
    },
    {
        "id": "transcribe_summary",
        "name": "转录与总结",
        "desc": "转录后直接出一份内容总结，最常用的默认模式。",
        "steps": [
            {"module": "transcribe", "params": {}},
            {"module": "summary.run", "params": {"role": ""}},
        ],
        "builtin": True,
    },
    {
        "id": "refine_sub_summary",
        "name": "精修字幕与总结",
        "desc": "转录 → 字幕优化 → 总结 → 发布草稿，适合直接要成稿的口播视频。",
        "steps": [
            {"module": "transcribe", "params": {}},
            {"module": "subtitle.split", "params": {}},
            {"module": "subtitle.optimize", "params": {}},
            {"module": "summary.run", "params": {"role": ""}},
            {"module": "publish.note", "params": {}},
        ],
        "builtin": True,
    },
    {
        "id": "summary_clips",
        "name": "总结与切片候选",
        "desc": "先总结，再结合总结大纲挑切片候选。",
        "steps": [
            {"module": "transcribe", "params": {}},
            {"module": "summary.run", "params": {"role": ""}},
            {"module": "clip.analyze", "params": {"stage": "full", "kinds": "all"}},
        ],
        "builtin": True,
    },
    {
        "id": "merge_full",
        "name": "合并片段并全套处理",
        "desc": "先合并多段素材，再转录、总结并生成切片候选。",
        "steps": [
            {"module": "merge.run", "params": {"mode": "auto"}},
            {"module": "transcribe", "params": {}},
            {"module": "summary.run", "params": {"role": ""}},
            {"module": "clip.analyze", "params": {"stage": "full", "kinds": "all"}},
        ],
        "builtin": True,
    },
    {
        "id": "longform_to_nle",
        "name": "长录播分章进剪映",
        "desc": "生成代理、转录、分章挑片、轻度去水并交付剪映草稿。",
        "steps": [
            {"module": "media.proxy", "params": {}},
            {"module": "transcribe", "params": {}},
            {"module": "clip.analyze", "params": {"stage": "chapters"}},
            {"module": "clip.review", "params": {}},
            {"module": "clip.compact", "params": {"compact_level": "light", "scope": "picked"}},
            {"module": "clip.deliver", "params": {"channel": "jianying", "scope": "picked"}},
        ],
        "builtin": True,
    },
    {
        "id": "bilingual_hardsub",
        "name": "外语双语硬字幕出片",
        "desc": "转录、断句、优化、翻译成中文并烧录硬字幕视频。",
        "steps": [
            {"module": "transcribe", "params": {}},
            {"module": "subtitle.split", "params": {}},
            {"module": "subtitle.optimize", "params": {}},
            {"module": "subtitle.translate", "params": {"target": "zh", "mode": "standard"}},
            {"module": "video.export", "params": {"export_mode": "hard"}},
        ],
        "builtin": True,
    },
    {
        "id": "knowledge_obsidian",
        "name": "知识视频出笔记包",
        "desc": "转录、字幕优化、内容总结、导出 Obsidian 笔记包并生成发布草稿。",
        "steps": [
            {"module": "transcribe", "params": {}},
            {"module": "subtitle.optimize", "params": {}},
            {"module": "summary.run", "params": {"role": ""}},
            {
                "module": "summary.export",
                "params": {"format": "folder", "include_frames": True},
            },
            {"module": "publish.note", "params": {}},
        ],
        "builtin": True,
    },
]

DEFAULT_TASK_MODE_ID = "transcribe_summary"


def builtin_mode(mode_id: str) -> dict[str, Any] | None:
    for mode in BUILTIN_TASK_MODES:
        if mode["id"] == mode_id:
            return mode
    return None


def all_modes(custom_modes: Any = None) -> list[dict[str, Any]]:
    """内置 + 自定义，自定义排后面（内置是稳定参照，不随用户改动浮动）。"""
    out = [dict(mode) for mode in BUILTIN_TASK_MODES]
    for item in custom_modes or []:
        if isinstance(item, dict):
            out.append(
                {
                    "id": str(item.get("id") or ""),
                    "name": str(item.get("name") or ""),
                    "desc": str(item.get("desc") or ""),
                    "steps": normalize_steps(item.get("steps") or []),
                    "builtin": False,
                }
            )
    return out


def modules_view() -> list[dict[str, Any]]:
    """给前端的模块目录（顺序即 MODULE_ORDER）。"""
    out: list[dict[str, Any]] = []
    for module in MODULE_ORDER:
        spec = MODULE_SPECS[module]
        out.append(
            {
                "module": module,
                "group": spec["group"],
                "label": spec["label"],
                "desc": spec["desc"],
                "requires": list(spec["requires"]),
                "manual": bool(spec["manual"]),
                "params": spec["params"],
                "default_params": default_params(module),
            }
        )
    return out


# ---------------------------------------------------------------------------
# 3. 流水线编排
# ---------------------------------------------------------------------------


#: pipeline.run 快照的契约版本。形状变了就加一，前端只认这个数。
_PIPELINE_SCHEMA_VERSION = 1

#: 父任务写库 / 推事件的节流间隔。**状态跃迁不走节流**：慢半秒的「正在跑」比不报更让人困惑。
_PIPELINE_PUSH_SECONDS = 0.5

#: 同步型模块：不产生 wb_job，快照里标 kind="sync"。
#: **summary.collection 不在这一组**：它现在真的会派一条 summary.collection
#: 子任务，槽必须按 job 走 _wait_job 拿真实进度；标成 sync 等于替它宣布
#: 「当场就完成了」，而实际那一步可能要跑几分钟。
_SYNC_MODULES = frozenset({"publish.note", "summary.export", "clip.chapters.text", "clip.cover"})

#: 共享分组的键名。**这几个字符串同时是 group_key 与前端分组的识别依据**，别就地改名。
_SHARED_DOWNLOAD_KEY = "shared_download"
_SHARED_MERGE_KEY = "shared_merge"
_SHARED_COLLECTION_KEY = "shared_collection"
_MERGED_GROUP_KEY = "merged"

#: summary 的九个状态格。顺序即前端列宽顺序，别按字母重排。
_SUMMARY_KEYS = (
    "succeeded",
    "running",
    "queued",
    "waiting_merge",
    "waiting_review",
    "failed",
    "canceled",
    "skipped",
    "pending",
)


def _slot_contribution(slot: dict[str, Any]) -> float:
    """一个步骤槽对总进度的贡献（D6-6A 等权）。

    - 完成 / 跳过算满分：跳过是「这一步不必做」，不是没做；
    - 进行中按子任务真实进度；
    - 失败 / 取消**保留已到达的进度**，不退回 0——退回 0 会让父条在失败瞬间往回跳；
    - 未开始（pending / queued / waiting_merge / waiting_review）是 0。
    """
    status = str(slot.get("status") or "pending")
    if status in ("succeeded", "skipped"):
        return 1.0
    if status in ("running", "failed", "canceled"):
        return max(0.0, min(1.0, float(slot.get("progress") or 0.0)))
    return 0.0


def _summary_of(slots: list[dict[str, Any]]) -> dict[str, int]:
    counts = {key: 0 for key in _SUMMARY_KEYS}
    for slot in slots:
        status = str(slot.get("status") or "pending")
        if status in counts:
            counts[status] += 1
        else:
            counts["pending"] += 1
    out: dict[str, int] = {"total": len(slots)}
    out.update(counts)
    return out


def _overall_progress(slots: list[dict[str, Any]]) -> float:
    """等权连续进度。有终态失败时上限仍是 0.99，只有全绿才置 1.0。"""
    if not slots:
        return 0.0
    ratio = sum(_slot_contribution(slot) for slot in slots) / len(slots)
    if ratio >= 1.0 and all(str(slot.get("status")) in ("succeeded", "skipped") for slot in slots):
        return 1.0
    return min(0.99, max(0.0, ratio))


def _pipeline_stage(
    slots: list[dict[str, Any]],
    *,
    waiting_merge: bool,
    waiting_review: bool = False,
    canceled: bool,
) -> str:
    """收起态那行摘要，优先级见计划书 3.3-3。

    它是父卡唯一不展开就能看到的信息，所以「哪一步在跑」必须出现；
    只说 N/M 会让人不知道还要等多久。进行中那一档要同时给出
    **序号 + 步名 + 百分比**（「第 2/5 步 · 语音转录 64%」）：
    只给百分比不知道是第几步，只给序号不知道在等什么，只给步名不知道还剩多久。
    多槽并行时取第一个 running —— 收起态只放得下一句。
    """
    total = len(slots)
    if waiting_merge:
        return "待确认合并 · 点击展开处理"
    done = sum(1 for slot in slots if str(slot.get("status")) in ("succeeded", "skipped"))
    if canceled:
        return f"已取消（已完成 {done}/{total} 步）"
    if waiting_review:
        return "待挑片确认 · 点击前往切片台"
    running = [slot for slot in slots if str(slot.get("status")) == "running"]
    if running:
        active = running[0]
        label = str(active.get("label") or active.get("module") or "")
        percent = int(round(float(active.get("progress") or 0.0) * 100))
        index = int(active.get("step_index") or 0)
        step_total = int(active.get("step_total") or 0)
        if index > 0 and step_total > 0:
            return f"第 {index}/{step_total} 步 · {label} {percent}%"
        if total == 1:
            return f"{label} {percent}%"
        return f"进行中 · 已完成 {done}/{total} 步"
    failed = sum(1 for slot in slots if str(slot.get("status")) == "failed")
    if failed and done:
        return f"已完成 {done}/{total} 步，{failed} 步失败"
    if failed:
        first = next(slot for slot in slots if str(slot.get("status")) == "failed")
        return str(first.get("error_message") or "失败")
    return f"已完成 {done}/{total} 步"


def _run_toast(run: PipelineRunTracker) -> str:
    """收尾那一下的 toast 文案。只在需要人知道的时候说一句。"""
    snapshot = run.snapshot()
    summary = snapshot["summary"]
    if summary["failed"]:
        return f"自动化任务部分完成：{summary['succeeded']}/{summary['total']} 步成功"
    return f"自动化任务已完成（{summary['total']} 步）"


def _slot_kind(module: str, params: dict[str, Any] | None = None) -> str:
    """这一步在折叠栏里该画成哪种槽。

    - "manual_merge"：合并要用户点确认，不是普通后台任务；
    - "sync"：调用当场返回，没有 job_id 可等（写笔记、只落字幕文件），
      前端不该给它重试/取消入口；
    - "job"：其余都是真 wb_job，进度从子任务来。

    "video.export" 两种形态差得很远：subtitles_only 只写 srt/ass 文件、
    当场返回；其余形态真起导出任务。所以它的 kind 必须看 params。
    """
    if module == "merge.run":
        return "manual_merge"
    if module == "clip.review":
        return "manual_review"
    if module in _SYNC_MODULES:
        return "sync"
    if module == "video.export":
        mode = str((params or {}).get("export_mode") or "")
        if mode == "subtitles_only":
            return "sync"
    return "job"


def _slot(
    group_key: str,
    module: str,
    label: str,
    *,
    project_id: str = "",
    kind: str = "job",
    status: str = "pending",
    step_index: int = 0,
    step_total: int = 0,
) -> dict[str, Any]:
    return {
        "_key": f"{group_key}|{module}",
        "step_key": f"{group_key}:{module}",
        "module": module,
        "label": label,
        "kind": kind,
        "status": status,
        "progress": 0.0,
        "stage": "",
        "error_message": "",
        "job_id": "",
        "project_id": project_id,
        "can_retry": False,
        "can_cancel": False,
        "retried_standalone": False,
        # 这一步在所属分组里是第几步（收起态那句「第 2/5 步」靠它）。
        "step_index": int(step_index),
        "step_total": int(step_total),
    }


class PipelineRunTracker:
    """一条 pipeline.run 父任务的实时步骤快照。

    **为什么快照要自包含。** 前端拿到 job.updated 就要能立刻画出折叠栏，
    不能再回头查子任务（子任务可能已被清理、也可能根本没起来）。所以父任务自己
    持有全部步骤槽，子任务只是往槽里写进度。

    **为什么由协调器自己写库。** 走 JobManager.submit 的话，waiting_merge
    能挂几小时，会把 JobManager.shutdown() 一起拖住。这里只借 repo 写行、
    借 events 推事件，不占任务线程、不占信号量。
    """

    def __init__(
        self,
        coordinator: Any,
        pipeline_id: str,
        *,
        mode_id: str = "",
        mode_name: str = "",
        source_kind: str = "",
        title: str = "",
        collection_title: str = "",
        out_dir: str = "",
        steps: list[dict[str, Any]] | None = None,
        project_ids: list[str] | None = None,
        download_job_id: str = "",
        resumed_from: str = "",
    ) -> None:
        self.coordinator = coordinator
        self.service = coordinator.service
        self.pipeline_id = str(pipeline_id)
        self.mode_id = str(mode_id or "")
        self.mode_name = str(mode_name or "")
        self.source_kind = str(source_kind or "")
        self.title = str(title or "")
        self.collection_title = str(collection_title or "")
        self.out_dir = str(out_dir or "")
        self.steps = [dict(step) for step in (steps or [])]
        self.project_ids = [str(pid) for pid in (project_ids or []) if str(pid).strip()]
        self.download_job_id = str(download_job_id or "")
        self.resumed_from = str(resumed_from or "")
        self.groups: list[dict[str, Any]] = []
        self._index: dict[str, dict[str, Any]] = {}
        self.child_job_ids: list[str] = []
        self.waiting_merge = False
        self.pending_merge_id = ""
        self.waiting_reviews: dict[str, dict[str, Any]] = {}
        self.review_contexts: dict[str, dict[str, Any]] = {}
        self.partial_ok = False
        self.canceled = threading.Event()
        self.inherited: dict[str, set[str]] = {}
        # D7-6b：下载复用（reused=True）的项目才按项目粒度跳过已有产物，
        # 同批新下载的项目照常执行。_watch_download 在 add_projects 后填入。
        self.skip_existing_project_ids: set[str] = set()
        self._lock = threading.RLock()
        self._write_lock = threading.Lock()
        self._local = threading.local()
        self._last_push = 0.0
        # 本流水线派出去的后台线程。父任务要等它们全部收尾才判终态，
        # 而协调器的 _threads 是全局的（还混着别的流水线），不能拿来判。
        self.threads: list[threading.Thread] = []
        self._inflight = 0
        self._started = False
        self.finished = False
        self._build_groups()

    # -- 建快照骨架 -------------------------------------------------------

    def _merge_index(self) -> int:
        return next((i for i, step in enumerate(self.steps) if step["module"] == "merge.run"), -1)

    def _pre_steps(self) -> list[dict[str, Any]]:
        index = self._merge_index()
        return self.steps[:index] if index >= 0 else list(self.steps)

    def _post_steps(self) -> list[dict[str, Any]]:
        index = self._merge_index()
        return self.steps[index + 1 :] if index >= 0 else []

    def _wants_collection(self) -> bool:
        return len(self.project_ids) >= 2 and any(
            step["module"] == "summary.collection" for step in self._pre_steps()
        )

    def _build_groups(self) -> None:
        """按项目数 / 步骤形状铺出全部槽，**一开跑就全在快照里**。

        先铺骨架再填状态，是为了让「还没开始的步骤」也出现在折叠栏里——
        只显示已经发生的步骤，用户看不到这条路还剩几步。

        下载发起时项目还不存在，所以这张图必须能被重建：add_projects()
        拿到真实项目后再铺一遍，已经跑过的槽按 step_key 原地接回。
        """
        reused = {str(slot["_key"]): slot for slot in self.slots()}
        self.groups = []
        self._index = {}

        if self.source_kind == "download":
            slot = self._make_slot(
                reused,
                _SHARED_DOWNLOAD_KEY,
                "download.batch",
                "批量下载",
                status="running",
            )
            if self.download_job_id:
                slot["job_id"] = self.download_job_id
                if self.download_job_id not in self.child_job_ids:
                    self.child_job_ids.append(self.download_job_id)
            self._add_group(_SHARED_DOWNLOAD_KEY, "素材获取", "", [slot])

        per_project = [step for step in self._pre_steps() if step["module"] != "summary.collection"]
        step_total = len(per_project)
        for order, project_id in enumerate(self.project_ids, start=1):
            slots = [
                self._make_slot(
                    reused,
                    project_id,
                    str(step["module"]),
                    module_label(str(step["module"])),
                    project_id=project_id,
                    kind=_slot_kind(str(step["module"]), step.get("params")),
                    step_index=index,
                    step_total=step_total,
                )
                for index, step in enumerate(per_project, start=1)
            ]
            label = self.coordinator._project_title(
                project_id, order if len(self.project_ids) >= 2 else 0
            )
            self._add_group(project_id, label, project_id, slots)

        if self._merge_index() >= 0:
            merge_slot = self._make_slot(
                reused,
                _SHARED_MERGE_KEY,
                "merge.run",
                module_label("merge.run"),
                kind="manual_merge",
            )
            self._add_group(_SHARED_MERGE_KEY, "合并片段", "", [merge_slot])
            post_steps = [
                step for step in self._post_steps() if step["module"] != "summary.collection"
            ]
            post_total = len(post_steps)
            merged_slots = [
                self._make_slot(
                    reused,
                    _MERGED_GROUP_KEY,
                    str(step["module"]),
                    module_label(str(step["module"])),
                    kind=_slot_kind(str(step["module"]), step.get("params")),
                    step_index=index,
                    step_total=post_total,
                )
                for index, step in enumerate(post_steps, start=1)
            ]
            if merged_slots:
                self._add_group(_MERGED_GROUP_KEY, "成片处理", "", merged_slots)

        if self._wants_collection():
            # 合集总览真的会派一条 summary.collection 子任务，所以它是 job 槽：
            # 标成 sync 就等于替它宣布「当场完成」，前端也不给重试入口。
            slot = self._make_slot(
                reused,
                _SHARED_COLLECTION_KEY,
                "summary.collection",
                module_label("summary.collection"),
                kind=_slot_kind("summary.collection"),
            )
            self._add_group(_SHARED_COLLECTION_KEY, "合集总览", "", [slot])

    @staticmethod
    def _make_slot(
        reused: dict[str, dict[str, Any]],
        group_key: str,
        module: str,
        label: str,
        *,
        project_id: str = "",
        kind: str = "job",
        status: str = "pending",
        step_index: int = 0,
        step_total: int = 0,
    ) -> dict[str, Any]:
        """重建时优先接回旧槽：重铺骨架不该把已经跑出来的进度抹掉。"""
        key = f"{group_key}|{module}"
        existing = reused.get(key)
        if existing is not None:
            # 序号可能随骨架变化（续跑时分组重铺），旧槽也要跟上。
            existing["step_index"] = int(step_index)
            existing["step_total"] = int(step_total)
            return existing
        return _slot(
            group_key,
            module,
            label,
            project_id=project_id,
            kind=kind,
            status=status,
            step_index=step_index,
            step_total=step_total,
        )

    def _add_group(
        self, group_key: str, title: str, project_id: str, slots: list[dict[str, Any]]
    ) -> None:
        if not slots:
            return
        self.groups.append(
            {
                "group_key": group_key,
                "title": str(title or group_key),
                "project_id": str(project_id or ""),
                "steps": slots,
            }
        )
        for slot in slots:
            self._index[str(slot["_key"])] = slot

    def add_projects(self, project_ids: list[str]) -> None:
        """项目到位之后补齐分组（下载发起时它们还不存在）。"""
        fresh = [
            str(pid)
            for pid in (project_ids or [])
            if str(pid).strip() and str(pid) not in self.project_ids
        ]
        if not fresh:
            return
        with self._lock:
            self.project_ids.extend(fresh)
            self._build_groups()
        self.push(force=True)

    # -- 线程计数 ---------------------------------------------------------

    def add_thread(self, thread: threading.Thread) -> None:
        with self._lock:
            self.threads.append(thread)
            self._inflight += 1
            self._started = True

    def done_thread(self) -> None:
        with self._lock:
            self._inflight = max(0, self._inflight - 1)

    def idle(self) -> bool:
        """所有本流水线线程都收尾了、也不在等人工确认 ⇒ 可以判终态。

        waiting_merge 必须挡住这一条：等合并的那段时间恰好一个线程都没有，
        按线程数判终态会把父卡在用户点确认之前就结掉。
        """
        with self._lock:
            return (
                self._started
                and self._inflight == 0
                and not self.waiting_merge
                and not self.waiting_reviews
                and not self.finished
            )

    def group_key_for(self, project_id: str) -> str:
        """合并产物那组在快照里的键不是 project_id，而是 merged。"""
        with self._lock:
            for group in self.groups:
                if group["group_key"] == _MERGED_GROUP_KEY and group["project_id"] == str(
                    project_id
                ):
                    return _MERGED_GROUP_KEY
        return str(project_id)

    def cancel_slots(self) -> None:
        """整条取消：没跑完的槽一律标 canceled（已成功的保留，别抹掉事实）。"""
        with self._lock:
            for group in self.groups:
                for slot in group["steps"]:
                    if str(slot.get("status")) in (
                        "pending",
                        "queued",
                        "running",
                        "waiting_merge",
                        "waiting_review",
                    ):
                        slot["status"] = "canceled"
                        slot["can_cancel"] = False
                        slot["can_retry"] = False
        self.push(force=True)

    # -- 槽状态 -----------------------------------------------------------

    def find_slot(self, group_key: str, module: str) -> dict[str, Any] | None:
        return self._index.get(f"{group_key}|{module}")

    def begin_step(self, group_key: str, module: str, status: str = "running") -> str:
        """把一个槽推进到 running，并把它设成本线程当前的漏斗目标。

        之后 _wait_job 里的每次轮询都会写回这个槽——子任务号与实时进度
        都从这一个漏斗进来，不必给每个模块方法加返回值。
        """
        slot = self.find_slot(group_key, module)
        if slot is None:
            return ""
        with self._lock:
            slot["status"] = status
            if status == "running":
                slot["progress"] = 0.0
            slot["stage"] = ""
            slot["error_message"] = ""
            slot["can_cancel"] = status in ("running", "queued")
            slot["can_retry"] = False
        self._local.slot = str(slot["_key"])
        self.push(force=status != "running")
        return str(slot["_key"])

    def end_step(self, slot_key: str, status: str, error: str = "") -> None:
        if not slot_key:
            return
        slot = self._index.get(str(slot_key))
        if slot is None:
            return
        with self._lock:
            slot["status"] = str(status)
            if status in ("succeeded", "skipped"):
                slot["progress"] = 1.0
            elif status == "failed":
                slot["error_message"] = str(error or "")
            slot["can_cancel"] = False
            slot["can_retry"] = status == "failed"
        if str(getattr(self._local, "slot", "")) == str(slot_key):
            self._local.slot = ""
        self.push(force=True)

    def mark(self, group_key: str, module: str, **fields: Any) -> None:
        slot = self.find_slot(group_key, module)
        if slot is None:
            return
        with self._lock:
            slot.update(fields)
        self.push(force=True)

    def rebind_job(self, old_job_id: str, new_job: dict[str, Any]) -> str:
        """单步重试：把原槽接到新任务号上，并标记"这一步是单独重试的"。

        返回槽 key；找不到原槽返回空串（那说明这次重试不是本流水线的孩子）。
        """
        target = None
        for slot in self.slots():
            if str(slot.get("job_id") or "") == str(old_job_id):
                target = slot
                break
        if target is None:
            return ""
        new_id_value = str(new_job.get("id") or "")
        with self._lock:
            target["job_id"] = new_id_value
            target["status"] = str(new_job.get("status") or "queued")
            target["progress"] = 0.0
            target["error_message"] = ""
            target["retried_standalone"] = True
            target["can_retry"] = False
            target["can_cancel"] = True
            if new_id_value and new_id_value not in self.child_job_ids:
                self.child_job_ids.append(new_id_value)
        self.push(force=True)
        return str(target["_key"])

    def is_canceled(self) -> bool:
        return self.canceled.is_set()

    def clear_partial(self) -> None:
        """单步重试全部成功之后把「部分完成」抹掉：父卡不该永远挂着一条旧伤。"""
        with self._lock:
            self.partial_ok = False
        self.push(force=True)

    def has_only_waiting_reviews(self) -> bool:
        with self._lock:
            return bool(self.waiting_reviews) and not bool(self.waiting_merge)

    def freeze(self, *, preserve_waiting_review: bool = False) -> None:
        """退出路径：把 run 标成已收尾。

        为什么需要这一手：shutdown() 写完终态之后，还在轮询的线程下一次
        push() 会把 status="running" 再写回去，那张卡就永远停在「进行中」。
        D4 跨重启恢复：当存在待人工挑片项时，允许保留 waiting_reviews /
        review_contexts 供重启后原样恢复。
        """
        with self._lock:
            self.finished = True
            self.waiting_merge = False
            self.pending_merge_id = ""
            if not preserve_waiting_review:
                self.waiting_reviews.clear()
                self.review_contexts.clear()

    def blur(self) -> str:
        """临时摘掉本线程的漏斗目标（下载模型之类不该记到当前步骤上的任务）。"""
        key = self.current_slot()
        self._local.slot = ""
        return key

    def refocus(self, slot_key: str) -> None:
        if slot_key:
            self._local.slot = str(slot_key)

    def attach_job(self, slot_key: str, job_id: str) -> None:
        """子任务号进槽，同时并进 child_job_ids（前端靠它去重折叠）。"""
        slot = self._index.get(str(slot_key))
        if slot is None or not job_id:
            return
        with self._lock:
            slot["job_id"] = str(job_id)
            if str(job_id) not in self.child_job_ids:
                self.child_job_ids.append(str(job_id))

    def note_extra_job(self, job_id: str) -> None:
        """把一个不属于当前槽的任务号并进 child_job_ids（模型下载这类旁路任务）。

        为什么要并进去：取消整条流水线是按 child_job_ids 逐个 cancel 的，
        漏掉谁，谁就会在用户点了取消之后继续在后台跑。
        """
        job_id = str(job_id or "")
        if not job_id:
            return
        with self._lock:
            if job_id not in self.child_job_ids:
                self.child_job_ids.append(job_id)
        self.push()

    def set_download_job(self, job_id: str) -> None:
        """下载发起的流水线复用到已有 run 时，把下载批次号补进快照。

        为什么需要这一手：download_start 先建父卡、再派批次，两者之间隔着一次
        jobs.submit；如果这一轮复用的是同 pipeline_id 的旧 run（重试/重入），
        run.download_job_id 是空的，快照里「批量下载」那一格就没有子任务号，
        前端既画不出进度也给不出取消入口。
        """
        job_id = str(job_id or "")
        if not job_id:
            return
        with self._lock:
            self.download_job_id = job_id
            if job_id not in self.child_job_ids:
                self.child_job_ids.append(job_id)
        slot = self.find_slot(_SHARED_DOWNLOAD_KEY, "download.batch")
        if slot is not None:
            with self._lock:
                slot["job_id"] = job_id
        self.push(force=True)

    def note_child(self, slot_key: str, job: dict[str, Any]) -> None:
        """把子任务此刻的读数写回槽。轮询期间每圈都调，节流交给 push。"""
        slot = self._index.get(str(slot_key))
        if slot is None:
            return
        job_id = str(job.get("id") or "")
        status = str(job.get("status") or "")
        with self._lock:
            if job_id and job_id != slot.get("job_id"):
                slot["job_id"] = job_id
                if job_id not in self.child_job_ids:
                    self.child_job_ids.append(job_id)
            if status and status != slot.get("status"):
                slot["status"] = status
            if status == "succeeded":
                slot["progress"] = 1.0
            elif status in ("running", "queued"):
                slot["progress"] = max(0.0, min(1.0, float(job.get("progress") or 0.0)))
            slot["stage"] = str(job.get("stage") or "")
            if status == "failed":
                slot["error_message"] = str(job.get("error_message") or "")
            slot["can_cancel"] = status in ("running", "queued")
        self.push()

    def current_slot(self) -> str:
        return str(getattr(self._local, "slot", "") or "")

    def inherited_for(self, project_id: str) -> set[str]:
        return self.inherited.get(str(project_id), set())

    def skip_group(self, project_id: str, reason: str) -> None:
        """整组标跳过（续跑时发现这个项目的源已经不在了）。

        用 skipped 而不是 failed：源被删是「这件事现在做不了」，不是「做了但错了」；
        而且 skipped 在等权进度里算满分，父条不会永远停在半路。
        """
        with self._lock:
            for group in self.groups:
                if group["project_id"] != str(project_id):
                    continue
                for slot in group["steps"]:
                    if str(slot.get("status")) in ("pending", "queued", "running"):
                        slot["status"] = "skipped"
                        slot["progress"] = 1.0
                        slot["error_message"] = str(reason)
                        slot["can_cancel"] = False
        self.push(force=True)

    def inherit(self, project_id: str, module: str) -> None:
        """续跑时继承「上次已经成功」的步骤：槽标成功，本次不再执行。

        group_key 不能直接用 project_id：合并产物那一步的槽挂在 merged 组下，
        按 project_id 找会静默找不到，于是「上次已完成」只剩内部集合生效、
        折叠栏里那一格还是 pending。
        """
        self.inherited.setdefault(str(project_id), set()).add(str(module))
        slot = self.find_slot(self.group_key_for(str(project_id)), str(module))
        if slot is not None:
            with self._lock:
                slot["status"] = "succeeded"
                slot["progress"] = 1.0
                slot["stage"] = "上次已完成"

    # -- 合并态 -----------------------------------------------------------

    def enter_waiting_merge(self, pending_id: str) -> None:
        """D6-W1：父卡**保持 running**，只是快照里多一个 waiting_merge。

        为什么不是 failed、也不是新状态：合并要用户点一下才继续，
        它不是失败（还能继续）也不是成功（后面还有步骤）。
        """
        with self._lock:
            self.waiting_merge = True
            self.pending_merge_id = str(pending_id or "")
        self.mark(_SHARED_MERGE_KEY, "merge.run", status="waiting_merge", progress=0.0)

    def leave_waiting_merge(self) -> None:
        with self._lock:
            self.waiting_merge = False
            self.pending_merge_id = ""
        self.push(force=True)

    # -- 挑片确认态 -------------------------------------------------------

    def enter_waiting_review(
        self,
        project_id: str,
        review_item: dict[str, Any],
        review_context: dict[str, Any] | None = None,
    ) -> None:
        with self._lock:
            self.waiting_reviews[str(project_id)] = dict(review_item)
            if review_context is not None:
                rid = str(review_context.get("review_id") or review_item.get("review_id") or "")
                if rid:
                    self.review_contexts[rid] = _serialize_review_context(review_context)
        self._local.slot = ""
        self.mark(
            self.group_key_for(project_id),
            "clip.review",
            status="waiting_review",
            progress=0.0,
            stage="等待人工挑片确认",
            can_cancel=False,
            can_retry=False,
        )

    def leave_waiting_review(
        self,
        project_id: str,
        *,
        status: str = "succeeded",
        stage: str = "",
        review_id: str = "",
    ) -> None:
        with self._lock:
            self.waiting_reviews.pop(str(project_id), None)
            if review_id:
                self.review_contexts.pop(str(review_id), None)
            for rid in [
                key
                for key, ctx in self.review_contexts.items()
                if str(ctx.get("project_id") or "") == str(project_id)
            ]:
                self.review_contexts.pop(rid, None)
            slot = self.find_slot(self.group_key_for(project_id), "clip.review")
            if slot is not None:
                slot["status"] = str(status)
                slot["progress"] = 1.0 if status in ("succeeded", "skipped") else 0.0
                slot["stage"] = str(stage or "")
                slot["can_cancel"] = False
                slot["can_retry"] = False
        self.push(force=True)

    def restore_from_snapshot(self, snapshot: dict[str, Any]) -> None:
        """从落库的 result_json 快照重建内存分组与槽位索引（D4 跨重启恢复）。"""
        raw_groups = snapshot.get("groups")
        with self._lock:
            if isinstance(raw_groups, list) and raw_groups:
                restored_groups: list[dict[str, Any]] = []
                restored_index: dict[str, dict[str, Any]] = {}
                for group in raw_groups:
                    if not isinstance(group, dict):
                        continue
                    group_key = str(group.get("group_key") or "")
                    slots: list[dict[str, Any]] = []
                    for raw_slot in group.get("steps") or []:
                        if not isinstance(raw_slot, dict):
                            continue
                        slot = copy.deepcopy(raw_slot)
                        module = str(slot.get("module") or "")
                        slot["_key"] = f"{group_key}|{module}"
                        slots.append(slot)
                        restored_index[slot["_key"]] = slot
                    restored_groups.append(
                        {
                            "group_key": group_key,
                            "title": str(group.get("title") or group_key),
                            "project_id": str(group.get("project_id") or ""),
                            "steps": slots,
                        }
                    )
                if restored_groups:
                    self.groups = restored_groups
                    self._index = restored_index
            self.child_job_ids = list(
                dict.fromkeys(str(cid) for cid in (snapshot.get("child_job_ids") or []) if str(cid))
            )
            self.partial_ok = bool(snapshot.get("partial_ok"))
            self._started = True

    def skip_steps_after(self, project_id: str, after_module: str, reason: str) -> None:
        target_group = self.group_key_for(project_id)
        with self._lock:
            for group in self.groups:
                if group["group_key"] != target_group:
                    continue
                passed = False
                for slot in group["steps"]:
                    if not passed:
                        if str(slot.get("module") or "") == str(after_module):
                            passed = True
                        continue
                    if str(slot.get("status") or "") in (
                        "pending",
                        "queued",
                        "running",
                        "waiting_review",
                    ):
                        slot["status"] = "skipped"
                        slot["progress"] = 1.0
                        slot["stage"] = str(reason or "")
                        slot["can_cancel"] = False
        self.push(force=True)

    def merged_project(self, project_id: str, title: str = "") -> None:
        """合并产物导入成项目之后，把成片分组挂到真实 project_id 上。"""
        with self._lock:
            for group in self.groups:
                if group["group_key"] == _MERGED_GROUP_KEY:
                    group["project_id"] = str(project_id)
                    if title:
                        group["title"] = str(title)
                    for slot in group["steps"]:
                        slot["project_id"] = str(project_id)
        self.mark(_SHARED_MERGE_KEY, "merge.run", status="succeeded", progress=1.0)

    # -- 快照与推送 -------------------------------------------------------

    def slots(self) -> list[dict[str, Any]]:
        with self._lock:
            return [slot for group in self.groups for slot in group["steps"]]

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            groups = [
                {
                    "group_key": group["group_key"],
                    "title": group["title"],
                    "project_id": group["project_id"],
                    "steps": [
                        {key: value for key, value in slot.items() if key != "_key"}
                        for slot in group["steps"]
                    ],
                }
                for group in self.groups
            ]
            child_job_ids = list(dict.fromkeys(self.child_job_ids))
            waiting_merge = bool(self.waiting_merge)
            pending_merge_id = str(self.pending_merge_id or "")
            waiting_review_items = sorted(
                (dict(item) for item in self.waiting_reviews.values()),
                key=lambda item: str(item.get("created_at") or ""),
            )
            review_contexts = {
                str(rid): _serialize_review_context(ctx)
                for rid, ctx in self.review_contexts.items()
                if str(rid)
            }
            partial_ok = bool(self.partial_ok)
        slots = [slot for group in groups for slot in group["steps"]]
        return {
            "schema_version": _PIPELINE_SCHEMA_VERSION,
            "mode_id": self.mode_id,
            "mode_name": self.mode_name,
            "waiting_merge": waiting_merge,
            "pending_merge_id": pending_merge_id,
            "waiting_review": bool(waiting_review_items),
            "pending_reviews": list(waiting_review_items),
            "review_contexts": review_contexts,
            "partial_ok": partial_ok,
            "summary": _summary_of(slots),
            "child_job_ids": child_job_ids,
            "groups": groups,
        }

    def stage_text(self) -> str:
        with self._lock:
            waiting_merge = bool(self.waiting_merge)
            waiting_review = bool(self.waiting_reviews)
        return _pipeline_stage(
            self.slots(),
            waiting_merge=waiting_merge,
            waiting_review=waiting_review,
            canceled=self.canceled.is_set(),
        )

    def progress(self) -> float:
        return _overall_progress(self.slots())

    def push(self, *, force: bool = False) -> None:
        """写库 + 推 job.updated。节流只压「进行中」的心跳，不压状态跃迁。"""
        with self._write_lock:
            if self.finished:
                return
            now = time.time()
            if not force and now - self._last_push < _PIPELINE_PUSH_SECONDS:
                return
            self._last_push = now
            snapshot = self.snapshot()
            stage = self.stage_text()
            progress = self.progress()
            try:
                self.service.repo.job_update(
                    self.pipeline_id,
                    status="running",
                    stage=stage,
                    progress=progress,
                    result=snapshot,
                )
            except Exception as exc:  # noqa: BLE001 - 写不进去不该打断流水线
                logger.warning("流水线快照写入失败（%s）：%s", self.pipeline_id, _err_text(exc))
                return
        self._emit("job.updated", "running", stage, progress, snapshot)

    def _emit(
        self, event: str, status: str, stage: str, progress: float, snapshot: dict[str, Any]
    ) -> None:
        payload = {
            "id": self.pipeline_id,
            "type": PIPELINE_JOB_TYPE,
            "pipeline_id": self.pipeline_id,
            "status": status,
            "stage": stage,
            "progress": progress,
            "result": snapshot,
        }
        try:
            self.service.events.emit(event, payload)
        except Exception as exc:  # noqa: BLE001
            logger.warning("流水线事件推送失败（%s）：%s", self.pipeline_id, _err_text(exc))

    def finish(
        self, status: str = "auto", *, error_code: str = "", error_message: str = ""
    ) -> None:
        """收尾：判终态、写终值、推 job.finished。

        status="auto" 时终态由快照自己判——**判据只有一条：有没有任何一步成功**。
        有成功步 = 用户拿到了部分产出（PIPELINE_PARTIAL，值得看一眼）；
        一步没成 = 整条白跑（PIPELINE_FAILED）。调用方不该自己算这个，
        否则"取消"与"失败"会按调用点不同而漂移。
        """
        with self._write_lock:
            with self._lock:
                if self.finished:
                    return
                self.finished = True
                self.waiting_merge = False
                self.pending_merge_id = ""
                self.waiting_reviews.clear()
                self.review_contexts.clear()
            snapshot = self.snapshot()
            summary = snapshot["summary"]
            if status == "auto":
                if self.canceled.is_set():
                    status = "canceled"
                elif summary["failed"] or summary["canceled"]:
                    status = "failed"
                else:
                    status = "succeeded"
            if not error_code:
                if status == "succeeded":
                    error_code = ""
                elif status == "canceled":
                    error_code = "CANCELED"
                    error_message = error_message or "已取消"
                elif summary["failed"]:
                    # 判据只有「有没有任何一步真的成功」。只有跳过（比如前置失败导致
                    # 整条链都跳过）不算部分完成——用户什么都没拿到，说「部分完成」
                    # 只会让他去翻一个空文件夹。
                    if summary["succeeded"]:
                        error_code = "PIPELINE_PARTIAL"
                        self.partial_ok = True
                        snapshot["partial_ok"] = True
                        error_message = error_message or (
                            f"部分完成：{summary['succeeded']}/{summary['total']} 步成功，"
                            f"{summary['failed']} 步失败"
                        )
                    else:
                        error_code = "PIPELINE_FAILED"
                        first = next(
                            (slot for slot in self.slots() if str(slot.get("status")) == "failed"),
                            {},
                        )
                        error_message = error_message or str(
                            first.get("error_message") or "流水线失败"
                        )
            progress = 1.0 if status == "succeeded" else _overall_progress(self.slots())
            stage = _pipeline_stage(
                self.slots(), waiting_merge=False, canceled=status == "canceled"
            )
            try:
                self.service.repo.job_update(
                    self.pipeline_id,
                    status=status,
                    stage=stage,
                    progress=progress,
                    result=snapshot,
                    error_code=error_code or None,
                    error_message=error_message or None,
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("流水线终态写入失败（%s）：%s", self.pipeline_id, _err_text(exc))
        try:
            self.service.events.emit(
                "job.finished",
                {
                    "id": self.pipeline_id,
                    "type": PIPELINE_JOB_TYPE,
                    "pipeline_id": self.pipeline_id,
                    "status": status,
                    "stage": stage,
                    "progress": progress,
                    "result": snapshot,
                    "error_code": error_code,
                    "error_message": error_message,
                },
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("流水线收尾事件推送失败（%s）：%s", self.pipeline_id, _err_text(exc))


class PipelineCoordinator:
    """把一条自定义模式跑成真实任务序列。

    每个项目一条后台线程，线程里逐个模块调用 service 现有的公开方法（transcribe_start
    等），再等 JobManager 里的任务到终态。这样取消、重试、进度全部沿用既有语义，
    这里只负责"下一步跑什么"。
    """

    POLL_SECONDS = 0.5
    WAIT_TIMEOUT = 6 * 3600

    def __init__(self, service: Any) -> None:
        self.service = service
        self._lock = threading.RLock()
        self._pending: dict[str, dict[str, Any]] = {}
        self._pending_reviews: dict[str, dict[str, Any]] = {}
        self._threads: list[threading.Thread] = []
        self._collections_done: set[str] = set()
        # 活跃流水线：pipeline_id -> PipelineRunTracker。**只在内存里**：
        # 进程重启后这些父任务由 repo.job_mark_interrupted() 标中断，
        # 想接着跑得走 resume_pipeline（它从库里那份快照重建）。
        self._runs: dict[str, PipelineRunTracker] = {}
        self._closed = False

    # -- 对外入口 ---------------------------------------------------------

    def resolve_steps(self, steps: Any = None, mode_id: str = "") -> list[dict[str, Any]]:
        """给入口层用的只读解析：判断"这一步到底要不要建父任务"。"""
        return self._resolve_steps(steps, mode_id)

    def start_for_projects(
        self,
        project_ids: list[str],
        steps: Any = None,
        mode_id: str = "",
        *,
        collection_title: str = "",
        out_dir: str = "",
        pipeline_id: str = "",
        title: str = "",
        source_kind: str = "local",
        skip_existing: bool = False,
        force_rerun: bool = False,
    ) -> dict[str, Any]:
        """素材已经在项目库里之后调用：按模式把每条项目跑一遍。"""
        items = self._resolve_steps(steps, mode_id)
        ids = [str(pid) for pid in project_ids if str(pid).strip()]
        if not ids:
            return {"started": False, "projects": [], "mode_id": mode_id}
        if not items:
            return {"started": False, "projects": ids, "mode_id": mode_id}
        clean_out_dir = str(out_dir or "").strip()
        run = self._run_or_create(
            pipeline_id,
            mode_id=mode_id,
            source_kind=source_kind,
            title=title or collection_title or self._project_title(ids[0]),
            collection_title=collection_title,
            out_dir=clean_out_dir,
            steps=items,
            project_ids=ids,
            skip_existing=bool(skip_existing),
            force_rerun=bool(force_rerun),
        )
        pid = run.pipeline_id if run is not None else ""
        launch_kwargs: dict[str, Any] = {}
        if skip_existing:
            launch_kwargs["skip_existing"] = True
        if force_rerun:
            launch_kwargs["force_rerun"] = True
        with self.service.jobs.bind_pipeline(pid):
            self._launch(ids, items, mode_id, collection_title, clean_out_dir, **launch_kwargs)
        out: dict[str, Any] = {
            "started": True,
            "projects": ids,
            "mode_id": mode_id,
            "steps": items,
        }
        if pid:
            out["pipeline_id"] = pid
        return out

    def run_for_existing_projects(
        self,
        project_ids: list[str],
        *,
        mode_id: str = "",
        steps: Any = None,
        out_dir: str = "",
        force_rerun: bool = False,
    ) -> dict[str, Any]:
        """素材库已有项目一键套跑（D1 / D6-2A）。"""
        ids = list(
            dict.fromkeys(str(pid).strip() for pid in (project_ids or []) if str(pid).strip())
        )
        if not ids:
            raise WBError("VALIDATION", "请至少选择 1 个项目")
        for pid in ids:
            if not self.service.repo.project_get(pid):
                raise WBError("NOT_FOUND", f"找不到项目：{pid}")
        items = self._resolve_steps(steps, mode_id)
        if not items:
            raise WBError("VALIDATION", "该处理模式没有可执行的后续步骤")
        has_merge = any(step["module"] == "merge.run" for step in items)
        if has_merge and len(ids) < 2:
            raise WBError("VALIDATION", "该处理模式包含「合并片段」，请至少选择 2 个项目")
        started = self.start_for_projects(
            ids,
            items,
            mode_id=mode_id,
            out_dir=out_dir,
            source_kind="library",
            skip_existing=(not bool(force_rerun)),
            force_rerun=bool(force_rerun),
        )
        pipeline_id = str(started.get("pipeline_id") or "")
        job = self.service.jobs.get(pipeline_id) if pipeline_id else None
        out: dict[str, Any] = {
            "pipeline_id": pipeline_id,
            "job": job,
            "count": len(ids),
        }
        if has_merge and pipeline_id:
            run = self.get_run(pipeline_id)
            if run is not None and run.pending_merge_id:
                with self._lock:
                    pending = self._pending.get(run.pending_merge_id)
                if pending is not None:
                    out["pending_merge"] = _public_pending(pending)
        return out

    def _run_or_create(self, pipeline_id: str, **kwargs: Any) -> PipelineRunTracker | None:
        existing = self.get_run(pipeline_id) if pipeline_id else None
        if existing is not None:
            return existing
        return self.create_pipeline(**kwargs)

    def start_for_download(
        self,
        job_id: str,
        steps: Any = None,
        mode_id: str = "",
        *,
        out_dir: str = "",
        pipeline_id: str = "",
        title: str = "",
        collection_title: str = "",
    ) -> dict[str, Any]:
        """下载任务的产物项目在任务成功后才存在，所以先派一条线程盯它。"""
        items = self._resolve_steps(steps, mode_id)
        if not items:
            return {"started": False, "job_id": job_id, "mode_id": mode_id}
        clean_out_dir = str(out_dir or "").strip()
        run = self._run_or_create(
            pipeline_id,
            mode_id=mode_id,
            source_kind="download",
            title=title or collection_title or "下载后处理",
            collection_title=collection_title,
            out_dir=clean_out_dir,
            steps=items,
            download_job_id=str(job_id),
        )
        if run is not None:
            # 复用到已有 run 时 ctor 那份 download_job_id 是空的（重试/重入都会
            # 走到这里）：快照里「批量下载」那一格会缺子任务号，进度和取消都追不到。
            run.set_download_job(str(job_id))
        pid = run.pipeline_id if run is not None else ""
        with self.service.jobs.bind_pipeline(pid):
            thread = self._spawn(self._watch_download, str(job_id), items, mode_id, clean_out_dir)
            thread.name = f"wb-pipeline-download-{job_id}"
        out: dict[str, Any] = {
            "started": True,
            "job_id": job_id,
            "mode_id": mode_id,
            "steps": items,
        }
        if pid:
            out["pipeline_id"] = pid
        return out

    def pending_merges(self) -> dict[str, Any]:
        with self._lock:
            items = [dict(item) for item in self._pending.values()]
        items.sort(key=lambda item: str(item.get("created_at") or ""))
        return {"items": items, "pending": items, "count": len(items)}

    def confirm_merge(
        self,
        pending_id: str = "",
        paths: Any = None,
        mode: str = "",
        title: str = "",
        post_steps: Any = None,
        out_dir: str = "",
    ) -> dict[str, Any]:
        """用户确认待合并片段之后：起合并任务，成功就导入成新项目再跑后续步骤。

        `pending_id` 命中待确认队列时沿用队列里登记的片段与后续步骤；「合并片段」是
        模式第一步时前端还没有队列记录，这时直接用传入的 `paths` / `post_steps` 起一条。
        """
        key = str(pending_id or "").strip()
        with self._lock:
            pending = self._pending.get(key) if key else None
        if key and pending is None:
            raise WBError("NOT_FOUND", "待合并任务不存在，可能已经启动或取消")
        override = validate_steps(post_steps) if post_steps else []
        effective_out_dir = str(out_dir or (pending or {}).get("out_dir") or "").strip()
        if pending is None:
            pending = {
                "id": key or f"pm_{uuid.uuid4().hex[:10]}",
                "title": str(title or "合并视频"),
                "mode": str(mode or "auto"),
                "out_dir": effective_out_dir,
                "segments": [],
                "post_steps": override,
                "mode_id": str(getattr(self.service.cfg.app, "active_task_mode", "") or ""),
                "collection_title": "",
                "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
            }
        else:
            pending = dict(pending)
            pending["out_dir"] = effective_out_dir
            if override:
                pending["post_steps"] = override
        chosen = [str(path) for path in (paths or []) if str(path).strip()]
        if not chosen:
            chosen = [str(seg.get("path") or "") for seg in pending.get("segments") or []]
            chosen = [path for path in chosen if path]
        if len(chosen) < 2:
            raise WBError("VALIDATION", "合并至少需要两段素材")
        merge_mode = str(mode or pending.get("mode") or "auto")
        explicit_title = str(title or "").strip()
        pending_title = str(pending.get("title") or "").strip()
        out_name = explicit_title or (
            pending_title if pending_title not in ("", "合并视频") else ""
        )
        merge_kwargs: dict[str, Any] = {
            "paths": chosen,
            "mode": merge_mode,
            "out_name": out_name,
        }
        if effective_out_dir:
            merge_kwargs["out_dir"] = effective_out_dir
        # 队列项若已绑定流水线，合并任务也必须带同一个 pipeline_id：
        # 否则「全部」视图里会多出一张不属于任何父卡的合并卡片。
        pipeline_id = str(pending.get("pipeline_id") or "")
        if not pipeline_id:
            post = list(pending.get("post_steps") or [])
            run = self.create_pipeline(
                mode_id=str(pending.get("mode_id") or ""),
                source_kind="merge",
                title=str(pending.get("title") or "") or "合并片段",
                collection_title=str(pending.get("collection_title") or ""),
                out_dir=effective_out_dir,
                steps=[{"module": "merge.run", "params": {}}] + post,
            )
            if run is not None:
                pipeline_id = run.pipeline_id
                pending["pipeline_id"] = pipeline_id
                pending.setdefault("segments", [])
                for segment in pending.get("segments") or []:
                    pid = str(segment.get("project_id") or "")
                    if pid:
                        run.project_ids.append(pid)
                run._build_groups()
        with self.service.jobs.bind_pipeline(pipeline_id):
            result = self.service.merge_start(**merge_kwargs)
        job = result.get("job") if isinstance(result, dict) else None
        if not isinstance(job, dict):
            job = result if isinstance(result, dict) else {}
        if key:
            with self._lock:
                self._pending.pop(key, None)
        run = self.get_run(pipeline_id) if pipeline_id else None
        thread = threading.Thread(
            target=self._finish_merge,
            args=(pending, job, out_name),
            name=f"wb-pipeline-merge-{pending['id']}",
            daemon=True,
        )
        self._track(thread)
        if run is not None:
            # 在 start() 之前登记：等待合并这段本来 inflight=0，
            # 中间任何一次 done_thread 都会把父卡提前结掉。
            run.add_thread(thread)
        thread.start()
        self._emit_pending()
        out: dict[str, Any] = {"pending_id": pending_id, "job": job, "started": True}
        if pipeline_id:
            out["pipeline_id"] = pipeline_id
        return out

    def cancel_merge(self, pending_id: str) -> dict[str, Any]:
        with self._lock:
            pending = self._pending.pop(str(pending_id), None)
        if pending is None:
            raise WBError("NOT_FOUND", "待合并任务不存在，可能已经启动或取消")
        pipeline_id = str(pending.get("pipeline_id") or "")
        if pipeline_id:
            # 父卡还在等这次合并。不跟着收尾，它会永远停在「待确认合并」上：
            # 用户取消了合并，界面上那张卡却还在等一个永远不会到来的确认。
            try:
                self.cancel_pipeline(pipeline_id)
            except Exception as exc:  # noqa: BLE001 - 收尾失败不该让取消动作本身失败
                logger.warning("取消待合并所属流水线失败（%s）：%s", pipeline_id, _err_text(exc))
        self._emit_pending()
        result = {"canceled": pending_id}
        result.update(self.pending_merges())
        return result

    def pending_reviews(self) -> dict[str, Any]:
        with self._lock:
            raw = list(self._pending_reviews.values())
        raw.sort(key=lambda item: str(item.get("created_at") or ""))
        items = [_public_review(item) for item in raw]
        return {"items": items, "count": len(items)}

    def confirm_review(
        self, review_id: str, candidate_ids: list[str] | None = None
    ) -> dict[str, Any]:
        rid = str(review_id or "").strip()
        with self._lock:
            existing = self._pending_reviews.get(rid)
        if existing is None:
            raise WBError("NOT_FOUND", "待挑片确认项不存在，可能已处理或取消")
        clean_ids = list(
            dict.fromkeys(str(c).strip() for c in (candidate_ids or []) if str(c).strip())
        )
        if not clean_ids:
            raise WBError("VALIDATION", "请至少选择 1 条切片候选")
        project_id = str(existing.get("project_id") or "")
        valid_ids = {
            str(c.get("id") or "")
            for c in (self.service.repo.candidate_list(project_id) or [])
            if c.get("id")
        }
        if any(cid not in valid_ids for cid in clean_ids):
            raise WBError("VALIDATION", "所选切片候选不存在或不属于当前项目")
        with self._lock:
            entry = self._pending_reviews.pop(rid, None)
        if entry is None:
            raise WBError("NOT_FOUND", "待挑片确认项不存在，可能已处理或取消")
        entry["state"]["selected_candidate_ids"] = clean_ids
        self._emit_pending_reviews()
        pipeline_id = str(entry.get("pipeline_id") or "")
        run = self.get_run(pipeline_id) if pipeline_id else None
        post_steps = list(entry.get("post_steps") or [])
        stage_msg = f"已确认 {len(clean_ids)} 条候选"
        if run is not None:
            if post_steps:
                kwargs: dict[str, Any] = {"initial_state": dict(entry["state"])}
                out_dir = str(entry.get("out_dir") or "").strip()
                if out_dir:
                    kwargs["out_dir"] = out_dir
                if entry.get("skip_existing"):
                    kwargs["skip_existing"] = True
                if entry.get("force_rerun"):
                    kwargs["force_rerun"] = True
                with self.service.jobs.bind_pipeline(pipeline_id):
                    # 先 _spawn（_inflight + 1）再 leave_waiting_review，防止父卡提前 idle() 收尾。
                    self._spawn(
                        self._run_project,
                        project_id,
                        post_steps,
                        str(entry.get("mode_id") or ""),
                        str(entry.get("collection_title") or ""),
                        **kwargs,
                    )
                run.leave_waiting_review(
                    project_id, status="succeeded", stage=stage_msg, review_id=rid
                )
                self._maybe_finish(run)
            else:
                run.leave_waiting_review(
                    project_id, status="succeeded", stage=stage_msg, review_id=rid
                )
                self._maybe_finish(run)
        return {
            "review_id": rid,
            "pipeline_id": pipeline_id,
            "project_id": project_id,
            "selected_count": len(clean_ids),
            "resumed": True,
        }

    def cancel_review(self, review_id: str) -> dict[str, Any]:
        rid = str(review_id or "").strip()
        with self._lock:
            entry = self._pending_reviews.pop(rid, None)
        if entry is None:
            raise WBError("NOT_FOUND", "待挑片确认项不存在，可能已处理或取消")
        pipeline_id = str(entry.get("pipeline_id") or "")
        project_id = str(entry.get("project_id") or "")
        run = self.get_run(pipeline_id) if pipeline_id else None
        if run is not None:
            run.leave_waiting_review(
                project_id, status="skipped", stage="已取消人工挑片", review_id=rid
            )
            run.skip_steps_after(project_id, "clip.review", "人工挑片已取消，后续步骤已跳过")
            self._maybe_finish(run)
        self._emit_pending_reviews()
        return {"canceled": str(review_id), **self.pending_reviews()}

    def restore_waiting_reviews(self) -> int:
        """启动恢复（D4）：把上次退出/重启前停在 waiting_review 的流水线原样重建回内存。

        只扫描 ``type == 'pipeline.run'`` 且 ``status IN ('running', 'queued')``、
        ``result.waiting_review == True`` 的父任务（它们已在 ``job_mark_interrupted()``
        中被豁免）。若某个待挑片项对应的源项目已被删除，则跳过恢复并标 skipped；
        若整条流水线已无任何存活的待挑片项，则当场收尾，绝不永久挂死。
        """
        try:
            rows = self.service.repo.job_list(statuses=["running", "queued"], limit=500)
        except Exception as exc:  # noqa: BLE001 - 启动恢复失败不该阻断服务启动
            logger.warning("扫描待恢复挑片流水线失败：%s", _err_text(exc))
            return 0

        restored_count = 0
        for row in rows or []:
            if str(row.get("type") or "") != PIPELINE_JOB_TYPE:
                continue
            result = row.get("result")
            if not isinstance(result, dict) or result.get("waiting_review") is not True:
                continue
            pipeline_id = str(row.get("id") or "")
            if not pipeline_id:
                continue
            with self._lock:
                if pipeline_id in self._runs:
                    continue

            payload = row.get("payload") if isinstance(row.get("payload"), dict) else {}
            raw_steps = [
                dict(step) for step in (payload.get("steps") or []) if isinstance(step, dict)
            ]
            project_ids = [str(pid) for pid in (payload.get("project_ids") or []) if str(pid)]
            if not project_ids:
                project_ids = [
                    str(g.get("project_id") or "")
                    for g in (result.get("groups") or [])
                    if isinstance(g, dict) and str(g.get("project_id") or "")
                ]
                project_ids = list(dict.fromkeys(project_ids))

            mode_id = str(result.get("mode_id") or payload.get("mode_id") or "")
            mode_name = str(result.get("mode_name") or payload.get("mode_name") or "")
            run = PipelineRunTracker(
                self,
                pipeline_id,
                mode_id=mode_id,
                mode_name=mode_name,
                source_kind=str(payload.get("source_kind") or ""),
                title=str(payload.get("title") or ""),
                collection_title=str(payload.get("collection_title") or ""),
                out_dir=str(payload.get("out_dir") or ""),
                steps=raw_steps,
                project_ids=project_ids,
                download_job_id=str(payload.get("download_job_id") or ""),
                resumed_from=str(payload.get("resumed_from") or ""),
            )
            run.restore_from_snapshot(result)

            # 同批次里若有其它项目在崩溃前仍停留在 running/queued 槽，
            # 它们的子任务已被 job_mark_interrupted 标失败，同步收口槽状态以免永远 running。
            for slot in run.slots():
                if str(slot.get("status") or "") in ("running", "queued"):
                    slot["status"] = "failed"
                    slot["error_message"] = (
                        str(slot.get("error_message") or "") or "上次退出时这个步骤还没跑完"
                    )
                    slot["can_cancel"] = False
                    slot["can_retry"] = bool(slot.get("job_id"))

            raw_contexts = result.get("review_contexts")
            contexts: dict[str, dict[str, Any]] = {}
            if isinstance(raw_contexts, dict) and raw_contexts:
                for rid, ctx in raw_contexts.items():
                    if isinstance(ctx, dict) and str(rid).strip():
                        contexts[str(rid).strip()] = dict(ctx)
            else:
                # 兜底兼容：老快照仅有 pending_reviews 而无 review_contexts 时按 payload 重建。
                review_idx = next(
                    (i for i, s in enumerate(raw_steps) if str(s.get("module")) == "clip.review"),
                    -1,
                )
                fallback_post = raw_steps[review_idx + 1 :] if review_idx >= 0 else []
                for item in result.get("pending_reviews") or []:
                    if not isinstance(item, dict):
                        continue
                    rid = str(item.get("review_id") or "").strip()
                    pid = str(item.get("project_id") or "").strip()
                    if not rid or not pid:
                        continue
                    contexts[rid] = {
                        **dict(item),
                        "pipeline_id": pipeline_id,
                        "post_steps": copy.deepcopy(fallback_post),
                        "state": {
                            "project_id": pid,
                            "has_source": bool(self._source_path(pid)),
                            "has_transcript": bool(self.service.repo.transcript_get(pid)),
                            "has_summary": bool(self.service.repo.summary_latest(pid)),
                            "translated_lang": "",
                            "last_video_path": self._source_path(pid),
                            "out_dir": str(payload.get("out_dir") or ""),
                            "skipped": [],
                            "failed": [],
                            "selected_candidate_ids": [],
                            "generated_highlight_ids": [],
                            "partial_failures": [],
                            "notes": [],
                            "last_chapters_path": "",
                        },
                        "mode_id": mode_id,
                        "mode_name": mode_name,
                        "collection_title": str(payload.get("collection_title") or ""),
                        "out_dir": str(payload.get("out_dir") or ""),
                        "skip_existing": bool(payload.get("skip_existing")),
                        "force_rerun": bool(payload.get("force_rerun")),
                    }

            for rid, ctx in contexts.items():
                pid = str(ctx.get("project_id") or "").strip()
                if not pid:
                    continue
                project = self._project(pid)
                if not project:
                    # 孤儿保护：源项目已删除，标 skipped 避免永久挂死。
                    orphan_reason = "源项目已删除，待挑片任务已关闭"
                    review_slot = run.find_slot(run.group_key_for(pid), "clip.review")
                    if review_slot is not None:
                        review_slot["status"] = "skipped"
                        review_slot["progress"] = 1.0
                        review_slot["stage"] = orphan_reason
                        review_slot["can_cancel"] = False
                        review_slot["can_retry"] = False
                    target_group = run.group_key_for(pid)
                    for group in run.groups:
                        if group["group_key"] != target_group:
                            continue
                        passed = False
                        for slot in group["steps"]:
                            if not passed:
                                if str(slot.get("module") or "") == "clip.review":
                                    passed = True
                                continue
                            if str(slot.get("status") or "") in (
                                "pending",
                                "queued",
                                "running",
                                "waiting_review",
                            ):
                                slot["status"] = "skipped"
                                slot["progress"] = 1.0
                                slot["stage"] = orphan_reason
                                slot["can_cancel"] = False
                    continue

                post_steps = [
                    {
                        "module": str(s.get("module") or ""),
                        "params": copy.deepcopy(dict(s.get("params") or {})),
                    }
                    for s in (ctx.get("post_steps") or [])
                    if isinstance(s, dict) and str(s.get("module") or "").strip()
                ]
                live_candidates = list(self.service.repo.candidate_list(pid) or [])
                live_title = str(project.get("title") or ctx.get("project_title") or pid)
                details = _build_remaining_step_details(post_steps)
                entry: dict[str, Any] = {
                    "review_id": rid,
                    "pipeline_id": pipeline_id,
                    "project_id": pid,
                    "project_title": live_title,
                    "candidate_count": len(live_candidates),
                    "remaining_steps": [str(s["module"]) for s in post_steps],
                    "remaining_labels": [module_label(str(s["module"])) for s in post_steps],
                    "remaining_step_details": details,
                    "mode_id": str(ctx.get("mode_id") or mode_id),
                    "mode_name": str(ctx.get("mode_name") or mode_name),
                    "created_at": str(ctx.get("created_at") or ""),
                    "post_steps": post_steps,
                    "state": copy.deepcopy(
                        ctx.get("state") if isinstance(ctx.get("state"), dict) else {}
                    ),
                    "collection_title": str(
                        ctx.get("collection_title") or payload.get("collection_title") or ""
                    ),
                    "out_dir": str(ctx.get("out_dir") or payload.get("out_dir") or "").strip(),
                    "skip_existing": bool(ctx.get("skip_existing")),
                    "force_rerun": bool(ctx.get("force_rerun")),
                }
                pub = _public_review(entry)
                with self._lock:
                    self._pending_reviews[rid] = entry
                run.waiting_reviews[pid] = pub
                run.review_contexts[rid] = _serialize_review_context(entry)
                restored_count += 1

            if run.waiting_reviews:
                with self._lock:
                    self._runs[pipeline_id] = run
                run.push(force=True)
            else:
                # 所有待挑片项目均已删除：当场收尾，不留僵尸 running 父卡。
                run.finish()

        if restored_count:
            self._emit_pending_reviews()
        return restored_count

    # -- 步骤解析 ---------------------------------------------------------

    def _resolve_steps(self, steps: Any, mode_id: str) -> list[dict[str, Any]]:
        if steps:
            return validate_steps(steps)
        wanted = str(mode_id or getattr(self.service.cfg.app, "active_task_mode", "") or "").strip()
        if not wanted:
            wanted = DEFAULT_TASK_MODE_ID
        for mode in all_modes(getattr(self.service.cfg.app, "task_modes", [])):
            if mode["id"] == wanted:
                return validate_steps(mode.get("steps") or [])
        # 配置里存着一个已经不存在的模式：回默认，不在这里抛错，否则下载会整条失败。
        fallback = builtin_mode(DEFAULT_TASK_MODE_ID) or BUILTIN_TASK_MODES[0]
        return validate_steps(fallback.get("steps") or [])

    # -- 线程管理 ---------------------------------------------------------

    def _track(self, thread: threading.Thread) -> None:
        with self._lock:
            self._threads = [item for item in self._threads if item.is_alive()]
            self._threads.append(thread)

    def _spawn(self, target: Any, *args: Any, **kwargs: Any) -> threading.Thread:
        """派一条后台线程，并让它继承当前流水线的绑定。

        为什么要把绑定传下去：_run_batch 会给每个项目再起一条线程，
        那些线程里调 service 方法时若没有绑定，它们提交的子任务就全逃出父卡。

        binding 是 threading.local，**不会**跟着线程走，所以必须在 _wrapped 里
        重新 bind 一次；只在父线程 bind 等于什么都没做（这是返修前真实存在的
        缺陷：子任务的 payload 里没有 pipeline_id，折叠栏里一条都折不进去）。
        """
        run = self._current_run()
        pipeline_id = run.pipeline_id if run is not None else ""

        def _wrapped() -> None:
            try:
                if pipeline_id:
                    with self.service.jobs.bind_pipeline(pipeline_id):
                        target(*args, **kwargs)
                else:
                    target(*args, **kwargs)
            finally:
                if run is not None:
                    run.done_thread()
                    self._maybe_finish(run)

        thread = threading.Thread(target=_wrapped, daemon=True)
        with self._lock:
            self._threads = [item for item in self._threads if item.is_alive()]
            self._threads.append(thread)
        if run is not None:
            run.add_thread(thread)
        thread.start()
        return thread

    def _current_pipeline(self) -> str:
        try:
            return str(self.service.jobs.current_pipeline() or "")
        except Exception:  # noqa: BLE001 - 绑定是锦上添花，读不到就当没绑
            return ""

    def _current_run(self) -> PipelineRunTracker | None:
        pipeline_id = self._current_pipeline()
        if not pipeline_id:
            return None
        with self._lock:
            return self._runs.get(pipeline_id)

    def _maybe_finish(self, run: PipelineRunTracker) -> None:
        if not run.idle():
            return
        with self._lock:
            self._runs.pop(run.pipeline_id, None)
        run.finish()
        self._toast(_run_toast(run), "info" if run.partial_ok is False else "warning")

    # -- 父任务生命周期 ---------------------------------------------------

    def _pipeline_mode_name(self, mode_id: str, steps: list[dict[str, Any]]) -> str:
        wanted = str(mode_id or "").strip()
        for mode in all_modes(getattr(self.service.cfg.app, "task_modes", [])):
            if wanted and mode["id"] == wanted:
                return str(mode.get("name") or "")
        if not wanted:
            active = str(getattr(self.service.cfg.app, "active_task_mode", "") or "").strip()
            for mode in all_modes(getattr(self.service.cfg.app, "task_modes", [])):
                if mode["id"] == active:
                    return str(mode.get("name") or "")
        if steps:
            return f"{len(steps)} 步自定义流程"
        return ""

    def create_pipeline(
        self,
        *,
        mode_id: str = "",
        source_kind: str = "",
        title: str = "",
        collection_title: str = "",
        out_dir: str = "",
        steps: Any = None,
        project_ids: list[str] | None = None,
        download_job_id: str = "",
        resumed_from: str = "",
        mode_name: str = "",
        skip_existing: bool = False,
        force_rerun: bool = False,
    ) -> PipelineRunTracker | None:
        """先落库父任务，**再**派子任务。顺序反了会先闪一张孤立的子卡（D 组红线 2）。

        步骤为空（download_only）时返回 None：那种模式下没有流水线可谈，
        凭空建一张「自动化」卡反而让人以为后台还在干活。
        """
        items = list(steps or [])
        if not items:
            return None
        pipeline_id = new_id("job")
        name = str(mode_name or "") or self._pipeline_mode_name(mode_id, items)
        payload = {
            "mode_id": str(mode_id or ""),
            "mode_name": name,
            "source_kind": str(source_kind or ""),
            "title": str(title or ""),
            "collection_title": str(collection_title or ""),
            "out_dir": str(out_dir or ""),
            "steps": [
                {"module": str(s["module"]), "params": dict(s.get("params") or {})} for s in items
            ],
            "download_job_id": str(download_job_id or ""),
            "project_ids": [str(pid) for pid in (project_ids or []) if str(pid).strip()],
            "resumed_from": str(resumed_from or ""),
            "skip_existing": bool(skip_existing),
            "force_rerun": bool(force_rerun),
        }
        run = PipelineRunTracker(
            self,
            pipeline_id,
            mode_id=str(mode_id or ""),
            mode_name=name,
            source_kind=str(source_kind or ""),
            title=str(title or ""),
            collection_title=str(collection_title or ""),
            out_dir=str(out_dir or ""),
            steps=items,
            project_ids=list(project_ids or []),
            download_job_id=str(download_job_id or ""),
            resumed_from=str(resumed_from or ""),
        )
        try:
            job = self.service.repo.job_create(pipeline_id, PIPELINE_JOB_TYPE, None, payload)
        except Exception as exc:  # noqa: BLE001
            logger.warning("流水线父任务写入失败：%s", _err_text(exc))
            return None
        try:
            self.service.repo.job_update(
                pipeline_id,
                status="running",
                progress=0.0,
                stage=run.stage_text(),
                result=run.snapshot(),
            )
            job = self.service.repo.job_get(pipeline_id) or job
        except Exception as exc:  # noqa: BLE001
            logger.warning("流水线父任务状态写入失败：%s", _err_text(exc))
        with self._lock:
            self._runs[pipeline_id] = run
        try:
            self.service.events.emit_now("job.created", {"job": job})
        except Exception as exc:  # noqa: BLE001
            logger.warning("流水线父任务事件推送失败：%s", _err_text(exc))
        return run

    def get_run(self, pipeline_id: str) -> PipelineRunTracker | None:
        with self._lock:
            return self._runs.get(str(pipeline_id))

    def cancel_pipeline(self, pipeline_id: str) -> dict[str, Any]:
        """整条取消：先置旗、再撤待合并、再杀子任务、最后结父卡。

        顺序有意义：先置旗，正在轮询的线程下一圈就会自己停手，
        不会被下面那次 jobs.cancel 重新拉起来。
        """
        job = self.service.jobs.get(pipeline_id)
        if str(job.get("status") or "") in ("succeeded", "failed", "canceled"):
            return job  # 已终结：幂等返回
        run = self.get_run(pipeline_id)
        if run is not None:
            run.canceled.set()
            pending_id = str(run.pending_merge_id or "")
            if pending_id:
                with self._lock:
                    self._pending.pop(pending_id, None)
                self._emit_pending()
            reviews_removed = False
            with self._lock:
                stale_review_ids = [
                    rid
                    for rid, item in self._pending_reviews.items()
                    if str(item.get("pipeline_id") or "") == str(pipeline_id)
                ]
                for rid in stale_review_ids:
                    self._pending_reviews.pop(rid, None)
                reviews_removed = bool(stale_review_ids)
            if reviews_removed:
                self._emit_pending_reviews()
            snapshot = run.snapshot()
            child_ids = list(snapshot.get("child_job_ids") or [])
            for child_id in child_ids:
                try:
                    child = self.service.jobs.get(child_id)
                except Exception:  # noqa: BLE001 - 子任务可能已被清理
                    continue
                if str(child.get("status") or "") in ("queued", "running"):
                    try:
                        self.service.jobs.cancel(child_id)
                    except Exception as exc:  # noqa: BLE001
                        logger.warning("取消子任务失败（%s）：%s", child_id, _err_text(exc))
            run.cancel_slots()
            with self._lock:
                self._runs.pop(pipeline_id, None)
            run.finish("canceled")
            return self.service.jobs.get(pipeline_id)
        # 进程重启过、内存里没有这条流水线：至少把库里那行结掉，别让它永远 running。
        self.service.repo.job_update(
            pipeline_id,
            status="canceled",
            stage="已取消",
            error_code="CANCELED",
            error_message="已取消",
        )
        return self.service.jobs.get(pipeline_id)

    def _project_alive(self, project_id: str) -> bool:
        """D12 的「有效」口径：项目记录在，且源视频文件还在盘上。"""
        project = self._project(project_id)
        if not project:
            return False
        return bool(self._source_path(project_id))

    @staticmethod
    def _succeeded_steps(groups: list[dict[str, Any]]) -> dict[str, set[str]]:
        """从旧快照里读出「哪些项目的哪些步已经成功过」。

        只认 status=="succeeded"：skipped 的步没有产物，failed 的更没有。
        共享组（下载/合并/总览）不算任何项目的步骤。
        """
        done: dict[str, set[str]] = {}
        shared = {_SHARED_DOWNLOAD_KEY, _SHARED_MERGE_KEY, _SHARED_COLLECTION_KEY}
        for group in groups:
            if str(group.get("group_key") or "") in shared:
                continue
            project_id = str(group.get("project_id") or "")
            if not project_id:
                continue
            for slot in group.get("steps") or []:
                if str(slot.get("status") or "") != "succeeded":
                    continue
                module = str(slot.get("module") or "")
                if module:
                    done.setdefault(project_id, set()).add(module)
        return done

    def _merge_state(self, groups: list[dict[str, Any]]) -> tuple[str, str, bool]:
        """旧快照里那次合并到底成没成。

        判据是「成片分组已经挂上真实项目号」——那是 merged_project() 在导入成功
        之后才做的事。只看 merge.run 槽的 status 不够：槽标 succeeded 之后还可能
        在导入那一步失败。
        """
        for group in groups:
            if str(group.get("group_key") or "") != _MERGED_GROUP_KEY:
                continue
            merged_id = str(group.get("project_id") or "")
            if not merged_id:
                return "", "", False
            if not self._project_alive(merged_id):
                return "", "", False
            return merged_id, str(group.get("title") or ""), True
        return "", "", False

    def _step_artifact_ok(self, project_id: str, module: str) -> bool:
        """这一步「上次成功」的产物此刻还在不在。

        为什么要现查：库里那条 succeeded 只是历史，用户完全可能删了字幕、
        删了总结、删了导出的成片。继承一个空壳，下游会读空输入然后失败，
        现场看起来像「续跑把好好的东西跑坏了」。
        没有便宜探针的模块（publish.note 这类）按记录继承。
        """
        try:
            if module == "media.proxy":
                res = self.service.media_proxy_status(project_id)
                return str((res or {}).get("status") or "") == "ready"
            if module == "transcribe":
                return bool(self.service.repo.transcript_get(project_id))
            if module == "summary.run":
                return bool(self.service.repo.summary_latest(project_id))
            if module == "clip.focus":
                res = self.service.clip_focus(project_id)
                return bool((res or {}).get("focus"))
            if module == "clip.analyze":
                return bool(self.service.repo.candidate_list(project_id))
            if module == "video.export":
                for asset in self.service.repo.asset_list(project_id):
                    if str(asset.get("kind") or "") != "export":
                        continue
                    path = str(asset.get("path") or "")
                    if path and Path(path).is_file():
                        return True
                return False
        except Exception:  # noqa: BLE001 - 探针坏了就当产物不在，宁可重跑
            return False
        return True

    def resume_pipeline(self, pipeline_id: str) -> dict[str, Any]:
        """断点续跑（D12）：保留原卡不动，另起一条新父任务接着跑。

        为什么不复活原卡：原卡里那条失败记录本身就是信号（同一素材反复失败
        说明素材有问题），覆盖掉就看不到它了。
        """
        old = self.service.jobs.get(pipeline_id)
        status = str(old.get("status") or "")
        if status in ("queued", "running"):
            raise WBError("CONFLICT", "流水线正在进行中，不能续跑")
        payload = old.get("payload") if isinstance(old.get("payload"), dict) else {}
        steps = [dict(step) for step in (payload.get("steps") or []) if isinstance(step, dict)]
        if not steps:
            raise WBError("CONFLICT", "这条流水线没有可续跑的步骤")
        result = old.get("result") if isinstance(old.get("result"), dict) else {}
        groups = [g for g in (result.get("groups") or []) if isinstance(g, dict)]
        project_ids = [str(pid) for pid in (payload.get("project_ids") or []) if str(pid)]
        if not project_ids:
            # 下载发起的流水线 payload.project_ids 天生是空的（下载成功之后项目
            # 才存在），真实项目号只活在快照的分组里。不从这里补，续跑会一律
            # 判「全部失效」，用户永远续不上一条下载流水线。
            project_ids = [
                str(group.get("project_id") or "")
                for group in groups
                if str(group.get("group_key") or "") not in (_MERGED_GROUP_KEY,)
            ]
            project_ids = [pid for pid in dict.fromkeys(project_ids) if pid]
        merged_id, merged_title, merge_ok = self._merge_state(groups)
        merge_index = next((i for i, step in enumerate(steps) if step["module"] == "merge.run"), -1)
        post_steps = steps[merge_index + 1 :] if merge_index >= 0 else []
        can_resume_merged = bool(merge_ok and merged_id and post_steps)
        has_merged_group_pid = any(
            str(group.get("group_key") or "") == _MERGED_GROUP_KEY
            and str(group.get("project_id") or "").strip()
            for group in groups
        )
        if not project_ids and not can_resume_merged:
            if merge_ok and merged_id and not post_steps:
                raise WBError("CONFLICT", "这条流水线没有可续跑的步骤")
            if str(payload.get("source_kind") or "") == "download":
                # 下载那一格没成功过，所以连项目都没有：这不是「素材被删」，
                # 报 NOT_FOUND 会把人引去素材库找一个根本不存在的项目。
                raise WBError(
                    "CONFLICT",
                    "这次下载还没产出项目，无法续跑；请重新发起下载",
                )
            if str(payload.get("source_kind") or "") == "merge" and not has_merged_group_pid:
                # 直接从本地片段合并发起的流水线在合并完成前没有项目号；
                # 合并失败或中断于合并阶段时同样没有可续跑的项目，给清晰提示。
                raise WBError(
                    "CONFLICT",
                    "这次合并还没产出成片项目，无法续跑；请重新发起合并",
                )
            raise WBError("NOT_FOUND", "项目或源视频已删除，无法续跑")
        alive = [pid for pid in project_ids if self._project_alive(pid)]
        if not alive and not can_resume_merged:
            # D12 上半：单项目、或全部失效 —— 什么都不建，连 job.created 都不发。
            # 发了会先闪一张永远跑不起来的卡，用户还得自己删。
            raise WBError("NOT_FOUND", "项目或源视频已删除，无法续跑")
        dead = [pid for pid in project_ids if pid not in alive]
        done = self._succeeded_steps(groups)
        skip_existing_value = bool(payload.get("skip_existing"))
        force_rerun_value = bool(payload.get("force_rerun"))
        run = self.create_pipeline(
            mode_id=str(payload.get("mode_id") or ""),
            mode_name=str(payload.get("mode_name") or ""),
            source_kind="resume",
            title=str(payload.get("title") or ""),
            collection_title=str(payload.get("collection_title") or ""),
            out_dir=str(payload.get("out_dir") or ""),
            steps=steps,
            # 失效项目也要进 project_ids：骨架得为它们铺出分组，
            # 否则 skip_group 找不到槽，「已删」这件事在折叠栏里没有落点。
            project_ids=project_ids,
            resumed_from=str(pipeline_id),
            skip_existing=skip_existing_value,
            force_rerun=force_rerun_value,
        )
        if run is None:
            raise WBError("CONFLICT", "续跑没能建立父任务")
        self.service.repo.job_update(run.pipeline_id, attempts=int(old.get("attempts") or 0) + 1)
        # D12 下半：失效项目只跳过自己那几组，其余照常跑。
        for pid in dead:
            run.skip_group(pid, "项目或源视频已删除")
        if merge_ok and merged_id:
            # 成片项目已经存在：先把成片那一组挂到真实项目上，再继承它已完成的步骤。
            run.merged_project(merged_id, merged_title)
        inherited: list[dict[str, Any]] = []
        for pid, modules in done.items():
            for module in sorted(modules):
                # 只继承**产物真的还在**的步骤。库里那条成功记录可能是上一轮
                # 留下的，而字幕/总结/成片文件早被用户删了 —— 继承一个空壳，
                # 下游会读空字幕然后失败，现场看起来像「续跑坏了」。
                if not self._step_artifact_ok(pid, module):
                    continue
                run.inherit(pid, module)
                inherited.append({"project_id": pid, "module": module})
        mode_id_value = str(payload.get("mode_id") or "")
        collection_value = str(payload.get("collection_title") or "")
        out_dir_value = str(payload.get("out_dir") or "")
        with self.service.jobs.bind_pipeline(run.pipeline_id):
            if can_resume_merged:
                # 合并已经成过了：别再把用户丢回「待确认合并」那一页让他点第二次。
                # 直接从成片项目的下一个未完成步接着跑。
                kwargs: dict[str, Any] = {}
                if out_dir_value:
                    kwargs["out_dir"] = out_dir_value
                if skip_existing_value:
                    kwargs["skip_existing"] = True
                if force_rerun_value:
                    kwargs["force_rerun"] = True
                self._spawn(
                    self._run_project,
                    merged_id,
                    post_steps,
                    mode_id_value,
                    collection_value,
                    **kwargs,
                )
            else:
                launch_kwargs: dict[str, Any] = {}
                if skip_existing_value:
                    launch_kwargs["skip_existing"] = True
                if force_rerun_value:
                    launch_kwargs["force_rerun"] = True
                self._launch(
                    alive, steps, mode_id_value, collection_value, out_dir_value, **launch_kwargs
                )
        resumed_projects = alive if alive else ([merged_id] if can_resume_merged else [])
        return {
            "pipeline_id": run.pipeline_id,
            "resumed_from": str(pipeline_id),
            "projects": resumed_projects,
            "skipped": dead,
            "inherited": inherited,
        }

    def attach_retried_child(
        self, pipeline_id: str, old_job_id: str, new_job: dict[str, Any]
    ) -> None:
        """单步重试回挂：新任务号接回原槽，**不自动续跑下游**。

        为什么不自动续跑：用户点的是"重试这一步"，不是"从头再跑一遍"。
        自动往下跑会让一次误点变成一次意外重跑（还可能是几小时的转录）。

        父卡已经终结（内存里没有 run）时不能直接返回：用户看到的是「重试成功」
        却在新任务跑完之后，父卡里那一格还挂着旧任务号和旧错误——回挂这件事
        必须落到库里，哪怕只能改快照。
        """
        run = self.get_run(pipeline_id)
        new_id_value = str(new_job.get("id") or "")
        if run is None:
            if self._attach_retried_child_row(pipeline_id, old_job_id, new_job):
                self._watch_retried_child_row(pipeline_id, old_job_id, new_id_value)
            return
        slot_key = run.rebind_job(old_job_id, new_job)
        if not slot_key:
            return

        def _watch() -> None:
            try:
                while True:
                    if run.is_canceled():
                        return
                    try:
                        current = self.service.jobs.get(new_id_value)
                    except Exception:  # noqa: BLE001
                        return
                    run.note_child(slot_key, current)
                    if str(current.get("status") or "") in ("succeeded", "failed", "canceled"):
                        break
                    time.sleep(self.POLL_SECONDS)
            finally:
                run.done_thread()
                if run.idle():
                    if all(
                        str(slot.get("status")) in ("succeeded", "skipped") for slot in run.slots()
                    ):
                        run.clear_partial()
                    with self._lock:
                        self._runs.pop(run.pipeline_id, None)
                    run.finish()

        thread = threading.Thread(
            target=_watch, name=f"wb-pipeline-retry-{new_id_value}", daemon=True
        )
        with self._lock:
            self._threads = [item for item in self._threads if item.is_alive()]
            self._threads.append(thread)
        run.add_thread(thread)
        thread.start()

    def _attach_retried_child_row(
        self, pipeline_id: str, old_job_id: str, new_job: dict[str, Any]
    ) -> bool:
        """父卡已终结时的回挂：只改库里的快照，不复活 run。

        为什么不复活：父卡已经是终态，把它拉回 running 等于抹掉那条失败记录
        （同一素材反复失败本身就是信号）。用户要的是「这一格接上新任务」，
        不是「整条流水线重新开始跑」。
        """
        try:
            row = self.service.repo.job_get(pipeline_id)
        except Exception:  # noqa: BLE001
            return False
        if not row:
            return False
        result = row.get("result") if isinstance(row.get("result"), dict) else {}
        groups = result.get("groups")
        if not isinstance(groups, list):
            return False
        new_id_value = str(new_job.get("id") or "")
        hit = False
        for group in groups:
            if not isinstance(group, dict):
                continue
            for slot in group.get("steps") or []:
                if str(slot.get("job_id") or "") != str(old_job_id):
                    continue
                slot["job_id"] = new_id_value
                slot["status"] = "running"
                slot["progress"] = 0.0
                slot["stage"] = ""
                slot["error_message"] = ""
                slot["can_retry"] = False
                slot["can_cancel"] = True
                slot["retried_standalone"] = True
                hit = True
        if not hit:
            return False
        children = [str(item) for item in (result.get("child_job_ids") or [])]
        children = [new_id_value if item == str(old_job_id) else item for item in children]
        if new_id_value not in children:
            children.append(new_id_value)
        result["child_job_ids"] = list(dict.fromkeys(children))
        self._recount_snapshot(result)
        try:
            self.service.repo.job_update(pipeline_id, result=result)
        except Exception as exc:  # noqa: BLE001
            logger.warning("重试回挂写库失败（%s）：%s", pipeline_id, _err_text(exc))
            return False
        try:
            self.service.events.emit_now(
                "job.updated",
                {
                    "id": pipeline_id,
                    "status": str(row.get("status") or ""),
                    "stage": str(row.get("stage") or ""),
                    "progress": row.get("progress") or 0.0,
                    "result": result,
                },
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("重试回挂事件推送失败（%s）：%s", pipeline_id, _err_text(exc))
        return True

    @staticmethod
    def _recount_snapshot(result: dict[str, Any]) -> None:
        """重算快照里的 summary：槽状态被改过之后，计数不能留着旧的。"""
        slots: list[dict[str, Any]] = []
        for group in result.get("groups") or []:
            if isinstance(group, dict):
                slots.extend(slot for slot in (group.get("steps") or []) if isinstance(slot, dict))
        result["summary"] = _summary_of(slots)

    def _watch_retried_child_row(self, pipeline_id: str, old_job_id: str, new_job_id: str) -> None:
        """父卡已终结：后台跟到新任务终态，每圈把读数写回库里那格。

        这一路**不受父卡 finished 阻挡**——父卡终态是历史，重试是现在。
        也不自动续跑下游：用户点的是「重试这一步」。
        """

        def _watch() -> None:
            try:
                while True:
                    try:
                        current = self.service.jobs.get(new_job_id)
                    except Exception:  # noqa: BLE001
                        return
                    status = str(current.get("status") or "")
                    self._patch_retried_row(pipeline_id, new_job_id, current)
                    if status in ("succeeded", "failed", "canceled"):
                        if status == "succeeded":
                            self._clear_partial_row(pipeline_id)
                        return
                    time.sleep(self.POLL_SECONDS)
            except Exception as exc:  # noqa: BLE001 - 后台线程不能把异常抛给空气
                logger.warning("重试回挂跟踪失败（%s）：%s", pipeline_id, _err_text(exc))

        thread = threading.Thread(
            target=_watch, name=f"wb-pipeline-retry-{new_job_id}", daemon=True
        )
        with self._lock:
            self._threads = [item for item in self._threads if item.is_alive()]
            self._threads.append(thread)
        thread.start()

    def _patch_retried_row(self, pipeline_id: str, new_job_id: str, child: dict[str, Any]) -> None:
        try:
            row = self.service.repo.job_get(pipeline_id)
        except Exception:  # noqa: BLE001
            return
        result = row.get("result") if isinstance(row.get("result"), dict) else {}
        groups = result.get("groups")
        if not isinstance(groups, list):
            return
        status = str(child.get("status") or "")
        for group in groups:
            if not isinstance(group, dict):
                continue
            for slot in group.get("steps") or []:
                if str(slot.get("job_id") or "") != str(new_job_id):
                    continue
                if status:
                    slot["status"] = status
                if status == "succeeded":
                    slot["progress"] = 1.0
                elif status in ("running", "queued"):
                    slot["progress"] = max(0.0, min(1.0, float(child.get("progress") or 0.0)))
                slot["stage"] = str(child.get("stage") or "")
                if status == "failed":
                    slot["error_message"] = str(child.get("error_message") or "")
                slot["can_cancel"] = status in ("running", "queued")
        self._recount_snapshot(result)
        try:
            self.service.repo.job_update(pipeline_id, result=result)
            self.service.events.emit("job.updated", {"id": pipeline_id, "result": result})
        except Exception as exc:  # noqa: BLE001
            logger.warning("重试回挂进度写入失败（%s）：%s", pipeline_id, _err_text(exc))

    def _clear_partial_row(self, pipeline_id: str) -> None:
        """全部步骤都成功/跳过了：把「部分完成」那道旧伤从库里抹掉。

        只对原本是 PIPELINE_PARTIAL 的卡生效——一条真的失败过的流水线
        不该因为一次单步重试就变成「成功」。
        """
        try:
            row = self.service.repo.job_get(pipeline_id)
        except Exception:  # noqa: BLE001
            return
        if str(row.get("error_code") or "") != "PIPELINE_PARTIAL":
            return
        result = row.get("result") if isinstance(row.get("result"), dict) else {}
        slots = [
            slot
            for group in (result.get("groups") or [])
            if isinstance(group, dict)
            for slot in (group.get("steps") or [])
            if isinstance(slot, dict)
        ]
        if not slots or any(
            str(slot.get("status")) not in ("succeeded", "skipped") for slot in slots
        ):
            return
        result["partial_ok"] = False
        self._recount_snapshot(result)
        try:
            self.service.repo.job_update(
                pipeline_id,
                status="succeeded",
                progress=1.0,
                result=result,
                error_code="",
                error_message="",
            )
            self.service.events.emit_now(
                "job.finished",
                {
                    "id": pipeline_id,
                    "status": "succeeded",
                    "stage": "已完成",
                    "progress": 1.0,
                    "result": result,
                },
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("清除部分完成状态失败（%s）：%s", pipeline_id, _err_text(exc))

    def shutdown(self) -> None:
        """退出：让所有流水线停手。**不 join** —— 退出路径上不该等几小时的转录。

        D4 跨重启恢复：处于人工挑片挂起态（``waiting_reviews`` 非空且不在等合并）的
        流水线在库中保留 ``status="running"`` 与 ``waiting_review=True``（含
        ``review_contexts``），供下次启动由 ``restore_waiting_reviews()`` 原样恢复；
        其余运行中流水线照旧标 ``canceled``。
        """
        with self._lock:
            self._closed = True
            runs = list(self._runs.values())
            self._runs = {}
            self._pending = {}
            self._pending_reviews = {}
        for run in runs:
            run.canceled.set()
            preserve_review = run.has_only_waiting_reviews()
            if preserve_review:
                run.freeze(preserve_waiting_review=True)
                try:
                    self.service.repo.job_update(
                        run.pipeline_id,
                        status="running",
                        stage=run.stage_text(),
                        progress=run.progress(),
                        result=run.snapshot(),
                    )
                except Exception:  # noqa: BLE001 - 关库竞态里写不进去时库里已有上一份 waiting_review 快照
                    pass
                continue
            # 先冻住 run：还在轮询的线程下一圈 push() 会把 status="running"
            # 再写回去，那张卡就永远停在「进行中」。freeze 顺手把
            # waiting_merge 也清掉——程序都退出了，没有「等人确认合并」这回事。
            run.freeze()
            try:
                self.service.repo.job_update(
                    run.pipeline_id,
                    status="canceled",
                    stage="已取消（程序退出）",
                    error_code="CANCELED",
                    error_message="程序退出，流水线已中止",
                    result=run.snapshot(),
                )
            except Exception:  # noqa: BLE001 - 关库竞态里写不进去是正常的
                pass

    def _watch_download(
        self, job_id: str, steps: list[dict[str, Any]], mode_id: str, out_dir: str = ""
    ) -> None:
        """盯住下载批次，把它当成流水线真正的第一步（download.batch 槽）。

        为什么必须走 begin_step/_wait_job/end_step 这一套：以前这里是自己 sleep
        轮询 + 手工 mark，于是「下载」这一格永远只有 0% 和 100% 两帧（拿不到批次
        的真实进度），而且 _wait_job 里那条取消检查也一起绕过了 —— 用户点了取消，
        它照样把下载跑完再去起后处理。
        """
        run = self._current_run()
        slot_key = run.begin_step(_SHARED_DOWNLOAD_KEY, "download.batch") if run else ""
        try:
            job = self._wait_job(job_id)
        except Exception as exc:  # noqa: BLE001 - 后台线程不能把异常抛给空气
            text = _err_text(exc)
            canceled = str(getattr(exc, "code", "") or "") == "CANCELED"
            if run is not None:
                run.end_step(slot_key, "canceled" if canceled else "failed", text)
            if not canceled:
                self._toast(f"处理模式未启动：{text}", "error")
            return
        if str(job.get("status")) != "succeeded":
            text = str(job.get("error_message") or "下载未成功")
            self._toast("下载未成功，处理模式已跳过", "warning")
            if run is not None:
                run.end_step(slot_key, "failed", text)
            return
        result = job.get("result") if isinstance(job.get("result"), dict) else {}
        # 防御兜底：旧版 batch_worker 没把子任务 result 里的 project_id 提上来时，
        # 用 job_id 再问一次子任务的 result（单一真源仍是 download.item 的返回）。
        items = result.get("items") if isinstance(result.get("items"), list) else []
        for item in items:
            if not isinstance(item, dict):
                continue
            if not item.get("project_id") and item.get("job_id"):
                try:
                    child = self.service.jobs.get(str(item.get("job_id")))
                except Exception:  # noqa: BLE001 - 兜底读不到不影响正常路径
                    child = {}
                child_result = child.get("result") if isinstance(child.get("result"), dict) else {}
                if child_result.get("project_id"):
                    item["project_id"] = child_result.get("project_id")
                if not item.get("reused") and child_result.get("reused"):
                    item["reused"] = True
        ids = _extract_project_ids(result)
        if not ids:
            text = "下载完成但没有成功的项目（0 个有效 project_id）"
            self._toast(f"{text}，处理模式启动失败", "error")
            if run is not None:
                run.end_step(slot_key, "failed", text)
            return
        if run is not None:
            # D7-6b：只对 reused=True 的旧项目按项目粒度 skip_existing，
            # 同批新下载的项目不受影响（集合在 _run_project 里按 project_id 判）。
            run.skip_existing_project_ids.update(_extract_reused_project_ids(result))
            run.end_step(slot_key, "succeeded")
            run.add_projects(ids)
        try:
            collection_title = ""
            for project_id in ids:
                project = self._project(project_id)
                collection_title = str(project.get("collection_title") or "").strip()
                if collection_title:
                    break
            self.start_for_projects(
                ids,
                steps,
                mode_id,
                collection_title=collection_title,
                out_dir=out_dir,
                pipeline_id=run.pipeline_id if run is not None else "",
                source_kind="download",
            )
        except Exception as exc:  # noqa: BLE001
            self._toast(f"处理模式启动失败：{_err_text(exc)}", "error")

    def _launch(
        self,
        project_ids: list[str],
        steps: list[dict[str, Any]],
        mode_id: str,
        collection_title: str,
        out_dir: str = "",
        *,
        skip_existing: bool = False,
        force_rerun: bool = False,
    ) -> None:
        collection_title = self._resolve_collection_title(project_ids, steps, collection_title)
        clean_out_dir = str(out_dir or "").strip()
        merge_index = next((i for i, step in enumerate(steps) if step["module"] == "merge.run"), -1)
        if merge_index < 0:
            if self._wants_collection_overview(project_ids, steps):
                batch_kwargs: dict[str, Any] = {}
                if skip_existing:
                    batch_kwargs["skip_existing"] = True
                if force_rerun:
                    batch_kwargs["force_rerun"] = True
                if clean_out_dir:
                    self._spawn(
                        self._run_batch,
                        project_ids,
                        steps,
                        mode_id,
                        collection_title,
                        clean_out_dir,
                        **batch_kwargs,
                    )
                else:
                    self._spawn(
                        self._run_batch,
                        project_ids,
                        steps,
                        mode_id,
                        collection_title,
                        **batch_kwargs,
                    )
                return
            for project_id in project_ids:
                proj_kwargs: dict[str, Any] = {}
                if clean_out_dir:
                    proj_kwargs["out_dir"] = clean_out_dir
                if skip_existing:
                    proj_kwargs["skip_existing"] = True
                if force_rerun:
                    proj_kwargs["force_rerun"] = True
                self._spawn(
                    self._run_project,
                    project_id,
                    steps,
                    mode_id,
                    collection_title,
                    **proj_kwargs,
                )
            return

        pre_steps = steps[:merge_index]
        merge_params = dict(steps[merge_index].get("params") or {})
        post_steps = steps[merge_index + 1 :]
        if pre_steps:
            pre_kwargs: dict[str, Any] = {}
            if skip_existing:
                pre_kwargs["skip_existing"] = True
            if force_rerun:
                pre_kwargs["force_rerun"] = True
            self._spawn(
                self._run_pre_then_queue_merge,
                project_ids,
                pre_steps,
                post_steps,
                merge_params,
                mode_id,
                collection_title,
                clean_out_dir,
                **pre_kwargs,
            )
            return
        # 合并是第一步：素材就是各项目现有的源文件，直接进待确认队列。
        segments: list[dict[str, Any]] = []
        for project_id in project_ids:
            path = self._source_path(project_id)
            if not path:
                continue
            project = self._project(project_id)
            segments.append(
                {
                    "path": path,
                    "name": str(project.get("title") or project_id),
                    "project_id": project_id,
                }
            )
        self._register_pending(
            segments,
            post_steps,
            merge_params,
            mode_id,
            collection_title,
            clean_out_dir,
            skip_existing=skip_existing,
            force_rerun=force_rerun,
        )

    @staticmethod
    def _wants_collection_overview(project_ids: list[str], steps: list[dict[str, Any]]) -> bool:
        """合集总览只对"同一批至少两条"有意义，单条项目的模式不该触发它。"""
        if len(project_ids) < 2:
            return False
        return any(step["module"] == "summary.collection" for step in steps)

    def _resolve_collection_title(
        self, project_ids: list[str], steps: list[dict[str, Any]], collection_title: str
    ) -> str:
        """本地导入不带合集名：批次要出总览时就地补一个，并写回每条项目。"""
        title = str(collection_title or "").strip()
        if title or not self._wants_collection_overview(project_ids, steps):
            return title
        first = self._project(project_ids[0])
        title = str(first.get("title") or "").strip()
        if not title:
            title = f"批次-{time.strftime('%Y%m%d-%H%M%S')}"
        for project_id in project_ids:
            try:
                self.service.repo.project_update(project_id, collection_title=title)
            except Exception as exc:  # noqa: BLE001 - 写不回名字也要把批次跑完
                logger.warning("合集名写回失败（%s）：%s", project_id, _err_text(exc))
        return title

    def _run_batch(
        self,
        project_ids: list[str],
        steps: list[dict[str, Any]],
        mode_id: str,
        collection_title: str,
        out_dir: str = "",
        *,
        skip_existing: bool = False,
        force_rerun: bool = False,
    ) -> None:
        """整批并行跑完再统一补合集总览：总览要求同合集每条都有总结。"""
        states: list[dict[str, Any]] = []
        guard = threading.Lock()
        clean_out_dir = str(out_dir or "").strip()

        def _work(project_id: str) -> None:
            kwargs: dict[str, Any] = {"return_state": True}
            if clean_out_dir:
                kwargs["out_dir"] = clean_out_dir
            if skip_existing:
                kwargs["skip_existing"] = True
            if force_rerun:
                kwargs["force_rerun"] = True
            state = self._run_project(project_id, steps, mode_id, collection_title, **kwargs)
            if state is not None:
                with guard:
                    states.append(state)

        threads = [self._spawn(_work, project_id) for project_id in project_ids]
        for thread in threads:
            thread.join()
        # 总览槽由 _finalize_collection_overview 里的 begin_step 起：这里先标一次
        # running 只会多推一条事件，进度照样被 begin_step 归零。
        self._finalize_collection_overview(project_ids, steps, mode_id, collection_title, states)

    def _finalize_collection_overview(
        self,
        project_ids: list[str],
        steps: list[dict[str, Any]],
        mode_id: str,
        collection_title: str,
        states: list[dict[str, Any]],
    ) -> None:
        run = self._current_run()
        slot_key = run.begin_step(_SHARED_COLLECTION_KEY, "summary.collection") if run else ""
        reason = ""
        if not self._wants_collection_overview(project_ids, steps) or not collection_title:
            reason = "单集不需要合集总览"
        key = f"{mode_id}:{collection_title}"
        summarized = {
            str(state.get("project_id") or "") for state in states if state.get("has_summary")
        }
        if not reason:
            with self._lock:
                if key in self._collections_done:
                    reason = "本批已生成过合集总览"
            if not reason and len(summarized) < 2:
                reason = "同一合集里有总结的条目不足两条"
        if not reason:
            try:
                started = self.service.summary_collection_overview(collection=collection_title)
            except Exception as exc:  # noqa: BLE001 - 总览是锦上添花，不该让整批失败
                text = _err_text(exc)
                logger.warning("合集总览未生成（%s）：%s", collection_title, text)
                if str(getattr(exc, "code", "") or "") != "CONFLICT":
                    self._toast(f"合集总览失败：{text}", "warning")
                if run is not None:
                    run.end_step(slot_key, "failed", text)
                return
            # 它真的派了一条 summary.collection 子任务：必须等它跑完，
            # 而不是拿到任务号就宣布这一步成功（那等于替用户宣布「总览写好了」，
            # 而实际可能要跑几分钟，失败也无从得知）。
            job_id = ""
            if isinstance(started, dict):
                job_id = _job_id(started.get("job"))
            if job_id:
                try:
                    done = self._wait_job(job_id)
                except Exception as exc:  # noqa: BLE001
                    text = _err_text(exc)
                    if run is not None:
                        run.end_step(slot_key, "failed", text)
                    return
                if str(done.get("status")) != "succeeded":
                    text = str(done.get("error_message") or "合集总览失败")
                    if run is not None:
                        run.end_step(slot_key, "failed", text)
                    return
            with self._lock:
                self._collections_done.add(key)
        if run is not None:
            if reason:
                run.end_step(slot_key, "skipped", reason)
            else:
                run.end_step(slot_key, "succeeded")

    def _run_pre_then_queue_merge(
        self,
        project_ids: list[str],
        pre_steps: list[dict[str, Any]],
        post_steps: list[dict[str, Any]],
        merge_params: dict[str, Any],
        mode_id: str,
        collection_title: str,
        out_dir: str = "",
        *,
        skip_existing: bool = False,
        force_rerun: bool = False,
    ) -> None:
        segments: list[dict[str, Any]] = []
        clean_out_dir = str(out_dir or "").strip()
        for project_id in project_ids:
            kwargs: dict[str, Any] = {"return_state": True}
            if clean_out_dir:
                kwargs["out_dir"] = clean_out_dir
            if skip_existing:
                kwargs["skip_existing"] = True
            if force_rerun:
                kwargs["force_rerun"] = True
            state = self._run_project(project_id, pre_steps, mode_id, collection_title, **kwargs)
            if not state:
                continue
            path = str(state.get("last_video_path") or "") or self._source_path(project_id)
            if not path:
                continue
            project = self._project(project_id)
            segments.append(
                {
                    "path": path,
                    "name": str(project.get("title") or project_id),
                    "project_id": project_id,
                }
            )
        self._register_pending(
            segments,
            post_steps,
            merge_params,
            mode_id,
            collection_title,
            clean_out_dir,
            skip_existing=skip_existing,
            force_rerun=force_rerun,
        )

    def _register_pending(
        self,
        segments: list[dict[str, Any]],
        post_steps: list[dict[str, Any]],
        merge_params: dict[str, Any],
        mode_id: str,
        collection_title: str,
        out_dir: str = "",
        *,
        skip_existing: bool = False,
        force_rerun: bool = False,
    ) -> None:
        if len(segments) < 2:
            self._toast("待合并的片段不足两段，合并步骤已跳过", "warning")
            return
        pending = {
            "id": f"pm_{uuid.uuid4().hex[:10]}",
            "title": str(merge_params.get("out_name") or collection_title or "合并视频"),
            "mode": str(merge_params.get("mode") or "auto"),
            "out_dir": str(out_dir or "").strip(),
            "segments": segments,
            "post_steps": post_steps,
            "mode_id": mode_id,
            "collection_title": collection_title,
            "skip_existing": bool(skip_existing),
            "force_rerun": bool(force_rerun),
            "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        }
        run = self._current_run()
        if run is not None:
            pending["pipeline_id"] = run.pipeline_id
        with self._lock:
            self._pending[pending["id"]] = pending
        if run is not None:
            run.enter_waiting_merge(pending["id"])
        self._emit_pending()
        self.service.events.emit("task_mode.waiting_merge", {"pending": _public_pending(pending)})
        self._toast("前序步骤已完成，请在「新建任务」页确认待合并片段顺序并启动合并", "info")

    def _finish_merge(self, pending: dict[str, Any], job: dict[str, Any], title: str) -> None:
        pipeline_id = str(pending.get("pipeline_id") or "")
        with self.service.jobs.bind_pipeline(pipeline_id):
            run = self._current_run()
            try:
                self._finish_merge_inner(pending, job, title)
            finally:
                if run is not None:
                    run.done_thread()
                    self._maybe_finish(run)

    def _finish_merge_inner(self, pending: dict[str, Any], job: dict[str, Any], title: str) -> None:
        run = self._current_run()
        if run is not None:
            run.leave_waiting_merge()
        job_id = str(job.get("id") or "")
        if not job_id:
            self._toast("合并任务没起来，后续步骤已跳过", "error")
            if run is not None:
                run.mark(
                    _SHARED_MERGE_KEY, "merge.run", status="failed", error_message="合并任务没起来"
                )
            return
        slot_key = run.begin_step(_SHARED_MERGE_KEY, "merge.run") if run is not None else ""
        try:
            done = self._wait_job(job_id)
        except Exception as exc:  # noqa: BLE001
            self._toast(f"合并失败：{_err_text(exc)}", "error")
            if run is not None:
                run.end_step(slot_key, "failed", _err_text(exc))
            return
        if str(done.get("status")) != "succeeded":
            self._toast("合并失败，后续步骤已跳过", "error")
            if run is not None:
                run.end_step(slot_key, "failed", str(done.get("error_message") or "合并失败"))
            return
        result = done.get("result") if isinstance(done.get("result"), dict) else {}
        merged_path = str((result or {}).get("path") or "")
        if not merged_path:
            self._toast("合并完成但找不到产物，后续步骤已跳过", "error")
            return
        try:
            imported = self.service.import_local([merged_path])
        except Exception as exc:  # noqa: BLE001
            self._toast(f"合并产物导入失败：{_err_text(exc)}", "error")
            return
        ids = _extract_project_ids(imported)
        if not ids:
            self._toast("合并产物没导入成项目，后续步骤已跳过", "error")
            return
        merged_id = ids[0]
        project_title = str(title or "").strip() or Path(merged_path).stem
        if run is not None:
            run.merged_project(merged_id, project_title)
        try:
            self.service.repo.project_update(merged_id, title=project_title)
        except Exception:  # noqa: BLE001 - 改名失败不影响主流程
            pass
        self.service.events.emit("library.changed", {"reason": "merge"})
        post_steps = list(pending.get("post_steps") or [])
        if post_steps:
            eff_out_dir = str(pending.get("out_dir") or "").strip()
            kwargs: dict[str, Any] = {}
            if eff_out_dir:
                kwargs["out_dir"] = eff_out_dir
            if pending.get("skip_existing"):
                kwargs["skip_existing"] = True
            if pending.get("force_rerun"):
                kwargs["force_rerun"] = True
            self._run_project(
                merged_id,
                post_steps,
                str(pending.get("mode_id") or ""),
                str(pending.get("collection_title") or ""),
                **kwargs,
            )
        else:
            self._toast("合并完成", "info")

    # -- 智能跳过探针（D6-1A） --------------------------------------------

    def _artifact_ready(
        self, project_id: str, module: str, params: dict[str, Any]
    ) -> tuple[bool, str]:
        try:
            if module == "media.proxy":
                res = self.service.media_proxy_status(project_id)
                if str((res or {}).get("status") or "") == "ready":
                    return True, "已有编辑代理，已跳过"
                return False, ""
            if module == "transcribe":
                if bool(self.service.repo.transcript_get(project_id)):
                    return True, "已有字幕，已跳过以保护既有内容"
                return False, ""
            if module == "summary.run":
                latest = self.service.repo.summary_latest(project_id)
                if latest:
                    wanted_role = str((params or {}).get("role") or "").strip()
                    if not wanted_role or str(latest.get("role") or "") == wanted_role:
                        return True, "已有内容总结，已跳过"
                return False, ""
            if module == "clip.focus":
                res = self.service.clip_focus(project_id)
                if bool((res or {}).get("focus")):
                    return True, "已有主体检测数据，已跳过"
                return False, ""
            if module == "clip.analyze":
                if bool(self.service.repo.candidate_list(project_id)):
                    return True, "已有切片候选，已跳过"
                return False, ""
        except Exception:  # noqa: BLE001 - 探针异常兜底不跳过
            return False, ""
        return False, ""

    # -- 单项目执行 -------------------------------------------------------

    def _run_project(
        self,
        project_id: str,
        steps: list[dict[str, Any]],
        mode_id: str,
        collection_title: str,
        *,
        out_dir: str = "",
        return_state: bool = False,
        skip_existing: bool = False,
        force_rerun: bool = False,
        initial_state: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        if initial_state is not None:
            state: dict[str, Any] = dict(initial_state)
            state["project_id"] = project_id
            if str(out_dir or "").strip():
                state["out_dir"] = str(out_dir or "").strip()
            for list_key in (
                "skipped",
                "failed",
                "selected_candidate_ids",
                "generated_highlight_ids",
                "partial_failures",
                "notes",
            ):
                state[list_key] = list(state.get(list_key) or [])
            state.setdefault("has_source", False)
            state.setdefault("has_transcript", False)
            state.setdefault("has_summary", False)
            state.setdefault("translated_lang", "")
            state.setdefault("last_video_path", "")
            state.setdefault("out_dir", "")
            state.setdefault("last_chapters_path", "")
        else:
            state = {
                "project_id": project_id,
                "has_source": False,
                "has_transcript": False,
                "has_summary": False,
                "translated_lang": "",
                "last_video_path": "",
                "out_dir": str(out_dir or "").strip(),
                "skipped": [],
                "failed": [],
                "selected_candidate_ids": [],
                "generated_highlight_ids": [],
                "partial_failures": [],
                "notes": [],
                "last_chapters_path": "",
            }
            try:
                state["has_transcript"] = bool(self.service.repo.transcript_get(project_id))
                state["has_summary"] = bool(self.service.repo.summary_latest(project_id))
                state["last_video_path"] = self._source_path(project_id)
                state["has_source"] = bool(state["last_video_path"])
            except Exception:  # noqa: BLE001 - 项目被删了就按空状态跑，让具体模块报错
                pass

        total = len(steps)
        # run 必须在**本线程**里取：_spawn 给每条线程单独 bind，父线程闭包捕获
        # 的那份是父线程的绑定（甚至可能是 None）。
        run = self._current_run()
        inherited = run.inherited_for(project_id) if run is not None else set()
        # D7-6b：下载复用的项目才按项目粒度 skip_existing（同批新下载的照常执行）。
        skip_this_project = bool(skip_existing) or (
            run is not None and project_id in run.skip_existing_project_ids
        )
        for index, step in enumerate(steps, start=1):
            module = step["module"]
            params = dict(step.get("params") or {})
            if run is not None and run.is_canceled():
                # 用户取消了整条流水线：剩下的步骤一个都别再起。
                # 没开始的槽由 cancel_slots() 统一标 canceled，这里只负责停手。
                break
            if module in inherited:
                # 续跑：这一步上次已经成功，绝不能再执行一遍（转录可能是几十分钟）。
                self._progress(project_id, mode_id, module, index, total, "succeeded", "上次已完成")
                continue
            group_key = run.group_key_for(project_id) if run is not None else ""
            slot_key = run.begin_step(group_key, module) if run is not None else ""
            if skip_this_project and not force_rerun:
                ready, skip_reason = self._artifact_ready(project_id, module, params)
                if ready:
                    if module == "transcribe":
                        state["has_transcript"] = True
                    elif module == "summary.run":
                        state["has_summary"] = True
                    state["skipped"].append({"module": module, "reason": skip_reason})
                    if run is not None:
                        run.end_step(slot_key, "skipped")
                        run.mark(group_key, module, stage=skip_reason)
                    self._progress(
                        project_id, mode_id, module, index, total, "skipped", skip_reason
                    )
                    continue
            if module == "clip.review":
                if not state["has_transcript"]:
                    skip_reason = "前置语音转录未完成，已跳过"
                    state["skipped"].append({"module": module, "reason": skip_reason})
                    if run is not None:
                        run.end_step(slot_key, "skipped")
                        run.mark(group_key, module, stage=skip_reason)
                    self._progress(
                        project_id, mode_id, module, index, total, "skipped", skip_reason
                    )
                    continue
                if run is not None:
                    candidate_count = len(self.service.repo.candidate_list(project_id) or [])
                    remaining = list(steps[index:])
                    project_title = self._project_title(project_id)
                    review_id = f"pr_{uuid.uuid4().hex[:10]}"
                    step_details = _build_remaining_step_details(remaining)
                    entry: dict[str, Any] = {
                        "review_id": review_id,
                        "pipeline_id": run.pipeline_id,
                        "project_id": project_id,
                        "project_title": project_title,
                        "candidate_count": candidate_count,
                        "remaining_steps": [str(s["module"]) for s in remaining],
                        "remaining_labels": [module_label(str(s["module"])) for s in remaining],
                        "remaining_step_details": step_details,
                        "mode_id": str(mode_id or ""),
                        "mode_name": str(run.mode_name or ""),
                        "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
                        "post_steps": remaining,
                        "state": copy.deepcopy(state),
                        "collection_title": str(collection_title or ""),
                        "out_dir": str(out_dir or state.get("out_dir") or "").strip(),
                        "skip_existing": bool(skip_this_project),
                        "force_rerun": bool(force_rerun),
                    }
                    with self._lock:
                        self._pending_reviews[review_id] = entry
                    pub = _public_review(entry)
                    run.enter_waiting_review(project_id, pub, review_context=entry)
                    try:
                        self.service.events.emit("task_mode.waiting_review", {"pending": pub})
                    except Exception:  # noqa: BLE001
                        pass
                    self._emit_pending_reviews()
                    self._toast(
                        f"「{project_title}」切片分析已完成，请到切片台挑选候选并确认继续",
                        "info",
                    )
                    self._progress(
                        project_id,
                        mode_id,
                        module,
                        index,
                        total,
                        "waiting_review",
                        "等待人工挑片确认",
                    )
                    break
            self._progress(project_id, mode_id, module, index, total, "running")
            try:
                status = self._run_step(project_id, module, params, state, force_rerun=force_rerun)
            except Exception as exc:  # noqa: BLE001 - 单步失败不该把整条线程打死
                text = _err_text(exc)
                state["failed"].append({"module": module, "reason": text})
                self._progress(project_id, mode_id, module, index, total, "failed", text)
                if module in ("transcribe", "merge.run"):
                    state["has_transcript"] = False
                elif module == "summary.run":
                    state["has_summary"] = False
                if run is not None:
                    run.end_step(slot_key, "failed", text)
                continue
            reason = ""
            if status == "skipped":
                reason = str((state["skipped"][-1] if state["skipped"] else {}).get("reason") or "")
            if run is not None:
                run.end_step(slot_key, status)
                if reason:
                    # 跳过原因必须留在槽上：「跳过」和「不知道为啥跳过」是两件事。
                    run.mark(group_key, module, stage=reason)
            self._progress(project_id, mode_id, module, index, total, status, reason)
        if return_state:
            return state
        return None

    def _has_reused_platform_subtitle(self, project_id: str) -> bool:
        """项目已有非空 wb_transcript 且 transcript.json 来源为平台字幕时为真（绝不触发 ASR）。"""
        try:
            row = self.service.repo.transcript_get(project_id)
            if not row or not (row.get("segments") or []):
                return False
            proj = self.service.repo.project_get(project_id) or {}
            root = Path(str(proj.get("root_dir") or ""))
            json_path = root / "transcript.json"
            if not root or not json_path.is_file():
                return False
            data = json.loads(json_path.read_text(encoding="utf-8"))
            origin = str(data.get("origin") or "")
            return origin in {"bili_human", "bili_ai", "youtube_human", "youtube_auto"}
        except Exception:  # noqa: BLE001 —— 读不到就按普通路径转录
            return False

    def _run_step(
        self,
        project_id: str,
        module: str,
        params: dict[str, Any],
        state: dict[str, Any],
        *,
        force_rerun: bool = False,
    ) -> str:
        if module == "merge.run":
            # 合并由 _launch 在批次层处理；单项目线程里出现说明配置有病，直接跳过。
            state["skipped"].append({"module": module, "reason": "合并步骤需要整批处理"})
            return "skipped"
        if module == "media.proxy":
            if not state["has_source"]:
                state["skipped"].append({"module": module, "reason": "没有可生成代理的源视频"})
                return "skipped"
            self._media_proxy(project_id)
            return "succeeded"
        if module == "transcribe":
            if not state["has_source"]:
                state["skipped"].append({"module": module, "reason": "没有可转录的源视频"})
                return "skipped"
            if not force_rerun and self._has_reused_platform_subtitle(project_id):
                state["has_transcript"] = True
                state["skipped"].append(
                    {"module": "transcribe", "reason": "已复用平台字幕，跳过本机转录"}
                )
                return "skipped"
            self._transcribe(project_id, params, force=force_rerun)
            state["has_transcript"] = True
            return "succeeded"
        if module in (
            "subtitle.split",
            "subtitle.optimize",
            "subtitle.translate",
            "video.export",
            "summary.run",
            "clip.analyze",
            "clip.review",
            "clip.compact",
            "clip.highlights",
            "clip.refine",
            "clip.copy",
            "clip.cover",
            "clip.chapters.text",
            "clip.export",
            "clip.deliver",
        ):
            if not state["has_transcript"]:
                state["skipped"].append({"module": module, "reason": "前置语音转录未完成，已跳过"})
                return "skipped"
        if module in ("publish.note", "summary.collection", "summary.export"):
            if not state["has_summary"]:
                state["skipped"].append({"module": module, "reason": "前置内容总结未完成，已跳过"})
                return "skipped"

        if module == "subtitle.split":
            return self._split(project_id, params, state)
        if module == "subtitle.optimize":
            self._optimize(project_id, params)
        elif module == "subtitle.translate":
            state["translated_lang"] = self._translate(project_id, params)
        elif module == "video.export":
            output = self._export(
                project_id, params, state["translated_lang"], state.get("out_dir", "")
            )
            if output:
                state["last_video_path"] = output
        elif module == "summary.run":
            self._summarize(project_id, params)
            state["has_summary"] = True
        elif module == "summary.export":
            self._summary_export(project_id, params, state.get("out_dir", ""))
        elif module == "publish.note":
            self.service.publish_note(project_id=project_id)
        elif module == "summary.collection":
            return "succeeded"  # 跨项目，由批次尾部统一处理
        elif module == "clip.focus":
            self._focus(project_id, params)
        elif module == "clip.analyze":
            self._analyze_clips(project_id, params)
        elif module == "clip.review":
            return "succeeded"  # Batch 1 占位，真正挂起态留 Batch 2
        elif module == "clip.compact":
            return self._clip_compact_batch(project_id, params, state)
        elif module == "clip.highlights":
            return self._clip_highlights_batch(project_id, params, state)
        elif module == "clip.refine":
            return self._clip_refine_batch(project_id, params, state)
        elif module == "clip.copy":
            return self._clip_copy_batch(project_id, params, state)
        elif module == "clip.cover":
            return self._clip_cover_batch(project_id, params, state)
        elif module == "clip.chapters.text":
            return self._clip_chapters_text(project_id, params, state)
        elif module == "clip.export":
            return self._clip_export_step(project_id, params, state)
        elif module == "clip.deliver":
            return self._clip_deliver_step(project_id, params, state)
        else:
            raise WBError("VALIDATION", f"未知模块「{module}」")
        return "succeeded"

    # -- 各模块落地 -------------------------------------------------------

    def _media_proxy(self, project_id: str) -> None:
        result = self.service.media_proxy_ensure(project_id=project_id)
        jid = _job_id(result.get("job_id") if isinstance(result, dict) else result)
        if not jid:
            return
        done = self._wait_job(jid)
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "生成编辑代理失败")

    def _transcribe(
        self, project_id: str, params: dict[str, Any] | None = None, *, force: bool = False
    ) -> None:
        params = params or {}
        service = self.service
        engine = str(params.get("engine") or "").strip()
        language = str(params.get("language") or "").strip()
        if engine in ("", "auto", "whisper"):
            target = str(service.cfg.transcribe.model or "") or None
            found = _model_spec(target)
            if found is not None and not _model_ready(service, found):
                job = service.jobs.submit("model.download", None, {"name": found})
                model_job_id = _job_id(job)
                run = self._current_run()
                # 模型下载不是「语音转录」这一步的产物：它一跑，槽上就会挂出
                # 一个跟转录无关的 job_id，取消时也会被当成转录任务去 cancel。
                # 所以先 blur 摘掉漏斗，只把任务号并进 child_job_ids（取消要能追到它）。
                slot_key = run.blur() if run is not None else ""
                if run is not None:
                    run.note_extra_job(model_job_id)
                try:
                    done = self._wait_job(model_job_id)
                finally:
                    if run is not None:
                        run.refocus(slot_key)
                if str(done.get("status")) != "succeeded":
                    raise WBError("CONFLICT", "语音模型下载失败，转录没有开始")
        transcribe_kwargs: dict[str, Any] = {
            "project_ids": [project_id],
            "engine": engine,
            "language": language,
        }
        if force:
            transcribe_kwargs["force"] = True
        result = service.transcribe_start(**transcribe_kwargs)
        jobs = result.get("jobs") if isinstance(result, dict) else None
        if not jobs:
            # 已有字幕时 transcribe_start 会走 skipped，这算达成目标。
            return
        for job in jobs:
            done = self._wait_job(_job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError("CONFLICT", "语音转录失败")

    def _split(self, project_id: str, params: dict[str, Any], state: dict[str, Any]) -> str:
        service = self.service
        raw_allow = str(params.get("allow_no_words") or "").strip().lower()
        if raw_allow == "estimate":
            allow = True
        elif raw_allow == "skip":
            allow = False
        elif raw_allow == "":
            # 空值 = 跟随设置 subtitle.split_allow_no_words。
            allow = bool(getattr(service.cfg.subtitle, "split_allow_no_words", False))
        else:
            # 非法值不猜：按「跳过」处理，避免字符串被当 truthy 悄悄改写时间轴。
            allow = False
        result = service.subtitle_split(project_id, allow_no_words=allow)
        job = result.get("job") if isinstance(result, dict) else result
        jid = _job_id(job)
        done = self._wait_job(jid)
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "智能断句失败")
        res = done.get("result") or {}
        if res.get("skipped"):
            state["skipped"].append(
                {"module": "subtitle.split", "reason": str(res.get("reason") or "")}
            )
            return "skipped"
        service.subtitle_split_apply(project_id, job_id=jid)
        return "succeeded"

    def _optimize(self, project_id: str, params: dict[str, Any]) -> None:
        service = self.service
        # 0/缺省 ＝ 跟随执行档位，由 service.subtitle_optimize 解析；不要在这里补一个魔数。
        batch = int(params.get("batch_size") or 0)
        result = service.subtitle_optimize(project_id, batch_size=batch, auto_apply=False)
        jid = _job_id(result.get("job") if isinstance(result, dict) else result)
        done = self._wait_job(jid)
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "字幕优化失败")
        res = done.get("result") or {}
        changes = res.get("changes") or []
        if changes and not res.get("auto_applied"):
            service.subtitle_optimize_apply(project_id, changes=changes, job_id=jid)

    def _translate(self, project_id: str, params: dict[str, Any]) -> str:
        service = self.service
        target = str(params.get("target") or "") or str(
            service.cfg.subtitle.translate.target or "auto"
        )
        mode = str(params.get("mode") or "standard")
        result = service.subtitle_translate(project_id, target=target, mode=mode)
        job = result.get("job") if isinstance(result, dict) else result
        done = self._wait_job(_job_id(job))
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "字幕翻译失败")
        resolved = str((done.get("result") or {}).get("target") or target)
        service.subtitle_translation_apply(project_id, target=resolved)
        return resolved

    def _export(
        self, project_id: str, params: dict[str, Any], language: str, out_dir: str = ""
    ) -> str:
        service = self.service
        mode = str(params.get("export_mode") or "hard")
        effective_out_dir = str(params.get("out_dir") or out_dir or "").strip()
        fmt_map = {
            "srt+ass": ["srt", "ass"],
            "srt": ["srt"],
            "ass": ["ass"],
            "vtt": ["vtt"],
            "all": ["srt", "ass", "vtt"],
        }
        formats = list(fmt_map.get(str(params.get("formats") or "srt+ass"), ["srt", "ass"]))
        style_id = str(params.get("style_id") or "")
        strip_punctuation = bool(_tri_bool(params.get("strip_punctuation"), False))
        if mode == "subtitles_only":
            service.subtitle_export(
                project_id,
                formats=formats,
                mode="none",
                style_id=style_id,
                language=language,
                out_dir=effective_out_dir,
                strip_punctuation=strip_punctuation,
            )
            return ""
        height = int(params.get("height") or 0) if mode == "hard" else 0
        result = service.subtitle_export(
            project_id,
            formats=formats,
            mode=mode,
            height=height,
            style_id=style_id,
            language=language,
            out_dir=effective_out_dir,
            strip_punctuation=strip_punctuation,
        )
        job = result.get("job") if isinstance(result, dict) else result
        done = self._wait_job(_job_id(job))
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "视频导出失败")
        return str((done.get("result") or {}).get("output") or "")

    def _summarize(self, project_id: str, params: dict[str, Any]) -> None:
        service = self.service
        use_danmaku = _tri_bool(params.get("use_danmaku"), None)
        result = service.summary_start(
            project_id=project_id,
            role=str(params.get("role") or ""),
            model=str(params.get("model") or ""),
            use_danmaku=use_danmaku,
        )
        job = result.get("job") if isinstance(result, dict) else result
        done = self._wait_job(_job_id(job))
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "内容总结失败")

    def _summary_export(self, project_id: str, params: dict[str, Any], out_dir: str = "") -> None:
        effective_out_dir = str(params.get("out_dir") or out_dir or "").strip()
        self.service.summary_export(
            project_id=project_id,
            format=str(params.get("format") or "folder"),
            include_frames=_to_bool(params.get("include_frames"), True),
            out_dir=effective_out_dir,
        )

    def _analyze_clips(self, project_id: str, params: dict[str, Any]) -> None:
        service = self.service
        kinds = str(params.get("kinds") or "all")
        mapping = {
            "all": ["highlight", "segment"],
            "highlight": ["highlight"],
            "segment": ["segment"],
        }
        count: int | None = None
        raw_count = params.get("count")
        if raw_count is not None and not isinstance(raw_count, bool):
            try:
                if str(raw_count).strip() != "":
                    count = max(1, min(50, int(float(raw_count))))
            except (TypeError, ValueError):
                count = None
        refine = _tri_bool(params.get("refine"), None)
        result = service.clip_analyze(
            project_id=project_id,
            kinds=mapping.get(kinds, ["highlight", "segment"]),
            count=count,
            refine=refine,
            require_summary=False,
            stage=str(params.get("stage") or "full"),
            chapter_granularity=str(params.get("chapter_granularity") or ""),
            mode=str(params.get("mode") or ""),
        )
        job = result.get("job") if isinstance(result, dict) else result
        done = self._wait_job(_job_id(job))
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "切片候选生成失败")

    def _focus(self, project_id: str, params: dict[str, Any]) -> None:
        service = self.service
        result = service.clip_focus_analyze(
            project_id=project_id,
            enhance=_to_bool(params.get("enhance"), True),
            subject=str(params.get("subject") or ""),
        )
        job = result.get("job") if isinstance(result, dict) else result
        done = self._wait_job(_job_id(job))
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "主体检测失败")

    # -- 切片作用域与单条隔离容错（D1 / D5 / D8） -------------------------

    def _resolve_clip_scope(
        self,
        project_id: str,
        params: dict[str, Any],
        state: dict[str, Any],
        *,
        default_scope: str,
        eligible_kinds: set[str] | None = None,
    ) -> list[str]:
        raw_rows = list(self.service.repo.candidate_list(project_id) or [])
        raw_rows.sort(key=lambda c: (int(c.get("start_ms") or 0), str(c.get("id") or "")))
        by_id = {str(c.get("id") or ""): c for c in raw_rows if c.get("id")}
        scope = str(params.get("scope") or default_scope).strip() or default_scope

        selected = [str(cid) for cid in (state.get("selected_candidate_ids") or []) if str(cid)]
        if scope in ("picked", "picked_with_highlights"):
            if selected:
                picked = [cid for cid in selected if cid in by_id]
                if scope == "picked_with_highlights":
                    for hid in state.get("generated_highlight_ids") or []:
                        hid_s = str(hid)
                        if hid_s in by_id and hid_s not in picked:
                            picked.append(hid_s)
                if eligible_kinds is not None:
                    picked = [
                        cid for cid in picked if str(by_id[cid].get("kind") or "") in eligible_kinds
                    ]
                return picked
            # 显式配置了 picked 但未经过人工挑片（无已选集合）：优雅回退到该模块默认范围。
            scope = default_scope

        segments = [c for c in raw_rows if str(c.get("kind") or "") == "segment"]
        highlights = [c for c in raw_rows if str(c.get("kind") or "") == "highlight"]
        if scope == "chapters":
            chosen = [c for c in segments if not c.get("parent_id")] or segments
        elif scope == "sections":
            chosen = [c for c in segments if bool(c.get("parent_id"))] or segments
        elif scope == "all_segments":
            chosen = segments
        elif scope == "highlights":
            chosen = highlights
        elif scope == "short":
            chosen = [
                c
                for c in raw_rows
                if str(c.get("kind") or "") == "highlight"
                or (int(c.get("end_ms") or 0) - int(c.get("start_ms") or 0)) <= 120_000
            ]
        elif scope == "top_5":
            ranked = sorted(
                raw_rows,
                key=lambda c: (
                    -int(c.get("score") or 0),
                    int(c.get("start_ms") or 0),
                    str(c.get("id") or ""),
                ),
            )
            chosen = ranked[:5]
        else:
            chosen = raw_rows

        if eligible_kinds is not None:
            chosen = [c for c in chosen if str(c.get("kind") or "") in eligible_kinds]
        return [str(c["id"]) for c in chosen if c.get("id")]

    @staticmethod
    def _empty_scope_reason(
        module: str,
        params: dict[str, Any],
        state: dict[str, Any],
        *,
        default_scope: str,
        eligible_kinds: set[str] | None = None,
    ) -> str:
        scope = str(params.get("scope") or default_scope).strip() or default_scope
        if scope in ("picked", "picked_with_highlights") and state.get("selected_candidate_ids"):
            label = module_label(module)
            if eligible_kinds == {"segment"}:
                return f"已挑片段不含章节，{label}已跳过"
            return f"已挑片段不含可处理类型，{label}已跳过"
        return "没有符合作用域的切片候选，已跳过"

    def _run_batch_isolated(
        self,
        project_id: str,
        items: list[Any],
        fn: Any,
        *,
        module: str,
        label: str,
        state: dict[str, Any],
    ) -> str:
        run = self._current_run()
        succeeded = 0
        failures: list[dict[str, Any]] = []
        for item in items:
            if run is not None and run.is_canceled():
                raise WBError("CANCELED", "流水线已取消")
            try:
                fn(item)
                succeeded += 1
            except Exception as exc:  # noqa: BLE001 - 单条容错：记录后继续下一条
                if isinstance(exc, WBError) and exc.code == "CANCELED":
                    raise
                failures.append({"item": item, "reason": _err_text(exc)})
        if succeeded == 0 and failures:
            raise WBError(
                "CONFLICT",
                f"{label}全部失败（{len(failures)} 条）：{failures[0]['reason']}",
            )
        if succeeded > 0 and failures:
            state["partial_failures"].append(
                {
                    "module": module,
                    "succeeded": succeeded,
                    "failed": len(failures),
                    "errors": failures,
                }
            )
            if run is not None:
                run.partial_ok = True
                run.mark(
                    run.group_key_for(project_id),
                    module,
                    stage=f"部分完成：{succeeded}/{succeeded + len(failures)} 条成功，{len(failures)} 条失败",
                )
        return "succeeded"

    def _clip_compact_batch(
        self, project_id: str, params: dict[str, Any], state: dict[str, Any]
    ) -> str:
        scope_ids = self._resolve_clip_scope(
            project_id,
            params,
            state,
            default_scope="chapters",
            eligible_kinds={"segment"},
        )
        if not scope_ids:
            reason = self._empty_scope_reason(
                "clip.compact",
                params,
                state,
                default_scope="chapters",
                eligible_kinds={"segment"},
            )
            state["skipped"].append({"module": "clip.compact", "reason": reason})
            return "skipped"
        level = str(params.get("compact_level") or "")
        min_keep_ms = _seconds_to_ms(params.get("min_keep_sec"))
        min_cut_gap_ms = _seconds_to_ms(params.get("min_cut_gap_sec"))

        def _one(cid: str) -> None:
            res = self.service.clip_compact(
                candidate_id=cid,
                level=level,
                min_keep_ms=min_keep_ms,
                min_cut_gap_ms=min_cut_gap_ms,
            )
            job = res.get("job") if isinstance(res, dict) else res
            done = self._wait_job(_job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError("CONFLICT", str(done.get("error_message") or "章节自动去水失败"))

        return self._run_batch_isolated(
            project_id,
            scope_ids,
            _one,
            module="clip.compact",
            label="章节自动去水",
            state=state,
        )

    def _clip_highlights_batch(
        self, project_id: str, params: dict[str, Any], state: dict[str, Any]
    ) -> str:
        scope_ids = self._resolve_clip_scope(
            project_id,
            params,
            state,
            default_scope="chapters",
            eligible_kinds={"segment"},
        )
        if not scope_ids:
            reason = self._empty_scope_reason(
                "clip.highlights",
                params,
                state,
                default_scope="chapters",
                eligible_kinds={"segment"},
            )
            state["skipped"].append({"module": "clip.highlights", "reason": reason})
            return "skipped"

        raw_count = params.get("count")
        count = 5
        if raw_count is not None and not isinstance(raw_count, bool):
            try:
                if str(raw_count).strip():
                    count = max(1, min(10, int(float(raw_count))))
            except (TypeError, ValueError):
                count = 5
        refine = _tri_bool(params.get("refine"), None)

        def _one(cid: str) -> None:
            res = self.service.clip_highlights(candidate_id=cid, count=count, refine=refine)
            job = res.get("job") if isinstance(res, dict) else res
            done = self._wait_job(_job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError("CONFLICT", str(done.get("error_message") or "提取短高光失败"))
            rows = list(self.service.repo.candidate_list(project_id) or [])
            gen = state["generated_highlight_ids"]
            for row in rows:
                rid = str(row.get("id") or "")
                if (
                    rid
                    and str(row.get("kind") or "") == "highlight"
                    and str(row.get("parent_id") or "") == cid
                    and rid not in gen
                ):
                    gen.append(rid)

        return self._run_batch_isolated(
            project_id,
            scope_ids,
            _one,
            module="clip.highlights",
            label="提取短高光",
            state=state,
        )

    def _clip_refine_batch(
        self, project_id: str, params: dict[str, Any], state: dict[str, Any]
    ) -> str:
        scope_ids = self._resolve_clip_scope(
            project_id,
            params,
            state,
            default_scope="highlights",
            eligible_kinds={"segment", "highlight"},
        )
        if not scope_ids:
            reason = self._empty_scope_reason(
                "clip.refine",
                params,
                state,
                default_scope="highlights",
                eligible_kinds={"segment", "highlight"},
            )
            state["skipped"].append({"module": "clip.refine", "reason": reason})
            return "skipped"

        def _one(cid: str) -> None:
            res = self.service.clip_refine(candidate_id=cid)
            job = res.get("job") if isinstance(res, dict) else res
            done = self._wait_job(_job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError("CONFLICT", str(done.get("error_message") or "视觉精析失败"))

        return self._run_batch_isolated(
            project_id,
            scope_ids,
            _one,
            module="clip.refine",
            label="视觉精析",
            state=state,
        )

    def _clip_copy_batch(
        self, project_id: str, params: dict[str, Any], state: dict[str, Any]
    ) -> str:
        scope_ids = self._resolve_clip_scope(
            project_id,
            params,
            state,
            default_scope="all",
            eligible_kinds={"segment", "highlight"},
        )
        if not scope_ids:
            reason = self._empty_scope_reason(
                "clip.copy",
                params,
                state,
                default_scope="all",
                eligible_kinds={"segment", "highlight"},
            )
            state["skipped"].append({"module": "clip.copy", "reason": reason})
            return "skipped"

        regenerate = _to_bool(params.get("regenerate"), False)

        def _one(cid: str) -> None:
            res = self.service.clip_copy(candidate_id=cid, regenerate=regenerate)
            if isinstance(res, dict) and (res.get("reused") or not res.get("job")):
                return
            job = res.get("job") if isinstance(res, dict) else res
            done = self._wait_job(_job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError("CONFLICT", str(done.get("error_message") or "生成切片文案失败"))

        return self._run_batch_isolated(
            project_id,
            scope_ids,
            _one,
            module="clip.copy",
            label="生成切片文案",
            state=state,
        )

    def _clip_cover_batch(
        self, project_id: str, params: dict[str, Any], state: dict[str, Any]
    ) -> str:
        scope_ids = self._resolve_clip_scope(
            project_id,
            params,
            state,
            default_scope="all",
            eligible_kinds={"segment", "highlight"},
        )
        if not scope_ids:
            reason = self._empty_scope_reason(
                "clip.cover",
                params,
                state,
                default_scope="all",
                eligible_kinds={"segment", "highlight"},
            )
            state["skipped"].append({"module": "clip.cover", "reason": reason})
            return "skipped"
        count = int(params.get("count") or 4)

        def _one(cid: str) -> None:
            if count <= 1:
                self.service.clip_cover(candidate_id=cid)
            else:
                self.service.clip_cover_frames(candidate_id=cid, count=count)

        return self._run_batch_isolated(
            project_id,
            scope_ids,
            _one,
            module="clip.cover",
            label="抽取封面候选帧",
            state=state,
        )

    def _clip_chapters_text(
        self, project_id: str, params: dict[str, Any], state: dict[str, Any]
    ) -> str:
        service = self.service
        scope = str(params.get("scope") or "all").strip() or "all"
        if scope == "picked" and state.get("selected_candidate_ids"):
            scope_ids = self._resolve_clip_scope(
                project_id,
                params,
                state,
                default_scope="all",
                eligible_kinds={"segment"},
            )
            if not scope_ids:
                reason = self._empty_scope_reason(
                    "clip.chapters.text",
                    params,
                    state,
                    default_scope="all",
                    eligible_kinds={"segment"},
                )
                state["skipped"].append({"module": "clip.chapters.text", "reason": reason})
                return "skipped"
            res = service.clip_chapters_text(project_id=project_id, candidate_ids=scope_ids)
        else:
            res = service.clip_chapters_text(project_id=project_id)
        text = str((res or {}).get("text") or "")
        out_path, is_custom = service._resolve_export_out_dir(state.get("out_dir", ""))
        if not is_custom:
            root_dir = str(self._project(project_id).get("root_dir") or "").strip()
            target_dir = Path(root_dir) / "export" if root_dir else out_path
        else:
            target_dir = out_path
        title = str(self._project(project_id).get("title") or "").strip() or project_id
        dest = target_dir / f"{sanitize_name(title)}.chapters.txt"
        atomic_write_text(dest, text)
        state["last_chapters_path"] = str(dest)
        run = self._current_run()
        if run is not None:
            run.mark(
                run.group_key_for(project_id),
                "clip.chapters.text",
                stage=f"已导出：{dest.name}",
            )
        return "succeeded"

    def _clip_export_step(
        self, project_id: str, params: dict[str, Any], state: dict[str, Any]
    ) -> str:
        scope_ids = self._resolve_clip_scope(
            project_id,
            params,
            state,
            default_scope="all",
            eligible_kinds={"segment", "highlight"},
        )
        if not scope_ids:
            reason = self._empty_scope_reason(
                "clip.export",
                params,
                state,
                default_scope="all",
                eligible_kinds={"segment", "highlight"},
            )
            state["skipped"].append({"module": "clip.export", "reason": reason})
            return "skipped"
        service = self.service
        output_mode = str(params.get("output_mode") or "batch")
        effective_out_dir = str(params.get("out_dir") or state.get("out_dir", "") or "").strip()
        presets = clip_presets.all_presets(getattr(service.cfg.clip, "export_presets", None))
        try:
            valid_style_ids: set[str] | None = {
                str(row.get("id") or "") for row in service.style_list()
            }
        except Exception:  # noqa: BLE001
            valid_style_ids = None
        resolved, notes = clip_presets.resolve_clip_export_params(
            params,
            presets,
            service.cfg.clip,
            valid_style_ids=valid_style_ids,
        )
        for note in notes:
            logger.warning("project=%s %s", project_id, note)
            state["notes"].append(note)
        aspect = str(resolved["aspect"])
        mode = str(resolved["mode"])
        subtitle_mode = str(resolved["subtitle_mode"])
        style_id = str(resolved["style_id"])
        vertical_mode = str(resolved["vertical_mode"])
        crop_x = float(resolved["crop_x"]) / 100.0
        bgm = str(resolved["bgm"])
        bgm_volume = float(resolved["bgm_volume"]) / 100.0
        bgm_duck = bool(resolved["bgm_duck"])
        fade_ms = int(resolved["fade_ms"]) if bgm else -1
        hud_enabled = bool(resolved["hud_enabled"])
        hud_mode = str(resolved["hud_mode"])
        hud_style = str(resolved["hud_style"])
        hud_position = str(resolved["hud_position"])
        hud_duration_sec = float(resolved["hud_duration_sec"])
        loudnorm = bool(resolved["loudnorm"])
        write_chapters = bool(resolved["write_chapters"])
        strip_punctuation = bool(resolved["strip_punctuation"])
        skip_exported = _to_bool(params.get("skip_exported"), False)
        output_name = str(params.get("output_name") or "").strip()

        if aspect == "9x16" and vertical_mode == "follow":
            try:
                focus_res = service.clip_focus(project_id)
            except Exception:  # noqa: BLE001
                focus_res = {}
            if not bool((focus_res or {}).get("focus")):
                note = "切片视频导出（9:16 主体跟随）未检测到主体轨迹缓存，建议先执行「主体检测」"
                logger.warning("project=%s %s", project_id, note)
                state["notes"].append(note)

        if output_mode == "merged":
            res = service.clip_export_merged(
                project_id=project_id,
                candidate_ids=scope_ids,
                mode=mode,
                subtitle_mode=subtitle_mode,
                aspect=aspect,
                vertical_mode=vertical_mode,
                crop_x=crop_x,
                style_id=style_id,
                bgm=bgm,
                bgm_volume=bgm_volume,
                bgm_duck=bgm_duck,
                fade_ms=fade_ms,
                hud_enabled=hud_enabled,
                hud_mode=hud_mode,
                hud_style=hud_style,
                hud_position=hud_position,
                hud_duration_sec=hud_duration_sec,
                strip_punctuation=strip_punctuation,
                loudnorm=loudnorm,
                write_chapters=write_chapters,
                output_name=output_name,
                out_dir=effective_out_dir,
            )
            job = res.get("job") if isinstance(res, dict) else res
            done = self._wait_job(_job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError("CONFLICT", str(done.get("error_message") or "切片视频导出失败"))
            return "succeeded"

        res = service.clip_export_batch(
            project_id=project_id,
            candidate_ids=scope_ids,
            mode=mode,
            subtitle_mode=subtitle_mode,
            aspect=aspect,
            vertical_mode=vertical_mode,
            crop_x=crop_x,
            style_id=style_id,
            skip_exported=skip_exported,
            bgm=bgm,
            bgm_volume=bgm_volume,
            bgm_duck=bgm_duck,
            fade_ms=fade_ms,
            hud_enabled=hud_enabled,
            hud_mode=hud_mode,
            hud_style=hud_style,
            hud_position=hud_position,
            hud_duration_sec=hud_duration_sec,
            strip_punctuation=strip_punctuation,
            loudnorm=loudnorm,
            write_chapters=write_chapters,
            out_dir=effective_out_dir,
        )
        jobs = list((res or {}).get("jobs") or []) if isinstance(res, dict) else []
        if not jobs:
            return "succeeded"

        def _wait_one(item: Any) -> None:
            done = self._wait_job(_job_id(item))
            if str(done.get("status")) != "succeeded":
                raise WBError("CONFLICT", str(done.get("error_message") or "切片视频导出失败"))

        return self._run_batch_isolated(
            project_id,
            jobs,
            _wait_one,
            module="clip.export",
            label="切片视频导出",
            state=state,
        )

    def _clip_deliver_step(
        self, project_id: str, params: dict[str, Any], state: dict[str, Any]
    ) -> str:
        scope_ids = self._resolve_clip_scope(
            project_id,
            params,
            state,
            default_scope="chapters",
            eligible_kinds={"segment", "highlight"},
        )
        if not scope_ids:
            reason = self._empty_scope_reason(
                "clip.deliver",
                params,
                state,
                default_scope="chapters",
                eligible_kinds={"segment", "highlight"},
            )
            state["skipped"].append({"module": "clip.deliver", "reason": reason})
            return "skipped"
        channel = str(params.get("channel") or "jianying")
        place_in_app = _to_bool(params.get("place_in_app"), False)
        order_mode = str(params.get("order_mode") or "timeline")

        from video_workbench.core import nle

        multi_clip = bool(
            (nle.CHANNEL_CAPABILITIES.get(channel) or {}).get("capabilities", {}).get("multi_clip")
        )
        if multi_clip:
            res = self.service.clip_deliver(
                project_id=project_id,
                candidate_ids=scope_ids,
                channel=channel,
                place_in_app=place_in_app,
                order_mode=order_mode,
            )
            job = res.get("job") if isinstance(res, dict) else res
            done = self._wait_job(_job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError(
                    "CONFLICT", str(done.get("error_message") or "交付剪辑软件 (NLE) 失败")
                )
            return "succeeded"

        if len(scope_ids) == 1:
            res = self.service.clip_deliver(
                project_id=project_id,
                candidate_id=scope_ids[0],
                channel=channel,
                place_in_app=place_in_app,
            )
            job = res.get("job") if isinstance(res, dict) else res
            done = self._wait_job(_job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError(
                    "CONFLICT", str(done.get("error_message") or "交付剪辑软件 (NLE) 失败")
                )
            return "succeeded"

        def _one(cid: str) -> None:
            res = self.service.clip_deliver(
                project_id=project_id,
                candidate_id=cid,
                channel=channel,
                place_in_app=place_in_app,
            )
            job = res.get("job") if isinstance(res, dict) else res
            done = self._wait_job(_job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError(
                    "CONFLICT", str(done.get("error_message") or "交付剪辑软件 (NLE) 失败")
                )

        return self._run_batch_isolated(
            project_id,
            scope_ids,
            _one,
            module="clip.deliver",
            label="交付剪辑软件 (NLE)",
            state=state,
        )

    # -- 小工具 -----------------------------------------------------------

    def _wait_job(self, job_id: str) -> dict[str, Any]:
        """等一条子任务到终态，顺手把它的进度写回当前流水线槽。

        进度漏斗就架在这里，是因为**所有**模块方法最终都经过它——
        给每个模块各加一条回报路径，迟早会漏掉一个（漏掉的那个步骤在折叠栏里
        会一直停在 0%，看起来像卡死）。
        """
        if not job_id:
            raise WBError("CONFLICT", "没有拿到后台任务号")
        run = self._current_run()
        slot_key = run.current_slot() if run is not None else ""
        if run is not None and slot_key:
            run.attach_job(slot_key, job_id)
        deadline = time.time() + self.WAIT_TIMEOUT
        while True:
            job = self.service.jobs.get(job_id)
            status = str(job.get("status") or "")
            if run is not None and slot_key:
                run.note_child(slot_key, job)
            if status in ("succeeded", "failed", "canceled"):
                return job
            if run is not None and run.is_canceled():
                # 用户取消了整条流水线：别再等到超时，直接把当前步报出去。
                raise WBError("CANCELED", "流水线已取消")
            if time.time() >= deadline:
                raise WBError("CONFLICT", "等待后台任务超时")
            time.sleep(self.POLL_SECONDS)

    def _project_title(self, project_id: str, order: int = 0) -> str:
        """分组标题：多集时前面带序号，用户才知道"第几集"。

        序号只对多集有意义——单条项目前面挂个「01 ·」纯属噪音。
        """
        title = str(self._project(project_id).get("title") or "").strip() or str(project_id)
        if order > 0:
            return f"{order:02d} · {title}"
        return title

    def _project(self, project_id: str) -> dict[str, Any]:
        try:
            return self.service.repo.project_get(project_id) or {}
        except Exception:  # noqa: BLE001
            return {}

    def _source_path(self, project_id: str) -> str:
        try:
            return str(self.service._source_file_or_empty(project_id) or "")
        except Exception:  # noqa: BLE001
            return ""

    def _progress(
        self,
        project_id: str,
        mode_id: str,
        module: str,
        index: int,
        total: int,
        status: str,
        message: str = "",
    ) -> None:
        payload = {
            "project_id": project_id,
            "mode_id": mode_id,
            "module": module,
            "label": module_label(module),
            "index": index,
            "total": total,
            "status": status,
            "message": message,
        }
        try:
            self.service.events.emit("task_mode.progress", payload)
        except Exception:  # noqa: BLE001
            pass

    def _emit_pending(self) -> None:
        try:
            self.service.events.emit("task_mode.pending_merges", self.pending_merges())
        except Exception:  # noqa: BLE001
            pass

    def _emit_pending_reviews(self) -> None:
        try:
            self.service.events.emit("task_mode.pending_reviews", self.pending_reviews())
        except Exception:  # noqa: BLE001
            pass

    def _toast(self, text: str, level: str = "info") -> None:
        try:
            self.service.events.toast(text, level)
        except Exception:  # noqa: BLE001
            pass


def _job_id(job: Any) -> str:
    if isinstance(job, dict):
        return str(job.get("id") or job.get("job_id") or "")
    return str(job or "")


def _public_pending(pending: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in pending.items() if key != "post_steps"}


def _public_review(item: dict[str, Any]) -> dict[str, Any]:
    raw_details = item.get("remaining_step_details")
    if isinstance(raw_details, list):
        details = [dict(d) for d in raw_details if isinstance(d, dict)]
    else:
        details = _build_remaining_step_details(list(item.get("post_steps") or []))
    return {
        "review_id": str(item.get("review_id") or ""),
        "pipeline_id": str(item.get("pipeline_id") or ""),
        "project_id": str(item.get("project_id") or ""),
        "project_title": str(item.get("project_title") or ""),
        "candidate_count": int(item.get("candidate_count") or 0),
        "remaining_steps": list(item.get("remaining_steps") or []),
        "remaining_labels": list(item.get("remaining_labels") or []),
        "remaining_step_details": details,
        "mode_id": str(item.get("mode_id") or ""),
        "created_at": str(item.get("created_at") or ""),
    }


def _extract_reused_project_ids(payload: Any) -> set[str]:
    """结果 items 里 reused=True 的成功项目 id（D7-6b 的按项目粒度 skip_existing）。"""
    out: set[str] = set()
    if not isinstance(payload, dict):
        return out
    items = payload.get("items")
    if not isinstance(items, list):
        return out
    for item in items:
        if not isinstance(item, dict) or item.get("reused") is not True:
            continue
        if item.get("status") is not None and str(item.get("status")) != "succeeded":
            continue
        pid = item.get("project_id")
        if pid:
            out.add(str(pid))
    return out


def _extract_project_ids(payload: Any) -> list[str]:
    """从下载/导入的返回里挖出项目 id，兼容几种历史形状。"""
    if not isinstance(payload, dict):
        return []
    for key in ("imported", "projects", "project_ids", "ids", "created", "items"):
        value = payload.get(key)
        if not isinstance(value, list):
            continue
        out: list[str] = []
        for item in value:
            if isinstance(item, str):
                out.append(item)
            elif isinstance(item, dict):
                # 部分失败的下载批次里，失败项也带 project_id（可能是空壳）。
                # 只认真正成功的条目，别把没下完的项目塞给后续流水线。
                status = item.get("status")
                if status is not None and str(status) != "succeeded":
                    continue
                pid = item.get("id") or item.get("project_id")
                if pid:
                    out.append(str(pid))
        if out:
            return out
    skipped = payload.get("skipped")
    if isinstance(skipped, list):
        out = []
        for item in skipped:
            if isinstance(item, dict):
                pid = item.get("project_id") or item.get("id")
                if pid:
                    out.append(str(pid))
        if out:
            return out
    pid = payload.get("project_id") or payload.get("id")
    return [str(pid)] if pid else []


def _model_spec(name: str | None) -> str | None:
    """模型名归一化：拿不到 models 模块时回 None，让转录自己去报错。"""
    try:
        from video_workbench.infra import models as models_mod
    except Exception:  # noqa: BLE001
        return None
    try:
        return models_mod.spec(name or models_mod.DEFAULT_MODEL).name
    except Exception:  # noqa: BLE001
        return None


def _model_ready(service: Any, name: str) -> bool:
    try:
        from video_workbench.infra import models as models_mod
    except Exception:  # noqa: BLE001
        return True
    try:
        return bool(models_mod.is_downloaded(service.cfg.models_root, name))
    except Exception:  # noqa: BLE001
        return True
