"""WorkbenchService handler mixin: library."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from pathlib import Path
    from typing import Any


class LibraryMixin:
    def _decorate(self, project: dict[str, Any], with_assets: bool = False) -> dict[str, Any]:
        """给列表行补上前端真正要用的派生字段。

        为什么不把这些字段写进表里：``has_thumb``、``missing`` 都是**磁盘现状**，
        落库那一刻就过期了。用户删掉一个 mp4 再从库里读，必须立刻标红。
        """
        root = str(project.get("root_dir") or "")
        assets = self.repo.asset_list(str(project.get("id") or ""))
        by_kind: dict[str, dict[str, Any]] = {}
        for asset in assets:
            by_kind.setdefault(str(asset.get("kind")), asset)
        source = by_kind.get("source") or {}
        thumb_file = _S.os.path.join(root, "frames", "thumb.jpg")
        row = dict(project)
        row["duration_sec"] = round(float(source.get("duration_ms") or 0) / 1000.0, 1)
        row["bytes"] = int(source.get("bytes") or 0)
        row["asset_count"] = len(assets)
        row["kinds"] = sorted(by_kind)
        row["has_thumb"] = _S.os.path.isfile(thumb_file)
        row["thumb"] = thumb_file if row["has_thumb"] else ""
        row["missing"] = [
            str(a.get("path"))
            for a in assets
            if a.get("path") and not _S.os.path.exists(str(a.get("path")))
        ]
        # 转录状态列表行也要看得到：只转了几个项目时，用户需要一眼分辨"转过没"。
        row["has_transcript"] = _S.os.path.isfile(_S.os.path.join(root, "transcript.json"))
        if with_assets:
            row["assets"] = [
                {**a, "exists": bool(a.get("path")) and _S.os.path.exists(str(a.get("path")))}
                for a in assets
            ]
            transcript = self.repo.transcript_get(str(project.get("id") or ""))
            row["transcript"] = (
                {
                    "id": transcript.get("id"),
                    "language": transcript.get("language") or "",
                    "model": transcript.get("model") or "",
                    "status": transcript.get("status") or "",
                    "segments": len(transcript.get("segments") or []),
                    "srt_path": transcript.get("srt_path") or "",
                    "created_at": transcript.get("created_at") or "",
                }
                if transcript
                else None
            )
        return row

    @staticmethod
    def _library_source_keys(collection: str, group: str) -> tuple[str, str]:
        """来源筛选参数只在这一处校验，列表与批量操作共用同一口径。"""
        collection_key = str(collection or "")
        group_key = str(group or "").strip()
        if group_key and group_key not in _S.SOURCE_GROUPS:
            raise _S.WBError("VALIDATION", f"不支持的来源分组：{group_key}")
        if collection_key and group_key:
            raise _S.WBError("VALIDATION", "collection 与 group 只能二选一")
        return collection_key, group_key

    def _library_facets(
        self,
        query: str,
        include_archived: bool,
        collection: str = "",
        group: str = "",
    ) -> list[dict[str, Any]]:
        """阶段计数（一次 GROUP BY），按 STAGE_ORDER 顺序；历史脏值追加在末尾。

        facets 不带 stage 过滤——它回答"当前搜索/来源下每个阶段各有多少"，
        先按阶段筛就只剩一个桶。stage=="" 时 sum(count)==total 是不变量。
        """
        counts = {
            str(row["stage"] or ""): int(row["count"])
            for row in self.repo.project_stage_counts(
                query,
                include_archived=include_archived,
                collection=collection,
                group=group,
            )
        }
        facets: list[dict[str, Any]] = []
        for key in _S.STAGE_ORDER:
            facets.append({"key": key, "label": _S.stage_label(key), "count": counts.get(key, 0)})
        known = set(_S.STAGE_ORDER)
        for key in sorted(counts):
            if key in known:
                continue
            facets.append({"key": key, "label": _S.stage_label(key), "count": counts[key]})
        return facets

    def library_list(
        self,
        query: str = "",
        limit: int = 50,
        offset: int = 0,
        stage: str = "",
        sort: str = "created_desc",
        include_archived: bool = False,
        collection: str = "",
        group: str = "",
    ) -> dict[str, Any]:
        limit = max(1, min(int(limit), 200))
        offset = max(0, int(offset))
        query_text = str(query or "")
        stage_key = str(stage or "").strip()
        sort_key = str(sort or "created_desc")
        collection_key, group_key = self._library_source_keys(collection, group)

        total = self.repo.project_count(
            query_text,
            stage=stage_key,
            include_archived=include_archived,
            collection=collection_key,
            group=group_key,
        )
        if sort_key == "title":
            # 自然序只能整段算：先拿轻量投影排序，再按排好的 id 取回整行（不是 N+1）。
            projected = self.repo.project_title_rows(
                query_text,
                stage=stage_key,
                include_archived=include_archived,
                collection=collection_key,
                group=group_key,
            )
            projected.sort(
                key=lambda row: (_S.natural_key(str(row.get("title") or "")), str(row.get("id") or ""))
            )
            page = projected[offset : offset + limit]
            projects = self.repo.project_get_many([str(row["id"]) for row in page])
        else:
            projects = self.repo.project_list(
                query_text,
                limit,
                offset,
                stage=stage_key,
                include_archived=include_archived,
                sort=sort_key,
                collection=collection_key,
                group=group_key,
            )
        items = [self._decorate(p) for p in projects]

        visible_total = self.repo.project_count(
            query_text,
            stage=stage_key,
            include_archived=False,
            collection=collection_key,
            group=group_key,
        )
        all_total = self.repo.project_count(
            query_text,
            stage=stage_key,
            include_archived=True,
            collection=collection_key,
            group=group_key,
        )
        return {
            "items": items,
            "total": total,
            "limit": limit,
            "offset": offset,
            "facets": self._library_facets(
                query_text,
                include_archived,
                collection=collection_key,
                group=group_key,
            ),
            "stage_labels": dict(_S.STAGE_LABELS),
            "archived_total": max(0, all_total - visible_total),
        }

    def library_get(self, id: str) -> dict[str, Any]:
        project = self.repo.project_get(id)
        if not project:
            raise _S.WBError("NOT_FOUND", "项目不存在", msg_code="err.PROJECT_NOT_FOUND")
        return {"project": self._decorate(project, with_assets=True)}

    def library_delete(self, id: str) -> dict[str, Any]:
        """只删记录，不删磁盘。删文件是不可逆操作，得走「打开目录」让用户自己动手。"""
        project = self.repo.project_get(id)
        if not project:
            raise _S.WBError("NOT_FOUND", "项目不存在", msg_code="err.PROJECT_NOT_FOUND")
        self.repo.project_delete(id)
        self.events.emit_now("library.changed", {"id": id, "op": "delete"})
        return {"id": id, "removed": True}

    def _library_target_ids(
        self,
        ids: list[str],
        query: str,
        stage: str,
        collection: str = "",
        group: str = "",
    ) -> list[str]:
        """批量操作的 id 集合：给了 ids 用它，否则按当前筛选现算（只算未归档的）。"""
        collection_key, group_key = self._library_source_keys(collection, group)
        wanted = [str(item) for item in (ids or [])]
        if wanted:
            return list(dict.fromkeys(wanted))
        rows = self.repo.project_title_rows(
            str(query or ""),
            stage=str(stage or ""),
            collection=collection_key,
            group=group_key,
        )
        return [str(row["id"]) for row in rows]

    def library_archive(self, ids: list[str] = [], archived: bool = True) -> dict[str, Any]:
        """批量归档/取消归档。一次调用只发一次 `library.changed`。"""
        wanted = [str(item) for item in (ids or [])]
        if len(wanted) > _S.MAX_BATCH_PROJECTS:
            raise _S.WBError("VALIDATION", f"一次最多归档 {_S.MAX_BATCH_PROJECTS} 个项目")
        result = self.repo.project_archive(wanted, bool(archived))
        if result["changed"]:
            skipped_ids = {str(item["id"]) for item in result["skipped"]}
            self.events.emit_now(
                "library.changed",
                {
                    "op": "archive",
                    "archived": bool(archived),
                    "ids": [pid for pid in dict.fromkeys(wanted) if pid not in skipped_ids],
                },
            )
        return result

    def library_delete_preview(
        self,
        ids: list[str] = [],
        query: str = "",
        stage: str = "",
        collection: str = "",
        group: str = "",
    ) -> dict[str, Any]:
        """删除前给用户看的数字：删几条、其中几条带草稿/切片/候选。"""
        wanted = self._library_target_ids(ids, query, stage, collection, group)
        projects = self.repo.project_get_many(wanted)
        counts = self.repo.project_related_counts([str(p["id"]) for p in projects])
        return {
            "total": len(projects),
            "with_draft": counts["with_draft"],
            "with_clip": counts["with_clip"],
            "with_candidate": counts["with_candidate"],
            "sample_titles": [str(p.get("title") or "") for p in projects[:5]],
        }

    def _write_removed_snapshot(self, projects: list[dict[str, Any]]) -> Path:
        """把要删项目连同三张关联表落一份 json，返回文件路径。

        这是删除前的**唯一退路**：候选片的 start/end 与文案是用户手调过的，
        重建要花模型钱。写到项目自己的目录下（`<root_dir>/_removed/`），
        删库不删盘，所以文件还在用户看得见的地方。
        """
        root = ""
        for project in projects:
            candidate = str(project.get("root_dir") or "")
            if candidate:
                root = candidate
                break
        base = _S.Path(root or self.cfg.media_root) / "_removed"
        stamp = _S.time.strftime("%Y%m%d-%H%M%S")
        target = base / f"{stamp}.json"
        index = 2
        while target.exists():
            target = base / f"{stamp}-{index}.json"
            index += 1
        ids = [str(p["id"]) for p in projects]
        related = self.repo.project_related_rows(ids)
        payload = {
            "created_at": _S.db_now_iso(),
            "projects": projects,
            "publish_note": related["publish_note"],
            "clip": related["clip"],
            "candidate": related["candidate"],
        }
        _S.atomic_write_text(target, _S.json.dumps(payload, ensure_ascii=False, indent=2, default=str))
        return target

    def library_delete_many(
        self,
        ids: list[str] = [],
        query: str = "",
        stage: str = "",
        expect_total: int = 0,
        collection: str = "",
        group: str = "",
    ) -> dict[str, Any]:
        """批量删除：先对账、再留证、最后单事务删。

        `expect_total` 是调用方在预览里看到的数字。对不上说明筛选结果在两次调用之间
        变了（别的窗口刚导入/删除），这时**一条都不删**，让用户刷新后重看。
        """
        raw_ids = [str(item) for item in (ids or [])]
        if len(raw_ids) > _S.MAX_BATCH_PROJECTS:
            raise _S.WBError("VALIDATION", f"一次最多删除 {_S.MAX_BATCH_PROJECTS} 个项目")
        wanted = self._library_target_ids(raw_ids, query, stage, collection, group)
        if len(wanted) > _S.MAX_BATCH_PROJECTS:
            raise _S.WBError(
                "VALIDATION",
                f"筛选结果超过 {_S.MAX_BATCH_PROJECTS} 条，请先缩小范围",
                f"当前筛选命中 {len(wanted)} 条",
            )
        projects = self.repo.project_get_many(wanted)
        existing = {str(p["id"]) for p in projects}
        skipped = [{"id": pid, "reason": "项目不存在"} for pid in wanted if pid not in existing]
        if len(projects) != int(expect_total):
            raise _S.WBError(
                "CONFLICT",
                f"要删除的项目数已变化（预览 {int(expect_total)}，现在 {len(projects)}），请刷新后重试",
            )
        if not projects:
            return {"removed": 0, "skipped": skipped, "snapshot_path": ""}
        snapshot = self._write_removed_snapshot(projects)
        removed = self.repo.project_delete_many([str(p["id"]) for p in projects])
        self.events.emit_now(
            "library.changed",
            {
                "op": "delete",
                "ids": [str(p["id"]) for p in projects],
                "removed": removed,
            },
        )
        return {"removed": removed, "skipped": skipped, "snapshot_path": str(snapshot)}

    def _project_or_404(self, project_id: str) -> dict[str, Any]:
        row = self.repo.project_get(str(project_id or ""))
        if not row:
            raise _S.WBError("NOT_FOUND", "找不到这个视频", str(project_id))
        return row
