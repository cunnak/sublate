"""WorkbenchService handler mixin: clip_chapters."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any


class ClipChaptersMixin:
    def _clip_hud_events(
        self,
        project_id: str,
        candidate: dict[str, Any],
        *,
        ranges: list[dict[str, Any]],
        crossfade_ms: int,
        hud_mode: str,
        hud_style: str,
        hud_position: str,
        duration_sec: float,
        aspect: str = "16x9",
        source: str = "",
    ) -> list[dict[str, Any]]:
        """渲染章节卡 PNG，返回可直接喂给 exporter 的事件列表。

        **直接复用 hud_overlay.remap_chapters_to_timeline**，不在这里重写一套时长
        规则。那个函数是「大卡 → 迷你角标」两种模式的唯一 owner：

        - chapter_card：每章开头弹一张大卡，之后不显示；
        - card_and_badge：大卡之后接迷你角标，一直续到下一章起点或片尾，剩余
          不足 200ms 就不画；短章的大卡夹紧到本章长度，绝不越界压下一章。

        自己再算一遍必然漏掉其中一条——上一版「chapter_card 渲成了角标、
        card_and_badge 根本没生成角标」正是这么来的。

        PNG 落在 cache_root/hud/<candidate_id>/ 下：同一候选重复导出命中同一批文件
        （覆盖写，字节稳定），不会把 cache 撑爆。
        """
        from video_workbench.core import hud_overlay

        rows = self._clip_chapter_source_rows(
            project_id, candidate, ranges=ranges, prefer_children=True
        )
        out_dir = _S.Path(self.cfg.cache_root) / "hud" / str(candidate["id"])
        out_dir.mkdir(parents=True, exist_ok=True)
        width, height = self._clip_hud_frame_size(aspect, source)

        def _render(source_rows: list[dict[str, Any]]) -> list[Any]:
            if not source_rows:
                return []
            return hud_overlay.remap_chapters_to_timeline(
                [
                    {
                        "start_ms": row["start_ms"],
                        "end_ms": row["end_ms"],
                        "title": row["title"],
                        "subtitle": row["subtitle"],
                    }
                    for row in source_rows
                ],
                ranges,
                crossfade_ms=crossfade_ms,
                mode=hud_mode,
                duration_ms=int(max(1.0, float(duration_sec)) * 1000),
                style=hud_style,
                position=hud_position,
                width=width,
                height=height,
                out_dir=out_dir,
            )

        events = _render(rows)
        # 子小节被去水剪空（或被 prefer_children 全部滤掉）时回落父大章自身出 01，
        # 与 _clip_chapter_slots 的 fallback 口径一致，绝不空卡或跳号。
        if not events and str(candidate.get("kind")) == "segment":
            events = _render(
                [
                    {
                        "title": str(candidate.get("title") or "章节").strip()[:80] or "章节",
                        "subtitle": str(candidate.get("subtitle") or ""),
                        "start_ms": int(candidate.get("start_ms") or 0),
                        "end_ms": int(candidate.get("end_ms") or 0),
                    }
                ]
            )
        if not events:
            return []
        return [
            {
                # 大卡与角标是两种东西，前端/结果统计必须能分开数：
                # card_and_badge 下一章会出 2 个事件，混成一个数看不出对不对。
                # 兼容新短名（001_pill.png）与历史缓存名（01_pill_标题.png）。
                "kind": "badge" if "_pill" in _S.Path(str(event.image_path)).stem else "card",
                "image_path": str(event.image_path),
                "x": int(event.x),
                "y": int(event.y),
                "start_ms": int(event.start_ms),
                "end_ms": int(event.end_ms),
                # fade 必须带出去：丢了两件事会坏——角标的短淡变会变成长淡变
                # （看着像闪烁），短章大卡的淡出窗口会被 enable 硬切（卡片突然
                # 消失而不是淡出）。
                "fade_in_ms": int(event.fade_in_ms),
                "fade_out_ms": int(event.fade_out_ms),
                "layer": "hud",
            }
            for event in events
        ]

    def _clip_hud_frame_size(self, aspect: str, source: str = "") -> tuple[int, int]:
        """HUD 卡片要按**成片画幅**渲染，否则位置和尺寸都会错。

        - 竖屏：成片固定 1080×1920（reframe 的输出尺寸），不看源片。
        - 横屏：成片跟源片同尺寸。**必须探真实宽高**——1280×720 的源片用
          top_right 时，按 1920×1080 算出来的 x 会让卡片飞出画面外。
          探不到或探出非正数就回落 1920×1080。
        """
        if aspect == "9x16":
            return _S.reframe.WIDTH, _S.reframe.HEIGHT
        if source:
            try:
                info = self._ffmpeg.probe(source)
            except _S.WBError:
                info = None
            if info is not None:
                width = int(getattr(info, "width", 0) or 0)
                height = int(getattr(info, "height", 0) or 0)
                if width > 0 and height > 0:
                    return width, height
        return 1920, 1080

    def _clip_chapters_meta(
        self,
        project_id: str,
        candidate_id: str,
        chapter_rows: list[dict[str, Any]],
        *,
        total_ms: int,
    ) -> str:
        """写 ffmetadata 文件，返回路径；没有章节时返回空串。"""
        from video_workbench.core import chapters_export

        if not chapter_rows:
            return ""
        project = self.repo.project_get(project_id) or {}
        target = (
            _S.Path(str(project.get("root_dir") or "")) / "export" / f"chapters@{candidate_id}.txt"
        )
        target.parent.mkdir(parents=True, exist_ok=True)
        chapters_export.write_ffmetadata(target, chapter_rows, total_ms)
        return str(target)

    def _clip_children(self, project_id: str, parent_id: str) -> list[dict[str, Any]]:
        return [
            row
            for row in self.repo.candidate_list(project_id)
            if str(row.get("parent_id") or "") == str(parent_id)
        ]

    def clip_chapter_merge(
        self,
        project_id: str = "",
        section_ids: list[str] | None = None,
        title: str = "",
    ) -> dict[str, Any]:
        """把多个小节合并成一个大章（决策 #6 的手工合章）。

        约束：至少 2 条、同项目、全部是 ``segment``、不许重复 id、不许把某条的祖先
        也一起并进来（会成环）。新大章 ``parent_id=None``、``notes.tier="chapter"``，
        ``ranges`` 取各源有效去水区间的并集（保留水段空洞），起止取区间首尾。
        叶子小节直接回挂为 ``notes.tier="section"``；带子小节的源大章展平其叶子
        子小节挂到新大章下（严格 2 级树）并删除中间空壳，高光等非 segment 子节点
        一并迁到新大章。
        """
        return self._clip_merge_chapters_impl(project_id, section_ids, title, emit_event=True)

    def _clip_merge_chapters_impl(
        self,
        project_id: str,
        section_ids: list[str] | None,
        title: str,
        *,
        emit_event: bool = True,
        reason: str = "",
    ) -> dict[str, Any]:
        """clip_chapter_merge 的内部实现：emit_event=False 供批量收敛时抑制逐对事件。"""
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        wanted: list[str] = []
        for raw in section_ids or []:
            text = str(raw or "").strip()
            if text and text not in wanted:
                wanted.append(text)
        if len(wanted) < 2:
            raise _S.WBError("VALIDATION", "合章至少要选 2 个小节")
        rows: list[dict[str, Any]] = []
        for section_id in wanted:
            row = self.repo.candidate_get(section_id)
            if not row:
                raise _S.WBError("NOT_FOUND", f"找不到小节 {section_id}")
            if str(row.get("project_id")) != str(project_id):
                raise _S.WBError("VALIDATION", "只能合并同一个项目里的小节")
            if str(row.get("kind")) != "segment":
                raise _S.WBError("VALIDATION", "只有 segment 小节可以合并成大章")
            rows.append(row)
        chosen = {str(row["id"]) for row in rows}
        for row in rows:
            # 祖先环检查：被并节点不能是另一个被并节点的父/祖父……
            seen: set[str] = set()
            cursor = str(row.get("parent_id") or "")
            while cursor:
                if cursor in chosen:
                    raise _S.WBError("VALIDATION", "不能把某条小节的上级节点一起合并进来")
                if cursor in seen:
                    break
                seen.add(cursor)
                parent = self.repo.candidate_get(cursor)
                cursor = str((parent or {}).get("parent_id") or "")
        rows.sort(key=lambda r: (int(r.get("start_ms") or 0), int(r.get("end_ms") or 0)))
        raw_ranges: list[dict[str, Any]] = []
        for row in rows:
            row_ranges = row.get("ranges") or [
                {"start_ms": int(row.get("start_ms") or 0), "end_ms": int(row.get("end_ms") or 0)}
            ]
            raw_ranges.extend(
                {"start_ms": int(seg["start_ms"]), "end_ms": int(seg["end_ms"])}
                for seg in row_ranges
            )
        merged_ranges = _S.clip_ranges.normalize_ranges(raw_ranges)
        if not merged_ranges:
            raise _S.WBError("VALIDATION", "这些小节的区间没有有效时长")
        start = int(merged_ranges[0]["start_ms"])
        end = int(merged_ranges[-1]["end_ms"])
        merged_title = str(title or "").strip()[:80]
        if not merged_title:
            first = str(rows[0].get("title") or "").strip()
            last = str(rows[-1].get("title") or "").strip()
            merged_title = (
                f"{first or '小节'} 等 {len(rows)} 节" if not last else f"{first} → {last}"
            )
            merged_title = merged_title[:80]
        scores = [int(row.get("score") or 0) for row in rows]
        chapter = self.repo.candidate_insert(
            project_id,
            kind="segment",
            start_ms=start,
            end_ms=end,
            score=max(scores) if scores else 0,
            title=merged_title,
            reason=str(reason or "").strip() or f"手工合并 {len(rows)} 个小节",
            source="manual",
            notes={
                "origin": "manual",
                "tier": "chapter",
                "mode": "manual_merge",
                "section_ids": [str(row["id"]) for row in rows],
            },
            ranges=merged_ranges,
        )
        updated: list[dict[str, Any]] = []
        updated_ids: set[str] = set()
        shell_ids: set[str] = set()
        new_chapter_id = str(chapter["id"])

        def _promote_segment(node: dict[str, Any]) -> None:
            nid = str(node["id"])
            if nid in updated_ids:
                return
            updated_ids.add(nid)
            notes = dict(node.get("notes") or {})
            notes["tier"] = "section"
            notes.pop("chapter_key", None)
            fresh = self.repo.candidate_update(nid, parent_id=new_chapter_id, notes=notes)
            updated.append(fresh or node)

        for row in rows:
            row_pid = str(row.get("project_id") or project_id)
            direct = self._clip_children(row_pid, str(row["id"]))
            sub_segments = [c for c in direct if str(c.get("kind")) == "segment"]
            if not sub_segments:
                # 被合并节点本身是叶子小节：直接保留为 M 下的直接子 section。
                _promote_segment(row)
                continue
            # 大章带下级 segment：先在原树上收集全部空壳，再把叶子挂到 M（若先迁走
            # 叶子，BFS 会因查不到子节点把中间壳误判成叶子而残留孤儿）。
            frontier = [str(c["id"]) for c in sub_segments]
            visited: set[str] = {str(row["id"])}
            row_shells: set[str] = {str(row["id"])}
            while frontier:
                next_frontier = []
                for cid in frontier:
                    if cid in visited:
                        continue
                    visited.add(cid)
                    kids = [
                        k
                        for k in self._clip_children(row_pid, cid)
                        if str(k.get("kind")) == "segment"
                    ]
                    if kids:
                        row_shells.add(cid)
                        next_frontier.extend(str(k["id"]) for k in kids)
                frontier = next_frontier
            shell_ids.update(row_shells)
            for leaf in self._clip_leaf_segments(row_pid, row):
                if str(leaf["id"]) not in row_shells:
                    _promote_segment(leaf)

        # 迁移所有仍挂在待删壳上的非 segment 子节点（如 highlight），防孤儿或误删。
        for candidate_row in self.repo.candidate_list(project_id):
            parent_id = str(candidate_row.get("parent_id") or "")
            cid = str(candidate_row.get("id") or "")
            if (
                parent_id in shell_ids
                and cid not in shell_ids
                and str(candidate_row.get("kind")) != "segment"
            ):
                self.repo.candidate_update(cid, parent_id=new_chapter_id)

        updated.sort(key=lambda r: (int(r.get("start_ms") or 0), int(r.get("end_ms") or 0)))
        chapter_notes = dict(chapter.get("notes") or {})
        chapter_notes["section_ids"] = [str(r["id"]) for r in updated]
        self.repo.candidate_update(new_chapter_id, notes=chapter_notes)
        for shell_id in sorted(shell_ids):
            self.repo.candidate_delete(shell_id)
        chapter = self.repo.candidate_get(new_chapter_id) or chapter
        if emit_event:
            self.events.emit_now(
                "clip.updated", {"project_id": project_id, "reason": "chapter_merge"}
            )
        return {
            "candidate": chapter,
            "chapter": chapter,
            "merged": len(updated),
            "sections": updated,
        }

    def clip_hud_preview(
        self,
        project_id: str = "",
        candidate_id: str = "",
        index: int = 1,
        title: str = "",
        subtitle: str = "",
        hud_mode: str = "chapter_card",
        hud_style: str = "dark",
        hud_position: str = "top_left",
        aspect: str = "16x9",
    ) -> dict[str, Any]:
        """只读：渲一张章节卡 PNG 落 cache，返回路径与尺寸。

        给设置页做「所见即所得」：用户改样式/位置/文案，前端调这个拿图，
        不必先导出一条片子才知道卡片长什么样。
        """
        from video_workbench.core import hud_overlay

        if hud_mode not in hud_overlay.HUD_MODES:
            raise _S.WBError("VALIDATION", "章节卡模式只能是 " + " / ".join(hud_overlay.HUD_MODES))
        if hud_style not in hud_overlay.HUD_STYLES:
            raise _S.WBError("VALIDATION", "章节卡样式只能是 " + " / ".join(hud_overlay.HUD_STYLES))
        if hud_position not in hud_overlay.HUD_POSITIONS:
            raise _S.WBError("VALIDATION", "章节卡位置只能是 " + " / ".join(hud_overlay.HUD_POSITIONS))
        aspect = _S.exporter.normalize_aspect(aspect)
        # 文案优先用调用方给的；没给就从候选的 subtitle 兜底，再没有就用标题。
        if candidate_id and not (title and subtitle):
            row = self.repo.candidate_get(candidate_id)
            if row:
                title = title or str(row.get("title") or "")
                subtitle = subtitle or str(row.get("subtitle") or "")
        entry = hud_overlay.ChapterHudEntry(int(index) or 1, title or "章节标题", subtitle)
        if aspect == "9x16":
            width, height = _S.reframe.WIDTH, _S.reframe.HEIGHT
        else:
            width, height = 1920, 1080
        # 两种模式的主图都是**大卡**：card_and_badge 是「大卡 + 角标」，不是
        # 「只有角标」。上一版把 chapter_card 渲成角标、把 card_and_badge 也
        # 只渲一张卡，前端拿到的预览和成片对不上。
        image, x, y = hud_overlay.render_chapter_card(
            entry, width=width, height=height, style=hud_style, position=hud_position
        )
        out_dir = _S.Path(self.cfg.cache_root) / "hud" / "preview"
        out_dir.mkdir(parents=True, exist_ok=True)
        name = f"preview-{hud_mode}-{hud_style}-{hud_position}-{aspect}.png"
        target = out_dir / name
        image.save(target)
        badge_path = ""
        badge_width = 0
        badge_height = 0
        badge_x = 0
        badge_y = 0
        if hud_mode == "card_and_badge":
            pill, badge_x, badge_y = hud_overlay.render_mini_pill(
                entry, width=width, height=height, style=hud_style, position=hud_position
            )
            badge_target = out_dir / f"preview-badge-{hud_style}-{hud_position}-{aspect}.png"
            pill.save(badge_target)
            badge_path = str(badge_target)
            badge_width = int(pill.width)
            badge_height = int(pill.height)
        return {
            "path": str(target),
            # 画幅与卡片要分开报：`render_*` 返回的是**卡片本身**（贴图），
            # 不是整幅画布。混成一个字段会让前端把卡片按画幅缩放。
            "canvas_width": int(width),
            "canvas_height": int(height),
            "card_width": int(image.width),
            "card_height": int(image.height),
            "x": int(x),
            "y": int(y),
            "mode": hud_mode,
            "style": hud_style,
            "position": hud_position,
            "aspect": aspect,
            # 角标只在 card_and_badge 下存在；chapter_card 明确回空串 + 0，
            # 前端不用再猜「这个字段是不是没实现」。
            "badge_path": badge_path,
            "badge_width": badge_width,
            "badge_height": badge_height,
            "badge_x": int(badge_x),
            "badge_y": int(badge_y),
            "description": hud_overlay.describe(
                mode=hud_mode,
                style=hud_style,
                position=hud_position,
                duration_ms=int(hud_overlay.HUD_DEFAULT_DURATION_SEC * 1000),
                chapter_count=1,
            ),
        }
