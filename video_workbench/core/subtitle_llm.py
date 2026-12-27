"""字幕 LLM 优化（P2-04 / v2）。

规则来自方案书 §3.6：**补标点、合并碎句、去口头禅、修错别字；不改时间戳、不改语义、不扩写。**
所以这个模块只碰 ``text`` 字段，一句时间码都不碰。

三个必须被代码而不是被 prompt 保证的东西：

1. **失败不破坏原文。** 每一批独立成败；解析不出来、id 对不上、长度异常、改得面目全非，
   都只记一条 ``failed``，原文原样留下。整批全失败也不会写库。
2. **结果必须可回滚。** 应用前把旧 segments 存成快照，回滚就是把快照写回去。
3. **模型说了不算。** 返回的每一行都要过校验：id 集合一致、没有换行、长度在合理区间、
   与原文的相似度不能低到像重写。

批输入是 ``{id: text}`` 的 JSON 映射（v2 起）——不带时间码，模型没法顺手改时间轴；
输出同样是映射，严格 1 对 1。合并的表达方式仍是空字符串 ``""``，应用时并进相邻段
（保留第一段的起点与最后一段的终点），时间轴连续、不丢内容。
"""

from __future__ import annotations

import difflib
import hashlib
import json
import re
import time
from typing import Any, Callable, Iterable

from ..infra.jsonfix import parse_json_array
from ..infra.llm import ChatClient, ChatError, thinking_warning
from ..infra.subtitle_cache import SubtitleCache
from .prompt_loader import PROMPTS_DIR, load_prompt_file, resolve_prompt_path
from .subtitle_concurrency import RateLimitSignal, run_batches_concurrently

PROMPT_PATH = PROMPTS_DIR / "subtitle_optimize.md"
DEFAULT_BATCH = 25
MAX_GROWTH = 2.0  # 超过原文两倍＝模型在扩写，直接判失败
MIN_RATIO = 0.25  # 掉到四分之一以下＝模型在丢内容
MAX_CHARS = 240  # 单行超过这个长度基本是合并错了段
SIMILARITY_LONG = 0.70  # 长句与原文相似度低于此值＝像重写，不是润色
SIMILARITY_SHORT = 0.30  # 十个字以内的短句容错更低，0.30 已是不同句子
SIMILARITY_SHORT_LEN = 10
FEEDBACK_ROUNDS = 2  # 首次 + 一轮定向反馈；仍失败才二分拆批

Change = dict[str, Any]


# ------------------------------------------------------------------ prompt


def load_prompt() -> str:
    return load_prompt_file(resolve_prompt_path(PROMPT_PATH, "subtitle_optimize.md"))


def _reference_block(reference: str) -> str:
    """参考段：只给专名/术语/上下文，明确不让模型照抄进正文。"""
    body = (reference or "").strip()
    if not body:
        return "（无）"
    return body


def build_prompt(
    segments: Iterable[dict[str, Any]],
    template: str | None = None,
    *,
    reference: str = "",
) -> str:
    """把一批分段塞进模板。v2 输入是 ``{id: text}`` JSON 映射，不带时间码。"""
    items = list(segments)
    payload = {str(seg.get("id")): str(seg.get("text") or "") for seg in items}
    lines = json.dumps(payload, ensure_ascii=False, indent=1)
    text = template if template is not None else load_prompt()
    return (
        text.replace("$count", str(len(items)))
        .replace("$lines", lines)
        .replace("$reference", _reference_block(reference))
    )


def split_batches(
    segments: Iterable[dict[str, Any]], size: int = DEFAULT_BATCH
) -> list[list[dict[str, Any]]]:
    items = list(segments)
    step = max(1, int(size or DEFAULT_BATCH))
    return [items[i : i + step] for i in range(0, len(items), step)]


# ------------------------------------------------------------------ 解析


_FENCE = re.compile(r"```(?:json)?\s*(.*?)```", re.S)
_RETRYABLE_ERRORS = ("LLM_BAD_RESPONSE", "LLM_EMPTY")


_WRAPPER_KEYS = ("items", "results", "data", "subtitles", "segments")
_TEXT_KEYS = ("text",)


