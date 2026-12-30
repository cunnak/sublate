"""Quiet export queue projection and keyframe offset copy."""
from __future__ import annotations

from typing import Any

#: 对外字段（顺序即 `ExportQueueItem` 的声明顺序）。
ITEM_KEYS = (
    "id",
    "project_id",
    "title",
    "status",
    "progress",
    "estimated_bytes",
    "output_path",
    "encoder",
    "error_code",
    "error_message",
)
#: 允许由 `update()` 改的内部字段（其余只能由队列自己动）。
_EDITABLE = frozenset(
    {"status", "progress", "encoder", "error_code", "error_message", "estimated_bytes"}
)


def item_view(item: dict[str, Any]) -> dict[str, Any]:
    """内部条目 → `ExportQueueItem`。`force_software` 恒为布尔（可选字段给足值）。"""
    view = {key: item.get(key) for key in ITEM_KEYS}
    view["progress"] = max(0, min(100, int(item.get("progress") or 0)))
    view["estimated_bytes"] = (
        None if item.get("estimated_bytes") is None else int(item["estimated_bytes"])
    )
    view["force_software"] = bool(item.get("force_software"))
    return view


def offset_note(mode: str, delta_ms: int) -> str:
    """导出结果上要多写一句人话，别让用户以为快速模式切得准。"""
    if mode != "fast":
        return ""
    if delta_ms == 0:
        return "快速模式：这次切点正好落在关键帧上，时长与要求一致"
    if delta_ms > 0:
        return f"快速模式：成片比要求长 {delta_ms} ms（切点吸到关键帧，开头会多带一点）"
    return f"快速模式：成片比要求短 {-delta_ms} ms（片尾吸到关键帧）"
