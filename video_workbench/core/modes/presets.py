"""Built-in task mode presets and front-end catalog views."""

from __future__ import annotations

from typing import Any

from video_workbench.core.modes._proxy import _TM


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
    for mode in _TM.BUILTIN_TASK_MODES:
        if mode["id"] == mode_id:
            return mode
    return None


def all_modes(custom_modes: Any = None) -> list[dict[str, Any]]:
    """内置 + 自定义，自定义排后面（内置是稳定参照，不随用户改动浮动）。"""
    out = [dict(mode) for mode in _TM.BUILTIN_TASK_MODES]
    for item in custom_modes or []:
        if isinstance(item, dict):
            out.append(
                {
                    "id": str(item.get("id") or ""),
                    "name": str(item.get("name") or ""),
                    "desc": str(item.get("desc") or ""),
                    "steps": _TM.normalize_steps(item.get("steps") or []),
                    "builtin": False,
                }
            )
    return out


def modules_view() -> list[dict[str, Any]]:
    """给前端的模块目录（顺序即 MODULE_ORDER）。"""
    out: list[dict[str, Any]] = []
    for module in _TM.MODULE_ORDER:
        spec = _TM.MODULE_SPECS[module]
        out.append(
            {
                "module": module,
                "group": spec["group"],
                "label": spec["label"],
                "desc": spec["desc"],
                "requires": list(spec["requires"]),
                "manual": bool(spec["manual"]),
                "params": spec["params"],
                "default_params": _TM.default_params(module),
            }
        )
    return out
