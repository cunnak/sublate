"""Job polling, project lookup, progress events, and toast helpers."""

from __future__ import annotations

import time
from typing import Any

from video_workbench.app.errors import WBError

from video_workbench.core.modes._proxy import _TM


class CoordHelpersMixin:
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
            "label": _TM.module_label(module),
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
