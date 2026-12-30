"""长录播 REDUCE 全空/整片单章时的确定性聚类兜底。

独立成模块以守住文件行数棘轮；由 clip_longform_balance.rebalance_top_chapters 按需调用。
"""

from __future__ import annotations

from typing import Any, Sequence

from video_workbench.core import chapters_export


def cluster_candidates_fallback(
    candidates: Sequence[dict[str, Any]],
    *,
    max_count: int = chapters_export.BILIBILI_CHAPTER_MAX_COUNT,
    fallback_title: str = "全片",
) -> list[dict[str, Any]]:
    """按时间目标跨度聚类小节为 ≤max_count 章，并同步 chapter_key 回写。"""
    from video_workbench.core.clip_longform_balance import (
        DEFAULT_MIN_TARGET_SPAN_MS,
        _build_synthetic_meta,
        compact_top_chapters,
        split_section_run,
        sync_candidate_chapter_keys,
    )

    limit = max(1, int(max_count))
    if not candidates:
        return []
    order = sorted(
        range(len(candidates)),
        key=lambda i: (int(candidates[i].get("start_ms") or 0), i),
    )
    total_start = min(int(candidates[i].get("start_ms") or 0) for i in order)
    total_end = max(int(candidates[i].get("end_ms") or 0) for i in order)
    total_span = max(1, total_end - total_start)
    target_span = max(DEFAULT_MIN_TARGET_SPAN_MS, total_span // limit)
    pieces = split_section_run(order, candidates, target_span=target_span, min_parts=2)
    chapters: list[dict[str, Any]] = []
    for sub_idx in pieces:
        members = [candidates[i] for i in sub_idx]
        start = min(int(m.get("start_ms") or 0) for m in members)
        end = max(int(m.get("end_ms") or 0) for m in members)
        if end <= start:
            continue
        meta = _build_synthetic_meta(members, fallback=fallback_title)
        tags: list[str] = []
        for item in members:
            for tag in item.get("tags") or []:
                text = str(tag)[:20]
                if text and text not in tags:
                    tags.append(text)
        origins = {
            str((m.get("notes") or {}).get("origin") or m.get("origin") or "rule")
            for m in members
        }
        chapters.append(
            {
                "start_ms": start,
                "end_ms": end,
                "title": meta["title"],
                "thesis": meta["thesis"],
                "subtitle": meta["subtitle"],
                "tags": tags[:6],
                "score": max(0, min(100, int(meta.get("score") or 50))),
                "continues_from_prev": False,
                "continues_to_next": False,
                "origin": "llm" if "llm" in origins else "rule",
                "tier": "chapter",
                "section_indexes": list(sub_idx),
            }
        )
    if len(chapters) > limit:
        chapters, _ = compact_top_chapters(chapters, max_count=limit)
    for key, chapter in enumerate(chapters):
        chapter["chapter_key"] = key
    sync_candidate_chapter_keys(chapters, candidates)
    return chapters
