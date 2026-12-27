"""WorkbenchService handler mixin: clip_export_run."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from pathlib import Path
    from typing import Any
    from video_workbench.app.jobs import JobContext


class ClipExportRunMixin:
    def clip_export_batch(
        self,
        project_id: str = "",
        candidate_ids: list[str] | None = None,
        mode: str = "precise",
        subtitle_mode: str = "none",
        aspect: str = "16x9",
        vertical_mode: str = "center",
        crop_x: float = 0.5,
        style_id: str = "",
        skip_exported: bool = False,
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
        out_dir: str = "",
    ) -> dict[str, Any]:
        """多选切片一起导出：每条一个 ``clip.export`` 任务，共用同一个 ``batch_id``。

        并发靠 ``clip.export`` 的信号量（2），这里不排第二层队；一条失败不影响其他，
        界面按行重试。
        """
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        custom_dir_path = (
            self._resolve_manual_out_dir(out_dir) if str(out_dir or "").strip() else None
        )
        ids: list[str] = []
        for raw in candidate_ids or []:
            text = str(raw or "").strip()
            if text and text not in ids:
                ids.append(text)
        if not ids:
            raise _S.WBError("VALIDATION", "先勾几条切片再批量导出")

        done_sigs: set[tuple[str, ...]] = set()
        if skip_exported:
            try:
                exported = self.repo.job_list(limit=500, project_id=project_id)
            except _S.RepoClosed:
                raise _S.exit_conflict_error() from None
            for job in exported:
                if job.get("type") != "clip.export" or job.get("status") != "succeeded":
                    continue
                path = str((job.get("result") or {}).get("path") or "")
                if path and _S.Path(path).is_file():
                    done_sigs.add(self._export_signature(job))

        def _plan_for(
            candidate: dict[str, Any], batch_id_value: str = ""
        ) -> dict[str, Any]:
            return self._clip_export_plan(
                project_id,
                candidate,
                mode=mode,
                subtitle_mode=subtitle_mode,
                aspect=aspect,
                vertical_mode=vertical_mode,
                crop_x=crop_x,
                style_id=style_id,
                batch_id=batch_id_value,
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
                out_dir=out_dir,
            )

        picked: list[dict[str, Any]] = []
        skipped: list[dict[str, Any]] = []
        preview_plans: dict[str, dict[str, Any]] = {}
        for candidate_id in ids:
            candidate = self.repo.candidate_get(candidate_id)
            if not candidate:
                skipped.append({"candidate_id": candidate_id, "reason": "候选不存在"})
                continue
            if str(candidate["project_id"]) != project_id:
                skipped.append({"candidate_id": candidate_id, "reason": "候选不属于这个项目"})
                continue
            preview: dict[str, Any] | None = None
            if done_sigs:
                preview = _plan_for(candidate)
                sig = self._export_signature(preview)
                if sig in done_sigs:
                    self._release_export_output(str(preview.get("output") or ""))
                    skipped.append(
                        {"candidate_id": candidate_id, "reason": "这条已经导出过（同参数）"}
                    )
                    continue
            if preview is not None:
                preview_plans[str(candidate["id"])] = preview
            picked.append(candidate)
        if not picked:
            return {
                "batch_id": "",
                "jobs": [],
                "skipped": skipped,
                "submitted": 0,
                "estimate_bytes": 0,
            }

        target_dir = (
            custom_dir_path
            if custom_dir_path is not None
            else _S.Path(str(project["root_dir"])) / "export"
        )
        # 磁盘守卫（方案书 §6.9）：2 倍预估 + 2GB，不够就不开工（查实际目标目录所在盘）
        estimate = self._export_estimate(project_id, picked)
        need = estimate * 2 + 2 * 1024**3 if estimate else 2 * 1024**3
        _S.ensure_free_space(target_dir, need)

        payloads: list[dict[str, Any]] = []
        batch_id = _S.new_id("batch")
        for candidate in picked:
            cached_plan = preview_plans.pop(str(candidate["id"]), None)
            if cached_plan is not None:
                payloads.append({**cached_plan, "batch_id": batch_id})
            else:
                payloads.append(_plan_for(candidate, batch_id))
        try:
            jobs = self.jobs.submit_batch(
                "clip.export", project_id, payloads, batch_id=batch_id
            )
        except Exception:
            for item in payloads:
                self._release_export_output(str(item.get("output") or ""))
            raise
        return {
            "batch_id": batch_id,
            "jobs": [
                {
                    "candidate_id": str(job.get("payload", {}).get("candidate_id") or ""),
                    "job_id": job.get("id"),
                    "name": _S.Path(str(job.get("payload", {}).get("output") or "")).name,
                }
                for job in jobs
            ],
            "skipped": skipped,
            "submitted": len(jobs),
            "estimate_bytes": estimate,
        }

    def clip_exports(self, project_id: str = "") -> dict[str, Any]:
        """这个项目的导出队列：**任务状态** + 产出文件是否还在。

        队列状态只有任务知道（排队/导出中/完成/失败/取消），资产表只记得"哪条文件
        登记过"。两边合起来才是一行完整的「导出记录」：模式、切点偏移、时长都在
        任务结果里。
        """
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        assets = {
            str(a.get("path") or ""): a
            for a in self.repo.asset_list(project_id)
            if a.get("kind") == "export"
        }
        out = []
        try:
            export_jobs = self.repo.job_list(limit=200, project_id=project_id)
        except _S.RepoClosed:
            raise _S.exit_conflict_error() from None
        for job in export_jobs:
            if job.get("type") != "clip.export":
                continue
            result = job.get("result") or {}
            path = str(result.get("path") or "")
            asset = assets.get(path) or {}
            out.append(
                {
                    "job_id": job.get("id"),
                    "status": job.get("status"),
                    "candidate_id": str((job.get("payload") or {}).get("candidate_id") or ""),
                    "path": path,
                    "name": _S.Path(path).name if path else "",
                    "bytes": int(result.get("bytes") or asset.get("bytes") or 0),
                    "duration_ms": int(result.get("duration_ms") or 0),
                    "expected_ms": int(result.get("expected_ms") or 0),
                    "offset_ms": int(result.get("offset_ms") or 0),
                    "mode": str(result.get("mode") or ""),
                    "subtitle_mode": str(result.get("subtitle_mode") or ""),
                    # 竖屏标记：队列里要能分清 16:9 和 9:16，别把竖屏当成原画幅
                    "aspect": str(
                        result.get("aspect") or (job.get("payload") or {}).get("aspect") or "16x9"
                    ),
                    "vertical_mode": str(
                        result.get("vertical_mode")
                        or (job.get("payload") or {}).get("vertical_mode")
                        or ""
                    ),
                    "note": str(result.get("note") or ""),
                    "error": str(job.get("error_message") or ""),
                    # 批量导出的一组任务共用一个 batch_id：界面据此显示"这批 3 条 · 2 成功 / 1 失败"
                    "batch_id": str((job.get("payload") or {}).get("batch_id") or ""),
                    "exists": bool(path) and _S.Path(path).is_file(),
                    "created_at": job.get("created_at"),
                }
            )
        return {"exports": out}

    @staticmethod
    def _focus_window(
        focus: list[dict[str, Any]], cuts: list[int], start_ms: int, end_ms: int
    ) -> tuple[list[dict[str, Any]], list[int]]:
        """把全片 focus 轨迹裁到子段并平移到 0 起点；切点也一并平移。"""
        points: list[dict[str, Any]] = []
        before: dict[str, Any] | None = None
        for point in focus:
            try:
                at = int(point.get("t_ms") or 0)
            except (TypeError, ValueError):
                continue
            if at < start_ms:
                before = point
            elif at < end_ms:
                points.append({"t_ms": at - start_ms, "x": point.get("x")})
        if points and int(points[0].get("t_ms") or 0) > 0:
            anchor = before or points[0]
            points.insert(0, {"t_ms": 0, "x": anchor.get("x")})
        elif not points and before is not None:
            points.append({"t_ms": 0, "x": before.get("x")})
        shifted_cuts = [int(cut) - start_ms for cut in cuts if start_ms < int(cut) < end_ms]
        return points, shifted_cuts

    @staticmethod
    def _hud_overlay_events(payload: dict[str, Any]) -> list[Any]:
        """payload 里的 HUD 事件字典 → `hud_overlay.OverlayEvent`。

        导出计划阶段只写纯字典（payload 要能 JSON 落库），这里在 job 里还原成对象。
        图片路径在这一步已经存在——计划阶段就渲好了；文件不在了说明 cache 被清过，
        直接跳过那一张而不是让整条命令因为缺输入而失败。
        """
        rows = payload.get("hud_events") or []
        if not rows:
            return []
        from video_workbench.core import hud_overlay

        events: list[Any] = []
        for row in rows:
            path = str(row.get("image_path") or "")
            if not path or not _S.Path(path).is_file():
                continue
            fade_in_ms = (
                int(row["fade_in_ms"])
                if row.get("fade_in_ms") is not None
                else hud_overlay.HUD_FADE_MS
            )
            fade_out_ms = (
                int(row["fade_out_ms"])
                if row.get("fade_out_ms") is not None
                else hud_overlay.HUD_FADE_MS
            )
            events.append(
                hud_overlay.OverlayEvent(
                    image_path=path,
                    x=int(row.get("x") or 0),
                    y=int(row.get("y") or 0),
                    start_ms=int(row.get("start_ms") or 0),
                    end_ms=int(row.get("end_ms") or 0),
                    fade_in_ms=max(0, fade_in_ms),
                    fade_out_ms=max(0, fade_out_ms),
                    layer=str(row.get("layer") or "hud"),
                )
            )
        return events

    def _run_multirange_export(
        self,
        ctx: JobContext,
        payload: dict[str, Any],
        *,
        ranges: list[dict[str, Any]],
        source: str,
        output: str,
        aspect: str,
        vertical_mode: str,
        crop_x: float,
        subtitle_mode: str,
        seam_ms: int,
        focus: list[dict[str, Any]],
        focus_cuts: list[int],
        src_crop: dict[str, int] | None,
    ) -> int:
        """Step A 逐段规范化 + Step B 拼接，临时目录无论成败都清干净。"""
        tmp_dir = _S.Path(self.cfg.cache_root) / "tmp" / ctx.job_id
        tmp_dir.mkdir(parents=True, exist_ok=True)
        applied_seam = 0
        try:
            info = self._ffmpeg.probe(source)
            fps = float(info.fps or 0.0) or 30.0
            has_audio = bool(info.has_audio)
            applied_seam = seam_ms if (has_audio and seam_ms > 0 and len(ranges) > 1) else 0
            total = len(ranges)
            # Step A 开跑前先对 Step B 拼接命令做一次 0 秒前置熔断：
            # 若目标环境 Windows 命令行仍会超限（例如老旧 FFmpeg 既不支持 `-/filter_complex`
            # 也不支持 `-filter_complex_script`），立刻报错而不是白跑十几分钟切完所有子段再炸。
            if _S.os.name == "nt":
                from video_workbench.infra.ffmpeg import (
                    WIN_CMDLINE_SAFE_LIMIT,
                    detect_filter_complex_file_flag,
                    estimate_cmdline_length,
                )

                ffmpeg_bin = self._ffmpeg.ffmpeg or "ffmpeg"
                can_externalize = bool(detect_filter_complex_file_flag(ffmpeg_bin))
                probe_seg_paths = [str(tmp_dir / f"seg_{idx:02d}.mp4") for idx in range(total)]
                probe_seg_durs = [
                    max(1, int(row["end_ms"]) - int(row["start_ms"])) for row in ranges
                ]
                probe_args = _S.exporter.build_multirange_concat_args(
                    ffmpeg_bin,
                    seg_paths=probe_seg_paths,
                    seg_durations_ms=probe_seg_durs,
                    dest=output,
                    seam_crossfade_ms=applied_seam,
                    has_audio=has_audio,
                    subtitle=str(payload.get("subtitle") or ""),
                    subtitle_mode=subtitle_mode,
                    bgm=str(payload.get("bgm") or ""),
                    bgm_volume=float(payload.get("bgm_volume") or _S.audio_mix.BGM_VOLUME),
                    bgm_duck=bool(payload.get("bgm_duck", True)),
                    fade_ms=int(payload.get("fade_ms") or 0),
                    hud_events=self._hud_overlay_events(payload),
                    loudnorm=bool(payload.get("loudnorm")),
                    chapters_meta=str(payload.get("chapters_meta") or ""),
                    fps=fps,
                    encoder=self._encoder_name(),
                )
                est_len = estimate_cmdline_length(
                    probe_args, externalize_filter_complex=can_externalize
                )
                if est_len > WIN_CMDLINE_SAFE_LIMIT:
                    raise _S.WBError(
                        "VALIDATION",
                        f"拼接导出命令超出 Windows 长度上限（预估 {est_len} 字符），已提前终止以避免耗时白跑",
                        f"segments={total}, externalize={can_externalize}",
                    )
            segment_paths: list[str] = []
            segment_durations: list[int] = []
            for index, row in enumerate(ranges):
                ctx.check_cancel()
                seg_start = int(row["start_ms"])
                seg_end = int(row["end_ms"])
                span = max(1, seg_end - seg_start)
                seg_path = tmp_dir / f"seg_{index:02d}.mp4"
                seg_focus, seg_cuts = (
                    self._focus_window(focus, focus_cuts, seg_start, seg_end)
                    if vertical_mode == "follow"
                    else ([], [])
                )
                progress = _S._make_ffmpeg_progress(
                    ctx,
                    total_ms=span,
                    start=0.10 + 0.55 * index / total,
                    end=0.10 + 0.55 * (index + 1) / total,
                )

                def build_segment(
                    ffmpeg_bin: str,
                    active: str,
                    decode_threads: int,
                    encode_threads: int,
                    *,
                    _start: int = seg_start,
                    _end: int = seg_end,
                    _dest: Path = seg_path,
                    _focus: list[dict[str, Any]] = seg_focus,
                    _cuts: list[int] = seg_cuts,
                ) -> list[str]:
                    return _S.exporter.build_multirange_segment_args(
                        ffmpeg_bin,
                        src=source,
                        dest=str(_dest),
                        start_ms=_start,
                        end_ms=_end,
                        aspect=aspect,
                        vertical_mode=vertical_mode,
                        crop_x=crop_x,
                        focus=_focus,
                        src_crop=src_crop,
                        focus_cuts=_cuts,
                        fps=fps,
                        has_audio=has_audio,
                        encoder=active,
                        decode_threads=decode_threads,
                        encode_threads=encode_threads,
                    )

                self._ffmpeg._run_with_fallback(
                    build_segment,
                    output=seg_path,
                    encoder=self._encoder_name(),
                    timeout=_S.media_timeout(span / 1000.0),
                    on_log=ctx.log,
                    on_progress=progress,
                    **ctx.guard_kwargs(),
                )
                ctx.check_cancel()
                got = self._ffmpeg.probe(seg_path)
                segment_paths.append(str(seg_path))
                segment_durations.append(max(1, int(got.duration_ms or span)))
                ctx.progress(
                    0.10 + 0.55 * (index + 1) / total,
                    stage=f"第 {index + 1}/{total} 段",
                )

            expected = max(1, sum(segment_durations) - (total - 1) * applied_seam)
            ctx.log(f"拼接 {total} 段（接缝 {applied_seam} ms）")

            def build_concat(
                ffmpeg_bin: str,
                active: str,
                decode_threads: int,
                encode_threads: int,
            ) -> list[str]:
                return _S.exporter.build_multirange_concat_args(
                    ffmpeg_bin,
                    seg_paths=segment_paths,
                    seg_durations_ms=segment_durations,
                    dest=output,
                    seam_crossfade_ms=applied_seam,
                    has_audio=has_audio,
                    subtitle=str(payload.get("subtitle") or ""),
                    subtitle_mode=subtitle_mode,
                    bgm=str(payload.get("bgm") or ""),
                    bgm_volume=float(payload.get("bgm_volume") or _S.audio_mix.BGM_VOLUME),
                    bgm_duck=bool(payload.get("bgm_duck", True)),
                    fade_ms=int(payload.get("fade_ms") or 0),
                    hud_events=self._hud_overlay_events(payload),
                    loudnorm=bool(payload.get("loudnorm")),
                    chapters_meta=str(payload.get("chapters_meta") or ""),
                    fps=fps,
                    encoder=active,
                    decode_threads=decode_threads,
                    encode_threads=encode_threads,
                )

            self._ffmpeg._run_with_fallback(
                build_concat,
                output=_S.Path(output),
                encoder=self._encoder_name(),
                timeout=_S.media_timeout(expected / 1000.0),
                on_log=ctx.log,
                on_progress=_S._make_ffmpeg_progress(ctx, total_ms=expected, start=0.68, end=0.94),
                **ctx.guard_kwargs(),
            )
        finally:
            _S.shutil.rmtree(tmp_dir, ignore_errors=True)
        return applied_seam
