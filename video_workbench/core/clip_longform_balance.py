"""长录播分章的时间提示解析、孤儿小节拆分与顶层大章全局重平衡。

从 `clip_longform.py` 拆出纯函数均衡层，避免单文件膨胀并集中解决两类长片退化：
1. >1h 录播中模型常输出 `HH:MM:SS`、秒数或块内相对毫秒，导致整块草稿被夹扁为空；
2. REDUCE 漏掉大段尾部小节或单章占比严重失衡时，避免整片空降章节停在前半段。
"""

from __future__ import annotations

import math
import re
from typing import Any, Sequence

from video_workbench.core import chapters_export

DEFAULT_MIN_TARGET_SPAN_MS = 600_000
SECONDS_MARGIN_MS = 60_000
SKEW_SHARE_THRESHOLD = 0.35
SKEW_TARGET_RATIO = 2.0
SKEW_MIN_SECTIONS = 4

_HMS_RE = re.compile(r"^(\d+):(\d{1,2}):(\d{1,2})(?:[.,](\d+))?$")
_MS_RE = re.compile(r"^(\d+):(\d{1,2})(?:[.,](\d+))?$")
_GENERIC_TITLE_RE = re.compile(r"^第\s*\d+(?:-\d+)?\s*[段章](?:（规则分章）|（规则候选）)?$")
_GENERIC_TITLES = frozenset({"未命名章节", "章节", "全片"})


# ------------------------------------------------------------------ 时间提示解析


def _frac_to_ms(frac: str | None) -> int:
    if not frac:
        return 0
    return int(round(float(f"0.{frac}") * 1000.0))


def _parse_raw_ms_or_number(raw: Any) -> tuple[float, bool] | None:
    """解析原始时间提示值，返回 ``(数值, 是否纯数字)``。

    纯数字允许进一步做「秒→毫秒」或「块内相对毫秒」纠偏；已带时间码格式
    （`HH:MM:SS(.mmm)` / `MM:SS(.mmm)`）或显式单位（`ms`/`s`/`秒`）的不再乘 1000。
    """
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        val = float(raw)
        return (val, True) if math.isfinite(val) and val >= 0 else None
    if not isinstance(raw, str):
        return None
    text = raw.strip().strip("[]（）()").strip()
    if not text:
        return None
    hms = _HMS_RE.match(text)
    if hms:
        h, m, s = int(hms.group(1)), int(hms.group(2)), int(hms.group(3))
        if m >= 60 or s >= 60:
            return None
        return float(((h * 3600) + (m * 60) + s) * 1000 + _frac_to_ms(hms.group(4))), False
    ms_match = _MS_RE.match(text)
    if ms_match:
        m, s = int(ms_match.group(1)), int(ms_match.group(2))
        if s >= 60:
            return None
        return float(((m * 60) + s) * 1000 + _frac_to_ms(ms_match.group(3))), False
    lower = text.lower()
    if lower.endswith("ms"):
        try:
            val = float(text[:-2].strip())
        except ValueError:
            return None
        return (val, False) if math.isfinite(val) and val >= 0 else None
    if lower.endswith("s") or text.endswith("秒"):
        try:
            val = float(text[:-1].strip())
        except ValueError:
            return None
        return (val * 1000.0, False) if math.isfinite(val) and val >= 0 else None
    try:
        val = float(text)
    except ValueError:
        return None
    return (val, True) if math.isfinite(val) and val >= 0 else None


def _in_seconds_window(val: float, window_start: int, window_end: int) -> bool:
    lo = int(window_start) - SECONDS_MARGIN_MS
    hi = int(window_end) + SECONDS_MARGIN_MS
    return val < int(window_start) and lo <= val * 1000.0 <= hi


def parse_time_hint_ms(raw: Any, window_start: int, window_end: int) -> int | None:
    """把模型输出的时间提示规整成绝对毫秒。

    支持：
    - `HH:MM:SS` / `MM:SS` / `HH:MM:SS.mmm` / `MM:SS.mmm` 时间码字符串；
    - 误输出为绝对秒数的数字（小于 window_start 且 ×1000 落在窗口 ±60s 内）；
    - 标准绝对毫秒数字。
    """
    parsed = _parse_raw_ms_or_number(raw)
    if parsed is None:
        return None
    val, is_numeric = parsed
    if is_numeric and _in_seconds_window(val, window_start, window_end):
        return int(round(val * 1000.0))
    return int(round(val))


