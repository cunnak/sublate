"""Module catalog metadata, parameter builders, and review-context helpers."""

from __future__ import annotations

import copy
from typing import Any

from video_workbench.core.modes._proxy import _TM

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
        spec = _TM.MODULE_SPECS.get(mod_id) or {}
        scope_spec = (spec.get("params") or {}).get("scope")
        default_scope = str(scope_spec.get("default") or "") if isinstance(scope_spec, dict) else ""
        resolved_scope = str(params.get("scope") or default_scope).strip()
        details.append(
            {
                "module": mod_id,
                "label": _TM.module_label(mod_id),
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
