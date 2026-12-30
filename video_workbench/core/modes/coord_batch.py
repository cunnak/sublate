"""Download watching, batch fan-out, collection overview, and merge staging."""

from __future__ import annotations

import threading
import time
import uuid
from pathlib import Path
from typing import Any

from video_workbench.core.modes._proxy import _TM


class CoordBatchMixin:
    def _watch_download(
        self, job_id: str, steps: list[dict[str, Any]], mode_id: str, out_dir: str = ""
    ) -> None:
        """盯住下载批次，把它当成流水线真正的第一步（download.batch 槽）。

        为什么必须走 begin_step/_wait_job/end_step 这一套：以前这里是自己 sleep
        轮询 + 手工 mark，于是「下载」这一格永远只有 0% 和 100% 两帧（拿不到批次
        的真实进度），而且 _wait_job 里那条取消检查也一起绕过了 —— 用户点了取消，
        它照样把下载跑完再去起后处理。
        """
        run = self._current_run()
        slot_key = run.begin_step(_TM._SHARED_DOWNLOAD_KEY, "download.batch") if run else ""
        try:
            job = self._wait_job(job_id)
        except Exception as exc:  # noqa: BLE001 - 后台线程不能把异常抛给空气
            text = _TM._err_text(exc)
            canceled = str(getattr(exc, "code", "") or "") == "CANCELED"
            if run is not None:
                run.end_step(slot_key, "canceled" if canceled else "failed", text)
            if not canceled:
                self._toast(f"处理模式未启动：{text}", "error")
            return
        if str(job.get("status")) != "succeeded":
            text = str(job.get("error_message") or "下载未成功")
            self._toast("下载未成功，处理模式已跳过", "warning")
            if run is not None:
                run.end_step(slot_key, "failed", text)
            return
        result = job.get("result") if isinstance(job.get("result"), dict) else {}
        # 防御兜底：旧版 batch_worker 没把子任务 result 里的 project_id 提上来时，
        # 用 job_id 再问一次子任务的 result（单一真源仍是 download.item 的返回）。
        items = result.get("items") if isinstance(result.get("items"), list) else []
        for item in items:
            if not isinstance(item, dict):
                continue
            if not item.get("project_id") and item.get("job_id"):
                try:
                    child = self.service.jobs.get(str(item.get("job_id")))
                except Exception:  # noqa: BLE001 - 兜底读不到不影响正常路径
                    child = {}
                child_result = child.get("result") if isinstance(child.get("result"), dict) else {}
                if child_result.get("project_id"):
                    item["project_id"] = child_result.get("project_id")
                if not item.get("reused") and child_result.get("reused"):
                    item["reused"] = True
        ids = _TM._extract_project_ids(result)
        if not ids:
            text = "下载完成但没有成功的项目（0 个有效 project_id）"
            self._toast(f"{text}，处理模式启动失败", "error")
            if run is not None:
                run.end_step(slot_key, "failed", text)
            return
        if run is not None:
            # D7-6b：只对 reused=True 的旧项目按项目粒度 skip_existing，
            # 同批新下载的项目不受影响（集合在 _run_project 里按 project_id 判）。
            run.skip_existing_project_ids.update(_TM._extract_reused_project_ids(result))
            run.end_step(slot_key, "succeeded")
            run.add_projects(ids)
        try:
            collection_title = ""
            for project_id in ids:
                project = self._project(project_id)
                collection_title = str(project.get("collection_title") or "").strip()
                if collection_title:
                    break
            self.start_for_projects(
                ids,
                steps,
                mode_id,
                collection_title=collection_title,
                out_dir=out_dir,
                pipeline_id=run.pipeline_id if run is not None else "",
                source_kind="download",
            )
        except Exception as exc:  # noqa: BLE001
            self._toast(f"处理模式启动失败：{_TM._err_text(exc)}", "error")

    def _launch(
        self,
        project_ids: list[str],
        steps: list[dict[str, Any]],
        mode_id: str,
        collection_title: str,
        out_dir: str = "",
        *,
        skip_existing: bool = False,
        force_rerun: bool = False,
    ) -> None:
        collection_title = self._resolve_collection_title(project_ids, steps, collection_title)
        clean_out_dir = str(out_dir or "").strip()
        merge_index = next((i for i, step in enumerate(steps) if step["module"] == "merge.run"), -1)
        if merge_index < 0:
            if self._wants_collection_overview(project_ids, steps):
                batch_kwargs: dict[str, Any] = {}
                if skip_existing:
                    batch_kwargs["skip_existing"] = True
                if force_rerun:
                    batch_kwargs["force_rerun"] = True
                if clean_out_dir:
                    self._spawn(
                        self._run_batch,
                        project_ids,
                        steps,
                        mode_id,
                        collection_title,
                        clean_out_dir,
                        **batch_kwargs,
                    )
                else:
                    self._spawn(
                        self._run_batch,
                        project_ids,
                        steps,
                        mode_id,
                        collection_title,
                        **batch_kwargs,
                    )
                return
            for project_id in project_ids:
                proj_kwargs: dict[str, Any] = {}
                if clean_out_dir:
                    proj_kwargs["out_dir"] = clean_out_dir
                if skip_existing:
                    proj_kwargs["skip_existing"] = True
                if force_rerun:
                    proj_kwargs["force_rerun"] = True
                self._spawn(
                    self._run_project,
                    project_id,
                    steps,
                    mode_id,
                    collection_title,
                    **proj_kwargs,
                )
            return

        pre_steps = steps[:merge_index]
        merge_params = dict(steps[merge_index].get("params") or {})
        post_steps = steps[merge_index + 1 :]
        if pre_steps:
            pre_kwargs: dict[str, Any] = {}
            if skip_existing:
                pre_kwargs["skip_existing"] = True
            if force_rerun:
                pre_kwargs["force_rerun"] = True
            self._spawn(
                self._run_pre_then_queue_merge,
                project_ids,
                pre_steps,
                post_steps,
                merge_params,
                mode_id,
                collection_title,
                clean_out_dir,
                **pre_kwargs,
            )
            return
        # 合并是第一步：素材就是各项目现有的源文件，直接进待确认队列。
        segments: list[dict[str, Any]] = []
        for project_id in project_ids:
            path = self._source_path(project_id)
            if not path:
                continue
            project = self._project(project_id)
            segments.append(
                {
                    "path": path,
                    "name": str(project.get("title") or project_id),
                    "project_id": project_id,
                }
            )
        self._register_pending(
            segments,
            post_steps,
            merge_params,
            mode_id,
            collection_title,
            clean_out_dir,
            skip_existing=skip_existing,
            force_rerun=force_rerun,
        )

    @staticmethod
    def _wants_collection_overview(project_ids: list[str], steps: list[dict[str, Any]]) -> bool:
        """合集总览只对"同一批至少两条"有意义，单条项目的模式不该触发它。"""
        if len(project_ids) < 2:
            return False
        return any(step["module"] == "summary.collection" for step in steps)

    def _resolve_collection_title(
        self, project_ids: list[str], steps: list[dict[str, Any]], collection_title: str
    ) -> str:
        """本地导入不带合集名：批次要出总览时就地补一个，并写回每条项目。"""
        title = str(collection_title or "").strip()
        if title or not self._wants_collection_overview(project_ids, steps):
            return title
        first = self._project(project_ids[0])
        title = str(first.get("title") or "").strip()
        if not title:
            title = f"批次-{time.strftime('%Y%m%d-%H%M%S')}"
        for project_id in project_ids:
            try:
                self.service.repo.project_update(project_id, collection_title=title)
            except Exception as exc:  # noqa: BLE001 - 写不回名字也要把批次跑完
                _TM.logger.warning("合集名写回失败（%s）：%s", project_id, _TM._err_text(exc))
        return title

    def _run_batch(
        self,
        project_ids: list[str],
        steps: list[dict[str, Any]],
        mode_id: str,
        collection_title: str,
        out_dir: str = "",
        *,
        skip_existing: bool = False,
        force_rerun: bool = False,
    ) -> None:
        """整批并行跑完再统一补合集总览：总览要求同合集每条都有总结。"""
        states: list[dict[str, Any]] = []
        guard = threading.Lock()
        clean_out_dir = str(out_dir or "").strip()

        def _work(project_id: str) -> None:
            kwargs: dict[str, Any] = {"return_state": True}
            if clean_out_dir:
                kwargs["out_dir"] = clean_out_dir
            if skip_existing:
                kwargs["skip_existing"] = True
            if force_rerun:
                kwargs["force_rerun"] = True
            state = self._run_project(project_id, steps, mode_id, collection_title, **kwargs)
            if state is not None:
                with guard:
                    states.append(state)

        threads = [self._spawn(_work, project_id) for project_id in project_ids]
        for thread in threads:
            thread.join()
        # 总览槽由 _finalize_collection_overview 里的 begin_step 起：这里先标一次
        # running 只会多推一条事件，进度照样被 begin_step 归零。
        self._finalize_collection_overview(project_ids, steps, mode_id, collection_title, states)

    def _finalize_collection_overview(
        self,
        project_ids: list[str],
        steps: list[dict[str, Any]],
        mode_id: str,
        collection_title: str,
        states: list[dict[str, Any]],
    ) -> None:
        run = self._current_run()
        slot_key = run.begin_step(_TM._SHARED_COLLECTION_KEY, "summary.collection") if run else ""
        reason = ""
        if not self._wants_collection_overview(project_ids, steps) or not collection_title:
            reason = "单集不需要合集总览"
        key = f"{mode_id}:{collection_title}"
        summarized = {
            str(state.get("project_id") or "") for state in states if state.get("has_summary")
        }
        done_keys = run.collections_done if run is not None else self._legacy_collections_done
        if not reason:
            with self._lock:
                if key in done_keys:
                    reason = "本批已生成过合集总览"
            if not reason and len(summarized) < 2:
                reason = "同一合集里有总结的条目不足两条"
        if not reason:
            try:
                started = self.service.summary_collection_overview(collection=collection_title)
            except Exception as exc:  # noqa: BLE001 - 总览是锦上添花，不该让整批失败
                text = _TM._err_text(exc)
                _TM.logger.warning("合集总览未生成（%s）：%s", collection_title, text)
                if str(getattr(exc, "code", "") or "") != "CONFLICT":
                    self._toast(f"合集总览失败：{text}", "warning")
                if run is not None:
                    run.end_step(slot_key, "failed", text)
                return
            # 它真的派了一条 summary.collection 子任务：必须等它跑完，
            # 而不是拿到任务号就宣布这一步成功（那等于替用户宣布「总览写好了」，
            # 而实际可能要跑几分钟，失败也无从得知）。
            job_id = ""
            if isinstance(started, dict):
                job_id = _TM._job_id(started.get("job"))
            if job_id:
                try:
                    done = self._wait_job(job_id)
                except Exception as exc:  # noqa: BLE001
                    text = _TM._err_text(exc)
                    if run is not None:
                        run.end_step(slot_key, "failed", text)
                    return
                if str(done.get("status")) != "succeeded":
                    text = str(done.get("error_message") or "合集总览失败")
                    if run is not None:
                        run.end_step(slot_key, "failed", text)
                    return
            with self._lock:
                done_keys.add(key)
        if run is not None:
            if reason:
                run.end_step(slot_key, "skipped", reason)
            else:
                run.end_step(slot_key, "succeeded")

    def _run_pre_then_queue_merge(
        self,
        project_ids: list[str],
        pre_steps: list[dict[str, Any]],
        post_steps: list[dict[str, Any]],
        merge_params: dict[str, Any],
        mode_id: str,
        collection_title: str,
        out_dir: str = "",
        *,
        skip_existing: bool = False,
        force_rerun: bool = False,
    ) -> None:
        segments: list[dict[str, Any]] = []
        clean_out_dir = str(out_dir or "").strip()
        for project_id in project_ids:
            kwargs: dict[str, Any] = {"return_state": True}
            if clean_out_dir:
                kwargs["out_dir"] = clean_out_dir
            if skip_existing:
                kwargs["skip_existing"] = True
            if force_rerun:
                kwargs["force_rerun"] = True
            state = self._run_project(project_id, pre_steps, mode_id, collection_title, **kwargs)
            if not state:
                continue
            path = str(state.get("last_video_path") or "") or self._source_path(project_id)
            if not path:
                continue
            project = self._project(project_id)
            segments.append(
                {
                    "path": path,
                    "name": str(project.get("title") or project_id),
                    "project_id": project_id,
                }
            )
        self._register_pending(
            segments,
            post_steps,
            merge_params,
            mode_id,
            collection_title,
            clean_out_dir,
            skip_existing=skip_existing,
            force_rerun=force_rerun,
        )

    def _register_pending(
        self,
        segments: list[dict[str, Any]],
        post_steps: list[dict[str, Any]],
        merge_params: dict[str, Any],
        mode_id: str,
        collection_title: str,
        out_dir: str = "",
        *,
        skip_existing: bool = False,
        force_rerun: bool = False,
    ) -> None:
        if len(segments) < 2:
            self._toast("待合并的片段不足两段，合并步骤已跳过", "warning")
            run = self._current_run()
            if run is not None:
                slot_key = run.begin_step(_TM._SHARED_MERGE_KEY, "merge.run")
                run.end_step(slot_key, "failed", "待合并的片段不足两段，合并步骤无法执行")
                with run._lock:
                    run._started = True
                self._maybe_finish(run)
            return
        pending = {
            "id": f"pm_{uuid.uuid4().hex[:10]}",
            "title": str(merge_params.get("out_name") or collection_title or "合并视频"),
            "mode": str(merge_params.get("mode") or "auto"),
            "out_dir": str(out_dir or "").strip(),
            "segments": segments,
            "post_steps": post_steps,
            "mode_id": mode_id,
            "collection_title": collection_title,
            "skip_existing": bool(skip_existing),
            "force_rerun": bool(force_rerun),
            "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        }
        run = self._current_run()
        if run is not None:
            pending["pipeline_id"] = run.pipeline_id
        with self._lock:
            self._pending[pending["id"]] = pending
        if run is not None:
            run.enter_waiting_merge(pending["id"])
        self._emit_pending()
        self.service.events.emit("task_mode.waiting_merge", {"pending": _TM._public_pending(pending)})
        self._toast("前序步骤已完成，请在「新建任务」页确认待合并片段顺序并启动合并", "info")

    def _finish_merge(self, pending: dict[str, Any], job: dict[str, Any], title: str) -> None:
        pipeline_id = str(pending.get("pipeline_id") or "")
        with self.service.jobs.bind_pipeline(pipeline_id):
            run = self._current_run()
            try:
                self._finish_merge_inner(pending, job, title)
            finally:
                if run is not None:
                    run.done_thread()
                    self._maybe_finish(run)

    def _finish_merge_inner(self, pending: dict[str, Any], job: dict[str, Any], title: str) -> None:
        run = self._current_run()
        if run is not None:
            run.leave_waiting_merge()
        job_id = str(job.get("id") or "")
        if not job_id:
            self._toast("合并任务没起来，后续步骤已跳过", "error")
            if run is not None:
                slot_key = run.begin_step(_TM._SHARED_MERGE_KEY, "merge.run")
                run.end_step(slot_key, "failed", "合并任务没起来")
            return
        slot_key = run.begin_step(_TM._SHARED_MERGE_KEY, "merge.run") if run is not None else ""
        try:
            done = self._wait_job(job_id)
        except Exception as exc:  # noqa: BLE001
            self._toast(f"合并失败：{_TM._err_text(exc)}", "error")
            if run is not None:
                run.end_step(slot_key, "failed", _TM._err_text(exc))
            return
        if str(done.get("status")) != "succeeded":
            self._toast("合并失败，后续步骤已跳过", "error")
            if run is not None:
                run.end_step(slot_key, "failed", str(done.get("error_message") or "合并失败"))
            return
        result = done.get("result") if isinstance(done.get("result"), dict) else {}
        merged_path = str((result or {}).get("path") or "")
        if not merged_path:
            self._toast("合并完成但找不到产物，后续步骤已跳过", "error")
            if run is not None:
                run.end_step(slot_key, "failed", "合并完成但找不到产物")
            return
        try:
            imported = self.service.import_local([merged_path])
        except Exception as exc:  # noqa: BLE001
            self._toast(f"合并产物导入失败：{_TM._err_text(exc)}", "error")
            if run is not None:
                run.end_step(slot_key, "failed", f"合并产物导入失败：{_TM._err_text(exc)}")
            return
        ids = _TM._extract_project_ids(imported)
        if not ids:
            self._toast("合并产物没导入成项目，后续步骤已跳过", "error")
            if run is not None:
                run.end_step(slot_key, "failed", "合并产物没导入成项目")
            return
        merged_id = ids[0]
        project_title = str(title or "").strip() or Path(merged_path).stem
        if run is not None:
            run.merged_project(merged_id, project_title)
            run.end_step(slot_key, "succeeded")
        try:
            self.service.repo.project_update(merged_id, title=project_title)
        except Exception:  # noqa: BLE001 - 改名失败不影响主流程
            pass
        self.service.events.emit("library.changed", {"reason": "merge"})
        post_steps = list(pending.get("post_steps") or [])
        if post_steps:
            eff_out_dir = str(pending.get("out_dir") or "").strip()
            kwargs: dict[str, Any] = {}
            if eff_out_dir:
                kwargs["out_dir"] = eff_out_dir
            if pending.get("skip_existing"):
                kwargs["skip_existing"] = True
            if pending.get("force_rerun"):
                kwargs["force_rerun"] = True
            self._run_project(
                merged_id,
                post_steps,
                str(pending.get("mode_id") or ""),
                str(pending.get("collection_title") or ""),
                **kwargs,
            )
        else:
            self._toast("合并完成", "info")