def parse_chunk_time_hints(
    items: Sequence[dict[str, Any]],
    *,
    window_start: int,
    window_end: int,
) -> list[tuple[int, int] | None]:
    """整块级时间提示解析：统一按整块对绝对毫秒/块内相对毫秒/绝对秒三候选打分。

    避免单值启发式把首块正常毫秒（如 300..400ms 或 1000..300000ms）误乘 1000，
    同时能准确恢复首块绝对秒数、后续块绝对秒数与宽块（w_start < span）相对毫秒。
    """
    w_start = int(window_start)
    w_end = int(window_end)
    span = max(1, w_end - w_start)
    lo = float(w_start - SECONDS_MARGIN_MS)
    hi = float(w_end + SECONDS_MARGIN_MS)
    raw_parsed: list[tuple[tuple[float, bool] | None, tuple[float, bool] | None]] = []
    for item in items or []:
        raw_s = item.get("start_hint_ms", item.get("start_ms", w_start))
        raw_e = item.get("end_hint_ms", item.get("end_ms", w_end))
        raw_parsed.append((_parse_raw_ms_or_number(raw_s), _parse_raw_ms_or_number(raw_e)))

    valid_pairs = [
        (ps[0], ps[1], pe[0], pe[1])
        for ps, pe in raw_parsed
        if ps is not None and pe is not None
    ]
    if valid_pairs and w_end >= 120_000:
        def _block_stats(pairs: list[tuple[float, float]]) -> tuple[int, float]:
            inside = [(a, b) for a, b in pairs if lo <= a < b <= hi]
            if not inside:
                return 0, 0.0
            cov = min(1.0, (max(b for _, b in inside) - min(a for a, _ in inside)) / float(span))
            return len(inside), cov

        n_valid = len(valid_pairs)
        abs_ms_pairs = [(s, e) for s, _sn, e, _en in valid_pairs]
        abs_ms_in, abs_ms_cov = _block_stats(abs_ms_pairs)

        all_numeric = all(sn and en for _s, sn, _e, en in valid_pairs)
        abs_sec_pairs = [(s * 1000.0, e * 1000.0) for s, _sn, e, _en in valid_pairs]
        abs_sec_in, abs_sec_cov = _block_stats(abs_sec_pairs) if all_numeric else (0, 0.0)

        rel_ok = (
            w_start > 0
            and all(0.0 <= s < e <= float(span + SECONDS_MARGIN_MS) for s, _sn, e, _en in valid_pairs)
            and min(s for s, _sn, _e, _en in valid_pairs) < float(w_start)
        )
        rel_ms_pairs = [(s + w_start, e + w_start) for s, _sn, e, _en in valid_pairs]
        rel_ms_in, rel_ms_cov = _block_stats(rel_ms_pairs) if rel_ok else (0, 0.0)

        if abs_sec_in == n_valid and abs_sec_cov >= 0.5 and (abs_ms_in < n_valid or abs_ms_cov < 0.01):
            return [(int(round(ps[0] * 1000.0)), int(round(pe[0] * 1000.0))) if ps and pe else None for ps, pe in raw_parsed]
        if rel_ms_in == n_valid and abs_ms_in < n_valid and not (abs_sec_in == n_valid and abs_sec_cov >= 0.5 and rel_ms_cov < 0.01):
            return [(int(round(ps[0])) + w_start, int(round(pe[0])) + w_start) if ps and pe else None for ps, pe in raw_parsed]
        if abs_ms_in == n_valid:
            return [(int(round(ps[0])), int(round(pe[0]))) if ps and pe else None for ps, pe in raw_parsed]

    out: list[tuple[int, int] | None] = []
    for ps, pe in raw_parsed:
        if ps is None or pe is None:
            out.append(None)
            continue
        s_val, s_num = ps
        e_val, e_num = pe
        start = (
            int(round(s_val * 1000.0))
            if s_num and _in_seconds_window(s_val, w_start, w_end)
            else int(round(s_val))
        )
        end = (
            int(round(e_val * 1000.0))
            if e_num and _in_seconds_window(e_val, w_start, w_end)
            else int(round(e_val))
        )
        out.append((start, end))
    return out


