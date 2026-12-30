"""Single-step rerun (both backed jobs and unbacked/skipped steps) for pipelines."""

from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Any

from video_workbench.app.errors import WBError
from video_workbench.app.jobs import PIPELINE_JOB_TYPE
from video_workbench.core.modes._proxy import _TM
from video_workbench.core.modes.coord_step_dispatch import (
    SUPPORTED_UNBACKED_MODULES,
    dispatch_unbacked_step,
)

_ACTIVE_STATUSES = frozenset({"queued", "running"})
_TERMINAL_STATUSES = frozenset({"succeeded", "failed", "canceled"})
_SUB_APPLY_MODULES = frozenset({"subtitle.split", "subtitle.optimize", "subtitle.translate"})

_NON_RERUNNABLE_MODULES: dict[str, str] = {
    "clip.review": "人工挑片步骤不支持单步重跑",
    "merge.run": "合并片段步骤不支持单步重跑",
    "download.batch": "批量下载步骤不支持单步重跑",
}


class CoordStepRerunMixin:
    """Single-step rerun for backed or unbacked/skipped pipeline slots (never auto-runs downstream)."""

    def step_rerun(
        self, pipeline_id: str, project_id: str = "", module: str = ""
    ) -> dict[str, Any]:
        pid_job = str(pipeline_id or "").strip()
        target_pid = str(project_id or "").strip()
        mod = str(module or "").strip()
        if not pid_job:
            raise WBError("VALIDATION", "缺少 pipeline_id")
        if not mod:
            raise WBError("VALIDATION", "缺少 module")

        pipeline_job = self.service.jobs.get(pid_job)
        if str(pipeline_job.get("type") or "") != PIPELINE_JOB_TYPE:
            raise WBError("VALIDATION", "目标任务不是自动化流水线")

        run = self.get_run(pid_job)
        if str(pipeline_job.get("status") or "") in _ACTIVE_STATUSES or (
            run is not None and not run.finished
        ):
            raise WBError("CONFLICT", "流水线正在进行中，不能单步重跑")

        if mod in _NON_RERUNNABLE_MODULES:
            raise WBError("CONFLICT", _NON_RERUNNABLE_MODULES[mod])

        snapshot = pipeline_job.get("result")
        groups = snapshot.get("groups") if isinstance(snapshot, dict) else None
        targets = self._collect_rerun_targets(groups, target_pid, mod)
        if not targets:
            raise WBError("NOT_FOUND", f"流水线中找不到目标步骤：{mod}")
        for _g, _s in targets:
            if str(_s.get("status") or "") in _ACTIVE_STATUSES:
                raise WBError("CONFLICT", "该步骤正在进行中，不能重跑")
        batch_mode = len(targets) > 1 or any(
            int(_s.get("batch_total") or 0) > 1 for _g, _s in targets
        )
        if batch_mode:
            return self._redispatch_rerun_targets(pid_job, targets, mod, pipeline_job, snapshot)

        group, slot = targets[0]
        group_key = str(group.get("group_key") or "")
        resolved_pid = (
            target_pid
            or str(slot.get("project_id") or group.get("project_id") or "").strip()
        )
        pipeline_payload = (
            pipeline_job.get("payload") if isinstance(pipeline_job.get("payload"), dict) else {}
        )
        saved_ids = self._saved_review_selection(snapshot, resolved_pid)

        slot_job_id = str(slot.get("job_id") or "").strip()
        if slot_job_id:
            existing = self.service.repo.job_get(slot_job_id)
            if existing is not None:
                if str(existing.get("status") or "") in _ACTIVE_STATUSES:
                    raise WBError("CONFLICT", "该步骤正在进行中，不能重跑")
                new_job = self._retry_backed_slot(
                    pid_job, slot_job_id, existing, pipeline_payload
                )
                return {
                    "job": new_job,
                    "job_id": str(new_job.get("id") or ""),
                    "pipeline_id": pid_job,
                    "project_id": resolved_pid,
                    "module": mod,
                }

        if mod not in SUPPORTED_UNBACKED_MODULES:
            raise WBError("CONFLICT", f"步骤「{mod}」不支持单步强制重跑")
        source_path = self._source_path(resolved_pid) if resolved_pid else ""
        if (
            not resolved_pid
            or not self._project_alive(resolved_pid)
            or not source_path
            or not Path(source_path).is_file()
        ):
            raise WBError("NOT_FOUND", "项目或源视频已删除，无法重跑该步骤")

        self.service._trust_persisted_payload(pipeline_payload)
        step_params = self._step_params_for(pipeline_payload, mod)
        pipeline_out_dir = str(pipeline_payload.get("out_dir") or "").strip()

        with self.service.jobs.bind_pipeline(pid_job):
            jobs, stage_note = dispatch_unbacked_step(
                self,
                resolved_pid,
                mod,
                step_params,
                pipeline_out_dir,
                state_seed={"selected_candidate_ids": saved_ids},
            )

        if jobs:
            primary = jobs[0]
            primary_id = str(primary.get("id") or "")
            all_ids = [str(j.get("id") or "") for j in jobs if str(j.get("id") or "")]
            self._attach_slot_jobs(
                pid_job, group_key, mod, primary, all_ids, project_id=resolved_pid
            )
            out: dict[str, Any] = {
                "job": primary,
                "job_id": primary_id,
                "pipeline_id": pid_job,
                "project_id": resolved_pid,
                "module": mod,
            }
            if len(jobs) > 1:
                out["jobs"] = jobs
            return out

        self._mark_slot_sync_done(pid_job, group_key, mod, stage_note or "已完成")
        return {
            "job": None,
            "job_id": "",
            "status": "succeeded",
            "pipeline_id": pid_job,
            "project_id": resolved_pid,
            "module": mod,
        }

    @staticmethod
    def _saved_review_selection(snapshot: Any, project_id: str) -> list[str]:
        if not isinstance(snapshot, dict) or not project_id:
            return []
        raw = snapshot.get("review_selections")
        if not isinstance(raw, dict):
            return []
        ids = raw.get(project_id)
        return [str(cid) for cid in ids if str(cid)] if isinstance(ids, list) else []

    @staticmethod
    def _collect_rerun_targets(
        groups: Any, project_id: str, module: str
    ) -> list[tuple[dict[str, Any], dict[str, Any]]]:
        targets: list[tuple[dict[str, Any], dict[str, Any]]] = []
        if not isinstance(groups, list):
            return targets
        for group in groups:
            if not isinstance(group, dict):
                continue
            g_pid = str(group.get("project_id") or "").strip()
            g_key = str(group.get("group_key") or "").strip()
            if project_id and project_id not in (g_pid, g_key):
                continue
            for slot in group.get("steps") or []:
                if not isinstance(slot, dict):
                    continue
                if str(slot.get("module") or "") != module:
                    continue
                if project_id:
                    s_pid = str(slot.get("project_id") or "").strip()
                    if s_pid and s_pid != project_id and g_key != project_id:
                        continue
                targets.append((group, slot))
        return targets
    @staticmethod
    def _find_step_slot(
        groups: Any, project_id: str, module: str
    ) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
        if not isinstance(groups, list):
            return None, None
        for group in groups:
            if not isinstance(group, dict):
                continue
            g_pid = str(group.get("project_id") or "").strip()
            g_key = str(group.get("group_key") or "").strip()
            if project_id and project_id not in (g_pid, g_key):
                continue
            for slot in group.get("steps") or []:
                if not isinstance(slot, dict):
                    continue
                if str(slot.get("module") or "") != module:
                    continue
                if project_id:
                    s_pid = str(slot.get("project_id") or "").strip()
                    if s_pid and s_pid != project_id and g_key != project_id:
                        continue
                return group, slot
        return None, None

    @staticmethod
    def _step_params_for(pipeline_payload: dict[str, Any], module: str) -> dict[str, Any]:
        for step in pipeline_payload.get("steps") or []:
            if isinstance(step, dict) and str(step.get("module") or "") == module:
                raw = step.get("params")
                return dict(raw) if isinstance(raw, dict) else {}
        return {}

    def _retry_backed_slot(
        self,
        pipeline_id: str,
        slot_job_id: str,
        existing: dict[str, Any],
        pipeline_payload: dict[str, Any],
    ) -> dict[str, Any]:
        orig_payload = existing.get("payload") if isinstance(existing.get("payload"), dict) else {}
        self.service._trust_persisted_payload(pipeline_payload, orig_payload)
        orig_pipeline_id = str(orig_payload.get("pipeline_id") or "").strip()
        # 流水线里的字幕优化默认 auto_apply=False 再由下一步应用；单步重跑时没有
        # 上层继续调 apply，所以强制让任务自身落库，避免「成功了但字幕没变」。
        overrides = (
            {"auto_apply": True}
            if str(existing.get("type") or "") == "subtitle.optimize"
            else None
        )
        if orig_pipeline_id == pipeline_id:
            return self.service.job_retry(slot_job_id, payload_overrides=overrides)
        if not orig_pipeline_id:
            with self.service.jobs.bind_pipeline(pipeline_id):
                return self.service.job_retry(slot_job_id, payload_overrides=overrides)
        # 继承自旧流水线的步骤：新任务必须挂到当前 pipeline_id 下，不能写回旧流水线。
        retry_payload = dict(orig_payload)
        retry_payload["pipeline_id"] = pipeline_id
        if overrides:
            retry_payload.update(overrides)
        new_job = self.service.jobs.submit(
            str(existing.get("type") or ""),
            existing.get("project_id"),
            retry_payload,
        )
        new_id_value = str(new_job.get("id") or "")
        self.service.repo.job_update(new_id_value, attempts=int(existing.get("attempts") or 0) + 1)
        new_job = self.service.jobs.get(new_id_value)
        self.attach_retried_child(pipeline_id, slot_job_id, new_job)
        return new_job

    def _attach_slot_jobs(
        self,
        pipeline_id: str,
        group_key: str,
        module: str,
        primary_job: dict[str, Any],
        all_job_ids: list[str],
        *,
        project_id: str = "",
    ) -> None:
        with self._pipeline_state_guard(pipeline_id):
            self._attach_slot_jobs_locked(
                pipeline_id, group_key, module, primary_job, all_job_ids, project_id
            )

    def _attach_slot_jobs_locked(
        self,
        pipeline_id: str,
        group_key: str,
        module: str,
        primary_job: dict[str, Any],
        all_job_ids: list[str],
        project_id: str,
    ) -> None:
        primary_id = str(primary_job.get("id") or "")
        row = self.service.repo.job_get(pipeline_id)
        if not row:
            return
        result = row.get("result") if isinstance(row.get("result"), dict) else {}
        groups = result.get("groups")
        if not isinstance(groups, list):
            return
        total = len(all_job_ids)
        initial_stage = f"第 1/{total} 条" if total > 1 else ""
        hit = False
        for group in groups:
            if not isinstance(group, dict) or str(group.get("group_key") or "") != group_key:
                continue
            for slot in group.get("steps") or []:
                if not isinstance(slot, dict) or str(slot.get("module") or "") != module:
                    continue
                slot["job_id"] = primary_id
                slot["status"] = "running" if total > 1 else str(primary_job.get("status") or "queued")
                slot["progress"] = 0.0
                slot["stage"] = initial_stage
                slot["batch_total"] = total if total > 1 else 0
                slot["batch_done"] = 0
                slot["error_message"] = ""
                slot["can_retry"] = False
                slot["can_cancel"] = True
                slot["retried_standalone"] = True
                hit = True
        if not hit:
            return
        children = [str(item) for item in (result.get("child_job_ids") or [])]
        for jid in all_job_ids:
            if jid not in children:
                children.append(jid)
        result["child_job_ids"] = list(dict.fromkeys(children))
        self._recount_snapshot(result)
        self.service.repo.job_update(pipeline_id, result=result)
        self.service.events.emit_now(
            "job.updated",
            {
                "id": pipeline_id,
                "status": str(row.get("status") or ""),
                "stage": str(row.get("stage") or ""),
                "progress": row.get("progress") or 0.0,
                "result": result,
            },
        )
        if total == 1:
            self._watch_retried_child_row(
                pipeline_id, "", primary_id, module=module, project_id=project_id
            )
        else:
            self._watch_batch_slot_jobs(
                pipeline_id, group_key, module, list(all_job_ids), project_id=project_id
            )

    def _apply_rerun_post_steps(
        self, module: str, project_id: str, job: dict[str, Any]
    ) -> dict[str, Any]:
        """单步重跑后补上原流水线里由上层调用的字幕落库步骤。"""
        if module not in _SUB_APPLY_MODULES:
            return job
        jid = str(job.get("id") or "")
        res = job.get("result") if isinstance(job.get("result"), dict) else {}
        if module == "subtitle.split":
            if not res.get("skipped") and project_id and jid:
                self.service.subtitle_split_apply(project_id, job_id=jid)
        elif module == "subtitle.optimize":
            changes = res.get("changes") or []
            if changes and not res.get("auto_applied") and project_id:
                self.service.subtitle_optimize_apply(project_id, changes=changes, job_id=jid)
        elif module == "subtitle.translate":
            target = str(res.get("target") or "").strip()
            if target and project_id:
                self.service.subtitle_translation_apply(project_id, target=target)
        return job

    def _watch_batch_slot_jobs(
        self,
        pipeline_id: str,
        group_key: str,
        module: str,
        job_ids: list[str],
        *,
        project_id: str = "",
    ) -> None:
        """聚合跟踪单步重跑派出的多条子任务，全部终态后再结算槽状态。"""
        total = len(job_ids)

        def _watch() -> None:
            try:
                while True:
                    states: list[dict[str, Any]] = []
                    for jid in job_ids:
                        try:
                            states.append(self.service.jobs.get(jid))
                        except Exception:  # noqa: BLE001
                            states.append({"id": jid, "status": "failed", "error_message": "子任务丢失"})
                    active = [s for s in states if str(s.get("status") or "") in _ACTIVE_STATUSES]
                    succeeded = sum(1 for s in states if str(s.get("status") or "") == "succeeded")
                    failed = [s for s in states if str(s.get("status") or "") == "failed"]
                    canceled = sum(1 for s in states if str(s.get("status") or "") == "canceled")
                    done = total - len(active)
                    agg_progress = (
                        sum(
                            1.0
                            if str(s.get("status") or "") in _TERMINAL_STATUSES
                            else max(0.0, min(1.0, float(s.get("progress") or 0.0)))
                            for s in states
                        )
                        / total
                    )
                    if active:
                        slot_status = "running"
                        slot_progress = min(0.99, agg_progress)
                        slot_stage = _TM._format_batch_stage(min(done + 1, total), total)
                        slot_error = ""
                    elif failed:
                        slot_status = "failed"
                        slot_progress = min(0.99, agg_progress)
                        first_err = str(failed[0].get("error_message") or "部分子任务失败")
                        slot_error = f"{len(failed)}/{total} 条失败：{first_err}"
                        slot_stage = (
                            f"部分完成：{succeeded}/{total} 条成功，{len(failed)} 条失败"
                            if succeeded > 0
                            else slot_error
                        )
                    elif canceled:
                        slot_status = "canceled"
                        slot_progress = min(0.99, agg_progress)
                        slot_stage = "已取消"
                        slot_error = ""
                    else:
                        post_error = ""
                        if module in _SUB_APPLY_MODULES:
                            for state_item in states:
                                if str(state_item.get("status") or "") != "succeeded":
                                    continue
                                try:
                                    self._apply_rerun_post_steps(
                                        module, project_id, state_item
                                    )
                                except Exception as exc:  # noqa: BLE001 - 后处理失败要让槽可见
                                    post_error = f"后处理失败：{_TM._err_text(exc)}"
                                    break
                        if post_error:
                            slot_status = "failed"
                            slot_progress = min(0.99, agg_progress)
                            slot_stage = post_error
                            slot_error = post_error
                        else:
                            slot_status = "succeeded"
                            slot_progress = 1.0
                            slot_stage = f"已完成（{total}/{total} 条）"
                            slot_error = ""
                    self._patch_slot_row(
                        pipeline_id,
                        group_key,
                        module,
                        status=slot_status,
                        progress=slot_progress,
                        stage=slot_stage,
                        error_message=slot_error,
                        can_cancel=bool(active),
                        can_retry=slot_status in ("failed", "canceled"),
                        batch_total=total,
                        batch_done=done,
                    )
                    if not active:
                        if slot_status == "succeeded":
                            self._clear_partial_row(pipeline_id)
                        return
                    time.sleep(self.POLL_SECONDS)
            except Exception as exc:  # noqa: BLE001
                _TM.logger.warning("批量单步重跑跟踪失败（%s）：%s", pipeline_id, _TM._err_text(exc))

        thread = threading.Thread(
            target=_watch, name=f"wb-pipeline-batch-rerun-{job_ids[0]}", daemon=True
        )
        with self._lock:
            self._threads = [item for item in self._threads if item.is_alive()]
            self._threads.append(thread)
        thread.start()

    def _patch_slot_row(
        self,
        pipeline_id: str,
        group_key: str,
        module: str,
        *,
        status: str,
        progress: float,
        stage: str,
        error_message: str,
        can_cancel: bool,
        can_retry: bool,
        batch_total: int | None = None,
        batch_done: int | None = None,
    ) -> None:
        with self._pipeline_state_guard(pipeline_id):
            self._patch_slot_row_locked(
                pipeline_id,
                group_key,
                module,
                status=status,
                progress=progress,
                stage=stage,
                error_message=error_message,
                can_cancel=can_cancel,
                can_retry=can_retry,
                batch_total=batch_total,
                batch_done=batch_done,
            )

    def _patch_slot_row_locked(
        self,
        pipeline_id: str,
        group_key: str,
        module: str,
        *,
        status: str,
        progress: float,
        stage: str,
        error_message: str,
        can_cancel: bool,
        can_retry: bool,
        batch_total: int | None = None,
        batch_done: int | None = None,
    ) -> None:
        try:
            row = self.service.repo.job_get(pipeline_id)
        except Exception:  # noqa: BLE001
            return
        if not row:
            return
        result = row.get("result") if isinstance(row.get("result"), dict) else {}
        groups = result.get("groups")
        if not isinstance(groups, list):
            return
        hit = False
        for group in groups:
            if not isinstance(group, dict) or str(group.get("group_key") or "") != group_key:
                continue
            for slot in group.get("steps") or []:
                if not isinstance(slot, dict) or str(slot.get("module") or "") != module:
                    continue
                slot["status"] = status
                slot["progress"] = progress
                slot["stage"] = stage
                slot["error_message"] = error_message
                slot["can_cancel"] = can_cancel
                slot["can_retry"] = can_retry
                if batch_total is not None:
                    slot["batch_total"] = int(batch_total)
                if batch_done is not None:
                    slot["batch_done"] = int(batch_done)
                hit = True
        if not hit:
            return
        self._recount_snapshot(result)
        try:
            self.service.repo.job_update(pipeline_id, result=result)
            self.service.events.emit("job.updated", {"id": pipeline_id, "result": result})
        except Exception as exc:  # noqa: BLE001
            _TM.logger.warning("单步重跑进度写入失败（%s）：%s", pipeline_id, _TM._err_text(exc))

    def _mark_slot_sync_done(
        self, pipeline_id: str, group_key: str, module: str, stage: str
    ) -> None:
        with self._pipeline_state_guard(pipeline_id):
            self._mark_slot_sync_done_locked(pipeline_id, group_key, module, stage)

    def _mark_slot_sync_done_locked(
        self, pipeline_id: str, group_key: str, module: str, stage: str
    ) -> None:
        row = self.service.repo.job_get(pipeline_id)
        if not row:
            return
        result = row.get("result") if isinstance(row.get("result"), dict) else {}
        groups = result.get("groups")
        if not isinstance(groups, list):
            return
        hit = False
        for group in groups:
            if not isinstance(group, dict) or str(group.get("group_key") or "") != group_key:
                continue
            for slot in group.get("steps") or []:
                if not isinstance(slot, dict) or str(slot.get("module") or "") != module:
                    continue
                slot["status"] = "succeeded"
                slot["progress"] = 1.0
                slot["stage"] = stage
                slot["error_message"] = ""
                slot["can_cancel"] = False
                slot["can_retry"] = False
                slot["retried_standalone"] = True
                hit = True
        if not hit:
            return
        self._recount_snapshot(result)
        self.service.repo.job_update(pipeline_id, result=result)
        self.service.events.emit_now(
            "job.updated",
            {
                "id": pipeline_id,
                "status": str(row.get("status") or ""),
                "stage": str(row.get("stage") or ""),
                "progress": row.get("progress") or 0.0,
                "result": result,
            },
        )
        self._clear_partial_row(pipeline_id)
