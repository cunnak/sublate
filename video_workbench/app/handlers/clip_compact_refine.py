"""WorkbenchService handler mixin: clip_compact_refine."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any
    from video_workbench.app.jobs import JobContext


class ClipCompactRefineMixin:
    def clip_compact(
        self,
        candidate_id: str = "",
        level: str = "",
        min_keep_ms: int | None = None,
        min_cut_gap_ms: int | None = None,
    ) -> dict[str, Any]:
        target = self.repo.candidate_get(candidate_id)
        if not target:
            raise _S.WBError("NOT_FOUND", "找不到这个候选")
        if str(target.get("kind")) != "segment":
            raise _S.WBError("VALIDATION", "只能对 segment 章节做去水")
        if not self.repo.transcript_get(str(target["project_id"])):
            raise _S.WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        resolved = str(level or self.cfg.clip.compact_level)
        if resolved not in ("light", "standard", "aggressive"):
            raise _S.WBError("VALIDATION", "level 只能是 light / standard / aggressive")
        job = self.jobs.submit(
            "clip.compact",
            str(target["project_id"]),
            {
                "candidate_id": candidate_id,
                "level": resolved,
                "min_keep_ms": int(
                    min_keep_ms
                    if min_keep_ms is not None
                    else int(self.cfg.clip.compact_min_keep_seconds) * 1000
                ),
                "min_cut_gap_ms": int(
                    min_cut_gap_ms
                    if min_cut_gap_ms is not None
                    else int(self.cfg.clip.compact_min_cut_gap_seconds) * 1000
                ),
            },
        )
        return {"job": job}

    def _compact_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        candidate_id = str(payload.get("candidate_id") or "")
        target = self.repo.candidate_get(candidate_id)
        if not target:
            raise _S.WBError("NOT_FOUND", "找不到这个候选")
        project_id = str(target["project_id"])
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        transcript = self.repo.transcript_get(project_id) or {}
        segments = list(transcript.get("segments") or [])
        if not segments:
            raise _S.WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        client, model = self._clip_client()
        heat_map, heat_notes = self._clip_heat_buckets(ctx, project)
        level = str(payload.get("level") or self.cfg.clip.compact_level)
        pack_window = _S._ProgressWindow(ctx, 0.0, 0.85)
        packed = _S.clip_longform.compact_chapter(
            target,
            segments,
            client=client,
            duration_ms=self._clip_duration(project_id),
            level=level,
            min_keep_ms=int(payload["min_keep_ms"])
            if payload.get("min_keep_ms") is not None
            else 15_000,
            min_cut_gap_ms=int(payload["min_cut_gap_ms"])
            if payload.get("min_cut_gap_ms") is not None
            else 4_000,
            max_ranges=int(self.cfg.clip.compact_max_ranges),
            tolerance_ms=int(self.cfg.clip.snap_tolerance_ms),
            chunk_minutes=int(self.cfg.clip.chunk_minutes),
            overlap_seconds=int(self.cfg.clip.chunk_overlap_seconds),
            precomputed_heat=heat_map,
            model=model,
            retries=1,
            on_progress=ctx.log,
            on_ratio=pack_window.report,
            should_cancel=ctx.should_cancel,
        )
        pack_window.report(1.0, "章内去水")
        notes = dict(target.get("notes") or {})
        notes["original_ranges"] = packed["original_ranges"]
        notes["dropped_ranges"] = packed["dropped_ranges"]
        notes["compact_level"] = level
        updated = self.repo.candidate_update(
            candidate_id,
            ranges=packed["ranges"],
            start_ms=packed["ranges"][0]["start_ms"] if packed["ranges"] else target["start_ms"],
            end_ms=packed["ranges"][-1]["end_ms"] if packed["ranges"] else target["end_ms"],
            notes=notes,
        )
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "compact"})
        return {
            "candidate": updated,
            "level": level,
            "saved_ms": packed["saved_ms"],
            "saved_ratio": packed["saved_ratio"],
            "source": packed["source"],
            "notes": heat_notes + list(packed["notes"]),
        }

    def clip_compact_restore(self, candidate_id: str = "") -> dict[str, Any]:
        target = self.repo.candidate_get(candidate_id)
        if not target:
            raise _S.WBError("NOT_FOUND", "找不到这个候选")
        notes = dict(target.get("notes") or {})
        original = notes.get("original_ranges")
        if not isinstance(original, list) or not original:
            return {"candidate": target}
        ranges = _S.clip_ranges.normalize_ranges(original)
        notes.pop("original_ranges", None)
        notes.pop("dropped_ranges", None)
        notes.pop("compact_level", None)
        updated = self.repo.candidate_update(
            candidate_id,
            ranges=ranges,
            start_ms=ranges[0]["start_ms"] if ranges else target["start_ms"],
            end_ms=ranges[-1]["end_ms"] if ranges else target["end_ms"],
            notes=notes,
        )
        self.events.emit_now(
            "clip.updated", {"project_id": str(target["project_id"]), "reason": "restore"}
        )
        return {"candidate": updated}

    def clip_topic_compile(
        self,
        project_id: str = "",
        topic: str = "",
        max_duration_sec: int = 600,
        chapter_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        if not self.repo.transcript_get(project_id):
            raise _S.WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        if not str(topic or "").strip():
            raise _S.WBError("VALIDATION", "topic 不能为空")
        if int(max_duration_sec) < 15:
            raise _S.WBError("VALIDATION", "max_duration_sec 至少 15 秒")
        job = self.jobs.submit(
            "clip.topic.compile",
            project_id,
            {
                "project_id": project_id,
                "topic": str(topic).strip(),
                "max_duration_sec": int(max_duration_sec),
                "chapter_ids": list(chapter_ids or []),
            },
        )
        return {"job": job}

    def _topic_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        project_id = str(payload.get("project_id") or "")
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        transcript = self.repo.transcript_get(project_id) or {}
        segments = list(transcript.get("segments") or [])
        if not segments:
            raise _S.WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        client, model = self._clip_client()
        heat_map, _heat_notes = self._clip_heat_buckets(ctx, project)
        all_chapters = [
            c for c in self.repo.candidate_list(project_id) if c.get("kind") == "segment"
        ]
        # 默认不允许把上一次主题聚合产出的专题片当章节再次套娃；显式 chapter_ids
        # 是用户点名，保留全量以便按 ID 查找。
        if payload.get("chapter_ids"):
            chapters = all_chapters
        else:
            chapters = [
                c
                for c in all_chapters
                if str((c.get("notes") or {}).get("origin") or "") != "topic_compile"
            ]
        topic_window = _S._ProgressWindow(ctx, 0.0, 0.9)
        packed = _S.clip_longform.compile_topic(
            str(payload.get("topic") or ""),
            segments,
            client=client,
            duration_ms=self._clip_duration(project_id),
            chapters=chapters,
            chapter_ids=list(payload.get("chapter_ids") or []) or None,
            max_duration_sec=int(payload.get("max_duration_sec") or 600),
            chunk_minutes=int(self.cfg.clip.chunk_minutes),
            overlap_seconds=int(self.cfg.clip.chunk_overlap_seconds),
            min_keep_ms=int(self.cfg.clip.compact_min_keep_seconds) * 1000,
            min_cut_gap_ms=int(self.cfg.clip.compact_min_cut_gap_seconds) * 1000,
            max_ranges=int(self.cfg.clip.compact_max_ranges),
            tolerance_ms=int(self.cfg.clip.snap_tolerance_ms),
            precomputed_heat=heat_map,
            model=model,
            retries=1,
            on_progress=ctx.log,
            on_ratio=topic_window.report,
            should_cancel=ctx.should_cancel,
        )
        topic_window.report(1.0, "主题成片")
        notes = dict(packed.get("notes") or {})
        notes["heat_bonus"] = int(packed.get("heat_bonus") or 0)
        inserted = self.repo.candidate_insert(
            project_id,
            kind="segment",
            start_ms=int(packed["start_ms"]),
            end_ms=int(packed["end_ms"]),
            score=int(packed.get("score") or 0),
            title=str(packed.get("title") or ""),
            reason=str(packed.get("reason") or ""),
            quote=str(packed.get("quote") or ""),
            tags=list(packed.get("tags") or []),
            source="ai",
            notes=notes,
            ranges=packed["ranges"],
        )
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "topic_compile"})
        # 限流/召回降级必须能被人看见：任务结果带 notes，同 _analyze_chunked_job 的口径。
        return {
            "candidate": inserted,
            "source": packed.get("source"),
            "notes": list(packed.get("llm_notes") or []),
        }

    def clip_refine(self, candidate_id: str = "") -> dict[str, Any]:
        target = self.repo.candidate_get(candidate_id)
        if not target:
            raise _S.WBError("NOT_FOUND", "找不到这个候选")
        # 显式手动精析：tasks.vision 留空时直接回落当前默认模型（需支持看图）。
        self._explicit_vision_client()
        job = self.jobs.submit(
            "clip.refine",
            str(target["project_id"]),
            {"candidate_id": candidate_id},
        )
        return {"job": job}

    def _refine_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        candidate_id = str(payload.get("candidate_id") or "")
        target = self.repo.candidate_get(candidate_id)
        if not target:
            raise _S.WBError("NOT_FOUND", "找不到这个候选")
        project_id = str(target["project_id"])
        transcript = self.repo.transcript_get(project_id) or {}
        segments = list(transcript.get("segments") or [])
        if not segments:
            raise _S.WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        ok, refined, vision_model, audio_used = self._refine_rows_with_vision(
            ctx, project_id, [target], segments, flag=True, manual=True
        )
        updated = self.repo.candidate_get(candidate_id) or target
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "refine"})
        return {
            "candidate": updated,
            "refined": refined,
            "vision_model": vision_model,
            "audio_analyzed": audio_used,
            "notes": list(ok),
        }

    def clip_visual_layout(self, project_id: str = "", force: bool = False) -> dict[str, Any]:
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        root_dir = str(project.get("root_dir") or "")
        source_path = self._source_file(project_id)
        client_v, vision_model, vision_source = self._explicit_vision_client()
        layout, cache_hit = _S.clip_refine.analyze_video_layout(
            client_v,
            getattr(self, "_ffmpeg", None),
            source_path,
            duration_ms=self._clip_duration(project_id),
            cache_path=_S.Path(root_dir) / _S.clip_refine.VISUAL_LAYOUT_FILENAME,
            force=bool(force),
            model=vision_model,
            work_dir=_S.Path(self.cfg.cache_root) / "tmp" / f"layout-{project_id}",
            vision_source=vision_source,
        )
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "visual_layout"})
        return {"visual_layout": layout, "cache_hit": bool(cache_hit)}
