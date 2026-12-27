"""WorkbenchService handler mixin: subtitle_optimize_split."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any
    from video_workbench.app.jobs import JobContext


class SubtitleOptimizeSplitMixin:
    def _pending_optimize_summary(
        self, project_id: str, segments: list[dict[str, Any]]
    ) -> dict[str, Any] | None:
        """找最近一次尚未应用/忽略的成功优化任务，返回轻量摘要（不塞全量 diff）。"""
        if not segments:
            return None
        jobs = self.repo.job_list(statuses=("succeeded",), limit=20, project_id=project_id)
        # 重试子任务的 result 带 merged_into（改动已并回原任务），它自己不是
        # 「待应用的那一份」：摘要要指向原任务，否则重试之后这里会指向一个空壳。
        hit = next(
            (
                j
                for j in jobs
                if j.get("type") == "subtitle.optimize"
                and not (isinstance(j.get("result"), dict) and j["result"].get("merged_into"))
            ),
            None,
        )
        if not hit:
            return None
        res = hit.get("result")
        if not isinstance(res, dict):
            return None
        if res.get("applied_at") or res.get("dismissed_at") or res.get("auto_applied"):
            return None
        changes = res.get("changes")
        if not isinstance(changes, list) or not changes:
            return None
        seg_map = {str(seg.get("id")): str(seg.get("text") or "").strip() for seg in segments}
        applicable = 0
        for item in changes:
            if not isinstance(item, dict):
                continue
            sid = str(item.get("id") or "")
            if sid not in seg_map:
                continue
            before = str(item.get("before") or "").strip()
            if not before or seg_map[sid] == before:
                applicable += 1
        if applicable == 0:
            return None
        failed = res.get("failed") if isinstance(res.get("failed"), list) else []
        return {
            "job_id": str(hit.get("id") or ""),
            "model": str(res.get("model") or ""),
            "changed": len(changes),
            "applicable": applicable,
            "stale": len(changes) - applicable,
            "failed": failed,
            "failed_count": len(failed),
            "finished_at": str(hit.get("finished_at") or ""),
        }

    def _pending_split_summary(
        self, project_id: str, segments: list[dict[str, Any]]
    ) -> dict[str, Any] | None:
        """找最近一次尚未应用/忽略的断句任务，返回轻量摘要（不塞全量分段）。"""
        if not segments:
            return None
        jobs = self.repo.job_list(statuses=("succeeded",), limit=20, project_id=project_id)
        hit = next((j for j in jobs if j.get("type") == "subtitle.split"), None)
        if not hit:
            return None
        res = hit.get("result")
        if not isinstance(res, dict):
            return None
        if (
            res.get("skipped")
            or res.get("applied_at")
            or res.get("dismissed_at")
            or res.get("auto_applied")
        ):
            return None
        produced = res.get("segments")
        if not isinstance(produced, list) or not produced:
            return None
        before_count = int(res.get("before_count") or 0)
        stale = 1 if before_count and len(segments) != before_count else 0
        failed = res.get("failed") if isinstance(res.get("failed"), list) else []
        return {
            "job_id": str(hit.get("id") or ""),
            "model": str(res.get("model") or ""),
            "before_count": before_count,
            "after_count": int(res.get("after_count") or len(produced)),
            "long_before": int(res.get("long_before") or 0),
            "long_after": int(res.get("long_after") or 0),
            "estimated_timestamps": bool(res.get("estimated_timestamps")),
            "failed_count": len(failed),
            "stale": stale,
            "finished_at": str(hit.get("finished_at") or ""),
        }

    def subtitle_optimize(
        self,
        project_id: str = "",
        batch_size: int = 0,
        segment_ids: list[str] | None = None,
        auto_apply: bool | None = None,
        extra_context: str = "",
        retry_job_id: str = "",
    ) -> dict[str, Any]:
        """提交一次优化任务。``require()`` 放在提交前——没配好就别建一个注定失败的任务。"""
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise _S.WBError(
                "NOT_FOUND", "这条视频还没有字幕，先转录", msg_code="err.TRANSCRIPT_MISSING"
            )
        client = self._llm_client("refine")
        if not client.configured:
            raise _S.WBError(
                "LLM_NOT_CONFIGURED",
                "还没有配置大模型",
                "在 设置 → AI 里填好 base_url / api_key / model 再来优化",
            )
        items = _S.subtitles.normalize(row.get("segments") or [])
        picked = [str(i) for i in (segment_ids or []) if str(i).strip()]
        if picked:
            wanted = set(picked)
            items = [seg for seg in items if str(seg.get("id")) in wanted]
        retry_ids: list[str] = []
        if retry_job_id:
            prev = self.repo.job_get(str(retry_job_id))
            if not prev:
                raise _S.WBError("NOT_FOUND", "找不到要重试的优化任务")
            if (
                prev.get("type") != "subtitle.optimize"
                or str(prev.get("project_id") or "") != project_id
            ):
                raise _S.WBError("VALIDATION", "这条优化任务不属于当前视频")
            prev_res = prev.get("result") if isinstance(prev.get("result"), dict) else {}
            for item in prev_res.get("failed") or []:
                if isinstance(item, dict):
                    retry_ids.extend(str(i) for i in (item.get("ids") or []) if str(i).strip())
            if not retry_ids:
                raise _S.WBError("VALIDATION", "上次没有失败的批次，不用重试")
            wanted_retry = set(retry_ids)
            items = [seg for seg in items if str(seg.get("id")) in wanted_retry]
            picked = [i for i in picked if i in wanted_retry] or sorted(wanted_retry)
        if not items:
            raise _S.WBError("VALIDATION", "没有可优化的字幕")
        effective_auto = (
            bool(getattr(self.cfg.subtitle, "optimize_auto_apply", False))
            if auto_apply is None
            else bool(auto_apply)
        )
        execution = self._subtitle_execution("refine")
        effective_batch = max(
            1,
            min(
                80,
                int(
                    batch_size or execution.get("optimize_batch_size") or _S.subtitle_llm.DEFAULT_BATCH
                ),
            ),
        )
        job = self.jobs.submit(
            "subtitle.optimize",
            project_id,
            {
                "project_id": project_id,
                "batch_size": effective_batch,
                "segment_ids": picked,
                "model": client.model,
                "auto_apply": effective_auto,
                "extra_context": str(extra_context or "").strip(),
                "retry_job_id": str(retry_job_id or ""),
                "retry_ids": retry_ids,
                "concurrency": int(execution.get("concurrency") or 3),
                "json_mode": bool(execution.get("json_mode")),
            },
            pool="heavy" if execution.get("local_gpu") else None,
        )
        return {"job": job, "segments": len(items), "model": client.model}

    def _optimize_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """跑 LLM 优化，把结果放进 job.result。默认不改库；开启 auto_apply 时自动落库并留快照。"""
        project_id = str(payload.get("project_id") or "")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise _S.WBError("NOT_FOUND", "这条视频还没有字幕", msg_code="err.TRANSCRIPT_MISSING")
        items = _S.subtitles.normalize(row.get("segments") or [])
        picked = [str(i) for i in (payload.get("segment_ids") or []) if str(i)]
        if picked:
            wanted = set(picked)
            items = [seg for seg in items if str(seg.get("id")) in wanted]

        client = self._llm_client("refine")
        ctx.log(f"用 {client.model} 优化 {len(items)} 段字幕")
        reference, cache = self._subtitle_reference(
            project_id, items, client, extra_context=str(payload.get("extra_context") or "")
        )

        def on_progress(done: int, total: int) -> None:
            ctx.progress(min(1.0, done / total) if total else 0.0, stage=f"优化中 {done}/{total}")

        # 上限跟 subtitle_concurrency.MAX_CONCURRENCY 对齐；真正的档位在 execution 里定，
        # 这里只做兜底，不要用更小的魔数把云档的并发压回去。
        concurrency = int(payload.get("concurrency") or 0) or max(
            1, min(32, int(getattr(self.cfg.subtitle, "concurrency", 3) or 3))
        )
        retry_ids = [str(i) for i in (payload.get("retry_ids") or []) if str(i).strip()]
        result = _S.subtitle_llm.optimize(
            items,
            client,
            batch_size=int(payload.get("batch_size") or _S.subtitle_llm.DEFAULT_BATCH),
            max_tokens=int(getattr(self.cfg.llm, "max_tokens", 0) or 0) or None,
            concurrency=max(1, min(32, concurrency)),
            cancel=ctx.should_cancel,
            on_progress=on_progress,
            on_log=ctx.log,
            reference=reference,
            cache=cache,
            retry_segments=retry_ids or None,
            json_mode=bool(payload.get("json_mode")),
        )
        ctx.check_cancel()
        failed = result.get("failed") or []
        batches = int(result.get("batches") or 0)
        if batches and len(failed) >= batches and not result.get("changes"):
            first = failed[0] if failed else {}
            raise _S.WBError(
                "LLM_ERROR",
                "所有批次都失败了，字幕没有改动",
                f"{first.get('code', '')}: {first.get('message', '')} {first.get('detail', '')}".strip(),
            )
        if failed:
            ctx.log(f"{len(failed)} 批失败，这些段保持原文")
        ctx.log(f"共 {result.get('changed', 0)} 段有改动")
        retry_job_id = str(payload.get("retry_job_id") or "")
        if retry_job_id:
            prev = self.repo.job_get(retry_job_id)
            prev_res = prev.get("result") if prev and isinstance(prev.get("result"), dict) else {}
            if prev_res:
                merged = [c for c in (prev_res.get("changes") or []) if isinstance(c, dict)]
                seen = {str(c.get("id")) for c in merged}
                for chg in result.get("changes") or []:
                    if isinstance(chg, dict) and str(chg.get("id")) not in seen:
                        merged.append(chg)
                prev_res["changes"] = merged
                prev_res["failed"] = result.get("failed") or []
                prev_res["changed"] = len(merged)
                prev_res["retried_at"] = _S.db_now_iso()
                prev_res["retry_count"] = int(prev_res.get("retry_count") or 0) + 1
                self.repo.job_update(retry_job_id, result=prev_res)
                result["merged_into"] = retry_job_id
                ctx.log(f"失败批结果已合并回原任务（{len(merged)} 段改动）")
        if bool(payload.get("auto_apply")) and result.get("changes"):
            applied_res = self.subtitle_optimize_apply(project_id, changes=result["changes"])
            result["auto_applied"] = True
            result["applied"] = int(applied_res.get("applied") or 0)
            result["applied_at"] = _S.db_now_iso()
            result["snapshot"] = str(applied_res.get("snapshot") or "")
            ctx.log(f"已自动应用 {result['applied']} 段改动")
        return result

    def subtitle_optimize_apply(
        self,
        project_id: str = "",
        changes: list[dict[str, Any]] | None = None,
        accepted_ids: list[str] | None = None,
        job_id: str = "",
        skip_stale: bool = False,
    ) -> dict[str, Any]:
        """把（用户接受的）改动落库。落库前先存快照，随时能回滚。"""
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise _S.WBError("NOT_FOUND", "这条视频还没有字幕", msg_code="err.TRANSCRIPT_MISSING")
        job: dict[str, Any] | None = None
        raw_changes = list(changes or [])
        if job_id:
            job = self.repo.job_get(job_id)
            if not job:
                raise _S.WBError("NOT_FOUND", "找不到对应的优化任务")
            if (
                job.get("type") != "subtitle.optimize"
                or str(job.get("project_id") or "") != project_id
            ):
                raise _S.WBError("VALIDATION", "优化任务与当前项目不匹配")
            if not raw_changes:
                raw_changes = list(((job.get("result") or {}).get("changes")) or [])
        current = _S.subtitles.normalize(row.get("segments") or [])
        skipped_stale = 0
        effective_changes = raw_changes
        if skip_stale and raw_changes:
            seg_map = {str(s.get("id")): str(s.get("text") or "").strip() for s in current}
            kept_changes: list[dict[str, Any]] = []
            for item in raw_changes:
                if not isinstance(item, dict):
                    continue
                sid = str(item.get("id") or "")
                before = str(item.get("before") or "").strip()
                if sid in seg_map and (not before or seg_map[sid] == before):
                    kept_changes.append(item)
            skipped_stale = len(raw_changes) - len(kept_changes)
            effective_changes = kept_changes

        accepted = {str(i) for i in (accepted_ids or []) if str(i).strip()} or None
        items = _S.subtitle_llm.apply_changes(current, effective_changes, accepted)
        if items == current:
            if job is not None and skipped_stale > 0:
                res = dict(job.get("result") or {})
                res["applied_at"] = _S.db_now_iso()
                res["applied_count"] = 0
                self.repo.job_update(job_id, result=res)
            return {
                "project_id": project_id,
                "applied": 0,
                "skipped_stale": skipped_stale,
                "job_id": job_id,
                "segments": current,
                "qc": _S.subtitles.qc(current),
                "stats": _S.subtitles.stats(current),
                "snapshot": "",
            }
        use = {
            str(c["id"]): str(c.get("after") or "")
            for c in effective_changes
            if isinstance(c, dict) and (accepted is None or str(c.get("id")) in accepted)
        }
        applied = sum(
            1
            for seg in current
            if str(seg.get("id")) in use
            and (
                use[str(seg.get("id"))] == ""
                or use[str(seg.get("id"))] != str(seg.get("text") or "")
            )
        )
        snapshot = self._write_snapshot(project_id, current)
        self._store_subtitles(project_id, items)
        self.events.emit(
            "library.changed", {"project_id": project_id, "reason": "subtitle.optimize"}
        )
        if job is not None:
            res = dict(job.get("result") or {})
            res["applied_at"] = _S.db_now_iso()
            res["applied_count"] = applied
            self.repo.job_update(job_id, result=res)
        return {
            "project_id": project_id,
            "applied": applied,
            "skipped_stale": skipped_stale,
            "job_id": job_id,
            "segments": items,
            "qc": _S.subtitles.qc(items),
            "stats": _S.subtitles.stats(items),
            "snapshot": str(snapshot),
        }

    def subtitle_optimize_dismiss(self, project_id: str = "", job_id: str = "") -> dict[str, Any]:
        """把某个已完成优化任务标为已忽略，不再提示恢复应用。"""
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        if not job_id:
            raise _S.WBError("VALIDATION", "缺少 job_id", msg_code="err.MISSING_JOB_ID")
        job = self.repo.job_get(job_id)
        if not job:
            raise _S.WBError("NOT_FOUND", "找不到对应的优化任务")
        if job.get("type") != "subtitle.optimize" or str(job.get("project_id") or "") != project_id:
            raise _S.WBError("VALIDATION", "优化任务与当前项目不匹配")
        res = dict(job.get("result") or {})
        ts = _S.db_now_iso()
        res["dismissed_at"] = ts
        self.repo.job_update(job_id, result=res)
        return {"project_id": project_id, "job_id": job_id, "dismissed_at": ts}

    def subtitle_split(
        self,
        project_id: str = "",
        segment_ids: list[str] | None = None,
        allow_no_words: bool | str | None = None,
    ) -> dict[str, Any]:
        """提交一次智能断句任务。只产出候选，落库要用户或编排器再调 apply。"""
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise _S.WBError(
                "NOT_FOUND", "这条视频还没有字幕，先转录", msg_code="err.TRANSCRIPT_MISSING"
            )
        client = self._llm_client("split")
        if not client.configured:
            raise _S.WBError(
                "LLM_NOT_CONFIGURED",
                "还没有配置大模型",
                "在 设置 → AI 里填好 base_url / api_key / model 再来断句",
            )
        items = _S.subtitles.normalize(row.get("segments") or [])
        picked = [str(i) for i in (segment_ids or []) if str(i).strip()]
        if picked:
            wanted = set(picked)
            items = [seg for seg in items if str(seg.get("id")) in wanted]
        if not items:
            raise _S.WBError("VALIDATION", "没有可断句的字幕")
        effective_allow = self._parse_allow_no_words(allow_no_words)
        execution = self._subtitle_execution("split")
        job = self.jobs.submit(
            "subtitle.split",
            project_id,
            {
                "project_id": project_id,
                "segment_ids": picked,
                "allow_no_words": effective_allow,
                "model": client.model,
                "concurrency": int(execution.get("concurrency") or 3),
            },
            pool="heavy" if execution.get("local_gpu") else None,
        )
        return {"job": job, "segments": len(items), "model": client.model}

    def _split_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """跑智能断句。结果只放进 job.result，落库交给 apply（编排器或用户点确认）。"""
        project_id = str(payload.get("project_id") or "")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise _S.WBError("NOT_FOUND", "这条视频还没有字幕", msg_code="err.TRANSCRIPT_MISSING")
        items = _S.subtitles.normalize(row.get("segments") or [])
        picked = [str(i) for i in (payload.get("segment_ids") or []) if str(i).strip()]
        if picked:
            wanted = set(picked)
            items = [seg for seg in items if str(seg.get("id")) in wanted]
        if not items:
            raise _S.WBError("VALIDATION", "没有可断句的字幕")
        client = self._llm_client("split")
        ctx.log(f"用 {client.model} 断句 {len(items)} 段字幕")
        execution = self._subtitle_execution("split")
        concurrency = max(
            1, min(32, int(payload.get("concurrency") or execution.get("concurrency") or 3))
        )
        # 没有词级时间戳、又不许按字数估算时，split_subtitles 会直接 skip 掉整轮；
        # 那就别先花一次 LLM 调用去抽专名参考——那份参考在 skip 分支里一个字都用不上。
        if not payload.get("allow_no_words") and not any(bool(seg.get("words")) for seg in items):
            reference, cache = "", None
        else:
            reference, cache = self._subtitle_reference(
                project_id, items, client, str(payload.get("extra_context") or "")
            )

        def on_progress(done: int, total: int) -> None:
            ctx.progress(min(1.0, done / total) if total else 0.0, stage=f"断句中 {done}/{total}")

        result = _S.subtitle_split.split_subtitles(
            items,
            client,
            max_cjk=int(getattr(self.cfg.subtitle, "split_max_cjk", 22) or 22),
            max_en=int(getattr(self.cfg.subtitle, "split_max_en", 16) or 16),
            allow_no_words=bool(payload.get("allow_no_words")),
            context_hint=reference,
            concurrency=concurrency,
            cache=cache,
            cancel=ctx.should_cancel,
            on_progress=on_progress,
            on_log=ctx.log,
        )
        ctx.check_cancel()
        if result.get("skipped"):
            reason = str(result.get("reason") or "")
            if reason == "no_word_timestamps":
                ctx.log("没有词级时间戳，按设置跳过断句")
                ctx.progress(1.0, stage="缺少词级时间戳，已跳过断句")
            else:
                ctx.log(f"断句跳过：{reason}")
                if reason:
                    ctx.progress(1.0, stage=f"已跳过：{reason}")
            return result
        failed = result.get("failed") or []
        if failed:
            ctx.log(f"{len(failed)} 段断句失败，已按规则降级")
        ctx.log(
            f"断句完成：{result.get('before_count', 0)} → {result.get('after_count', 0)} 段，"
            f"超长 {result.get('long_before', 0)} → {result.get('long_after', 0)}"
        )
        return result

    def subtitle_split_apply(
        self,
        project_id: str = "",
        segments: list[dict[str, Any]] | None = None,
        accepted_ids: list[str] | None = None,
        job_id: str = "",
    ) -> dict[str, Any]:
        """把断句结果落库。``segments`` 缺省时从 ``job_id`` 的结果取；写前留一份快照可回滚。"""
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        job = None
        if job_id:
            job = self.repo.job_get(job_id)
            if not job:
                raise _S.WBError("NOT_FOUND", "找不到对应的断句任务")
            if (
                job.get("type") != "subtitle.split"
                or str(job.get("project_id") or "") != project_id
            ):
                raise _S.WBError("VALIDATION", "断句任务与当前项目不匹配")
            res = dict(job.get("result") or {})
            if res.get("skipped"):
                return {
                    "project_id": project_id,
                    "applied": 0,
                    "skipped": True,
                    "reason": str(res.get("reason") or ""),
                }
            # RPC 的 segments 默认值是 []（不是 None）；只传 job_id 时要回落到任务结果。
            if not segments:
                segments = res.get("segments")
        if not segments:
            raise _S.WBError("VALIDATION", "没有可应用的断句结果")
        new_items = _S.subtitles.normalize(segments)
        wanted = [str(i) for i in (accepted_ids or []) if str(i).strip()]
        if wanted:
            keep = set(wanted)
            filtered = [seg for seg in new_items if str(seg.get("id")) in keep]
            if filtered:
                new_items = filtered
        if not new_items:
            raise _S.WBError("VALIDATION", "断句结果为空，未做改动")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise _S.WBError("NOT_FOUND", "这条视频还没有字幕", msg_code="err.TRANSCRIPT_MISSING")
        current = _S.subtitles.normalize(row.get("segments") or [])
        snapshot = self._write_snapshot(project_id, current, reason="subtitle.split")
        self._store_subtitles(project_id, new_items)
        ts = _S.db_now_iso()
        if job is not None:
            res = dict(job.get("result") or {})
            res["applied_at"] = ts
            res["applied_count"] = len(new_items)
            self.repo.job_update(job_id, result=res)
        self.events.emit("library.changed", {"project_id": project_id, "reason": "subtitle.split"})
        return {
            "project_id": project_id,
            "applied": len(new_items),
            "before": len(current),
            "job_id": job_id,
            "segments": new_items,
            "qc": _S.subtitles.qc(new_items),
            "stats": _S.subtitles.stats(new_items),
            "snapshot": str(snapshot),
            "applied_at": ts,
        }

    def subtitle_split_dismiss(self, project_id: str = "", job_id: str = "") -> dict[str, Any]:
        """把某个已完成断句任务标为已忽略，不再提示恢复应用。"""
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        if not job_id:
            raise _S.WBError("VALIDATION", "缺少 job_id", msg_code="err.MISSING_JOB_ID")
        job = self.repo.job_get(job_id)
        if not job:
            raise _S.WBError("NOT_FOUND", "找不到对应的断句任务")
        if job.get("type") != "subtitle.split" or str(job.get("project_id") or "") != project_id:
            raise _S.WBError("VALIDATION", "断句任务与当前项目不匹配")
        res = dict(job.get("result") or {})
        ts = _S.db_now_iso()
        res["dismissed_at"] = ts
        self.repo.job_update(job_id, result=res)
        return {"project_id": project_id, "job_id": job_id, "dismissed_at": ts}