def _object_payload(text: str) -> Any:
    """从可能带前后废话的文本里抠出顶层 JSON 对象；抠不出就是 None。"""
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end <= start:
        return None
    try:
        data = json.loads(text[start : end + 1])
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def _unwrap_object(data: Any, text_keys: tuple[str, ...]) -> Any:
    """模型偶尔把数组包进一个对象里，开了 json_mode 更容易这样。

    认三种形状：包装键下面挂数组、只有一个键且值是数组、{id: 文本} 映射。
    另外单独认"整条就是一个元素"的写法。认不出来就原样返回，交给原来的失败路径。
    """
    if not isinstance(data, dict):
        return data
    if data.get("id") is not None and any(key in data for key in text_keys):
        return [data]
    for key in _WRAPPER_KEYS:
        inner = data.get(key)
        if isinstance(inner, list):
            return inner
    if len(data) == 1:
        only = next(iter(data.values()))
        if isinstance(only, list):
            return only
    items: list[Any] = []
    for seg_id, value in data.items():
        if not isinstance(seg_id, str):
            return data
        if isinstance(value, str):
            items.append({"id": seg_id, text_keys[0]: value})
        elif isinstance(value, dict):
            item = dict(value)
            item.setdefault("id", seg_id)
            items.append(item)
        else:
            return data
    return items or data


def _extract_json_array(raw: str) -> list[Any]:
    text = (raw or "").strip()
    if not text:
        raise ChatError("LLM_BAD_RESPONSE", "模型返回了空内容")
    block = _FENCE.search(text)
    candidate = block.group(1).strip() if block else text
    if not candidate.startswith("["):
        start, end = candidate.find("["), candidate.rfind("]")
        candidate = candidate[start : end + 1] if start != -1 and end > start else ""
    data: Any = None
    if candidate:
        try:
            data = json.loads(candidate)
        except ValueError:
            data = None
    if not isinstance(data, (list, dict)):
        data = _object_payload(block.group(1).strip() if block else text)
    if not isinstance(data, list):
        data = _unwrap_object(data, _TEXT_KEYS)
    if not isinstance(data, list):
        data = parse_json_array(raw)
    if data is None:
        msg = "模型没有返回 JSON 数组" if not candidate else "模型返回的 JSON 解析失败"
        raise ChatError("LLM_BAD_RESPONSE", msg, text[:300])
    return data


def parse_reply(raw: str) -> dict[str, str]:
    """从模型回复里抠出 ``{id: text}``。宽容到什么程度：允许代码围栏、允许前后废话。"""
    data = _extract_json_array(raw)
    out: dict[str, str] = {}
    for item in data:
        if not isinstance(item, dict):
            continue
        seg_id = str(item.get("id") or "").strip()
        if not seg_id:
            continue
        out[seg_id] = str(item.get("text") if item.get("text") is not None else "").strip()
    return out


def _similarity(old: str, new: str) -> float:
    """忽略空白后的字符相似度。中文没有词边界，字符级比词级稳。"""
    left = re.sub(r"\s+", "", old)
    right = re.sub(r"\s+", "", new)
    if not left and not right:
        return 1.0
    if not left or not right:
        return 0.0
    return difflib.SequenceMatcher(None, left, right).ratio()


