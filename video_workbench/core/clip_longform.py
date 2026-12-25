"""长录播分块分章（B1/B2）与章内高光（B3）编排层。

本模块是纯编排：分块、跨块归并、边界吸附、热度加成、章内高光。
所有落库/发事件/读配置都在 app/service.py，所有切点数学都在 clip_ranges /
clipper——这里不直接碰数据库、文件系统或外部网络配置。

Batch 3 起追加 C1 章内三档去水（compact_chapter）与 C2 自定义主题全片聚合
（compile_topic）；B1/B2/B3 的公共结构（分块、归并、候选字典形状、热度与吸附）
刻意抽成可复用的私有函数，扩 C 档不需要改分章逻辑。
"""

from __future__ import annotations

import json
import logging
import re
from pathlib import Path
from typing import Any, Callable, Sequence

from video_workbench.app.errors import WBError
from video_workbench.core import chapters_export, clip_ranges, clipper
from video_workbench.core.subtitle_concurrency import RateLimitSignal, run_batches_concurrently
from video_workbench.infra.jsonfix import parse_json

logger = logging.getLogger(__name__)

#: 超过这个时长（20 分钟）或字幕条数超过 600，就建议走分块分章。
LONGFORM_DURATION_MS = 20 * 60 * 1000
LONGFORM_SEGMENT_COUNT = 600

_PROMPT_PATH = Path(__file__).resolve().parent.parent / "resources" / "prompts" / "clip_chapters.md"
_FENCE = re.compile(chr(96) * 3 + r"(?:json)?\s*(.*?)" + chr(96) * 3, re.S)


# --------------------------------------------------------------------- 模式路由


def recommend_analyze_mode(segments: Sequence[dict[str, Any]], duration_ms: int = 0) -> str:
    """按时长/字幕条数推荐 single 还是 chunked。

    duration_ms 为 0 时用字幕最后一句的结束时间兜底——只有字幕、没有源文件
    探测时长时，也不能把两小时的片子误判成单次模式。
    """
    rows = [seg for seg in segments or [] if str(seg.get("text", "")).strip()]
    total = int(duration_ms or 0) or max((int(s.get("end_ms") or 0) for s in rows), default=0)
    if total > LONGFORM_DURATION_MS or len(rows) > LONGFORM_SEGMENT_COUNT:
        return "chunked"
    return "single"


def resolve_analyze_mode(
    segments: Sequence[dict[str, Any]],
    duration_ms: int = 0,
    *,
    requested_mode: str = "",
    config_mode: str = "auto",
) -> str:
    """把本次请求 / 配置 / 自动推荐收敛成一个实际执行模式。

    优先级：requested_mode 显式 single/chunked > config_mode 显式 single/chunked >
    recommend_analyze_mode。空串与 auto 都表示不指定；非法值抛 VALIDATION，
    不静默吞成 auto，否则前端传错永远没人知道。
    """
    valid = {"", "auto", "single", "chunked"}
    want = str(requested_mode or "").strip()
    cfg = str(config_mode or "auto").strip()
    if want not in valid:
        raise WBError(
            "VALIDATION", f"mode 只能是 auto / single / chunked，收到：{requested_mode!r}"
        )
    if cfg not in valid:
        raise WBError("VALIDATION", f"配置 analyze_mode 非法：{config_mode!r}")
    if want in ("single", "chunked"):
        return want
    if cfg in ("single", "chunked"):
        return cfg
    return recommend_analyze_mode(segments, duration_ms)


# --------------------------------------------------------------------- B1 分块


def _text_of(seg: dict[str, Any]) -> str:
    return str(seg.get("text", "") or "").strip()


def _format_lines(segments: Sequence[dict[str, Any]]) -> str:
    """无损格式化（不抽样）：每一句都要进提示词，才能保证零丢句。"""
    out: list[str] = []
    for seg in segments or []:
        start = int(seg.get("start_ms") or 0)
        end = int(seg.get("end_ms") or start)
        out.append(f"[{clipper.stamp(start)}-{clipper.stamp(end)}] {_text_of(seg)}")
    return "\n".join(out)


def _chunk_chars(segments: Sequence[dict[str, Any]]) -> int:
    return sum(len(_text_of(seg)) + 24 for seg in segments or [])


