"""WorkbenchService handler mixin: summary_export."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S
from video_workbench.core import note_export

if TYPE_CHECKING:
    from pathlib import Path
    from typing import Any


class SummaryExportMixin:
    def summary_export(
        self,
        project_id: str = "",
        collection_id: str = "",
        summary_id: str = "",
        include_frames: bool = True,
        max_frames: int = note_export.DEFAULT_FRAME_COUNT,
        format: str = "folder",
        out_dir: str = "",
    ) -> dict[str, Any]:
        """D4：导出一版单集总结或一份合集综述为 Obsidian 笔记包。"""
        has_project = bool(str(project_id or "").strip())
        has_collection = bool(str(collection_id or "").strip())
        if has_project == has_collection:
            raise _S.WBError(
                "VALIDATION", "单集导出与合集导出只能二选一", msg_code="err.SUMMARY_EXPORT_TARGET"
            )
        if has_collection:
            return self._export_collection_notes(
                collection_id=collection_id,
                summary_id=summary_id,
                format=format,
                out_dir=out_dir,
            )
        return self._export_project_notes(
            project_id=project_id,
            summary_id=summary_id,
            include_frames=include_frames,
            max_frames=max_frames,
            format=format,
            out_dir=out_dir,
        )

    def _notes_export_base(self, root: str = "", out_dir: str = "") -> Path:
        """笔记包根目录：显式选择优先，否则配置 export_dir，最后项目/媒体根下 export/notes。"""
        raw = str(out_dir or "").strip()
        if raw:
            expanded = _S.os.path.expandvars(_S.os.path.expanduser(raw))
            if not _S.os.path.isabs(expanded):
                raise _S.WBError(
                    "VALIDATION",
                    "导出目录要给绝对路径",
                    raw,
                    msg_code="err.SUMMARY_EXPORT_OUT_DIR",
                )
            if expanded.startswith("\\\\?\\") or expanded.startswith("\\\\.\\"):
                raise _S.WBError(
                    "VALIDATION",
                    "导出目录不能是设备路径",
                    raw,
                    msg_code="err.SUMMARY_EXPORT_OUT_DIR",
                )
            target = _S.Path(_S.os.path.abspath(expanded))
            if target.exists() and not target.is_dir():
                raise _S.WBError(
                    "VALIDATION",
                    "导出目录指向的是一个文件",
                    str(target),
                    msg_code="err.SUMMARY_EXPORT_OUT_DIR",
                )
            norm = _S.os.path.normcase(str(target))
            in_roots = any(_S.is_within(item, str(target)) for item in self._allowed_roots())
            under_project = bool(root) and _S.is_within(root, str(target))
            if not (in_roots or under_project or norm in self._trusted_dirs()):
                raise _S.WBError(
                    "VALIDATION",
                    "导出目录要在工作区内，或者用「选择目录」按钮选一次",
                    str(target),
                    msg_code="err.SUMMARY_EXPORT_OUT_DIR",
                )
            try:
                target.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                raise _S.WBError(
                    "IO",
                    f"导出目录不可用：{exc}",
                    str(target),
                    msg_code="err.SUMMARY_EXPORT_OUT_DIR",
                ) from exc
            _S.ensure_free_space(target, 1_048_576)
            return target
        export_root = str(self.cfg.export_dir or "").strip()
        if export_root:
            base = _S.Path(export_root) / "notes"
        else:
            anchor = str(root or "").strip() or str(self.cfg.media_root)
            base = _S.Path(anchor) / "export" / "notes"
        try:
            base.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise _S.WBError(
                "IO",
                f"导出目录不可用：{exc}",
                str(base),
                msg_code="err.SUMMARY_EXPORT_OUT_DIR",
            ) from exc
        _S.ensure_free_space(base, 1_048_576)
        return base

    def _export_project_notes(
        self,
        *,
        project_id: str,
        summary_id: str,
        include_frames: bool,
        max_frames: int,
        format: str,
        out_dir: str,
    ) -> dict[str, Any]:
        project = self.repo.project_get(str(project_id or "").strip())
        if not project:
            raise _S.WBError(
                "NOT_FOUND",
                "找不到这个项目",
                str(project_id),
                msg_code="err.SUMMARY_EXPORT_NOT_FOUND",
            )
        if str(summary_id or "").strip():
            row = self.repo.summary_get(str(summary_id))
            if not row or str(row.get("scope") or "video") != "video":
                raise _S.WBError(
                    "NOT_FOUND",
                    "找不到这一版总结",
                    str(summary_id),
                    msg_code="err.SUMMARY_EXPORT_NO_SUMMARY",
                )
            if str(row.get("project_id") or "") != str(project_id):
                raise _S.WBError(
                    "VALIDATION", "这一版总结不属于这个项目", msg_code="err.SUMMARY_EXPORT_TARGET"
                )
        else:
            row = self.repo.summary_latest(str(project_id))
        if not row:
            raise _S.WBError(
                "NOT_FOUND",
                "这个项目还没有可导出的总结",
                str(project_id),
                msg_code="err.SUMMARY_EXPORT_NO_SUMMARY",
            )
        content = dict(row.get("content") or {})
        timeline = _S.note_export.normalize_timeline(content.get("timeline"))
        selected = (
            _S.note_export.select_export_timestamps(timeline, int(max_frames))
            if include_frames
            else []
        )
        sources = [
            asset
            for asset in self.repo.asset_list(str(project_id))
            if asset.get("kind") == "source" and str(asset.get("path") or "").strip()
        ]
        duration_sec = 0
        if sources:
            try:
                duration_sec = int(sources[0].get("duration_ms") or 0) // 1000
            except (TypeError, ValueError):
                duration_sec = 0
        base = self._notes_export_base(str(project.get("root_dir") or ""), out_dir)
        staging = _S.Path(_S.tempfile.mkdtemp(prefix=".wb-note-", dir=str(base)))
        frame_map: dict[int, str] = {}
        notes: list[str] = []
        note_code = ""
        packaged: dict[str, Any] = {}
        try:
            result: dict[str, Any] | None = None
            if include_frames and selected:
                assets_dir = staging / "assets"
                if sources:
                    source_path = str(sources[0].get("path") or "")
                    if _S.Path(source_path).is_file():
                        try:
                            result = _S.frames_core.extract_at_timestamps(
                                self._ffmpeg,
                                source_path,
                                [node.seconds for node in selected if node.seconds is not None],
                                assets_dir,
                                width=_S.frames_core.EXPORT_FRAME_WIDTH,
                                quality=_S.frames_core.EXPORT_FRAME_QUALITY,
                            )
                        except Exception as exc:  # noqa: BLE001 - 抽帧失败降级成纯文本
                            notes.append(f"本地抽帧失败：{exc}")
                    else:
                        notes.append("源视频文件不在盘上，改用缓存或纯文本")
                else:
                    notes.append("这个项目没有源视频，改用缓存或纯文本")
                if not result or not result.get("frames"):
                    bvid = str(project.get("bvid") or "").strip()
                    if bvid:
                        cache_dir = _S.Path(str(self.cfg.cache_root)) / "frames" / bvid
                        cached = _S.frames_core.copy_from_videoshot_cache(
                            cache_dir,
                            [node.seconds for node in selected if node.seconds is not None],
                            assets_dir,
                        )
                        if cached.get("frames"):
                            result = cached
                            note_code = "summary.export.note.cache"
                        else:
                            notes.extend(cached.get("notes") or [])
                if result and result.get("frames"):
                    notes.extend(result.get("notes") or [])
                    for item in result["frames"]:
                        try:
                            slot = int(item.get("index") or 0) - 1
                        except (TypeError, ValueError):
                            continue
                        if 0 <= slot < len(selected):
                            frame_map[selected[slot].index] = str(item.get("filename") or "")
                    if len(frame_map) < len(selected) and not note_code:
                        note_code = "summary.export.note.partialFrames"
                else:
                    note_code = (
                        "summary.export.note.noSource"
                        if not sources
                        else "summary.export.note.noFrames"
                    )
            elif include_frames and not selected:
                notes.append("这一版没有可用的时间线节点，未抽取截图")
                note_code = "summary.export.note.noTimeline"
            markdown = _S.note_export.build_note_markdown(
                project=project,
                row=row,
                content=content,
                timeline=timeline,
                frames=frame_map,
                duration_sec=duration_sec,
            )
            asset_paths = [
                str(item.get("path") or "")
                for item in (result.get("frames") if result else []) or []
                if item.get("path")
            ]
            packaged = _S.note_export.write_note_package(
                base_dir=base,
                title=str(project.get("title") or ""),
                markdown=markdown,
                assets=asset_paths,
                format=format,
            )
        finally:
            _S.shutil.rmtree(staging, ignore_errors=True)
        return {
            "target": "project",
            "scope": "project",
            "summary_id": str(row.get("id") or ""),
            "version": int(row.get("version") or 0),
            "title": packaged.get("title") or str(project.get("title") or ""),
            "path": packaged.get("path") or "",
            "markdown_path": packaged.get("markdown_path") or "",
            "format": packaged.get("format") or format,
            "frames": len(frame_map),
            "frames_count": len(frame_map),
            "degraded": bool(include_frames and not frame_map),
            "assets": int(packaged.get("assets") or 0),
            "bytes": int(packaged.get("bytes") or 0),
            "notes": notes,
            "note_code": note_code,
        }

    def _export_collection_notes(
        self,
        *,
        collection_id: str,
        summary_id: str,
        format: str,
        out_dir: str,
    ) -> dict[str, Any]:
        key = str(collection_id or "").strip()
        title = key
        record = self.repo.collection_get(key)
        if record is None:
            lookup_id = self.repo.collection_id_for(key)
            record = self.repo.collection_get(lookup_id)
        if record:
            title = str(record.get("title") or key).strip()
            resolved_id = str(record.get("id") or self.repo.collection_id_for(title))
        else:
            resolved_id = self.repo.collection_id_for(title)
        if str(summary_id or "").strip():
            row = self.repo.summary_get(str(summary_id))
            if not row or str(row.get("scope") or "") != "collection":
                raise _S.WBError(
                    "NOT_FOUND",
                    "找不到这一版合集综述",
                    str(summary_id),
                    msg_code="err.SUMMARY_EXPORT_NO_COLLECTION",
                )
            if str(row.get("collection_id") or "") != resolved_id:
                raise _S.WBError(
                    "VALIDATION", "这一版综述不属于这个合集", msg_code="err.SUMMARY_EXPORT_TARGET"
                )
        else:
            row = self.repo.collection_summary_latest(resolved_id)
        if not row:
            raise _S.WBError(
                "NOT_FOUND",
                "这个合集还没有可导出的综述",
                title,
                msg_code="err.SUMMARY_EXPORT_NO_COLLECTION",
            )
        children = self._collection_children(title)
        entries: list[dict[str, Any]] = []
        for entry in children:
            project = dict(entry.get("project") or {})
            summary = dict(entry.get("summary") or {})
            child_content = dict(summary.get("content") or {})
            entries.append(
                {
                    "title": str(project.get("title") or ""),
                    "url": _S.note_export.source_url_for(project),
                    "one_line": str(child_content.get("one_line") or ""),
                }
            )
        root = str((record or {}).get("root_dir") or "") or self._collection_root(children)
        base = self._notes_export_base(root, out_dir)
        markdown = _S.note_export.build_collection_markdown(
            collection=dict(record or {"title": title}),
            row=row,
            children=entries,
        )
        packaged = _S.note_export.write_note_package(
            base_dir=base,
            title=title or "合集综述",
            markdown=markdown,
            assets=[],
            format=format,
        )
        return {
            "target": "collection",
            "scope": "collection",
            "summary_id": str(row.get("id") or ""),
            "version": int(row.get("version") or 0),
            "title": packaged.get("title") or title,
            "path": packaged.get("path") or "",
            "markdown_path": packaged.get("markdown_path") or "",
            "format": packaged.get("format") or format,
            "items": len(entries),
            "frames": 0,
            "frames_count": 0,
            "degraded": False,
            "assets": 0,
            "bytes": int(packaged.get("bytes") or 0),
            "notes": [],
            "note_code": "",
        }
