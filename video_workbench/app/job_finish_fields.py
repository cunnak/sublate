"""JobManager 收尾字段的纯辅助：数据库已关时的日志与 meta 回填。"""

from __future__ import annotations

import logging
from typing import Any, Callable

_LOGGER = logging.getLogger("video_workbench.jobs")


def log_repo_closed(
    job_id: str,
    status: str,
    error: dict[str, Any] | None,
    logger: Callable[[str], Any] | None,
    prefix: str,
) -> None:
    if logger is not None:
        try:
            logger(
                f"{prefix}收尾没写进库（程序正在退出）："
                f"status={status} code={(error or {}).get('code') or '-'}"
            )
        except Exception:  # noqa: BLE001 - 日志不能反过来把退出路径搞挂
            pass
    _LOGGER.warning(
        "任务 %s 收尾时数据库已关闭，状态没写进库（status=%s code=%s）",
        job_id,
        status,
        (error or {}).get("code"),
    )


def fill_finished_job(
    job: Any, job_id: str, status: str, meta: dict[str, Any]
) -> dict[str, Any]:
    if not isinstance(job, dict) or not job:
        job = {}
    if meta:
        job.setdefault("id", job_id)
        if not job.get("type"):
            job["type"] = str(meta.get("type") or "")
        if job.get("project_id") in (None, ""):
            job["project_id"] = meta.get("project_id")
        if not isinstance(job.get("payload"), dict) or not job.get("payload"):
            job["payload"] = dict(meta.get("payload") or {})
        if not job.get("status"):
            job["status"] = status
    return job
