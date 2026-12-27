"""字幕智能断句（Stage 2 / 2A-1）。

把一段字幕按语义重新切成更短的行，只插入换行，不改一个字。时间戳不交给
模型：模型看见的是纯文本，它返回的每个断点再按字符对齐回原字幕的 word 级
时间轴。这样模型没有编造时间的机会，最坏情况也只是断句不好看。

三层降级，任何一层都不让整部片子失败：

1. 模型两次输出都不合格 -> 这个分块走规则断句（停顿/标点/连词/硬切）；
2. 没有 word 时间戳 -> 默认整段跳过并如实报告；显式允许时才按字数均分估算；
3. 单块异常 -> 只降级该块，其余块继续，返回里带 failed 与 warnings。
"""

from __future__ import annotations

import difflib
import hashlib
import re
from dataclasses import dataclass
from typing import Any, Callable

from ..infra.llm import ChatClient, ChatError, thinking_warning
from ..infra.subtitle_cache import SubtitleCache
from . import subtitles
from .prompt_loader import PROMPTS_DIR, load_prompt_file, resolve_prompt_path
from .subtitle_concurrency import RateLimitSignal, run_batches_concurrently

PROMPT_PATH = PROMPTS_DIR / "subtitle_split.md"

MAX_STEPS = 2
SIMILARITY_THRESHOLD = 0.96
DEFAULT_CHUNK_CHARS = 500
BOUNDARY_WINDOW_WORDS = 30
GAP_BREAK_MS = 500

_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
_WORD_RE = re.compile(r"[A-Za-z0-9]+(?:['\u2019-][A-Za-z0-9]+)*")

_STRONG_PUNCT = set("。！？；!?;")
_WEAK_PUNCT = set("，,、")
_CONJUNCTIONS = (
    "然后",
    "但是",
    "因为",
    "所以",
    "而且",
    "不过",
    "另外",
    "同时",
    "于是",
    "接着",
)
_EN_CONJUNCTIONS = {"and", "but", "so", "because", "then"}


@dataclass
class CharUnit:
    """一个字符在原始时间轴上的落点。

    word_idx 指向该字符所属的 word（-1 表示分隔符）。多字 CJK token 的
    起止毫秒按字符数均分，因此同一个 word 的每个字符都有独立且连续的时间段。
    """

    char: str
    start_ms: int
    end_ms: int
    word_idx: int
    is_word_start: bool
    is_word_end: bool
    seg_index: int = 0


# --------------------------------------------------------------------- 基础工具


def _as_int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _cjk_count(text: str) -> int:
    return len(_CJK_RE.findall(text))


def _latin_word_count(text: str) -> int:
    return len(_WORD_RE.findall(text))


def _even_bounds(start_ms: int, end_ms: int, count: int) -> list[tuple[int, int]]:
    """把 [start_ms, end_ms) 均分成 count 段，整数毫秒，保证每段 start < end。"""
    if count <= 0:
        return []
    start_ms = int(start_ms)
    end_ms = int(end_ms)
    if end_ms <= start_ms:
        end_ms = start_ms + count
    span = end_ms - start_ms
    bounds: list[tuple[int, int]] = []
    for index in range(count):
        left = start_ms + (span * index) // count
        right = start_ms + (span * (index + 1)) // count
        if right <= left:
            right = left + 1
        bounds.append((left, right))
    return bounds


def _uniform_units(text: str, start_ms: int, end_ms: int) -> list[CharUnit]:
    bounds = _even_bounds(start_ms, end_ms, len(text))
    return [CharUnit(ch, left, right, -1, False, False) for ch, (left, right) in zip(text, bounds)]


def _word_timing(word: dict[str, Any]) -> tuple[int, int]:
    start_ms = _as_int(word.get("start_ms", word.get("start", 0)))
    end_ms = _as_int(word.get("end_ms", word.get("end", 0)))
    if end_ms <= start_ms:
        end_ms = start_ms + 1
    return start_ms, end_ms


