"""Per-project pipeline execution loop and step dispatch."""

from __future__ import annotations

import copy
import json
import time
import uuid
from pathlib import Path
from typing import Any

from video_workbench.app.errors import WBError

from video_workbench.core.modes._proxy import _TM


class CoordRunnerMixin:
    def _artifact_ready(
        self, project_id: str, module: str, params: dict[str, Any]
    ) -> tuple[bool, str]:
        try:
            if module == "media.proxy":
                res = self.service.media_proxy_status(project_id)
                if str((res or {}).get("status") or "") == "ready":
                    return True, "已有编辑代理，已跳过"
                return False, ""
            if module == "transcribe":
                if bool(self.service.repo.transcript_get(project_id)):
                    return True, "已有字幕，已跳过以保护既有内容"
                return False, ""
            if module == "summary.run":
                latest = self.service.repo.summary_latest(project_id)
                if latest:
                    wanted_role = str((params or {}).get("role") or "").strip()
                    if not wanted_role or str(latest.get("role") or "") == wanted_role:
                        return True, "已有内容总结，已跳过"
                return False, ""
            if module == "clip.focus":
                res = self.service.clip_focus(project_id)
                if bool((res or {}).get("focus")):
                    return True, "已有主体检测数据，已跳过"
                return False, ""
            if module == "clip.analyze":
                if bool(self.service.repo.candidate_list(project_id)):
                    return True, "已有切片候选，已跳过"
                return False, ""
        except Exception:  # noqa: BLE001 - 探针异常兜底不跳过
            return False, ""
        return False, ""

    def _run_project(
        self,
        project_id: str,
        steps: list[dict[str, Any]],
        mode_id: str,
        collection_title: str,
        *,
        out_dir: str = "",
        return_state: bool = False,
        skip_existing: bool = False,
        force_rerun: bool = False,
        initial_state: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        if initial_state is not None:
            state: dict[str, Any] = dict(initial_state)
            state["project_id"] = project_id
            if str(out_dir or "").strip():
                state["out_dir"] = str(out_dir or "").strip()
            for list_key in (
                "skipped",
                "failed",
                "selected_candidate_ids",
                "generated_highlight_ids",
                "partial_failures",
                "notes",
            ):
                state[list_key] = list(state.get(list_key) or [])
            state.setdefault("has_source", False)
            state.setdefault("has_transcript", False)
            state.setdefault("has_summary", False)
            state.setdefault("translated_lang", "")
            state.setdefault("last_video_path", "")
            state.setdefault("out_dir", "")
            state.setdefault("last_chapters_path", "")
        else:
            state = {
                "project_id": project_id,
                "has_source": False,
                "has_transcript": False,
                "has_summary": False,
                "translated_lang": "",
                "last_video_path": "",
                "out_dir": str(out_dir or "").strip(),
                "skipped": [],
                "failed": [],
                "selected_candidate_ids": [],
                "generated_highlight_ids": [],
                "partial_failures": [],
                "notes": [],
                "last_chapters_path": "",
            }
            try:
                state["has_transcript"] = bool(self.service.repo.transcript_get(project_id))
                state["has_summary"] = bool(self.service.repo.summary_latest(project_id))
                state["last_video_path"] = self._source_path(project_id)
                state["has_source"] = bool(state["last_video_path"])
            except Exception:  # noqa: BLE001 - 项目被删了就按空状态跑，让具体模块报错
                pass

        total = len(steps)
        # run 必须在**本线程**里取：_spawn 给每条线程单独 bind，父线程闭包捕获
        # 的那份是父线程的绑定（甚至可能是 None）。
        run = self._current_run()
        if run is not None:
            saved_ids = run.review_selections.get(project_id)
            if saved_ids and not state.get("selected_candidate_ids"):
                state["selected_candidate_ids"] = list(saved_ids)
        inherited = run.inherited_for(project_id) if run is not None else set()
        # D7-6b：下载复用的项目才按项目粒度 skip_existing（同批新下载的照常执行）。
        skip_this_project = bool(skip_existing) or (
            run is not None and project_id in run.skip_existing_project_ids
        )
        for index, step in enumerate(steps, start=1):
            module = step["module"]
            params = dict(step.get("params") or {})
            if run is not None and run.is_canceled():
                # 用户取消了整条流水线：剩下的步骤一个都别再起。
                # 没开始的槽由 cancel_slots() 统一标 canceled，这里只负责停手。
                break
            if module in inherited:
                # 续跑：这一步上次已经成功，绝不能再执行一遍（转录可能是几十分钟）。
                self._progress(project_id, mode_id, module, index, total, "succeeded", "上次已完成")
                continue
            group_key = run.group_key_for(project_id) if run is not None else ""
            slot_key = run.begin_step(group_key, module) if run is not None else ""
            if skip_this_project and not force_rerun:
                ready, skip_reason = self._artifact_ready(project_id, module, params)
                if ready:
                    if module == "transcribe":
                        state["has_transcript"] = True
                    elif module == "summary.run":
                        state["has_summary"] = True
                    state["skipped"].append({"module": module, "reason": skip_reason})
                    if run is not None:
                        run.end_step(slot_key, "skipped")
                        run.mark(group_key, module, stage=skip_reason)
                    self._progress(
                        project_id, mode_id, module, index, total, "skipped", skip_reason
                    )
                    continue
            if module == "clip.review":
                if not state["has_transcript"]:
                    skip_reason = "前置语音转录未完成，已跳过"
                    state["skipped"].append({"module": module, "reason": skip_reason})
                    if run is not None:
                        run.end_step(slot_key, "skipped")
                        run.mark(group_key, module, stage=skip_reason)
                    self._progress(
                        project_id, mode_id, module, index, total, "skipped", skip_reason
                    )
                    continue
                if run is not None:
                    candidate_count = len(self.service.repo.candidate_list(project_id) or [])
                    remaining = list(steps[index:])
                    project_title = self._project_title(project_id)
                    review_id = f"pr_{uuid.uuid4().hex[:10]}"
                    step_details = _TM._build_remaining_step_details(remaining)
                    entry: dict[str, Any] = {
                        "review_id": review_id,
                        "pipeline_id": run.pipeline_id,
                        "project_id": project_id,
                        "project_title": project_title,
                        "candidate_count": candidate_count,
                        "remaining_steps": [str(s["module"]) for s in remaining],
                        "remaining_labels": [_TM.module_label(str(s["module"])) for s in remaining],
                        "remaining_step_details": step_details,
                        "mode_id": str(mode_id or ""),
                        "mode_name": str(run.mode_name or ""),
                        "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
                        "post_steps": remaining,
                        "state": copy.deepcopy(state),
                        "collection_title": str(collection_title or ""),
                        "out_dir": str(out_dir or state.get("out_dir") or "").strip(),
                        "skip_existing": bool(skip_this_project),
                        "force_rerun": bool(force_rerun),
                    }
                    with self._lock:
                        self._pending_reviews[review_id] = entry
                    pub = _TM._public_review(entry)
                    run.enter_waiting_review(project_id, pub, review_context=entry)
                    try:
                        self.service.events.emit("task_mode.waiting_review", {"pending": pub})
                    except Exception:  # noqa: BLE001
                        pass
                    self._emit_pending_reviews()
                    self._toast(
                        f"「{project_title}」切片分析已完成，请到切片台挑选候选并确认继续",
                        "info",
                    )
                    self._progress(
                        project_id,
                        mode_id,
                        module,
                        index,
                        total,
                        "waiting_review",
                        "等待人工挑片确认",
                    )
                    break
            self._progress(project_id, mode_id, module, index, total, "running")
            try:
                status = self._run_step(project_id, module, params, state, force_rerun=force_rerun)
            except Exception as exc:  # noqa: BLE001 - 单步失败不该把整条线程打死
                text = _TM._err_text(exc)
                state["failed"].append({"module": module, "reason": text})
                self._progress(project_id, mode_id, module, index, total, "failed", text)
                if module in ("transcribe", "merge.run"):
                    state["has_transcript"] = False
                elif module == "summary.run":
                    state["has_summary"] = False
                if run is not None:
                    run.end_step(slot_key, "failed", text)
                continue
            reason = ""
            if status == "skipped":
                raw_reason = str(
                    (state["skipped"][-1] if state["skipped"] else {}).get("reason") or ""
                )
                reason = _TM._localize_skip_reason(raw_reason)
            elif status == "failed":
                partial = [
                    item
                    for item in state.get("partial_failures") or []
                    if str(item.get("module") or "") == module
                ]
                reason = str((partial[-1] if partial else {}).get("message") or "")
                reason = reason or "部分子任务失败"
            if run is not None:
                run.end_step(slot_key, status, reason if status == "failed" else "")
                if reason:
                    # 跳过原因必须留在槽上：「跳过」和「不知道为啥跳过」是两件事。
                    run.mark(group_key, module, stage=reason)
            self._progress(project_id, mode_id, module, index, total, status, reason)
        if return_state:
            return state
        return None

    def _has_reused_platform_subtitle(self, project_id: str) -> bool:
        """项目已有非空 wb_transcript 且 transcript.json 来源为平台字幕时为真（绝不触发 ASR）。"""
        try:
            row = self.service.repo.transcript_get(project_id)
            if not row or not (row.get("segments") or []):
                return False
            proj = self.service.repo.project_get(project_id) or {}
            root = Path(str(proj.get("root_dir") or ""))
            json_path = root / "transcript.json"
            if not root or not json_path.is_file():
                return False
            data = json.loads(json_path.read_text(encoding="utf-8"))
            origin = str(data.get("origin") or "")
            return origin in {"bili_human", "bili_ai", "youtube_human", "youtube_auto"}
        except Exception:  # noqa: BLE001 —— 读不到就按普通路径转录
            return False

    def _run_step(
        self,
        project_id: str,
        module: str,
        params: dict[str, Any],
        state: dict[str, Any],
        *,
        force_rerun: bool = False,
    ) -> str:
        if module == "merge.run":
            # 合并由 _launch 在批次层处理；单项目线程里出现说明配置有病，直接跳过。
            state["skipped"].append({"module": module, "reason": "合并步骤需要整批处理"})
            return "skipped"
        if module == "media.proxy":
            if not state["has_source"]:
                state["skipped"].append({"module": module, "reason": "没有可生成代理的源视频"})
                return "skipped"
            self._media_proxy(project_id)
            return "succeeded"
        if module == "transcribe":
            if not state["has_source"]:
                state["skipped"].append({"module": module, "reason": "没有可转录的源视频"})
                return "skipped"
            if not force_rerun and self._has_reused_platform_subtitle(project_id):
                state["has_transcript"] = True
                state["skipped"].append(
                    {"module": "transcribe", "reason": "已复用平台字幕，跳过本机转录"}
                )
                return "skipped"
            self._transcribe(project_id, params, force=force_rerun)
            state["has_transcript"] = True
            return "succeeded"
        if module in (
            "subtitle.split",
            "subtitle.optimize",
            "subtitle.translate",
            "video.export",
            "summary.run",
            "clip.analyze",
            "clip.review",
            "clip.compact",
            "clip.highlights",
            "clip.refine",
            "clip.copy",
            "clip.cover",
            "clip.chapters.text",
            "clip.export",
            "clip.deliver",
        ):
            if not state["has_transcript"]:
                state["skipped"].append({"module": module, "reason": "前置语音转录未完成，已跳过"})
                return "skipped"
        if module in ("publish.note", "summary.collection", "summary.export"):
            if not state["has_summary"]:
                state["skipped"].append({"module": module, "reason": "前置内容总结未完成，已跳过"})
                return "skipped"

        if module == "subtitle.split":
            return self._split(project_id, params, state)
        if module == "subtitle.optimize":
            self._optimize(project_id, params)
        elif module == "subtitle.translate":
            state["translated_lang"] = self._translate(project_id, params)
        elif module == "video.export":
            output = self._export(
                project_id, params, state["translated_lang"], state.get("out_dir", "")
            )
            if output:
                state["last_video_path"] = output
        elif module == "summary.run":
            self._summarize(project_id, params)
            state["has_summary"] = True
        elif module == "summary.export":
            self._summary_export(project_id, params, state.get("out_dir", ""))
        elif module == "publish.note":
            self.service.publish_note(project_id=project_id)
        elif module == "summary.collection":
            return "succeeded"  # 跨项目，由批次尾部统一处理
        elif module == "clip.focus":
            self._focus(project_id, params)
        elif module == "clip.analyze":
            self._analyze_clips(project_id, params)
        elif module == "clip.review":
            return "succeeded"  # Batch 1 占位，真正挂起态留 Batch 2
        elif module == "clip.compact":
            return self._clip_compact_batch(project_id, params, state)
        elif module == "clip.highlights":
            return self._clip_highlights_batch(project_id, params, state)
        elif module == "clip.refine":
            return self._clip_refine_batch(project_id, params, state)
        elif module == "clip.copy":
            return self._clip_copy_batch(project_id, params, state)
        elif module == "clip.cover":
            return self._clip_cover_batch(project_id, params, state)
        elif module == "clip.chapters.text":
            return self._clip_chapters_text(project_id, params, state)
        elif module == "clip.export":
            return self._clip_export_step(project_id, params, state)
        elif module == "clip.deliver":
            return self._clip_deliver_step(project_id, params, state)
        else:
            raise WBError("VALIDATION", f"未知模块「{module}」")
        return "succeeded"
