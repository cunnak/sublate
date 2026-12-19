"""多段区间的纯函数领域层（B + C 改造，零 IO）。

切片候选从「单个窗口」升级为「有序、互不重叠的多段有效播放区间」后，几乎所有下游
（去水重组、字幕重映射、导出估算、一键还原）都要反复算同一批坐标运算。把这些运算
收进一个不落库、不读写文件、不联网的纯函数模块，好处是三重的：

1. 都能单测：输入 ranges + 字幕，输出 ranges + 字幕，没有隐藏状态；
2. 只有一处真相：升序/去重叠/夹边界的规则定了就只在这里；
3. 不把 863 行的 clipper.py 继续撑大（仓库防膨胀契约）。

区间一律用 {"start_ms": int, "end_ms": int, ...可选 label/reason} 的字典表达，
以满足不变量 r[i].start_ms < r[i].end_ms <= r[i+1].start_ms。
"""

from __future__ import annotations

import hashlib
import json
from typing import Any, Sequence

from video_workbench.core import subtitles

#: 一条区间最短也要 1ms，否则它既不能被播出、也没有任何下游意义。
_MIN_LEN_MS = 1


def _as_int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _coerce(item: Any) -> tuple[int, int, str, str] | None:
    """把一条区间（dict 或 (start, end) 序列）拆成 (start, end, label, reason)。

    非法/零长/负长一律返回 None，由调用方过滤。
    """
    if isinstance(item, dict):
        start = _as_int(item.get("start_ms"), 0)
        end = _as_int(item.get("end_ms"), 0)
        label = str(item.get("label") or "").strip()
        reason = str(item.get("reason") or "").strip()
    elif isinstance(item, (list, tuple)) and len(item) >= 2:
        start = _as_int(item[0], 0)
        end = _as_int(item[1], 0)
        label = ""
        reason = ""
    else:
        return None
    if end - start < _MIN_LEN_MS:
        return None
    return start, end, label, reason


def _merge_text(left: str, right: str) -> str:
    """合并两段可选文本：不同才拼接，避免把同一句话叠两遍。"""
    parts: list[str] = []
    for text in (left, right):
        text = str(text or "").strip()
        if text and text not in parts:
            parts.append(text)
    return " / ".join(parts)


def _row(start: int, end: int, label: str = "", reason: str = "") -> dict[str, Any]:
    out: dict[str, Any] = {"start_ms": int(start), "end_ms": int(end)}
    if label:
        out["label"] = label
    if reason:
        out["reason"] = reason
    return out


def normalize_ranges(ranges: Sequence[Any], *, duration_ms: int = 0) -> list[dict[str, Any]]:
    """过滤非法段 →（可选）夹到 [0, duration_ms] → 升序 → 合并重叠。

    合并只针对严格重叠（下一段 start 早于当前 end）。首尾相接（end == next.start）
    视为两段，符合不变量 r[i].end_ms <= r[i+1].start_ms。
    """
    total = max(0, _as_int(duration_ms, 0))
    items: list[tuple[int, int, str, str]] = []
    for raw in ranges or []:
        coerced = _coerce(raw)
        if coerced is None:
            continue
        start, end, label, reason = coerced
        # 无条件先夹到非负：duration_ms 缺省为 0 时也必须挡住负坐标写进库。
        start = max(0, start)
        end = max(0, end)
        if total > 0:
            start = min(start, total)
            end = min(end, total)
        if end - start < _MIN_LEN_MS:
            continue
        items.append((start, end, label, reason))
    items.sort(key=lambda row: (row[0], row[1]))

    merged: list[dict[str, Any]] = []
    for start, end, label, reason in items:
        if merged and start < merged[-1]["end_ms"]:
            last = merged[-1]
            last["end_ms"] = max(last["end_ms"], end)
            if label:
                last["label"] = _merge_text(last.get("label", ""), label)
            if reason:
                last["reason"] = _merge_text(last.get("reason", ""), reason)
        else:
            merged.append(_row(start, end, label, reason))
    return merged


def effective_duration_ms(ranges: Sequence[Any]) -> int:
    """各子段有效时长之和（去重叠后重算，避免重叠段被重复计入）。"""
    return sum(int(row["end_ms"]) - int(row["start_ms"]) for row in normalize_ranges(ranges))


def ranges_hash(ranges: Sequence[Any]) -> str:
    """对规整后的 [(start_ms, end_ms), ...] 生成稳定短十六进制哈希（sha256 前 12 位）。"""
    norm = normalize_ranges(ranges)
    payload = json.dumps(
        [[int(row["start_ms"]), int(row["end_ms"])] for row in norm],
        separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:12]


