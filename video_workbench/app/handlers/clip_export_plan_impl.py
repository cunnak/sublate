"""WorkbenchService handler mixin: clip_export_plan_impl."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any


class ClipExportPlanImplMixin:
    def _clip_export_plan_impl(
        self,
        project_id: str,
        candidate: dict[str, Any],
        *,
        mode: str = "precise",
        subtitle_mode: str = "none",
        aspect: str = "16x9",
        vertical_mode: str = "center",
        crop_x: float = 0.5,
        style_id: str = "",
        batch_id: str = "",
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
        _reservation_sink: list[str] | None = None,
    ) -> dict[str, Any]:
        """一段切片的导出计划（= 一个 ``clip.export`` 任务的 payload）。

        单条导出与批量导出走同一份，避免"批量那个忘了校验某个模式"这类分叉——
        计划错了，两个入口一起错，测试也只测一处。
        """
        if mode not in _S.exporter.EXPORT_MODES:
            raise _S.WBError("VALIDATION", "导出模式只能是 precise / fast")
        if subtitle_mode not in _S.exporter.SUBTITLE_MODES:
            raise _S.WBError("VALIDATION", "字幕处理只能是 none / hard / soft")
        try:
            # 用户写 9:16、界面写 9x16，两种都得认；往下只走规范值，
            # 文件名、数据库、ffmpeg 分支才不会再出现两套写法。
            aspect = _S.exporter.normalize_aspect(aspect)
        except ValueError as exc:
            raise _S.WBError("VALIDATION", str(exc)) from exc
        if vertical_mode not in _S.reframe.VERTICAL_MODES:
            raise _S.WBError("VALIDATION", "竖屏模式只能是 center / blur / follow")
        ranges = _S.clip_ranges.normalize_ranges(
            candidate.get("ranges")
            or [
                {
                    "start_ms": int(candidate["start_ms"]),
                    "end_ms": int(candidate["end_ms"]),
                }
            ]
        )
        if not ranges:
            raise _S.WBError("VALIDATION", "候选没有有效的导出区间")
        multi_range = len(ranges) > 1
        # ---- Q8 前置校验
        #
        # HUD 要叠滤镜、loudnorm 要重采样、章节要重封装容器——三样都不是 `-c copy`
        # 能做的。这里**静默升级到 precise** 而不是报错：用户勾了「加章节卡」却因为
        # 忘了改模式而被拒，是纯粹的坏体验；而 fast 模式的语义本来就是「能快就快」，
        # 快不了就老实重编码。
        if hud_enabled or loudnorm or write_chapters or subtitle_mode == "hard":
            mode = "precise"
        if hud_enabled:
            from video_workbench.core import hud_overlay

            if hud_mode not in hud_overlay.HUD_MODES:
                raise _S.WBError("VALIDATION", "章节卡模式只能是 " + " / ".join(hud_overlay.HUD_MODES))
            if hud_style not in hud_overlay.HUD_STYLES:
                raise _S.WBError(
                    "VALIDATION", "章节卡样式只能是 " + " / ".join(hud_overlay.HUD_STYLES)
                )
            if hud_position not in hud_overlay.HUD_POSITIONS:
                raise _S.WBError(
                    "VALIDATION", "章节卡位置只能是 " + " / ".join(hud_overlay.HUD_POSITIONS)
                )
        # 章节卡只能挂在**章节**上：高光/自定义主题没有章节语义，硬给它们
        # 生成卡片只会得到一张写着标题的空白片头。
        if hud_enabled and str(candidate.get("kind")) != "segment":
            raise _S.WBError(
                "VALIDATION",
                "只有章节（segment）能加章节卡，高光和自定义主题没有章节结构",
                msg_code="err.CLIP_HUD_KIND_UNSUPPORTED",
            )
        if multi_range and mode == "fast":
            raise _S.WBError("VALIDATION", "多段拼接导出仅支持精确重编码模式")
        planned = self._clip_export_inputs(
            project_id,
            candidate,
            mode=mode,
            subtitle_mode=subtitle_mode,
            aspect=aspect,
            vertical_mode=vertical_mode,
            output_name=output_name,
            out_dir=out_dir,
        )
        if _reservation_sink is not None:
            _reservation_sink.append(str(planned.get("output") or ""))
        if self._ffmpeg.ffmpeg is None:
            raise _S.WBError(
                "DEPENDENCY_MISSING", "缺少 ffmpeg，导出需要它", msg_code="err.FFMPEG_REQUIRED"
            )

        # P6-03：BGM 必须是真文件；路径不存在直接报错，不要等 ffmpeg 跑到一半才炸
        audio_path = str(bgm or "").strip()
        if audio_path:
            candidate_path = _S.Path(audio_path).expanduser()
            if not candidate_path.is_file():
                raise _S.WBError("NOT_FOUND", "找不到这个背景音乐文件", audio_path)
            audio_path = str(candidate_path.resolve())
        effective_ms = max(1, _S.clip_ranges.effective_duration_ms(ranges))
        ranges_hash = _S.clip_ranges.ranges_hash(ranges)
        seam_crossfade_ms = self._multirange_seam_ms(str(planned["source"]), ranges)

        # 有效样式只解析一次：硬字幕用它现生成 ASS，payload 里存快照 + 指纹。
        # 快照是「这个任务按哪一版样式烧的」的唯一凭据——之后再改样式，
        # 这一版成片不受影响。
        if subtitle_mode != "none":
            style_snapshot, style_digest = self._style_digest(project_id, style_id)
        else:
            style_snapshot, style_digest = {}, ""
        subtitle = ""
        if subtitle_mode != "none":
            subs = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "subtitle"]
            if subtitle_mode == "hard":
                # 硬烧一律**现生成 ASS**：样式（字号/描边/位置）要跟着设置走，
                # 拿上次导出的 subtitle.ass 凑数会烧出旧样式；而且 libass 读不了
                # srt/vtt——直接喂 ass= 报 "Could not create a libass track"。
                # 没有转录但有字幕文件的（导入视频 + 外部 srt）退化成原始文件，
                # 由 ffmpeg 的 subtitles= 滤镜处理。
                try:
                    subtitle = self._clip_style_ass(
                        project_id,
                        style_id,
                        height=1920 if aspect == "9x16" else 0,
                        # 竖屏成片是 1080×1920：宽度必须一起给，否则折行按 16:9
                        # 反推出的 3413 算，字幕在竖屏上根本不会折。
                        width=_S.reframe.WIDTH if aspect == "9x16" else 0,
                        start_ms=int(candidate["start_ms"]),
                        end_ms=int(candidate["end_ms"]),
                        ranges=ranges if multi_range else None,
                        crossfade_ms=seam_crossfade_ms,
                        strip_punctuation=bool(strip_punctuation),
                        candidate_id=str(candidate.get("id") or ""),
                    )
                except _S.WBError:
                    if multi_range:
                        raise
                    picks = [
                        a for a in subs if str(a.get("path", "")).lower().endswith((".ass", ".ssa"))
                    ] or subs
                    subtitle = str(picks[0]["path"]) if picks else ""
                if not subtitle:
                    raise _S.WBError("CONFLICT", "这个项目还没有字幕，先转录或导出字幕再烧录")
            elif multi_range:
                # 多段软字幕必须基于转录句按累计拼接时长重映射，不能直接拿源片全片 SRT
                items = _S.clip_ranges.remap_segments_for_ranges(
                    _S.subtitles.normalize(
                        list((self.repo.transcript_get(project_id) or {}).get("segments") or [])
                    ),
                    ranges,
                    crossfade_ms=seam_crossfade_ms,
                )
                if not items:
                    raise _S.WBError("CONFLICT", "多段切片范围内没有字幕，先转录或去掉软字幕")
                if strip_punctuation:
                    items = [
                        {
                            **seg,
                            "text": _S.subtitles.strip_trailing_punctuation(
                                str(seg.get("text") or "")
                            ),
                        }
                        for seg in items
                    ]
                punct_tag = ".nopunct" if strip_punctuation else ""
                cand_token = (
                    _S.re.sub(r"[^A-Za-z0-9_.-]+", "_", str(candidate.get("id") or "")).strip("._")[
                        :80
                    ]
                    or "nocand"
                )
                project = self.repo.project_get(project_id) or {}
                target = (
                    _S.Path(str(project.get("root_dir") or ""))
                    / "export"
                    / (
                        f"subtitle.soft.{cand_token}.{ranges_hash}_{seam_crossfade_ms}ms{punct_tag}.srt"
                    )
                )
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(_S.format_srt(items), encoding="utf-8")
                subtitle = str(target)
            else:
                # 软字幕优先 SRT（mov_text 不认 ASS 样式）
                picks = [a for a in subs if str(a.get("path", "")).lower().endswith(".srt")]
                picks = picks or subs
                if picks and not strip_punctuation:
                    subtitle = str(picks[0]["path"])
                else:
                    # 和硬字幕一样，能从转录正文现写一份。导入视频 + 自己补转录的
                    # 项目磁盘上从来没有 srt，这里再要用户"先导出字幕"就多余了。
                    # 单段软字幕由 exporter.build_args 统一加 -itsoffset {-start/1000}，
                    # 这里必须保持源视频时间轴（仅过滤与 [start_ms, end_ms] 有交集的段并夹紧，
                    # 不减 start_ms），避免被双重前移导致软字幕全部消失。
                    win_start = int(candidate["start_ms"])
                    win_end = int(candidate["end_ms"])
                    raw_items = _S.subtitles.normalize(
                        list((self.repo.transcript_get(project_id) or {}).get("segments") or [])
                    )
                    items = []
                    for seg in raw_items:
                        seg_s = int(seg["start_ms"])
                        seg_e = int(seg["end_ms"])
                        if seg_e <= win_start or seg_s >= win_end:
                            continue
                        clamped_s = max(seg_s, win_start)
                        clamped_e = min(seg_e, win_end)
                        if clamped_e <= clamped_s:
                            continue
                        items.append({**seg, "start_ms": clamped_s, "end_ms": clamped_e})
                    if not items:
                        if picks:
                            subtitle = str(picks[0]["path"])
                        else:
                            raise _S.WBError(
                                "CONFLICT", "这个项目还没有字幕，先转录或导出字幕再挂软字幕"
                            )
                    else:
                        if strip_punctuation:
                            items = [
                                {
                                    **seg,
                                    "text": _S.subtitles.strip_trailing_punctuation(
                                        str(seg.get("text") or "")
                                    ),
                                }
                                for seg in items
                            ]
                        punct_tag = ".nopunct" if strip_punctuation else ""
                        cand_token = (
                            _S.re.sub(r"[^A-Za-z0-9_.-]+", "_", str(candidate.get("id") or "")).strip(
                                "._"
                            )[:80]
                            or "nocand"
                        )
                        project = self.repo.project_get(project_id) or {}
                        target = (
                            _S.Path(str(project.get("root_dir") or ""))
                            / "export"
                            / (
                                f"subtitle.{cand_token}@{int(candidate['start_ms'])}ms-"
                                f"{int(candidate['end_ms'])}ms{punct_tag}.srt"
                            )
                        )
                        target.parent.mkdir(parents=True, exist_ok=True)
                        target.write_text(_S.format_srt(items), encoding="utf-8")
                        subtitle = str(target)

        # ---- Q8：章节卡 + 章节元数据
        #
        # 卡片的**图片在这一步就渲好**，不进 job：渲染是纯 CPU、几百毫秒，放在
        # 计划阶段能立刻把「素材不足/字体缺失」这类错误变成同步报错；而且 PNG 落
        # 在 cache 目录里，job 重试时不必重画（重画会得到不同字节，diff 无意义）。
        hud_events: list[dict[str, Any]] = []
        chapters_meta = ""
        chapter_rows: list[dict[str, Any]] = []
        if hud_enabled or write_chapters:
            chapter_rows = self._clip_chapter_slots(
                project_id,
                candidate,
                ranges=ranges,
                crossfade_ms=seam_crossfade_ms,
                prefer_children=True,
            )
        if hud_enabled:
            if not chapter_rows:
                raise _S.WBError(
                    "CONFLICT",
                    "这一节下面还没有分节，加不了章节卡；先跑分章或手动拆节",
                    msg_code="err.CLIP_HUD_NO_CHAPTERS",
                )
            # aspect 与 source 必须传进去：卡片是按成片画幅渲染的，漏传 aspect
            # 会让 9:16 用 1920×1080 的尺寸和坐标（卡片小一半、位置全错）；
            # 漏传 source 会让 1280×720 的源片按 1920 算 top_right 的 x，卡片飞出画面。
            hud_events = self._clip_hud_events(
                project_id,
                candidate,
                ranges=ranges,
                crossfade_ms=seam_crossfade_ms,
                hud_mode=hud_mode,
                hud_style=hud_style,
                hud_position=hud_position,
                duration_sec=hud_duration_sec,
                aspect=aspect,
                source=str(planned["source"]),
            )
        if write_chapters:
            chapters_meta = self._clip_chapters_meta(
                project_id,
                str(candidate["id"]),
                chapter_rows,
                total_ms=effective_ms,
            )

        payload = {
            "project_id": project_id,
            "candidate_id": str(candidate["id"]),
            "source": planned["source"],
            "output": planned["output"],
            "start_ms": int(candidate["start_ms"]),
            "end_ms": int(candidate["end_ms"]),
            "ranges": [
                {"start_ms": int(row["start_ms"]), "end_ms": int(row["end_ms"])} for row in ranges
            ],
            "ranges_hash": ranges_hash,
            "effective_ms": effective_ms,
            "seam_crossfade_ms": seam_crossfade_ms,
            "mode": mode,
            "subtitle": subtitle,
            "subtitle_mode": subtitle_mode,
            "aspect": aspect,
            "vertical_mode": vertical_mode,
            "crop_x": _S.reframe.clamp_x(crop_x),
            "style_id": style_id,
            "style_snapshot": style_snapshot,
            "style_hash": style_digest,
            "bgm": audio_path,
            "bgm_volume": _S.audio_mix.clamp_volume(
                bgm_volume if bgm_volume >= 0 else self.cfg.clip.bgm_volume
            ),
            "bgm_duck": bool(self.cfg.clip.bgm_duck if bgm_duck is None else bgm_duck),
            "fade_ms": _S.audio_mix.clamp_fade_ms(
                effective_ms, fade_ms if fade_ms >= 0 else self.cfg.clip.fade_ms
            ),
            "hud_events": hud_events,
            "hud_mode": hud_mode if hud_enabled else "",
            "hud_duration_sec": float(hud_duration_sec or 5.0),
            "hud_style": hud_style,
            "hud_position": hud_position,
            "loudnorm": bool(loudnorm),
            "chapters_meta": chapters_meta,
            "chapter_rows": chapter_rows,
            "strip_punctuation": bool(strip_punctuation),
            "output_name": str(output_name or "").strip(),
            "out_dir": str(planned.get("custom_out_dir") or ""),
        }
        if batch_id:
            payload["batch_id"] = batch_id
        return payload

    @staticmethod
    def _export_signature(job: dict[str, Any]) -> tuple[str, ...]:
        """判断"这条候选已经用同样的参数导过了"要看的字段（唯一 owner）。

        接受任务行 {"payload": ...} 或直接传 payload dict。所有参与 skip_exported
        的调用方必须经这里计算，不另拼手算元组。
        """
        raw = job if isinstance(job, dict) else {}
        body = raw.get("payload") if isinstance(raw.get("payload"), dict) else raw
        hud_mode = str(body.get("hud_mode") or "")
        mode = str(body.get("mode") or "precise")
        if hud_mode or bool(body.get("loudnorm")) or bool(body.get("chapters_meta")):
            mode = "precise"
        raw_aspect = str(body.get("aspect") or "16x9")
        try:
            aspect = str(_S.exporter.normalize_aspect(raw_aspect))
        except (ValueError, _S.WBError):
            aspect = raw_aspect
        try:
            hud_duration = round(float(body.get("hud_duration_sec") or 5.0), 3)
        except (TypeError, ValueError):
            hud_duration = 5.0
        return (
            str(body.get("candidate_id") or ""),
            mode,
            str(body.get("subtitle_mode") or ""),
            aspect,
            str(body.get("vertical_mode") or ""),
            str(body.get("bgm") or ""),
            str(int(body.get("fade_ms") or 0)),
            str(body.get("style_hash") or ""),
            str(body.get("ranges_hash") or ""),
            str(int(body.get("seam_crossfade_ms") or 0)),
            hud_mode,
            str(body.get("hud_style") or ""),
            str(body.get("hud_position") or ""),
            str(bool(body.get("loudnorm"))),
            str(bool(body.get("chapters_meta"))),
            str(bool(body.get("strip_punctuation"))),
            str(body.get("out_dir") or ""),
            str(round(_S.reframe.clamp_x(body.get("crop_x")), 4)),
            str(round(float(_S.audio_mix.clamp_volume(body.get("bgm_volume"))), 4)),
            str(bool(body.get("bgm_duck"))),
            str(hud_duration),
        )

    def _export_estimate(self, project_id: str, candidates: list[dict[str, Any]]) -> int:
        """粗估这批导出要写多少字节：源文件大小 × 时长占比 × 1.2。

        估不准是常态（crf 模式体积取决于画面复杂度），宁可略高——磁盘守卫是**拒绝**
        而不是警告，估低了会在导出中途写满盘，那才是真事故。
        """
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        if not sources:
            return 0
        source = sources[0]
        size = int(source.get("bytes") or 0)
        try:
            total = int(self._ffmpeg.probe(str(source.get("path"))).duration_ms or 0)
        except _S.WBError:
            total = 0
        if size <= 0 or total <= 0:
            return 0
        spans = []
        for candidate in candidates:
            ranges = _S.clip_ranges.normalize_ranges(
                candidate.get("ranges")
                or [
                    {
                        "start_ms": int(candidate.get("start_ms") or 0),
                        "end_ms": int(candidate.get("end_ms") or 0),
                    }
                ]
            )
            spans.append(_S.clip_ranges.effective_duration_ms(ranges))
        span = sum(spans)
        return int(size * span / total * 1.2) + 1_000_000
