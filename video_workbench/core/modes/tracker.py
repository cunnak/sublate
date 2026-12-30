"""Parent ``pipeline.run`` tracker: snapshot serialization, push throttling, and finish."""

from __future__ import annotations

import contextlib
import copy
import threading
import time
from typing import Any

from video_workbench.app.jobs import PIPELINE_JOB_TYPE
from video_workbench.core.modes._proxy import _TM
from video_workbench.core.modes.tracker_state import PipelineRunTrackerStateMixin


class PipelineRunTracker(PipelineRunTrackerStateMixin):
    """一条 pipeline.run 父任务的实时步骤快照。

    **为什么快照要自包含。** 前端拿到 job.updated 就要能立刻画出折叠栏，
    不能再回头查子任务（子任务可能已被清理、也可能根本没起来）。所以父任务自己
    持有全部步骤槽，子任务只是往槽里写进度。

    **为什么由协调器自己写库。** 走 JobManager.submit 的话，waiting_merge
    能挂几小时，会把 JobManager.shutdown() 一起拖住。这里只借 repo 写行、
    借 events 推事件，不占任务线程、不占信号量。
    """

    def __init__(
        self,
        coordinator: Any,
        pipeline_id: str,
        *,
        mode_id: str = "",
        mode_name: str = "",
        source_kind: str = "",
        title: str = "",
        collection_title: str = "",
        out_dir: str = "",
        steps: list[dict[str, Any]] | None = None,
        project_ids: list[str] | None = None,
        download_job_id: str = "",
        resumed_from: str = "",
    ) -> None:
        self.coordinator = coordinator
        self.service = coordinator.service
        self.pipeline_id = str(pipeline_id)
        self.mode_id = str(mode_id or "")
        self.mode_name = str(mode_name or "")
        self.source_kind = str(source_kind or "")
        self.title = str(title or "")
        self.collection_title = str(collection_title or "")
        self.out_dir = str(out_dir or "")
        self.steps = [dict(step) for step in (steps or [])]
        self.project_ids = [str(pid) for pid in (project_ids or []) if str(pid).strip()]
        self.download_job_id = str(download_job_id or "")
        self.resumed_from = str(resumed_from or "")
        self.groups: list[dict[str, Any]] = []
        self._index: dict[str, dict[str, Any]] = {}
        self._batches: dict[str, dict[str, Any]] = {}
        self.child_job_ids: list[str] = []
        self.waiting_merge = False
        self.pending_merge_id = ""
        self.waiting_reviews: dict[str, dict[str, Any]] = {}
        self.review_contexts: dict[str, dict[str, Any]] = {}
        self.partial_ok = False
        self.canceled = threading.Event()
        self.inherited: dict[str, set[str]] = {}
        # D7-6b：下载复用（reused=True）的项目才按项目粒度跳过已有产物，
        # 同批新下载的项目照常执行。_watch_download 在 add_projects 后填入。
        self.skip_existing_project_ids: set[str] = set()
        self.collections_done: set[str] = set()
        self.review_selections: dict[str, list[str]] = {}
        self._lock = threading.RLock()
        self._write_lock = threading.Lock()
        self._local = threading.local()
        self._last_push = 0.0
        # 本流水线派出去的后台线程。父任务要等它们全部收尾才判终态，
        # 而协调器的 _threads 是全局的（还混着别的流水线），不能拿来判。
        self.threads: list[threading.Thread] = []
        self._inflight = 0
        self._started = False
        self.finished = False
        self._build_groups()

    def attach_job(self, slot_key: str, job_id: str) -> None:
        """子任务号进槽，同时并进 child_job_ids（前端靠它去重折叠）。"""
        slot = self._index.get(str(slot_key))
        if slot is None or not job_id:
            return
        with self._lock:
            slot["job_id"] = str(job_id)
            if str(job_id) not in self.child_job_ids:
                self.child_job_ids.append(str(job_id))

    def note_extra_job(self, job_id: str) -> None:
        """把一个不属于当前槽的任务号并进 child_job_ids（模型下载这类旁路任务）。

        为什么要并进去：取消整条流水线是按 child_job_ids 逐个 cancel 的，
        漏掉谁，谁就会在用户点了取消之后继续在后台跑。
        """
        job_id = str(job_id or "")
        if not job_id:
            return
        with self._lock:
            if job_id not in self.child_job_ids:
                self.child_job_ids.append(job_id)
        self.push()

    def set_download_job(self, job_id: str) -> None:
        """下载发起的流水线复用到已有 run 时，把下载批次号补进快照。

        为什么需要这一手：download_start 先建父卡、再派批次，两者之间隔着一次
        jobs.submit；如果这一轮复用的是同 pipeline_id 的旧 run（重试/重入），
        run.download_job_id 是空的，快照里「批量下载」那一格就没有子任务号，
        前端既画不出进度也给不出取消入口。
        """
        job_id = str(job_id or "")
        if not job_id:
            return
        with self._lock:
            self.download_job_id = job_id
            if job_id not in self.child_job_ids:
                self.child_job_ids.append(job_id)
        slot = self.find_slot(_TM._SHARED_DOWNLOAD_KEY, "download.batch")
        if slot is not None:
            with self._lock:
                slot["job_id"] = job_id
        self.push(force=True)

    def note_child(self, slot_key: str, job: dict[str, Any]) -> None:
        """把子任务此刻的读数写回槽。轮询期间每圈都调，节流交给 push。"""
        slot = self._index.get(str(slot_key))
        if slot is None:
            return
        if self._note_batch_child(slot_key, job):
            return
        job_id = str(job.get("id") or "")
        status = str(job.get("status") or "")
        with self._lock:
            if job_id and job_id != slot.get("job_id"):
                slot["job_id"] = job_id
                if job_id not in self.child_job_ids:
                    self.child_job_ids.append(job_id)
            if status and status != slot.get("status"):
                slot["status"] = status
            if status == "succeeded":
                slot["progress"] = 1.0
            elif status in ("running", "queued"):
                slot["progress"] = max(0.0, min(1.0, float(job.get("progress") or 0.0)))
            slot["stage"] = _TM._localize_skip_reason(str(job.get("stage") or ""))
            if status == "failed":
                slot["error_message"] = str(job.get("error_message") or "")
            slot["can_cancel"] = status in ("running", "queued")
        self.push()

    def current_slot(self) -> str:
        return str(getattr(self._local, "slot", "") or "")

    def inherited_for(self, project_id: str) -> set[str]:
        return self.inherited.get(str(project_id), set())

    def skip_group(self, project_id: str, reason: str) -> None:
        """整组标跳过（续跑时发现这个项目的源已经不在了）。

        用 skipped 而不是 failed：源被删是「这件事现在做不了」，不是「做了但错了」；
        而且 skipped 在等权进度里算满分，父条不会永远停在半路。
        """
        with self._lock:
            for group in self.groups:
                if group["project_id"] != str(project_id):
                    continue
                for slot in group["steps"]:
                    if str(slot.get("status")) in ("pending", "queued", "running"):
                        slot["status"] = "skipped"
                        slot["progress"] = 1.0
                        slot["error_message"] = str(reason)
                        slot["can_cancel"] = False
        self.push(force=True)

    def inherit(self, project_id: str, module: str, *, job_id: str = "") -> None:
        """续跑时继承「上次已经成功」的步骤：槽标成功，本次不再执行。

        group_key 不能直接用 project_id：合并产物那一步的槽挂在 merged 组下，
        按 project_id 找会静默找不到，于是「上次已完成」只剩内部集合生效、
        折叠栏里那一格还是 pending。
        保留原 ``job_id`` 让继承步同样支持单步重跑。
        """
        self.inherited.setdefault(str(project_id), set()).add(str(module))
        slot = self.find_slot(self.group_key_for(str(project_id)), str(module))
        if slot is not None:
            clean_jid = str(job_id or "").strip()
            with self._lock:
                slot["status"] = "succeeded"
                slot["progress"] = 1.0
                slot["stage"] = "上次已完成"
                if clean_jid:
                    slot["job_id"] = clean_jid

    def enter_waiting_merge(self, pending_id: str) -> None:
        """D6-W1：父卡**保持 running**，只是快照里多一个 waiting_merge。

        为什么不是 failed、也不是新状态：合并要用户点一下才继续，
        它不是失败（还能继续）也不是成功（后面还有步骤）。
        """
        with self._lock:
            self.waiting_merge = True
            self.pending_merge_id = str(pending_id or "")
        self.mark(_TM._SHARED_MERGE_KEY, "merge.run", status="waiting_merge", progress=0.0)

    def leave_waiting_merge(self) -> None:
        with self._lock:
            self.waiting_merge = False
            self.pending_merge_id = ""
        self.push(force=True)

    def enter_waiting_review(
        self,
        project_id: str,
        review_item: dict[str, Any],
        review_context: dict[str, Any] | None = None,
    ) -> None:
        with self._lock:
            self.waiting_reviews[str(project_id)] = dict(review_item)
            if review_context is not None:
                rid = str(review_context.get("review_id") or review_item.get("review_id") or "")
                if rid:
                    self.review_contexts[rid] = _TM._serialize_review_context(review_context)
        self._local.slot = ""
        self.mark(
            self.group_key_for(project_id),
            "clip.review",
            status="waiting_review",
            progress=0.0,
            stage="等待人工挑片确认",
            can_cancel=False,
            can_retry=False,
        )

    def leave_waiting_review(
        self,
        project_id: str,
        *,
        status: str = "succeeded",
        stage: str = "",
        review_id: str = "",
    ) -> None:
        with self._lock:
            self.waiting_reviews.pop(str(project_id), None)
            if review_id:
                self.review_contexts.pop(str(review_id), None)
            for rid in [
                key
                for key, ctx in self.review_contexts.items()
                if str(ctx.get("project_id") or "") == str(project_id)
            ]:
                self.review_contexts.pop(rid, None)
            slot = self.find_slot(self.group_key_for(project_id), "clip.review")
            if slot is not None:
                slot["status"] = str(status)
                slot["progress"] = 1.0 if status in ("succeeded", "skipped") else 0.0
                slot["stage"] = str(stage or "")
                slot["can_cancel"] = False
                slot["can_retry"] = False
        self.push(force=True)

    def restore_from_snapshot(self, snapshot: dict[str, Any]) -> None:
        """从落库的 result_json 快照重建内存分组与槽位索引（D4 跨重启恢复）。"""
        raw_groups = snapshot.get("groups")
        with self._lock:
            if isinstance(raw_groups, list) and raw_groups:
                restored_groups: list[dict[str, Any]] = []
                restored_index: dict[str, dict[str, Any]] = {}
                for group in raw_groups:
                    if not isinstance(group, dict):
                        continue
                    group_key = str(group.get("group_key") or "")
                    slots: list[dict[str, Any]] = []
                    for raw_slot in group.get("steps") or []:
                        if not isinstance(raw_slot, dict):
                            continue
                        slot = copy.deepcopy(raw_slot)
                        module = str(slot.get("module") or "")
                        slot["_key"] = f"{group_key}|{module}"
                        slots.append(slot)
                        restored_index[slot["_key"]] = slot
                    restored_groups.append(
                        {
                            "group_key": group_key,
                            "title": str(group.get("title") or group_key),
                            "project_id": str(group.get("project_id") or ""),
                            "steps": slots,
                        }
                    )
                if restored_groups:
                    self.groups = restored_groups
                    self._index = restored_index
            self.child_job_ids = list(
                dict.fromkeys(str(cid) for cid in (snapshot.get("child_job_ids") or []) if str(cid))
            )
            self.partial_ok = bool(snapshot.get("partial_ok"))
            raw_selections = snapshot.get("review_selections")
            if isinstance(raw_selections, dict):
                self.review_selections = {
                    str(pid): [str(cid) for cid in (ids or []) if str(cid)]
                    for pid, ids in raw_selections.items()
                    if str(pid) and isinstance(ids, list)
                }
            self._started = True

    def skip_steps_after(self, project_id: str, after_module: str, reason: str) -> None:
        target_group = self.group_key_for(project_id)
        with self._lock:
            for group in self.groups:
                if group["group_key"] != target_group:
                    continue
                passed = False
                for slot in group["steps"]:
                    if not passed:
                        if str(slot.get("module") or "") == str(after_module):
                            passed = True
                        continue
                    if str(slot.get("status") or "") in (
                        "pending",
                        "queued",
                        "running",
                        "waiting_review",
                    ):
                        slot["status"] = "skipped"
                        slot["progress"] = 1.0
                        slot["stage"] = str(reason or "")
                        slot["can_cancel"] = False
        self.push(force=True)

    def merged_project(self, project_id: str, title: str = "") -> None:
        """合并产物导入成项目之后，把成片分组挂到真实 project_id 上。"""
        with self._lock:
            for group in self.groups:
                if group["group_key"] == _TM._MERGED_GROUP_KEY:
                    group["project_id"] = str(project_id)
                    if title:
                        group["title"] = str(title)
                    for slot in group["steps"]:
                        slot["project_id"] = str(project_id)
        self.mark(_TM._SHARED_MERGE_KEY, "merge.run", status="succeeded", progress=1.0)

    def slots(self) -> list[dict[str, Any]]:
        with self._lock:
            return [slot for group in self.groups for slot in group["steps"]]

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            groups = [
                {
                    "group_key": group["group_key"],
                    "title": group["title"],
                    "project_id": group["project_id"],
                    "steps": [
                        {key: value for key, value in slot.items() if key != "_key"}
                        for slot in group["steps"]
                    ],
                }
                for group in self.groups
            ]
            child_job_ids = list(dict.fromkeys(self.child_job_ids))
            waiting_merge = bool(self.waiting_merge)
            pending_merge_id = str(self.pending_merge_id or "")
            waiting_review_items = sorted(
                (dict(item) for item in self.waiting_reviews.values()),
                key=lambda item: str(item.get("created_at") or ""),
            )
            review_contexts = {
                str(rid): _TM._serialize_review_context(ctx)
                for rid, ctx in self.review_contexts.items()
                if str(rid)
            }
            partial_ok = bool(self.partial_ok)
            review_selections = {
                str(pid): list(ids or [])
                for pid, ids in self.review_selections.items()
                if str(pid)
            }
        slots = [slot for group in groups for slot in group["steps"]]
        return {
            "schema_version": _TM._PIPELINE_SCHEMA_VERSION,
            "mode_id": self.mode_id,
            "mode_name": self.mode_name,
            "waiting_merge": waiting_merge,
            "pending_merge_id": pending_merge_id,
            "waiting_review": bool(waiting_review_items),
            "pending_reviews": list(waiting_review_items),
            "review_contexts": review_contexts,
            "partial_ok": partial_ok,
            "review_selections": review_selections,
            "summary": _TM._summary_of(slots),
            "child_job_ids": child_job_ids,
            "groups": groups,
        }

    def stage_text(self) -> str:
        with self._lock:
            waiting_merge = bool(self.waiting_merge)
            waiting_review = bool(self.waiting_reviews)
        return _TM._pipeline_stage(
            self.slots(),
            waiting_merge=waiting_merge,
            waiting_review=waiting_review,
            canceled=self.canceled.is_set(),
        )

    def progress(self) -> float:
        return _TM._overall_progress(self.slots())

    def push(self, *, force: bool = False) -> None:
        """写库 + 推 job.updated。节流只压「进行中」的心跳，不压状态跃迁。"""
        with self._write_lock:
            if self.finished:
                return
            now = time.time()
            if not force and now - self._last_push < _TM._PIPELINE_PUSH_SECONDS:
                return
            self._last_push = now
            guard_fn = getattr(self.coordinator, "_pipeline_state_guard", None)
            guard = guard_fn(self.pipeline_id) if callable(guard_fn) else contextlib.nullcontext()
            with guard:
                snapshot = self.snapshot()
                stage = self.stage_text()
                progress = self.progress()
                try:
                    self.service.repo.job_update(
                        self.pipeline_id,
                        status="running",
                        stage=stage,
                        progress=progress,
                        result=snapshot,
                    )
                except Exception as exc:  # noqa: BLE001 - 写不进去不该打断流水线
                    _TM.logger.warning("流水线快照写入失败（%s）：%s", self.pipeline_id, _TM._err_text(exc))
                    return
        self._emit("job.updated", "running", stage, progress, snapshot)

    def _emit(
        self, event: str, status: str, stage: str, progress: float, snapshot: dict[str, Any]
    ) -> None:
        payload = {
            "id": self.pipeline_id,
            "type": PIPELINE_JOB_TYPE,
            "pipeline_id": self.pipeline_id,
            "status": status,
            "stage": stage,
            "progress": progress,
            "result": snapshot,
        }
        try:
            self.service.events.emit(event, payload)
        except Exception as exc:  # noqa: BLE001
            _TM.logger.warning("流水线事件推送失败（%s）：%s", self.pipeline_id, _TM._err_text(exc))

    def finish(
        self, status: str = "auto", *, error_code: str = "", error_message: str = ""
    ) -> None:
        """收尾：判终态、写终值、推 job.finished。

        status="auto" 时终态由快照自己判——**判据只有一条：有没有任何一步成功**。
        有成功步 = 用户拿到了部分产出（PIPELINE_PARTIAL，值得看一眼）；
        一步没成 = 整条白跑（PIPELINE_FAILED）。调用方不该自己算这个，
        否则"取消"与"失败"会按调用点不同而漂移。
        """
        with self._write_lock:
            guard_fn = getattr(self.coordinator, "_pipeline_state_guard", None)
            guard = guard_fn(self.pipeline_id) if callable(guard_fn) else contextlib.nullcontext()
            with guard:
                with self._lock:
                    if self.finished:
                        return
                    self.finished = True
                    self.waiting_merge = False
                    self.pending_merge_id = ""
                    self.waiting_reviews.clear()
                    self.review_contexts.clear()
                snapshot = self.snapshot()
                summary = snapshot["summary"]
                if status == "auto":
                    if self.canceled.is_set():
                        status = "canceled"
                    elif summary["failed"] or summary["canceled"]:
                        status = "failed"
                    else:
                        status = "succeeded"
                if not error_code:
                    if status == "succeeded":
                        error_code = ""
                    elif status == "canceled":
                        error_code = "CANCELED"
                        error_message = error_message or "已取消"
                    elif summary["failed"]:
                        # 判据只有「有没有任何一步真的成功」。只有跳过（比如前置失败导致
                        # 整条链都跳过）不算部分完成——用户什么都没拿到，说「部分完成」
                        # 只会让他去翻一个空文件夹。
                        if summary["succeeded"]:
                            error_code = "PIPELINE_PARTIAL"
                            self.partial_ok = True
                            snapshot["partial_ok"] = True
                            error_message = error_message or (
                                f"部分完成：{summary['succeeded']}/{summary['total']} 步成功，"
                                f"{summary['failed']} 步失败"
                            )
                        else:
                            error_code = "PIPELINE_FAILED"
                            first = next(
                                (slot for slot in self.slots() if str(slot.get("status")) == "failed"),
                                {},
                            )
                            error_message = error_message or str(
                                first.get("error_message") or "流水线失败"
                            )
                progress = 1.0 if status == "succeeded" else _TM._overall_progress(self.slots())
                stage = _TM._pipeline_stage(
                    self.slots(), waiting_merge=False, canceled=status == "canceled"
                )
                try:
                    self.service.repo.job_update(
                        self.pipeline_id,
                        status=status,
                        stage=stage,
                        progress=progress,
                        result=snapshot,
                        error_code=error_code or None,
                        error_message=error_message or None,
                    )
                except Exception as exc:  # noqa: BLE001
                    _TM.logger.warning("流水线终态写入失败（%s）：%s", self.pipeline_id, _TM._err_text(exc))
        try:
            self.service.events.emit(
                "job.finished",
                {
                    "id": self.pipeline_id,
                    "type": PIPELINE_JOB_TYPE,
                    "pipeline_id": self.pipeline_id,
                    "status": status,
                    "stage": stage,
                    "progress": progress,
                    "result": snapshot,
                    "error_code": error_code,
                    "error_message": error_message,
                },
            )
        except Exception as exc:  # noqa: BLE001
            _TM.logger.warning("流水线收尾事件推送失败（%s）：%s", self.pipeline_id, _TM._err_text(exc))
