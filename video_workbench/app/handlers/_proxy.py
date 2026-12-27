"""Dynamic proxy to module-level bindings on ``video_workbench.app.service``.

Keeps ``monkeypatch.setattr(service_mod, "<sym>", ...)`` working transparently
across all extracted domain handler mixins without circular imports.
"""

from __future__ import annotations

import sys
from typing import Any


class _ServiceProxy:
    __slots__ = ()

    def __getattr__(self, name: str) -> Any:
        mod = sys.modules.get("video_workbench.app.service")
        if mod is None:
            from video_workbench.app import service as mod
        return getattr(mod, name)


_S = _ServiceProxy()
