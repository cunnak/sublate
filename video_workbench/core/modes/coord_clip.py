"""Clip scope resolution and batch clip enrichment step runners."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from video_workbench.app.errors import WBError
from video_workbench.infra.files import atomic_write_text, sanitize_name

from video_workbench.core.modes._proxy import _TM


class CoordClipMixin:
    def _resolve_clip_scope(
        self,
        project_id: str,
        params: dict[str, Any],
        state: dict[str, Any],
        *,
        default_scope: str,
        eligible_kinds: set[str] | None = None,
    ) -> list[str]:
        raw_rows = list(self.service.repo.candidate_list(project_id) or [])
        raw_rows.sort(key=lambda c: (int(c.get("start_ms") or 0), str(c.get("id") or "")))
        by_id = {str(c.get("id") or ""): c for c in raw_rows if c.get("id")}
        scope = str(params.get("scope") or default_scope).strip() or default_scope

        selected = [str(cid) for cid in (state.get("selected_candidate_ids") or []) if str(cid)]
        if scope in ("picked", "picked_with_highlights"):
            if selected:
                picked = [cid for cid in selected if cid in by_id]
                if scope == "picked_with_highlights":
                    for hid in state.get("generated_highlight_ids") or []:
                        hid_s = str(hid)
                        if hid_s in by_id and hid_s not in picked:
                            picked.append(hid_s)
                if eligible_kinds is not None:
                    picked = [
                        cid for cid in picked if str(by_id[cid].get("kind") or "") in eligible_kinds
                    ]
                return picked
            # 显式配置了 picked 但未经过人工挑片（无已选集合）：优雅回退到该模块默认范围。
            scope = default_scope

        segments = [c for c in raw_rows if str(c.get("kind") or "") == "segment"]
        highlights = [c for c in raw_rows if str(c.get("kind") or "") == "highlight"]
        if scope == "chapters":
            chosen = [c for c in segments if not c.get("parent_id")] or segments
        elif scope == "sections":
            chosen = [c for c in segments if bool(c.get("parent_id"))] or segments
        elif scope == "all_segments":
            chosen = segments
        elif scope == "highlights":
            chosen = highlights
        elif scope == "short":
            chosen = [
                c
                for c in raw_rows
                if str(c.get("kind") or "") == "highlight"
                or (int(c.get("end_ms") or 0) - int(c.get("start_ms") or 0)) <= 120_000
            ]
        elif scope == "top_5":
            ranked = sorted(
                raw_rows,
                key=lambda c: (
                    -int(c.get("score") or 0),
                    int(c.get("start_ms") or 0),
                    str(c.get("id") or ""),
                ),
            )
            chosen = ranked[:5]
        else:
            chosen = raw_rows

        if eligible_kinds is not None:
            chosen = [c for c in chosen if str(c.get("kind") or "") in eligible_kinds]
        return [str(c["id"]) for c in chosen if c.get("id")]

    @staticmethod
    def _empty_scope_reason(
        module: str,
        params: dict[str, Any],
        state: dict[str, Any],
        *,
        default_scope: str,
        eligible_kinds: set[str] | None = None,
    ) -> str:
        scope = str(params.get("scope") or default_scope).strip() or default_scope
        if scope in ("picked", "picked_with_highlights") and state.get("selected_candidate_ids"):
            label = _TM.module_label(module)
            if eligible_kinds == {"segment"}:
                return f"已挑片段不含章节，{label}已跳过"
            return f"已挑片段不含可处理类型，{label}已跳过"
        return "没有符合作用域的切片候选，已跳过"

    def _run_batch_isolated(
        self,
        project_id: str,
        items: list[Any],
        fn: Any,
        *,
        module: str,
        label: str,
        state: dict[str, Any],
        job_ids: list[str] | None = None,
    ) -> str:
        run = self._current_run()
        slot_key = run.current_slot() if run is not None else ""
        total = len(items)
        batch_active = bool(run is not None and slot_key and total > 1)
        if batch_active and run is not None:
            run.begin_batch(slot_key, total, job_ids=job_ids)
        succeeded = 0
        failures: list[dict[str, Any]] = []
        try:
            for index, item in enumerate(items):
                if run is not None and run.is_canceled():
                    raise WBError("CANCELED", "流水线已取消")
                try:
                    fn(item)
                    succeeded += 1
                except Exception as exc:  # noqa: BLE001 - 单条容错：记录后继续下一条
                    if isinstance(exc, WBError) and exc.code == "CANCELED":
                        raise
                    failures.append({"item": item, "reason": _TM._err_text(exc)})
                if batch_active and run is not None:
                    run.advance_batch(slot_key, succeeded + len(failures), index + 1)
        finally:
            if batch_active and run is not None:
                done_stage = f"已完成（{total}/{total} 条）" if (succeeded == total and not failures) else ""
                run.end_batch(slot_key, stage=done_stage)
        if succeeded == 0 and failures:
            raise WBError(
                "CONFLICT",
                f"{label}全部失败（{len(failures)} 条）：{failures[0]['reason']}",
            )
        if succeeded > 0 and failures:
            message = (
                f"部分完成：{succeeded}/{succeeded + len(failures)} 条成功，"
                f"{len(failures)} 条失败"
            )
            state["partial_failures"].append(
                {
                    "module": module,
                    "succeeded": succeeded,
                    "failed": len(failures),
                    "errors": failures,
                    "message": message,
                }
            )
            if run is not None:
                run.partial_ok = True
                run.mark(run.group_key_for(project_id), module, stage=message)
            return "failed"
        return "succeeded"

    def _clip_compact_batch(
        self, project_id: str, params: dict[str, Any], state: dict[str, Any]
    ) -> str:
        scope_ids = self._resolve_clip_scope(
            project_id,
            params,
            state,
            default_scope="chapters",
            eligible_kinds={"segment"},
        )
        if not scope_ids:
            reason = self._empty_scope_reason(
                "clip.compact",
                params,
                state,
                default_scope="chapters",
                eligible_kinds={"segment"},
            )
            state["skipped"].append({"module": "clip.compact", "reason": reason})
            return "skipped"
        level = str(params.get("compact_level") or "")
        min_keep_ms = _TM._seconds_to_ms(params.get("min_keep_sec"))
        min_cut_gap_ms = _TM._seconds_to_ms(params.get("min_cut_gap_sec"))

        def _one(cid: str) -> None:
            res = self.service.clip_compact(
                candidate_id=cid,
                level=level,
                min_keep_ms=min_keep_ms,
                min_cut_gap_ms=min_cut_gap_ms,
            )
            job = res.get("job") if isinstance(res, dict) else res
            done = self._wait_job(_TM._job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError("CONFLICT", str(done.get("error_message") or "章节自动去水失败"))

        return self._run_batch_isolated(
            project_id,
            scope_ids,
            _one,
            module="clip.compact",
            label="章节自动去水",
            state=state,
        )

    def _clip_highlights_batch(
        self, project_id: str, params: dict[str, Any], state: dict[str, Any]
    ) -> str:
        scope_ids = self._resolve_clip_scope(
            project_id,
            params,
            state,
            default_scope="chapters",
            eligible_kinds={"segment"},
        )
        if not scope_ids:
            reason = self._empty_scope_reason(
                "clip.highlights",
                params,
                state,
                default_scope="chapters",
                eligible_kinds={"segment"},
            )
            state["skipped"].append({"module": "clip.highlights", "reason": reason})
            return "skipped"

        raw_count = params.get("count")
        count = 5
        if raw_count is not None and not isinstance(raw_count, bool):
            try:
                if str(raw_count).strip():
                    count = max(1, min(10, int(float(raw_count))))
            except (TypeError, ValueError):
                count = 5
        refine = _TM._tri_bool(params.get("refine"), None)

        def _one(cid: str) -> None:
            res = self.service.clip_highlights(candidate_id=cid, count=count, refine=refine)
            job = res.get("job") if isinstance(res, dict) else res
            done = self._wait_job(_TM._job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError("CONFLICT", str(done.get("error_message") or "提取短高光失败"))
            rows = list(self.service.repo.candidate_list(project_id) or [])
            gen = state["generated_highlight_ids"]
            for row in rows:
                rid = str(row.get("id") or "")
                if (
                    rid
                    and str(row.get("kind") or "") == "highlight"
                    and str(row.get("parent_id") or "") == cid
                    and rid not in gen
                ):
                    gen.append(rid)

        return self._run_batch_isolated(
            project_id,
            scope_ids,
            _one,
            module="clip.highlights",
            label="提取短高光",
            state=state,
        )

    def _clip_refine_batch(
        self, project_id: str, params: dict[str, Any], state: dict[str, Any]
    ) -> str:
        scope_ids = self._resolve_clip_scope(
            project_id,
            params,
            state,
            default_scope="highlights",
            eligible_kinds={"segment", "highlight"},
        )
        if not scope_ids:
            reason = self._empty_scope_reason(
                "clip.refine",
                params,
                state,
                default_scope="highlights",
                eligible_kinds={"segment", "highlight"},
            )
            state["skipped"].append({"module": "clip.refine", "reason": reason})
            return "skipped"

        def _one(cid: str) -> None:
            res = self.service.clip_refine(candidate_id=cid)
            job = res.get("job") if isinstance(res, dict) else res
            done = self._wait_job(_TM._job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError("CONFLICT", str(done.get("error_message") or "视觉精析失败"))

        return self._run_batch_isolated(
            project_id,
            scope_ids,
            _one,
            module="clip.refine",
            label="视觉精析",
            state=state,
        )

    def _clip_copy_batch(
        self, project_id: str, params: dict[str, Any], state: dict[str, Any]
    ) -> str:
        scope_ids = self._resolve_clip_scope(
            project_id,
            params,
            state,
            default_scope="all",
            eligible_kinds={"segment", "highlight"},
        )
        if not scope_ids:
            reason = self._empty_scope_reason(
                "clip.copy",
                params,
                state,
                default_scope="all",
                eligible_kinds={"segment", "highlight"},
            )
            state["skipped"].append({"module": "clip.copy", "reason": reason})
            return "skipped"

        regenerate = _TM._to_bool(params.get("regenerate"), False)

        def _one(cid: str) -> None:
            res = self.service.clip_copy(candidate_id=cid, regenerate=regenerate)
            if isinstance(res, dict) and (res.get("reused") or not res.get("job")):
                return
            job = res.get("job") if isinstance(res, dict) else res
            done = self._wait_job(_TM._job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError("CONFLICT", str(done.get("error_message") or "生成切片文案失败"))

        return self._run_batch_isolated(
            project_id,
            scope_ids,
            _one,
            module="clip.copy",
            label="生成切片文案",
            state=state,
        )

    def _clip_cover_batch(
        self, project_id: str, params: dict[str, Any], state: dict[str, Any]
    ) -> str:
        scope_ids = self._resolve_clip_scope(
            project_id,
            params,
            state,
            default_scope="all",
            eligible_kinds={"segment", "highlight"},
        )
        if not scope_ids:
            reason = self._empty_scope_reason(
                "clip.cover",
                params,
                state,
                default_scope="all",
                eligible_kinds={"segment", "highlight"},
            )
            state["skipped"].append({"module": "clip.cover", "reason": reason})
            return "skipped"
        count = int(params.get("count") or 4)

        def _one(cid: str) -> None:
            if count <= 1:
                self.service.clip_cover(candidate_id=cid)
            else:
                self.service.clip_cover_frames(candidate_id=cid, count=count)

        return self._run_batch_isolated(
            project_id,
            scope_ids,
            _one,
            module="clip.cover",
            label="抽取封面候选帧",
            state=state,
        )

    def _clip_chapters_text(
        self, project_id: str, params: dict[str, Any], state: dict[str, Any]
    ) -> str:
        service = self.service
        scope = str(params.get("scope") or "all").strip() or "all"
        if scope == "picked" and state.get("selected_candidate_ids"):
            scope_ids = self._resolve_clip_scope(
                project_id,
                params,
                state,
                default_scope="all",
                eligible_kinds={"segment"},
            )
            if not scope_ids:
                reason = self._empty_scope_reason(
                    "clip.chapters.text",
                    params,
                    state,
                    default_scope="all",
                    eligible_kinds={"segment"},
                )
                state["skipped"].append({"module": "clip.chapters.text", "reason": reason})
                return "skipped"
            res = service.clip_chapters_text(project_id=project_id, candidate_ids=scope_ids)
        else:
            res = service.clip_chapters_text(project_id=project_id)
        text = str((res or {}).get("text") or "")
        out_path, is_custom = service._resolve_export_out_dir(state.get("out_dir", ""))
        if not is_custom:
            root_dir = str(self._project(project_id).get("root_dir") or "").strip()
            target_dir = Path(root_dir) / "export" if root_dir else out_path
        else:
            target_dir = out_path
        title = str(self._project(project_id).get("title") or "").strip() or project_id
        dest = target_dir / f"{sanitize_name(title)}.chapters.txt"
        atomic_write_text(dest, text)
        state["last_chapters_path"] = str(dest)
        run = self._current_run()
        if run is not None:
            run.mark(
                run.group_key_for(project_id),
                "clip.chapters.text",
                stage=f"已导出：{dest.name}",
            )
        return "succeeded"
