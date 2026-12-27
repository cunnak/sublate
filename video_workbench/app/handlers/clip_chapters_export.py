"""WorkbenchService handler mixin: clip_chapters_export."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S
from video_workbench.core import chapters_export

if TYPE_CHECKING:
    from typing import Any


class ClipChaptersExportMixin:
    def _clip_whole_project_candidate(self, project_id: str) -> dict[str, Any]:
        """整片范围的合成候选：把所有顶层章节按时间摊成一条。

        「顶层」的判据是 `parent_id` 为空——有父节点的小节属于它父章的区间，
        再算一遍会让同一段时间出现两张卡/两行文本。若项目里所有 segment 都有
        父节点（分章数据是纯两级），退回按时间去重，至少不会空手而归。

        这里只造一个形状与候选同构的 dict，好让它走同一个 `_clip_chapter_slots`。
        """
        rows = [
            row for row in self.repo.candidate_list(project_id) if str(row.get("kind")) == "segment"
        ]
        if not rows:
            raise _S.WBError("CONFLICT", "这个项目还没有章节", msg_code="err.CLIP_HUD_NO_CHAPTERS")
        top = [row for row in rows if not row.get("parent_id")]
        picked = top or rows
        picked.sort(key=lambda r: int(r.get("start_ms") or 0))
        flat: list[dict[str, Any]] = []
        for row in picked:
            row_ranges = row.get("ranges") or [
                {"start_ms": int(row["start_ms"]), "end_ms": int(row["end_ms"])}
            ]
            for seg in row_ranges:
                flat.append({"start_ms": int(seg["start_ms"]), "end_ms": int(seg["end_ms"])})
        project = self.repo.project_get(project_id) or {}
        merged = dict(picked[0])
        merged["id"] = str(picked[0]["id"])
        merged["title"] = str(project.get("title") or "全片")
        merged["kind"] = "segment"
        merged["ranges"] = flat
        # merged_from 留空：这些章节是「整片」的自然组成，不是用户勾选合并的，
        # 设成非空会让 _clip_chapter_source_rows 走合并分支、丢掉子小节。
        merged["merged_from"] = []
        # 但必须显式标出「我是整片合成体」：否则 _clip_chapter_source_rows 会
        # 按「候选本身是 segment」处理，把 picked[0] 当章节、把它的 title
        # （上面刚改成项目名）也当成一章，输出「开场·上半 / HUD 项目」这种鬼东西。
        merged["chapter_scope"] = "project"
        merged["start_ms"] = min(int(s["start_ms"]) for s in flat)
        merged["end_ms"] = max(int(s["end_ms"]) for s in flat)
        return merged

    def _resolve_chapter_candidate(
        self,
        project_id: str,
        candidate: dict[str, Any],
    ) -> dict[str, Any]:
        """将当前选中候选向上追溯到所属顶层大章（用于「当前大章」章节空降简介）。

        1. 沿 parent_id 向上走（带 visited 防环），取沿途遇到的最高层 segment；
        2. 若链路里没有 segment（如无 parent_id 的孤立高光），按有效区间时间重叠
           优先匹配顶层大章（重叠毫秒降序、起点升序），无顶层大章时退回任意重叠
           segment；仍无匹配则保留原候选。
        """
        visited: set[str] = set()
        cur: dict[str, Any] | None = candidate
        top_segment: dict[str, Any] | None = None
        while cur is not None:
            cid = str(cur.get("id") or "")
            if cid:
                if cid in visited:
                    break
                visited.add(cid)
            if str(cur.get("kind") or "") == "segment":
                top_segment = cur
            parent_id = cur.get("parent_id")
            if not parent_id:
                break
            parent_id_str = str(parent_id)
            if parent_id_str in visited:
                break
            cur = self.repo.candidate_get(parent_id_str)
        if top_segment is not None:
            return top_segment

        target_ranges = _S.clip_ranges.normalize_ranges(
            candidate.get("ranges")
            or [
                {
                    "start_ms": int(candidate.get("start_ms") or 0),
                    "end_ms": int(candidate.get("end_ms") or 0),
                }
            ]
        )
        if not target_ranges:
            return candidate

        segments = [
            row
            for row in self.repo.candidate_list(project_id)
            if str(row.get("kind") or "") == "segment"
        ]
        top_segments = [row for row in segments if not row.get("parent_id")]
        pool = top_segments or segments

        best_row: dict[str, Any] | None = None
        best_key: tuple[int, int] | None = None
        for row in pool:
            row_ranges = _S.clip_ranges.normalize_ranges(
                row.get("ranges")
                or [
                    {
                        "start_ms": int(row.get("start_ms") or 0),
                        "end_ms": int(row.get("end_ms") or 0),
                    }
                ]
            )
            overlap_ms = 0
            for outer in row_ranges:
                o_start = int(outer["start_ms"])
                o_end = int(outer["end_ms"])
                for inner in target_ranges:
                    left = max(o_start, int(inner["start_ms"]))
                    right = min(o_end, int(inner["end_ms"]))
                    if right > left:
                        overlap_ms += right - left
            if overlap_ms <= 0:
                continue
            key = (-overlap_ms, int(row.get("start_ms") or 0))
            if best_key is None or key < best_key:
                best_key = key
                best_row = row
        return best_row or candidate

    def clip_chapters_text(
        self,
        project_id: str = "",
        candidate_id: str = "",
        candidate_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        """只读：章节清单 + B 站简介可直接粘贴的纯文本。

        不导出、不落盘、不改库。前端拿 `text` 塞进「复制简介」按钮，拿 `rows`
        渲列表。

        三种范围，优先级从高到低——前端三个按钮（全片 / 本节 / 已勾选合并）
        各对应一种，不需要自己算时间轴：

        1. candidate_ids 非空 → 与 `clip.export.merged` 同一份合并口径；
        2. candidate_id 非空 → 单候选（它自己 + 子小节，或它覆盖到的章节）；
        3. 只给 project_id → 全片：优先顶层大章（有子小节时子小节不算独立章），
           没有层级关系就按时间去重。
        """
        pid = project_id
        if candidate_ids:
            # 合并范围：先按与导出完全相同的方式捏出合成候选，再走同一套
            # chapter_slots。两处若各写一遍，用户看到的文本会和成片对不上。
            if not pid:
                first = self.repo.candidate_get(str(candidate_ids[0]))
                if first:
                    pid = str(first["project_id"])
            if not pid:
                raise _S.WBError("VALIDATION", "要指定项目")
            candidate = self._clip_merged_candidate(pid, list(candidate_ids))
        elif candidate_id:
            candidate = self.repo.candidate_get(candidate_id)
            if not candidate:
                raise _S.WBError(
                    "NOT_FOUND", "找不到这个候选", msg_code="err.CLIP_CANDIDATE_NOT_FOUND"
                )
            pid = pid or str(candidate["project_id"])
            candidate = self._resolve_chapter_candidate(pid, candidate)
        else:
            if not pid:
                raise _S.WBError("VALIDATION", "要指定项目或候选")
            candidate = self._clip_whole_project_candidate(pid)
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
        seam = self._multirange_seam_ms(self._clip_source_path(pid), ranges)
        slots = self._clip_chapter_slots(
            pid,
            candidate,
            ranges=ranges,
            crossfade_ms=seam,
            prefer_children=bool(candidate_id and not candidate_ids),
        )
        total = max(1, _S.clip_ranges.effective_duration_ms(ranges))
        from video_workbench.core import chapters_export

        lint = chapters_export.analyze_bilibili_chapters(slots)
        return {
            # 回显范围，前端不用猜这次算的是哪一种
            "scope": "merged" if candidate_ids else ("candidate" if candidate_id else "project"),
            "project_id": pid,
            "candidate_id": str(candidate["id"]),
            "candidate_ids": [str(cid) for cid in (candidate_ids or [])],
            "total_ms": total,
            "rows": chapters_export.chapter_rows(slots, total),
            "text": chapters_export.format_bilibili_chapters(slots),
            "truncated_count": lint["truncated_count"],
            "short_gap_count": lint["short_gap_count"],
            "over_limit_count": lint["over_limit_count"],
            "max_count": lint["max_count"],
        }

    @staticmethod
    def _clip_compact_pair_title(a: dict[str, Any], b: dict[str, Any]) -> str:
        ta = str(a.get("title") or "").strip()
        tb = str(b.get("title") or "").strip()
        if ta and tb and ta != tb:
            raw = f"{ta}·{tb}"
        else:
            raw = ta or tb or "章节"
        return _S.chapters_export.sanitize_bilibili_title(raw) or "章节"

    def _clip_merge_subsection_pair(
        self,
        project_id: str,
        left: dict[str, Any],
        right: dict[str, Any],
    ) -> dict[str, Any]:
        """把 right 小节并入 left 小节：保留去水 ranges 并集、迁走高光、删被吸收项。"""

        def _ranges_of(row: dict[str, Any]) -> list[dict[str, Any]]:
            return [
                {"start_ms": int(seg["start_ms"]), "end_ms": int(seg["end_ms"])}
                for seg in (
                    row.get("ranges")
                    or [{"start_ms": int(row["start_ms"]), "end_ms": int(row["end_ms"])}]
                )
            ]

        merged_ranges = _S.clip_ranges.normalize_ranges(_ranges_of(left) + _ranges_of(right))
        score_left = int(left.get("score") or 0)
        score_right = int(right.get("score") or 0)
        better, fallback = (left, right) if score_left >= score_right else (right, left)
        notes = dict(left.get("notes") or {})
        top_chapter = not str(left.get("parent_id") or "")
        notes["tier"] = "chapter" if top_chapter else "section"
        if not top_chapter:
            notes.pop("chapter_key", None)
        subtitle = str(better.get("subtitle") or notes.get("subtitle") or "").strip()
        if not subtitle:
            subtitle = str(fallback.get("subtitle") or "").strip()
        if subtitle:
            notes["subtitle"] = subtitle
        reason = (
            str(better.get("reason") or "").strip() or str(fallback.get("reason") or "").strip()
        )
        left_id = str(left["id"])
        right_id = str(right["id"])
        fields: dict[str, Any] = {
            "ranges": merged_ranges,
            "score": max(score_left, score_right),
            "title": self._clip_compact_pair_title(left, right),
            "notes": notes,
        }
        if reason:
            fields["reason"] = reason
        fresh = self.repo.candidate_update(left_id, **fields)
        for child in self._clip_children(project_id, right_id):
            self.repo.candidate_update(str(child["id"]), parent_id=left_id)
        self.repo.candidate_delete(right_id)
        return fresh

    def clip_chapters_compact(
        self,
        project_id: str = "",
        candidate_id: str = "",
        candidate_ids: list[str] | None = None,
        max_count: int = chapters_export.BILIBILI_CHAPTER_MAX_COUNT,
    ) -> dict[str, Any]:
        """一键合并相邻短章至 ≤max_count（Q2-A），绝不静默丢弃章节内容。

        三种范围与 clip.chapters.text 对齐；锁定（status == "locked"）章节不参与合并，
        merged 范围只在同一父大章内部合并相邻小节。幂等：数量已达标时不改库不发事件。
        """
        limit = int(max_count)
        if limit < 1:
            raise _S.WBError("VALIDATION", "max_count 必须 ≥ 1")

        def _is_locked(row: dict[str, Any]) -> bool:
            return str(row.get("status") or "") == "locked"

        def _sort_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
            return sorted(
                rows, key=lambda r: (int(r.get("start_ms") or 0), int(r.get("end_ms") or 0))
            )

        def _pair_duration(a: dict[str, Any], b: dict[str, Any]) -> int:
            raws: list[dict[str, int]] = []
            for row in (a, b):
                for seg in row.get("ranges") or [
                    {"start_ms": int(row["start_ms"]), "end_ms": int(row["end_ms"])}
                ]:
                    raws.append({"start_ms": int(seg["start_ms"]), "end_ms": int(seg["end_ms"])})
            return _S.clip_ranges.effective_duration_ms(_S.clip_ranges.normalize_ranges(raws))

        pid = project_id
        scope = "merged" if candidate_ids else ("candidate" if candidate_id else "project")
        section_parent_id = ""

        if scope == "merged":
            if not pid:
                first = self.repo.candidate_get(str(candidate_ids[0]))
                if first:
                    pid = str(first["project_id"])
            if not pid:
                raise _S.WBError("VALIDATION", "要指定项目")
            merged_items: list[dict[str, Any]] = []
            seen_ids: set[str] = set()
            for cid in candidate_ids or []:
                row = self.repo.candidate_get(str(cid))
                if not row:
                    raise _S.WBError("NOT_FOUND", f"找不到候选 {cid}")
                if str(row.get("project_id") or "") != pid:
                    raise _S.WBError("VALIDATION", "只能收敛同一个项目里的章节")
                sub_segments = [
                    child
                    for child in self._clip_children(pid, str(row["id"]))
                    if str(child.get("kind")) == "segment"
                ]
                expanded = self._clip_leaf_segments(pid, row) if sub_segments else [row]
                for leaf in expanded or [row]:
                    lid = str(leaf.get("id") or "")
                    if lid and lid not in seen_ids:
                        seen_ids.add(lid)
                        merged_items.append(leaf)
            items = _sort_rows(merged_items)
        elif scope == "candidate":
            candidate = self.repo.candidate_get(candidate_id)
            if not candidate:
                raise _S.WBError(
                    "NOT_FOUND", "找不到这个候选", msg_code="err.CLIP_CANDIDATE_NOT_FOUND"
                )
            pid = pid or str(candidate["project_id"])
            chapter_row = self._resolve_chapter_candidate(pid, candidate)
            section_parent_id = str(chapter_row["id"])
            items = [
                leaf
                for leaf in _sort_rows(self._clip_leaf_segments(pid, chapter_row))
                if str(leaf.get("id") or "") != section_parent_id
            ]
            if not items and str(chapter_row.get("kind") or "") == "segment":
                items = [chapter_row]
        else:
            if not pid:
                raise _S.WBError("VALIDATION", "要指定项目")
            items = _sort_rows(
                [
                    row
                    for row in self.repo.candidate_list(pid)
                    if str(row.get("kind")) == "segment" and not row.get("parent_id")
                ]
            )

        before_count = len(items)
        merged_pairs = 0
        deleted_ids: set[str] = set()
        merged_into: dict[str, str] = {}
        touched_parents: set[str] = set()
        if section_parent_id:
            touched_parents.add(section_parent_id)

        while len(items) > limit:
            eligible: list[tuple[int, int, dict[str, Any], dict[str, Any]]] = []
            if scope == "merged":
                groups: dict[str, list[dict[str, Any]]] = {}
                for item in items:
                    par = str(item.get("parent_id") or "")
                    groups.setdefault(par, []).append(item)
                for group_items in groups.values():
                    for idx in range(len(group_items) - 1):
                        a, b = group_items[idx], group_items[idx + 1]
                        if not _is_locked(a) and not _is_locked(b):
                            eligible.append((_pair_duration(a, b), idx, a, b))
            else:
                for idx in range(len(items) - 1):
                    a, b = items[idx], items[idx + 1]
                    same_parent = str(a.get("parent_id") or "") == str(b.get("parent_id") or "")
                    if same_parent and not _is_locked(a) and not _is_locked(b):
                        eligible.append((_pair_duration(a, b), idx, a, b))
            if not eligible:
                break
            _, _, a, b = min(
                eligible,
                key=lambda entry: (
                    entry[0],
                    int(entry[2].get("start_ms") or 0),
                    str(entry[2].get("id") or ""),
                ),
            )
            a_id, b_id = str(a["id"]), str(b["id"])
            if scope == "project":
                merged_result = self._clip_merge_chapters_impl(
                    pid,
                    [a_id, b_id],
                    self._clip_compact_pair_title(a, b),
                    emit_event=False,
                    reason="一键收敛合并 2 个小节",
                )
                new_row = merged_result["chapter"]
                new_id = str(new_row["id"])
                for cid in (a_id, b_id):
                    if self.repo.candidate_get(cid) is None:
                        deleted_ids.add(cid)
                        merged_into[cid] = new_id
            else:
                new_row = self._clip_merge_subsection_pair(pid, a, b)
                deleted_ids.add(b_id)
                merged_into[b_id] = str(new_row["id"])
                parent_key = str(new_row.get("parent_id") or "")
                if parent_key:
                    touched_parents.add(parent_key)
            items = _sort_rows(
                [new_row if str(x["id"]) == a_id else x for x in items if str(x["id"]) != b_id]
            )
            merged_pairs += 1

        after_count = len(items)
        if merged_pairs > 0:
            if scope != "project":
                for parent_id in sorted(touched_parents):
                    if not parent_id:
                        continue
                    p_row = self.repo.candidate_get(parent_id)
                    if not p_row:
                        continue
                    p_kids = _sort_rows(
                        [
                            c
                            for c in self._clip_children(pid, parent_id)
                            if str(c.get("kind")) == "segment"
                        ]
                    )
                    p_notes = dict(p_row.get("notes") or {})
                    p_notes["section_ids"] = [str(k["id"]) for k in p_kids]
                    self.repo.candidate_update(parent_id, notes=p_notes)
            self.events.emit_now("clip.updated", {"project_id": pid, "reason": "chapters_compact"})

        def _follow_survivor(cid: str) -> str:
            cur = cid
            seen_chain: set[str] = set()
            while cur in merged_into and cur not in seen_chain:
                seen_chain.add(cur)
                cur = merged_into[cur]
            return cur

        survivor_candidate_id = ""
        if scope == "candidate":
            if candidate_id in deleted_ids:
                resolved = _follow_survivor(candidate_id)
                survivor_candidate_id = (
                    resolved if self.repo.candidate_get(resolved) else section_parent_id
                )
            else:
                survivor_candidate_id = candidate_id
        elif scope == "project" and merged_pairs > 0:
            # project scope 合并后回填真实幸存的章节 id（items 为合并循环后的存活列表）
            for row in items:
                rid = str(row.get("id") or "")
                if rid and rid not in deleted_ids:
                    survivor_candidate_id = rid
                    break

        survivor_candidate_ids: list[str] = []
        if scope == "merged":
            for raw_id in candidate_ids or []:
                cid = str(raw_id)
                resolved = cid if cid not in deleted_ids else _follow_survivor(cid)
                if (
                    resolved
                    and resolved not in survivor_candidate_ids
                    and self.repo.candidate_get(resolved) is not None
                ):
                    survivor_candidate_ids.append(resolved)

        return {
            "scope": scope,
            "project_id": pid,
            "max_count": limit,
            "before_count": before_count,
            "after_count": after_count,
            "merged_pairs": merged_pairs,
            "remaining_over_limit": max(0, after_count - limit),
            "deleted_ids": sorted(deleted_ids),
            "survivor_candidate_id": survivor_candidate_id,
            "survivor_candidate_ids": survivor_candidate_ids,
        }