def check_batch(before: list[dict[str, Any]], after: dict[str, str]) -> list[str]:
    """校验一批结果。返回问题清单，空清单表示可以用。"""
    problems: list[str] = []
    expected = [str(seg.get("id")) for seg in before]
    missing = [sid for sid in expected if sid not in after]
    extra = [sid for sid in after if sid not in set(expected)]
    if missing:
        problems.append(
            f"缺少 {len(missing)} 行（{missing[:3]}…）"
            if len(missing) > 3
            else f"缺少行：{missing}"
        )
    if extra:
        problems.append(
            f"多出 {len(extra)} 行（{extra[:3]}…）" if len(extra) > 3 else f"多出未知行：{extra}"
        )

    seen_non_empty = False
    for idx, seg in enumerate(before):
        sid = str(seg.get("id"))
        if sid not in after:
            continue
        old = str(seg.get("text") or "").strip()
        new = after[sid]
        if not new:
            continue  # 空 = 该行被合并走，允许
        is_first_non_empty = not seen_non_empty
        seen_non_empty = True
        if "\n" in new or "\r" in new:
            problems.append(f"{sid} 含换行")
            continue
        if len(new) > MAX_CHARS:
            problems.append(f"{sid} 太长（{len(new)} 字）")
            continue

        base_len = len(old)
        j = idx + 1
        while j < len(before):
            next_sid = str(before[j].get("id"))
            if next_sid not in after or after[next_sid]:
                break
            base_len += len(str(before[j].get("text") or "").strip())
            j += 1
        if is_first_non_empty:
            for prev in before[:idx]:
                prev_sid = str(prev.get("id"))
                if prev_sid in after and not after[prev_sid]:
                    base_len += len(str(prev.get("text") or "").strip())

        if base_len and len(new) > base_len * MAX_GROWTH + 8:
            problems.append(f"{sid} 疑似扩写（{base_len} → {len(new)} 字）")
        elif old and len(new) < len(old) * MIN_RATIO:
            problems.append(f"{sid} 疑似丢内容（{len(old)} → {len(new)} 字）")
        else:
            ratio = _similarity(old, new)
            floor = (
                SIMILARITY_SHORT if len(old.strip()) <= SIMILARITY_SHORT_LEN else SIMILARITY_LONG
            )
            if ratio < floor:
                problems.append(
                    f"{sid}: {old} → {new}（与原文相似度 {ratio:.2f}，低于 {floor:.2f}，"
                    "像是重写而不是润色）"
                )
    return problems


# ------------------------------------------------------------------ 主流程


def build_changes(before: list[dict[str, Any]], after: dict[str, str]) -> list[Change]:
    """只留真正变了的行，按原顺序。界面靠这个列表做 diff 预览。"""
    changes: list[Change] = []
    for seg in before:
        sid = str(seg.get("id"))
        old = str(seg.get("text") or "")
        if sid not in after:
            continue
        new = after[sid]
        if new.strip() == old.strip():
            continue
        changes.append(
            {
                "id": sid,
                "start_ms": int(seg.get("start_ms") or 0),
                "end_ms": int(seg.get("end_ms") or 0),
                "before": old,
                "after": new,
                "kind": "merge" if not new else "text",
            }
        )
    return changes


def _failed_record(group: list[dict[str, Any]], exc: ChatError) -> dict[str, Any]:
    return {
        "ids": [str(g.get("id")) for g in group],
        "code": exc.code,
        "message": getattr(exc, "message", str(exc)),
        "detail": getattr(exc, "detail", "")[:300],
    }


def _canceled_record(group: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "ids": [str(g.get("id")) for g in group],
        "code": "CANCELED",
        "message": "已取消",
    }


def _usage_snapshot(client: ChatClient) -> dict[str, Any]:
    """客户端用量快照。桩/老实现没有 ``usage_summary`` 时给空字典，不抛。"""
    summary = getattr(client, "usage_summary", None)
    if not callable(summary):
        return {}
    try:
        data = summary()
    except Exception:
        return {}
    return dict(data) if isinstance(data, dict) else {}


def _usage_delta(before: dict[str, Any], after: dict[str, Any]) -> dict[str, Any]:
    """两次快照的差。计数型字段相减，不可加的字段保留 after 的值。"""
    if not before and not after:
        return {}
    out: dict[str, Any] = {}
    for key, value in (after or {}).items():
        old = (before or {}).get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            if isinstance(old, (int, float)) and not isinstance(old, bool):
                out[key] = value - old
            else:
                out[key] = value
        else:
            out[key] = value
    return out


def _cache_key(
    cache: SubtitleCache,
    model: str,
    prompt_hash: str,
    batch: list[dict[str, Any]],
    reference: str,
) -> str:
    """缓存键：模型 + 提示词哈希 + 这批的真实输入（含参考段）。"""
    payload = {
        "reference": reference or "",
        "segments": {str(seg.get("id")): str(seg.get("text") or "") for seg in batch},
    }
    return cache.make_key("optimize", model=model, prompt_hash=prompt_hash, payload=payload)


def _feedback_text(problems: list[str]) -> str:
    """把上一轮的校验问题变成下一轮的用户反馈（定向纠错，不重发整份规则）。"""
    lines = "\n".join(f"- {item}" for item in problems[:8])
    return (
        "上一轮输出有下面这些问题。请逐条改正后重新输出完整的 JSON 数组："
        "保持全部行、id 不变，只修改不合格的行。\n" + lines
    )


