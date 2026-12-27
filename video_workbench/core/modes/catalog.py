"""Merged module specification catalog and basic lookup helpers."""

from __future__ import annotations

from typing import Any

from video_workbench.app.errors import WBError
from video_workbench.core.modes._proxy import _TM
from video_workbench.core.modes.specs_clip import CLIP_MODULE_SPECS
from video_workbench.core.modes.specs_core import CORE_MODULE_SPECS

MODULE_SPECS: dict[str, dict[str, Any]] = {
    **CORE_MODULE_SPECS,
    **CLIP_MODULE_SPECS,
}


def default_params(module: str) -> dict[str, Any]:
    """取某模块的默认参数（只保留有默认值的键）。"""
    spec = _TM.MODULE_SPECS.get(module)
    if not spec:
        raise WBError("VALIDATION", f"未知模块「{module}」")
    out: dict[str, Any] = {}
    for key, meta in (spec.get("params") or {}).items():
        if "default" in meta:
            out[key] = meta["default"]
    return out


def module_label(module: str) -> str:
    spec = _TM.MODULE_SPECS.get(module)
    return str((spec or {}).get("label") or module)
