"""WorkbenchService handler mixin: clip_analyze."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any
    from video_workbench.app.jobs import JobContext
    from video_workbench.app.service import _ProgressWindow


class ClipAnalyzeMixin:
    def _clip_client(self) -> tuple[Any, str]:
        """给候选生成用的模型客户端。

        没配模型**不报错**：这一层有规则兜底（按弹幕峰值切窗口），用户至少能看到
        "这几个位置还行"。返回一个"一叫就失败"的桩，让 `clipper.generate` 走兜底，
        而不是把整个功能锁在配置页后面。
        """
        try:
            client = self._llm_client("clip_analyze")
            client.require()  # 不 require 的话，没配 key 会在第一批请求里才炸 401
            return client, str(self.cfg.llm.model or "")
        except _S.WBError as exc:
            if exc.code != "LLM_NOT_CONFIGURED":
                raise
            return _S._UnconfiguredClient(), ""

    def _vision_client(self) -> tuple[Any, str]:
        """返回显式配置的 `llm.tasks.vision` 客户端；未单独配置时返回 `(None, "")`。

        需要「留空回落默认模型」的显式精析由 `_explicit_vision_client` 负责；
        这里保持只看 `tasks.vision`，供隐式附带精析与主体跟随增强复用。
        """
        model = str(getattr(self.cfg.llm.tasks, "vision", "") or "").strip()
        if not model:
            return None, ""
        try:
            client = self._llm_client("vision")
            client.require()
            return client, str(getattr(client, "model", "") or model)
        except _S.WBError as exc:
            if exc.code != "LLM_NOT_CONFIGURED":
                raise
            return None, ""

    def _explicit_vision_client(self) -> tuple[Any, str, str]:
        """显式视觉精析的客户端路由：优先 `tasks.vision`，留空则跟随当前默认通用模型。

        返回 `(client, model_name, vision_source)`，`vision_source` 为 `"task"` 或 `"default"`。
        """
        configured = str(getattr(self.cfg.llm.tasks, "vision", "") or "").strip()
        if configured:
            client, model = self._vision_client()
            if client is None:
                raise _S.WBError(
                    "LLM_NOT_CONFIGURED",
                    "已配置的图像理解模型尚未填齐地址、密钥或模型名，请在「设置 → 模型 → "
                    "按任务指定模型 → 图像理解（视觉精析）」中检查配置",
                    msg_code="err.VISION_TASK_MODEL_NOT_CONFIGURED",
                )
            return client, model, "task"
        try:
            client = self._llm_client("vision")
            client.require()
        except _S.WBError as exc:
            if exc.code != "LLM_NOT_CONFIGURED":
                raise
            raise _S.WBError(
                "LLM_NOT_CONFIGURED",
                "默认模型尚未配置完整，无法执行视觉精析；请在「设置 → 模型」中配置默认模型，"
                "或为「图像理解（视觉精析）」指定多模态模型",
                msg_code="err.VISION_DEFAULT_MODEL_NOT_CONFIGURED",
            ) from exc
        resolved = (
            str(getattr(client, "model", "") or "").strip()
            or _S.resolve_task_model(self.cfg.llm, "vision")[1]
        )
        return client, resolved, "default"

    def clip_analyze(
        self,
        project_id: str = "",
        kinds: list[str] | None = None,
        count: int | None = None,
        refine: bool | None = None,
        require_summary: bool = False,
        mode: str = "",
        stage: str = "full",
        compact: bool = False,
        compact_level: str = "",
        chapter_granularity: str = "",
    ) -> dict[str, Any]:
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        if not self.repo.transcript_get(project_id):
            raise _S.WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        if str(mode or "") not in ("", "auto", "single", "chunked"):
            raise _S.WBError("VALIDATION", "mode 只能是 auto / single / chunked")
        if str(stage or "") not in ("chapters", "full"):
            raise _S.WBError("VALIDATION", "stage 只能是 chapters / full")
        if str(compact_level or "") not in ("", "light", "standard", "aggressive"):
            raise _S.WBError("VALIDATION", "compact_level 只能是 light / standard / aggressive")
        if str(chapter_granularity or "") not in ("", *_S.clip_longform.CHAPTER_GRANULARITY):
            raise _S.WBError(
                "VALIDATION",
                "chapter_granularity 只能是 compact / long / natural",
            )
        if compact and str(stage or "full") != "full":
            # 只分章阶段不做去水；显式组合也不该静默吞掉，给前端明确报错。
            raise _S.WBError("VALIDATION", "compact 只在 stage=full 时可用")
        wanted = [kind for kind in (kinds or list(_S.clipper.RANGES)) if kind in _S.clipper.RANGES]
        # count 为空/未显式指定/历史传 0 时采用配置 candidate_count；正数显式传参仍然覆盖它。
        if count is not None and int(count) > 0:
            resolved_count = int(count)
        else:
            resolved_count = int(self.cfg.clip.candidate_count)
        job = self.jobs.submit(
            "clip.analyze",
            project_id,
            {
                "project_id": project_id,
                "kinds": wanted or list(_S.clipper.RANGES),
                "count": max(1, min(100, resolved_count)),
                # False 表示"这次不要精析"；None 表示"按配置来"
                "refine": refine,
                "require_summary": bool(require_summary),
                "mode": str(mode or ""),
                "stage": str(stage or "full"),
                "compact": bool(compact),
                "compact_level": str(compact_level or ""),
                "chapter_granularity": str(chapter_granularity or ""),
            },
        )
        return {"job": job}

    def _clip_heat_buckets(
        self, ctx: JobContext, project: dict[str, Any]
    ) -> tuple[dict[int, int], list[str]]:
        """加载 5 秒弹幕热度桶；缓存缺失且项目是 B 站时按需拉一次在线弹幕补缓存。

        返回 (buckets, notes)。任何拉取异常都只记日志、绝不阻断选片——热度是加分项，
        不是前置条件；失败原因除了进日志，也通过 notes 并入任务结果，供界面展示。
        """
        notes: list[str] = []
        root = str(project.get("root_dir") or "")
        buckets, _total = _S.danmaku_core.load_heat_buckets(root)
        if buckets:
            return buckets, notes
        try:
            cid = int(project.get("cid") or 0)
        except (TypeError, ValueError):
            cid = 0
        if not cid or not bool(getattr(self.cfg.collect.danmaku, "enabled", False)):
            return buckets, notes
        try:
            client = self._gateway.client()
            raw = client.get_bytes(_S.danmaku_core.DANMAKU_XML_URL, {"oid": cid})
            parsed = _S.danmaku_core.parse_bytes(raw)
            if not parsed:
                return buckets, notes
            payload = self._danmaku_payload(parsed, project)
            self._store_danmaku_cache(ctx, root, payload)
            buckets, _total = _S.danmaku_core.load_heat_buckets(root)
        except Exception as exc:  # noqa: BLE001 - 弹幕只是加分项，抓不到就继续
            msg = f"弹幕热度拉取失败，已仅用字幕继续：{exc}"
            ctx.log(msg)
            notes.append(msg)
        return buckets, notes

    def _analyze_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        project_id = str(payload.get("project_id") or "")
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        transcript = self.repo.transcript_get(project_id)
        segments = list((transcript or {}).get("segments") or [])
        if not segments:
            raise _S.WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        latest_summary = self.repo.summary_latest(project_id)
        if payload.get("require_summary") and not latest_summary:
            raise _S.WBError("CONFLICT", "这个项目还没有内容总结，先完成内容总结再生成切片候选")
        summary_context = _S.clipper.format_summary_context((latest_summary or {}).get("content"))
        if summary_context:
            ctx.log("已加载最新内容总结大纲作为切片挑选依据")
        duration_ms = self._clip_duration(project_id)
        # 把 ClipConfig 的时长/吸附配置真正接进生成链路（此前是空转的默认值）。
        # 单一 owner 是 _ranges_limits：segment_max_seconds=0 的「不限」语义只在那里解释一次。
        ranges_limits = self._ranges_limits()
        tolerance_ms = int(self.cfg.clip.snap_tolerance_ms)
        # 弹幕热度真源：优先用 danmaku.json 的 5 秒桶；老缓存/缺缓存时按需补一次。
        heat_map, heat_notes = self._clip_heat_buckets(ctx, project)
        if heat_map:
            ctx.log(f"载入弹幕热度桶 {len(heat_map)} 个（用于候选热度加成）")
        actual_mode = _S.clip_longform.resolve_analyze_mode(
            segments,
            duration_ms,
            requested_mode=str(payload.get("mode") or ""),
            config_mode=str(self.cfg.clip.analyze_mode),
        )
        stage = str(payload.get("stage") or "full")
        if actual_mode == "chunked":
            client, model = self._clip_client()
            return self._analyze_chunked_job(
                ctx,
                project_id,
                segments,
                duration_ms,
                summary_context,
                heat_map,
                heat_notes,
                ranges_limits,
                tolerance_ms,
                stage,
                client,
                model,
                refine=payload.get("refine"),
                compact=bool(payload.get("compact")),
                compact_level=str(payload.get("compact_level") or ""),
                chapter_granularity=str(payload.get("chapter_granularity") or ""),
            )
        wanted_kinds = (
            ["segment"]
            if stage == "chapters"
            else list(payload.get("kinds") or list(_S.clipper.RANGES))
        )
        if stage == "chapters":
            ctx.log("本次只做分章，只要 segment 章节")
        extra: list[str] = []
        if len([seg for seg in segments if str(seg.get("text", "")).strip()]) > (
            _S.clip_longform.LONGFORM_SEGMENT_COUNT
        ):
            over_note = "字幕超过 600 句，建议切换长片分块模式（mode=chunked）"
            ctx.log(over_note)
            extra.append(over_note)
        client, model = self._clip_client()
        ctx.log("开始挑候选")
        single_window = _S._ProgressWindow(ctx, 0.0, 0.6)
        single_window.report(0.0, "挑候选")
        out = _S.clipper.generate(
            segments,
            client=client,
            duration_ms=duration_ms,
            kinds=wanted_kinds,
            count=int(payload.get("count") or 12),
            model=model,
            summary_context=summary_context,
            on_progress=ctx.log,
            tolerance_ms=tolerance_ms,
            ranges_limits=ranges_limits,
            precomputed_heat=heat_map,
        )
        if ctx.should_cancel():
            ctx.check_cancel()
        single_window.report(1.0, "挑候选")

        # 旧的 AI 候选让位，locked / 手动 / topic_compile 专题片保留（P3-04）。
        # 先落库再按候选 id 做视觉精析：与 chunked 走同一个 _refine_rows_with_vision，
        # 决策 #8 的边界（只精析 highlight 与 <=180s 的短 segment）由它统一执行，
        # 避免 single/chunked 两套行为漂移。
        cleared = self.repo.candidate_clear(project_id, exclude_origins=["topic_compile"])
        rows = _S.clipper.to_rows(out["candidates"], source="ai", origin=str(out["source"]))
        created = [self.repo.candidate_insert(project_id, **row) for row in rows]
        v_notes, refined, vision_model, audio_used = self._refine_rows_with_vision(
            ctx,
            project_id,
            created,
            segments,
            flag=payload.get("refine"),
            window=_S._ProgressWindow(ctx, 0.6, 1.0),
        )
        # 热度拉取失败说明排在最前，避免被候选阶段的大量吸附说明挤出 [:12] 截断。
        notes = heat_notes + extra + v_notes + list(out["notes"])
        ctx.log(f"清掉旧候选 {cleared} 条，写入 {len(created)} 条")
        reason = "chapters" if stage == "chapters" else "analyze"
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": reason})
        return {
            "project_id": project_id,
            "mode": actual_mode,
            "stage": stage,
            "added": len(created),
            "cleared": cleared,
            "source": out["source"],
            "dropped": len(out["dropped"]),
            "notes": notes[:12],
            "model": out.get("model") or model,
            "refined": refined,
            "vision_model": vision_model,
            "audio_analyzed": audio_used,
        }

    @staticmethod
    def _chapter_rows(candidates: list[dict[str, Any]]) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        for item in candidates or []:
            start = int(item.get("start_ms") or 0)
            end = int(item.get("end_ms") or start)
            rows.append(
                {
                    "kind": "segment",
                    "start_ms": start,
                    "end_ms": end,
                    "score": int(item.get("score") or 0),
                    "title": str(item.get("title") or "").strip()[:80],
                    "reason": str(item.get("reason") or "").strip()[:300],
                    "quote": str(item.get("quote") or "").strip(),
                    "tags": list(item.get("tags") or []),
                    "source": "ai",
                    "notes": dict(item.get("notes") or {}),
                    "ranges": item.get("ranges") or [{"start_ms": start, "end_ms": end}],
                }
            )
        return rows

    @staticmethod
    def _highlight_row(parent_id: str, item: dict[str, Any]) -> dict[str, Any]:
        start = int(item.get("start_ms") or 0)
        end = int(item.get("end_ms") or start)
        return {
            "kind": "highlight",
            "start_ms": start,
            "end_ms": end,
            "score": int(item.get("score") or 0),
            "title": str(item.get("title") or "").strip()[:80],
            "reason": str(item.get("reason") or "").strip()[:200],
            "quote": str(item.get("quote") or "").strip(),
            "tags": list(item.get("tags") or []),
            "source": "ai",
            "notes": {
                "origin": str(item.get("origin") or "llm"),
                "parent_id": parent_id,
                "thesis": str(item.get("reason") or "").strip()[:300],
            },
            "parent_id": parent_id,
            "ranges": item.get("ranges") or [{"start_ms": start, "end_ms": end}],
        }

    def _ranges_limits(self) -> dict[str, tuple[int, int]]:
        """切片时长区间。

        segment_max_seconds == 0 是合法配置，语义为「不限」，必须原样传 0 出去：
        clipper 侧（normalize / _clamp_span / rule_candidates / describe_kinds）统一按
        ``high <= 0`` 跳过截断，大章再由子小节的时间包络硬算（决策 #7）。这里**不许**
        回落到 clipper.RANGES 的 480 秒——那会把用户显式声明的「不限」偷偷改写成 8 分钟硬上限。
        """
        raw_max = int(self.cfg.clip.segment_max_seconds)
        # 0 = 不限上限，必须原样返回 0（clipper 侧 high<=0 一律跳过截断）。
        # 这里绝不能回落到 clipper.RANGES["segment"][1]（480 秒）——那等于把
        # 用户显式声明的「不限」偷偷改写成 8 分钟硬上限。
        segment_high = raw_max * 1000 if raw_max > 0 else 0
        return {
            "highlight": (
                int(self.cfg.clip.highlight_min_seconds) * 1000,
                int(self.cfg.clip.highlight_max_seconds) * 1000,
            ),
            "segment": (
                int(self.cfg.clip.segment_min_seconds) * 1000,
                segment_high,
            ),
        }

    def _refine_rows_with_vision(
        self,
        ctx: JobContext,
        project_id: str,
        rows: list[dict[str, Any]],
        segments: list[dict[str, Any]],
        *,
        flag: bool | None = None,
        manual: bool = False,
        window: "_ProgressWindow | None" = None,
    ) -> tuple[list[str], int, str, int]:
        """按决策 #8 的边界做视觉精析：只送 highlight 与 <=180s 的短 segment。

        长 segment 默认跳过（在 notes 说明）；返回 (notes, refined, vision_model, audio)。
        精析结果按候选 id 回写到库（refine_candidates 会重排，不能按位置对）。
        """
        notes: list[str] = []
        if not rows:
            return notes, 0, "", 0

        def effective(row: dict[str, Any]) -> int:
            ranges = row.get("ranges") or [
                {"start_ms": row.get("start_ms") or 0, "end_ms": row.get("end_ms") or 0}
            ]
            return _S.clip_ranges.effective_duration_ms(ranges)

        long_rows = [
            row for row in rows if row.get("kind") != "highlight" and effective(row) > 180_000
        ]
        if long_rows and not manual:
            notes.append(
                f"{len(long_rows)} 个长章节（>180 秒）默认跳过画面精析，需要时可对单条手动精析"
            )
        want = bool(str(getattr(self.cfg.llm.tasks, "vision", "") or "").strip())
        explicit = bool(manual or flag is True)
        if flag is False:
            notes.append("按本次请求跳过了画面精析")
            return notes, 0, "", 0
        if not explicit and not want:
            # 隐式附带精析（clip_analyze 的 flag=None 且非 manual）只在显式配置
            # tasks.vision 时触发；纯文本默认模型不应在每次分析时白撞一次 400。
            notes.append("没配 vision 模型，跳过画面精析（分数只按字幕与弹幕热度算）")
            return notes, 0, "", 0
        subset = (
            [row for row in rows if row.get("id")]
            if manual
            else [
                row for row in rows if row.get("kind") == "highlight" or effective(row) <= 180_000
            ]
        )
        if not subset:
            return notes, 0, "", 0
        if want:
            client_v, vision_model = self._vision_client()
            vision_source = "task"
            if client_v is None:
                if explicit:
                    client_v, vision_model, vision_source = self._explicit_vision_client()
                else:
                    return notes, 0, "", 0
        else:
            client_v, vision_model, vision_source = self._explicit_vision_client()
        source = next(
            (a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"), {}
        )
        source_path = str(source.get("path") or "")
        project_row = self.repo.project_get(project_id) or {}
        project_root = str(project_row.get("root_dir") or "")
        if source_path and _S.Path(source_path).is_file() and project_root:
            try:
                cached_layout = _S.clip_refine.read_visual_layout(project_root)
                fingerprint = _S.clip_refine._source_fingerprint(source_path)
                if not cached_layout or cached_layout.get("source_fingerprint") != fingerprint:
                    _S.clip_refine.analyze_video_layout(
                        client_v,
                        getattr(self, "_ffmpeg", None),
                        source_path,
                        duration_ms=self._clip_duration(project_id),
                        cache_path=_S.Path(project_root) / _S.clip_refine.VISUAL_LAYOUT_FILENAME,
                        model=vision_model,
                        vision_source=vision_source,
                        work_dir=_S.Path(self.cfg.cache_root) / "tmp" / ctx.job_id,
                    )
            except Exception as exc:  # noqa: BLE001 - 版式检测失败不阻断候选精析
                if isinstance(exc, _S.WBError) and str(getattr(exc, "code", "")) == "LLM_BAD_REQUEST":
                    notes.append(f"整片版式检测未完成：{exc.message}")
                else:
                    notes.append(f"整片版式检测未完成，已跳过自动避让：{type(exc).__name__}: {exc}")
        if window is not None:
            window.report(0.0, "画面精析")
        packed = _S.clip_refine.refine_candidates(
            subset,
            client=client_v,
            segments=segments,
            ffmpeg=getattr(self, "_ffmpeg", None),
            source_path=str(source.get("path") or ""),
            work_dir=_S.Path(self.cfg.cache_root) / "tmp" / ctx.job_id,
            model=vision_model,
            vision_source=vision_source,
            on_progress=ctx.log,
            should_cancel=ctx.should_cancel,
        )
        if window is not None:
            window.report(1.0, "画面精析")
        notes.extend(packed["notes"])
        original = {str(row["id"]): row for row in subset if row.get("id")}
        wrote_any = False
        refined_written = 0
        for new in packed["candidates"]:
            row = original.get(str(new.get("id")))
            if not row:
                continue
            patch: dict[str, Any] = {}
            if int(new.get("score") or 0) != int(row.get("score") or 0):
                patch["score"] = int(new.get("score") or 0)
            old_title = str(row.get("title") or "").strip()
            new_title = str(new.get("title") or "").strip()
            if new_title and (
                not old_title or len(old_title) > _S.chapters_export.BILIBILI_CHAPTER_TITLE_MAX
            ):
                clean_title = _S.chapters_export.sanitize_bilibili_title(
                    new_title, max_len=_S.chapters_export.BILIBILI_CHAPTER_TITLE_MAX
                )
                if clean_title and clean_title != old_title:
                    patch["title"] = clean_title
            if new.get("reason") and str(new["reason"]) != str(row.get("reason") or ""):
                patch["reason"] = str(new["reason"])[:200]
            note_data = dict(row.get("notes") or {}) if isinstance(row.get("notes"), dict) else {}
            status = new.get("refine_status")
            if status in ("vision", "skipped_static"):
                note_data["refined"] = True
                note_data["refine_status"] = str(status)
                best_cover = new.get("best_cover_ms")
                if isinstance(best_cover, (int, float)) and not isinstance(best_cover, bool):
                    note_data["best_cover_ms"] = int(best_cover)
                note_data["visual_terms"] = list(new.get("visual_terms") or [])
                note_data["visual_summary"] = str(new.get("visual_summary") or "")
                note_data["visual_model"] = vision_model
                patch["notes"] = note_data
            elif new.get("refined") or "score" in patch or "title" in patch:
                note_data["refined"] = True
                note_data.setdefault("refine_status", "vision")
                patch["notes"] = note_data
            if patch:
                try:
                    self.repo.candidate_update(str(new["id"]), **patch)
                    wrote_any = True
                    refined_written += 1
                except _S.WBError as exc:
                    notes.append(f"候选 {new.get('id')} 精析结果写库失败：{exc.message}")
        if wrote_any:
            self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "refine"})
        job_id_text = str(getattr(ctx, "job_id", "") or "").strip()
        if job_id_text:
            job_tmp = _S.Path(self.cfg.cache_root) / "tmp" / job_id_text
            for tmp_dir in (job_tmp / "layout_frames", job_tmp):
                try:
                    tmp_dir.rmdir()
                except OSError:
                    pass
        return notes, refined_written, vision_model, int(packed["audio"])
