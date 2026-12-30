"""批量步骤重跑时的逐目标项目整批重派（从 coord_step_rerun 拆出）。"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from video_workbench.app.errors import WBError
from video_workbench.core.modes._proxy import _TM
from video_workbench.core.modes.coord_step_dispatch import (
    SUPPORTED_UNBACKED_MODULES,
    dispatch_unbacked_step,
)

_ACTIVE_STATUSES = frozenset({"queued", "running"})


class CoordStepRerunRedispatchMixin:
    """把单个旧槽重试扩展为按目标项目整批重派，保持各项目槽位独立。"""

    def _redispatch_rerun_targets(
        self,
        pid_job: str,
        targets: list[tuple[dict[str, Any], dict[str, Any]]],
        mod: str,
        pipeline_job: dict[str, Any],
        snapshot: Any,
    ) -> dict[str, Any]:
        """批量步骤重跑：逐目标项目整批重派，而不是只重试一个旧的 job_id。"""
        pipeline_payload = (
            pipeline_job.get("payload") if isinstance(pipeline_job.get("payload"), dict) else {}
        )
        self.service._trust_persisted_payload(pipeline_payload)
        step_params = self._step_params_for(pipeline_payload, mod)
        pipeline_out_dir = str(pipeline_payload.get("out_dir") or "").strip()
        all_jobs: list[dict[str, Any]] = []
        project_ids: list[str] = []
        errors: list[str] = []
        for group, slot in targets:
            group_key = str(group.get("group_key") or "")
            resolved_pid = (
                str(group.get("project_id") or slot.get("project_id") or "").strip()
            )
            if not resolved_pid:
                continue
            source_path = self._source_path(resolved_pid)
            if (
                not self._project_alive(resolved_pid)
                or not source_path
                or not Path(source_path).is_file()
            ):
                errors.append(f"{resolved_pid}: 项目或源视频已删除")
                continue
            slot_job_id = str(slot.get("job_id") or "").strip()
            existing = self.service.repo.job_get(slot_job_id) if slot_job_id else None
            if existing is not None and str(existing.get("status") or "") in _ACTIVE_STATUSES:
                raise WBError("CONFLICT", "该步骤正在进行中，不能重跑")
            if mod not in SUPPORTED_UNBACKED_MODULES:
                if existing is None:
                    continue
                new_job = self._retry_backed_slot(pid_job, slot_job_id, existing, pipeline_payload)
                all_jobs.append(new_job)
                project_ids.append(resolved_pid)
                continue
            try:
                with self.service.jobs.bind_pipeline(pid_job):
                    jobs, stage_note = dispatch_unbacked_step(
                        self,
                        resolved_pid,
                        mod,
                        step_params,
                        pipeline_out_dir,
                        state_seed={
                            "selected_candidate_ids": self._saved_review_selection(
                                snapshot, resolved_pid
                            )
                        },
                    )
            except Exception as exc:  # noqa: BLE001 - 单项目派发失败不拖累其它项目
                errors.append(f"{resolved_pid}: {_TM._err_text(exc)}")
                continue
            if jobs:
                primary = jobs[0]
                all_ids = [str(j.get("id") or "") for j in jobs if str(j.get("id") or "")]
                self._attach_slot_jobs(
                    pid_job, group_key, mod, primary, all_ids, project_id=resolved_pid
                )
                all_jobs.extend(jobs)
                project_ids.append(resolved_pid)
            else:
                self._mark_slot_sync_done(pid_job, group_key, mod, stage_note or "已完成")
                project_ids.append(resolved_pid)
        if not all_jobs and errors:
            raise WBError("CONFLICT", f"重跑派发失败：{errors[0]}")
        primary_job = all_jobs[0] if all_jobs else None
        out: dict[str, Any] = {
            "job": primary_job,
            "job_id": str(primary_job.get("id") or "") if primary_job else "",
            "pipeline_id": pid_job,
            "project_id": project_ids[0] if project_ids else "",
            "module": mod,
            "jobs": all_jobs,
            "project_ids": project_ids,
        }
        if not primary_job:
            out["status"] = "succeeded"
        if errors:
            out["errors"] = errors
        return out
