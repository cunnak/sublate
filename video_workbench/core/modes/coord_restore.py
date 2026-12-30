"""Restore waiting manual-review gates after process restart."""

from __future__ import annotations

import copy
from typing import Any

from video_workbench.app.jobs import PIPELINE_JOB_TYPE

from video_workbench.core.modes._proxy import _TM


class CoordRestoreMixin:
    def restore_waiting_reviews(self) -> int:
        """启动恢复（D4）：把上次退出/重启前停在 waiting_review 的流水线原样重建回内存。

        只扫描 ``type == 'pipeline.run'`` 且 ``status IN ('running', 'queued')``、
        ``result.waiting_review == True`` 的父任务（它们已在 ``job_mark_interrupted()``
        中被豁免）。若某个待挑片项对应的源项目已被删除，则跳过恢复并标 skipped；
        若整条流水线已无任何存活的待挑片项，则当场收尾，绝不永久挂死。
        """
        try:
            rows = self.service.repo.job_list(statuses=["running", "queued"], limit=500)
        except Exception as exc:  # noqa: BLE001 - 启动恢复失败不该阻断服务启动
            _TM.logger.warning("扫描待恢复挑片流水线失败：%s", _TM._err_text(exc))
            return 0

        restored_count = 0
        for row in rows or []:
            if str(row.get("type") or "") != PIPELINE_JOB_TYPE:
                continue
            result = row.get("result")
            if not isinstance(result, dict) or result.get("waiting_review") is not True:
                continue
            pipeline_id = str(row.get("id") or "")
            if not pipeline_id:
                continue
            with self._lock:
                if pipeline_id in self._runs:
                    continue

            payload = row.get("payload") if isinstance(row.get("payload"), dict) else {}
            raw_steps = [
                dict(step) for step in (payload.get("steps") or []) if isinstance(step, dict)
            ]
            project_ids = [str(pid) for pid in (payload.get("project_ids") or []) if str(pid)]
            if not project_ids:
                project_ids = [
                    str(g.get("project_id") or "")
                    for g in (result.get("groups") or [])
                    if isinstance(g, dict) and str(g.get("project_id") or "")
                ]
                project_ids = list(dict.fromkeys(project_ids))

            mode_id = str(result.get("mode_id") or payload.get("mode_id") or "")
            mode_name = str(result.get("mode_name") or payload.get("mode_name") or "")
            run = _TM.PipelineRunTracker(
                self,
                pipeline_id,
                mode_id=mode_id,
                mode_name=mode_name,
                source_kind=str(payload.get("source_kind") or ""),
                title=str(payload.get("title") or ""),
                collection_title=str(payload.get("collection_title") or ""),
                out_dir=str(payload.get("out_dir") or ""),
                steps=raw_steps,
                project_ids=project_ids,
                download_job_id=str(payload.get("download_job_id") or ""),
                resumed_from=str(payload.get("resumed_from") or ""),
            )
            run.restore_from_snapshot(result)

            # 同批次里若有其它项目在崩溃前仍停留在 running/queued 槽，
            # 它们的子任务已被 job_mark_interrupted 标失败，同步收口槽状态以免永远 running。
            for slot in run.slots():
                if str(slot.get("status") or "") in ("running", "queued"):
                    slot["status"] = "failed"
                    slot["error_message"] = (
                        str(slot.get("error_message") or "") or "上次退出时这个步骤还没跑完"
                    )
                    slot["can_cancel"] = False
                    slot["can_retry"] = bool(slot.get("job_id"))

            raw_contexts = result.get("review_contexts")
            contexts: dict[str, dict[str, Any]] = {}
            if isinstance(raw_contexts, dict) and raw_contexts:
                for rid, ctx in raw_contexts.items():
                    if isinstance(ctx, dict) and str(rid).strip():
                        contexts[str(rid).strip()] = dict(ctx)
            else:
                # 兜底兼容：老快照仅有 pending_reviews 而无 review_contexts 时按 payload 重建。
                review_idx = next(
                    (i for i, s in enumerate(raw_steps) if str(s.get("module")) == "clip.review"),
                    -1,
                )
                fallback_post = raw_steps[review_idx + 1 :] if review_idx >= 0 else []
                for item in result.get("pending_reviews") or []:
                    if not isinstance(item, dict):
                        continue
                    rid = str(item.get("review_id") or "").strip()
                    pid = str(item.get("project_id") or "").strip()
                    if not rid or not pid:
                        continue
                    contexts[rid] = {
                        **dict(item),
                        "pipeline_id": pipeline_id,
                        "post_steps": copy.deepcopy(fallback_post),
                        "state": {
                            "project_id": pid,
                            "has_source": bool(self._source_path(pid)),
                            "has_transcript": bool(self.service.repo.transcript_get(pid)),
                            "has_summary": bool(self.service.repo.summary_latest(pid)),
                            "translated_lang": "",
                            "last_video_path": self._source_path(pid),
                            "out_dir": str(payload.get("out_dir") or ""),
                            "skipped": [],
                            "failed": [],
                            "selected_candidate_ids": list(
                                (result.get("review_selections") or {}).get(pid) or []
                            ),
                            "generated_highlight_ids": [],
                            "partial_failures": [],
                            "notes": [],
                            "last_chapters_path": "",
                        },
                        "mode_id": mode_id,
                        "mode_name": mode_name,
                        "collection_title": str(payload.get("collection_title") or ""),
                        "out_dir": str(payload.get("out_dir") or ""),
                        "skip_existing": bool(payload.get("skip_existing")),
                        "force_rerun": bool(payload.get("force_rerun")),
                    }

            for rid, ctx in contexts.items():
                pid = str(ctx.get("project_id") or "").strip()
                if not pid:
                    continue
                project = self._project(pid)
                if not project:
                    # 孤儿保护：源项目已删除，标 skipped 避免永久挂死。
                    orphan_reason = "源项目已删除，待挑片任务已关闭"
                    review_slot = run.find_slot(run.group_key_for(pid), "clip.review")
                    if review_slot is not None:
                        review_slot["status"] = "skipped"
                        review_slot["progress"] = 1.0
                        review_slot["stage"] = orphan_reason
                        review_slot["can_cancel"] = False
                        review_slot["can_retry"] = False
                    target_group = run.group_key_for(pid)
                    for group in run.groups:
                        if group["group_key"] != target_group:
                            continue
                        passed = False
                        for slot in group["steps"]:
                            if not passed:
                                if str(slot.get("module") or "") == "clip.review":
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
                                slot["stage"] = orphan_reason
                                slot["can_cancel"] = False
                    continue

                post_steps = [
                    {
                        "module": str(s.get("module") or ""),
                        "params": copy.deepcopy(dict(s.get("params") or {})),
                    }
                    for s in (ctx.get("post_steps") or [])
                    if isinstance(s, dict) and str(s.get("module") or "").strip()
                ]
                live_candidates = list(self.service.repo.candidate_list(pid) or [])
                live_title = str(project.get("title") or ctx.get("project_title") or pid)
                details = _TM._build_remaining_step_details(post_steps)
                entry: dict[str, Any] = {
                    "review_id": rid,
                    "pipeline_id": pipeline_id,
                    "project_id": pid,
                    "project_title": live_title,
                    "candidate_count": len(live_candidates),
                    "remaining_steps": [str(s["module"]) for s in post_steps],
                    "remaining_labels": [_TM.module_label(str(s["module"])) for s in post_steps],
                    "remaining_step_details": details,
                    "mode_id": str(ctx.get("mode_id") or mode_id),
                    "mode_name": str(ctx.get("mode_name") or mode_name),
                    "created_at": str(ctx.get("created_at") or ""),
                    "post_steps": post_steps,
                    "state": copy.deepcopy(
                        ctx.get("state") if isinstance(ctx.get("state"), dict) else {}
                    ),
                    "collection_title": str(
                        ctx.get("collection_title") or payload.get("collection_title") or ""
                    ),
                    "out_dir": str(ctx.get("out_dir") or payload.get("out_dir") or "").strip(),
                    "skip_existing": bool(ctx.get("skip_existing")),
                    "force_rerun": bool(ctx.get("force_rerun")),
                }
                pub = _TM._public_review(entry)
                # 仅对项目仍存活的待恢复上下文重新登记落盘 out_dir，不为孤儿项目扩大白名单。
                self.service._trust_persisted_payload(payload, entry)
                with self._lock:
                    self._pending_reviews[rid] = entry
                run.waiting_reviews[pid] = pub
                run.review_contexts[rid] = _TM._serialize_review_context(entry)
                restored_count += 1

            if run.waiting_reviews:
                with self._lock:
                    self._runs[pipeline_id] = run
                run.push(force=True)
            else:
                # 所有待挑片项目均已删除：当场收尾，不留僵尸 running 父卡。
                run.finish()

        if restored_count:
            self._emit_pending_reviews()
        return restored_count

    def _resolve_steps(self, steps: Any, mode_id: str) -> list[dict[str, Any]]:
        if steps:
            return _TM.validate_steps(steps)
        wanted = str(mode_id or getattr(self.service.cfg.app, "active_task_mode", "") or "").strip()
        if not wanted:
            wanted = _TM.DEFAULT_TASK_MODE_ID
        for mode in _TM.all_modes(getattr(self.service.cfg.app, "task_modes", [])):
            if mode["id"] == wanted:
                return _TM.validate_steps(mode.get("steps") or [])
        # 配置里存着一个已经不存在的模式：回默认，不在这里抛错，否则下载会整条失败。
        fallback = _TM.builtin_mode(_TM.DEFAULT_TASK_MODE_ID) or _TM.BUILTIN_TASK_MODES[0]
        return _TM.validate_steps(fallback.get("steps") or [])
