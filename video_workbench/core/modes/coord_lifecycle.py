"""Run creation, cancellation, lookup, and coordinator shutdown."""

from __future__ import annotations

import threading
from pathlib import Path
from typing import TYPE_CHECKING, Any

from video_workbench.app.jobs import PIPELINE_JOB_TYPE
from video_workbench.core.modes._proxy import _TM
from video_workbench.infra.repo import new_id

if TYPE_CHECKING:
    from video_workbench.core.modes.tracker import PipelineRunTracker


class CoordLifecycleMixin:
    def _track(self, thread: threading.Thread) -> None:
        with self._lock:
            self._threads = [item for item in self._threads if item.is_alive()]
            self._threads.append(thread)

    def _spawn(self, target: Any, *args: Any, **kwargs: Any) -> threading.Thread:
        """派一条后台线程，并让它继承当前流水线的绑定。

        为什么要把绑定传下去：_run_batch 会给每个项目再起一条线程，
        那些线程里调 service 方法时若没有绑定，它们提交的子任务就全逃出父卡。

        binding 是 threading.local，**不会**跟着线程走，所以必须在 _wrapped 里
        重新 bind 一次；只在父线程 bind 等于什么都没做（这是返修前真实存在的
        缺陷：子任务的 payload 里没有 pipeline_id，折叠栏里一条都折不进去）。
        """
        run = self._current_run()
        pipeline_id = run.pipeline_id if run is not None else ""

        def _wrapped() -> None:
            try:
                if pipeline_id:
                    with self.service.jobs.bind_pipeline(pipeline_id):
                        target(*args, **kwargs)
                else:
                    target(*args, **kwargs)
            finally:
                if run is not None:
                    run.done_thread()
                    self._maybe_finish(run)

        thread = threading.Thread(target=_wrapped, daemon=True)
        with self._lock:
            self._threads = [item for item in self._threads if item.is_alive()]
            self._threads.append(thread)
        if run is not None:
            run.add_thread(thread)
        thread.start()
        return thread

    def _current_pipeline(self) -> str:
        try:
            return str(self.service.jobs.current_pipeline() or "")
        except Exception:  # noqa: BLE001 - 绑定是锦上添花，读不到就当没绑
            return ""

    def _current_run(self) -> PipelineRunTracker | None:
        pipeline_id = self._current_pipeline()
        if not pipeline_id:
            return None
        with self._lock:
            return self._runs.get(pipeline_id)

    def _maybe_finish(self, run: PipelineRunTracker) -> None:
        if not run.idle():
            return
        with self._lock:
            self._runs.pop(run.pipeline_id, None)
        run.finish()
        self._toast(_TM._run_toast(run), "info" if run.partial_ok is False else "warning")

    def _pipeline_mode_name(self, mode_id: str, steps: list[dict[str, Any]]) -> str:
        wanted = str(mode_id or "").strip()
        for mode in _TM.all_modes(getattr(self.service.cfg.app, "task_modes", [])):
            if wanted and mode["id"] == wanted:
                return str(mode.get("name") or "")
        if not wanted:
            active = str(getattr(self.service.cfg.app, "active_task_mode", "") or "").strip()
            for mode in _TM.all_modes(getattr(self.service.cfg.app, "task_modes", [])):
                if mode["id"] == active:
                    return str(mode.get("name") or "")
        if steps:
            return f"{len(steps)} 步自定义流程"
        return ""

    def create_pipeline(
        self,
        *,
        mode_id: str = "",
        source_kind: str = "",
        title: str = "",
        collection_title: str = "",
        out_dir: str = "",
        steps: Any = None,
        project_ids: list[str] | None = None,
        download_job_id: str = "",
        resumed_from: str = "",
        mode_name: str = "",
        skip_existing: bool = False,
        force_rerun: bool = False,
    ) -> PipelineRunTracker | None:
        """先落库父任务，**再**派子任务。顺序反了会先闪一张孤立的子卡（D 组红线 2）。

        步骤为空（download_only）时返回 None：那种模式下没有流水线可谈，
        凭空建一张「自动化」卡反而让人以为后台还在干活。
        """
        items = list(steps or [])
        if not items:
            return None
        pipeline_id = new_id("job")
        name = str(mode_name or "") or self._pipeline_mode_name(mode_id, items)
        payload = {
            "mode_id": str(mode_id or ""),
            "mode_name": name,
            "source_kind": str(source_kind or ""),
            "title": str(title or ""),
            "collection_title": str(collection_title or ""),
            "out_dir": str(out_dir or ""),
            "steps": [
                {"module": str(s["module"]), "params": dict(s.get("params") or {})} for s in items
            ],
            "download_job_id": str(download_job_id or ""),
            "project_ids": [str(pid) for pid in (project_ids or []) if str(pid).strip()],
            "resumed_from": str(resumed_from or ""),
            "skip_existing": bool(skip_existing),
            "force_rerun": bool(force_rerun),
        }
        run = _TM.PipelineRunTracker(
            self,
            pipeline_id,
            mode_id=str(mode_id or ""),
            mode_name=name,
            source_kind=str(source_kind or ""),
            title=str(title or ""),
            collection_title=str(collection_title or ""),
            out_dir=str(out_dir or ""),
            steps=items,
            project_ids=list(project_ids or []),
            download_job_id=str(download_job_id or ""),
            resumed_from=str(resumed_from or ""),
        )
        try:
            job = self.service.repo.job_create(pipeline_id, PIPELINE_JOB_TYPE, None, payload)
        except Exception as exc:  # noqa: BLE001
            _TM.logger.warning("流水线父任务写入失败：%s", _TM._err_text(exc))
            return None
        try:
            self.service.repo.job_update(
                pipeline_id,
                status="running",
                progress=0.0,
                stage=run.stage_text(),
                result=run.snapshot(),
            )
            job = self.service.repo.job_get(pipeline_id) or job
        except Exception as exc:  # noqa: BLE001
            _TM.logger.warning("流水线父任务状态写入失败：%s", _TM._err_text(exc))
        with self._lock:
            self._runs[pipeline_id] = run
        try:
            self.service.events.emit_now("job.created", {"job": job})
        except Exception as exc:  # noqa: BLE001
            _TM.logger.warning("流水线父任务事件推送失败：%s", _TM._err_text(exc))
        return run

    def get_run(self, pipeline_id: str) -> PipelineRunTracker | None:
        with self._lock:
            return self._runs.get(str(pipeline_id))

    def cancel_pipeline(self, pipeline_id: str) -> dict[str, Any]:
        """整条取消：先置旗、再撤待合并、再杀子任务、最后结父卡。

        顺序有意义：先置旗，正在轮询的线程下一圈就会自己停手，
        不会被下面那次 jobs.cancel 重新拉起来。
        """
        job = self.service.jobs.get(pipeline_id)
        if str(job.get("status") or "") in ("succeeded", "failed", "canceled"):
            return job  # 已终结：幂等返回
        run = self.get_run(pipeline_id)
        if run is not None:
            run.canceled.set()
            pending_id = str(run.pending_merge_id or "")
            if pending_id:
                with self._lock:
                    self._pending.pop(pending_id, None)
                self._emit_pending()
            reviews_removed = False
            with self._lock:
                stale_review_ids = [
                    rid
                    for rid, item in self._pending_reviews.items()
                    if str(item.get("pipeline_id") or "") == str(pipeline_id)
                ]
                for rid in stale_review_ids:
                    self._pending_reviews.pop(rid, None)
                reviews_removed = bool(stale_review_ids)
            if reviews_removed:
                self._emit_pending_reviews()
            snapshot = run.snapshot()
            child_ids = list(snapshot.get("child_job_ids") or [])
            for child_id in child_ids:
                try:
                    child = self.service.jobs.get(child_id)
                except Exception:  # noqa: BLE001 - 子任务可能已被清理
                    continue
                if str(child.get("status") or "") in ("queued", "running"):
                    try:
                        self.service.jobs.cancel(child_id)
                    except Exception as exc:  # noqa: BLE001
                        _TM.logger.warning("取消子任务失败（%s）：%s", child_id, _TM._err_text(exc))
            run.cancel_slots()
            with self._lock:
                self._runs.pop(pipeline_id, None)
            run.finish("canceled")
            return self.service.jobs.get(pipeline_id)
        # 进程重启过、内存里没有这条流水线：至少把库里那行结掉，别让它永远 running。
        self.service.repo.job_update(
            pipeline_id,
            status="canceled",
            stage="已取消",
            error_code="CANCELED",
            error_message="已取消",
        )
        return self.service.jobs.get(pipeline_id)

    def _project_alive(self, project_id: str) -> bool:
        """D12 的「有效」口径：项目记录在，且源视频文件还在盘上。"""
        project = self._project(project_id)
        if not project:
            return False
        return bool(self._source_path(project_id))

    @staticmethod
    def _succeeded_steps(groups: list[dict[str, Any]]) -> dict[str, set[str]]:
        """从旧快照里读出「哪些项目的哪些步已经成功过」。

        只认 status=="succeeded"：skipped 的步没有产物，failed 的更没有。
        共享组（下载/合并/总览）不算任何项目的步骤。
        """
        done: dict[str, set[str]] = {}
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
                if module:
                    done.setdefault(project_id, set()).add(module)
        return done

    def _merge_state(self, groups: list[dict[str, Any]]) -> tuple[str, str, bool]:
        """旧快照里那次合并到底成没成。

        判据是「成片分组已经挂上真实项目号」——那是 merged_project() 在导入成功
        之后才做的事。只看 merge.run 槽的 status 不够：槽标 succeeded 之后还可能
        在导入那一步失败。
        """
        for group in groups:
            if str(group.get("group_key") or "") != _TM._MERGED_GROUP_KEY:
                continue
            merged_id = str(group.get("project_id") or "")
            if not merged_id:
                return "", "", False
            if not self._project_alive(merged_id):
                return "", "", False
            return merged_id, str(group.get("title") or ""), True
        return "", "", False

    def _step_artifact_ok(self, project_id: str, module: str) -> bool:
        """这一步「上次成功」的产物此刻还在不在。

        为什么要现查：库里那条 succeeded 只是历史，用户完全可能删了字幕、
        删了总结、删了导出的成片。继承一个空壳，下游会读空输入然后失败，
        现场看起来像「续跑把好好的东西跑坏了」。
        没有便宜探针的模块（publish.note 这类）按记录继承。
        """
        try:
            if module == "media.proxy":
                res = self.service.media_proxy_status(project_id)
                return str((res or {}).get("status") or "") == "ready"
            if module == "transcribe":
                return bool(self.service.repo.transcript_get(project_id))
            if module == "summary.run":
                return bool(self.service.repo.summary_latest(project_id))
            if module == "clip.focus":
                res = self.service.clip_focus(project_id)
                return bool((res or {}).get("focus"))
            if module == "clip.analyze":
                return bool(self.service.repo.candidate_list(project_id))
            if module == "video.export":
                for asset in self.service.repo.asset_list(project_id):
                    if str(asset.get("kind") or "") != "export":
                        continue
                    path = str(asset.get("path") or "")
                    if path and Path(path).is_file():
                        return True
                return False
        except Exception:  # noqa: BLE001 - 探针坏了就当产物不在，宁可重跑
            return False
        return True

    def shutdown(self) -> None:
        """退出：让所有流水线停手。**不 join** —— 退出路径上不该等几小时的转录。

        D4 跨重启恢复：处于人工挑片挂起态（``waiting_reviews`` 非空且不在等合并）的
        流水线在库中保留 ``status="running"`` 与 ``waiting_review=True``（含
        ``review_contexts``），供下次启动由 ``restore_waiting_reviews()`` 原样恢复；
        其余运行中流水线照旧标 ``canceled``。
        """
        with self._lock:
            self._closed = True
            runs = list(self._runs.values())
            self._runs = {}
            self._pending = {}
            self._pending_reviews = {}
        for run in runs:
            run.canceled.set()
            preserve_review = run.has_only_waiting_reviews()
            if preserve_review:
                run.freeze(preserve_waiting_review=True)
                try:
                    self.service.repo.job_update(
                        run.pipeline_id,
                        status="running",
                        stage=run.stage_text(),
                        progress=run.progress(),
                        result=run.snapshot(),
                    )
                except Exception:  # noqa: BLE001 - 关库竞态里写不进去时库里已有上一份 waiting_review 快照
                    pass
                continue
            # 先冻住 run：还在轮询的线程下一圈 push() 会把 status="running"
            # 再写回去，那张卡就永远停在「进行中」。freeze 顺手把
            # waiting_merge 也清掉——程序都退出了，没有「等人确认合并」这回事。
            run.freeze()
            try:
                self.service.repo.job_update(
                    run.pipeline_id,
                    status="canceled",
                    stage="已取消（程序退出）",
                    error_code="CANCELED",
                    error_message="程序退出，流水线已中止",
                    result=run.snapshot(),
                )
            except Exception:  # noqa: BLE001 - 关库竞态里写不进去是正常的
                pass