# ------------------------------------------------------------------ 标题与切分辅助


def _is_generic_title(title: str) -> bool:
    clean = str(title or "").strip()
    if not clean or clean in _GENERIC_TITLES:
        return True
    if "规则分章" in clean or "规则候选" in clean:
        return True
    return bool(_GENERIC_TITLE_RE.match(clean))


def _pick_representative(members: Sequence[dict[str, Any]]) -> dict[str, Any] | None:
    if not members:
        return None
    non_generic = [
        (index, item)
        for index, item in enumerate(members)
        if not _is_generic_title(str(item.get("title") or ""))
    ]
    if non_generic:
        return max(non_generic, key=lambda pair: (int(pair[1].get("score") or 0), -pair[0]))[1]
    for item in members:
        if str(item.get("title") or "").strip():
            return item
    return members[0]


def pick_group_title(members: Sequence[dict[str, Any]], *, fallback: str = "章节") -> str:
    """从子小节中挑最高分 / 首个非泛化标题并清洗为 B 站 ≤16 字标题。"""
    rep = _pick_representative(members)
    raw = str((rep or {}).get("title") or "").strip() or fallback
    return (
        chapters_export.sanitize_bilibili_title(
            raw, max_len=chapters_export.BILIBILI_CHAPTER_TITLE_MAX
        )
        or chapters_export.sanitize_bilibili_title(
            fallback, max_len=chapters_export.BILIBILI_CHAPTER_TITLE_MAX
        )
        or "章节"
    )


def _member_thesis(item: dict[str, Any]) -> str:
    notes = item.get("notes")
    if isinstance(notes, dict) and str(notes.get("thesis") or "").strip():
        return str(notes["thesis"]).strip()
    return str(item.get("thesis") or item.get("reason") or "").strip()


def _member_subtitle(item: dict[str, Any]) -> str:
    notes = item.get("notes")
    if isinstance(notes, dict) and str(notes.get("subtitle") or "").strip():
        return str(notes["subtitle"]).strip()
    return str(item.get("subtitle") or "").strip()


def _build_synthetic_meta(members: Sequence[dict[str, Any]], *, fallback: str) -> dict[str, Any]:
    rep = _pick_representative(members)
    thesis = _member_thesis(rep) if rep else ""
    if not thesis:
        thesis = next((t for m in members if (t := _member_thesis(m))), "")
    subtitle = _member_subtitle(rep) if rep else ""
    if not subtitle:
        subtitle = next((s for m in members if (s := _member_subtitle(m))), "")
    return {
        "title": pick_group_title(members, fallback=fallback),
        "thesis": thesis[:300],
        "subtitle": subtitle,
        "score": max((int(m.get("score") or 0) for m in members), default=50),
    }


def split_section_run(
    run_ids: Sequence[int],
    sections: Sequence[dict[str, Any]],
    *,
    target_span: int,
    min_parts: int = 1,
) -> list[list[int]]:
    """把一段连续有序小节下标按时间目标跨度切分成若干非空连续子段。"""
    ordered = sorted(run_ids, key=lambda i: (int(sections[i]["start_ms"]), i))
    if len(ordered) <= 1:
        return [ordered] if ordered else []
    run_start = min(int(sections[i]["start_ms"]) for i in ordered)
    run_end = max(int(sections[i]["end_ms"]) for i in ordered)
    run_span = max(1, run_end - run_start)
    desired = int(round(run_span / max(1, int(target_span))))
    parts = max(int(min_parts), min(len(ordered), desired))
    if parts <= 1:
        return [ordered]

    chunks: list[list[int]] = []
    prev_cut = 0
    total_n = len(ordered)
    for part_idx in range(1, parts):
        ideal_t = run_start + (run_span * part_idx) / parts
        lo = prev_cut + 1
        hi = total_n - (parts - part_idx)
        best_cut = min(
            range(lo, hi + 1),
            key=lambda cut: (abs(int(sections[ordered[cut]]["start_ms"]) - ideal_t), cut),
        )
        chunks.append(ordered[prev_cut:best_cut])
        prev_cut = best_cut
    chunks.append(ordered[prev_cut:])
    return chunks


