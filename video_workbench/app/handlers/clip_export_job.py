"""WorkbenchService handler mixin: clip_export_job."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any
    from video_workbench.app.jobs import JobContext


class ClipExportJobMixin:
    def _clip_export_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        mode = str(payload.get("mode") or "precise")
        subtitle_mode = str(payload.get("subtitle_mode") or "none")
        source = str(payload.get("source") or "")
        output = str(payload.get("output") or "")
        start_ms = int(payload.get("start_ms") or 0)
        end_ms = int(payload.get("end_ms") or 0)
        if not _S.Path(source).is_file():
            raise _S.WBError(
                "NOT_FOUND",
                "源视频文件不在了",
                source,
                msg_code="err.SOURCE_VIDEO_MISSING",
            )
        ranges = _S.clip_ranges.normalize_ranges(
            payload.get("ranges") or [{"start_ms": start_ms, "end_ms": end_ms}]
        )
        multi_range = len(ranges) > 1
        effective_ms = max(
            1, int(payload.get("effective_ms") or _S.clip_ranges.effective_duration_ms(ranges))
        )
        seam_ms = int(payload.get("seam_crossfade_ms") or 0) if multi_range else 0
        expected = max(
            1, effective_ms - (len(ranges) - 1) * seam_ms if multi_range else effective_ms
        )
        aspect = str(payload.get("aspect") or "16x9")
        vertical_mode = str(payload.get("vertical_mode") or "center")
        crop_x = _S.reframe.clamp_x(payload.get("crop_x"))
        ctx.progress(0.1)
        line = "精确重编码" if mode == "precise" else "快速切（关键帧对齐）"
        if multi_range:
            line = f"多段拼接 {len(ranges)} 段，" + line
        line += (
            "，烧字幕"
            if subtitle_mode == "hard"
            else "，带软字幕"
            if subtitle_mode == "soft"
            else ""
        )
        if aspect == "9x16":
            label = {"center": "居中", "blur": "模糊背景", "follow": "人脸跟随"}.get(
                vertical_mode, vertical_mode
            )
            line += "，竖屏·" + label
        ctx.log(line)
        if payload.get("bgm"):
            ctx.log(
                "混入背景音乐："
                + _S.Path(str(payload.get("bgm"))).name
                + ("（人声出现时自动压低）" if payload.get("bgm_duck", True) else "")
            )
        if int(payload.get("fade_ms") or 0) > 0:
            ctx.log("淡入淡出 " + str(int(payload.get("fade_ms"))) + " ms")

        src_crop = None
        focus: list[dict[str, Any]] = []
        focus_cuts: list[int] = []
        if aspect == "9x16":
            src_crop = self._src_crop(payload.get("project_id"), source, log=ctx.log)
            if vertical_mode == "follow":
                focus = self._load_focus(payload.get("project_id"))
                # 切点要一起带上：裁剪表达式靠它决定"哪儿该一瞬间换过去"
                meta = _S._load_json(self._focus_path(payload.get("project_id")))
                if isinstance(meta, dict):
                    for value in meta.get("cuts") or []:
                        try:
                            focus_cuts.append(int(value))
                        except (TypeError, ValueError):
                            continue
                if not focus:
                    # 没有轨迹就退回居中：宁可出一条正的片子，也不出偏的
                    ctx.log("没有跟随轨迹，这段按居中处理")
                    vertical_mode = "center"

        # 帧率：HUD 卡片的 `-framerate` 与滤镜图的时间基准都要它。探不到就按 30，
        # 与 hud_overlay 的默认值一致——宁可差一帧也不要因为 probe 失败而不出片。
        # `getattr` 而不是直接 `.fps`：probe 的返回形状因实现而异（测试夹具、
        # 老版本 probe 都没有 fps 字段），缺字段只该退回默认值，不该让整条导出
        # 因为「拿不到帧率」而失败。
        fps = 30.0
        try:
            fps = float(getattr(self._ffmpeg.probe(source), "fps", 0.0) or 0.0) or 30.0
        except _S.WBError:
            pass

        on_progress = _S._make_ffmpeg_progress(ctx, total_ms=expected, start=0.10, end=0.85)
        applied_seam = 0
        try:
            if multi_range:
                applied_seam = self._run_multirange_export(
                    ctx,
                    payload,
                    ranges=ranges,
                    source=source,
                    output=output,
                    aspect=aspect,
                    vertical_mode=vertical_mode,
                    crop_x=crop_x,
                    subtitle_mode=subtitle_mode,
                    seam_ms=seam_ms,
                    focus=focus,
                    focus_cuts=focus_cuts,
                    src_crop=src_crop,
                )
                expected = max(1, effective_ms - (len(ranges) - 1) * applied_seam)
            else:
                self._ffmpeg.export_clip(
                    source,
                    output,
                    start_ms=start_ms,
                    end_ms=end_ms,
                    mode=mode,
                    subtitle=str(payload.get("subtitle") or ""),
                    subtitle_mode=subtitle_mode,
                    aspect=aspect,
                    vertical_mode=vertical_mode,
                    crop_x=crop_x,
                    focus=focus,
                    duration_ms=expected,
                    src_crop=src_crop,
                    focus_cuts=focus_cuts,
                    bgm=str(payload.get("bgm") or ""),
                    bgm_volume=float(payload.get("bgm_volume") or _S.audio_mix.BGM_VOLUME),
                    bgm_duck=bool(payload.get("bgm_duck", True)),
                    fade_ms=int(payload.get("fade_ms") or 0),
                    hud_events=self._hud_overlay_events(payload),
                    loudnorm=bool(payload.get("loudnorm")),
                    chapters_meta=str(payload.get("chapters_meta") or ""),
                    fps=fps,
                    encoder=self._encoder_name(),
                    on_progress=on_progress,
                    on_log=ctx.log,
                    **ctx.guard_kwargs(),
                )
        except _S.WBError:
            # 被杀掉的 ffmpeg 会留下一个"半截 mp4"：播放器打不开、体积还不小，
            # 用户会以为导出成功了。取消/失败一律删掉，别让他去猜。
            try:
                _S.Path(output).unlink(missing_ok=True)
            except OSError:
                pass
            raise
        ctx.progress(0.85)
        info = self._ffmpeg.probe(output)
        actual = int(getattr(info, "duration_ms", 0) or 0)
        delta = _S.exporter.duration_delta_ms(expected, actual)
        note = _S.exporter.offset_note(mode, delta)
        if note:
            ctx.log(note)
        size = _S.Path(output).stat().st_size
        # wb_asset 没有 notes 列；模式/偏移这类信息存在任务结果里（clip.exports 合并两边）
        asset = self.repo.asset_upsert(
            str(payload.get("project_id") or ""),
            "export",
            output,
            bytes=size,
            status="ready",
            duration_ms=actual,
        )
        self.events.emit_now(
            "clip.updated",
            {"project_id": payload.get("project_id"), "reason": "export"},
        )
        return {
            "asset_id": asset.get("id") if isinstance(asset, dict) else "",
            "path": output,
            "name": _S.Path(output).name,
            "bytes": size,
            "duration_ms": actual,
            "expected_ms": expected,
            "offset_ms": abs(delta),
            "delta_ms": delta,
            "mode": mode,
            "subtitle_mode": subtitle_mode,
            "aspect": aspect,
            "vertical_mode": vertical_mode,
            "crop_x": crop_x,
            "ranges_count": len(ranges),
            "effective_ms": effective_ms,
            "seam_crossfade_ms": applied_seam,
            "src_crop": src_crop,
            # 跟随退居中时 vertical_mode 已经改成 center，这里把"实际用了几个人脸点"写出来，
            # 队列与验收脚本才分得清"真跟随"和"没轨迹退回居中"
            "focus_points": len(focus),
            "note": note,
            "audio": _S.audio_mix.describe(
                bgm_name=_S.Path(str(payload.get("bgm") or "")).name,
                bgm=bool(payload.get("bgm")),
                volume=payload.get("bgm_volume"),
                duck=bool(payload.get("bgm_duck", True)),
                fade_ms=payload.get("fade_ms"),
                span_ms=expected,
                loudnorm=bool(payload.get("loudnorm")),
            ),
            # Q8：把「这一版带了什么」写进任务结果，验收与前端都读这里，
            # 不用再去反解 payload。
            "hud": {
                "enabled": bool(payload.get("hud_mode")),
                "mode": str(payload.get("hud_mode") or ""),
                "style": str(payload.get("hud_style") or ""),
                "position": str(payload.get("hud_position") or ""),
                # cards 只数大卡，badges 数迷你角标：card_and_badge 下
                # 一章出 2 个事件，混在一起看不出模式是否真生效。
                "cards": len(
                    [
                        e
                        for e in (payload.get("hud_events") or [])
                        if str(e.get("kind") or "card") == "card"
                    ]
                ),
                "badges": len(
                    [
                        e
                        for e in (payload.get("hud_events") or [])
                        if str(e.get("kind") or "") == "badge"
                    ]
                ),
                "total": len(payload.get("hud_events") or []),
            },
            "loudnorm": bool(payload.get("loudnorm")),
            "chapters": [dict(row) for row in (payload.get("chapter_rows") or [])],
            "chapters_meta": str(payload.get("chapters_meta") or ""),
            # 成片导出完，B 站简介那段文本可以直接复制走。前端不用再单独调
            # clip.chapters.text 一次——那个接口是给「还没导出时先看一眼」用的。
            "chapters_text": _S.chapters_export.format_bilibili_chapters(
                payload.get("chapter_rows") or []
            ),
        }

    def _clip_merged_candidate(
        self,
        project_id: str,
        candidate_ids: list[str] | None,
    ) -> dict[str, Any]:
        """把若干候选捏成**一个**合成候选（多段 ranges + merged_from）。

        `clip.export.merged` 与 `clip.chapters.text` 的 candidate_ids 分支共用
        这一份：两处若各写一遍，合并范围的口径迟早会分叉——用户看到的章节文本
        和真导出出来的片子对不上，是最难查的那类错。

        顺序按传入顺序，**不按时间重排**：用户可能就是要「结尾放开头前面」。
        不给 id 就是整期合并，取全部 segment 按时间排。
        """
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        rows: list[dict[str, Any]] = []
        if candidate_ids:
            fetched: list[dict[str, Any]] = []
            seen_requested: set[str] = set()
            for raw_cid in candidate_ids:
                cid = str(raw_cid or "").strip()
                if not cid or cid in seen_requested:
                    continue
                seen_requested.add(cid)
                row = self.repo.candidate_get(cid)
                if not row:
                    raise _S.WBError("NOT_FOUND", f"找不到候选 {cid}")
                if str(row.get("project_id")) != str(project_id):
                    raise _S.WBError("VALIDATION", "只能合并同一个项目里的切片")
                fetched.append(row)
            by_id = {str(row.get("id") or ""): row for row in fetched}
            for row in fetched:
                ancestor = str(row.get("parent_id") or "").strip()
                visited: set[str] = set()
                covered = False
                while ancestor and ancestor not in visited:
                    visited.add(ancestor)
                    if ancestor in by_id:
                        covered = True
                        break
                    parent_row = self.repo.candidate_get(ancestor)
                    ancestor = str((parent_row or {}).get("parent_id") or "").strip()
                if not covered:
                    rows.append(row)
        else:
            rows = [
                row
                for row in self.repo.candidate_list(project_id)
                if str(row.get("kind")) == "segment" and not str(row.get("parent_id") or "").strip()
            ]
            rows.sort(key=lambda r: int(r.get("start_ms") or 0))
        if not rows:
            raise _S.WBError("CONFLICT", "这个项目还没有可合并的章节")

        # 摊平成一个大 ranges：每条候选自己的多段子区间也要保住（去水切片就是
        # 多段的）。
        flat: list[dict[str, Any]] = []
        for row in rows:
            row_ranges = row.get("ranges") or [
                {"start_ms": int(row["start_ms"]), "end_ms": int(row["end_ms"])}
            ]
            for seg in row_ranges:
                flat.append({"start_ms": int(seg["start_ms"]), "end_ms": int(seg["end_ms"])})
        merged = dict(rows[0])
        merged["id"] = str(rows[0]["id"])
        merged["title"] = str(project.get("title") or "合并成片")
        merged["kind"] = "segment"
        merged["ranges"] = flat
        merged["merged_from"] = [str(row["id"]) for row in rows]
        merged["start_ms"] = min(int(s["start_ms"]) for s in flat)
        merged["end_ms"] = max(int(s["end_ms"]) for s in flat)
        return merged

    def _clip_whole_export_candidate(self, project_id: str) -> dict[str, Any]:
        """整片带章导出用的合成候选：单一区间 [0, 片长]，保留项目身份。

        不能复用 _clip_merged_candidate 的 `id = rows[0]["id"]`：那会把成片的
        身份记到第一章头上，HUD 缓存与章节元数据文件也会跟着串到第一章。
        """
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        all_segments = [
            row
            for row in self.repo.candidate_list(project_id)
            if str(row.get("kind") or "") == "segment"
        ]
        top_rows = [row for row in all_segments if not str(row.get("parent_id") or "").strip()]
        rows = top_rows or all_segments
        rows.sort(key=lambda r: int(r.get("start_ms") or 0))
        if not rows:
            raise _S.WBError(
                "CONFLICT",
                "这个项目还没有可用于整片带章导出的顶层章节",
                msg_code="err.CLIP_HUD_NO_CHAPTERS",
            )
        total_ms = 0
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        source_path = str((sources[0] if sources else {}).get("path") or "")
        if source_path:
            try:
                total_ms = int(getattr(self._ffmpeg.probe(source_path), "duration_ms", 0) or 0)
            except Exception:  # noqa: BLE001 - probe 失败退回章节末尾
                total_ms = 0
        if total_ms <= 0:
            total_ms = max(int(row.get("end_ms") or 0) for row in rows)
        if total_ms <= 0:
            raise _S.WBError("CONFLICT", "无法确定整片时长，暂不能整片导出")
        whole = dict(rows[0])
        whole.update(
            {
                "id": f"whole_{project_id}",
                "project_id": project_id,
                "title": str(project.get("title") or "整片带章"),
                "kind": "segment",
                "parent_id": "",
                "chapter_scope": "project",
                "ranges": [{"start_ms": 0, "end_ms": total_ms}],
                "merged_from": [str(row["id"]) for row in rows],
                "start_ms": 0,
                "end_ms": total_ms,
            }
        )
        return whole

    def clip_export_merged(
        self,
        project_id: str = "",
        candidate_ids: list[str] | None = None,
        mode: str = "precise",
        subtitle_mode: str = "none",
        aspect: str = "16x9",
        vertical_mode: str = "center",
        crop_x: float = 0.5,
        style_id: str = "",
        bgm: str = "",
        bgm_volume: float = -1,
        bgm_duck: bool | None = None,
        fade_ms: int = -1,
        hud_enabled: bool = False,
        hud_mode: str = "chapter_card",
        hud_style: str = "dark",
        hud_position: str = "top_left",
        hud_duration_sec: float = 5.0,
        loudnorm: bool = False,
        write_chapters: bool = False,
        strip_punctuation: bool = False,
        output_name: str = "",
        out_dir: str = "",
        whole_chapters: bool = False,
    ) -> dict[str, Any]:
        """把多个切片合并成**一条**成片导出（异步任务）。

        与 `clip.export.batch` 的分工：batch 是「N 条候选 → N 个文件」，这里是
        「N 条候选 → 1 个文件」。合并靠的是把每条的 ranges 摊平成一个大 ranges
        列表，交给已有的多段拼接路径——不新写一条拼接实现，接缝数学、软字幕
        重映射、focus 平移全部复用。
        """
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        if whole_chapters:
            merged = self._clip_whole_export_candidate(project_id)
        else:
            merged = self._clip_merged_candidate(project_id, candidate_ids)
        flat = merged["ranges"]
        # 合并成片天然是多段，fast 的 `-c copy` 做不了；计划层还会再挡一次，
        # 但这里先升级，用户不必为「勾了合并又选了 fast」跑一次报错。
        if len(flat) > 1 and mode == "fast":
            mode = "precise"

        payload = self._clip_export_plan(
            project_id,
            merged,
            mode=mode,
            subtitle_mode=subtitle_mode,
            aspect=aspect,
            vertical_mode=vertical_mode,
            crop_x=crop_x,
            style_id=style_id,
            bgm=bgm,
            bgm_volume=bgm_volume,
            bgm_duck=bgm_duck,
            fade_ms=fade_ms,
            hud_enabled=hud_enabled,
            hud_mode=hud_mode,
            hud_style=hud_style,
            hud_position=hud_position,
            hud_duration_sec=hud_duration_sec,
            loudnorm=loudnorm,
            write_chapters=write_chapters,
            strip_punctuation=strip_punctuation,
            output_name=output_name,
            out_dir=out_dir,
        )
        # merged_from 由 _clip_merged_candidate 算好，但 _clip_export_plan 不认
        # 这个键（它不是导出参数），所以在这里补进 payload——计划函数保持只管
        # ffmpeg 需要的字段，来源信息由调用方标注。
        payload["merged_from"] = list(merged.get("merged_from") or [])
        try:
            job = self.jobs.submit("clip.export", project_id, payload)
        except Exception:
            self._release_export_output(str(payload.get("output") or ""))
            raise
        return {"job": job, "merged_from": payload["merged_from"]}
