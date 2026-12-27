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
            self._batches.pop(str(slot["_key"]), None)
            slot["status"] = status
            if status == "running":
                slot["progress"] = 0.0
            slot["stage"] = ""
            slot["error_message"] = ""
            slot["batch_total"] = 0
            slot["batch_done"] = 0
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
            self._batches.pop(str(slot_key), None)
            slot["status"] = str(status)
            if status in ("succeeded", "skipped"):
                slot["progress"] = 1.0
                if int(slot.get("batch_total") or 0) > 1:
                    slot["batch_done"] = int(slot["batch_total"])
            elif status == "failed":
                slot["error_message"] = str(error or "")
            slot["can_cancel"] = False
            slot["can_retry"] = status == "failed"
        if str(getattr(self._local, "slot", "")) == str(slot_key):
            self._local.slot = ""
        self.push(force=True)

    def begin_batch(
        self, slot_key: str, total: int, job_ids: list[str] | None = None
    ) -> None:
        """开启批量步骤槽的聚合进度跟踪（total > 1 时启用，并立即登记全部子任务 ID）。"""
        key = str(slot_key or "")
        total_i = int(total or 0)
        clean_ids = list(
            dict.fromkeys(
                str(jid or "").strip() for jid in (job_ids or []) if str(jid or "").strip()
            )
        )
        if not key:
            return
        if total_i <= 1:
            if len(clean_ids) == 1:
                self.attach_job(key, clean_ids[0])
            return
        slot = self._index.get(key)
        if slot is None:
            return
        with self._lock:
            for jid in clean_ids:
                if jid not in self.child_job_ids:
                    self.child_job_ids.append(jid)
            if clean_ids and not slot.get("job_id"):
                slot["job_id"] = clean_ids[0]
            eff_total = max(total_i, len(clean_ids))
            self._batches[key] = {
                "total": eff_total,
                "completed": 0,
                "current_index": 0,
                "job_ids": clean_ids,
                "last_progress": 0.0,
            }
            slot["batch_total"] = eff_total
            slot["batch_done"] = 0
            slot["stage"] = _TM._format_batch_stage(1, eff_total)
            slot["can_cancel"] = True
            if not clean_ids:
                slot["status"] = "running"
                slot["progress"] = 0.0
        if clean_ids:
            self._sync_batch_jobs(key, force=True)
        else:
            self.push(force=True)

    def advance_batch(
        self, slot_key: str, completed: int, current_index: int | None = None
    ) -> None:
        """批量循环完成一条后推进聚合进度与序号。"""
        key = str(slot_key or "")
        if not key:
            return
        has_job_ids = False
        changed = False
        with self._lock:
            batch = self._batches.get(key)
            slot = self._index.get(key)
            if batch is None or slot is None:
                return
            total = int(batch["total"])
            done = max(0, min(total, int(completed)))
            batch["completed"] = done
            if current_index is not None:
                batch["current_index"] = max(0, min(total - 1, int(current_index)))
            else:
                batch["current_index"] = min(done, total - 1)
            has_job_ids = bool(batch["job_ids"])
            if not has_job_ids:
                raw_agg = done / max(1, total)
                agg = max(float(batch["last_progress"]), min(0.99, max(0.0, raw_agg)))
                batch["last_progress"] = agg
                prev_done = int(slot.get("batch_done") or 0)
                slot["batch_total"] = total
                slot["batch_done"] = done
                slot["status"] = "running"
                slot["progress"] = agg
                slot["stage"] = (
                    _TM._format_batch_stage(min(done + 1, total), total)
                    if done < total
                    else f"已完成（{total}/{total} 条）"
                )
                slot["can_cancel"] = done < total
                changed = done != prev_done
        if has_job_ids:
            self._sync_batch_jobs(key, force=True)
        else:
            self.push(force=changed)

    def end_batch(self, slot_key: str, *, stage: str = "") -> None:
        """结束批量上下文，保留 batch_total 供完成态展示与前端防覆盖校验。"""
        key = str(slot_key or "")
        if not key:
            return
        with self._lock:
            batch = self._batches.pop(key, None)
            slot = self._index.get(key)
            if batch is not None and slot is not None:
                slot["batch_total"] = int(batch["total"])
                if stage:
                    slot["stage"] = str(stage)

    def _sync_batch_jobs(
        self,
        slot_key: str,
        current_job: dict[str, Any] | None = None,
        *,
        force: bool = False,
    ) -> None:
        """按预提交的全部子任务 ID 汇总批量槽进度（不依赖子任务执行顺序）。"""
        key = str(slot_key or "")
        with self._lock:
            batch = self._batches.get(key)
            if batch is None or not batch.get("job_ids"):
                return
            job_ids = list(batch["job_ids"])
            total = max(int(batch["total"]), len(job_ids))
        cur_id = str((current_job or {}).get("id") or "")
        states: list[dict[str, Any]] = []
        for jid in job_ids:
            if cur_id and jid == cur_id and isinstance(current_job, dict):
                states.append(current_job)
                continue
            try:
                states.append(self.service.jobs.get(jid))
            except Exception:  # noqa: BLE001 - 子任务缺失时按排队兜底
                states.append({"id": jid, "status": "queued", "progress": 0.0, "stage": ""})
        terminal_statuses = ("succeeded", "failed", "canceled")
        terminal_count = 0
        active_progress = 0.0
        running_jobs: list[dict[str, Any]] = []
        for item in states:
            st = str(item.get("status") or "")
            if st in terminal_statuses:
                terminal_count += 1
            else:
                active_progress += max(0.0, min(1.0, float(item.get("progress") or 0.0)))
                if st == "running":
                    running_jobs.append(item)
        raw_agg = (terminal_count + active_progress) / max(1, total)
        slot_status = "running" if (running_jobs or terminal_count > 0) else "queued"
        rep_job = running_jobs[0] if running_jobs else (current_job or {})
        rep_status = str(rep_job.get("status") or "")
        child_stage = "" if rep_status in terminal_statuses else str(rep_job.get("stage") or "")
        item_no = min(terminal_count + 1, total)
        stage_text = _TM._format_batch_stage(item_no, total, child_stage)
        milestone = False
        with self._lock:
            batch = self._batches.get(key)
            slot = self._index.get(key)
            if batch is None or slot is None:
                return
            agg = max(float(batch["last_progress"]), min(0.99, max(0.0, raw_agg)))
            batch["last_progress"] = agg
            prev_status = str(slot.get("status") or "")
            prev_done = int(slot.get("batch_done") or 0)
            rep_id = str(rep_job.get("id") or "")
            if rep_id:
                slot["job_id"] = rep_id
                if rep_id not in self.child_job_ids:
                    self.child_job_ids.append(rep_id)
            slot["batch_total"] = total
            slot["batch_done"] = terminal_count
            slot["status"] = slot_status
            slot["progress"] = agg
            slot["stage"] = stage_text
            slot["can_cancel"] = True
            milestone = (prev_status != slot_status) or (prev_done != terminal_count)
        self.push(force=force or milestone)

    def _note_batch_child(self, slot_key: str, job: dict[str, Any]) -> bool:
        """若当前槽处于批量上下文，按聚合口径更新并返回 True；否则返回 False。"""
        key = str(slot_key or "")
        with self._lock:
            batch = self._batches.get(key)
            if batch is None or int(batch.get("total") or 0) <= 1:
                return False
            has_job_ids = bool(batch.get("job_ids"))
        if has_job_ids:
            self._sync_batch_jobs(key, current_job=job)
            return True
        job_id = str(job.get("id") or "")
        status = str(job.get("status") or "")
        is_terminal = status in ("succeeded", "failed", "canceled")
        child_p = 1.0 if is_terminal else max(0.0, min(1.0, float(job.get("progress") or 0.0)))
        milestone = False
        with self._lock:
            batch = self._batches.get(key)
            slot = self._index.get(key)
            if batch is None or slot is None:
                return False
            if job_id:
                slot["job_id"] = job_id
                if job_id not in self.child_job_ids:
                    self.child_job_ids.append(job_id)
            total = int(batch["total"])
            completed = int(batch["completed"])
            raw_agg = (completed + child_p) / max(1, total)
            agg = max(float(batch["last_progress"]), min(0.99, max(0.0, raw_agg)))
            batch["last_progress"] = agg
            batch_done = min(total, completed + (1 if is_terminal else 0))
            item_no = min(batch_done + 1, total) if is_terminal else min(completed + 1, total)
            child_stage = "" if is_terminal else str(job.get("stage") or "")
            stage_text = _TM._format_batch_stage(item_no, total, child_stage)
            prev_status = str(slot.get("status") or "")
            prev_done = int(slot.get("batch_done") or 0)
            slot["batch_total"] = total
            slot["batch_done"] = batch_done
            slot["status"] = "running"
            slot["progress"] = agg
            slot["stage"] = stage_text
            slot["can_cancel"] = True
            milestone = (prev_status != "running") or (prev_done != batch_done)
        self.push(force=milestone)
        return True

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
