"""全局字幕上下文：批级磁盘缓存 + 预扫描术语表（P2-05）。

上游 split / optimize / translate 三步都要一份"这批素材在讲什么、哪些词必须统一"的
短上下文。它值一次模型调用，但不值三次；而且同一条视频重跑时不该再花一次。
所以这个模块只做两件事：

1. **按素材指纹缓存**：``fingerprint_segments`` 是全部字幕文本的 sha256，缓存键里再
   叠上模型名、提示词哈希与标题/简介前缀，命中即 0 次模型调用。
2. **抽全局术语表**：一次模型调用返回 ``{domain, tone, terms}``，坏输出/网络错误一律
   退化成"没有上下文"，绝不把异常抛给调用方——上下文是锦上添花，不是主流程的必经之路。

用户自己给的术语表优先级最高：模型抽出来的同名词不许覆盖用户译名。
"""

from __future__ import annotations

import hashlib
import re
from typing import Any, Iterable

from ..infra.jsonfix import parse_json
from ..infra.subtitle_cache import SubtitleCache
from .prompt_loader import PROMPTS_DIR, load_prompt_file, resolve_prompt_path

PROMPT_PATH = PROMPTS_DIR / "subtitle_glossary.md"
NAMESPACE = "context"
SAMPLE_MAX_CHARS = 2800
DESCRIPTION_LIMIT = 300
SUMMARY_HINT_LIMIT = 400
MAX_TERMS = 60
_GLOSSARY_SPLIT = re.compile(r"(?:=>|->|[=＝→>]+)")


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def load_prompt() -> str:
    return load_prompt_file(resolve_prompt_path(PROMPT_PATH, "subtitle_glossary.md"))


def fingerprint_segments(segments: Iterable[dict[str, Any]]) -> str:
    """全部字幕文本的 sha256。只吃 ``text``，不吃 id/时间码（重切分会换 id）。"""
    text = "\n".join(str(seg.get("text") or "") for seg in segments or [])
    return _sha256_text(text)