# --------------------------------------------------------------- 孤儿拆分与重平衡


def assign_orphan_sections(
    sections: Sequence[dict[str, Any]],
    normalized: list[dict[str, Any]],
    owners: dict[int, int],
    *,
    max_count: int = chapters_export.BILIBILI_CHAPTER_MAX_COUNT,
    fallback_title: str = "全片",
) -> dict[str, int]:
    """把 REDUCE 漏掉的小节按连续段处理：小段就近并入，大段按时长拆成独立大章。

    当 REDUCE 本身只产出 1 个整片大章（单主题/单组场景）时，保持原有单章归并语义；
    多章聚类出现大段漏标（如尾部几十节被省略）时，绝不把整段硬塞进最后一章。
    """
    count = len(sections)
    initial_groups = len(normalized)
    if count <= 0 or initial_groups <= 0:
        return {
            "orphan_count": 0,
            "merged_orphans": 0,
            "split_orphans": 0,
            "split_chapters": 0,
            "initial_groups": initial_groups,
        }

    order = sorted(range(count), key=lambda i: (int(sections[i]["start_ms"]), i))
    total_start = min(int(sections[i]["start_ms"]) for i in order)
    total_end = max(int(sections[i]["end_ms"]) for i in order)
    total_span = max(1, total_end - total_start)
    target_span = max(DEFAULT_MIN_TARGET_SPAN_MS, total_span // max(1, int(max_count)))
    small_span_limit = max(DEFAULT_MIN_TARGET_SPAN_MS, target_span // 2)

    runs: list[tuple[int | None, list[int]]] = []
    prev_owner: int | None = None
    current: list[int] = []
    for index in order:
        if index in owners:
            if current:
                runs.append((prev_owner, current))
                current = []
            prev_owner = owners[index]
        else:
            current.append(index)
    if current:
        runs.append((prev_owner, current))

    orphan_count = sum(len(run) for _, run in runs)
    merged_orphans = 0
    split_orphans = 0
    split_chapters = 0
    for anchor_owner, run in runs:
        run_start = min(int(sections[i]["start_ms"]) for i in run)
        run_end = max(int(sections[i]["end_ms"]) for i in run)
        run_span = max(0, run_end - run_start)
        is_small = len(run) <= 2 and run_span <= small_span_limit
        if initial_groups <= 1 or is_small:
            target_owner = anchor_owner if anchor_owner is not None else 0
            normalized[target_owner]["ids"].extend(run)
            for idx in run:
                owners[idx] = target_owner
            merged_orphans += len(run)
            continue

        pieces = split_section_run(run, sections, target_span=target_span, min_parts=1)
        for sub_ids in pieces:
            members = [sections[i] for i in sub_ids]
            meta = _build_synthetic_meta(members, fallback=fallback_title)
            new_owner = len(normalized)
            normalized.append({"group": meta, "ids": list(sub_ids)})
            for idx in sub_ids:
                owners[idx] = new_owner
            split_chapters += 1
            split_orphans += len(sub_ids)

    return {
        "orphan_count": orphan_count,
        "merged_orphans": merged_orphans,
        "split_orphans": split_orphans,
        "split_chapters": split_chapters,
        "initial_groups": initial_groups,
    }


def compact_top_chapters(
    chapters: Sequence[dict[str, Any]],
    *,
    max_count: int = chapters_export.BILIBILI_CHAPTER_MAX_COUNT,
) -> tuple[list[dict[str, Any]], int]:
    """REDUCE 后置兜底：顶层大章超过 B 站上限时，按最短相邻跨度确定性合并。

    反复挑选「合并后包络总时长最短」的相邻一对大章归并（下标平局取靠前者），
    `section_indexes` 取并集、score 取较高值、标题保留较长有效标题并截到 ≤16 字，
    直到大章数 ≤ max_count，绝不丢弃任何小节下标。
    """
    limit = max(1, int(max_count))
    ordered = sorted(
        (dict(item) for item in chapters or []),
        key=lambda item: (int(item.get("start_ms") or 0), int(item.get("end_ms") or 0)),
    )
    merged_pairs = 0
    while len(ordered) > limit and len(ordered) >= 2:
        best_idx = 0
        best_key: tuple[int, int] | None = None
        for idx in range(len(ordered) - 1):
            left, right = ordered[idx], ordered[idx + 1]
            span = max(int(left["end_ms"]), int(right["end_ms"])) - min(
                int(left["start_ms"]), int(right["start_ms"])
            )
            key = (span, idx)
            if best_key is None or key < best_key:
                best_key = key
                best_idx = idx
        a, b = ordered[best_idx], ordered[best_idx + 1]
        ta = str(a.get("title") or "").strip()
        tb = str(b.get("title") or "").strip()
        raw_title = ta if ta and len(ta) >= len(tb) else (tb or ta or "章节")
        title = (
            chapters_export.sanitize_bilibili_title(
                raw_title, max_len=chapters_export.BILIBILI_CHAPTER_TITLE_MAX
            )
            or "章节"
        )
        indexes = sorted(
            {int(i) for i in (a.get("section_indexes") or [])}
            | {int(i) for i in (b.get("section_indexes") or [])}
        )
        tags = list(dict.fromkeys(list(a.get("tags") or []) + list(b.get("tags") or [])))[:8]
        thesis_parts = [
            str(item.get("thesis") or "").strip()
            for item in (a, b)
            if str(item.get("thesis") or "").strip()
        ]
        subtitle = str(a.get("subtitle") or "").strip() or str(b.get("subtitle") or "").strip()
        merged = {
            **a,
            "start_ms": min(int(a["start_ms"]), int(b["start_ms"])),
            "end_ms": max(int(a["end_ms"]), int(b["end_ms"])),
            "title": title,
            "thesis": "；".join(dict.fromkeys(thesis_parts))[:300],
            "subtitle": subtitle,
            "tags": tags,
            "score": max(int(a.get("score") or 0), int(b.get("score") or 0)),
            "section_indexes": indexes,
        }
        ordered[best_idx : best_idx + 2] = [merged]
        merged_pairs += 1
    for key, item in enumerate(ordered):
        item["chapter_key"] = key
        item["title"] = (
            chapters_export.sanitize_bilibili_title(
                str(item.get("title") or "").strip(),
                max_len=chapters_export.BILIBILI_CHAPTER_TITLE_MAX,
            )
            or "章节"
        )
    return ordered, merged_pairs


def sync_candidate_chapter_keys(
    chapters: Sequence[dict[str, Any]],
    candidates: Sequence[dict[str, Any]],
) -> None:
    """将最终大章的 `chapter_key` 与 `section_indexes` 同步回子小节 `notes.chapter_key`。"""
    total = len(candidates)
    for key, chapter in enumerate(chapters or []):
        chapter["chapter_key"] = key
        for raw_idx in chapter.get("section_indexes") or []:
            idx = int(raw_idx)
            if 0 <= idx < total:
                notes = candidates[idx].get("notes")
                if isinstance(notes, dict):
                    notes["chapter_key"] = key


def rebalance_top_chapters(
    chapters: Sequence[dict[str, Any]],
    candidates: Sequence[dict[str, Any]],
    *,
    max_count: int = chapters_export.BILIBILI_CHAPTER_MAX_COUNT,
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """顶层大章极端偏斜保护：拆掉巨型单章并合并过短相邻章，收敛至 ≤max_count。

    - 已均衡且章数 ≤ max_count（含单章全片）时原样返回，保证幂等；
    - 多章分布中若存在某章子小节 ≥4 且时长同时 ≥35% 总跨度与 ≥2× 目标均长，
      按其子小节时间边界拆成 ~target_span 的子章，再走最短相邻跨度合并收敛。
    """
    from video_workbench.core.clip_longform_cluster import cluster_candidates_fallback

    limit = max(1, int(max_count))
    chapter_list = list(chapters or [])
    cand_count = len(candidates or [])
    if not chapter_list:
        if cand_count > limit:
            clustered = cluster_candidates_fallback(candidates, max_count=limit)
            if clustered:
                return clustered, {"split_chapters": 0, "merged_pairs": 0}
        return [], {"split_chapters": 0, "merged_pairs": 0}
    if len(chapter_list) == 1:
        only = chapter_list[0]
        span = max(0, int(only.get("end_ms") or 0) - int(only.get("start_ms") or 0))
        valid_idx = {
            int(i)
            for i in (only.get("section_indexes") or [])
            if 0 <= int(i) < cand_count
        }
        coverage = (len(valid_idx) / cand_count) if cand_count else 1.0
        if span >= 3_600_000 and cand_count > limit and coverage >= 0.8:
            clustered = cluster_candidates_fallback(candidates, max_count=limit)
            if clustered:
                return clustered, {"split_chapters": 0, "merged_pairs": 0}
        return list(chapters or []), {"split_chapters": 0, "merged_pairs": 0}

    ordered = sorted(
        (dict(item) for item in chapters),
        key=lambda item: (int(item.get("start_ms") or 0), int(item.get("end_ms") or 0)),
    )
    covered_ms = sum(
        max(0, int(item.get("end_ms") or 0) - int(item.get("start_ms") or 0)) for item in ordered
    )
    if covered_ms <= 0:
        return list(chapters), {"split_chapters": 0, "merged_pairs": 0}

    target_span = max(DEFAULT_MIN_TARGET_SPAN_MS, covered_ms // limit)
    skew_threshold = max(
        int(covered_ms * SKEW_SHARE_THRESHOLD),
        int(target_span * SKEW_TARGET_RATIO),
    )

    expanded: list[dict[str, Any]] = []
    split_chapters = 0
    cand_count = len(candidates)
    for chapter in ordered:
        span = max(0, int(chapter.get("end_ms") or 0) - int(chapter.get("start_ms") or 0))
        valid_idx = sorted(
            {
                int(i)
                for i in (chapter.get("section_indexes") or [])
                if 0 <= int(i) < cand_count
            },
            key=lambda i: (int(candidates[i]["start_ms"]), i),
        )
        if len(valid_idx) >= SKEW_MIN_SECTIONS and span >= skew_threshold:
            pieces = split_section_run(
                valid_idx, candidates, target_span=target_span, min_parts=2
            )
            if len(pieces) >= 2:
                split_chapters += 1
                fallback = str(chapter.get("title") or "章节").strip() or "章节"
                for sub_idx in pieces:
                    members = [candidates[i] for i in sub_idx]
                    start = min(int(m["start_ms"]) for m in members)
                    end = max(int(m["end_ms"]) for m in members)
                    if end <= start:
                        continue
                    meta = _build_synthetic_meta(members, fallback=fallback)
                    tags: list[str] = []
                    for item in members:
                        for tag in item.get("tags") or []:
                            text = str(tag)[:20]
                            if text and text not in tags:
                                tags.append(text)
                    origins = {
                        str((m.get("notes") or {}).get("origin") or m.get("origin") or "llm")
                        for m in members
                    }
                    expanded.append(
                        {
                            "start_ms": start,
                            "end_ms": end,
                            "title": meta["title"],
                            "thesis": meta["thesis"],
                            "subtitle": meta["subtitle"],
                            "tags": tags[:6],
                            "score": max(0, min(100, int(meta["score"]))),
                            "continues_from_prev": False,
                            "continues_to_next": False,
                            "origin": "llm" if "llm" in origins else "rule",
                            "tier": "chapter",
                            "section_indexes": list(sub_idx),
                        }
                    )
                continue
        expanded.append(chapter)

    if split_chapters == 0 and len(ordered) <= limit:
        return list(chapters), {"split_chapters": 0, "merged_pairs": 0}

    balanced, merged_pairs = compact_top_chapters(expanded, max_count=limit)
    sync_candidate_chapter_keys(balanced, candidates)
    return balanced, {"split_chapters": split_chapters, "merged_pairs": merged_pairs}
