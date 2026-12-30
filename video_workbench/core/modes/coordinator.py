"""PipelineCoordinator assembled from cohesive domain mixins."""

from __future__ import annotations

import threading
from contextlib import contextmanager
from typing import Any

from video_workbench.core.modes.coord_batch import CoordBatchMixin
from video_workbench.core.modes.coord_clip import CoordClipMixin
from video_workbench.core.modes.coord_entry import CoordEntryMixin
from video_workbench.core.modes.coord_export import CoordExportMixin
from video_workbench.core.modes.coord_helpers import CoordHelpersMixin
from video_workbench.core.modes.coord_lifecycle import CoordLifecycleMixin
from video_workbench.core.modes.coord_restore import CoordRestoreMixin
from video_workbench.core.modes.coord_resume import CoordResumeMixin
from video_workbench.core.modes.coord_runner import CoordRunnerMixin
from video_workbench.core.modes.coord_stages import CoordStagesMixin
from video_workbench.core.modes.coord_step_rerun import CoordStepRerunMixin
from video_workbench.core.modes.coord_step_rerun_redispatch import CoordStepRerunRedispatchMixin
from video_workbench.core.modes.tracker import PipelineRunTracker


class PipelineCoordinator(
    CoordEntryMixin,
    CoordRestoreMixin,
    CoordLifecycleMixin,
    CoordResumeMixin,
    CoordStepRerunRedispatchMixin,
    CoordStepRerunMixin,
    CoordBatchMixin,
    CoordRunnerMixin,
    CoordStagesMixin,
    CoordClipMixin,
    CoordExportMixin,
    CoordHelpersMixin,
):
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
        self._state_locks: dict[str, list[Any]] = {}
        self._legacy_collections_done: set[str] = set()
        # 活跃流水线：pipeline_id -> PipelineRunTracker。**只在内存里**：
        # 进程重启后这些父任务由 repo.job_mark_interrupted() 标中断，
        # 想接着跑得走 resume_pipeline（它从库里那份快照重建）。
        self._runs: dict[str, PipelineRunTracker] = {}
        self._closed = False

    @contextmanager
    def _pipeline_state_guard(self, pipeline_id: str):
        """按 pipeline_id 串行化对父任务 result 快照的读-改-写。"""
        pid = str(pipeline_id or "")
        if not pid:
            yield
            return
        with self._lock:
            entry = self._state_locks.get(pid)
            if entry is None:
                entry = [threading.RLock(), 0]
                self._state_locks[pid] = entry
            entry[1] += 1
            lock = entry[0]
        lock.acquire()
        try:
            yield
        finally:
            lock.release()
            with self._lock:
                entry[1] -= 1
                if entry[1] <= 0 and self._state_locks.get(pid) is entry:
                    self._state_locks.pop(pid, None)
