"""WorkbenchService handler mixin: clip_export_plan."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from pathlib import Path
    from typing import Any


class ClipExportPlanMixin:
    def _clip_export_inputs(
        self,
        project_id: str,
        candidate: dict[str, Any],
        *,
        mode: str = "precise",
        subtitle_mode: str = "none",
        aspect: str = "16x9",
        vertical_mode: str = "",
        output_name: str = "",
        out_dir: str = "",
        reserve: bool = True,
    ) -> dict[str, Any]:
        """导出一段要准备的东西：源文件、字幕、输出路径、文件名。"""
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        if not sources:
            raise _S.WBError("CONFLICT", "这个项目还没有源视频，先下载或导入再导出")
        root = _S.Path(str(project["root_dir"]))
        custom_out_dir = ""
        if str(out_dir or "").strip():
            target_dir = self._resolve_manual_out_dir(out_dir)
            custom_out_dir = _S.os.path.normcase(str(target_dir))
        else:
            target_dir = root / "export"
            target_dir.mkdir(parents=True, exist_ok=True)
        suffix = _S.exporter.mode_suffix(mode, subtitle_mode)
        if aspect == "9x16":
            # 竖屏要看得出是哪种出法：居中/模糊/跟随三选一，事后从文件名能认出来
            suffix += "-" + (vertical_mode or "center")
        try:
            name = _S.exporter.clip_filename(
                project_title=project.get("title"),
                candidate_title=candidate.get("title"),
                start_ms=int(candidate["start_ms"]),
                end_ms=int(candidate["end_ms"]),
                aspect=aspect,
                suffix=suffix,
                output_name=output_name,
                out_dir=target_dir,
            )
        except ValueError as exc:
            raise _S.WBError("VALIDATION", str(exc)) from exc
        # 同参数再导一次不覆盖：文件名已经带上模式，重名就加 " (2)"
        return {
            "project": project,
            "source": str(sources[0]["path"]),
            "output": str(
                self._reserve_export_output(target_dir, name)
                if reserve
                else _S.unique_path(target_dir / name)
            ),
            "dir": str(target_dir),
            "custom_out_dir": custom_out_dir,
        }

    @staticmethod
    def _export_path_key(path: str) -> str:
        return _S.os.path.normcase(_S.os.path.abspath(str(path or "")))

    def _reserve_export_output(self, target_dir: Path, name: str) -> Path:
        """进程内预留导出目标路径：即使文件尚未落盘，并发任务也不会撞同一 output。"""
        base = _S.unique_path(target_dir / name)
        chosen = base
        index = 2
        with self._export_output_lock:
            while self._export_path_key(str(chosen)) in self._export_reserved_outputs:
                chosen = base.with_name(f"{base.stem} ({index}){base.suffix}")
                index += 1
            self._export_reserved_outputs.add(self._export_path_key(str(chosen)))
        return chosen

    def _release_export_output(self, output: str) -> None:
        if not str(output or "").strip():
            return
        with self._export_output_lock:
            self._export_reserved_outputs.discard(self._export_path_key(output))

    def _on_job_finished_release_outputs(self, _job_id: str, job: dict[str, Any]) -> None:
        if str((job or {}).get("type") or "") != "clip.export":
            return
        payload = (job or {}).get("payload")
        if isinstance(payload, dict):
            self._release_export_output(str(payload.get("output") or ""))

    def _clip_style_ass(
        self,
        project_id: str,
        style_id: str,
        *,
        height: int = 0,
        start_ms: int = 0,
        end_ms: int = 0,
        ranges: list[dict[str, Any]] | None = None,
        crossfade_ms: int = 0,
        width: int = 0,
        strip_punctuation: bool = False,
        candidate_id: str = "",
    ) -> str:
        """按指定样式把当前字幕重写成一份 ASS，返回路径。

        高度按导出目标给（竖屏 1920、横屏跟源）；探不到就按 720 基准走——
        字号缩放错了只是大小不合适，比"没有字幕"好得多。

        `width` 是**成片真实宽度**，竖屏必须给（1080）。不给的话 PlayResX 会按
        16:9 参考画幅从高度反推成 3413，折行按这个假宽度算就折得太晚，字幕照样
        横向溢出画面——竖屏的字幕宽度问题在折行上线后才会暴露成「没折」。

        `start_ms/end_ms` 是**切片在源视频里的窗口**。烧字幕时 `-ss` 只作用于视频
        输入，成片时间轴从 0 开始；ASS 里还写着源时间（比如 3000 秒），libass 一条
        都匹配不上——任务显示"烧字幕"成功，画面上却一行字都没有。所以切片段要裁出
        窗口并平移回 0，文件名带起点，不同切片互不覆盖。
        """
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        row = self.repo.transcript_get(project_id) or {}
        items = _S.subtitles.normalize(row.get("segments") or [])
        if not items:
            raise _S.WBError("CONFLICT", "这个项目还没有字幕，先转录再导出")
        want = int(height or 0)
        if want <= 0:
            sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
            if sources:
                try:
                    want = int(self._ffmpeg.probe(str(sources[0]["path"])).height or 0)
                except _S.WBError:
                    want = 0
            want = want or _S.styles_core.REF_HEIGHT["landscape"]
        shift_ms = int(start_ms or 0)
        norm_ranges = _S.clip_ranges.normalize_ranges(ranges or [])
        multi_range = len(norm_ranges) > 1
        if multi_range:
            items = _S.clip_ranges.remap_segments_for_ranges(
                items, norm_ranges, crossfade_ms=int(crossfade_ms or 0)
            )
            if not items:
                raise _S.WBError("CONFLICT", "多段切片范围内没有字幕，换切点或去掉烧字幕")
        elif shift_ms > 0:
            items = _S.subtitles.window(items, shift_ms, int(end_ms or 0))
            if not items:
                raise _S.WBError("CONFLICT", "这个切片的时间窗内没有字幕，换切点或去掉烧字幕")
        # 与整片导出同一个入口：显式 style_id > 项目覆盖 > 全局 > 内置
        style, _scope = self.effective_style(project_id=project_id, style_id=style_id)
        style, _warnings = _S.styles_core.validate(style)
        # 横竖画幅错配时对齐参考方向，避免横屏预设导 9:16 被放大 1.78× 爆框。
        adapted = _S.styles_core.adapt_style_for_canvas(style, width=width, height=want)
        vlayout = _S.clip_refine.read_visual_layout(str(project.get("root_dir") or ""))
        layout_fresh = False
        if vlayout:
            sources = [
                a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"
            ]
            fingerprint = None
            if sources:
                try:
                    fingerprint = _S.clip_refine._source_fingerprint(str(sources[0]["path"]))
                except OSError:
                    fingerprint = None
            stored_fp = vlayout.get("source_fingerprint")
            layout_fresh = (
                True
                if stored_fp is None
                else bool(fingerprint and stored_fp == fingerprint)
            )
        if (
            vlayout
            and layout_fresh
            and vlayout.get("has_bottom_hardsub") is True
            and isinstance(vlayout.get("safe_subtitle_margin_v"), int)
        ):
            safe_v = int(vlayout["safe_subtitle_margin_v"])
            adapted = _S.copy.deepcopy(adapted)
            for face_key in ("primary", "secondary"):
                face = adapted.get(face_key)
                if isinstance(face, dict) and int(face.get("alignment") or 2) in (1, 2, 3):
                    if int(face.get("margin_v") or 0) < safe_v:
                        face["margin_v"] = safe_v
            rnd_cfg = adapted.get("rounded")
            if isinstance(rnd_cfg, dict) and int(rnd_cfg.get("margin_bottom") or 0) < safe_v:
                rnd_cfg["margin_bottom"] = safe_v
        body = _S.subtitles.format_ass(
            items,
            style=_S.fonts_mod.resolve_style_fonts(adapted),
            height=want,
            width=width,
            strip_punctuation=bool(strip_punctuation),
        )
        # 文件名同时携带样式、候选、窗口、画幅与去标点标记，避免同起点或跨画幅互盖。
        punct_tag = ".nopunct" if strip_punctuation else ""
        safe_style = _S.re.sub(r"[^A-Za-z0-9_.-]+", "_", str(style.get("id") or style_id or "default"))
        cand_token = (
            _S.re.sub(r"[^A-Za-z0-9_.-]+", "_", str(candidate_id or "")).strip("._")[:80] or "nocand"
        )
        canvas_width = int(width or round(want * 16 / 9))
        if multi_range:
            range_token = f"{_S.clip_ranges.ranges_hash(norm_ranges)}_{int(crossfade_ms or 0)}ms"
        else:
            range_token = f"{int(start_ms or 0)}-{int(end_ms or 0)}"
        shift_tag = f"@{shift_ms}ms" if shift_ms else ""
        name = (
            f"subtitle.{safe_style}.{cand_token}.{range_token}."
            f"{canvas_width}x{want}{shift_tag}{punct_tag}.ass"
        )
        target = _S.Path(str(project["root_dir"])) / "export" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(body, encoding="utf-8")
        return str(target)

    def clip_export(
        self,
        project_id: str = "",
        candidate_id: str = "",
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
    ) -> dict[str, Any]:
        candidate = self.repo.candidate_get(candidate_id)
        if not candidate:
            raise _S.WBError("NOT_FOUND", "找不到这个候选", msg_code="err.CLIP_CANDIDATE_NOT_FOUND")
        if project_id and str(candidate["project_id"]) != project_id:
            raise _S.WBError(
                "VALIDATION", "候选不属于这个项目", msg_code="err.CLIP_CANDIDATE_MISMATCH"
            )
        payload = self._clip_export_plan(
            str(candidate["project_id"]),
            candidate,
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
        try:
            job = self.jobs.submit("clip.export", str(candidate["project_id"]), payload)
        except Exception:
            self._release_export_output(str(payload.get("output") or ""))
            raise
        return {"job": job}

    def _clip_export_plan(
        self, project_id: str, candidate: dict[str, Any], **kwargs: Any
    ) -> dict[str, Any]:
        """带路径预留回收的导出计划入口：规划失败释放已预留但未提交的 output。"""
        reserved_paths: list[str] = []
        try:
            return self._clip_export_plan_impl(
                project_id, candidate, _reservation_sink=reserved_paths, **kwargs
            )
        except Exception:
            for output in reserved_paths:
                self._release_export_output(output)
            raise