def _seg_span(seg: dict[str, Any]) -> tuple[int, int]:
    start = _as_int(seg.get("start_ms"), 0)
    end = _as_int(seg.get("end_ms"), start)
    return start, end


def filter_segments_for_ranges(
    segments: Sequence[dict[str, Any]], ranges: Sequence[Any]
) -> list[dict[str, Any]]:
    """只保留与 ranges 任一子段存在有效时间交集的字幕句，按原序。"""
    norm = normalize_ranges(ranges)
    if not norm:
        return []
    kept: list[dict[str, Any]] = []
    for seg in segments or []:
        start, end = _seg_span(seg)
        for row in norm:
            if start < row["end_ms"] and end > row["start_ms"]:
                kept.append(seg)
                break
    return kept


def _join_words_text(words: Sequence[dict[str, Any]]) -> str:
    """重构裁词后的字幕文本：CJK 间不加空格，保留原前导空格或拉丁词间补空格。"""
    out = ""
    for word in words:
        piece = str(word.get("text") or "")
        if not piece:
            continue
        if not out:
            out = piece.lstrip()
            continue
        if piece[0].isspace() or out[-1].isspace():
            out += piece
        elif (
            out[-1].isascii()
            and (out[-1].isalnum() or out[-1] in ",.!?;:")
            and piece[0].isascii()
            and piece[0].isalnum()
        ):
            out += " " + piece
        else:
            out += piece
    return out.strip()


def remap_segments_for_ranges(
    segments: Sequence[dict[str, Any]],
    ranges: Sequence[Any],
    *,
    crossfade_ms: int = 0,
) -> list[dict[str, Any]]:
    """多段字幕裁切 → 平移到从 0ms 开始的连续新时间轴。

    第 k 段的起点偏移量 = sum(L_j for j < k) - k * crossfade_ms（L_j 为第 j 段长度）。
    偏移量夹到非负，保证首段/极短段在交叉淡化下也不会算出负坐标；每条输出
    start_ms < end_ms：

    - 有 ``words`` 的字幕：仅保留中点落入 ``[clip_start, clip_end)`` 的词，平移词时间
      并重组 ``text``，裁后为空则跳过；
    - 无 ``words`` 的字幕：仅归属到与原段重叠时长最长的单一 ``range``（平票取先者），
      绝不跨切点复制两遍；
    - ``crossfade_ms > 0`` 时：跨相邻 ``range`` 交界且发生时间重叠的连续两段，
      将前段 ``end_ms`` 夹紧到 ``max(prev.start_ms + 1, curr.start_ms)``。
    """
    norm = normalize_ranges(ranges)
    if not norm:
        return []
    fade = max(0, _as_int(crossfade_ms, 0))

    offsets: list[int] = []
    acc = 0
    for index, row in enumerate(norm):
        offset = acc - index * fade
        offsets.append(max(0, offset))
        acc += int(row["end_ms"]) - int(row["start_ms"])

    seg_list = list(segments or [])
    # 无真实 words（含 unaligned_words 估算词）的段预先归属到重叠最长的单个 range（平票取先者）
    best_range_for_seg: dict[int, int] = {}
    for seg_idx, seg in enumerate(seg_list):
        raw_words = (
            []
            if subtitles._has_unaligned_words(seg)
            else [
                w
                for w in (seg.get("words") or [])
                if isinstance(w, dict) and str(w.get("text") or "")
            ]
        )
        if raw_words:
            continue
        seg_start, seg_end = _seg_span(seg)
        best_idx = -1
        best_overlap = 0
        for r_idx, row in enumerate(norm):
            overlap = min(seg_end, int(row["end_ms"])) - max(seg_start, int(row["start_ms"]))
            if overlap >= _MIN_LEN_MS and overlap > best_overlap:
                best_overlap = overlap
                best_idx = r_idx
        if best_idx >= 0:
            best_range_for_seg[seg_idx] = best_idx

    entries: list[tuple[int, dict[str, Any]]] = []
    for index, row in enumerate(norm):
        range_start = int(row["start_ms"])
        range_end = int(row["end_ms"])
        offset = offsets[index]
        for seg_idx, seg in enumerate(seg_list):
            seg_start, seg_end = _seg_span(seg)
            clip_start = max(seg_start, range_start)
            clip_end = min(seg_end, range_end)
            if clip_end - clip_start < _MIN_LEN_MS:
                continue
            raw_words = (
                []
                if subtitles._has_unaligned_words(seg)
                else [
                    w
                    for w in (seg.get("words") or [])
                    if isinstance(w, dict) and str(w.get("text") or "")
                ]
            )
            if raw_words:
                fully_inside = seg_start >= range_start and seg_end <= range_end
                mapped_words: list[dict[str, Any]] = []
                for word in raw_words:
                    ws = _as_int(word.get("start_ms", word.get("start", 0)), 0)
                    we = _as_int(word.get("end_ms", word.get("end", ws)), ws)
                    if we < ws:
                        we = ws
                    mid = (ws + we) / 2.0
                    if not fully_inside and not (clip_start <= mid < clip_end):
                        continue
                    w_start = offset + max(0, max(ws, range_start) - range_start)
                    w_end = offset + max(0, min(we, range_end) - range_start)
                    if w_end <= w_start:
                        w_end = w_start + 1
                    w_copy = dict(word)
                    w_copy["start_ms"] = w_start
                    w_copy["end_ms"] = w_end
                    mapped_words.append(w_copy)
                if not mapped_words:
                    continue
                all_kept = fully_inside or len(mapped_words) == len(raw_words)
                mapped = dict(seg)
                mapped["words"] = mapped_words
                if all_kept:
                    mapped["text"] = str(seg.get("text") or "")
                    mapped["start_ms"] = offset + (clip_start - range_start)
                    mapped["end_ms"] = max(
                        mapped["start_ms"] + 1, offset + (clip_end - range_start)
                    )
                else:
                    new_text = _join_words_text(mapped_words)
                    if not new_text:
                        continue
                    mapped["text"] = new_text
                    mapped["start_ms"] = min(w["start_ms"] for w in mapped_words)
                    mapped["end_ms"] = max(
                        mapped["start_ms"] + 1, max(w["end_ms"] for w in mapped_words)
                    )
                entries.append((index, mapped))
            else:
                if best_range_for_seg.get(seg_idx) != index:
                    continue
                mapped = dict(seg)
                mapped["start_ms"] = offset + (clip_start - range_start)
                mapped["end_ms"] = offset + (clip_end - range_start)
                entries.append((index, mapped))

    if fade > 0 and len(entries) > 1:
        for i in range(1, len(entries)):
            prev_range = entries[i - 1][0]
            curr_range, curr_seg = entries[i]
            if prev_range == curr_range:
                continue
            next_start = int(curr_seg["start_ms"])
            j = i - 1
            while j >= 0 and entries[j][0] == prev_range:
                p_seg = entries[j][1]
                if int(p_seg["end_ms"]) > next_start:
                    if int(p_seg["start_ms"]) >= next_start:
                        clamped_end = max(1, next_start)
                        p_seg["start_ms"] = max(0, clamped_end - 1)
                        p_seg["end_ms"] = clamped_end
                    else:
                        clamped_end = next_start
                        p_seg["end_ms"] = clamped_end
                    if p_seg.get("words"):
                        p_start = int(p_seg["start_ms"])
                        for word in p_seg["words"]:
                            w_s = min(int(word.get("start_ms") or 0), max(0, clamped_end - 1))
                            w_s = max(p_start, w_s)
                            w_e = min(int(word.get("end_ms") or 0), clamped_end)
                            if w_e <= w_s:
                                w_e = w_s + 1
                            word["start_ms"] = w_s
                            word["end_ms"] = w_e
                j -= 1

    return [seg for _r_idx, seg in entries]