def _build_units_for_segment(seg: dict[str, Any], seg_index: int) -> list[CharUnit]:
    """构造与 seg text 逐字符等长的 CharUnit 列表。

    word 文本与字幕文本长度往往不一致（标点、空格、大小写差异）。用
    SequenceMatcher 把 word 字符对齐到字幕字符上；对不齐的字符继承最近的
    word，至少保证每个字幕字符都有时间落点。
    """
    text = str(seg.get("text") or "")
    if not text:
        return []
    words = [w for w in (seg.get("words") or []) if str(w.get("text") or "")]
    if not words:
        start_ms = _as_int(seg.get("start_ms", seg.get("start", 0)))
        end_ms = _as_int(seg.get("end_ms", seg.get("end", 0)))
        units = _uniform_units(text, start_ms, end_ms)
        for unit in units:
            unit.seg_index = seg_index
        return units

    source_chars: list[str] = []
    source_word: list[int] = []
    source_pos: list[tuple[int, int]] = []
    for word_idx, word in enumerate(words):
        word_text = str(word.get("text") or "")
        word_len = len(word_text)
        for char_idx, char in enumerate(word_text):
            source_chars.append(char)
            source_word.append(word_idx)
            source_pos.append((char_idx, word_len))
    source = "".join(source_chars)

    slots: list[tuple[int, tuple[int, int]] | None] = [None] * len(text)
    if source == text:
        for index in range(len(text)):
            slots[index] = (source_word[index], source_pos[index])
    else:
        matcher = difflib.SequenceMatcher(None, source, text, autojunk=False)
        for tag, i1, i2, j1, j2 in matcher.get_opcodes():
            if tag == "equal":
                for offset in range(j2 - j1):
                    slots[j1 + offset] = (
                        source_word[i1 + offset],
                        source_pos[i1 + offset],
                    )
            elif tag == "replace":
                src_len = i2 - i1
                dst_len = j2 - j1
                for offset in range(dst_len):
                    if src_len <= 0:
                        continue
                    src_index = i1 + min(src_len - 1, (offset * src_len) // dst_len)
                    slots[j1 + offset] = (
                        source_word[src_index],
                        source_pos[src_index],
                    )
        # 插入的字符继承前一个 word，开头的插入继承后一个 word。
        last: tuple[int, tuple[int, int]] | None = None
        for index in range(len(text)):
            if slots[index] is not None:
                last = slots[index]
            elif last is not None:
                slots[index] = last
        following: tuple[int, tuple[int, int]] | None = None
        for index in range(len(text) - 1, -1, -1):
            if slots[index] is not None:
                following = slots[index]
            elif following is not None:
                slots[index] = following
        fallback = (0, (0, max(1, len(str(words[0].get("text") or "")))))
        for index in range(len(text)):
            if slots[index] is None:
                slots[index] = fallback

    units: list[CharUnit] = []
    for char_index, char in enumerate(text):
        slot = slots[char_index]
        if slot is None:
            continue
        word_idx, (char_pos, word_len) = slot
        start_ms, end_ms = _word_timing(words[word_idx])
        left = start_ms + ((end_ms - start_ms) * char_pos) // word_len
        right = start_ms + ((end_ms - start_ms) * (char_pos + 1)) // word_len
        if right <= left:
            right = left + 1
        units.append(
            CharUnit(
                char=char,
                start_ms=left,
                end_ms=right,
                word_idx=word_idx,
                is_word_start=char_pos == 0,
                is_word_end=char_pos == word_len - 1,
                seg_index=seg_index,
            )
        )
    return units


def _estimate_words(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """无 word 时间戳时，按字符数均分生成虚拟 word，供断句后回溯时间。"""
    estimated: list[dict[str, Any]] = []
    for seg in items:
        item = dict(seg)
        text = str(item.get("text") or "")
        start_ms = _as_int(item.get("start_ms", item.get("start", 0)))
        end_ms = _as_int(item.get("end_ms", item.get("end", 0)))
        bounds = _even_bounds(start_ms, end_ms, len(text))
        item["words"] = [
            {"text": char, "start_ms": left, "end_ms": right}
            for char, (left, right) in zip(text, bounds)
        ]
        estimated.append(item)
    return estimated


def _build_stream(
    items: list[dict[str, Any]],
) -> tuple[list[CharUnit], str, list[str]]:
    units: list[CharUnit] = []
    texts: list[str] = []
    for seg_index, seg in enumerate(items):
        text = str(seg.get("text") or "")
        texts.append(text)
        units.extend(_build_units_for_segment(seg, seg_index))
        if units and seg_index != len(items) - 1:
            # 只在两段拉丁字母/数字之间补空格；中文之间补空格会把相似度判错。
            last_char = units[-1].char
            next_char = str(items[seg_index + 1].get("text") or "")[:1]
            if last_char.isascii() and last_char.isalnum() and next_char.isascii():
                boundary_ms = units[-1].end_ms
                units.append(CharUnit(" ", boundary_ms, boundary_ms, -1, False, False, seg_index))
    stream_text = "".join(unit.char for unit in units)
    return units, stream_text, texts


# --------------------------------------------------------------------- 分块


def _chunk_ranges(units: list[CharUnit], chunk_chars: int) -> list[tuple[int, int]]:
    """按字数切块，但切点尽量落在词边界且优先落在最大的词间停顿上。"""
    import bisect

    total = len(units)
    if total == 0:
        return []
    target_size = max(1, int(chunk_chars or DEFAULT_CHUNK_CHARS))
    boundaries = [index for index, unit in enumerate(units) if unit.is_word_start]
    if not boundaries:
        return [(start, min(start + target_size, total)) for start in range(0, total, target_size)]

    ranges: list[tuple[int, int]] = []
    start = 0
    while start < total:
        target = start + target_size
        if target >= total:
            ranges.append((start, total))
            break
        position = bisect.bisect_left(boundaries, target)
        low = max(0, position - BOUNDARY_WINDOW_WORDS)
        high = min(len(boundaries), position + BOUNDARY_WINDOW_WORDS + 1)
        candidates = [idx for idx in boundaries[low:high] if idx > start]
        if not candidates:
            candidates = [idx for idx in boundaries if idx > start]
        if candidates:
            cut = max(
                candidates,
                key=lambda idx: (
                    units[idx].start_ms - units[idx - 1].end_ms,
                    -abs(idx - target),
                ),
            )
        else:
            cut = total
        if cut <= start:
            cut = min(start + target_size, total)
        ranges.append((start, cut))
        start = cut
    return ranges


# --------------------------------------------------------------------- 模型交互


def load_prompt() -> str:
    return load_prompt_file(resolve_prompt_path(PROMPT_PATH, "subtitle_split.md"))


def build_prompt(
    text: str,
    *,
    template: str | None = None,
    max_cjk: int = 22,
    max_en: int = 16,
    context_hint: str = "",
) -> str:
    prompt = template if template is not None else load_prompt()
    hint = (context_hint or "").strip() or "（无）"
    return (
        prompt.replace("$max_cjk", str(int(max_cjk)))
        .replace("$max_en", str(int(max_en)))
        .replace("$context", hint)
        .replace("$text", text)
    )


def _parse_reply(raw: Any) -> list[str]:
    content = str(raw or "").strip()
    if not content:
        raise ChatError("LLM_EMPTY", "模型返回了空内容")
    content = re.sub(r"^```[A-Za-z0-9_-]*\s*", "", content)
    content = re.sub(r"\s*```$", "", content)
    content = re.sub(r"<br\s*/?>", "\n", content, flags=re.IGNORECASE)
    lines = [line.strip() for line in content.splitlines()]
    return [line for line in lines if line]


def _diff_hint(original: str, reply: str) -> str:
    matcher = difflib.SequenceMatcher(None, original, reply, autojunk=False)
    parts: list[str] = []
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        left = original[i1:i2][:20]
        right = reply[j1:j2][:20]
        parts.append(f"「{left}」→「{right}」")
        if len(parts) >= 3:
            break
    return "；".join(parts)


def _check_lines(
    lines: list[str],
    original: str,
    *,
    max_cjk: int,
    max_en: int,
) -> tuple[float, list[str]]:
    if not lines:
        return 0.0, ["输出为空"]
    plain = "".join(lines)
    # 断句只动标点与换行，空白差异不该算成"改了原文"，比较前统一抹掉。
    ratio = difflib.SequenceMatcher(
        None,
        re.sub(r"\s+", "", original),
        re.sub(r"\s+", "", plain),
        autojunk=False,
    ).ratio()
    problems: list[str] = []
    if ratio < SIMILARITY_THRESHOLD:
        hint = _diff_hint(original, plain)
        problems.append(
            f"原文与输出不一致（相似度 {ratio:.3f}，要求 ≥{SIMILARITY_THRESHOLD}）"
            + (f"：{hint}" if hint else "")
        )
    for index, line in enumerate(lines, start=1):
        cjk = _cjk_count(line)
        words = _latin_word_count(line)
        if cjk > max_cjk:
            problems.append(f"第 {index} 行中文 {cjk} 字，超过 {max_cjk} 字：{line[:40]}")
        if words > max_en:
            problems.append(f"第 {index} 行英文 {words} 词，超过 {max_en} 词：{line[:40]}")
    return ratio, problems


def _feedback_message(problems: list[str], max_cjk: int, max_en: int) -> str:
    detail = "\n".join(f"- {item}" for item in problems[:6])
    return (
        "上一轮输出不合规：\n"
        f"{detail}\n"
        "请保持原文完全不变（一个字都不能增删改），只重新插入 <br>；"
        f"每行中文不超过 {max_cjk} 字、英文不超过 {max_en} 词。"
    )


# --------------------------------------------------------------------- 断点映射


def _map_reply_to_original(original: str, reply: str) -> list[int]:
    """回复每个字符位置映射回原文字符位置，末尾额外一个 len(original)。"""
    mapping = [0] * (len(reply) + 1)
    matcher = difflib.SequenceMatcher(None, original, reply, autojunk=False)
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            for offset in range(j2 - j1 + 1):
                mapping[j1 + offset] = i1 + offset
        elif tag == "replace":
            src_len = max(1, i2 - i1)
            dst_len = j2 - j1
            for offset in range(dst_len):
                mapping[j1 + offset] = i1 + (offset * src_len) // max(1, dst_len)
            mapping[j2] = i2
        elif tag == "insert":
            for offset in range(j2 - j1):
                mapping[j1 + offset] = i1
            mapping[j2] = i1
        elif tag == "delete":
            mapping[j1] = i1
    for index in range(1, len(mapping)):
        if mapping[index] < mapping[index - 1]:
            mapping[index] = mapping[index - 1]
    mapping[-1] = len(original)
    return mapping


def _reply_breaks(original: str, lines: list[str]) -> list[int]:
    reply = "".join(lines)
    mapping = _map_reply_to_original(original, reply)
    offsets: list[int] = []
    cursor = 0
    for line in lines[:-1]:
        cursor += len(line)
        if 0 < cursor < len(reply):
            offsets.append(mapping[cursor])
    return _normalize_breaks(offsets, len(original))


def _normalize_breaks(breaks: list[int], length: int) -> list[int]:
    clean = sorted({int(item) for item in breaks if 0 < int(item) < length})
    return [0, *clean, length]


# --------------------------------------------------------------------- 片段生成


def _piece_from_units(units: list[CharUnit], start: int, end: int) -> dict[str, Any] | None:
    slice_units = units[start:end]
    if not slice_units:
        return None
    raw = "".join(unit.char for unit in slice_units)
    left = len(raw) - len(raw.lstrip())
    right = len(raw.rstrip())
    if right <= left:
        return None
    slice_units = slice_units[left:right]
    text = "".join(unit.char for unit in slice_units)
    if not text:
        return None
    start_ms = int(slice_units[0].start_ms)
    end_ms = int(slice_units[-1].end_ms)
    if end_ms <= start_ms:
        end_ms = start_ms + 1

    words: list[dict[str, Any]] = []
    current_idx: int | None = None
    current_chars: list[str] = []
    current_start = 0
    current_end = 0
    for unit in slice_units:
        if unit.word_idx < 0:
            if current_idx is not None:
                words.append(
                    {
                        "text": "".join(current_chars),
                        "start_ms": current_start,
                        "end_ms": current_end,
                    }
                )
                current_idx = None
                current_chars = []
            continue
        if current_idx != unit.word_idx:
            if current_idx is not None:
                words.append(
                    {
                        "text": "".join(current_chars),
                        "start_ms": current_start,
                        "end_ms": current_end,
                    }
                )
            current_idx = unit.word_idx
            current_chars = [unit.char]
            current_start = int(unit.start_ms)
            current_end = int(unit.end_ms)
        else:
            current_chars.append(unit.char)
            current_end = int(unit.end_ms)
    if current_idx is not None:
        words.append(
            {
                "text": "".join(current_chars),
                "start_ms": current_start,
                "end_ms": current_end,
            }
        )
    return {
        "text": text,
        "start_ms": start_ms,
        "end_ms": end_ms,
        "words": words,
        "seg_index": int(slice_units[0].seg_index),
    }


def _pieces_from_breaks(units: list[CharUnit], breaks: list[int]) -> list[dict[str, Any]]:
    pieces: list[dict[str, Any]] = []
    for left, right in zip(breaks, breaks[1:]):
        piece = _piece_from_units(units, int(left), int(right))
        if piece is not None:
            pieces.append(piece)
    return pieces


def _is_long(text: str, max_cjk: int, max_en: int) -> bool:
    return _cjk_count(text) > max_cjk or _latin_word_count(text) > max_en


def _starts_conjunction(units: list[CharUnit], index: int, length: int) -> bool:
    if index >= length:
        return False
    if units[index].word_idx >= 0 and units[index].is_word_start:
        word_chars: list[str] = []
        cursor = index
        while cursor < length and units[cursor].word_idx == units[index].word_idx:
            word_chars.append(units[cursor].char)
            cursor += 1
        if "".join(word_chars).lower() in _EN_CONJUNCTIONS:
            return True
    tail = "".join(unit.char for unit in units[index : index + 4])
    return any(tail.startswith(item) for item in _CONJUNCTIONS)


def _rule_ranges(
    units: list[CharUnit],
    *,
    max_cjk: int,
    max_en: int,
) -> list[tuple[int, int]]:
    """规则断句：停顿 > 标点 > 连词 > 硬切，且绝不让片段跨原始字幕段。"""
    total = len(units)
    if total == 0:
        return []
    ranges: list[tuple[int, int]] = []
    start = 0
    index = 1
    while index < total:
        if units[index].seg_index != units[index - 1].seg_index:
            ranges.append((start, index))
            start = index
            index += 1
            continue
        previous = units[index - 1]
        current_text = "".join(unit.char for unit in units[start:index]).strip()
        gap_ms = units[index].start_ms - previous.end_ms
        should_break = False
        if current_text and gap_ms >= GAP_BREAK_MS:
            should_break = True
        elif previous.char in _STRONG_PUNCT:
            should_break = True
        elif previous.char in _WEAK_PUNCT and len(current_text) >= max(4, max_cjk // 2):
            should_break = True
        elif (
            current_text
            and len(current_text) >= max(4, max_cjk // 2)
            and _starts_conjunction(units, index, total)
        ):
            should_break = True
        elif _is_long(current_text + units[index].char, max_cjk, max_en):
            should_break = True
        if should_break:
            ranges.append((start, index))
            start = index
        index += 1
    ranges.append((start, total))
    return ranges


# --------------------------------------------------------------------- 单块处理


def _usage_snapshot(client: ChatClient) -> dict[str, Any]:
    try:
        data = client.usage_summary()
    except Exception:  # noqa: BLE001 - 统计失败不能影响断句
        return {}
    return dict(data) if isinstance(data, dict) else {}


def _usage_delta(before: dict[str, Any], after: dict[str, Any]) -> dict[str, Any]:
    if not after:
        return {}
    result: dict[str, Any] = {}
    for key, value in after.items():
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            continue
        old = before.get(key)
        result[key] = value - old if isinstance(old, (int, float)) else value
    return result


def _cache_key(
    cache: SubtitleCache,
    *,
    model: str,
    prompt_hash: str,
    text: str,
    max_cjk: int,
    max_en: int,
    context: str,
) -> str:
    return cache.make_key(
        "split",
        model=model,
        prompt_hash=prompt_hash,
        payload={
            "text": text,
            "max_cjk": int(max_cjk),
            "max_en": int(max_en),
            "context": context or "",
        },
    )


def _process_chunk(
    spec: dict[str, Any],
    *,
    client: ChatClient,
    template: str,
    max_cjk: int,
    max_en: int,
    context_hint: str,
    cache: SubtitleCache | None,
    prompt_hash: str,
    model: str,
) -> dict[str, Any]:
    text: str = spec["text"]
    units: list[CharUnit] = spec["units"]
    index: int = int(spec["index"])
    warnings: list[Any] = []
    failed: list[dict[str, Any]] = []
    # 缓存命中/失败两条路都要在末尾读它们，必须在分支之前就绑定。
    last_error: ChatError | None = None
    last_problems: list[str] = []

    lines: list[str] | None = None
    key: str | None = None
    if cache is not None:
        key = _cache_key(
            cache,
            model=model,
            prompt_hash=prompt_hash,
            text=text,
            max_cjk=max_cjk,
            max_en=max_en,
            context=context_hint,
        )
        cached = cache.get("split", key)
        if isinstance(cached, dict) and isinstance(cached.get("lines"), list):
            candidate = [str(item) for item in cached["lines"] if str(item).strip()]
            _, problems = _check_lines(candidate, text, max_cjk=max_cjk, max_en=max_en)
            if candidate and not problems:
                lines = candidate

    if lines is None:
        messages: list[dict[str, str]] = [
            {
                "role": "system",
                "content": "你是字幕断句器，只输出处理后的原文，不输出解释。",
            },
            {
                "role": "user",
                "content": build_prompt(
                    text,
                    template=template,
                    max_cjk=max_cjk,
                    max_en=max_en,
                    context_hint=context_hint,
                ),
            },
        ]
        for attempt in range(MAX_STEPS):
            try:
                raw = client.chat(messages, temperature=0.1)
            except ChatError as exc:
                if exc.code == "LLM_RATE_LIMIT":
                    raise RateLimitSignal(exc) from exc
                last_error = exc
                if attempt + 1 < MAX_STEPS:
                    messages.append({"role": "assistant", "content": ""})
                    messages.append(
                        {
                            "role": "user",
                            "content": f"上一轮调用失败：{exc.message}。请重新输出。",
                        }
                    )
                    continue
                break
            try:
                candidate = _parse_reply(raw)
            except ChatError as exc:
                last_error = exc
                last_problems = [exc.message]
                if attempt + 1 < MAX_STEPS:
                    messages.append({"role": "assistant", "content": ""})
                    messages.append(
                        {
                            "role": "user",
                            "content": _feedback_message(last_problems, max_cjk, max_en),
                        }
                    )
                    continue
                break
            _, problems = _check_lines(candidate, text, max_cjk=max_cjk, max_en=max_en)
            if not problems:
                lines = candidate
                break
            last_problems = problems
            last_error = None
            if attempt + 1 < MAX_STEPS:
                messages.append({"role": "assistant", "content": "\n".join(candidate)})
                messages.append(
                    {
                        "role": "user",
                        "content": _feedback_message(problems, max_cjk, max_en),
                    }
                )

    if lines is not None:
        breaks = _reply_breaks(text, lines)
        pieces = _pieces_from_breaks(units, breaks)
        if pieces:
            if cache is not None and key is not None:
                cache.set("split", key, {"lines": lines}, model=model)
            return {"index": index, "pieces": pieces, "failed": [], "warnings": []}

    # 模型失败或输出无法映射：本块规则降级，不拖垮整部片子。
    rule_ranges = _rule_ranges(units, max_cjk=max_cjk, max_en=max_en)
    pieces = _pieces_from_breaks(
        units, _normalize_breaks([left for left, _ in rule_ranges[1:]], len(text))
    )
    if not pieces:
        piece = _piece_from_units(units, 0, len(units))
        pieces = [piece] if piece is not None else []
    if last_error is not None:
        code = last_error.code
        message = last_error.message
    else:
        code = "SPLIT_INVALID"
        message = "；".join(last_problems[:3]) or "模型输出无法映射回原文"
    failed.append({"index": index, "code": code, "message": message})
    warnings.append(f"第 {index + 1} 块模型断句失败，已用规则断句：{message}")
    return {"index": index, "pieces": pieces, "failed": failed, "warnings": warnings}


# --------------------------------------------------------------------- 主入口


def _long_segment_count(segments: list[dict[str, Any]], *, max_cjk: int, max_en: int) -> int:
    return sum(1 for seg in segments if _is_long(str(seg.get("text") or ""), max_cjk, max_en))


def rule_split_segments(
    segments: list[dict[str, Any]],
    *,
    max_cjk: int = 22,
    max_en: int = 16,
    max_segment_ms: int = subtitles.MAX_SEGMENT_MS,
) -> list[dict[str, Any]]:
    """纯规则自动切句（零 LLM）。

    逐段判定：仅对含非空真实 ``words``（不含 ``unaligned_words`` 估算词）且超长
    （超过 ``max_cjk`` / ``max_en`` 或单段时长超过 ``max_segment_ms``）的段执行
    规则切分；无词、估算词及短段原样保留在原位并重新编号。
    """
    items = subtitles.normalize(segments)
    if not items:
        return []
    max_cjk = max(1, int(max_cjk or 1))
    max_en = max(1, int(max_en or 1))
    max_dur = max(1, int(max_segment_ms or subtitles.MAX_SEGMENT_MS))

    out_raw: list[dict[str, Any]] = []
    changed = False
    for seg in items:
        words = seg.get("words") or []
        is_long = _is_long(str(seg.get("text") or ""), max_cjk, max_en) or (
            int(seg["end_ms"]) - int(seg["start_ms"]) > max_dur
        )
        if not words or subtitles._has_unaligned_words(seg) or not is_long:
            out_raw.append(dict(seg))
            continue
        units, stream_text, _texts = _build_stream([seg])
        if not units:
            out_raw.append(dict(seg))
            continue
        ranges = _rule_ranges(units, max_cjk=max_cjk, max_en=max_en)
        breaks = _normalize_breaks([left for left, _ in ranges[1:]], len(stream_text))
        pieces = _pieces_from_breaks(units, breaks)
        if len(pieces) <= 1:
            out_raw.append(dict(seg))
            continue
        changed = True
        for piece in pieces:
            out_raw.append(
                {
                    "text": piece["text"],
                    "start_ms": int(piece["start_ms"]),
                    "end_ms": int(piece["end_ms"]),
                    "words": piece.get("words") or [],
                }
            )

    if not changed:
        return items
    for index, seg in enumerate(out_raw, start=1):
        seg["id"] = f"s{index}"
    return subtitles.normalize(out_raw)


def split_subtitles(
    segments: list[dict[str, Any]],
    client: ChatClient,
    *,
    max_cjk: int = 22,
    max_en: int = 16,
    allow_no_words: bool = False,
    context_hint: str = "",
    concurrency: int = 3,
    chunk_chars: int = DEFAULT_CHUNK_CHARS,
    cache: SubtitleCache | None = None,
    cancel: Callable[[], bool] | None = None,
    on_progress: Callable[[int, int], None] | None = None,
    on_log: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """把字幕重新断句，返回统计与结果分段。

    返回值字段：
    - skipped / reason：无 word 时间戳且未允许估算时为 True；
    - segments：拆好的分段（含 words 子集）；
    - before_count / after_count、long_before / long_after；
    - samples：最多 10 组 {before, after} 便于人工抽查；
    - failed / warnings / usage / model。
    """
    from .subtitles import normalize

    items = normalize(segments)
    max_cjk = max(1, int(max_cjk or 1))
    max_en = max(1, int(max_en or 1))
    before_count = len(items)
    long_before = _long_segment_count(items, max_cjk=max_cjk, max_en=max_en)
    has_words = any(bool(seg.get("words")) for seg in items)

    if not items:
        return {
            "skipped": False,
            "reason": "",
            "segments": [],
            "before_count": 0,
            "after_count": 0,
            "long_before": 0,
            "long_after": 0,
            "estimated_timestamps": False,
            "samples": [],
            "failed": [],
            "warnings": [],
            "model": getattr(client, "model", "") or "",
            "usage": {},
        }

    if not has_words and not allow_no_words:
        return {
            "skipped": True,
            "reason": "no_word_timestamps",
            "segments": items,
            "before_count": before_count,
            "after_count": before_count,
            "long_before": long_before,
            "long_after": long_before,
            "estimated_timestamps": False,
            "samples": [],
            "failed": [],
            "warnings": [],
            "model": getattr(client, "model", "") or "",
            "usage": {},
        }

    estimated = False
    if not has_words:
        items = _estimate_words(items)
        estimated = True

    client.require()
    model = getattr(client, "model", "") or ""
    template = load_prompt()
    prompt_hash = hashlib.sha256(
        (template + f"|cjk={max_cjk}|en={max_en}|context={context_hint or ''}").encode("utf-8")
    ).hexdigest()
    usage_before = _usage_snapshot(client)

    units, stream_text, _texts = _build_stream(items)
    ranges = _chunk_ranges(units, chunk_chars)
    specs: list[dict[str, Any]] = []
    for index, (left, right) in enumerate(ranges):
        specs.append(
            {
                "index": index,
                "text": stream_text[left:right],
                "units": units[left:right],
            }
        )

    def _rule_result(
        group: dict[str, Any],
        message: str,
        *,
        code: str = "CANCELED",
        warn_prefix: str = "已取消",
    ) -> dict[str, Any]:
        group_units: list[CharUnit] = group["units"]
        group_text: str = group["text"]
        rule_ranges = _rule_ranges(group_units, max_cjk=max_cjk, max_en=max_en)
        pieces = _pieces_from_breaks(
            group_units,
            _normalize_breaks([left for left, _ in rule_ranges[1:]], len(group_text)),
        )
        return {
            "index": int(group["index"]),
            "pieces": pieces,
            "failed": [{"index": int(group["index"]), "code": code, "message": message}],
            "warnings": [f"第 {int(group['index']) + 1} 块{warn_prefix}，使用规则断句"],
        }

    def _run(group: dict[str, Any]) -> dict[str, Any]:
        return _process_chunk(
            group,
            client=client,
            template=template,
            max_cjk=max_cjk,
            max_en=max_en,
            context_hint=context_hint,
            cache=cache,
            prompt_hash=prompt_hash,
            model=model,
        )

    results, canceled = run_batches_concurrently(
        specs,
        _run,
        concurrency=concurrency,
        cancel=cancel,
        on_progress=on_progress,
        on_log=on_log,
        on_rate_limit_exhausted=lambda group, error: _rule_result(
            group,
            f"限流重试耗尽：{error}",
            code="LLM_RATE_LIMIT",
            warn_prefix="限流重试耗尽",
        ),
        on_canceled=lambda group: _rule_result(group, "已取消"),
    )

    all_pieces: list[dict[str, Any]] = []
    failed: list[dict[str, Any]] = []
    warnings: list[Any] = []
    try:
        soft_warning = thinking_warning(client)
    except Exception:  # pragma: no cover - 告警不能反噬主流程
        soft_warning = None
    if soft_warning:
        warnings.append(soft_warning)
    for index, result in enumerate(results):
        if not isinstance(result, dict):
            result = _rule_result(specs[index], "批次未返回结果")
            warnings.append(f"第 {index + 1} 块未返回结果，使用规则断句")
        all_pieces.extend(result.get("pieces") or [])
        failed.extend(result.get("failed") or [])
        warnings.extend(result.get("warnings") or [])

    if canceled:
        warnings.append("任务已取消，未完成的块使用规则断句")

    out_segments: list[dict[str, Any]] = []
    for index, piece in enumerate(all_pieces, start=1):
        out_segments.append(
            {
                "id": f"s{index}",
                "text": piece["text"],
                "start_ms": int(piece["start_ms"]),
                "end_ms": int(piece["end_ms"]),
                "words": piece.get("words") or [],
            }
        )
    out_segments = normalize(out_segments)

    pieces_by_seg: dict[int, list[str]] = {}
    for piece in all_pieces:
        pieces_by_seg.setdefault(int(piece["seg_index"]), []).append(str(piece["text"]))
    samples: list[dict[str, Any]] = []
    for seg_index, seg in enumerate(items):
        after = pieces_by_seg.get(seg_index, [])
        if len(after) > 1 or (after and after[0] != str(seg.get("text") or "")):
            samples.append({"before": str(seg.get("text") or ""), "after": after[:20]})
            if len(samples) >= 10:
                break

    usage = _usage_delta(usage_before, _usage_snapshot(client))
    return {
        "skipped": False,
        "reason": "",
        "segments": out_segments,
        "before_count": before_count,
        "after_count": len(out_segments),
        "long_before": long_before,
        "long_after": _long_segment_count(out_segments, max_cjk=max_cjk, max_en=max_en),
        "estimated_timestamps": estimated,
        "samples": samples,
        "failed": failed,
        "model": model,
        "usage": usage,
        "warnings": warnings,
    }
