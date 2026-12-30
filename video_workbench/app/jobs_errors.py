"""Terminal job error classification."""
from __future__ import annotations

import traceback
from typing import Any

from video_workbench.app.errors import WBError


def classify_job_failure(exc: Exception, was_canceled: bool) -> tuple[str, dict[str, Any], dict[str, Any] | None]:
    """Map a worker exception to status, public error and optional partial result."""
    if isinstance(exc, WBError):
        canceled = exc.code == "CANCELED" or was_canceled
        if canceled:
            message = exc.message if exc.code == "CANCELED" else "任务已取消"
            return "canceled", {"code": "CANCELED", "message": message}, None
        partial = exc.detail if exc.code == "ALL_FAILED" and isinstance(exc.detail, dict) else None
        return "failed", exc.to_payload(), partial
    if was_canceled:
        return "canceled", {"code": "CANCELED", "message": "任务已取消"}, None
    detail = traceback.format_exc()
    return "failed", {
        "code": "INTERNAL",
        "message": str(exc) or exc.__class__.__name__,
        "detail": detail,
    }, None