def _merge_pair(a: dict[str, Any], b: dict[str, Any]) -> dict[str, Any]:
    return _row(
        min(int(a["start_ms"]), int(b["start_ms"])),
        max(int(a["end_ms"]), int(b["end_ms"])),
        _merge_text(a.get("label", ""), b.get("label", "")),
        _merge_text(a.get("reason", ""), b.get("reason", "")),
    )


def _merge_small_gaps(ranges: list[dict[str, Any]], gap_ms: int) -> list[dict[str, Any]]:
    """相邻空隙小于 gap_ms 的两段合并。"""
    if gap_ms <= 0 or len(ranges) <= 1:
        return ranges
    out = list(ranges)
    changed = True
    while changed:
        changed = False
        merged: list[dict[str, Any]] = [out[0]]
        for row in out[1:]:
            gap = int(row["start_ms"]) - int(merged[-1]["end_ms"])
            if 0 <= gap < gap_ms:
                merged[-1] = _merge_pair(merged[-1], row)
                changed = True
            else:
                merged.append(row)
        out = merged
    return out


def _coalesce_short(range_list: list[dict[str, Any]], min_keep_ms: int) -> list[dict[str, Any]]:
    """小于 min_keep_ms 的碎片按"贴边间隙"并入最近邻居；远隔大水段的孤立碎片丢弃。

    关键：只有碎片到最近邻居的间隙 <= min_keep_ms（中间只差一句半句的贴边缝）时才并入。
    若碎片两侧都隔着远大于 min_keep_ms 的大水段（例如 [0s..600s] 与 [1000s..1005s]，
    中间删掉了 400 秒水段），无条件合并会把已删的水段整个吞回来——这种孤立短碎片必须丢弃。
    非空输入绝不返回空：即使所有碎片都被判为孤立，也至少保留最长的一段作为兜底。
    """
    if min_keep_ms <= 0 or len(range_list) <= 1:
        return range_list
    out = list(range_list)
    while len(out) > 1:
        short_index = next(
            (i for i, row in enumerate(out) if row["end_ms"] - row["start_ms"] < min_keep_ms),
            None,
        )
        if short_index is None:
            break
        left = short_index - 1
        right = short_index + 1
        left_gap = out[short_index]["start_ms"] - out[left]["end_ms"] if left >= 0 else None
        right_gap = (
            out[right]["start_ms"] - out[short_index]["end_ms"] if right < len(out) else None
        )
        if left_gap is None:
            nearest_gap, partner = right_gap, right
        elif right_gap is None:
            nearest_gap, partner = left_gap, left
        elif left_gap <= right_gap:
            nearest_gap, partner = left_gap, left
        else:
            nearest_gap, partner = right_gap, right
        if nearest_gap is not None and nearest_gap <= min_keep_ms:
            lo, hi = min(short_index, partner), max(short_index, partner)
            out[lo : hi + 1] = [_merge_pair(out[lo], out[hi])]
            out = normalize_ranges(out)
        else:
            # 远隔大水段的孤立短碎片：丢弃它，别把已删的水段吞回来
            del out[short_index]
    # 兜底：非空输入绝不返回空（理论上循环到 len==1 就停，这里再守一道）。
    if not out and range_list:
        longest = max(range_list, key=lambda row: row["end_ms"] - row["start_ms"])
        return [
            _row(
                longest["start_ms"],
                longest["end_ms"],
                longest.get("label", ""),
                longest.get("reason", ""),
            )
        ]
    return out