def sample_segments_text(
    segments: Iterable[dict[str, Any]], max_chars: int = SAMPLE_MAX_CHARS
) -> str:
    """均匀抽样一段代表文本：保住首尾，中间按等距取点，总长不超过 ``max_chars``。"""
    limit = max(0, int(max_chars or 0))
    if limit == 0:
        return ""
    texts = [str(seg.get("text") or "").strip() for seg in segments or []]
    texts = [t for t in texts if t]
    if not texts:
        return ""
    joined = "\n".join(texts)
    if len(joined) <= limit:
        return joined

    slots = max(2, limit // 60)
    if len(texts) <= slots:
        picked = texts
    else:
        last = len(texts) - 1
        picked = [texts[round(i * last / (slots - 1))] for i in range(slots)]

    out: list[str] = []
    used = 0
    for item in picked:
        add = len(item) + (1 if out else 0)
        if used + add > limit:
            room = limit - used - (1 if out else 0)
            if room > 0:
                out.append(item[:room])
            break
        out.append(item)
        used += add
    return "\n".join(out)[:limit]


def _normalize_glossary(glossary: Any) -> dict[str, str]:
    """把用户术语表收敛成 ``{term: translation}``。接受 dict / 二元组列表 / dict 列表。"""
    out: dict[str, str] = {}
    if not glossary:
        return out
    if isinstance(glossary, dict):
        pairs: Iterable[Any] = glossary.items()
    else:
        pairs = glossary
    for item in pairs:
        term = ""
        translation = ""
        if isinstance(item, dict):
            term = str(item.get("term") or item.get("source") or "").strip()
            translation = str(
                item.get("translation") or item.get("target") or item.get("value") or ""
            ).strip()
        elif isinstance(item, (list, tuple)) and len(item) >= 2:
            term = str(item[0] or "").strip()
            translation = str(item[1] or "").strip()
        elif isinstance(item, str):
            text = item.strip()
            if text:
                parts = _GLOSSARY_SPLIT.split(text, maxsplit=1)
                if len(parts) == 2:
                    term, translation = parts[0].strip(), parts[1].strip()
                else:
                    term = text
        if term and translation:
            out[term] = translation
    return out


def _normalize_terms(raw: Any) -> list[dict[str, Any]]:
    """模型给的 terms 可能带各种脏形状，统一成 ``term/aliases/translation`` 三元组。"""
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    if not isinstance(raw, list):
        return out
    for item in raw:
        if isinstance(item, str):
            term, translation, aliases = item.strip(), "", []
        elif isinstance(item, dict):
            term = str(item.get("term") or item.get("source") or "").strip()
            translation = str(
                item.get("translation") or item.get("target") or item.get("value") or ""
            ).strip()
            aliases_raw = item.get("aliases") or []
            if isinstance(aliases_raw, str):
                aliases_raw = [aliases_raw]
            aliases = [str(a).strip() for a in aliases_raw if str(a).strip()]
        else:
            continue
        if not term or term in seen:
            continue
        seen.add(term)
        out.append({"term": term, "aliases": aliases, "translation": translation})
        if len(out) >= MAX_TERMS:
            break
    return out


def _merge_terms(terms: list[dict[str, Any]], glossary: dict[str, str]) -> list[dict[str, Any]]:
    """用户术语表优先：同名词覆盖模型译名，并补到最前面。"""
    merged: list[dict[str, Any]] = []
    for term, translation in glossary.items():
        merged.append({"term": term, "aliases": [], "translation": translation})
    known = set(glossary)
    for item in terms:
        if item.get("term") in known:
            continue
        merged.append(item)
    return merged


def _glossary_from_terms(terms: Iterable[dict[str, Any]]) -> dict[str, str]:
    out: dict[str, str] = {}
    for item in terms:
        term = str(item.get("term") or "").strip()
        translation = str(item.get("translation") or "").strip()
        if term and translation:
            out[term] = translation
    return out


def _safe_template(prompt_template: str | None) -> str:
    if prompt_template is not None:
        return prompt_template
    try:
        return load_prompt()
    except OSError:
        return ""


def _build_prompt(
    template: str,
    sample: str,
    *,
    title: str = "",
    description: str = "",
    summary_hint: str = "",
) -> str:
    return (
        template.replace("$title", title.strip()[:200])
        .replace("$description", description.strip()[:DESCRIPTION_LIMIT])
        .replace("$summary_hint", summary_hint.strip()[:SUMMARY_HINT_LIMIT])
        .replace("$lines", sample)
    )


def extract_context(
    segments: Iterable[dict[str, Any]],
    client: Any,
    *,
    title: str = "",
    description: str = "",
    summary_hint: str = "",
    glossary: Any = None,
    extra_context: str = "",
    cache: SubtitleCache | None = None,
    auto_glossary: bool = True,
    prompt_template: str | None = None,
) -> dict[str, Any]:
    """抽一次全局上下文。任何失败都退化成空上下文（``calls=0`` 或已发出的那一次）。"""
    seg_list = list(segments or [])
    fingerprint = fingerprint_segments(seg_list)
    user_glossary = _normalize_glossary(glossary)
    clean_title = str(title or "").strip()[:200]
    result: dict[str, Any] = {
        "title": clean_title,
        "domain": "",
        "tone": "",
        "terms": _merge_terms([], user_glossary),
        "raw_glossary": dict(user_glossary),
        "fingerprint": fingerprint,
        "from_cache": False,
        "calls": 0,
        "extra_context": str(extra_context or "").strip(),
    }
    if not auto_glossary:
        return result
    if client is None or not getattr(client, "configured", False):
        return result

    template = _safe_template(prompt_template)
    model = str(getattr(client, "model", "") or "")
    cache_key = ""
    if cache is not None:
        try:
            cache_key = cache.make_key(
                NAMESPACE,
                model=model,
                prompt_hash=_sha256_text(template),
                payload={
                    "fingerprint": fingerprint,
                    "title": clean_title,
                    "description": str(description or "")[:DESCRIPTION_LIMIT],
                    "summary_hint": str(summary_hint or "")[:SUMMARY_HINT_LIMIT],
                },
            )
            cached = cache.get(NAMESPACE, cache_key)
        except Exception:
            cached = None
        if isinstance(cached, dict):
            terms = _normalize_terms(cached.get("terms"))
            merged_terms = _merge_terms(terms, user_glossary)
            result["domain"] = str(cached.get("domain") or "").strip()
            result["tone"] = str(cached.get("tone") or "").strip()
            result["terms"] = merged_terms
            result["raw_glossary"] = _glossary_from_terms(merged_terms)
            result["from_cache"] = True
            return result

    sample = sample_segments_text(seg_list)
    if not sample:
        return result
    messages = [
        {"role": "system", "content": "你只输出 JSON 对象，不输出任何解释。"},
        {
            "role": "user",
            "content": _build_prompt(
                template, sample, title=title, description=description, summary_hint=summary_hint
            ),
        },
    ]
    result["calls"] = 1
    try:
        raw = client.chat(messages, temperature=0.2, json_mode=True)
    except Exception:
        return result
    data = parse_json(raw)
    if not isinstance(data, dict):
        return result

    terms = _normalize_terms(data.get("terms"))
    merged_terms = _merge_terms(terms, user_glossary)
    result["domain"] = str(data.get("domain") or "").strip()[:200]
    result["tone"] = str(data.get("tone") or "").strip()[:200]
    result["terms"] = merged_terms
    result["raw_glossary"] = _glossary_from_terms(merged_terms)

    if cache is not None and cache_key:
        try:
            cache.set(
                NAMESPACE,
                cache_key,
                {
                    "domain": result["domain"],
                    "tone": result["tone"],
                    "terms": terms,
                },
                model=model,
            )
        except Exception:
            pass
    return result


def format_reference_block(
    ctx: dict[str, Any] | None,
    *,
    extra_context: str = "",
    glossary_pairs: Any = None,
) -> str:
    """把上下文压成一段可直接拼进 split/optimize/translate 提示词的 ``<reference>``。"""
    data = ctx if isinstance(ctx, dict) else {}
    entries: dict[str, dict[str, Any]] = {}
    for item in _normalize_terms(data.get("terms")):
        entries[item["term"]] = {
            "term": item["term"],
            "aliases": list(item.get("aliases") or []),
            "translation": str(item.get("translation") or "").strip(),
        }
    for source_map in (data.get("raw_glossary") or {}, _normalize_glossary(glossary_pairs)):
        if not isinstance(source_map, dict):
            continue
        for raw_term, raw_trans in source_map.items():
            term = str(raw_term or "").strip()
            translation = str(raw_trans or "").strip()
            if not term:
                continue
            if term in entries:
                if translation:
                    entries[term]["translation"] = translation
            else:
                entries[term] = {"term": term, "aliases": [], "translation": translation}

    lines: list[str] = []
    title = str(data.get("title") or "").strip()
    domain = str(data.get("domain") or "").strip()
    tone = str(data.get("tone") or "").strip()
    if title:
        lines.append(f"标题：{title}")
    if domain:
        lines.append(f"题材：{domain}")
    if tone:
        lines.append(f"语气：{tone}")
    if entries:
        lines.append("术语（原文 => 统一译名，必须逐条保持一致）：")
        for item in entries.values():
            aliases = item["aliases"]
            head = f"{item['term']}（别名：{' / '.join(aliases)}）" if aliases else item["term"]
            if item["translation"]:
                lines.append(f"- {head} => {item['translation']}")
            else:
                lines.append(f"- {head}")
    extra_parts: list[str] = []
    for piece in (data.get("extra_context"), extra_context):
        text = str(piece or "").strip()
        if text and text not in extra_parts:
            extra_parts.append(text)
    if extra_parts:
        lines.append("补充要求：" + "；".join(extra_parts))
    if not lines:
        return ""
    return "<reference>\n" + "\n".join(lines) + "\n</reference>"
