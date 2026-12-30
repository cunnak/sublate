"""Public entry points and merge/review confirmation gates for ``PipelineCoordinator``."""

from __future__ import annotations

import threading
import time
import uuid
from typing import TYPE_CHECKING, Any

from video_workbench.app.errors import WBError
from video_workbench.core.modes._proxy import _TM

if TYPE_CHECKING:
    from video_workbench.core.modes.tracker import PipelineRunTracker


class CoordEntryMixin:
    def resolve_steps(self, steps: Any = None, mode_id: str = "") -> list[dict[str, Any]]:
        """给入口层用的只读解析：判断"这一步到底要不要建父任务"。"""
        return self._resolve_steps(steps, mode_id)

    def start_for_projects(
        self,
        project_ids: list[str],
        steps: Any = None,
        mode_id: str = "",
        *,
        collection_title: str = "",
        out_dir: str = "",
        pipeline_id: str = "",
        title: str = "",
        source_kind: str = "local",
        skip_existing: bool = False,
        force_rerun: bool = False,
    ) -> dict[str, Any]:
        """素材已经在项目库里之后调用：按模式把每条项目跑一遍。"""
        items = self._resolve_steps(steps, mode_id)
        ids = [str(pid) for pid in project_ids if str(pid).strip()]
        if not ids:
            return {"started": False, "projects": [], "mode_id": mode_id}
        if not items:
            return {"started": False, "projects": ids, "mode_id": mode_id}
        clean_out_dir = str(out_dir or "").strip()
        run = self._run_or_create(
            pipeline_id,
            mode_id=mode_id,
            source_kind=source_kind,
            title=title or collection_title or self._project_title(ids[0]),
            collection_title=collection_title,
            out_dir=clean_out_dir,
            steps=items,
            project_ids=ids,
            skip_existing=bool(skip_existing),
            force_rerun=bool(force_rerun),
        )
        pid = run.pipeline_id if run is not None else ""
        launch_kwargs: dict[str, Any] = {}
        if skip_existing:
            launch_kwargs["skip_existing"] = True
        if force_rerun:
            launch_kwargs["force_rerun"] = True
        with self.service.jobs.bind_pipeline(pid):
            self._launch(ids, items, mode_id, collection_title, clean_out_dir, **launch_kwargs)
        out: dict[str, Any] = {
            "started": True,
            "projects": ids,
            "mode_id": mode_id,
            "steps": items,
        }
        if pid:
            out["pipeline_id"] = pid
        return out

    def run_for_existing_projects(
        self,
        project_ids: list[str],
        *,
        mode_id: str = "",
        steps: Any = None,
        out_dir: str = "",
        force_rerun: bool = False,
    ) -> dict[str, Any]:
        """素材库已有项目一键套跑（D1 / D6-2A）。"""
        ids = list(
            dict.fromkeys(str(pid).strip() for pid in (project_ids or []) if str(pid).strip())
        )
        if not ids:
            raise WBError("VALIDATION", "请至少选择 1 个项目")
        for pid in ids:
            if not self.service.repo.project_get(pid):
                raise WBError("NOT_FOUND", f"找不到项目：{pid}")
        items = self._resolve_steps(steps, mode_id)
        if not items:
            raise WBError("VALIDATION", "该处理模式没有可执行的后续步骤")
        has_merge = any(step["module"] == "merge.run" for step in items)
        if has_merge and len(ids) < 2:
            raise WBError("VALIDATION", "该处理模式包含「合并片段」，请至少选择 2 个项目")
        started = self.start_for_projects(
            ids,
            items,
            mode_id=mode_id,
            out_dir=out_dir,
            source_kind="library",
            skip_existing=(not bool(force_rerun)),
            force_rerun=bool(force_rerun),
        )
        pipeline_id = str(started.get("pipeline_id") or "")
        job = self.service.jobs.get(pipeline_id) if pipeline_id else None
        out: dict[str, Any] = {
            "pipeline_id": pipeline_id,
            "job": job,
            "count": len(ids),
        }
        if has_merge and pipeline_id:
            run = self.get_run(pipeline_id)
            if run is not None and run.pending_merge_id:
                with self._lock:
                    pending = self._pending.get(run.pending_merge_id)
                if pending is not None:
                    out["pending_merge"] = _TM._public_pending(pending)
        return out

    def _run_or_create(self, pipeline_id: str, **kwargs: Any) -> PipelineRunTracker | None:
        existing = self.get_run(pipeline_id) if pipeline_id else None
        if existing is not None:
            return existing
        return self.create_pipeline(**kwargs)

    def start_for_download(
        self,
        job_id: str,
        steps: Any = None,
        mode_id: str = "",
        *,
        out_dir: str = "",
        pipeline_id: str = "",
        title: str = "",
        collection_title: str = "",
    ) -> dict[str, Any]:
        """下载任务的产物项目在任务成功后才存在，所以先派一条线程盯它。"""
        items = self._resolve_steps(steps, mode_id)
        if not items:
            return {"started": False, "job_id": job_id, "mode_id": mode_id}
        clean_out_dir = str(out_dir or "").strip()
        run = self._run_or_create(
            pipeline_id,
            mode_id=mode_id,
            source_kind="download",
            title=title or collection_title or "下载后处理",
            collection_title=collection_title,
            out_dir=clean_out_dir,
            steps=items,
            download_job_id=str(job_id),
        )
        if run is not None:
            # 复用到已有 run 时 ctor 那份 download_job_id 是空的（重试/重入都会
            # 走到这里）：快照里「批量下载」那一格会缺子任务号，进度和取消都追不到。
            run.set_download_job(str(job_id))
        pid = run.pipeline_id if run is not None else ""
        with self.service.jobs.bind_pipeline(pid):
            thread = self._spawn(self._watch_download, str(job_id), items, mode_id, clean_out_dir)
            thread.name = f"wb-pipeline-download-{job_id}"
        out: dict[str, Any] = {
            "started": True,
            "job_id": job_id,
            "mode_id": mode_id,
            "steps": items,
        }
        if pid:
            out["pipeline_id"] = pid
        return out

    def pending_merges(self) -> dict[str, Any]:
        with self._lock:
            items = [dict(item) for item in self._pending.values()]
        items.sort(key=lambda item: str(item.get("created_at") or ""))
        return {"items": items, "pending": items, "count": len(items)}

    def confirm_merge(
        self,
        pending_id: str = "",
        paths: Any = None,
        mode: str = "",
        title: str = "",
        post_steps: Any = None,
        out_dir: str = "",
    ) -> dict[str, Any]:
        """用户确认待合并片段之后：起合并任务，成功就导入成新项目再跑后续步骤。

        `pending_id` 命中待确认队列时沿用队列里登记的片段与后续步骤；「合并片段」是
        模式第一步时前端还没有队列记录，这时直接用传入的 `paths` / `post_steps` 起一条。
        """
        key = str(pending_id or "").strip()
        with self._lock:
            pending = self._pending.get(key) if key else None
        if key and pending is None:
            raise WBError("NOT_FOUND", "待合并任务不存在，可能已经启动或取消")
        override = _TM.validate_steps(post_steps) if post_steps else []
        effective_out_dir = str(out_dir or (pending or {}).get("out_dir") or "").strip()
        if pending is None:
            pending = {
                "id": key or f"pm_{uuid.uuid4().hex[:10]}",
                "title": str(title or "合并视频"),
                "mode": str(mode or "auto"),
                "out_dir": effective_out_dir,
                "segments": [],
                "post_steps": override,
                "mode_id": str(getattr(self.service.cfg.app, "active_task_mode", "") or ""),
                "collection_title": "",
                "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
            }
        else:
            pending = dict(pending)
            pending["out_dir"] = effective_out_dir
            if override:
                pending["post_steps"] = override
        chosen = [str(path) for path in (paths or []) if str(path).strip()]
        if not chosen:
            chosen = [str(seg.get("path") or "") for seg in pending.get("segments") or []]
            chosen = [path for path in chosen if path]
        if len(chosen) < 2:
            raise WBError("VALIDATION", "合并至少需要两段素材")
        merge_mode = str(mode or pending.get("mode") or "auto")
        explicit_title = str(title or "").strip()
        pending_title = str(pending.get("title") or "").strip()
        out_name = explicit_title or (
            pending_title if pending_title not in ("", "合并视频") else ""
        )
        merge_kwargs: dict[str, Any] = {
            "paths": chosen,
            "mode": merge_mode,
            "out_name": out_name,
        }
        if effective_out_dir:
            merge_kwargs["out_dir"] = effective_out_dir
        # 队列项若已绑定流水线，合并任务也必须带同一个 pipeline_id：
        # 否则「全部」视图里会多出一张不属于任何父卡的合并卡片。
        pipeline_id = str(pending.get("pipeline_id") or "")
        if not pipeline_id:
            post = list(pending.get("post_steps") or [])
            run = self.create_pipeline(
                mode_id=str(pending.get("mode_id") or ""),
                source_kind="merge",
                title=str(pending.get("title") or "") or "合并片段",
                collection_title=str(pending.get("collection_title") or ""),
                out_dir=effective_out_dir,
                steps=[{"module": "merge.run", "params": {}}] + post,
            )
            if run is not None:
                pipeline_id = run.pipeline_id
                pending["pipeline_id"] = pipeline_id
                pending.setdefault("segments", [])
                for segment in pending.get("segments") or []:
                    pid = str(segment.get("project_id") or "")
                    if pid:
                        run.project_ids.append(pid)
                run._build_groups()
        with self.service.jobs.bind_pipeline(pipeline_id):
            result = self.service.merge_start(**merge_kwargs)
        job = result.get("job") if isinstance(result, dict) else None
        if not isinstance(job, dict):
            job = result if isinstance(result, dict) else {}
        if key:
            with self._lock:
                self._pending.pop(key, None)
        run = self.get_run(pipeline_id) if pipeline_id else None
        thread = threading.Thread(
            target=self._finish_merge,
            args=(pending, job, out_name),
            name=f"wb-pipeline-merge-{pending['id']}",
            daemon=True,
        )
        self._track(thread)
        if run is not None:
            # 在 start() 之前登记：等待合并这段本来 inflight=0，
            # 中间任何一次 done_thread 都会把父卡提前结掉。
            run.add_thread(thread)
        thread.start()
        self._emit_pending()
        out: dict[str, Any] = {"pending_id": pending_id, "job": job, "started": True}
        if pipeline_id:
            out["pipeline_id"] = pipeline_id
        return out

    def cancel_merge(self, pending_id: str) -> dict[str, Any]:
        with self._lock:
            pending = self._pending.pop(str(pending_id), None)
        if pending is None:
            raise WBError("NOT_FOUND", "待合并任务不存在，可能已经启动或取消")
        pipeline_id = str(pending.get("pipeline_id") or "")
        if pipeline_id:
            # 父卡还在等这次合并。不跟着收尾，它会永远停在「待确认合并」上：
            # 用户取消了合并，界面上那张卡却还在等一个永远不会到来的确认。
            try:
                self.cancel_pipeline(pipeline_id)
            except Exception as exc:  # noqa: BLE001 - 收尾失败不该让取消动作本身失败
                _TM.logger.warning("取消待合并所属流水线失败（%s）：%s", pipeline_id, _TM._err_text(exc))
        self._emit_pending()
        result = {"canceled": pending_id}
        result.update(self.pending_merges())
        return result

    def pending_reviews(self) -> dict[str, Any]:
        with self._lock:
            raw = list(self._pending_reviews.values())
        raw.sort(key=lambda item: str(item.get("created_at") or ""))
        items = [_TM._public_review(item) for item in raw]
        return {"items": items, "count": len(items)}

    def confirm_review(
        self, review_id: str, candidate_ids: list[str] | None = None
    ) -> dict[str, Any]:
        rid = str(review_id or "").strip()
        with self._lock:
            existing = self._pending_reviews.get(rid)
        if existing is None:
            raise WBError("NOT_FOUND", "待挑片确认项不存在，可能已处理或取消")
        clean_ids = list(
            dict.fromkeys(str(c).strip() for c in (candidate_ids or []) if str(c).strip())
        )
        if not clean_ids:
            raise WBError("VALIDATION", "请至少选择 1 条切片候选")
        project_id = str(existing.get("project_id") or "")
        valid_ids = {
            str(c.get("id") or "")
            for c in (self.service.repo.candidate_list(project_id) or [])
            if c.get("id")
        }
        if any(cid not in valid_ids for cid in clean_ids):
            raise WBError("VALIDATION", "所选切片候选不存在或不属于当前项目")
        with self._lock:
            entry = self._pending_reviews.pop(rid, None)
        if entry is None:
            raise WBError("NOT_FOUND", "待挑片确认项不存在，可能已处理或取消")
        entry["state"]["selected_candidate_ids"] = clean_ids
        self._emit_pending_reviews()
        pipeline_id = str(entry.get("pipeline_id") or "")
        run = self.get_run(pipeline_id) if pipeline_id else None
        if run is not None:
            run.review_selections[project_id] = list(clean_ids)
        self._persist_review_selection(pipeline_id, project_id, clean_ids)
        if run is not None:
            try:
                run.push(force=True)
            except Exception as exc:  # noqa: BLE001 - 快照推送失败不阻断确认
                _TM.logger.warning("挑片结果写入快照失败：%s", _TM._err_text(exc))
        post_steps = list(entry.get("post_steps") or [])
        stage_msg = f"已确认 {len(clean_ids)} 条候选"
        if run is not None:
            if post_steps:
                kwargs: dict[str, Any] = {"initial_state": dict(entry["state"])}
                out_dir = str(entry.get("out_dir") or "").strip()
                if out_dir:
                    kwargs["out_dir"] = out_dir
                if entry.get("skip_existing"):
                    kwargs["skip_existing"] = True
                if entry.get("force_rerun"):
                    kwargs["force_rerun"] = True
                with self.service.jobs.bind_pipeline(pipeline_id):
                    # 先 _spawn（_inflight + 1）再 leave_waiting_review，防止父卡提前 idle() 收尾。
                    self._spawn(
                        self._run_project,
                        project_id,
                        post_steps,
                        str(entry.get("mode_id") or ""),
                        str(entry.get("collection_title") or ""),
                        **kwargs,
                    )
                run.leave_waiting_review(
                    project_id, status="succeeded", stage=stage_msg, review_id=rid
                )
                self._maybe_finish(run)
            else:
                run.leave_waiting_review(
                    project_id, status="succeeded", stage=stage_msg, review_id=rid
                )
                self._maybe_finish(run)
        return {
            "review_id": rid,
            "pipeline_id": pipeline_id,
            "project_id": project_id,
            "selected_count": len(clean_ids),
            "resumed": True,
        }

    def _persist_review_selection(
        self, pipeline_id: str, project_id: str, clean_ids: list[str]
    ) -> None:
        """把人工挑片结果写进父任务快照，续跑/单步重跑/重启恢复都靠它还原选择。"""
        pid = str(pipeline_id or "").strip()
        if not pid or not project_id:
            return
        try:
            with self._pipeline_state_guard(pid):
                row = self.service.repo.job_get(pid)
                if not row:
                    return
                result = row.get("result") if isinstance(row.get("result"), dict) else {}
                selections = (
                    dict(result.get("review_selections"))
                    if isinstance(result.get("review_selections"), dict)
                    else {}
                )
                selections[str(project_id)] = list(clean_ids)
                result["review_selections"] = selections
                self.service.repo.job_update(pid, result=result)
        except Exception as exc:  # noqa: BLE001 - 持久化失败只记日志
            _TM.logger.warning("挑片结果持久化失败（%s）：%s", pid, _TM._err_text(exc))

    def cancel_review(self, review_id: str) -> dict[str, Any]:
        rid = str(review_id or "").strip()
        with self._lock:
            entry = self._pending_reviews.pop(rid, None)
        if entry is None:
            raise WBError("NOT_FOUND", "待挑片确认项不存在，可能已处理或取消")
        pipeline_id = str(entry.get("pipeline_id") or "")
        project_id = str(entry.get("project_id") or "")
        run = self.get_run(pipeline_id) if pipeline_id else None
        if run is not None:
            run.leave_waiting_review(
                project_id, status="skipped", stage="已取消人工挑片", review_id=rid
            )
            run.skip_steps_after(project_id, "clip.review", "人工挑片已取消，后续步骤已跳过")
            self._maybe_finish(run)
        self._emit_pending_reviews()
        return {"canceled": str(review_id), **self.pending_reviews()}