def _cap_count(ranges: list[dict[str, Any]], max_ranges: int) -> list[dict[str, Any]]:
    """段数超过 max_ranges 时，反复合并当前空隙最短的相邻两段。"""
    if max_ranges <= 0:
        return ranges
    out = list(ranges)
    while len(out) > max_ranges:
        gaps = [(out[i + 1]["start_ms"] - out[i]["end_ms"], i) for i in range(len(out) - 1)]
        _, index = min(gaps)
        out[index : index + 2] = [_merge_pair(out[index], out[index + 1])]
    return out


def snap_ranges(
    ranges: Sequence[Any],
    segments: Sequence[dict[str, Any]],
    *,
    duration_ms: int = 0,
    tolerance_ms: int = 2_000,
    min_keep_ms: int = 15_000,
    min_cut_gap_ms: int = 4_000,
    max_ranges: int = 10,
) -> list[dict[str, Any]]:
    """逐段去静音 + 句边界吸附 + 合并过近空隙 + 去碎片 + 限段数。

    每一步都复用 clipper 的静音裁剪/边界吸附逻辑，但不施加 480s 硬上限——长章节的
    观点完整性优先于机械截尾。返回严格升序、互不重叠的区间列表；输入非空时绝不返回空。
    """
    from video_workbench.core import clipper

    original = normalize_ranges(ranges, duration_ms=duration_ms)
    if not original:
        return []

    snapped: list[dict[str, Any]] = []
    for row in original:
        start = int(row["start_ms"])
        end = int(row["end_ms"])
        trimmed = clipper.trim_silence(segments, start, end)
        window = clipper.snap_window(
            segments,
            int(trimmed["start_ms"]),
            int(trimmed["end_ms"]),
            tolerance_ms=tolerance_ms,
        )
        new_start = int(window["start_ms"])
        new_end = int(window["end_ms"])
        if new_end - new_start < _MIN_LEN_MS:
            new_start, new_end = int(trimmed["start_ms"]), int(trimmed["end_ms"])
        if new_end - new_start < _MIN_LEN_MS:
            new_start, new_end = start, end
        snapped.append(_row(new_start, new_end, row.get("label", ""), row.get("reason", "")))

    cleaned = normalize_ranges(snapped, duration_ms=duration_ms)
    if not cleaned:
        cleaned = original

    cleaned = _merge_small_gaps(cleaned, min_cut_gap_ms)
    cleaned = _coalesce_short(cleaned, min_keep_ms)
    cleaned = _cap_count(cleaned, max_ranges)
    cleaned = normalize_ranges(cleaned, duration_ms=duration_ms)
    return cleaned or original
