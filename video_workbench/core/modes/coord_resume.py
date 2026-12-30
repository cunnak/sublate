"""Resume interrupted pipelines and attach retried child jobs."""

from __future__ import annotations

import threading
import time
from typing import Any

from video_workbench.app.errors import WBError

from video_workbench.core.modes._proxy import _TM

_SUB_APPLY_MODULES = frozenset({"subtitle.split", "subtitle.optimize", "subtitle.translate"})


class CoordResumeMixin:
    def resume_pipeline(self, pipeline_id: str) -> dict[str, Any]:
        """断点续跑（D12）：保留原卡不动，另起一条新父任务接着跑。

        为什么不复活原卡：原卡里那条失败记录本身就是信号（同一素材反复失败
        说明素材有问题），覆盖掉就看不到它了。
        """
        old = self.service.jobs.get(pipeline_id)
        status = str(old.get("status") or "")
        if status in ("queued", "running"):
            raise WBError("CONFLICT", "流水线正在进行中，不能续跑")
        payload = old.get("payload") if isinstance(old.get("payload"), dict) else {}
        # 重启后名单是空的：原流水线落盘的 out_dir 是启动时校验过的，续跑时重新登记。
        self.service._trust_persisted_payload(payload)
        steps = [dict(step) for step in (payload.get("steps") or []) if isinstance(step, dict)]
        if not steps:
            raise WBError("CONFLICT", "这条流水线没有可续跑的步骤")
        result = old.get("result") if isinstance(old.get("result"), dict) else {}
        groups = [g for g in (result.get("groups") or []) if isinstance(g, dict)]
        project_ids = [str(pid) for pid in (payload.get("project_ids") or []) if str(pid)]
        if not project_ids:
            # 下载发起的流水线 payload.project_ids 天生是空的（下载成功之后项目
            # 才存在），真实项目号只活在快照的分组里。不从这里补，续跑会一律
            # 判「全部失效」，用户永远续不上一条下载流水线。
            project_ids = [
                str(group.get("project_id") or "")
                for group in groups
                if str(group.get("group_key") or "") not in (_TM._MERGED_GROUP_KEY,)
            ]
            project_ids = [pid for pid in dict.fromkeys(project_ids) if pid]
        merged_id, merged_title, merge_ok = self._merge_state(groups)
        merge_index = next((i for i, step in enumerate(steps) if step["module"] == "merge.run"), -1)
        post_steps = steps[merge_index + 1 :] if merge_index >= 0 else []
        can_resume_merged = bool(merge_ok and merged_id and post_steps)
        has_merged_group_pid = any(
            str(group.get("group_key") or "") == _TM._MERGED_GROUP_KEY
            and str(group.get("project_id") or "").strip()
            for group in groups
        )
        if not project_ids and not can_resume_merged:
            if merge_ok and merged_id and not post_steps:
                raise WBError("CONFLICT", "这条流水线没有可续跑的步骤")
            if str(payload.get("source_kind") or "") == "download":
                # 下载那一格没成功过，所以连项目都没有：这不是「素材被删」，
                # 报 NOT_FOUND 会把人引去素材库找一个根本不存在的项目。
                raise WBError(
                    "CONFLICT",
                    "这次下载还没产出项目，无法续跑；请重新发起下载",
                )
            if str(payload.get("source_kind") or "") == "merge" and not has_merged_group_pid:
                # 直接从本地片段合并发起的流水线在合并完成前没有项目号；
                # 合并失败或中断于合并阶段时同样没有可续跑的项目，给清晰提示。
                raise WBError(
                    "CONFLICT",
                    "这次合并还没产出成片项目，无法续跑；请重新发起合并",
                )
            raise WBError("NOT_FOUND", "项目或源视频已删除，无法续跑")
        alive = [pid for pid in project_ids if self._project_alive(pid)]
        if not alive and not can_resume_merged:
            # D12 上半：单项目、或全部失效 —— 什么都不建，连 job.created 都不发。
            # 发了会先闪一张永远跑不起来的卡，用户还得自己删。
            raise WBError("NOT_FOUND", "项目或源视频已删除，无法续跑")
        dead = [pid for pid in project_ids if pid not in alive]
        done = self._succeeded_steps(groups)
        done_jobs = self._succeeded_step_jobs(groups)
        skip_existing_value = bool(payload.get("skip_existing"))
        force_rerun_value = bool(payload.get("force_rerun"))
        run = self.create_pipeline(
            mode_id=str(payload.get("mode_id") or ""),
            mode_name=str(payload.get("mode_name") or ""),
            source_kind="resume",
            title=str(payload.get("title") or ""),
            collection_title=str(payload.get("collection_title") or ""),
            out_dir=str(payload.get("out_dir") or ""),
            steps=steps,
            # 失效项目也要进 project_ids：骨架得为它们铺出分组，
            # 否则 skip_group 找不到槽，「已删」这件事在折叠栏里没有落点。
            project_ids=project_ids,
            resumed_from=str(pipeline_id),
            skip_existing=skip_existing_value,
            force_rerun=force_rerun_value,
        )
        if run is None:
            raise WBError("CONFLICT", "续跑没能建立父任务")
        saved_selections = result.get("review_selections")
        if isinstance(saved_selections, dict):
            run.review_selections = {
                str(pid): [str(cid) for cid in (ids or []) if str(cid)]
                for pid, ids in saved_selections.items()
                if str(pid) and isinstance(ids, list)
            }
        self.service.repo.job_update(run.pipeline_id, attempts=int(old.get("attempts") or 0) + 1)
        # D12 下半：失效项目只跳过自己那几组，其余照常跑。
        for pid in dead:
            run.skip_group(pid, "项目或源视频已删除")
        if merge_ok and merged_id:
            # 成片项目已经存在：先把成片那一组挂到真实项目上，再继承它已完成的步骤。
            run.merged_project(merged_id, merged_title)
        inherited: list[dict[str, Any]] = []
        for pid, modules in done.items():
            for module in sorted(modules):
                # 只继承**产物真的还在**的步骤。库里那条成功记录可能是上一轮
                # 留下的，而字幕/总结/成片文件早被用户删了 —— 继承一个空壳，
                # 下游会读空字幕然后失败，现场看起来像「续跑坏了」。
                if not self._step_artifact_ok(pid, module):
                    continue
                orig_job_id = done_jobs.get((pid, module), "")
                run.inherit(pid, module, job_id=orig_job_id)
                inherited.append({"project_id": pid, "module": module})
        if inherited:
            run.push(force=True)
        mode_id_value = str(payload.get("mode_id") or "")
        collection_value = str(payload.get("collection_title") or "")
        out_dir_value = str(payload.get("out_dir") or "")
        with self.service.jobs.bind_pipeline(run.pipeline_id):
            if can_resume_merged:
                # 合并已经成过了：别再把用户丢回「待确认合并」那一页让他点第二次。
                # 直接从成片项目的下一个未完成步接着跑。
                kwargs: dict[str, Any] = {}
                if out_dir_value:
                    kwargs["out_dir"] = out_dir_value
                if skip_existing_value:
                    kwargs["skip_existing"] = True
                if force_rerun_value:
                    kwargs["force_rerun"] = True
                self._spawn(
                    self._run_project,
                    merged_id,
                    post_steps,
                    mode_id_value,
                    collection_value,
                    **kwargs,
                )
            else:
                launch_kwargs: dict[str, Any] = {}
                if skip_existing_value:
                    launch_kwargs["skip_existing"] = True
                if force_rerun_value:
                    launch_kwargs["force_rerun"] = True
                self._launch(
                    alive, steps, mode_id_value, collection_value, out_dir_value, **launch_kwargs
                )
        resumed_projects = alive if alive else ([merged_id] if can_resume_merged else [])
        return {
            "pipeline_id": run.pipeline_id,
            "resumed_from": str(pipeline_id),
            "projects": resumed_projects,
            "skipped": dead,
            "inherited": inherited,
        }

    @staticmethod
    def _succeeded_step_jobs(groups: list[dict[str, Any]]) -> dict[tuple[str, str], str]:
        """提取旧快照里已成功步骤的原 ``job_id``，供续跑继承后支持单步重跑。"""
        mapping: dict[tuple[str, str], str] = {}
        shared = {_TM._SHARED_DOWNLOAD_KEY, _TM._SHARED_MERGE_KEY, _TM._SHARED_COLLECTION_KEY}
        for group in groups:
            if str(group.get("group_key") or "") in shared:
                continue
            project_id = str(group.get("project_id") or "")
            if not project_id:
                continue
            for slot in group.get("steps") or []:
                if str(slot.get("status") or "") != "succeeded":
                    continue
                module = str(slot.get("module") or "")
                jid = str(slot.get("job_id") or "").strip()
                if module and jid:
                    mapping[(project_id, module)] = jid
        return mapping

    def attach_retried_child(
        self, pipeline_id: str, old_job_id: str, new_job: dict[str, Any]
    ) -> None:
        """单步重试回挂：新任务号接回原槽，**不自动续跑下游**。

        为什么不自动续跑：用户点的是"重试这一步"，不是"从头再跑一遍"。
        自动往下跑会让一次误点变成一次意外重跑（还可能是几小时的转录）。

        父卡已经终结（内存里没有 run）时不能直接返回：用户看到的是「重试成功」
        却在新任务跑完之后，父卡里那一格还挂着旧任务号和旧错误——回挂这件事
        必须落到库里，哪怕只能改快照。
        """
        run = self.get_run(pipeline_id)
        new_id_value = str(new_job.get("id") or "")
        module = str(new_job.get("type") or "")
        project_id = str(new_job.get("project_id") or "")
        if run is None:
            if self._attach_retried_child_row(pipeline_id, old_job_id, new_job):
                self._watch_retried_child_row(
                    pipeline_id, old_job_id, new_id_value, module=module, project_id=project_id
                )
            return
        slot_key = run.rebind_job(old_job_id, new_job)
        if not slot_key:
            return

        def _watch() -> None:
            try:
                while True:
                    if run.is_canceled():
                        return
                    try:
                        current = self.service.jobs.get(new_id_value)
                    except Exception:  # noqa: BLE001
                        return
                    status_text = str(current.get("status") or "")
                    if status_text == "succeeded" and module in _SUB_APPLY_MODULES:
                        try:
                            current = self._apply_rerun_post_steps(module, project_id, current)
                        except Exception as exc:  # noqa: BLE001 - 子任务成功但落库失败
                            run.end_step(slot_key, "failed", _TM._err_text(exc))
                            break
                    run.note_child(slot_key, current)
                    if status_text in ("succeeded", "failed", "canceled"):
                        break
                    time.sleep(self.POLL_SECONDS)
            finally:
                run.done_thread()
                if run.idle():
                    if all(
                        str(slot.get("status")) in ("succeeded", "skipped") for slot in run.slots()
                    ):
                        run.clear_partial()
                    with self._lock:
                        self._runs.pop(run.pipeline_id, None)
                    run.finish()

        thread = threading.Thread(
            target=_watch, name=f"wb-pipeline-retry-{new_id_value}", daemon=True
        )
        with self._lock:
            self._threads = [item for item in self._threads if item.is_alive()]
            self._threads.append(thread)
        run.add_thread(thread)
        thread.start()

    def _attach_retried_child_row(
        self, pipeline_id: str, old_job_id: str, new_job: dict[str, Any]
    ) -> bool:
        with self._pipeline_state_guard(pipeline_id):
            return self._attach_retried_child_row_locked(pipeline_id, old_job_id, new_job)

    def _attach_retried_child_row_locked(
        self, pipeline_id: str, old_job_id: str, new_job: dict[str, Any]
    ) -> bool:
        """父卡已终结时的回挂：只改库里的快照，不复活 run。

        为什么不复活：父卡已经是终态，把它拉回 running 等于抹掉那条失败记录
        （同一素材反复失败本身就是信号）。用户要的是「这一格接上新任务」，
        不是「整条流水线重新开始跑」。
        """
        try:
            row = self.service.repo.job_get(pipeline_id)
        except Exception:  # noqa: BLE001
            return False
        if not row:
            return False
        result = row.get("result") if isinstance(row.get("result"), dict) else {}
        groups = result.get("groups")
        if not isinstance(groups, list):
            return False
        new_id_value = str(new_job.get("id") or "")
        hit = False
        for group in groups:
            if not isinstance(group, dict):
                continue
            for slot in group.get("steps") or []:
                if str(slot.get("job_id") or "") != str(old_job_id):
                    continue
                slot["job_id"] = new_id_value
                slot["status"] = "running"
                slot["progress"] = 0.0
                slot["stage"] = ""
                slot["error_message"] = ""
                slot["can_retry"] = False
                slot["can_cancel"] = True
                slot["retried_standalone"] = True
                hit = True
        if not hit:
            return False
        children = [str(item) for item in (result.get("child_job_ids") or [])]
        children = [new_id_value if item == str(old_job_id) else item for item in children]
        if new_id_value not in children:
            children.append(new_id_value)
        result["child_job_ids"] = list(dict.fromkeys(children))
        self._recount_snapshot(result)
        try:
            self.service.repo.job_update(pipeline_id, result=result)
        except Exception as exc:  # noqa: BLE001
            _TM.logger.warning("重试回挂写库失败（%s）：%s", pipeline_id, _TM._err_text(exc))
            return False
        try:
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
        except Exception as exc:  # noqa: BLE001
            _TM.logger.warning("重试回挂事件推送失败（%s）：%s", pipeline_id, _TM._err_text(exc))
        return True

    @staticmethod
    def _recount_snapshot(result: dict[str, Any]) -> None:
        """重算快照里的 summary：槽状态被改过之后，计数不能留着旧的。"""
        slots: list[dict[str, Any]] = []
        for group in result.get("groups") or []:
            if isinstance(group, dict):
                slots.extend(slot for slot in (group.get("steps") or []) if isinstance(slot, dict))
        result["summary"] = _TM._summary_of(slots)

    def _watch_retried_child_row(
        self,
        pipeline_id: str,
        old_job_id: str,
        new_job_id: str,
        *,
        module: str = "",
        project_id: str = "",
    ) -> None:
        """父卡已终结：后台跟到新任务终态，每圈把读数写回库里那格。

        这一路**不受父卡 finished 阻挡**——父卡终态是历史，重试是现在。
        也不自动续跑下游：用户点的是「重试这一步」。
        """

        def _watch() -> None:
            try:
                while True:
                    try:
                        current = self.service.jobs.get(new_job_id)
                    except Exception:  # noqa: BLE001
                        return
                    status = str(current.get("status") or "")
                    if status == "succeeded" and module in _SUB_APPLY_MODULES:
                        try:
                            current = self._apply_rerun_post_steps(module, project_id, current)
                        except Exception as exc:  # noqa: BLE001 - 后处理失败要把槽标失败
                            failed = dict(current)
                            failed["status"] = "failed"
                            failed["error_message"] = f"后处理失败：{_TM._err_text(exc)}"
                            failed["stage"] = str(failed["error_message"])
                            self._patch_retried_row(pipeline_id, new_job_id, failed)
                            return
                    self._patch_retried_row(pipeline_id, new_job_id, current)
                    if status in ("succeeded", "failed", "canceled"):
                        if status == "succeeded":
                            self._clear_partial_row(pipeline_id)
                        return
                    time.sleep(self.POLL_SECONDS)
            except Exception as exc:  # noqa: BLE001 - 后台线程不能把异常抛给空气
                _TM.logger.warning("重试回挂跟踪失败（%s）：%s", pipeline_id, _TM._err_text(exc))

        thread = threading.Thread(
            target=_watch, name=f"wb-pipeline-retry-{new_job_id}", daemon=True
        )
        with self._lock:
            self._threads = [item for item in self._threads if item.is_alive()]
            self._threads.append(thread)
        thread.start()

    def _patch_retried_row(self, pipeline_id: str, new_job_id: str, child: dict[str, Any]) -> None:
        with self._pipeline_state_guard(pipeline_id):
            self._patch_retried_row_locked(pipeline_id, new_job_id, child)

    def _patch_retried_row_locked(
        self, pipeline_id: str, new_job_id: str, child: dict[str, Any]
    ) -> None:
        try:
            row = self.service.repo.job_get(pipeline_id)
        except Exception:  # noqa: BLE001
            return
        result = row.get("result") if isinstance(row.get("result"), dict) else {}
        groups = result.get("groups")
        if not isinstance(groups, list):
            return
        status = str(child.get("status") or "")
        for group in groups:
            if not isinstance(group, dict):
                continue
            for slot in group.get("steps") or []:
                if str(slot.get("job_id") or "") != str(new_job_id):
                    continue
                if status:
                    slot["status"] = status
                if status == "succeeded":
                    slot["progress"] = 1.0
                elif status in ("running", "queued"):
                    slot["progress"] = max(0.0, min(1.0, float(child.get("progress") or 0.0)))
                slot["stage"] = str(child.get("stage") or "")
                if status == "failed":
                    slot["error_message"] = str(child.get("error_message") or "")
                slot["can_cancel"] = status in ("running", "queued")
        self._recount_snapshot(result)
        try:
            self.service.repo.job_update(pipeline_id, result=result)
            self.service.events.emit("job.updated", {"id": pipeline_id, "result": result})
        except Exception as exc:  # noqa: BLE001
            _TM.logger.warning("重试回挂进度写入失败（%s）：%s", pipeline_id, _TM._err_text(exc))

    def _clear_partial_row(self, pipeline_id: str) -> None:
        """全部步骤都成功/跳过了：把「部分完成」那道旧伤从库里抹掉。"""
        with self._pipeline_state_guard(pipeline_id):
            self._clear_partial_row_locked(pipeline_id)

    def _clear_partial_row_locked(self, pipeline_id: str) -> None:
        try:
            row = self.service.repo.job_get(pipeline_id)
        except Exception:  # noqa: BLE001
            return
        if str(row.get("error_code") or "") != "PIPELINE_PARTIAL":
            return
        result = row.get("result") if isinstance(row.get("result"), dict) else {}
        slots = [
            slot
            for group in (result.get("groups") or [])
            if isinstance(group, dict)
            for slot in (group.get("steps") or [])
            if isinstance(slot, dict)
        ]
        if not slots or any(
            str(slot.get("status")) not in ("succeeded", "skipped") for slot in slots
        ):
            return
        result["partial_ok"] = False
        self._recount_snapshot(result)
        try:
            self.service.repo.job_update(
                pipeline_id,
                status="succeeded",
                progress=1.0,
                result=result,
                error_code="",
                error_message="",
            )
            self.service.events.emit_now(
                "job.finished",
                {
                    "id": pipeline_id,
                    "status": "succeeded",
                    "stage": "已完成",
                    "progress": 1.0,
                    "result": result,
                },
            )
        except Exception as exc:  # noqa: BLE001
            _TM.logger.warning("清除部分完成状态失败（%s）：%s", pipeline_id, _TM._err_text(exc))