def _split_by_chars(
    segments: Sequence[dict[str, Any]], max_chunk_chars: int
) -> list[list[dict[str, Any]]]:
    """按句边界把超长块拆成多个子块；末尾保留约 30 秒重叠句，保证零丢句。

    单个句子本身就超上限时独占一块——宁可让这一块略超，也不能把它拆开丢半句。
    """
    rows = list(segments)
    if not rows:
        return []
    if _chunk_chars(rows) <= max_chunk_chars:
        return [rows]
    pieces: list[list[dict[str, Any]]] = []
    current: list[dict[str, Any]] = []
    for seg in rows:
        if current and _chunk_chars(current + [seg]) > max_chunk_chars:
            pieces.append(current)
            tail_end = int(current[-1].get("end_ms") or 0)
            overlap_limit = max(200, int(max_chunk_chars) // 4)
            overlap: list[dict[str, Any]] = []
            for item in reversed(current):
                if int(item.get("end_ms") or 0) < tail_end - 30_000:
                    break
                if len(overlap) >= len(current) - 1:
                    break
                if _chunk_chars([item, *overlap]) > overlap_limit:
                    break
                overlap.insert(0, item)
            current = overlap
        current.append(seg)
    if current:
        pieces.append(current)
    return pieces


def build_time_chunks(
    segments: Sequence[dict[str, Any]],
    *,
    duration_ms: int = 0,
    chunk_minutes: int = 15,
    overlap_seconds: int = 90,
    max_chunk_chars: int = 18_000,
) -> list[dict[str, Any]]:
    """时间滑窗分块：每句必须完整落入至少一个分块，严禁隔行抽样。

    块与块之间留有 overlap_seconds 重叠区（不超过半块），防止跨块边界的一句话
    被切在缝里。块内格式化后超过 max_chunk_chars 时再按句边界二次拆分。
    """
    rows = sorted(
        (seg for seg in segments or [] if _text_of(seg)),
        key=lambda seg: int(seg.get("start_ms") or 0),
    )
    if not rows:
        return []
    total = int(duration_ms or 0) or max(int(seg.get("end_ms") or 0) for seg in rows)
    total = max(total, max(int(seg.get("end_ms") or 0) for seg in rows))

    chunk_ms = max(60_000, int(chunk_minutes) * 60_000)
    overlap_ms = min(max(0, int(overlap_seconds) * 1000), chunk_ms // 2)
    step_ms = max(60_000, chunk_ms - overlap_ms)

    raw: list[list[dict[str, Any]]] = []
    start = 0
    while True:
        end = min(total, start + chunk_ms)
        covered = [
            seg
            for seg in rows
            if int(seg.get("start_ms") or 0) < end and int(seg.get("end_ms") or 0) > start
        ]
        if covered:
            raw.append(covered)
        if end >= total:
            break
        start += step_ms

    chunks: list[dict[str, Any]] = []
    for group in raw:
        for piece in _split_by_chars(group, int(max_chunk_chars)):
            start_ms = min(int(s.get("start_ms") or 0) for s in piece)
            end_ms = max(int(s.get("end_ms") or 0) for s in piece)
            chunks.append(
                {
                    "chunk_index": len(chunks),
                    "start_ms": start_ms,
                    "end_ms": end_ms,
                    "segments": piece,
                    "chars": _chunk_chars(piece),
                }
            )
    return chunks


# ------------------------------------------------------------------- 提示词与解析


def _load_templates() -> tuple[str, str]:
    try:
        raw = _PROMPT_PATH.read_text(encoding="utf-8")
    except OSError as exc:  # pragma: no cover - 装机缺文件才会触发
        raise WBError("DEPENDENCY_MISSING", f"缺少提示词文件：{_PROMPT_PATH.name}") from exc
    if "<!-- REDUCE -->" not in raw:
        raise WBError("DEPENDENCY_MISSING", "clip_chapters.md 缺少 <!-- REDUCE --> 分隔标记")
    map_part, reduce_part = raw.split("<!-- REDUCE -->", 1)
    map_part = map_part.replace("<!-- MAP -->", "", 1).strip()
    return map_part, reduce_part.strip()


def _parse_chapters(raw: str) -> list[dict[str, Any]]:
    text = str(raw or "").strip()
    if not text:
        raise WBError("LLM_BAD_RESPONSE", "模型没有返回内容")
    fenced = _FENCE.search(text)
    if fenced:
        text = fenced.group(1).strip()
    if not text.startswith(("{", "[")):
        start = min([i for i in (text.find("{"), text.find("[")) if i >= 0], default=-1)
        if start < 0:
            raise WBError("LLM_BAD_RESPONSE", "模型返回里找不到 JSON")
        text = text[start:]
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        fixed = parse_json(text)
        if fixed is None:
            raise WBError("LLM_BAD_RESPONSE", "模型返回的 JSON 解析失败") from None
        data = fixed
    rows = data.get("chapters") if isinstance(data, dict) else data
    if not isinstance(rows, list):
        raise WBError("LLM_BAD_RESPONSE", "模型返回里没有 chapters 数组")
    return [item for item in rows if isinstance(item, dict)]


def _window_text(chunk: dict[str, Any], total_chunks: int) -> str:
    return (
        f"第 {chunk['chunk_index'] + 1}/{total_chunks} 块，"
        f"[{clipper.stamp(chunk['start_ms'])}–{clipper.stamp(chunk['end_ms'])}]"
    )


SUBTITLE_MAX = 26


def _clean_subtitle(raw: Any) -> str:
    """把模型给的副标题收成「能直接印在卡上」的一行。

    模型很爱加书名号、编号前缀和句号——印到标题卡上全是噪声。这里只做**确定性**
    的清洗，不做改写：去掉首尾空白与包裹符号、`1.`/`一、`/`第一章` 这类编号前缀、
    以及末尾标点。长度按 `SUBTITLE_MAX` 硬截，因为卡宽固定，超了会溢出卡片外。

    空值一律返回空串（不编造），由导出侧决定是否退回 thesis。
    """
    text = str(raw or "").strip()
    if not text:
        return ""
    text = text.strip("「」『』《》〈〉“”\"'‘’（）()【】[]")
    text = re.sub(r"^[（(]?\s*[0-9一二三四五六七八九十]+\s*[.、）)]\s*", "", text)
    text = re.sub(r"^第[0-9一二三四五六七八九十]+[章节部分]\s*", "", text)
    text = text.rstrip("。.！!？?；;，,、 ").strip()
    return text[:SUBTITLE_MAX]


def _draft(
    item: dict[str, Any],
    *,
    chunk_index: int,
    window_start: int,
    window_end: int,
    origin: str,
) -> dict[str, Any] | None:
    try:
        start = int(float(item.get("start_hint_ms", item.get("start_ms", window_start))))
        end = int(float(item.get("end_hint_ms", item.get("end_ms", window_end))))
    except (TypeError, ValueError):
        return None
    start = max(window_start, min(start, window_end))
    end = max(window_start, min(end, window_end))
    if end <= start:
        return None
    tags = item.get("tags")
    return {
        "chunk_index": chunk_index,
        "start_ms": start,
        "end_ms": end,
        "title": str(item.get("title") or "未命名章节").strip()[:80],
        "thesis": str(item.get("thesis") or item.get("reason") or "").strip()[:300],
        # 画面副标题：印在章节标题卡上的那一行。模型没给就留空，由导出侧
        # 退回 thesis 首句，不在这里编造。
        "subtitle": _clean_subtitle(item.get("subtitle")),
        "tags": [str(tag)[:20] for tag in (tags if isinstance(tags, list) else [])][:6],
        "continues_from_prev": bool(item.get("continues_from_prev")),
        "continues_to_next": bool(item.get("continues_to_next")),
        "score": max(0, min(100, int(item.get("score") or 0))),
        "origin": origin,
        # 决策 #3：MAP 只产语义小节，大章由 REDUCE 聚类 + 程序硬算包络。
        "tier": "section",
    }


def _ask(
    client: Any,
    prompt: str,
    *,
    retries: int,
    on_progress: Callable[[str], None] | None,
    label: str,
    propagate_rate_limit: bool = False,
) -> str:
    """单次模型调用（带重试）。

    ``propagate_rate_limit`` 是**调用点契约**，不是全局策略：传 True 表示 429 在**第一次**
    就变成 ``RateLimitSignal`` 冒出去，不再原地空转重试。只有自带 ``except
    RateLimitSignal`` 的调用点才许传 True，否则就是未捕获异常炸任务。

    现状分两类：① 调度器 worker（MAP / 并发去水 / 并发高光）传 True，信号交给
    ``run_batches_concurrently`` 做全局冷却 + 降并发后重派；② REDUCE / 主题召回 /
    主题抽取自己就地降级（退单层小节、回退全片扫描、跳过该块），也传 True ——
    那里的 429 重试没人接盘，原地重试只是白等两次再降级。单章去水（``_compact_job``）
    必须保持 False：``compact_chapter`` 的 ``propagate`` 由调用方决定，单章路径传 True
    会把信号一直冒到任务外。
    """
    system = "你是严谨的视频剪辑编导。只输出 JSON，不解释。"
    messages = [{"role": "system", "content": system}, {"role": "user", "content": prompt}]
    last: Exception | None = None
    for attempt in range(max(0, int(retries)) + 1):
        if on_progress:
            on_progress(f"{label}（第 {attempt + 1} 次）")
        try:
            try:
                reply = client.chat(messages, json_mode=True, temperature=0.3)
            except TypeError:
                reply = client.chat(messages)
        except Exception as exc:  # noqa: BLE001 - 网络/鉴权统一走重试
            # 429 只在调度器 worker 内冒出去（那里有冷却 + 降并发 + 重派）；
            # 非调度器调用点保持普通重试，绝不让 RateLimitSignal 裸漏出任务。
            if propagate_rate_limit and str(getattr(exc, "code", "") or "") == "LLM_RATE_LIMIT":
                raise RateLimitSignal(exc) from exc
            last = exc
            continue
        text = reply if isinstance(reply, str) else str(getattr(reply, "text", "") or "")
        if text.strip():
            return text
        last = WBError("LLM_EMPTY", "模型没有返回正文")
    if isinstance(last, WBError):
        raise last
    raise WBError("LLM_ERROR", f"{label}失败：{last}")


def _rule_chunk_chapters(chunk: dict[str, Any], min_chapter_ms: int) -> list[dict[str, Any]]:
    """某块 LLM 彻底失败时的等长规则章节兜底（绝不整批作废）。"""
    span = max(1, int(chunk["end_ms"]) - int(chunk["start_ms"]))
    target = max(60_000, int(min_chapter_ms), 300_000)
    pieces = max(1, (span + target - 1) // target)
    width = max(1, span // pieces)
    drafts: list[dict[str, Any]] = []
    cursor = int(chunk["start_ms"])
    for index in range(pieces):
        end = (
            int(chunk["end_ms"])
            if index == pieces - 1
            else min(int(chunk["end_ms"]), cursor + width)
        )
        if end <= cursor:
            break
        drafts.append(
            {
                "chunk_index": chunk["chunk_index"],
                "start_ms": cursor,
                "end_ms": end,
                "title": f"第 {chunk['chunk_index'] + 1}-{index + 1} 段（规则分章）",
                "thesis": "分块模型失败，按时间等分兜底",
                "tags": ["规则兜底"],
                "continues_from_prev": False,
                "continues_to_next": False,
                "score": 50,
                "origin": "rule",
                "tier": "section",
            }
        )
        cursor = end
    return drafts


# ------------------------------------------------------------------ B2 跨块归并

#: 决策 #5：大章粒度期望。数字是「期望时长」，只进提示词做导向，**不是硬上限**。
CHAPTER_GRANULARITY = ("compact", "long", "natural")

_GRANULARITY_GUIDE: dict[str, str] = {
    "compact": "15–30 分钟（按分论点切，宁可多几个大章）",
    "long": "30–60 分钟（按完整专题切，允许一个专题占满大半片）",
    "natural": "仅按主题自然起止，不限时长（10 分钟到 60 分钟以上都正常）",
}


def granularity_guide(chapter_granularity: str = "natural") -> str:
    """把粒度枚举翻成给模型看的一句话；未知值按 natural 处理，不在这里抛错。"""
    key = str(chapter_granularity or "natural").strip()
    if key not in _GRANULARITY_GUIDE:
        key = "natural"
    return _GRANULARITY_GUIDE[key]


def _group_sections(
    sections: Sequence[dict[str, Any]],
    groups: Sequence[dict[str, Any]],
    *,
    fallback_title: str = "全片",
) -> list[dict[str, Any]]:
    """把 REDUCE 给出的 section_ids 聚类落成「大章」，起止由子小节包络硬算。

    三条硬约束（决策 #7）：
    1. **坐标只从子小节来**：大章的 start_ms / end_ms 一律取子小节 min/max，
       LLM 即使自己编了起止也不采信。
    2. **孤儿安全归属**：REDUCE 漏掉的小节按时间顺序补进它前面最近的大章
       （没有前驱就并进第一组），绝不让任何一节凭空消失。
    3. **重复编号只认第一次**：同一 section_id 出现在多个大章里时保留首个归属。
    """
    count = len(sections)
    if count <= 0:
        return []
    owners: dict[int, int] = {}
    normalized: list[dict[str, Any]] = []
    for group in groups or []:
        ids: list[int] = []
        raw_ids = group.get("section_ids")
        for raw in raw_ids if isinstance(raw_ids, list) else []:
            try:
                index = int(raw)
            except (TypeError, ValueError):
                continue
            if 0 <= index < count and index not in owners:
                owners[index] = len(normalized)
                ids.append(index)
        if not ids:
            continue
        normalized.append({"group": group, "ids": ids})
    if not normalized:
        return []

    # 孤儿补齐：按时间序找每个未归属小节，塞进它前面最近一个已归属小节的组。
    order = sorted(range(count), key=lambda i: (int(sections[i]["start_ms"]), i))
    last_ids = normalized[0]["ids"]
    for index in order:
        if index in owners:
            last_ids = normalized[owners[index]]["ids"]
            continue
        owners[index] = owners[last_ids[0]]
        last_ids.append(index)

    out: list[dict[str, Any]] = []
    for entry in normalized:
        members = [sections[i] for i in entry["ids"]]
        if not members:
            continue
        start = min(int(m["start_ms"]) for m in members)
        end = max(int(m["end_ms"]) for m in members)
        if end <= start:
            continue
        group = entry["group"]
        tags: list[str] = []
        for item in members:
            for tag in item.get("tags") or []:
                text = str(tag)[:20]
                if text and text not in tags:
                    tags.append(text)
        score = int(group.get("score") or 0)
        if not score:
            score = max((int(m.get("score") or 0) for m in members), default=0)
        origins = {str(m.get("origin") or "llm") for m in members}
        out.append(
            {
                "start_ms": start,
                "end_ms": end,
                "title": str(group.get("title") or fallback_title).strip()[:80] or fallback_title,
                "thesis": str(group.get("thesis") or "").strip()[:300],
                "subtitle": _clean_subtitle(group.get("subtitle")),
                "tags": tags[:6],
                "score": max(0, min(100, score)),
                "continues_from_prev": False,
                "continues_to_next": False,
                "origin": "llm" if "llm" in origins else "rule",
                "tier": "chapter",
                "sections": members,
            }
        )
    out.sort(key=lambda d: (int(d["start_ms"]), int(d["end_ms"])))
    # 给成员小节打上归属键：_finalize_chapters 会重建字典，靠这个键把父子重新连起来。
    for key, chapter in enumerate(out):
        chapter["chapter_key"] = key
        for member in chapter["sections"]:
            member["chapter_key"] = key
    return out


def premerge_chunk_chapters(
    drafts: Sequence[dict[str, Any]], *, overlap_ms: int = 90_000
) -> list[dict[str, Any]]:
    """规则预合并：把相邻分块在重叠窗口内、被标记延续的章节并回一个。

    判据两条同时成立才合并：①来自相邻分块（chunk_index 相差 <=1）；②前章
    continues_to_next 或后章 continues_from_prev，且在重叠窗口内衔接
    （next.start_ms <= prev.end_ms + overlap_ms）。跨大段空隙的错误标记不会被并。
    """
    ordered = sorted(
        (dict(item) for item in drafts or []),
        key=lambda d: (int(d.get("start_ms") or 0), int(d.get("end_ms") or 0)),
    )
    merged: list[dict[str, Any]] = []
    for item in ordered:
        if merged:
            prev = merged[-1]
            adjacent = (
                0 <= int(item.get("chunk_index") or 0) - int(prev.get("chunk_index") or 0) <= 1
            )
            linked = bool(prev.get("continues_to_next")) or bool(item.get("continues_from_prev"))
            touching = int(item["start_ms"]) <= int(prev["end_ms"]) + max(0, int(overlap_ms))
            if adjacent and linked and touching:
                prev["end_ms"] = max(int(prev["end_ms"]), int(item["end_ms"]))
                if item.get("thesis") and item["thesis"] not in str(prev.get("thesis") or ""):
                    joined = str(prev.get("thesis") or "") + "；" + str(item["thesis"])
                    prev["thesis"] = joined.strip("；")[:400]
                prev["tags"] = list(
                    dict.fromkeys(list(prev.get("tags") or []) + list(item.get("tags") or []))
                )[:8]
                prev["score"] = max(int(prev.get("score") or 0), int(item.get("score") or 0))
                prev["continues_to_next"] = bool(item.get("continues_to_next"))
                if prev.get("origin") != item.get("origin"):
                    both = (prev.get("origin"), item.get("origin"))
                    prev["origin"] = "llm" if "llm" in both else "rule"
                continue
        merged.append(dict(item))
    return merged


# -------------------------------------------------------------------- B1/B2 主流程


def _realign_chapters(
    chapters: Sequence[dict[str, Any]],
    candidates: Sequence[dict[str, Any]],
) -> list[dict[str, Any]]:
    """把大章起止重算成「吸附后小节」的时间包络，并挂上小节序号。

    ``_finalize_chapters`` 会逐章吸附切点，所以聚类时算出的包络会与落库坐标错位。
    这里按 ``notes.chapter_key`` 把吸附后的小节重新分组，用它们的 min/max 覆写大章
    起止；归属键在吸附后可能一个小节都不剩（整组被丢弃）——那种大章直接丢掉，
    绝不留一个没有子节点、坐标靠猜的空壳大章。

    返回的大章带 ``section_indexes``（吸附后小节在 candidates 里的下标），由 service
    按落库顺序映射成真实 id。
    """
    if not chapters:
        return []
    buckets: dict[int, list[int]] = {}
    for index, candidate in enumerate(candidates):
        notes = candidate.get("notes")
        if not isinstance(notes, dict):
            continue
        key = notes.get("chapter_key")
        if key is None:
            continue
        buckets.setdefault(int(key), []).append(index)
    out: list[dict[str, Any]] = []
    for chapter in chapters:
        key = chapter.get("chapter_key")
        indexes = buckets.get(int(key), []) if key is not None else []
        if not indexes:
            continue
        members = [candidates[i] for i in indexes]
        start = min(int(m["start_ms"]) for m in members)
        end = max(int(m["end_ms"]) for m in members)
        if end <= start:
            continue
        item = dict(chapter)
        item.pop("sections", None)
        item["start_ms"] = start
        item["end_ms"] = end
        item["section_indexes"] = indexes
        item["tier"] = "chapter"
        out.append(item)
    out.sort(key=lambda d: (int(d["start_ms"]), int(d["end_ms"])))
    return out


def _finalize_chapters(
    chapters: Sequence[dict[str, Any]],
    rows: Sequence[dict[str, Any]],
    *,
    total: int,
    heat: dict[int, int],
    tolerance_ms: int,
    chunk_count: int,
) -> tuple[list[dict[str, Any]], int]:
    out: list[dict[str, Any]] = []
    dropped = 0
    prev_end = 0
    for chapter in chapters:
        start = max(0, min(int(chapter.get("start_ms") or 0), total))
        end = max(0, min(int(chapter.get("end_ms") or 0), total))
        if end <= start:
            dropped += 1
            continue
        if start < prev_end:
            start = prev_end
        if end <= start:
            dropped += 1
            continue
        trimmed = clipper.trim_silence(rows, start, end)
        start, end = int(trimmed["start_ms"]), int(trimmed["end_ms"])
        snapped = clipper.snap_window(rows, start, end, tolerance_ms=tolerance_ms)
        if int(snapped["end_ms"]) - int(snapped["start_ms"]) >= 1000:
            start, end = int(snapped["start_ms"]), int(snapped["end_ms"])
        start = max(start, prev_end)
        end = min(end, total)
        if end <= start:
            dropped += 1
            continue
        prev_end = end
        heat_bonus = int(round(clipper.heat_ratio(heat, start, end) * clipper.HEAT_BONUS_MAX))
        base_score = int(chapter.get("score") or 0)
        score = max(0, min(100, base_score + heat_bonus))
        notes: dict[str, Any] = {
            "origin": str(chapter.get("origin") or "llm"),
            "thesis": str(chapter.get("thesis") or "").strip()[:300],
            "subtitle": _clean_subtitle(chapter.get("subtitle")),
            "chunk_count": chunk_count,
            "mode": "chunked",
            "base_score": base_score,
            "heat_bonus": heat_bonus,
            "tier": "section",
        }
        # 归属键只在小节来自 REDUCE 聚类时才有；单层结构不写这个键。
        if chapter.get("chapter_key") is not None:
            notes["chapter_key"] = int(chapter["chapter_key"])
        out.append(
            {
                "kind": "segment",
                "start_ms": start,
                "end_ms": end,
                "ranges": [{"start_ms": start, "end_ms": end}],
                "title": str(chapter.get("title") or "章节").strip()[:80],
                "reason": str(chapter.get("thesis") or "").strip()[:300],
                "quote": "",
                "tags": list(chapter.get("tags") or []),
                "score": score,
                "base_score": base_score,
                "heat_bonus": heat_bonus,
                "notes": notes,
            }
        )
    return out, dropped


def _compact_top_chapters(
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


def analyze_chapters(
    segments: Sequence[dict[str, Any]],
    *,
    client: Any,
    duration_ms: int = 0,
    chunk_minutes: int = 15,
    overlap_seconds: int = 90,
    max_chunk_chars: int = 18_000,
    concurrency: int = 3,
    tolerance_ms: int = 2_000,
    min_chapter_ms: int = 120_000,
    precomputed_heat: dict[int, int] | None = None,
    summary_context: str = "",
    chapter_granularity: str = "natural",
    model: str = "",
    retries: int = 1,
    on_progress: Callable[[str], None] | None = None,
    on_ratio: Callable[[float, str], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """B1 分块 Map 产语义小节 + B2 跨块 Reduce 聚类大章（决策 #7）。

    返回 ``{"candidates": [小节...], "chapters": [大章...], ...}``：小节是扁平权威
    坐标，大章只带 ``sections`` 子节点列表且起止由子小节包络硬算。``on_ratio`` 收
    ``(本函数内的 0–1 比例, 阶段文案)``，由调用方映射进任务总进度窗口（决策 #8）。
    """
    rows = [seg for seg in segments or [] if _text_of(seg)]
    if not rows:
        raise WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
    total = int(duration_ms or 0) or max(int(seg.get("end_ms") or 0) for seg in rows)
    total = max(total, max(int(seg.get("end_ms") or 0) for seg in rows))
    heat = dict(precomputed_heat or {})
    chunks = build_time_chunks(
        rows,
        duration_ms=total,
        chunk_minutes=chunk_minutes,
        overlap_seconds=overlap_seconds,
        max_chunk_chars=max_chunk_chars,
    )
    map_tpl, reduce_tpl = _load_templates()
    summary = str(summary_context or "").strip()
    notes: list[str] = []

    def _emit_ratio(value: float, stage: str) -> None:
        if on_ratio is not None:
            on_ratio(max(0.0, min(1.0, float(value))), stage)

    # 决策 #8 的「仅树」权重：准备 0–5% / MAP 5–85% / REDUCE 85–95% / 收尾 100%。
    _emit_ratio(0.05, "准备分块")

    def map_one(chunk: dict[str, Any]) -> tuple[int, list[dict[str, Any]], bool, list[str]]:
        if should_cancel and should_cancel():
            raise WBError("CANCELED", "任务已取消")
        subset = {
            slot: cnt
            for slot, cnt in heat.items()
            if int(chunk["start_ms"]) <= slot < int(chunk["end_ms"])
        }
        prompt = (
            map_tpl.replace("$duration", f"{total // 1000} 秒（{clipper.stamp(total)}）")
            .replace("$chunk_window", _window_text(chunk, len(chunks)))
            .replace("$lines", _format_lines(chunk["segments"]))
            .replace("$danmaku", clipper.danmaku_note([], subset))
            .replace("$summary", summary or "（无）")
        )
        local_notes: list[str] = []
        try:
            text = _ask(
                client,
                prompt,
                retries=retries,
                on_progress=on_progress,
                label=f"分章第 {chunk['chunk_index'] + 1} 块",
                propagate_rate_limit=True,
            )
            parsed = _parse_chapters(text)
            drafts = [
                d
                for item in parsed
                if (
                    d := _draft(
                        item,
                        chunk_index=chunk["chunk_index"],
                        window_start=chunk["start_ms"],
                        window_end=chunk["end_ms"],
                        origin="llm",
                    )
                )
            ]
            if not drafts:
                raise WBError("LLM_BAD_RESPONSE", "分章结果为空")
            return chunk["chunk_index"], drafts, True, local_notes
        except RateLimitSignal:
            # 429 必须冒到调度器：在那里做全局冷却 + 降并发后重派，不能就地兜底成规则章。
            raise
        except WBError as exc:
            if exc.code == "CANCELED":
                raise
            local_notes.append(
                f"第 {chunk['chunk_index'] + 1} 块分章失败，已规则兜底：{exc.message}"
            )
        except Exception as exc:  # noqa: BLE001 - 任意异常都退回规则，不整批作废
            local_notes.append(f"第 {chunk['chunk_index'] + 1} 块分章失败，已规则兜底：{exc}")
        return (
            chunk["chunk_index"],
            _rule_chunk_chapters(chunk, min_chapter_ms),
            False,
            local_notes,
        )

    # 决策 #4/#8：分块走共享调度器，拿到 429 全局冷却 + 自适应降并发 + 取消即停派发。
    # 并发上限由调用方传 cfg.clip.concurrency（1–32），这里不再私自压到 3。
    map_done = {"n": 0}

    def _map_progress(done: int, total_blocks: int) -> None:
        map_done["n"] = done
        ratio = 0.05 + 0.80 * (done / max(1, total_blocks))
        _emit_ratio(ratio, f"分章 {done}/{total_blocks}")
        if on_progress is not None:
            on_progress(f"分章 {done}/{total_blocks}")

    def _map_exhausted(chunk: dict[str, Any], error: Any) -> tuple[int, list, bool, list[str]]:
        """决策 #8：单块 429 重试耗尽只跳过该块，其余块照常归并落库并写进 notes。"""
        index = int(chunk["chunk_index"])
        note = f"第 {index + 1} 块经 429 退避重试仍失败，已跳过：{error}"
        logger.warning(note)
        if on_progress is not None:
            on_progress(note)
        return index, [], False, [note]

    results, map_canceled = run_batches_concurrently(
        list(chunks),
        map_one,
        concurrency=max(1, int(concurrency)),
        cancel=should_cancel,
        on_progress=_map_progress,
        on_log=on_progress,
        on_rate_limit_exhausted=_map_exhausted,
    )
    if map_canceled or (should_cancel and should_cancel()):
        raise WBError("CANCELED", "任务已取消")
    # 调度器保序返回，但分块结果本身要按 chunk_index 排（异常兜底可能乱序）。
    results = [item for item in results if item is not None]
    results.sort(key=lambda item: item[0])
    drafts: list[dict[str, Any]] = []
    any_llm = False
    for _index, chunk_drafts, ok, chunk_notes in results:
        drafts.extend(chunk_drafts)
        any_llm = any_llm or ok
        notes.extend(chunk_notes)

    chunk_ms = max(60_000, int(chunk_minutes) * 60_000)
    overlap_ms = min(max(0, int(overlap_seconds) * 1000), chunk_ms // 2)
    premerged = premerge_chunk_chapters(drafts, overlap_ms=overlap_ms)
    final_sections = premerged
    chapters: list[dict[str, Any]] = []
    _emit_ratio(0.85, "跨块归并")
    if len(chunks) > 1 and len(drafts) >= 2 and any_llm:
        # REDUCE 只做聚类：喂的是小节摘要 + 0 开始编号，要回来的是 section_ids。
        # 必须用 final_sections（预合并后的副本）当聚类对象，不能再用 drafts：
        # _group_sections 会把 chapter_key 打在传进去的 dict 上，而
        # premerge_chunk_chapters 返回的是 dict 副本 —— 拿 drafts 聚类，归属键
        # 就落在没人再读的对象上，_finalize_chapters 会认不出任何大章。
        ordered = sorted(
            final_sections, key=lambda d: (int(d.get("start_ms") or 0), int(d.get("end_ms") or 0))
        )
        payload = [
            {
                "index": index,
                "start_hint_ms": d["start_ms"],
                "end_hint_ms": d["end_ms"],
                "title": d["title"],
                "thesis": d["thesis"],
                "subtitle": d.get("subtitle") or "",
                "tags": d["tags"],
                "score": d["score"],
                "continues_from_prev": d["continues_from_prev"],
                "continues_to_next": d["continues_to_next"],
                "chunk_index": d.get("chunk_index"),
            }
            for index, d in enumerate(ordered)
        ]
        reduce_prompt = (
            reduce_tpl.replace("$duration", f"{total // 1000} 秒（{clipper.stamp(total)}）")
            .replace("$granularity", granularity_guide(chapter_granularity))
            .replace("$sections", json.dumps(payload, ensure_ascii=False, indent=2))
            .replace("$summary", summary or "（无）")
        )
        try:
            text = _ask(
                client,
                reduce_prompt,
                retries=retries,
                on_progress=on_progress,
                label="全片归并",
                # 下面有 except RateLimitSignal 就地降级：不传 True 这条分支是死代码，
                # 429 会先被 _ask 空转两次重试再退化成 WBError。
                propagate_rate_limit=True,
            )
            groups = [
                item for item in _parse_chapters(text) if isinstance(item.get("section_ids"), list)
            ]
            grouped = _group_sections(ordered, groups)
            if grouped:
                # 只校验「小节有没有被丢掉」：坐标由程序硬算，不再比覆盖率。
                covered = {id(m) for chapter in grouped for m in chapter["sections"]}
                missing = [d for d in ordered if id(d) not in covered]
                if missing:
                    notes.append(f"归并漏掉 {len(missing)} 个小节，已按时间顺序并入相邻大章")
                chapters = grouped
            else:
                notes.append("归并模型没给出可用聚类，已退化为单层小节结构")
        except RateLimitSignal as exc:
            # REDUCE 不在调度器里，裸抛会把整条任务炸掉；降级为单层小节结构。
            notes.append(f"归并模型限流失败，已退化为单层小节结构：{exc.error}")
        except WBError as exc:
            if exc.code == "CANCELED":
                raise
            notes.append(f"归并模型失败，已退化为单层小节结构：{exc.message}")

    _emit_ratio(0.95, "吸附切点")
    candidates, dropped = _finalize_chapters(
        final_sections,
        rows,
        total=total,
        heat=heat,
        tolerance_ms=tolerance_ms,
        chunk_count=len(chunks),
    )
    if not candidates:
        raise WBError("LLM_BAD_RESPONSE", "分块分章没有产出任何有效章节")
    # 大章的起止必须跟着**吸附后**的小节走，否则父子坐标会在吸附处错位。
    chapters = _realign_chapters(chapters, candidates)
    chapters, reduce_merged_pairs = _compact_top_chapters(chapters)
    if reduce_merged_pairs:
        notes.append(
            f"大章数超 B 站 10 章上限，已确定性合并 {reduce_merged_pairs} 对相邻大章收敛至 ≤10 章"
        )
    _emit_ratio(1.0, "分章完成")
    return {
        "candidates": candidates,
        "chapters": chapters,
        "dropped": dropped,
        "notes": notes,
        "source": "llm" if any_llm else "rule",
        "chunk_count": len(chunks),
        "model": model,
    }


# --------------------------------------------------------------------- B3 章内高光


def _chapter_ranges(chapter: dict[str, Any]) -> list[dict[str, Any]]:
    ranges = chapter.get("ranges")
    if ranges:
        norm = clip_ranges.normalize_ranges(ranges)
        if norm:
            return norm
    start = int(chapter.get("start_ms") or 0)
    end = int(chapter.get("end_ms") or 0)
    return [{"start_ms": start, "end_ms": end}] if end > start else []


def _clamp_highlight(
    start: int, end: int, ranges: Sequence[dict[str, Any]]
) -> tuple[int, int] | None:
    """在全部子段里挑与 [start, end] 重叠时长最大、且 >=1000ms 的那一段交集。

    旧写法遇到第一个刚满 1 秒的子段就返回，会把一个横跨多子段的长窗口
    压成开头那 1 秒；这里必须比完整重叠长度。
    """
    best: tuple[int, int] | None = None
    best_span = 0
    for row in ranges:
        left = max(int(start), int(row["start_ms"]))
        right = min(int(end), int(row["end_ms"]))
        span = right - left
        if span >= 1000 and span > best_span:
            best = (left, right)
            best_span = span
    return best


def _rule_chapter_highlights(
    chapter_ranges: Sequence[dict[str, Any]],
    segments: Sequence[dict[str, Any]],
    heat: dict[int, int],
    *,
    count: int,
    ranges_limits: dict[str, tuple[int, int]] | None = None,
    tolerance_ms: int = 2_000,
) -> list[dict[str, Any]]:
    """章内规则兜底：只在 chapter_ranges 内部按热度峰值/均匀步长切窗口。

    clipper.rule_candidates 从 0ms 起算，非首章会被 envelope_start 整段滤掉，
    所以 LLM 连续失败时必须由这里补位，保证任意位置的章节都产出章内高光。
    """
    limits = ranges_limits or clipper.RANGES
    low, high = limits.get("highlight", clipper.RANGES["highlight"])
    win = max(int(low), min(int(high), int(clipper.RULE_WINDOW_MS)))
    win = max(1, win)
    anchors: list[tuple[int, int, int]] = []
    seen: set[int] = set()
    hot: list[tuple[int, int, int, int]] = []
    for row in chapter_ranges:
        start = int(row["start_ms"])
        end = int(row["end_ms"])
        for slot, cnt in heat.items():
            if start <= int(slot) < end:
                hot.append((int(cnt), start, end, int(slot)))
    hot.sort(key=lambda item: (-item[0], item[3]))
    for _cnt, start, end, slot in hot:
        anchor = max(start, min(end - win, slot))
        if anchor not in seen:
            anchors.append((start, end, anchor))
            seen.add(anchor)
        if len(anchors) >= count:
            break
    for row in chapter_ranges:
        if len(anchors) >= count:
            break
        start = int(row["start_ms"])
        end = int(row["end_ms"])
        span = end - start
        if span <= 0:
            continue
        room = max(0, span - win)
        steps = max(1, min(max(1, int(count)), span // max(1, win)))
        for index in range(steps):
            anchor = start if steps == 1 else start + int(round(room * index / (steps - 1)))
            anchor = max(start, min(end - win, anchor))
            if anchor not in seen:
                anchors.append((start, end, anchor))
                seen.add(anchor)
            if len(anchors) >= count:
                break
    out: list[dict[str, Any]] = []
    for start, end, anchor in anchors:
        if len(out) >= count:
            break
        right = min(end, anchor + win)
        if right - anchor < int(low):
            anchor = max(start, right - win)
            right = min(end, anchor + win)
        if right - anchor < 1000:
            continue
        trimmed = clipper.trim_silence(segments, anchor, right)
        snapped = clipper.snap_window(
            segments,
            int(trimmed["start_ms"]),
            int(trimmed["end_ms"]),
            tolerance_ms=tolerance_ms,
        )
        picked = _clamp_highlight(int(snapped["start_ms"]), int(snapped["end_ms"]), chapter_ranges)
        if not picked:
            continue
        left, right2 = picked
        ratio = clipper.heat_ratio(heat, left, right2) if heat else 0.0
        bonus = int(round(ratio * clipper.HEAT_BONUS_MAX))
        out.append(
            {
                "kind": "highlight",
                "start_ms": int(left),
                "end_ms": int(right2),
                "title": f"第 {len(out) + 1} 段（规则候选）",
                "reason": "模型没给出可用结果，按本章时间窗口切的",
                "quote": "",
                "score": 40 + bonus,
                "base_score": 40,
                "heat_bonus": bonus,
                "tags": [],
                "trimmed": True,
                "origin": "rule",
            }
        )
    return out


def extract_chapter_highlights(
    chapter: dict[str, Any],
    segments: Sequence[dict[str, Any]],
    *,
    client: Any,
    duration_ms: int = 0,
    count: int = 3,
    ranges_limits: dict[str, tuple[int, int]] | None = None,
    tolerance_ms: int = 2_000,
    precomputed_heat: dict[int, int] | None = None,
    model: str = "",
    retries: int = 1,
    on_progress: Callable[[str], None] | None = None,
    on_ratio: Callable[[float, str], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
    propagate_rate_limit: bool = False,
) -> list[dict[str, Any]]:
    """只喂本章有效区间内的字幕 + title/thesis + 本章热度，抽 1–4 条高光。

    on_ratio 收 (本函数内的 0–1 比例, 阶段文案)；单章只有一次模型调用，所以只有
    起止两点。批级真实分母由并发调度器的 on_progress 提供，两者不混用。

    ``propagate_rate_limit`` 只在并发高光 worker 里传 True（429 → RateLimitSignal
    交给调度器）；单章 ``_highlights_job`` 保持 False，走规则兜底。
    """
    if on_ratio:
        on_ratio(0.0, "章内高光")
    if should_cancel and should_cancel():
        raise WBError("CANCELED", "任务已取消")
    chapter_ranges = _chapter_ranges(chapter)
    if not chapter_ranges:
        return []
    envelope_start = min(int(row["start_ms"]) for row in chapter_ranges)
    envelope_end = max(int(row["end_ms"]) for row in chapter_ranges)
    scoped = clip_ranges.filter_segments_for_ranges(segments, chapter_ranges)
    if not scoped:
        return []
    heat = {
        slot: cnt
        for slot, cnt in dict(precomputed_heat or {}).items()
        if envelope_start <= slot < envelope_end
    }
    thesis = ""
    notes_obj = chapter.get("notes")
    if isinstance(notes_obj, dict):
        thesis = str(notes_obj.get("thesis") or "")
    thesis = thesis or str(chapter.get("reason") or "")
    context = f"【所属章节】{chapter.get('title') or ''}\n【本章核心论点】{thesis}"
    total = int(duration_ms or 0) or envelope_end
    out = clipper.generate(
        scoped,
        client=client,
        duration_ms=total,
        kinds=["highlight"],
        count=max(1, int(count)),
        model=model,
        summary_context=context,
        on_progress=on_progress,
        retries=retries,
        tolerance_ms=tolerance_ms,
        ranges_limits=ranges_limits,
        precomputed_heat=heat,
        propagate_rate_limit=propagate_rate_limit,
    )
    highlights: list[dict[str, Any]] = []
    for item in out.get("candidates") or []:
        start = max(int(item.get("start_ms") or 0), envelope_start)
        end = min(int(item.get("end_ms") or 0), envelope_end)
        picked = _clamp_highlight(start, end, chapter_ranges)
        if not picked:
            continue
        left, right = picked
        item = dict(item)
        item["kind"] = "highlight"
        item["start_ms"] = left
        item["end_ms"] = right
        item["ranges"] = [{"start_ms": left, "end_ms": right}]
        item["parent_id"] = chapter.get("id")
        highlights.append(item)
    if not highlights:
        # 关键兜底：非首章 LLM 失败时 rule_candidates 从 0ms 起算会被整段滤掉，
        # 必须在这里按章内范围补出至少 1 条合法高光。
        highlights = _rule_chapter_highlights(
            chapter_ranges,
            segments,
            heat,
            count=max(1, int(count)),
            ranges_limits=ranges_limits,
            tolerance_ms=tolerance_ms,
        )
    if on_ratio:
        on_ratio(1.0, "章内高光")
    return highlights


# --------------------------------------------------------------------- C1 三档去水

COMPACT_LEVELS = ("light", "standard", "aggressive")

_COMPACT_GUIDE = {
    "light": (
        "只删明显长时间冷场、设备调试、纯念感谢、与本章主旨完全无关的弹幕闲聊插叙；"
        "保留正常思考停顿、举例铺垫与过渡句，优先口播流畅自然。"
    ),
    "standard": (
        "在 light 基础上进一步剔除明显重复啰嗦、绕圈子铺垫与低信息量口水段；"
        "仍保留必要的例子与承上启下。"
    ),
    "aggressive": "只保留核心论点、关键论据/案例与结论收束，最大化信息密度。",
}

_PROMPTS_DIR = Path(__file__).resolve().parent.parent / "resources" / "prompts"


def _load_prompt_file(name: str) -> str:
    path = _PROMPTS_DIR / name
    try:
        return path.read_text(encoding="utf-8")
    except OSError as exc:  # pragma: no cover - 装机缺文件才会触发
        raise WBError("DEPENDENCY_MISSING", f"缺少提示词文件：{name}") from exc


def _range_total(ranges: Sequence[dict[str, Any]]) -> int:
    return sum(max(0, int(r.get("end_ms") or 0) - int(r.get("start_ms") or 0)) for r in ranges)


def _subtract_ranges(
    base: Sequence[dict[str, Any]], cut: Sequence[dict[str, Any]]
) -> list[dict[str, Any]]:
    """集合补集：base − cut。输入按 clip_ranges.normalize_ranges 规整后返回升序不重叠段。"""
    norm_base = clip_ranges.normalize_ranges(base)
    norm_cut = clip_ranges.normalize_ranges(cut)
    pieces: list[dict[str, Any]] = []
    for row in norm_base:
        start = int(row["start_ms"])
        end = int(row["end_ms"])
        remain: list[tuple[int, int]] = [(start, end)]
        for drop in norm_cut:
            cut_start = int(drop["start_ms"])
            cut_end = int(drop["end_ms"])
            nxt: list[tuple[int, int]] = []
            for left, right in remain:
                if cut_end <= left or cut_start >= right:
                    nxt.append((left, right))
                    continue
                if cut_start > left:
                    nxt.append((left, min(cut_start, right)))
                if cut_end < right:
                    nxt.append((max(cut_end, left), right))
            remain = nxt
        pieces.extend({"start_ms": left, "end_ms": right} for left, right in remain)
    return clip_ranges.normalize_ranges(pieces)


def _parse_json_payload(raw: str, key: str, *, allow_strings: bool = False) -> list[Any]:
    text = str(raw or "").strip()
    if not text:
        raise WBError("LLM_BAD_RESPONSE", "模型没有返回内容")
    fenced = _FENCE.search(text)
    if fenced:
        text = fenced.group(1).strip()
    if not text.startswith(("{", "[")):
        start = min([i for i in (text.find("{"), text.find("[")) if i >= 0], default=-1)
        if start < 0:
            raise WBError("LLM_BAD_RESPONSE", "模型返回里找不到 JSON")
        text = text[start:]
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        data = parse_json(text)
        if data is None:
            raise WBError("LLM_BAD_RESPONSE", "模型返回的 JSON 解析失败") from None
    rows = data.get(key) if isinstance(data, dict) else data
    if not isinstance(rows, list):
        raise WBError("LLM_BAD_RESPONSE", f"模型返回里没有 {key} 数组")
    return [
        item for item in rows if isinstance(item, dict) or (allow_strings and isinstance(item, str))
    ]


def _merge_texts(left: str, right: str) -> str:
    parts: list[str] = []
    for text in (left, right):
        text = str(text or "").strip()
        if text and text not in parts:
            parts.append(text)
    return " / ".join(parts)


def _normalize_drops(drops: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    """去水段专用规整：升序、严格重叠合并、保留 category 与 reason。

    clip_ranges.normalize_ranges 只认 start/end/label/reason，会把 category
    静默洗掉；水段分类是界面展示的硬信息，不能走那条通用函数。
    """
    rows: list[dict[str, Any]] = []
    for drop in drops or []:
        try:
            start = int(drop.get("start_ms") or 0)
            end = int(drop.get("end_ms") or 0)
        except (TypeError, ValueError):
            continue
        if end <= start:
            continue
        rows.append(
            {
                "start_ms": max(0, start),
                "end_ms": max(0, end),
                "category": str(drop.get("category") or "").strip()[:20],
                "reason": str(drop.get("reason") or "").strip()[:200],
            }
        )
    rows.sort(key=lambda row: (int(row["start_ms"]), int(row["end_ms"])))
    merged: list[dict[str, Any]] = []
    for row in rows:
        if merged and int(row["start_ms"]) < int(merged[-1]["end_ms"]):
            last = merged[-1]
            last["end_ms"] = max(int(last["end_ms"]), int(row["end_ms"]))
            last["category"] = _merge_texts(last["category"], row["category"])
            last["reason"] = _merge_texts(last["reason"], row["reason"])
            continue
        merged.append(row)
    return merged


def _parse_drop_ranges(raw: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for item in _parse_json_payload(raw, "drop_ranges"):
        try:
            start = int(float(item.get("start_ms", item.get("start_hint_ms"))))
            end = int(float(item.get("end_ms", item.get("end_hint_ms"))))
        except (TypeError, ValueError):
            continue
        if end <= start:
            continue
        out.append(
            {
                "start_ms": start,
                "end_ms": end,
                "category": str(item.get("category") or "").strip()[:20],
                "reason": str(item.get("reason") or "").strip()[:200],
            }
        )
    return _normalize_drops(out)


def _clamp_drops_to_base(
    drops: Sequence[dict[str, Any]], base: Sequence[dict[str, Any]]
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for drop in drops:
        for row in base:
            left = max(int(drop["start_ms"]), int(row["start_ms"]))
            right = min(int(drop["end_ms"]), int(row["end_ms"]))
            if right - left < 1000:
                continue
            out.append(
                {
                    "start_ms": left,
                    "end_ms": right,
                    "category": drop.get("category") or "",
                    "reason": drop.get("reason") or "",
                }
            )
    return _normalize_drops(out)


def _compact_prompt(
    template: str,
    chapter: dict[str, Any],
    *,
    chunk: dict[str, Any],
    total_chunks: int,
    level: str,
    heat: dict[int, int],
) -> str:
    window = (
        f"第 {chunk['chunk_index'] + 1}/{total_chunks} 块，"
        f"[{clipper.stamp(int(chunk['start_ms']))}–{clipper.stamp(int(chunk['end_ms']))}]"
    )
    thesis = ""
    notes_obj = chapter.get("notes")
    if isinstance(notes_obj, dict):
        thesis = str(notes_obj.get("thesis") or "")
    thesis = thesis or str(chapter.get("reason") or "")
    return (
        template.replace("$chapter_title", str(chapter.get("title") or ""))
        .replace("$chapter_thesis", thesis)
        .replace("$chapter_window", window)
        .replace("$level", level)
        .replace("$level_guide", _COMPACT_GUIDE[level])
        .replace("$lines", _format_lines(chunk["segments"]))
        .replace("$danmaku", clipper.danmaku_note([], heat))
    )


def compact_chapter(
    chapter: dict[str, Any],
    segments: Sequence[dict[str, Any]],
    *,
    client: Any,
    duration_ms: int = 0,
    level: str = "light",
    min_keep_ms: int = 15_000,
    min_cut_gap_ms: int = 4_000,
    max_ranges: int = 10,
    tolerance_ms: int = 2_000,
    chunk_minutes: int = 15,
    overlap_seconds: int = 90,
    max_chunk_chars: int = 18_000,
    precomputed_heat: dict[int, int] | None = None,
    model: str = "",
    retries: int = 1,
    on_progress: Callable[[str], None] | None = None,
    on_ratio: Callable[[float, str], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
    propagate_rate_limit: bool = False,
) -> dict[str, Any]:
    """章内三档去水：模型报 drop_ranges，代码做补集 + 确定性护栏。

    on_ratio 收 (本函数内的 0–1 比例, 阶段文案)；分块循环按真实分母上报，
    调用方把它映射进任务总进度窗口（决策 #8：进度必须来自真实分母）。

    ``propagate_rate_limit`` 只在并发去水 worker 里传 True：那时 429 会变成
    ``RateLimitSignal`` 交给调度器冷却重派；单章 ``_compact_job`` 保持 False，
    429 走本函数自己的「跳过该块、保守保留整章」路径，不裸漏到任务外。
    """
    emit = on_ratio or (lambda _ratio, _stage: None)
    emit(0.0, "章内去水")
    if level not in COMPACT_LEVELS:
        raise WBError("VALIDATION", f"compact level 只能是 {'/'.join(COMPACT_LEVELS)}")
    if should_cancel and should_cancel():
        raise WBError("CANCELED", "任务已取消")
    notes: list[str] = []
    notes_obj = chapter.get("notes")
    original_note = notes_obj.get("original_ranges") if isinstance(notes_obj, dict) else None
    if isinstance(original_note, list) and original_note:
        base_ranges = clip_ranges.normalize_ranges(original_note)
    else:
        base_ranges = _chapter_ranges(chapter)
    if not base_ranges:
        return {
            "ranges": [],
            "original_ranges": [],
            "dropped_ranges": [],
            "level": level,
            "saved_ms": 0,
            "saved_ratio": 0.0,
            "notes": ["该章没有有效时间范围，无法去水"],
            "source": "fallback",
        }
    scoped = clip_ranges.filter_segments_for_ranges(segments, base_ranges)
    total = int(duration_ms or 0) or max(int(r["end_ms"]) for r in base_ranges)
    envelope_start = min(int(r["start_ms"]) for r in base_ranges)
    envelope_end = max(int(r["end_ms"]) for r in base_ranges)
    heat = {
        int(slot): int(cnt)
        for slot, cnt in dict(precomputed_heat or {}).items()
        if envelope_start <= int(slot) < envelope_end
    }
    template = _load_prompt_file("clip_compact.md")
    span = envelope_end - envelope_start
    if span > 25 * 60 * 1000 or _chunk_chars(scoped) > int(max_chunk_chars):
        chunks = build_time_chunks(
            scoped,
            duration_ms=total,
            chunk_minutes=chunk_minutes,
            overlap_seconds=overlap_seconds,
            max_chunk_chars=max_chunk_chars,
        )
    else:
        chunks = [
            {
                "chunk_index": 0,
                "start_ms": envelope_start,
                "end_ms": envelope_end,
                "segments": list(scoped),
                "chars": _chunk_chars(scoped),
            }
        ]
    if not scoped or not chunks:
        return {
            "ranges": base_ranges,
            "original_ranges": base_ranges,
            "dropped_ranges": [],
            "level": level,
            "saved_ms": 0,
            "saved_ratio": 0.0,
            "notes": ["本章有效区间内没有字幕，保留原章"],
            "source": "fallback",
        }
    raw_drops: list[dict[str, Any]] = []
    success = 0
    for chunk in chunks:
        if should_cancel and should_cancel():
            raise WBError("CANCELED", "任务已取消")
        emit(int(chunk["chunk_index"]) / max(1, len(chunks)), "章内去水")
        if on_progress:
            on_progress(f"去水第 {chunk['chunk_index'] + 1}/{len(chunks)} 块")
        prompt = _compact_prompt(
            template,
            chapter,
            chunk=chunk,
            total_chunks=len(chunks),
            level=level,
            heat=heat,
        )
        try:
            text = _ask(
                client,
                prompt,
                retries=retries,
                on_progress=on_progress,
                label=f"去水第 {chunk['chunk_index'] + 1} 块",
                propagate_rate_limit=propagate_rate_limit,
            )
            parsed = _parse_drop_ranges(text)
        except RateLimitSignal as exc:
            if propagate_rate_limit:
                raise
            # 非调度器调用点（单章 _compact_job）不该看到它；真看到了也只跳过这一块，
            # 绝不让未捕获的 RateLimitSignal 把整条任务炸掉。
            notes.append(f"第 {chunk['chunk_index'] + 1} 块去水触发限流，已跳过：{exc.error}")
            continue
        except WBError as exc:
            if exc.code == "CANCELED":
                raise
            notes.append(f"第 {chunk['chunk_index'] + 1} 块去水失败，已跳过：{exc.message}")
            continue
        success += 1
        raw_drops.extend(parsed)
    emit(0.9, "章内去水")
    drops = _clamp_drops_to_base(raw_drops, base_ranges)
    source = "llm" if success else "fallback"
    if not success:
        notes.append("所有分块去水都失败，保守保留整章（不删除任何内容）")
        return {
            "ranges": base_ranges,
            "original_ranges": base_ranges,
            "dropped_ranges": [],
            "level": level,
            "saved_ms": 0,
            "saved_ratio": 0.0,
            "notes": notes,
            "source": "fallback",
        }
    keep_raw = _subtract_ranges(base_ranges, drops)
    if not keep_raw:
        notes.append("模型试图切掉整章，已安全回退保留原章")
        keep_raw = list(base_ranges)
    final_ranges = clip_ranges.snap_ranges(
        keep_raw,
        scoped,
        duration_ms=total,
        tolerance_ms=tolerance_ms,
        min_keep_ms=min_keep_ms,
        min_cut_gap_ms=min_cut_gap_ms,
        max_ranges=max_ranges,
    )
    if not final_ranges:
        notes.append("去水护栏把保留段压空了，已回退保留原章")
        final_ranges = list(base_ranges)
    effective_dropped: list[dict[str, Any]] = []
    for gap in _subtract_ranges(base_ranges, final_ranges):
        best = None
        best_overlap = 0
        for drop in drops:
            overlap = max(
                0,
                min(int(gap["end_ms"]), int(drop["end_ms"]))
                - max(int(gap["start_ms"]), int(drop["start_ms"])),
            )
            if overlap > best_overlap:
                best = drop
                best_overlap = overlap
        effective_dropped.append(
            {
                "start_ms": int(gap["start_ms"]),
                "end_ms": int(gap["end_ms"]),
                "category": (best or {}).get("category") or "护栏合并",
                "reason": (best or {}).get("reason") or "由最小保留/最小切除间隔护栏合并",
            }
        )
    saved_ms = max(0, _range_total(base_ranges) - _range_total(final_ranges))
    return {
        "ranges": final_ranges,
        "original_ranges": base_ranges,
        "dropped_ranges": effective_dropped,
        "level": level,
        "saved_ms": saved_ms,
        "saved_ratio": round(saved_ms / max(1, _range_total(base_ranges)), 4),
        "notes": notes,
        "source": source,
    }


# --------------------------------------------------------------------- C2 主题聚合


def _parse_topic_ids(raw: str) -> list[str]:
    out: list[str] = []
    for item in _parse_json_payload(raw, "chapter_ids", allow_strings=True):
        if isinstance(item, str):
            if item.strip():
                out.append(item.strip())
        elif item.get("id"):
            out.append(str(item["id"]).strip())
    return out


def _parse_topic_segments(raw: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for item in _parse_json_payload(raw, "segments"):
        try:
            start = int(float(item.get("start_hint_ms", item.get("start_ms"))))
            end = int(float(item.get("end_hint_ms", item.get("end_ms"))))
            relevance = int(float(item.get("relevance") or 0))
        except (TypeError, ValueError):
            continue
        if end <= start:
            continue
        out.append(
            {
                "start_ms": start,
                "end_ms": end,
                "relevance": max(0, min(100, relevance)),
                "label": str(item.get("label") or "").strip()[:80],
                "reason": str(item.get("reason") or "").strip()[:200],
            }
        )
    return out


def _merge_scored(spans: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    ordered = sorted(spans, key=lambda s: (int(s["start_ms"]), int(s["end_ms"])))
    merged: list[dict[str, Any]] = []
    for span in ordered:
        if merged and int(span["start_ms"]) < int(merged[-1]["end_ms"]):
            last = merged[-1]
            better = span if int(span["relevance"]) > int(last["relevance"]) else last
            last["end_ms"] = max(int(last["end_ms"]), int(span["end_ms"]))
            last["relevance"] = max(int(last["relevance"]), int(span["relevance"]))
            last["label"] = better.get("label") or last.get("label") or ""
            last["reason"] = better.get("reason") or last.get("reason") or ""
            continue
        merged.append(dict(span))
    return merged


def _topic_chunks_for_ranges(
    ranges: Sequence[dict[str, Any]],
    segments: Sequence[dict[str, Any]],
    total: int,
    chunk_minutes: int,
    overlap_seconds: int,
    max_chunk_chars: int,
) -> list[dict[str, Any]]:
    scoped = clip_ranges.filter_segments_for_ranges(segments, ranges)
    if not scoped:
        return []
    return build_time_chunks(
        scoped,
        duration_ms=total,
        chunk_minutes=chunk_minutes,
        overlap_seconds=overlap_seconds,
        max_chunk_chars=max_chunk_chars,
    )


def _heat_bonus_for_ranges(heat_all: dict[int, int], ranges: Sequence[dict[str, Any]]) -> int:
    """按各保留子段的有效时长加权算热度加分，避免用横跨全片的外包络虚高。"""
    total = 0
    weighted = 0.0
    for row in ranges or []:
        start = int(row["start_ms"])
        end = int(row["end_ms"])
        dur = max(0, end - start)
        if dur <= 0:
            continue
        total += dur
        weighted += clipper.heat_ratio(heat_all, start, end) * dur
    if total <= 0:
        return 0
    return int(round((weighted / total) * clipper.HEAT_BONUS_MAX))


def compile_topic(
    topic: str,
    segments: Sequence[dict[str, Any]],
    *,
    client: Any,
    duration_ms: int = 0,
    chapters: Sequence[dict[str, Any]] | None = None,
    chapter_ids: Sequence[str] | None = None,
    max_duration_sec: int = 600,
    chunk_minutes: int = 15,
    overlap_seconds: int = 90,
    max_chunk_chars: int = 18_000,
    min_keep_ms: int = 15_000,
    min_cut_gap_ms: int = 4_000,
    max_ranges: int = 10,
    tolerance_ms: int = 2_000,
    precomputed_heat: dict[int, int] | None = None,
    model: str = "",
    retries: int = 1,
    on_progress: Callable[[str], None] | None = None,
    on_ratio: Callable[[float, str], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """按自定义主题做全片两段检索（章节粗召回 + 块内 EXTRACT）并返回一条多段 segment 载荷。

    on_ratio 收 (本函数内的 0–1 比例, 阶段文案)；块内抽取按真实分母上报，
    调用方把它映射进任务总进度窗口（决策 #8：进度必须来自真实分母）。
    """
    emit = on_ratio or (lambda _ratio, _stage: None)
    clean_topic = str(topic or "").strip()
    if not clean_topic:
        raise WBError("VALIDATION", "topic 不能为空")
    if int(max_duration_sec) < 15:
        raise WBError("VALIDATION", "max_duration_sec 不能小于 15 秒")
    if should_cancel and should_cancel():
        raise WBError("CANCELED", "任务已取消")
    rows = [seg for seg in segments or [] if _text_of(seg)]
    total = int(duration_ms or 0) or max((int(s.get("end_ms") or 0) for s in rows), default=0)
    if not rows or total <= 0:
        raise WBError("NOT_FOUND", f"未在字幕中找到与主题「{clean_topic}」相关的片段")
    notes: list[str] = []
    chapter_list = [c for c in chapters or [] if c.get("id")]
    chapter_by_id = {str(c.get("id")): c for c in chapter_list}
    selected: list[dict[str, Any]] = []
    recalled_ids: list[str] = []
    if chapter_ids:
        for cid in chapter_ids:
            chapter = chapter_by_id.get(str(cid))
            if chapter:
                selected.append(chapter)
        if not selected:
            raise WBError("VALIDATION", "chapter_ids 全部无效，找不到对应章节")
        recalled_ids = [str(c.get("id")) for c in selected]
    elif len(chapter_list) >= 2:
        recall_tpl = _load_prompt_file("clip_topic_compile.md").split("<!-- EXTRACT -->", 1)[0]
        recall_tpl = recall_tpl.replace("<!-- RECALL -->", "", 1).strip()
        summaries = [
            {
                "id": str(c.get("id")),
                "title": str(c.get("title") or ""),
                "thesis": str((c.get("notes") or {}).get("thesis") or c.get("reason") or ""),
                "start_ms": int(c.get("start_ms") or 0),
                "end_ms": int(c.get("end_ms") or 0),
            }
            for c in chapter_list
        ]
        prompt = recall_tpl.replace("$topic", clean_topic).replace(
            "$chapters", json.dumps(summaries, ensure_ascii=False, indent=2)
        )
        try:
            text = _ask(
                client,
                prompt,
                retries=retries,
                on_progress=on_progress,
                label="主题召回",
                # 同 REDUCE：下面有 except RateLimitSignal，不传 True 那条分支永远进不去。
                propagate_rate_limit=True,
            )
            recalled_ids = _parse_topic_ids(text)
            for cid in recalled_ids:
                chapter = chapter_by_id.get(str(cid))
                if chapter:
                    selected.append(chapter)
            if not selected:
                notes.append("章节粗召回为空，回退扫描全片章节")
        except RateLimitSignal as exc:
            # compile_topic 永远不在调度器里跑：这里绝不能裸抛。
            notes.append(f"章节粗召回触发限流，回退扫描全片章节：{exc.error}")
        except WBError as exc:
            if exc.code == "CANCELED":
                raise
            notes.append(f"章节粗召回失败，回退扫描全片章节：{exc.message}")
    else:
        notes.append("没有可用章节树，扫描全片时间块")
    if selected:
        selected_ranges = clip_ranges.normalize_ranges(
            [r for c in selected for r in _chapter_ranges(c)]
        )
        recalled_ids = [str(c.get("id")) for c in selected]
    else:
        selected_ranges = [{"start_ms": 0, "end_ms": total}]
        recalled_ids = []
    chunks = _topic_chunks_for_ranges(
        selected_ranges, rows, total, chunk_minutes, overlap_seconds, max_chunk_chars
    )
    if not chunks:
        raise WBError("NOT_FOUND", f"未在字幕中找到与主题「{clean_topic}」相关的片段")
    extract_tpl = _load_prompt_file("clip_topic_compile.md").split("<!-- EXTRACT -->", 1)[1].strip()
    heat_all = {int(k): int(v) for k, v in dict(precomputed_heat or {}).items()}
    scored: list[dict[str, Any]] = []
    any_llm = False
    for chunk in chunks:
        if should_cancel and should_cancel():
            raise WBError("CANCELED", "任务已取消")
        emit(int(chunk["chunk_index"]) / max(1, len(chunks)), "主题抽取")
        if on_progress:
            on_progress(f"主题抽取第 {chunk['chunk_index'] + 1}/{len(chunks)} 块")
        window = (
            f"第 {chunk['chunk_index'] + 1}/{len(chunks)} 块，"
            f"[{clipper.stamp(int(chunk['start_ms']))}–{clipper.stamp(int(chunk['end_ms']))}]"
        )
        heat = {
            slot: cnt
            for slot, cnt in heat_all.items()
            if int(chunk["start_ms"]) <= slot < int(chunk["end_ms"])
        }
        prompt = (
            extract_tpl.replace("$topic", clean_topic)
            .replace("$chunk_window", window)
            .replace("$lines", _format_lines(chunk["segments"]))
            .replace("$danmaku", clipper.danmaku_note([], heat))
        )
        try:
            text = _ask(
                client,
                prompt,
                retries=retries,
                on_progress=on_progress,
                label=f"主题抽取第 {chunk['chunk_index'] + 1} 块",
                # 同 RECALL：下面有 except RateLimitSignal 跳过该块，必须让它真的冒出来。
                propagate_rate_limit=True,
            )
            found = _parse_topic_segments(text)
        except RateLimitSignal as exc:
            notes.append(f"第 {chunk['chunk_index'] + 1} 块主题抽取触发限流，已跳过：{exc.error}")
            continue
        except WBError as exc:
            if exc.code == "CANCELED":
                raise
            notes.append(f"第 {chunk['chunk_index'] + 1} 块主题抽取失败，已跳过：{exc.message}")
            continue
        any_llm = True
        for item in found:
            for row in selected_ranges:
                left = max(int(item["start_ms"]), int(row["start_ms"]), int(chunk["start_ms"]))
                right = min(int(item["end_ms"]), int(row["end_ms"]), int(chunk["end_ms"]))
                if right - left < 1000:
                    continue
                scored.append(
                    {
                        "start_ms": left,
                        "end_ms": right,
                        "relevance": int(item["relevance"]),
                        "label": item.get("label") or "",
                        "reason": item.get("reason") or "",
                    }
                )
    if not scored:
        raise WBError("NOT_FOUND", f"未在字幕中找到与主题「{clean_topic}」相关的片段")
    merged = _merge_scored(scored)
    cap = max(1, int(max_duration_sec)) * 1000
    while _range_total(merged) > cap and len(merged) > 1:
        lowest = min(range(len(merged)), key=lambda i: int(merged[i]["relevance"]))
        merged.pop(lowest)
    merged = sorted(merged, key=lambda s: int(s["start_ms"]))
    final_ranges = clip_ranges.snap_ranges(
        [
            {
                "start_ms": int(s["start_ms"]),
                "end_ms": int(s["end_ms"]),
                "label": str(s.get("label") or ""),
                "reason": str(s.get("reason") or ""),
            }
            for s in merged
        ],
        rows,
        duration_ms=total,
        tolerance_ms=tolerance_ms,
        min_keep_ms=min_keep_ms,
        min_cut_gap_ms=min_cut_gap_ms,
        max_ranges=max_ranges,
    )
    if not final_ranges:
        raise WBError("NOT_FOUND", f"未在字幕中找到与主题「{clean_topic}」相关的片段")
    relevance_values = [int(s["relevance"]) for s in merged] or [0]
    base_score = int(round(sum(relevance_values) / len(relevance_values)))
    envelope_start = min(int(r["start_ms"]) for r in final_ranges)
    envelope_end = max(int(r["end_ms"]) for r in final_ranges)
    heat_bonus = _heat_bonus_for_ranges(heat_all, final_ranges)
    score = max(0, min(100, base_score + heat_bonus))
    label_text = next((s.get("label") for s in merged if s.get("label")), "")
    return {
        "kind": "segment",
        "title": (
            f"主题：{clean_topic}" if not label_text else f"主题：{clean_topic}（{label_text}）"
        )[:80],
        "reason": f"按主题「{clean_topic}」全片检索聚合",
        "quote": "",
        "score": max(0, min(100, score)),
        "heat_bonus": heat_bonus,
        "tags": [clean_topic[:20]],
        "ranges": final_ranges,
        "start_ms": envelope_start,
        "end_ms": envelope_end,
        "notes": {
            "origin": "topic_compile",
            "topic": clean_topic,
            "max_duration_sec": int(max_duration_sec),
            "recalled_chapters": recalled_ids,
            # 降级说明必须跟着产物走：召回/抽取被限流跳过时，用户要看得到
            # 「这一段是保守结果」，否则静默降级会被读成「模型说没有相关内容」。
            "llm_notes": list(notes),
        },
        "llm_notes": list(notes),
        "source": "llm" if any_llm else "fallback",
    }
