"""WorkbenchService handler mixin: subtitle_translate."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any
    from video_workbench.app.jobs import JobContext


class SubtitleTranslateMixin:
    def subtitle_translate(
        self,
        project_id: str = "",
        target: str = "auto",
        layout: str = "",
        batch_size: int = 0,
        segment_ids: list[str] | None = None,
        extra_context: str = "",
        mode: str = "standard",
    ) -> dict[str, Any]:
        """提交一次翻译任务。目标语言与翻译模式在这里就定死，任务里不再猜。"""
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise _S.WBError(
                "NOT_FOUND", "这条视频还没有字幕，先转录", msg_code="err.TRANSCRIPT_MISSING"
            )
        items = _S.subtitles.normalize(row.get("segments") or [])
        if not items:
            raise _S.WBError("VALIDATION", "字幕是空的，没什么可翻译")
        client = self._llm_client("translate")
        if not client.configured:
            raise _S.WBError(
                "LLM_NOT_CONFIGURED",
                "还没有配置大模型",
                "在 设置 → AI 里填好 base_url / api_key / model 再来翻译",
            )
        want = (target or self.cfg.subtitle.translate.target or "auto").strip().lower()
        if want not in _S.TRANSLATE_TARGETS:
            raise _S.WBError("VALIDATION", f"target 只能是 {' / '.join(_S.TRANSLATE_TARGETS)}", want)
        resolved = _S.translator.resolve_target(want, items, ui_language=self.cfg.app.language)
        if resolved not in ("zh", "en", "ja"):
            raise _S.WBError("VALIDATION", "目标语言只能是 zh / en / ja", resolved)
        translation_mode = (mode or "standard").strip().lower()
        if translation_mode not in _S.translator.TRANSLATE_MODES:
            raise _S.WBError(
                "VALIDATION",
                f"翻译模式只能是 {' / '.join(_S.translator.TRANSLATE_MODES)}",
                mode,
            )
        picked = [str(i) for i in (segment_ids or []) if str(i).strip()]
        execution = self._subtitle_execution("translate")
        effective_batch = max(
            1,
            min(
                50,
                int(
                    batch_size or execution.get("translate_batch_size") or _S.translator.DEFAULT_BATCH
                ),
            ),
        )
        job = self.jobs.submit(
            "subtitle.translate",
            project_id,
            {
                "project_id": project_id,
                "target": resolved,
                "requested_target": want,
                "layout": (layout or self.cfg.subtitle.translate.layout),
                "batch_size": effective_batch,
                "segment_ids": picked,
                "model": client.model,
                "extra_context": extra_context,
                "mode": translation_mode,
                "concurrency": max(1, int(execution.get("concurrency") or 3)),
                "json_mode": bool(execution.get("json_mode")),
            },
            pool="heavy" if execution.get("local_gpu") else None,
        )
        return {
            "job": job,
            "target": resolved,
            "source": _S.translator.detect_source(items),
            "segments": len(items),
            "model": client.model,
        }

    def _translate_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """跑翻译，把草稿写进 ``wb_subtitle``。原始字幕一个字节都不改。"""
        project_id = str(payload.get("project_id") or "")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise _S.WBError("NOT_FOUND", "这条视频还没有字幕", msg_code="err.TRANSCRIPT_MISSING")
        target = str(payload.get("target") or "")
        base = _S.subtitles.normalize(row.get("segments") or [])
        # 底稿优先取已有草稿：重试几段时，其它段的译文必须还在（否则用户会看到
        # "重试一条、丢掉整篇"）。草稿里没有的段就留空，由模型补。
        draft = self.repo.subtitle_get(project_id, kind="translation", language=target)
        if draft and draft.get("segments"):
            have = {
                str(seg.get("id")): str(seg.get("translated_text") or "")
                for seg in draft["segments"]
            }
            for seg in base:
                seg["translated_text"] = have.get(str(seg.get("id")), "")
        else:
            for seg in base:
                seg["translated_text"] = ""

        client = self._llm_client("translate")
        reference, cache = self._subtitle_reference(
            project_id, base, client, str(payload.get("extra_context") or "")
        )
        glossary = list(self.cfg.subtitle.translate.glossary or [])
        ctx.log(
            f"用 {client.model} 翻译成{_S.translator.LANG_NAMES.get(target, target)}，{len(base)} 段"
        )

        def on_progress(done: int, total: int) -> None:
            ctx.progress(
                min(1.0, done / total) if total else 0.0,
                stage=f"翻译中 {done}/{total}",
            )

        execution = self._subtitle_execution("translate")
        concurrency = max(
            1,
            min(
                32,
                int(payload.get("concurrency") or execution.get("concurrency") or 3),
            ),
        )
        result = _S.translator.translate(
            base,
            client,
            target=target,
            glossary=glossary,
            batch_size=int(payload.get("batch_size") or _S.translator.DEFAULT_BATCH),
            max_tokens=int(getattr(self.cfg.llm, "max_tokens", 0) or 0) or None,
            concurrency=concurrency,
            cancel=ctx.should_cancel,
            on_progress=on_progress,
            on_log=ctx.log,
            retry_ids=[str(i) for i in (payload.get("segment_ids") or []) if str(i)],
            extra_context=reference,
            cache=cache,
            json_mode=bool(payload.get("json_mode", execution.get("json_mode"))),
            mode=str(payload.get("mode") or "standard"),
        )
        ctx.check_cancel()
        if not result.get("translated") and result.get("failed"):
            first = result["failed"][0]
            raise _S.WBError(
                "LLM_ERROR",
                "所有批次都失败了，没有译文",
                f"{first.get('code', '')}: {first.get('message', '')} {first.get('detail', '')}".strip(),
            )
        if result.get("failed"):
            ctx.log(f"{len(result['failed'])} 段失败，可以在界面上单独重试")
        self.repo.subtitle_upsert(
            project_id,
            kind="translation",
            language=target,
            format="json",
            segments=result["segments"],
            status="draft",
        )
        return {
            "target": target,
            "translated": result["translated"],
            "filled": result.get("filled", result["translated"]),
            "total": result["total"],
            "failed": result["failed"],
            "batches": result["batches"],
            "model": result["model"],
            "segments": result["segments"],
        }

    def subtitle_translation(self, project_id: str = "", target: str = "") -> dict[str, Any]:
        """回读草稿（编辑器打开时恢复上次翻译结果）。"""
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        want = (target or self.cfg.subtitle.translate.target or "").strip().lower()
        if want in ("", "auto"):
            # auto 在这里不能留：草稿是按具体语言存的，取已存的那一份即可。
            rows = [
                r for r in self.repo.subtitle_list(project_id) if r.get("kind") == "translation"
            ]
            row = rows[0] if rows else None
        else:
            row = self.repo.subtitle_get(project_id, kind="translation", language=want)
        if not row:
            return {"found": False, "project_id": project_id, "target": want, "segments": []}
        return {
            "found": True,
            "project_id": project_id,
            "target": row.get("language") or want,
            "status": row.get("status") or "draft",
            "updated_at": row.get("updated_at") or "",
            "segments": row.get("segments") or [],
        }

    def subtitle_translation_apply(
        self,
        project_id: str = "",
        target: str = "",
        layout: str = "",
        accepted_ids: list[str] | None = None,
        overrides: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        """人工确认后落盘：``subtitle.{lang}.srt``（纯译文）+ ``subtitle.bilingual.ass``（双语）。

        ``accepted_ids`` 为空＝全接受；给了列表就只认这些段有译文，其余退回原文。
        ``overrides`` 是界面改过的译文，先合进草稿再落盘（草稿同步更新，重开还能看到）。
        """
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        want = (target or self.cfg.subtitle.translate.target or "").strip().lower()
        rows = [r for r in self.repo.subtitle_list(project_id) if r.get("kind") == "translation"]
        row = None
        for cand in rows:
            if cand.get("language") == want:
                row = cand
                break
        if row is None and want in ("", "auto") and rows:
            row = rows[0]
        if row is None:
            raise _S.WBError("NOT_FOUND", "这个语言还没有译文，先翻译")
        items = _S.subtitles.normalize(row.get("segments") or [])
        if not items:
            raise _S.WBError("CONFLICT", "草稿是空的，无法写入文件")
        # 界面改过的译文先合进来，再谈接受/拒绝——合完的 items 下面会回写草稿，
        # 所以"编辑 → 确认 → 重开还在"这条链是真的，不是只改了内存。
        for key, value in (overrides or {}).items():
            for seg in items:
                if str(seg.get("id")) == str(key):
                    seg["translated_text"] = str(value or "")
                    break
        accepted = {str(i) for i in (accepted_ids or []) if str(i).strip()}
        if accepted:
            for seg in items:
                if str(seg.get("id")) not in accepted:
                    seg["translated_text"] = ""
        write_bilingual = bool(getattr(self.cfg.subtitle.translate, "bilingual", True))
        mode = layout or self.cfg.subtitle.translate.layout
        merged = _S.translator.merge_bilingual(items, mode) if write_bilingual else []
        project = self.repo.project_get(project_id) or {}
        root = _S.Path(str(project.get("root_dir") or ""))
        lang = str(row.get("language") or want or "en")
        srt_path = root / f"subtitle.{lang}.srt"
        ass_path = root / "subtitle.bilingual.ass"
        # 纯译文 SRT：把译文搬到 text 上再复用 format_srt，不为译文再造一个格式化函数
        srt_items = [
            {
                "id": s.get("id"),
                "start_ms": s.get("start_ms"),
                "end_ms": s.get("end_ms"),
                "text": str(s.get("translated_text") or s.get("text") or ""),
            }
            for s in items
        ]
        written: list[str] = [str(srt_path)]
        try:
            root.mkdir(parents=True, exist_ok=True)
            srt_path.write_text(_S.format_srt(srt_items), encoding="utf-8")
            if write_bilingual:
                ass_path.write_text(_S.subtitles.format_ass(merged), encoding="utf-8")
                written.append(str(ass_path))
        except OSError as exc:
            raise _S.WBError("IO", "字幕文件写入失败", str(exc)) from exc
        self.repo.asset_upsert(
            project_id, "subtitle", str(srt_path), language=lang, bytes=srt_path.stat().st_size
        )
        if write_bilingual:
            self.repo.asset_upsert(
                project_id,
                "subtitle",
                str(ass_path),
                language="bilingual",
                bytes=ass_path.stat().st_size,
            )
            self.repo.subtitle_upsert(
                project_id,
                kind="bilingual",
                language=lang,
                format="ass",
                segments=merged,
                path=str(ass_path),
                status="ready",
            )
        self.repo.subtitle_upsert(
            project_id,
            kind="translation",
            language=lang,
            format="json",
            segments=items,
            path=str(srt_path),
            status="confirmed",
        )
        self.events.emit(
            "library.changed", {"project_id": project_id, "reason": "subtitle.translate"}
        )
        return {
            "project_id": project_id,
            "target": lang,
            "layout": mode,
            "files": written,
            "segments": len(merged) if write_bilingual else len(items),
            "translated": sum(1 for s in items if str(s.get("translated_text") or "")),
            "srt": srt_path.name,
            "ass": ass_path.name if write_bilingual else "",
            "bilingual": write_bilingual,
        }
