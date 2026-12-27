"""WorkbenchService handler mixin: clip_nle."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from pathlib import Path
    from typing import Any
    from video_workbench.app.jobs import JobContext


class ClipNleMixin:
    def nle_info(self) -> dict[str, Any]:
        """五个 NLE 通道各是什么、本机有没有对应的软件。只读探测，不启动它们。

        能力字段（tier / compat_status / compat_code / capabilities）的唯一真源是
        nle.CHANNEL_CAPABILITIES；这里只负责把本机探测结果映射成 note 与 note_code，
        不另写一份通道能力表。
        """
        raw_apps = _S.nle.detect_apps() or {}

        def _app(key: str) -> dict[str, Any]:
            item = raw_apps.get(key) or {}
            if not isinstance(item, dict):
                item = {}
            root = str(item.get("root") or "")
            return {
                "found": bool(item.get("found")),
                "root": _S.Path(root).name if root else "",
            }

        jianying_raw = raw_apps.get("jianying") or {}
        if not isinstance(jianying_raw, dict):
            jianying_raw = {}
        jianying = _app("jianying")
        jianying["edition"] = str(jianying_raw.get("edition") or "")
        jianying["version"] = str(jianying_raw.get("version") or "")
        apps = {
            "jianying": jianying,
            "resolve": _app("resolve"),
            "premiere": _app("premiere"),
        }
        capcut = apps["jianying"]["edition"] == "capcut"
        notes = {
            "fcpxml": (
                "已检测到达芬奇，可导入 .fcpxml 工程"
                if apps["resolve"]["found"]
                else "FCPXML 是专业剪辑通用工程格式，可导入达芬奇 / Premiere"
            ),
            "otio": (
                "已检测到达芬奇，用「文件 → 导入 → 时间线」打开 .otio"
                if apps["resolve"]["found"]
                else "没检测到达芬奇；.otio 是标准 OpenTimelineIO，别的剪辑软件也能读"
            ),
            "premiere_xml": (
                "已检测到 Premiere，可导入 .xml 工程"
                if apps["premiere"]["found"]
                else "Premiere XML 可导入 Premiere Pro 或兼容的剪辑软件"
            ),
            "bundle": "素材 + 字幕 + 文案 + 说明，手动拖进任何剪辑软件",
            "jianying": (
                (
                    "已检测到 CapCut 草稿箱，可以直接放进去"
                    if capcut
                    else "已检测到剪映草稿箱，可以直接放进去"
                )
                if apps["jianying"]["found"]
                else (
                    "没检测到 CapCut 草稿箱，草稿会写到项目的 export/jianying 下"
                    if capcut
                    else "没检测到剪映草稿箱，草稿会写到项目的 export/jianying 下"
                )
            ),
        }
        note_codes = {
            "fcpxml": (
                "nle.fcpxml.detected" if apps["resolve"]["found"] else "nle.fcpxml.fallback"
            ),
            "otio": "nle.otio.detected" if apps["resolve"]["found"] else "nle.otio.fallback",
            "premiere_xml": (
                "nle.premiere_xml.detected"
                if apps["premiere"]["found"]
                else "nle.premiere_xml.fallback"
            ),
            "bundle": "nle.bundle.note",
            "jianying": (
                ("nle.capcut.detected" if apps["jianying"]["found"] else "nle.capcut.fallback")
                if capcut
                else (
                    "nle.jianying.detected"
                    if apps["jianying"]["found"]
                    else "nle.jianying.fallback"
                )
            ),
        }
        channels = []
        for key in _S.nle.CHANNELS:
            caps = _S.nle.CHANNEL_CAPABILITIES[key]
            channels.append(
                {
                    "key": key,
                    "label": _S.nle.CHANNEL_LABELS[key],
                    "note": notes[key],
                    "ready": True,
                    "tier": caps["tier"],
                    "compat_status": caps["compat_status"],
                    "compat_code": caps["compat_code"],
                    "note_code": note_codes[key],
                    "note_params": (
                        {
                            "edition": apps["jianying"]["edition"],
                            "version": apps["jianying"]["version"],
                        }
                        if key == "jianying"
                        else {}
                    ),
                    "capabilities": dict(caps["capabilities"]),
                }
            )
        return {
            "channels": channels,
            "apps": apps,
            "default_channel": _S.nle.DEFAULT_CHANNEL,
        }

    def clip_deliver(
        self,
        project_id: str = "",
        candidate_id: str = "",
        channel: str = "jianying",
        place_in_app: bool = False,
        candidate_ids: list[str] | None = None,
        order_mode: str = "timeline",
    ) -> dict[str, Any]:
        if order_mode not in ("timeline", "selection"):
            raise _S.WBError(
                "VALIDATION",
                "排序方式只能是「按原片时间 / 按勾选顺序」",
                msg_code="err.NLE_ORDER_MODE_INVALID",
            )
        if candidate_ids is not None:
            if not candidate_ids:
                raise _S.WBError(
                    "VALIDATION",
                    "至少选择一个片段",
                    msg_code="err.CLIP_SELECTION_EMPTY",
                )
            raw_ids: list[str] = []
            for item in candidate_ids:
                cid = str(item or "").strip()
                if not cid:
                    raise _S.WBError("VALIDATION", "候选 ID 不能为空")
                raw_ids.append(cid)
        else:
            raw_ids = [str(candidate_id or "")]
        unique_ids = list(dict.fromkeys(raw_ids))
        candidates = [self._candidate_or_404(cid) for cid in unique_ids]
        project_ids = {str(candidate.get("project_id") or "") for candidate in candidates}
        if project_id:
            if any(pid != project_id for pid in project_ids):
                raise _S.WBError(
                    "VALIDATION",
                    "候选不属于这个项目",
                    msg_code="err.CLIP_CANDIDATE_MISMATCH",
                )
        elif len(project_ids) > 1:
            raise _S.WBError("VALIDATION", "候选不属于同一项目")
        target = _S.nle.check_channel(channel)
        capabilities = _S.nle.CHANNEL_CAPABILITIES[target]["capabilities"]
        if len(candidates) > 1 and not capabilities.get("multi_clip"):
            raise _S.WBError(
                "VALIDATION",
                "当前通道不支持多段拼接，请改选 FCPXML / OTIO / Premiere XML",
                msg_code="err.NLE_MULTI_CLIP_UNSUPPORTED",
            )
        if order_mode == "timeline":
            candidates.sort(
                key=lambda candidate: (
                    int(candidate.get("start_ms") or 0),
                    int(candidate.get("end_ms") or 0),
                    str(candidate.get("id") or ""),
                )
            )
        target_project_id = project_id or str(candidates[0].get("project_id") or "")
        payload = {
            "project_id": target_project_id,
            "candidate_id": str(candidates[0].get("id") or ""),
            "candidate_ids": [str(candidate.get("id") or "") for candidate in candidates],
            "channel": target,
            "place_in_app": bool(place_in_app),
            "order_mode": order_mode,
        }
        return {
            "job": self.jobs.submit("clip.deliver", target_project_id, payload),
            "channel": target,
        }

    def _deliver_clip_file(self, candidate: dict[str, Any]) -> tuple[str, bool]:
        """降级包里放什么视频：优先这段已经导出的成片，没有就用源视频。

        返回 `(路径, 是否成片)`。成片是"按当前参数剪好、可能烧了字幕"的那一版；
        源视频是整段，长得多——所以降级包的说明里必须写清放的是哪一种。
        """
        candidate_id = str(candidate.get("id") or "")
        best = ""
        best_at = ""
        try:
            export_jobs = self.repo.job_list(
                limit=300, project_id=str(candidate.get("project_id") or "")
            )
        except _S.RepoClosed:
            raise _S.exit_conflict_error() from None
        for job in export_jobs:
            if str(job.get("type") or "") != "clip.export":
                continue
            body = job.get("payload") or {}
            if str(body.get("candidate_id") or "") != candidate_id:
                continue
            result = job.get("result") or {}
            path = str(result.get("path") or "")
            if not path or not _S.Path(path).is_file():
                continue
            stamp = str(job.get("finished_at") or job.get("created_at") or "")
            if not best or stamp >= best_at:
                best, best_at = path, stamp
        if best:
            return best, True
        sources = [
            a
            for a in self.repo.asset_list(str(candidate.get("project_id") or ""))
            if a.get("kind") == "source"
        ]
        return (str(sources[0]["path"]) if sources else ""), False

    def _subtitle_file(self, project_id: str) -> str:
        """降级包里那份字幕。没有 srt 资产但有转录正文时现写一份。

        正文是转录段，不是某个具体文件：导入视频 + 自己补转录的项目磁盘上从来没
        存过 srt，这时让包缺字幕，用户还得回应用里再导一次。
        """
        subs = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "subtitle"]
        picks = [a for a in subs if str(a.get("path", "")).lower().endswith(".srt")] or subs
        for item in picks:
            path = _S.Path(str(item.get("path") or ""))
            if path.is_file():
                return str(path)
        segments = list((self.repo.transcript_get(project_id) or {}).get("segments") or [])
        if not segments:
            return ""
        root = str((self.repo.project_get(project_id) or {}).get("root_dir") or "")
        if not root:
            return ""
        dest = _S.unique_path(_S.Path(root) / "transcript.srt")
        dest.parent.mkdir(parents=True, exist_ok=True)
        cleaned = []
        for segment in segments:
            text = _S.nle.normalize_cue_text(str(segment.get("text") or ""))
            if not text:
                continue
            item = dict(segment)
            item["text"] = text
            cleaned.append(item)
        if not cleaned:
            return ""
        _S.atomic_write_text(dest, _S.format_srt(cleaned))
        return str(dest)

    def _deliver_files(self, candidate: dict[str, Any]) -> list[tuple[str, str]]:
        """降级包要装的文件：视频 + 字幕 + 封面。文案单独写，说明单独写。"""
        files: list[tuple[str, str]] = []
        clip_path, _is_export = self._deliver_clip_file(candidate)
        if clip_path:
            suffix = _S.Path(clip_path).suffix or ".mp4"
            files.append((clip_path, "片段" + suffix))
        sub_path = self._subtitle_file(str(candidate.get("project_id") or ""))
        if sub_path:
            files.append((sub_path, _S.nle.BUNDLE_SUBTITLE))
        cover = (candidate.get("copy") or {}).get("cover") or {}
        cover_path = str(cover.get("path") or "") if isinstance(cover, dict) else ""
        if cover_path and _S.Path(cover_path).is_file():
            files.append((cover_path, "封面" + (_S.Path(cover_path).suffix or ".jpg")))
        return files

    def _clip_deliver_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        channel = _S.nle.check_channel(payload.get("channel") or "jianying")
        project_id = str(payload.get("project_id") or "")
        raw_ids = payload.get("candidate_ids")
        if raw_ids is None:
            raw_ids = [payload.get("candidate_id") or ""]
        candidate_ids = [str(item or "").strip() for item in raw_ids]
        candidate_ids = [cid for cid in candidate_ids if cid]
        candidates = [self._candidate_or_404(cid) for cid in candidate_ids]
        if not candidates:
            raise _S.WBError("NOT_FOUND", "找不到这个切片候选")
        if not project_id:
            project_id = str(candidates[0].get("project_id") or "")
        candidate = candidates[0]
        project = self.repo.project_get(project_id) or {}
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        if not sources:
            raise _S.WBError("CONFLICT", "这个项目还没有源视频，先下载或导入")
        source = str(sources[0]["path"])
        if not _S.Path(source).is_file():
            raise _S.WBError(
                "NOT_FOUND",
                "源视频文件不在了",
                source,
                msg_code="err.SOURCE_VIDEO_MISSING",
            )

        start_ms = int(candidate.get("start_ms") or 0)
        end_ms = int(candidate.get("end_ms") or 0)

        def item_ranges(item: dict[str, Any]) -> list[dict[str, Any]]:
            return _S.clip_ranges.normalize_ranges(
                item.get("ranges")
                or [
                    {
                        "start_ms": int(item.get("start_ms") or 0),
                        "end_ms": int(item.get("end_ms") or 0),
                    }
                ]
            )

        span = sum(_S.clip_ranges.effective_duration_ms(item_ranges(item)) for item in candidates)
        project_title = str(project.get("title") or "项目")
        first_title = str(candidate.get("title") or "切片")
        if len(candidates) == 1:
            name = _S.nle.safe_draft_name(f"{project_title}_{first_title}")
        else:
            name = _S.nle.safe_draft_name(f"{project_title}_粗剪_{first_title}_等{len(candidates)}段")
        ctx.log(f"交付通道：{_S.nle.CHANNEL_LABELS[channel]}")
        ctx.progress(0.1)

        info = self._ffmpeg.probe(source)
        width = int(getattr(info, "width", 0) or 0)
        height = int(getattr(info, "height", 0) or 0)
        duration_ms = int(getattr(info, "duration_ms", 0) or 0)
        fps = float(getattr(info, "fps", 0) or 0) or 30.0
        has_audio = bool(getattr(info, "has_audio", True))
        clips: list[dict[str, Any]] = []
        for item in candidates:
            title = str(item.get("title") or "")
            ranges = item_ranges(item)
            total = len(ranges)
            for index, row in enumerate(ranges):
                name_for_clip = title if total == 1 else f"{title} ({index + 1}/{total})"
                clips.append(
                    {
                        "name": name_for_clip,
                        "start_ms": int(row["start_ms"]),
                        "end_ms": int(row["end_ms"]),
                    }
                )
        notes: list[str] = []
        result: dict[str, Any] = {
            "channel": channel,
            "label": _S.nle.CHANNEL_LABELS[channel],
            "candidate_id": str(candidate.get("id") or ""),
            "candidate_ids": [str(item.get("id") or "") for item in candidates],
            "order_mode": str(payload.get("order_mode") or "timeline"),
            "clip_count": len(clips),
            "start_ms": start_ms,
            "end_ms": end_ms,
            "subtitle_style_followed": False,
            "subtitle_path": "",
        }

        if channel == "jianying":
            content_tpl = _S.nle.load_template(_S.nle.DRAFT_CONTENT_TEMPLATE)
            meta_tpl = _S.nle.load_template(_S.nle.DRAFT_META_TEMPLATE)
            root = _S.nle.find_jianying_root()
            placed = bool(root and payload.get("place_in_app"))
            base = (
                root if placed else _S.Path(str(project.get("root_dir") or "")) / "export" / "jianying"
            )
            folder = _S.unique_path(_S.Path(str(base)) / name)
            transcript = self.repo.transcript_get(project_id) or {}
            subtitles = list(transcript.get("segments") or [])
            content = _S.nle.jianying_document(
                content_tpl,
                name=folder.name,
                video_path=source,
                source_duration_ms=duration_ms,
                width=width,
                height=height,
                start_ms=start_ms,
                end_ms=end_ms,
                fps=fps,
                subtitles=subtitles,
                clips=clips,
            )
            ctx.progress(0.5)
            meta = _S.nle.jianying_meta(
                meta_tpl,
                name=folder.name,
                folder=folder,
                created_ms=int(_S.time.time() * 1000),
            )
            written = _S.nle.write_jianying(folder, content, meta)
            if placed:
                notes.append(f"已放进剪映草稿箱：打开剪映就能看到「{folder.name}」")
            elif payload.get("place_in_app"):
                notes.append(
                    "没检测到剪映草稿箱，草稿放在本项目的 export/jianying 下，可手动拷进去"
                )
            else:
                notes.append("草稿放在本项目的 export/jianying 下，拷进剪映草稿箱即能打开")
            notes.append("字幕样式不跟随：草稿里的字幕用中性样式，进剪映后自己调一次")
            result.update(
                {
                    "path": written["dir"],
                    "dir": written["dir"],
                    "files": written["files"],
                    "bytes": written["bytes"],
                    "placed_in_app": placed,
                    "jianying_root": _S.Path(str(root)).name if root else "",
                }
            )
        elif channel in ("fcpxml", "otio", "premiere_xml"):
            suffix = {
                "fcpxml": "_fcpxml.fcpxml",
                "premiere_xml": "_premiere_xml.xml",
                "otio": "_otio.otio",
            }[channel]
            out_dir = _S.Path(str(project.get("root_dir") or "")) / "export" / "nle"
            segments = list((self.repo.transcript_get(project_id) or {}).get("segments") or [])
            if channel == "fcpxml":
                document = _S.nle.fcpxml_document(
                    name=name,
                    video_path=source,
                    clips=clips,
                    width=width,
                    height=height,
                    fps=fps,
                    source_duration_ms=duration_ms,
                    has_audio=has_audio,
                )
            elif channel == "premiere_xml":
                document = _S.nle.premiere_xml_document(
                    name=name,
                    video_path=source,
                    clips=clips,
                    width=width,
                    height=height,
                    fps=fps,
                    source_duration_ms=duration_ms,
                    has_audio=has_audio,
                )
            else:
                document = _S.nle.otio_document(
                    name=name,
                    video_path=source,
                    clips=clips,
                    width=width,
                    height=height,
                    rate=fps,
                    source_duration_ms=duration_ms,
                    has_audio=has_audio,
                )
            srt_text = _S.nle.build_aligned_srt(segments, clips)
            ctx.progress(0.5)
            created: set[Path] = set()
            with _S._NLE_EXPORT_LOCK:
                target, srt_path, created = _S.reserve_output_pair(out_dir, name, suffix)
                if not srt_text:
                    srt_path.unlink(missing_ok=True)
                    created.discard(srt_path)
                try:
                    if channel == "fcpxml":
                        written = _S.nle.write_fcpxml(target, document)
                    elif channel == "premiere_xml":
                        written = _S.nle.write_premiere_xml(target, document)
                    else:
                        written = _S.nle.write_otio(target, document)
                    created.add(_S.Path(written["path"]))
                    if srt_text:
                        _S.atomic_write_text(srt_path, srt_text)
                        created.add(srt_path)
                except BaseException:
                    for created_path in created:
                        try:
                            created_path.unlink()
                        except OSError:
                            pass
                    raise
            result.update(
                {
                    "path": written["path"],
                    "files": [written["path"]],
                    "bytes": int(written["bytes"]),
                }
            )
            if channel == "otio":
                notes.append(
                    "用达芬奇「文件 → 导入 → 时间线」选这个 .otio；素材按原路径引用，别挪源文件"
                )
            elif channel == "premiere_xml":
                notes.append("用 Premiere「文件 → 导入」选这个 .xml；素材按原路径引用，别挪源文件")
            else:
                notes.append(
                    "用达芬奇 / Premiere「导入」选这个 .fcpxml；素材按原路径引用，别挪源文件"
                )
            if srt_text:
                result["subtitle_path"] = str(srt_path)
                result["files"].append(str(srt_path))
                result["bytes"] = int(result["bytes"]) + int(srt_path.stat().st_size)
                notes.append("字幕样式不跟随，直接将伴生 .srt 拖入 NLE 字幕轨即可")
            else:
                notes.append("字幕样式不跟随：所选片段范围内没有可用字幕，未生成伴生 .srt")
        else:
            files = self._deliver_files(candidate)
            clip_path, is_export = self._deliver_clip_file(candidate)
            folder = _S.unique_path(
                _S.Path(str(project.get("root_dir") or "")) / "export" / "bundle" / name
            )
            copy = dict(candidate.get("copy") or {})
            copy_text = _S.copywriter.render_text(copy) if hasattr(_S.copywriter, "render_text") else ""
            if not copy_text:
                lines = [str(copy.get("title") or "").strip()]
                if str(copy.get("description") or "").strip():
                    lines.append("")
                    lines.append(str(copy.get("description")).strip())
                tags = copy.get("tags") or []
                if tags:
                    lines.append("")
                    lines.append("标签：" + " ".join("#" + str(t) for t in tags))
                copy_text = "\n".join([line for line in lines if line is not None]).strip()
            note_text = _S.nle.bundle_notes(
                project_title=str(project.get("title") or "项目"),
                clip_title=str(candidate.get("title") or "切片"),
                start_ms=start_ms,
                end_ms=end_ms,
                files=[dest for _src, dest in files],
            )
            ctx.progress(0.5)
            written = _S.nle.write_bundle(folder, files=files, notes=note_text, copy_text=copy_text)
            if not is_export:
                notes.append("这段还没导出成片，包里放的是整段源视频（时长比切片长）")
            notes.append("按包里的「导入说明.txt」拖进剪映/达芬奇即可；字幕样式不跟随")
            result.update(
                {
                    "path": written["dir"],
                    "dir": written["dir"],
                    "files": written["files"],
                    "bytes": written["bytes"],
                    "source_is_export": is_export,
                }
            )

        ctx.progress(0.9)
        self.repo.asset_upsert(
            project_id,
            "export",
            str(result["path"]),
            bytes=int(result.get("bytes") or 0),
            status="ready",
            duration_ms=span if channel in ("fcpxml", "otio", "premiere_xml") else 0,
        )
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "deliver"})
        for note in notes:
            ctx.log(note)
        result["notes"] = notes
        return result