def optimize(
    segments: Iterable[dict[str, Any]],
    client: ChatClient,
    *,
    batch_size: int = DEFAULT_BATCH,
    temperature: float = 0.2,
    max_tokens: int | None = None,
    cancel: Callable[[], bool] | None = None,
    on_progress: Callable[[int, int], None] | None = None,
    prompt_template: str | None = None,
    concurrency: int = 1,
    on_log: Callable[[str], None] | None = None,
    sleep: Callable[[float], None] = time.sleep,
    reference: str = "",
    cache: SubtitleCache | None = None,
    retry_segments: Iterable[str] | None = None,
    json_mode: bool = False,
) -> dict[str, Any]:
    """跑完所有批次，返回 ``{changes, failed, batches, segments, model, changed, usage, warnings}``。

    不写库、不改文件。

    - ``reference``：专名/术语/背景参考，注入 prompt 的 ``<reference>`` 段。
    - ``cache``：命中的批次直接复用上次的合法输出，不重复烧 token。
    - ``retry_segments``：只跑这些 id（失败批重跑用），其余分段原样跳过。
    - ``json_mode``：向客户端要求 ``response_format=json_object``。

    每批最多两轮：首轮不合格就把校验问题作为第二轮的用户反馈再问一次；仍不合格
    （或 JSON 都解析不出来）才二分拆批，单段仍失败就保留原文并记 ``failed``。
    """
    client.require()
    items = list(segments)
    if retry_segments is not None:
        wanted = {str(sid) for sid in retry_segments}
        items = [seg for seg in items if str(seg.get("id")) in wanted]
    if not items:
        raise ChatError("VALIDATION", "没有可优化的字幕")

    template = prompt_template if prompt_template is not None else load_prompt()
    prompt_hash = hashlib.sha256(template.encode("utf-8")).hexdigest()
    groups = split_batches(items, batch_size)
    changes: list[Change] = []
    failed: list[dict[str, Any]] = []
    warnings: list[Any] = []

    chat_kwargs: dict[str, Any] = {"temperature": temperature}
    if max_tokens is not None and int(max_tokens) > 0:
        chat_kwargs["max_tokens"] = int(max_tokens)
    if json_mode:
        chat_kwargs["json_mode"] = True

    usage_before = _usage_snapshot(client)

    def _ask(batch: list[dict[str, Any]], feedback: list[str] | None = None) -> dict[str, str]:
        messages = [
            {"role": "system", "content": "你只输出 JSON 数组，不输出任何解释。"},
            {"role": "user", "content": build_prompt(batch, template, reference=reference)},
        ]
        if feedback:
            messages.append({"role": "user", "content": _feedback_text(feedback)})
        raw = client.chat(messages, **chat_kwargs)
        return parse_reply(raw)

    def _bad_response(problems: list[str]) -> ChatError:
        return ChatError("LLM_BAD_RESPONSE", "模型输出不合规", "；".join(problems[:6]))

    def _run_group(
        group: list[dict[str, Any]], depth: int = 0
    ) -> tuple[list[Change], list[dict[str, Any]], bool]:
        cache_key = ""
        if cache is not None:
            try:
                cache_key = _cache_key(cache, client.model, prompt_hash, group, reference)
            except Exception:
                cache_key = ""

        rounds = FEEDBACK_ROUNDS if depth == 0 else 1
        feedback: list[str] = []
        last_error: ChatError | None = None
        for _round in range(rounds):
            if cancel is not None and cancel():
                return [], [_canceled_record(group)], True
            if cache_key:
                try:
                    cached = cache.get("optimize", cache_key) if cache is not None else None
                except Exception:
                    cached = None
                if isinstance(cached, dict):
                    after = {str(k): str(v if v is not None else "") for k, v in cached.items()}
                    if not check_batch(group, after):
                        return build_changes(group, after), [], False
            try:
                after = _ask(group, feedback)
            except ChatError as exc:
                if exc.code == "LLM_RATE_LIMIT":
                    raise RateLimitSignal(exc) from exc
                if exc.code not in _RETRYABLE_ERRORS:
                    return [], [_failed_record(group, exc)], False
                last_error = exc
                feedback = []
                continue
            problems = check_batch(group, after)
            if not problems:
                if cache_key and cache is not None:
                    try:
                        cache.set("optimize", cache_key, after, model=client.model)
                    except Exception:
                        pass
                return build_changes(group, after), [], False
            last_error = _bad_response(problems)
            feedback = problems

        if depth > 0 or len(group) <= 1:
            return [], [_failed_record(group, last_error or _bad_response([]))], False

        mid = len(group) // 2
        left_changes, left_failed, left_canceled = _run_group(group[:mid], depth=1)
        if left_canceled:
            return left_changes, left_failed, True
        right_changes, right_failed, right_canceled = _run_group(group[mid:], depth=1)

        out_changes = left_changes + right_changes
        if not out_changes and left_failed and right_failed and not right_canceled:
            first_err = left_failed[0]
            merged_err = {
                "ids": [str(g.get("id")) for g in group],
                "code": first_err["code"],
                "message": first_err["message"],
                "detail": first_err.get("detail", ""),
            }
            return [], [merged_err], False
        return out_changes, left_failed + right_failed, right_canceled

    results, _ = run_batches_concurrently(
        groups,
        lambda g: _run_group(g, depth=0),
        concurrency=concurrency,
        cancel=cancel,
        on_progress=on_progress,
        on_log=on_log,
        on_rate_limit_exhausted=lambda g, err: ([], [_failed_record(g, err)], False),
        on_canceled=lambda g: ([], [_canceled_record(g)], True),
        sleep=sleep,
    )
    for idx, item in enumerate(results):
        if item is None:
            failed.append(_canceled_record(groups[idx]))
            break
        group_changes, group_failed, was_canceled = item
        changes.extend(group_changes)
        failed.extend(group_failed)
        if was_canceled:
            break

    # 关思考协议告警必须在本轮真跑过之后取：reasoning_tokens 是累计值，
    # 起跑前读到的永远是上一轮（或 0），会把「模型仍在思考」判成「已关掉」。
    try:
        soft_warning = thinking_warning(client)
    except Exception:  # pragma: no cover - 告警不能反噬主流程
        soft_warning = None
    if soft_warning:
        warnings.append(soft_warning)

    if failed:
        warnings.append(f"{len(failed)} 批字幕优化失败，已保留原文")

    return {
        "changes": changes,
        "failed": failed,
        "batches": len(groups),
        "segments": len(items),
        "model": client.model,
        "changed": len(changes),
        "usage": _usage_delta(usage_before, _usage_snapshot(client)),
        "warnings": warnings,
    }


