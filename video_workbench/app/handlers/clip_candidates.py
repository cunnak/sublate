"""WorkbenchService handler mixin: clip_candidates."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any


class ClipCandidatesMixin:
    def clip_candidates(self, id: str = "") -> dict[str, Any]:
        project = self.repo.project_get(id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        transcript = self.repo.transcript_get(id) or {}
        segments = list(transcript.get("segments") or [])
        # 磁吸线：句首/句尾都算一条，前端拖动时就往这些点上贴。
        # 在这里算而不是让前端自己扫字幕，是为了和 P3-02 的吸附用同一份坐标。
        edges = sorted(
            {int(seg.get("start_ms") or 0) for seg in segments}
            | {int(seg.get("end_ms") or 0) for seg in segments}
        )
        decorated = self._decorate(project)
        sources = [item for item in self.repo.asset_list(id) if item.get("kind") == "source"]
        source = sources[0] if sources else {}
        frame_ms = self._clip_frame_ms(id)
        long_count = 0
        max_chars = 0
        max_dur_ms = 0
        for seg in segments:
            chars = len(str(seg.get("text") or "").strip())
            dur = max(0, int(seg.get("end_ms") or 0) - int(seg.get("start_ms") or 0))
            if chars > max_chars:
                max_chars = chars
            if dur > max_dur_ms:
                max_dur_ms = dur
            if chars > 44 or dur > 12_000:
                long_count += 1
        return {
            "project": decorated,
            "duration_ms": self._clip_duration(id),
            # 界面算 ±1 帧、后端对齐切点都用这一个值，别让两边各猜一次
            "frame_ms": frame_ms,
            "fps": round(1000.0 / frame_ms, 3) if frame_ms else 0.0,
            "has_transcript": bool(segments),
            "subtitle_health": {
                "count": len(segments),
                "long_count": long_count,
                "max_chars": max_chars,
                "max_dur_ms": max_dur_ms,
            },
            "danmaku_buckets_count": len(
                _S.danmaku_core.load_heat_buckets(str(project.get("root_dir") or ""))[0]
            ),
            "recommended_mode": _S.clip_longform.recommend_analyze_mode(
                segments, self._clip_duration(id)
            ),
            "boundaries": edges,
            # 前端要拿这个路径喂 <video>；没有源文件就返回空，界面提示"先把片子下下来"
            "source_path": str(source.get("path") or ""),
            # 竖屏要用：安全区坐标给预览画遮罩，focus 给时间轴按点
            "safe_area": _S.reframe.safe_area(),
            "focus": self._load_focus(id),
            "candidates": self.repo.candidate_list(id),
            "visual_layout": _S.clip_refine.read_visual_layout(str(project.get("root_dir") or "")),
        }

    def _clip_frame_ms(self, project_id: str) -> int:
        """一帧多少毫秒。

        P3-04 的验收是"切点误差 ≤ 1 帧"，而帧长只有片源知道（25/30/29.97/60 都常见）。
        探不到就按 40ms（25fps）算——误差上限仍是一帧，界面上也会写清是估算值。
        """
        project = self.repo.project_get(project_id)
        if not project:
            return 40
        sources = [
            item for item in self.repo.asset_list(project_id) if item.get("kind") == "source"
        ]
        path = str((sources[0] if sources else {}).get("path") or "")
        if not path:
            return 40
        try:
            info = self._ffmpeg.probe(path)
        except Exception:  # noqa: BLE001 - 探测失败不该让界面挂掉
            return 40
        fps = float(getattr(info, "fps", 0) or 0)
        if fps <= 0.1:
            return 40
        return max(1, int(round(1000.0 / fps)))

    @staticmethod
    def _snap_frame(value: int, frame_ms: int) -> int:
        if frame_ms <= 0:
            return int(value)
        return int(round(int(value) / float(frame_ms))) * frame_ms

    def _clip_duration(self, project_id: str) -> int:
        """片长（毫秒）。

        优先用源视频探测到的时长；探不到（比如只有字幕、源文件被挪走）就退回
        "字幕最后一句的结束时间"——比 0 好得多：0 会让所有切点夹取失效，
        用户能拖到片尾之外去。
        """
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        probe = int(round(float(self._decorate(project).get("duration_sec") or 0) * 1000))
        if probe:
            return probe
        transcript = self.repo.transcript_get(project_id) or {}
        endings = [int(seg.get("end_ms") or 0) for seg in transcript.get("segments") or []]
        return max(endings) if endings else 0

    def clip_update(
        self,
        id: str = "",
        start_ms: int | None = None,
        end_ms: int | None = None,
        title: str | None = None,
        score: int | None = None,
        status: str = "",
        align: str = "",
        ranges: list[dict[str, Any]] | None = None,
        parent_id: str | None = None,
        subtitle: str | None = None,
    ) -> dict[str, Any]:
        current = self.repo.candidate_get(id)
        if not current:
            raise _S.WBError("NOT_FOUND", "找不到这个候选", msg_code="err.CLIP_CANDIDATE_NOT_FOUND")
        duration = self._clip_duration(str(current["project_id"]))
        if align and align != "frame":
            raise _S.WBError("VALIDATION", "align 只支持 frame")
        fields: dict[str, Any] = {}
        if ranges is not None:
            # 多段是权威坐标：规整 → 夹取 [0,duration] → 可选帧对齐 → 再规整 → 校验有效时长。
            norm = _S.clip_ranges.normalize_ranges(ranges, duration_ms=duration)
            if not norm:
                raise _S.WBError(
                    "VALIDATION", "ranges 不能为空：每段必须 end_ms > start_ms 且按时间升序"
                )
            if align == "frame":
                frame_ms = self._clip_frame_ms(str(current["project_id"]))
                norm = _S.clip_ranges.normalize_ranges(
                    [
                        {
                            "start_ms": self._snap_frame(int(row["start_ms"]), frame_ms),
                            "end_ms": self._snap_frame(int(row["end_ms"]), frame_ms),
                            "label": row.get("label", ""),
                            "reason": row.get("reason", ""),
                        }
                        for row in norm
                    ],
                    duration_ms=duration,
                )
            if _S.clip_ranges.effective_duration_ms(norm) < 400:
                raise _S.WBError("VALIDATION", "切片至少要 0.4 秒", msg_code="err.CLIP_TOO_SHORT")
            fields["ranges"] = norm
            notes = dict(current.get("notes") or {})
            notes["edited_ms"] = True
            fields["notes"] = notes
        else:
            start = int(current["start_ms"] if start_ms is None else start_ms)
            end = int(current["end_ms"] if end_ms is None else end_ms)
            if align == "frame":
                frame_ms = self._clip_frame_ms(str(current["project_id"]))
                start = self._snap_frame(start, frame_ms)
                end = self._snap_frame(end, frame_ms)
            start = max(0, start)
            if duration:
                start = min(start, max(0, duration - 400))
                end = min(end, duration)
            if end - start < 400:
                raise _S.WBError("VALIDATION", "切片至少要 0.4 秒", msg_code="err.CLIP_TOO_SHORT")
            if (start, end) != (int(current["start_ms"]), int(current["end_ms"])):
                fields["start_ms"] = start
                fields["end_ms"] = end
                notes = dict(current.get("notes") or {})
                notes["edited_ms"] = True
                fields["notes"] = notes
        if title is not None:
            fields["title"] = str(title).strip()[:80]
        if score is not None:
            fields["score"] = max(0, min(100, int(score)))
        if status:
            if status not in ("draft", "locked", "rejected"):
                raise _S.WBError("VALIDATION", "状态只能是 draft / locked / rejected")
            fields["status"] = status
        if parent_id is not None:
            if parent_id == "":
                fields["parent_id"] = None
            else:
                parent = self.repo.candidate_get(parent_id)
                if (
                    not parent
                    or str(parent.get("project_id")) != str(current["project_id"])
                    or str(parent.get("kind")) != "segment"
                ):
                    raise _S.WBError("VALIDATION", "parent_id 必须指向同项目存在的 segment 章节")
                if parent_id == id:
                    raise _S.WBError("VALIDATION", "parent_id 不能指向自身")
                fields["parent_id"] = parent_id
        if subtitle is not None:
            # notes 是同一个 dict：前面分支可能已经写过 edited_ms，这里不能覆盖，
            # 所以先取 fields 里那份（若有）再补 subtitle，而不是重新 dict(current)。
            notes = dict(fields.get("notes") or current.get("notes") or {})
            cleaned = str(subtitle).strip()
            if cleaned:
                notes["subtitle"] = cleaned
            else:
                # 显式清空：键要删掉，留空串会让 _candidate_row 的回退链
                # 落到 summary/description 上，等于清不掉。
                notes.pop("subtitle", None)
            fields["notes"] = notes
        row = self.repo.candidate_update(id, **fields) if fields else current
        self.events.emit_now("clip.updated", {"project_id": row["project_id"], "reason": "update"})
        return {"candidate": row}

    def clip_create(
        self,
        project_id: str = "",
        kind: str = "highlight",
        start_ms: int = 0,
        end_ms: int = 0,
        title: str = "",
        align: str = "",
        subtitle: str = "",
    ) -> dict[str, Any]:
        duration = self._clip_duration(project_id)
        if kind not in _S.clipper.RANGES:
            raise _S.WBError("VALIDATION", "类型只能是 " + " / ".join(_S.clipper.RANGES))
        start = int(start_ms)
        end = int(end_ms)
        if align:
            if align != "frame":
                raise _S.WBError("VALIDATION", "align 只支持 frame")
            frame_ms = self._clip_frame_ms(project_id)
            start = self._snap_frame(start, frame_ms)
            end = self._snap_frame(end, frame_ms)
        start = max(0, start)
        if duration:
            start = min(start, max(0, duration - 400))
            end = min(end, duration)
        if end - start < 400:
            raise _S.WBError("VALIDATION", "切片至少要 0.4 秒", msg_code="err.CLIP_TOO_SHORT")
        row = self.repo.candidate_insert(
            project_id,
            kind=kind,
            start_ms=start,
            end_ms=end,
            title=str(title).strip()[:80] or "手动切片",
            reason="手动新建",
            source="manual",
            notes={
                "raw_start_ms": start,
                "raw_end_ms": end,
                "boundary": "",
                "manual": True,
                **({"subtitle": str(subtitle).strip()} if str(subtitle).strip() else {}),
            },
        )
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "create"})
        return {"candidate": row}

    def clip_delete(self, id: str = "", cascade: bool = False) -> dict[str, Any]:
        """删候选。

        决策 #6：删大章给两种语义。``cascade=False``（默认）只删当前节点，直接子节点
        ``parent_id`` 置 None 上浮；``cascade=True`` 级联删未锁定的后代，**已锁定的
        子节点保留并上浮**——锁就是「别动我」的意思，级联也不许越过它。
        两种模式都返回 ``deleted`` 计数与 ``skipped``（因锁定而保留）计数。
        """
        current = self.repo.candidate_get(id)
        if not current:
            raise _S.WBError("NOT_FOUND", "找不到这个候选", msg_code="err.CLIP_CANDIDATE_NOT_FOUND")
        project_id = str(current["project_id"])
        deleted_ids: list[str] = [id]
        skipped_ids: list[str] = []
        if cascade:
            # 逐层下探：每一层都把「已锁定」的节点留在原地并断开与待删父节点的挂靠。
            # visited 防环（脏数据里出现 A→B→A 时不能无限转）。
            visited: set[str] = {id}
            frontier = [str(child["id"]) for child in self._clip_children(project_id, id)]
            while frontier:
                next_frontier: list[str] = []
                for child_id in frontier:
                    if child_id in visited:
                        continue
                    visited.add(child_id)
                    node = self.repo.candidate_get(child_id)
                    if not node:
                        continue
                    if str(node.get("status") or "") == "locked":
                        skipped_ids.append(child_id)
                        continue
                    deleted_ids.append(child_id)
                    next_frontier.extend(
                        str(grand["id"]) for grand in self._clip_children(project_id, child_id)
                    )
                frontier = next_frontier
        # 先断开存活节点的挂靠，再删节点：顺序反了会留下指向已删 id 的 parent_id。
        # 必须覆盖**整棵树**里所有 parent_id 落在 deleted_ids 上的存活节点，不能只看
        # 直接子节点——三级树里「大章 → 小节（被删）→ 高光（locked）」的孙节点
        # 从来不是大章的直接子节点，只看 children 会把它指向已删的小节。
        deleted_set = set(deleted_ids)
        for row in self.repo.candidate_list(project_id):
            row_id = str(row.get("id"))
            if row_id in deleted_set:
                continue
            if str(row.get("parent_id") or "") in deleted_set:
                self.repo.candidate_update(row_id, parent_id=None)
        for candidate_id in deleted_ids:
            self.repo.candidate_delete(candidate_id)
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "delete"})
        return {
            "deleted": id,
            "deleted_count": len(deleted_ids),
            "skipped": skipped_ids,
            "skipped_count": len(skipped_ids),
            "cascade": bool(cascade),
        }

    def _clip_leaf_segments(
        self,
        project_id: str,
        row: dict[str, Any],
        *,
        _seen: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        """递归展平出 row 下的叶子 segment（无子 segment 的 segment 自身）。

        严格 2 级树下叶子就是子小节；历史遗留 3 级树也能拿到孙节点而不丢章。
        叶子按 start_ms 稳定排序，按 id 去重。
        """
        seen = _seen if _seen is not None else set()
        row_id = str(row.get("id") or "")
        if not row_id or row_id in seen:
            return []
        seen.add(row_id)
        sub_segments = [
            child
            for child in self._clip_children(project_id, row_id)
            if str(child.get("kind")) == "segment"
        ]
        if not sub_segments:
            return [row]
        sub_segments.sort(key=lambda r: (int(r.get("start_ms") or 0), int(r.get("end_ms") or 0)))
        leaves: list[dict[str, Any]] = []
        out_seen: set[str] = set()
        for child in sub_segments:
            for leaf in self._clip_leaf_segments(project_id, child, _seen=seen):
                lid = str(leaf.get("id") or "")
                if lid and lid not in out_seen:
                    out_seen.add(lid)
                    leaves.append(leaf)
        return leaves

    def _clip_chapter_source_rows(
        self,
        project_id: str,
        candidate: dict[str, Any],
        *,
        ranges: list[dict[str, Any]],
        prefer_children: bool = False,
    ) -> list[dict[str, Any]]:
        """这一条切片里出现的章节，**源片坐标**、按起点排好。

        三种来源，语义完全不同：

        1. 合并导出（候选带 merged_from）→ 有子 segment 的源候选展平取其叶子
           子小节，无子 segment 的取源候选自身，按 id 去重；
        2. 候选本身是 segment（章节/小节）→ 它自己 + 它的叶子子小节（或仅叶子）。
        3. 候选是 highlight / 自定义主题 → 它本身没有章节语义，取时间上覆盖到的。

        这里只回源片坐标，**不做时间轴映射**：映射有两种用途（HUD 事件走
        remap_chapters_to_timeline、章节文本走 map_chapters_to_timeline），
        两者对短章的处理不同，所以映射交给各自的调用方。
        """
        child_segments = [
            row
            for row in self._clip_children(project_id, str(candidate["id"]))
            if str(row.get("kind")) == "segment"
        ]
        children = [
            row
            for row in (self._clip_leaf_segments(project_id, candidate) if child_segments else [])
            if str(row.get("id") or "") != str(candidate.get("id") or "")
        ] or child_segments
        source_rows: list[dict[str, Any]] = []
        merged_from = [str(x) for x in (candidate.get("merged_from") or [])]
        if str(candidate.get("chapter_scope") or "") == "project":
            # 整片合成体：章节就是项目里的顶层 segment，别再把合成体自己算进去。
            source_rows = [
                row
                for row in self.repo.candidate_list(project_id)
                if str(row.get("kind")) == "segment" and not row.get("parent_id")
            ]
            source_rows.sort(key=lambda r: int(r.get("start_ms") or 0))
            # 整片合成体导出平台章节元数据最多 10 条：取时长最长的前 10 章，再按时间排序。
            # 普通项目范围预览/压缩（clip.chapters.text / compact）仍须看到全部 12 章。
            is_whole_candidate = str(candidate.get("id") or "") == f"whole_{project_id}" and bool(candidate.get("merged_from"))
            if is_whole_candidate and len(source_rows) > 10:
                picked = sorted(
                    source_rows,
                    key=lambda r: (-(int(r.get("end_ms") or 0) - int(r.get("start_ms") or 0)), str(r.get("id") or "")),
                )[:10]
                source_rows = sorted(picked, key=lambda r: int(r.get("start_ms") or 0))
        elif merged_from:
            added: set[str] = set()
            for cid in merged_from:
                row = self.repo.candidate_get(cid)
                if not row:
                    continue
                row_pid = str(row.get("project_id") or project_id)
                sub_segments = [
                    child
                    for child in self._clip_children(row_pid, cid)
                    if str(child.get("kind")) == "segment"
                ]
                expanded = self._clip_leaf_segments(row_pid, row) if sub_segments else [row]
                for item in expanded or [row]:
                    iid = str(item.get("id") or "")
                    if iid and iid not in added:
                        added.add(iid)
                        source_rows.append(item)
        elif str(candidate.get("kind")) == "segment":
            source_rows = children if (prefer_children and children) else [candidate, *children]
        else:
            for row in self.repo.candidate_list(project_id):
                if str(row.get("kind")) != "segment":
                    continue
                if not self._clip_overlaps(row, ranges):
                    continue
                source_rows.append(row)
            if not source_rows:
                source_rows = children
        rows = [
            {
                "title": str(row.get("title") or "章节").strip()[:80] or "章节",
                "subtitle": str(row.get("subtitle") or ""),
                "start_ms": int(row.get("start_ms") or 0),
                "end_ms": int(row.get("end_ms") or 0),
            }
            for row in source_rows
        ]
        rows.sort(key=lambda item: item["start_ms"])
        return rows

    def _clip_chapter_slots(
        self,
        project_id: str,
        candidate: dict[str, Any],
        *,
        ranges: list[dict[str, Any]],
        crossfade_ms: int,
        prefer_children: bool = False,
    ) -> list[dict[str, Any]]:
        """这一条切片里的章节，按**成片时间轴**排好（给章节文本/元数据用）。

        返回的每项带 index/title/subtitle/start_ms/end_ms，时间已经是成片时间轴
        （多段拼接时按累计时长重映射），不是源片时间。

        **HUD 事件不走这里**：卡片的时长规则（大卡夹紧、角标续接）由
        hud_overlay.remap_chapters_to_timeline 自己算，多绕一层只会得到两套口径。
        """
        from video_workbench.core import chapters_export, hud_overlay

        def _map_rows(raw_rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
            # 多段拼接必须走 map_chapters_to_timeline，否则第二段往后的章节卡会全部
            # 提前到错误位置（源片时间是连续的，成片时间是累计的）。
            if len(ranges) > 1:
                # 必须喂**普通 dict**：`map_chapters_to_timeline` 内部的 `_coerce_chapter`
                # 只认 dict 或 (start, end, title) 序列，`ChapterHudEntry` 是 dataclass，
                # 会被当成不认识的东西直接丢掉 → 返回空列表，章节卡一张都出不来。
                entries = [
                    {
                        "start_ms": row["start_ms"],
                        "end_ms": row["end_ms"],
                        "title": row["title"],
                        "subtitle": row["subtitle"],
                    }
                    for row in raw_rows
                ]
                mapped = hud_overlay.map_chapters_to_timeline(
                    entries,
                    ranges,
                    crossfade_ms=crossfade_ms,
                )
                built = [
                    {
                        "title": str(slot.title),
                        "subtitle": str(slot.subtitle),
                        "start_ms": int(slot.start_ms),
                        "end_ms": int(slot.start_ms) + int(slot.span_ms),
                    }
                    for slot in mapped
                ]
            else:
                start0 = int(ranges[0]["start_ms"])
                stop0 = int(ranges[0]["end_ms"])
                built = [
                    {
                        "title": row["title"],
                        "subtitle": row["subtitle"],
                        "start_ms": max(0, row["start_ms"] - start0),
                        "end_ms": max(0, min(row["end_ms"], stop0) - start0),
                    }
                    for row in raw_rows
                ]
            return [slot for slot in built if slot["end_ms"] > slot["start_ms"]]

        raw = self._clip_chapter_source_rows(
            project_id, candidate, ranges=ranges, prefer_children=prefer_children
        )
        slots = _map_rows(raw)
        if not slots and prefer_children and str(candidate.get("kind")) == "segment":
            fallback_row = {
                "title": str(candidate.get("title") or "章节").strip()[:80] or "章节",
                "subtitle": str(candidate.get("subtitle") or ""),
                "start_ms": int(candidate.get("start_ms") or 0),
                "end_ms": int(candidate.get("end_ms") or 0),
            }
            slots = _map_rows([fallback_row])
        return chapters_export.normalize_slots(slots)

    @staticmethod
    def _clip_overlaps(row: dict[str, Any], ranges: list[dict[str, Any]]) -> bool:
        """候选行与给定区间集合是否在时间上相交。"""
        row_ranges = row.get("ranges") or [
            {"start_ms": int(row.get("start_ms") or 0), "end_ms": int(row.get("end_ms") or 0)}
        ]
        for outer in row_ranges:
            for inner in ranges:
                left = int(outer["start_ms"]) < int(inner["end_ms"])
                right = int(outer["end_ms"]) > int(inner["start_ms"])
                if left and right:
                    return True
        return False
