"""WorkbenchService handler mixin: clip_copy_cover."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any
    from video_workbench.app.jobs import JobContext


class ClipCopyCoverMixin:
    def _candidate_or_404(self, candidate_id: str) -> dict[str, Any]:
        candidate = self.repo.candidate_get(candidate_id)
        if not candidate:
            raise _S.WBError("NOT_FOUND", "找不到这个切片候选")
        return candidate

    def _candidate_segments(self, candidate: dict[str, Any]) -> list[dict[str, Any]]:
        """候选区间内的字幕。区间里一句都没有（切点落在空隙）时退回全片。

        文案只需要"这段在讲什么"，不需要逐字对齐，所以宁可用全片也不能空着。
        """
        project_id = str(candidate.get("project_id") or "")
        transcript = self.repo.transcript_get(project_id) or {}
        segments = list(transcript.get("segments") or [])
        start = int(candidate.get("start_ms") or 0)
        end = int(candidate.get("end_ms") or 0)
        ranges = _S.clip_ranges.normalize_ranges(candidate.get("ranges") or [])
        if len(ranges) > 1:
            inside = _S.clip_ranges.filter_segments_for_ranges(segments, ranges)
        else:
            inside = [
                seg
                for seg in segments
                if int(seg.get("end_ms") or 0) > start and int(seg.get("start_ms") or 0) < end
            ]
        return inside or segments

    def _source_file(self, project_id: str) -> str:
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        if not sources:
            raise _S.WBError("CONFLICT", "这个项目还没有源视频，封面抽不了帧")
        return str(sources[0]["path"])

    def _source_file_or_empty(self, project_id: str) -> str:
        """同一份读法，但没源视频时返回空串（流水线里用来判断"能不能往下走"）。"""
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        return str(sources[0]["path"]) if sources else ""

    def _clip_source_path(self, project_id: str) -> str:
        """项目的主源视频路径；没有源视频返回空串。

        只读场景（章节文本、卡片预览）不该因为「源视频还没导入」而报错——它们
        算的是时间轴，不需要解码画面。需要真源的地方自己再判空并报错。
        """
        for asset in self.repo.asset_list(project_id):
            if asset.get("kind") == "source":
                return str(asset.get("path") or "")
        return ""

    def _multirange_seam_ms(self, source: str, ranges: list[dict[str, Any]]) -> int:
        """多段导出实际可用的音频接缝长度；无音轨必须为 0，避免视频被多剪。"""
        if len(ranges) <= 1:
            return 0
        configured = max(0, int(self.cfg.clip.seam_crossfade_ms or 0))
        if configured <= 0:
            return 0
        has_audio = True
        try:
            probe = getattr(self._ffmpeg, "probe", None)
            if callable(probe):
                has_audio = bool(getattr(probe(source), "has_audio", True))
        except Exception:  # noqa: BLE001 - probe 不可用时按有音轨处理，保持旧口径
            has_audio = True
        if not has_audio:
            return 0
        min_subrange_ms = min(max(1, int(row["end_ms"]) - int(row["start_ms"])) for row in ranges)
        return max(0, min(configured, min_subrange_ms // 3))

    def clip_copy(self, candidate_id: str = "", regenerate: bool = False) -> dict[str, Any]:
        candidate = self._candidate_or_404(candidate_id)
        existing = dict(candidate.get("copy") or {})
        if existing.get("title") and not regenerate:
            # 已有文案就直接回：白烧一次请求换一个"差不多"的标题没有意义，
            # 要重写必须显式 regenerate（界面上就是"重新生成"按钮）。
            return {"candidate_id": candidate_id, "copy": existing, "reused": True}
        job = self.jobs.submit(
            "clip.copy",
            str(candidate.get("project_id") or ""),
            {"candidate_id": candidate_id, "regenerate": bool(regenerate)},
        )
        return {"candidate_id": candidate_id, "job": job, "reused": False}

    def _copy_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        candidate_id = str(payload.get("candidate_id") or "")
        candidate = self._candidate_or_404(candidate_id)
        project = self.repo.project_get(str(candidate.get("project_id") or "")) or {}
        segments = self._candidate_segments(candidate)
        client, model = self._clip_client()
        ctx.log("开始写文案")
        out = _S.copywriter.generate(
            candidate,
            segments,
            client=client,
            project_title=str(project.get("title") or ""),
            model=model,
            on_progress=ctx.log,
        )
        if ctx.should_cancel():
            ctx.check_cancel()
        old = dict(candidate.get("copy") or {})
        copy = dict(out["copy"])
        copy.update(
            {
                "source": out["source"],
                "model": out.get("model") or "",
                "notes": list(out.get("notes") or [])[:8],
                "edited": False,
            }
        )
        # 封面不动：重写文案不该把用户挑好的那一帧弄丢
        if old.get("cover"):
            copy["cover"] = old["cover"]
        else:
            got = self._grab_cover(candidate, log=ctx.log)
            if got:
                copy["cover"] = got
        self.repo.candidate_update(candidate_id, copy=copy)
        self.events.emit_now(
            "clip.updated",
            {
                "project_id": candidate.get("project_id"),
                "candidate_id": candidate_id,
                "reason": "copy",
            },
        )
        ctx.log(f"文案好了（{out['source']}）")
        return {
            "candidate_id": candidate_id,
            "copy": copy,
            "source": out["source"],
            "attempts": out.get("attempts") or 1,
        }

    def _grab_cover(
        self, candidate: dict[str, Any], *, at_ms: int | None = None, log: Any = None
    ) -> dict[str, Any]:
        """抽一张封面。失败只记一笔——没有封面不该让文案任务整体失败。"""
        try:
            project_id = str(candidate.get("project_id") or "")
            project = self.repo.project_get(project_id)
            if not project:
                return {}
            old_cover = (candidate.get("copy") or {}).get("cover")
            if (
                at_ms is None
                and isinstance(old_cover, dict)
                and str(old_cover.get("source") or "") in ("upload", "manual")
                and old_cover.get("path")
                and _S.Path(str(old_cover.get("path") or "")).is_file()
            ):
                return dict(old_cover)
            info = _S.cover_core.grab_frame(
                self._ffmpeg,
                self._source_file(project_id),
                candidate,
                project.get("root_dir") or "",
                at_ms=at_ms,
            )
            info["source"] = "frame"
            return info
        except _S.WBError as exc:
            if log:
                log(f"封面没抽出来：{exc.message}")
            return {}
        except Exception as exc:  # noqa: BLE001 - 抽帧/探测都可能抛
            if log:
                log(f"封面没抽出来：{type(exc).__name__}")
            return {}

    def clip_copy_save(
        self,
        candidate_id: str = "",
        title: str = "",
        description: str = "",
        tags: list[str] | None = None,
    ) -> dict[str, Any]:
        candidate = self._candidate_or_404(candidate_id)
        copy = dict(candidate.get("copy") or {})
        copy["title"] = _S.copywriter.cut(title, _S.copywriter.TITLE_MAX)
        copy["description"] = _S.copywriter.cut(description, _S.copywriter.DESC_MAX)
        copy["tags"] = _S.copywriter.normalize_tags(tags)
        copy["edited"] = True
        problems: list[str] = []
        if len(copy["title"]) < 4:
            problems.append("标题太短，发布前再写具体一点")
        if len(copy["tags"]) < _S.copywriter.TAGS_MIN:
            problems.append(f"标签只有 {len(copy['tags'])} 个，至少 {_S.copywriter.TAGS_MIN} 个")
        self.repo.candidate_update(candidate_id, copy=copy)
        self.events.emit_now(
            "clip.updated",
            {
                "project_id": candidate.get("project_id"),
                "candidate_id": candidate_id,
                "reason": "copy",
            },
        )
        return {"candidate_id": candidate_id, "copy": copy, "problems": problems}

    def clip_cover(self, candidate_id: str = "", at_ms: int = -1) -> dict[str, Any]:
        candidate = self._candidate_or_404(candidate_id)
        info = self._grab_cover(candidate, at_ms=None if at_ms < 0 else int(at_ms))
        if not info:
            raise _S.WBError("PROCESS_FAILED", "封面没抽出来，检查源视频是否还在")
        copy = dict(candidate.get("copy") or {})
        copy["cover"] = info
        self.repo.candidate_update(candidate_id, copy=copy)
        self.events.emit_now(
            "clip.updated",
            {
                "project_id": candidate.get("project_id"),
                "candidate_id": candidate_id,
                "reason": "cover",
            },
        )
        return {"candidate_id": candidate_id, "cover": info, "copy": copy}

    def clip_cover_frames(self, candidate_id: str = "", count: int = 4) -> dict[str, Any]:
        candidate = self._candidate_or_404(candidate_id)
        project = self.repo.project_get(str(candidate.get("project_id") or ""))
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        out = _S.cover_core.frames_for(
            self._ffmpeg,
            self._source_file(str(candidate.get("project_id") or "")),
            candidate,
            project.get("root_dir") or "",
            count=max(2, min(8, int(count or 4))),
        )
        if not out["frames"]:
            raise _S.WBError("PROCESS_FAILED", "一帧都没抽出来，检查源视频是否还在")
        keep_paths = [
            str(frame.get("path") or "")
            for frame in out["frames"]
            if isinstance(frame, dict) and frame.get("path")
        ]
        current_cover = (candidate.get("copy") or {}).get("cover")
        if isinstance(current_cover, dict) and current_cover.get("path"):
            keep_paths.append(str(current_cover["path"]))
        for stale in _S.cover_core.frames_to_cleanup(
            str(project.get("root_dir") or ""), keep_paths
        ):
            try:
                _S.Path(stale).unlink(missing_ok=True)
            except OSError:
                pass
        return {"candidate_id": candidate_id, **out}

    def clip_cover_upload(self, candidate_id: str = "", path: str = "") -> dict[str, Any]:
        candidate = self._candidate_or_404(candidate_id)
        project = self.repo.project_get(str(candidate.get("project_id") or ""))
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        dest = _S.cover_core.cover_path(project.get("root_dir") or "", candidate_id)
        _S.cover_core.copy_image(path, dest)
        info = {
            "path": str(dest),
            "at_ms": -1,
            "bytes": dest.stat().st_size,
            "source": "upload",
        }
        copy = dict(candidate.get("copy") or {})
        copy["cover"] = info
        self.repo.candidate_update(candidate_id, copy=copy)
        self.events.emit_now(
            "clip.updated",
            {
                "project_id": candidate.get("project_id"),
                "candidate_id": candidate_id,
                "reason": "cover",
            },
        )
        return {"candidate_id": candidate_id, "cover": info, "copy": copy}