def apply_changes(
    segments: Iterable[dict[str, Any]],
    changes: Iterable[Change],
    accepted_ids: set[str] | None = None,
) -> list[dict[str, Any]]:
    """把（被接受的）改动落到 segments 上。空文本＝并进前一段。"""
    from . import subtitles as sub

    use = {
        str(c["id"]): str(c.get("after") or "")
        for c in changes
        if accepted_ids is None or str(c["id"]) in accepted_ids
    }
    current = sub.normalize(segments)
    if not use:
        return current

    merged: list[dict[str, Any]] = []
    pending_start_ms: int | None = None
    leading_empty: list[dict[str, Any]] = []
    for seg in current:
        sid = str(seg.get("id"))
        if sid in use and use[sid] == "":
            # 被合并走的行：优先并进上一条；若在首段则挂起 start_ms 等下一条有效段吸收
            if merged:
                merged[-1] = {
                    **merged[-1],
                    "end_ms": int(seg.get("end_ms") or merged[-1]["end_ms"]),
                }
                continue
            seg_start = int(seg.get("start_ms") or 0)
            pending_start_ms = (
                seg_start if pending_start_ms is None else min(pending_start_ms, seg_start)
            )
            leading_empty.append(seg)
            continue
        if sid in use and use[sid] != str(seg.get("text") or ""):
            seg = {**seg, "text": use[sid]}
        if pending_start_ms is not None:
            seg = {**seg, "start_ms": min(pending_start_ms, int(seg.get("start_ms") or 0))}
            pending_start_ms = None
            leading_empty.clear()
        merged.append(seg)
    if not merged and leading_empty:
        return sub.normalize(leading_empty)
    return sub.normalize(merged)
