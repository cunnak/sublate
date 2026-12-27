"""Group construction and slot-state transitions for ``PipelineRunTracker``."""

from __future__ import annotations

import threading
from typing import Any

from video_workbench.core.modes._proxy import _TM


class PipelineRunTrackerStateMixin:
    """Slot lifecycle, group layout, and cancellation state helpers."""

    def _merge_index(self) -> int:
        return next((i for i, step in enumerate(self.steps) if step["module"] == "merge.run"), -1)

    def _pre_steps(self) -> list[dict[str, Any]]:
        index = self._merge_index()
        return self.steps[:index] if index >= 0 else list(self.steps)

    def _post_steps(self) -> list[dict[str, Any]]:
        index = self._merge_index()
        return self.steps[index + 1 :] if index >= 0 else []

    def _wants_collection(self) -> bool:
        return len(self.project_ids) >= 2 and any(
            step["module"] == "summary.collection" for step in self._pre_steps()
        )

    def _build_groups(self) -> None:
        """按项目数 / 步骤形状铺出全部槽，**一开跑就全在快照里**。

        先铺骨架再填状态，是为了让「还没开始的步骤」也出现在折叠栏里——
        只显示已经发生的步骤，用户看不到这条路还剩几步。

        下载发起时项目还不存在，所以这张图必须能被重建：add_projects()
        拿到真实项目后再铺一遍，已经跑过的槽按 step_key 原地接回。
        """
        reused = {str(slot["_key"]): slot for slot in self.slots()}
        self.groups = []
        self._index = {}

        if self.source_kind == "download":
            slot = self._make_slot(
                reused,
                _TM._SHARED_DOWNLOAD_KEY,
                "download.batch",
                "批量下载",
                status="running",
            )
            if self.download_job_id:
                slot["job_id"] = self.download_job_id
                if self.download_job_id not in self.child_job_ids:
                    self.child_job_ids.append(self.download_job_id)
            self._add_group(_TM._SHARED_DOWNLOAD_KEY, "素材获取", "", [slot])

        per_project = [step for step in self._pre_steps() if step["module"] != "summary.collection"]
        step_total = len(per_project)
        for order, project_id in enumerate(self.project_ids, start=1):
            slots = [
                self._make_slot(
                    reused,
                    project_id,
                    str(step["module"]),
                    _TM.module_label(str(step["module"])),
                    project_id=project_id,
                    kind=_TM._slot_kind(str(step["module"]), step.get("params")),
                    step_index=index,
                    step_total=step_total,
                )
                for index, step in enumerate(per_project, start=1)
            ]
            label = self.coordinator._project_title(
                project_id, order if len(self.project_ids) >= 2 else 0
            )
            self._add_group(project_id, label, project_id, slots)

        if self._merge_index() >= 0:
            merge_slot = self._make_slot(
                reused,
                _TM._SHARED_MERGE_KEY,
                "merge.run",
                _TM.module_label("merge.run"),
                kind="manual_merge",
            )
            self._add_group(_TM._SHARED_MERGE_KEY, "合并片段", "", [merge_slot])
            post_steps = [
                step for step in self._post_steps() if step["module"] != "summary.collection"
            ]
            post_total = len(post_steps)
            merged_slots = [
                self._make_slot(
                    reused,
                    _TM._MERGED_GROUP_KEY,
                    str(step["module"]),
                    _TM.module_label(str(step["module"])),
                    kind=_TM._slot_kind(str(step["module"]), step.get("params")),
                    step_index=index,
                    step_total=post_total,
                )
                for index, step in enumerate(post_steps, start=1)
            ]
            if merged_slots:
                self._add_group(_TM._MERGED_GROUP_KEY, "成片处理", "", merged_slots)

        if self._wants_collection():
            # 合集总览真的会派一条 summary.collection 子任务，所以它是 job 槽：
            # 标成 sync 就等于替它宣布「当场完成」，前端也不给重试入口。
            slot = self._make_slot(
                reused,
                _TM._SHARED_COLLECTION_KEY,
                "summary.collection",
                _TM.module_label("summary.collection"),
                kind=_TM._slot_kind("summary.collection"),
            )
            self._add_group(_TM._SHARED_COLLECTION_KEY, "合集总览", "", [slot])

    @staticmethod
    def _make_slot(
        reused: dict[str, dict[str, Any]],
        group_key: str,
        module: str,
        label: str,
        *,
        project_id: str = "",
        kind: str = "job",
        status: str = "pending",
        step_index: int = 0,
        step_total: int = 0,
    ) -> dict[str, Any]:
        """重建时优先接回旧槽：重铺骨架不该把已经跑出来的进度抹掉。"""
        key = f"{group_key}|{module}"
        existing = reused.get(key)
        if existing is not None:
            # 序号可能随骨架变化（续跑时分组重铺），旧槽也要跟上。
            existing["step_index"] = int(step_index)
            existing["step_total"] = int(step_total)
            return existing
        return _TM._slot(
            group_key,
            module,
            label,
            project_id=project_id,
            kind=kind,
            status=status,
            step_index=step_index,
            step_total=step_total,
        )

    def _add_group(
        self, group_key: str, title: str, project_id: str, slots: list[dict[str, Any]]
    ) -> None:
        if not slots:
            return
        self.groups.append(
            {
                "group_key": group_key,
                "title": str(title or group_key),
                "project_id": str(project_id or ""),
                "steps": slots,
            }
        )
        for slot in slots:
            self._index[str(slot["_key"])] = slot

    def add_projects(self, project_ids: list[str]) -> None:
        """项目到位之后补齐分组（下载发起时它们还不存在）。"""
        fresh = [
            str(pid)
            for pid in (project_ids or [])
            if str(pid).strip() and str(pid) not in self.project_ids
        ]
        if not fresh:
            return
        with self._lock:
            self.project_ids.extend(fresh)
            self._build_groups()
        self.push(force=True)

    def add_thread(self, thread: threading.Thread) -> None:
        with self._lock:
            self.threads.append(thread)
            self._inflight += 1
            self._started = True

    def done_thread(self) -> None:
        with self._lock:
            self._inflight = max(0, self._inflight - 1)

    def idle(self) -> bool:
        """所有本流水线线程都收尾了、也不在等人工确认 ⇒ 可以判终态。

        waiting_merge 必须挡住这一条：等合并的那段时间恰好一个线程都没有，
        按线程数判终态会把父卡在用户点确认之前就结掉。
        """
        with self._lock:
            return (
                self._started
                and self._inflight == 0
                and not self.waiting_merge
                and not self.waiting_reviews
                and not self.finished
            )

    def group_key_for(self, project_id: str) -> str:
        """合并产物那组在快照里的键不是 project_id，而是 merged。"""
        with self._lock:
            for group in self.groups:
                if group["group_key"] == _TM._MERGED_GROUP_KEY and group["project_id"] == str(
                    project_id
                ):
                    return _TM._MERGED_GROUP_KEY
        return str(project_id)

    def cancel_slots(self) -> None:
        """整条取消：没跑完的槽一律标 canceled（已成功的保留，别抹掉事实）。"""
        with self._lock:
            for group in self.groups:
                for slot in group["steps"]:
                    if str(slot.get("status")) in (
                        "pending",
                        "queued",
                        "running",
                        "waiting_merge",
                        "waiting_review",
                    ):
                        slot["status"] = "canceled"
                        slot["can_cancel"] = False
                        slot["can_retry"] = False
        self.push(force=True)

    def find_slot(self, group_key: str, module: str) -> dict[str, Any] | None:
        return self._index.get(f"{group_key}|{module}")

    def begin_step(self, group_key: str, module: str, status: str = "running") -> str:
        """把一个槽推进到 running，并把它设成本线程当前的漏斗目标。

        之后 _wait_job 里的每次轮询都会写回这个槽——子任务号与实时进度
        都从这一个漏斗进来，不必给每个模块方法加返回值。
        """
        slot = self.find_slot(group_key, module)
        if slot is None:
            return ""
        with self._lock:
            slot["status"] = status
            if status == "running":
                slot["progress"] = 0.0
            slot["stage"] = ""
            slot["error_message"] = ""
            slot["can_cancel"] = status in ("running", "queued")
            slot["can_retry"] = False
        self._local.slot = str(slot["_key"])
        self.push(force=status != "running")
        return str(slot["_key"])

    def end_step(self, slot_key: str, status: str, error: str = "") -> None:
        if not slot_key:
            return
        slot = self._index.get(str(slot_key))
        if slot is None:
            return
        with self._lock:
            slot["status"] = str(status)
            if status in ("succeeded", "skipped"):
                slot["progress"] = 1.0
            elif status == "failed":
                slot["error_message"] = str(error or "")
            slot["can_cancel"] = False
            slot["can_retry"] = status == "failed"
        if str(getattr(self._local, "slot", "")) == str(slot_key):
            self._local.slot = ""
        self.push(force=True)

    def mark(self, group_key: str, module: str, **fields: Any) -> None:
        slot = self.find_slot(group_key, module)
        if slot is None:
            return
        with self._lock:
            slot.update(fields)
        self.push(force=True)

    def rebind_job(self, old_job_id: str, new_job: dict[str, Any]) -> str:
        """单步重试：把原槽接到新任务号上，并标记"这一步是单独重试的"。

        返回槽 key；找不到原槽返回空串（那说明这次重试不是本流水线的孩子）。
        """
        target = None
        for slot in self.slots():
            if str(slot.get("job_id") or "") == str(old_job_id):
                target = slot
                break
        if target is None:
            return ""
        new_id_value = str(new_job.get("id") or "")
        with self._lock:
            target["job_id"] = new_id_value
            target["status"] = str(new_job.get("status") or "queued")
            target["progress"] = 0.0
            target["error_message"] = ""
            target["retried_standalone"] = True
            target["can_retry"] = False
            target["can_cancel"] = True
            if new_id_value and new_id_value not in self.child_job_ids:
                self.child_job_ids.append(new_id_value)
        self.push(force=True)
        return str(target["_key"])

    def is_canceled(self) -> bool:
        return self.canceled.is_set()

    def clear_partial(self) -> None:
        """单步重试全部成功之后把「部分完成」抹掉：父卡不该永远挂着一条旧伤。"""
        with self._lock:
            self.partial_ok = False
        self.push(force=True)

    def has_only_waiting_reviews(self) -> bool:
        with self._lock:
            return bool(self.waiting_reviews) and not bool(self.waiting_merge)

    def freeze(self, *, preserve_waiting_review: bool = False) -> None:
        """退出路径：把 run 标成已收尾。

        为什么需要这一手：shutdown() 写完终态之后，还在轮询的线程下一次
        push() 会把 status="running" 再写回去，那张卡就永远停在「进行中」。
        D4 跨重启恢复：当存在待人工挑片项时，允许保留 waiting_reviews /
        review_contexts 供重启后原样恢复。
        """
        with self._lock:
            self.finished = True
            self.waiting_merge = False
            self.pending_merge_id = ""
            if not preserve_waiting_review:
                self.waiting_reviews.clear()
                self.review_contexts.clear()

    def blur(self) -> str:
        """临时摘掉本线程的漏斗目标（下载模型之类不该记到当前步骤上的任务）。"""
        key = self.current_slot()
        self._local.slot = ""
        return key

    def refocus(self, slot_key: str) -> None:
        if slot_key:
            self._local.slot = str(slot_key)
