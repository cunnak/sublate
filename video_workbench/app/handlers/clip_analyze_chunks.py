"""WorkbenchService handler mixin: clip_analyze_chunks."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any
    from video_workbench.app.jobs import JobContext


class ClipAnalyzeChunksMixin:
    def clip_highlights(
        self, candidate_id: str = "", count: int = 3, refine: bool | None = None
    ) -> dict[str, Any]:
        target = self.repo.candidate_get(candidate_id)
        if not target:
            raise _S.WBError("NOT_FOUND", "找不到这个章节")
        if str(target.get("kind")) != "segment":
            raise _S.WBError("VALIDATION", "只能对 segment 章节抽高光")
        if not self.repo.transcript_get(str(target["project_id"])):
            raise _S.WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        job = self.jobs.submit(
            "clip.highlights",
            str(target["project_id"]),
            {
                "candidate_id": candidate_id,
                "count": max(1, min(10, int(count))),
                "refine": refine,
            },
        )
        return {"job": job}

    def _highlights_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        candidate_id = str(payload.get("candidate_id") or "")
        target = self.repo.candidate_get(candidate_id)
        if not target:
            raise _S.WBError("NOT_FOUND", "找不到这个章节")
        if str(target.get("kind")) != "segment":
            raise _S.WBError("VALIDATION", "只能对 segment 章节抽高光")
        project_id = str(target["project_id"])
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        transcript = self.repo.transcript_get(project_id)
        segments = list((transcript or {}).get("segments") or [])
        if not segments:
            raise _S.WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        duration_ms = self._clip_duration(project_id)
        ranges_limits = self._ranges_limits()
        tolerance_ms = int(self.cfg.clip.snap_tolerance_ms)
        heat_map, heat_notes = self._clip_heat_buckets(ctx, project)
        client, model = self._clip_client()
        chapter = {
            "id": target["id"],
            "start_ms": target["start_ms"],
            "end_ms": target["end_ms"],
            "ranges": target.get("ranges")
            or [{"start_ms": target["start_ms"], "end_ms": target["end_ms"]}],
            "title": target.get("title") or "",
            "reason": target.get("reason") or "",
            "notes": target.get("notes") or {},
        }
        hl_window = _S._ProgressWindow(ctx, 0.0, 0.7)
        found = _S.clip_longform.extract_chapter_highlights(
            chapter,
            segments,
            client=client,
            duration_ms=duration_ms,
            count=int(payload.get("count") or 3),
            ranges_limits=ranges_limits,
            tolerance_ms=tolerance_ms,
            precomputed_heat=heat_map,
            model=model,
            retries=1,
            on_progress=ctx.log,
            on_ratio=hl_window.report,
            should_cancel=ctx.should_cancel,
        )
        hl_window.report(1.0, "章内高光")
        # 只清该章下未锁定的 AI 高光；绝不碰其他章节、locked 与 manual。
        cleared = self.repo.candidate_clear(
            project_id,
            kinds=["highlight"],
            parent_id=candidate_id,
            exclude_origins=["topic_compile"],
        )
        rows = [self._highlight_row(candidate_id, item) for item in found]
        created = [self.repo.candidate_insert(project_id, **row) for row in rows]
        flag = payload.get("refine")
        v_notes, refined, vision_model, audio_used = self._refine_rows_with_vision(
            ctx,
            project_id,
            created,
            segments,
            flag=flag,
            window=_S._ProgressWindow(ctx, 0.7, 1.0),
        )
        self.events.emit_now(
            "clip.updated",
            {"project_id": project_id, "reason": "highlights", "candidate_id": candidate_id},
        )
        return {
            "project_id": project_id,
            "candidate_id": candidate_id,
            "added": len(created),
            "cleared": cleared,
            "notes": (heat_notes + v_notes)[:12],
            "refined": refined,
            "vision_model": vision_model,
            "audio_analyzed": audio_used,
        }

    @staticmethod
    def _row_label(row: dict[str, Any]) -> str:
        """告警文案里的章节名：内存行还没落库，没有 id 时退回临时键。"""
        return str(row.get("title") or row.get("id") or row.get("_key") or "该章")

    @staticmethod
    def _insert_row(row: dict[str, Any]) -> dict[str, Any]:
        """落库前剥掉内存专用键（_key 只给并发 worker 的告警文案用）。"""
        return {key: value for key, value in row.items() if not key.startswith("_")}

    @staticmethod
    def _recompute_chapter_envelopes(
        chapters: list[dict[str, Any]] | None,
        sections: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """大章包络按当前小节坐标重算（决策 #7：坐标只从子小节来）。

        去水会改小节的 start/end，所以落库前必须重算一次，否则大章还包着去水前的
        旧区间；同时把 section_indexes 收成有效下标。
        """
        out: list[dict[str, Any]] = []
        for chapter in chapters or []:
            indexes = [
                int(index)
                for index in (chapter.get("section_indexes") or [])
                if 0 <= int(index) < len(sections)
            ]
            if not indexes:
                continue
            start = min(int(sections[index].get("start_ms") or 0) for index in indexes)
            end = max(int(sections[index].get("end_ms") or 0) for index in indexes)
            if end <= start:
                continue
            patched = dict(chapter)
            patched["start_ms"] = start
            patched["end_ms"] = end
            patched["section_indexes"] = indexes
            out.append(patched)
        return out

    def _chapter_rows_from_clusters(
        self,
        project_id: str,
        chapters: list[dict[str, Any]] | None,
        created_sections: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """把 REDUCE 聚出的大章落成 tier="chapter" 的 segment，并回挂小节的 parent_id。

        大章坐标来自 clip_longform._realign_chapters 的硬算包络（吸附后小节的 min/max），
        这里只做「下标 → 真实 id」的映射与两次落库，不重新算时间。父子 ranges 各自
        独立（决策 #6）：改大章不会动小节，反之亦然。
        """
        out: list[dict[str, Any]] = []
        for chapter in chapters or []:
            indexes = [
                int(i)
                for i in (chapter.get("section_indexes") or [])
                if 0 <= int(i) < len(created_sections)
            ]
            if not indexes:
                continue
            start = int(chapter.get("start_ms") or 0)
            end = int(chapter.get("end_ms") or start)
            if end <= start:
                continue
            notes = {
                "origin": str(chapter.get("origin") or "llm"),
                "tier": "chapter",
                "thesis": str(chapter.get("thesis") or "").strip()[:300],
                "mode": "chunked",
                "section_ids": [str(created_sections[i]["id"]) for i in indexes],
            }
            row = self.repo.candidate_insert(
                project_id,
                kind="segment",
                start_ms=start,
                end_ms=end,
                score=int(chapter.get("score") or 0),
                title=_S.chapters_export.sanitize_bilibili_title(
                    str(chapter.get("title") or "大章").strip()
                )
                or "大章",
                reason=str(chapter.get("thesis") or "").strip()[:300],
                tags=list(chapter.get("tags") or []),
                source="ai",
                notes=notes,
                ranges=[{"start_ms": start, "end_ms": end}],
            )
            for index in indexes:
                section = created_sections[index]
                section_notes = dict(section.get("notes") or {})
                section_notes["tier"] = "section"
                section_notes.pop("chapter_key", None)
                self.repo.candidate_update(
                    str(section["id"]), parent_id=str(row["id"]), notes=section_notes
                )
            out.append(row)
        return out

    def _compact_one(
        self,
        ctx: JobContext,
        row: dict[str, Any],
        segments: list[dict[str, Any]],
        *,
        client: Any,
        duration_ms: int,
        level: str,
        tolerance_ms: int,
        heat_map: dict[int, int],
        model: str,
        on_ratio: Any = None,
    ) -> dict[str, Any] | None:
        """单章去水（并发 worker）。失败只跳过该章，绝不让整片作废（决策 #8）。"""
        try:
            return _S.clip_longform.compact_chapter(
                row,
                segments,
                client=client,
                duration_ms=duration_ms,
                level=level,
                min_keep_ms=int(self.cfg.clip.compact_min_keep_seconds) * 1000,
                min_cut_gap_ms=int(self.cfg.clip.compact_min_cut_gap_seconds) * 1000,
                max_ranges=int(self.cfg.clip.compact_max_ranges),
                tolerance_ms=tolerance_ms,
                chunk_minutes=int(self.cfg.clip.chunk_minutes),
                overlap_seconds=int(self.cfg.clip.chunk_overlap_seconds),
                precomputed_heat=heat_map,
                model=model,
                retries=1,
                on_progress=ctx.log,
                on_ratio=on_ratio,
                should_cancel=ctx.should_cancel,
                # 本函数是调度器 worker：429 必须冒到 run_batches_concurrently，
                # 否则限流退避与降并发整条链路失效（下面 except 里显式放行）。
                propagate_rate_limit=True,
            )
        except _S.subtitle_concurrency_mod.RateLimitSignal:
            raise
        except _S.WBError as exc:
            if exc.code == "CANCELED":
                raise
            return {
                "skipped": True,
                "note": f"「{self._row_label(row)}」去水失败，已保留原区间：{exc.message}",
            }
        except Exception as exc:  # noqa: BLE001 - 单章失败不许作废整片
            return {
                "skipped": True,
                "note": f"「{self._row_label(row)}」去水失败，已保留原区间：{exc}",
            }

    def _highlights_one(
        self,
        ctx: JobContext,
        row: dict[str, Any],
        segments: list[dict[str, Any]],
        *,
        client: Any,
        duration_ms: int,
        ranges_limits: dict[str, tuple[int, int]],
        tolerance_ms: int,
        heat_map: dict[int, int],
        model: str,
        on_ratio: Any = None,
    ) -> list[dict[str, Any]]:
        """单章抽高光（并发 worker）。章内已有规则兜底，这里只兜「连兜底都炸」。"""
        chapter = {
            # 内存行还没有真实 id：用临时键占位，落库后再按 created 的真实 id 回挂。
            "id": row.get("id") or row.get("_key") or "",
            "start_ms": row["start_ms"],
            "end_ms": row["end_ms"],
            "ranges": row.get("ranges") or [{"start_ms": row["start_ms"], "end_ms": row["end_ms"]}],
            "title": row.get("title") or "",
            "reason": row.get("reason") or "",
            "notes": row.get("notes") or {},
        }
        try:
            return _S.clip_longform.extract_chapter_highlights(
                chapter,
                segments,
                client=client,
                duration_ms=duration_ms,
                count=3,
                ranges_limits=ranges_limits,
                tolerance_ms=tolerance_ms,
                precomputed_heat=heat_map,
                model=model,
                retries=1,
                on_progress=ctx.log,
                on_ratio=on_ratio,
                should_cancel=ctx.should_cancel,
                # 同 _compact_one：调度器 worker 内必须让 429 冒出去。
                propagate_rate_limit=True,
            )
        except _S.subtitle_concurrency_mod.RateLimitSignal:
            raise
        except _S.WBError as exc:
            if exc.code == "CANCELED":
                raise
            ctx.log(f"「{self._row_label(row)}」抽高光失败，已跳过：{exc.message}")
            return []
        except Exception as exc:  # noqa: BLE001 - 单章失败不许作废整片
            ctx.log(f"「{self._row_label(row)}」抽高光失败，已跳过：{exc}")
            return []

    def _log_highlight_exhausted(
        self, ctx: JobContext, row: dict[str, Any], error: Any
    ) -> list[dict[str, Any]]:
        """并发高光的 429 重试耗尽：记 warning + 任务日志，返回空结果，不炸整片。"""
        note = f"「{self._row_label(row)}」抽高光限流耗尽，已跳过：{error}"
        self.logger.warning(note)
        ctx.log(note)
        return []

    def _analyze_chunked_job(
        self,
        ctx: JobContext,
        project_id: str,
        segments: list[dict[str, Any]],
        duration_ms: int,
        summary_context: str,
        heat_map: dict[int, int],
        heat_notes: list[str],
        ranges_limits: dict[str, tuple[int, int]],
        tolerance_ms: int,
        stage: str,
        client: Any,
        model: str,
        *,
        refine: bool | None = None,
        compact: bool = False,
        compact_level: str = "",
        chapter_granularity: str = "",
    ) -> dict[str, Any]:
        # 决策 #8 的进度权重：仅树 = 树 0–95% + 落库 95–100%；
        # 一键全片 = 树 0–45% + 去水 45–70% + 高光 70–90% + 精析 90–100%。
        tree_top = 0.95 if stage == "chapters" else 0.45
        window = _S._ProgressWindow(ctx, 0.0, tree_top)
        out = _S.clip_longform.analyze_chapters(
            segments,
            client=client,
            duration_ms=duration_ms,
            chunk_minutes=int(self.cfg.clip.chunk_minutes),
            overlap_seconds=int(self.cfg.clip.chunk_overlap_seconds),
            concurrency=int(self.cfg.clip.concurrency),
            tolerance_ms=tolerance_ms,
            min_chapter_ms=int(self.cfg.clip.segment_min_seconds) * 1000,
            precomputed_heat=heat_map,
            summary_context=summary_context,
            chapter_granularity=str(chapter_granularity or self.cfg.clip.chapter_granularity),
            model=model,
            retries=1,
            on_progress=ctx.log,
            on_ratio=window.report,
            should_cancel=ctx.should_cancel,
        )
        notes = heat_notes + list(out["notes"])
        if stage == "chapters":
            # 决策 #8：落库前最后一道取消闸。取消 = 零覆写，旧候选一条都不许动。
            ctx.check_cancel()
            cleared = self.repo.candidate_clear(project_id, exclude_origins=["topic_compile"])
            rows = self._chapter_rows(out["candidates"])
            created = [
                self.repo.candidate_insert(project_id, **self._insert_row(row)) for row in rows
            ]
            chapters_created = self._chapter_rows_from_clusters(
                project_id, out.get("chapters"), created
            )
            window.report(1.0, "写入章节树")
            ctx.progress(1.0, "写入章节树完成")
            ctx.log(
                f"分块分章 {out['chunk_count']} 块 → {len(created)} 小节 / "
                f"{len(chapters_created)} 大章，清掉旧候选 {cleared} 条"
            )
            self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "chapters"})
            return {
                "project_id": project_id,
                "mode": "chunked",
                "stage": "chapters",
                "added": len(created) + len(chapters_created),
                "cleared": cleared,
                "sections": len(created),
                "chapters": len(chapters_created),
                "highlights": 0,
                "chunk_count": out["chunk_count"],
                "source": out["source"],
                "dropped": out["dropped"],
                "notes": notes[:12],
                "model": out.get("model") or model,
                "refined": 0,
                "vision_model": "",
                "audio_analyzed": 0,
            }
        # 决策 #8 的零覆写：stage=full 时 MAP / REDUCE / 去水 / 高光全部只在**内存**里跑，
        # 一步都不碰库；任何一步取消都让旧候选原封不动。落库集中在最后一次性完成。
        sections: list[dict[str, Any]] = [
            self._insert_row(row) for row in self._chapter_rows(out["candidates"])
        ]
        for index, row in enumerate(sections):
            row["_key"] = f"sec{index}"
        compacted_count = 0
        if compact:
            level = str(compact_level or self.cfg.clip.compact_level)
            if level not in _S.clip_longform.COMPACT_LEVELS:
                raise _S.WBError(
                    "VALIDATION",
                    "compact_level 只能是 " + " / ".join(_S.clip_longform.COMPACT_LEVELS),
                )
            compact_window = _S._ProgressWindow(ctx, 0.45, 0.70)
            packed_all, compact_canceled = _S.subtitle_concurrency_mod.run_batches_concurrently(
                list(sections),
                lambda row: self._compact_one(
                    ctx,
                    row,
                    segments,
                    client=client,
                    duration_ms=duration_ms,
                    level=level,
                    tolerance_ms=tolerance_ms,
                    heat_map=heat_map,
                    model=model,
                ),
                concurrency=int(self.cfg.clip.concurrency),
                cancel=ctx.should_cancel,
                on_progress=lambda done, total: compact_window.report(
                    done / max(1, total), f"去水 {done}/{total}"
                ),
                on_log=ctx.log,
                on_rate_limit_exhausted=lambda row, err: {
                    "skipped": True,
                    "note": f"「{self._row_label(row)}」去水限流耗尽，已保留原区间：{err}",
                },
            )
            if compact_canceled or ctx.should_cancel():
                ctx.check_cancel()
            for row, packed in zip(sections, packed_all, strict=False):
                if not packed:
                    continue
                if packed.get("skipped"):
                    notes.append(str(packed.get("note") or "一章去水失败，已保留原区间"))
                    continue
                merged_notes = dict(row.get("notes") or {})
                merged_notes["original_ranges"] = packed["original_ranges"]
                merged_notes["dropped_ranges"] = packed["dropped_ranges"]
                merged_notes["compact_level"] = level
                row["ranges"] = packed["ranges"]
                row["start_ms"] = (
                    packed["ranges"][0]["start_ms"] if packed["ranges"] else row["start_ms"]
                )
                row["end_ms"] = (
                    packed["ranges"][-1]["end_ms"] if packed["ranges"] else row["end_ms"]
                )
                row["notes"] = merged_notes
                notes.extend(packed["notes"])
                compacted_count += 1
        highlight_window = _S._ProgressWindow(ctx, 0.70, 0.90)
        found_all, hi_canceled = _S.subtitle_concurrency_mod.run_batches_concurrently(
            list(sections),
            lambda row: self._highlights_one(
                ctx,
                row,
                segments,
                client=client,
                duration_ms=duration_ms,
                ranges_limits=ranges_limits,
                tolerance_ms=tolerance_ms,
                heat_map=heat_map,
                model=model,
            ),
            concurrency=int(self.cfg.clip.concurrency),
            cancel=ctx.should_cancel,
            on_progress=lambda done, total: highlight_window.report(
                done / max(1, total), f"高光 {done}/{total}"
            ),
            on_log=ctx.log,
            on_rate_limit_exhausted=lambda row, err: self._log_highlight_exhausted(ctx, row, err),
        )
        if hi_canceled or ctx.should_cancel():
            ctx.check_cancel()
        # 高光暂存在小节的内存行上：落库时要换成真实的 section id，不能提前拼。
        pending_highlights: list[tuple[dict[str, Any], dict[str, Any]]] = []
        for chapter_row, found in zip(sections, found_all, strict=False):
            for item in found or []:
                pending_highlights.append((chapter_row, item))
        # 去水改了小节的 start/end，大章包络必须按**当前**小节重算一次再落库。
        chapters = self._recompute_chapter_envelopes(out.get("chapters"), sections)
        # 决策 #8：到这里为止数据库一个字节都没动。最后一道取消闸之后才允许写。
        ctx.check_cancel()
        cleared = self.repo.candidate_clear(project_id, exclude_origins=["topic_compile"])
        created = [
            self.repo.candidate_insert(project_id, **self._insert_row(row)) for row in sections
        ]
        chapters_created = self._chapter_rows_from_clusters(project_id, chapters, created)
        by_key = {str(row.get("_key")): made for row, made in zip(sections, created, strict=False)}
        highlight_rows: list[dict[str, Any]] = []
        for chapter_row, item in pending_highlights:
            parent = by_key.get(str(chapter_row.get("_key")))
            if parent is None:
                continue
            highlight_rows.append(self._highlight_row(str(parent["id"]), item))
        created_highlights = [
            self.repo.candidate_insert(project_id, **self._insert_row(row))
            for row in highlight_rows
        ]
        ctx.log(
            f"分块分章 {out['chunk_count']} 块 → {len(created)} 小节 / "
            f"{len(chapters_created)} 大章 / {len(created_highlights)} 高光，"
            f"清掉旧候选 {cleared} 条"
        )
        all_rows = created + created_highlights
        refine_window = _S._ProgressWindow(ctx, 0.90, 1.0)
        v_notes, refined, vision_model, audio_used = self._refine_rows_with_vision(
            ctx, project_id, all_rows, segments, flag=refine, window=refine_window
        )
        notes = notes + v_notes
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "analyze"})
        return {
            "project_id": project_id,
            "mode": "chunked",
            "stage": "full",
            "added": len(created) + len(chapters_created) + len(created_highlights),
            "cleared": cleared,
            "sections": len(created),
            "chapters": len(chapters_created),
            "highlights": len(created_highlights),
            "compacted": compacted_count,
            "chunk_count": out["chunk_count"],
            "source": out["source"],
            "dropped": out["dropped"],
            "notes": notes[:12],
            "model": out.get("model") or model,
            "refined": refined,
            "vision_model": vision_model,
            "audio_analyzed": audio_used,
        }
