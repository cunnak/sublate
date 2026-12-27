"""Dynamic proxy resolving module-level globals from ``video_workbench.core.task_modes``.

Keeps monkeypatching against ``video_workbench.core.task_modes`` (for example
``_model_ready``, ``logger``, or catalog helpers) effective across every
submodule under ``video_workbench.core.modes`` without string ``importlib``.
"""

from __future__ import annotations

import sys
from typing import Any


class _TaskModesProxy:
    def __getattr__(self, name: str) -> Any:
        mod = sys.modules.get("video_workbench.core.task_modes")
        if mod is None:
            from video_workbench.core import task_modes as mod
        return getattr(mod, name)


_TM = _TaskModesProxy()
