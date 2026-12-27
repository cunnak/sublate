"""字幕翻译（P2-05）。

规则来自方案书 §5.5.4：**zh/en/ja、双语四选一、每次带 ±2 条上下文、术语表强制替换、
单条可重试、整批失败保留已完成部分。**

和 P2-04（优化）最不一样的地方：优化只改 ``text``，翻译要**同时留住原文和译文**
（``translated_text``）。所以这一层不覆盖 ``segments``，只往每条上贴一个译文字段，
存进 ``wb_subtitle`` 独立一行——原始字幕永远是原始字幕，翻译是它旁边的一份草稿。

三件必须由代码而不是由 prompt 保证的事：

1. **上下文只喂不译。** prompt 里前后各 2 条标成"上文/下文（勿译）"，回来的结果
   再按本批 id 过滤一次。模型偶尔会顺手把上文也译了，那不能算进结果。
2. **术语表是强制替换，不是建议。** 先让模型正常译，再按术语表做一次字面替换：
   表里 ``向量数据库=Vector DB`` 而译文写成 ``vector database``，以术语表为准。
   替换按原文长度降序做，避免短词把长词的子串吃掉（"AI" 抢在 "AI 芯片" 前面）。
3. **一段失败不拖整批。** 每段单独成败，失败段 ``translated_text`` 留空并记进
   ``failed``，界面上给"重试这一段"的按钮（``retry_ids``）。

翻译结果**不覆盖原始字幕**，写库与导出是两步；这一步只产出 segments 加译文。
"""

from __future__ import annotations

import hashlib
import json
import re
import time
from typing import Any, Callable, Iterable

from ..config import BILINGUAL_MODES, TRANSLATE_TARGETS
from ..infra.jsonfix import parse_json_array
from ..infra.llm import ChatClient, ChatError, thinking_warning
from ..infra.subtitle_cache import SubtitleCache
from .prompt_loader import PROMPTS_DIR, load_prompt_file, resolve_prompt_path
from .subtitle_concurrency import RateLimitSignal, run_batches_concurrently

PROMPT_PATH = PROMPTS_DIR / "translate.md"
REFLECT_PROMPT_PATH = PROMPTS_DIR / "translate_reflect.md"

# 批量缓存的名字空间；同一个 SubtitleCache 根下按它分目录。
CACHE_NAMESPACE = "translate"
TRANSLATE_MODES = ("standard", "reflect")

DEFAULT_BATCH = 10
CONTEXT_WINDOW = 2  # ±2 条：方案书指定值。再多上下文会稀释小模型，更少会丢指代
MAX_MISSING = 0.2  # 缺行超过两成就整批判失败：宁可重跑，不要一份半翻译
MIN_TARGET = 1  # 允许单字译文，仅拦空串或纯标点/空白
_PUNCT_ONLY = re.compile(r"^[\s\W_]+$", re.UNICODE)

# 语言码 → 中文提示名（进 prompt）与显示名（进界面）。
LANG_NAMES: dict[str, str] = {
    "zh": "中文",
    "en": "英文",
    "ja": "日文",
    "auto": "自动",
}

# 双语四选一 ``BILINGUAL_MODES`` 与目标语言 ``TRANSLATE_TARGETS`` 从 config 层导入
# （见文件头）：配置要校验这两个枚举，定义放在 core 会让配置反向依赖 core。

_FENCE = re.compile(r"```(?:json)?\s*(.*?)```", re.S)

Translation = dict[str, Any]


# ------------------------------------------------------------------ 源语言与目标语言


_CJK = re.compile(r"[㐀-䶿一-鿿]")
_KANA = re.compile(r"[ぁ-んァ-ヶ]")
_LATIN = re.compile(r"[A-Za-z]")


def detect_source(segments: Iterable[dict[str, Any]]) -> str:
    """粗判源语言：zh / ja / en / other。

    只要有假名就算日文——中文句子里不会出现假名，反过来日文里假名一定出现。
    剩下的看 CJK 与拉丁字母谁占多。这是为了定"默认目标语言"，不是翻译质量判断，
    所以不需要多准：判错了用户在下拉框里改一次就行。
    """
    kana = cjk = latin = 0
    for seg in segments:
        text = str(seg.get("text") or "")
        kana += len(_KANA.findall(text))
        cjk += len(_CJK.findall(text))
        latin += len(_LATIN.findall(text))
    if not (kana or cjk or latin):
        return "other"
    if kana:
        return "ja"
    if cjk >= latin:
        return "zh"
    return "en"


def resolve_target(
    requested: str,
    segments: Iterable[dict[str, Any]],
    *,
    ui_language: str = "zh-CN",
) -> str:
    """``auto`` 该译成什么语言。

    显式的 zh / en / ja 原样返回——用户在下拉框里点过的东西不参与推断。

    ``auto`` 的规则是「译成界面语言之外的那一边」，不是「一律译成中文」：

    - 中文界面（默认）：源为中文就译成英文，其余译成中文。这是方案书原文，
      也是既有的全部行为，一个字节都不改。
    - 英文界面：源为英文就译成中文，其余（中文 / 日文 / 认不出）译成英文。
      否则英文用户打开一个字幕已经是英文的视频，会得到「英文译成英文」。
    """
    want = (requested or "auto").strip().lower()
    if want in ("zh", "en", "ja"):
        return want
    source = detect_source(segments)
    if str(ui_language or "").strip().lower().startswith("en"):
        return "zh" if source == "en" else "en"
    return "en" if source == "zh" else "zh"


# ------------------------------------------------------------------ 术语表


def parse_glossary(entries: Iterable[Any] | None) -> list[tuple[str, str]]:
    """把配置里的 ``source=target`` 列表解析成对。

    宽松处理是刻意的：术语表是手写的，多一个空格、用了全角等号、写成
    ``target<-source`` 都不该让整个翻译报错。认不出来的行直接跳过，
    但会在 ``glossary`` RPC 里回给界面，让用户看得见"哪条没生效"。
    """
    pairs: list[tuple[str, str]] = []
    seen: set[str] = set()
    for raw in entries or []:
        if isinstance(raw, dict):
            src = str(raw.get("source") or "").strip()
            dst = str(raw.get("target") or "").strip()
        else:
            text = str(raw or "").strip()
            if not text:
                continue
            parts = re.split(r"[=＝→>]+", text, maxsplit=1)
            if len(parts) != 2:
                continue
            src, dst = parts[0].strip(), parts[1].strip()
        if not src or not dst or src == dst:
            continue
        if src in seen:  # 后写的覆盖先写的：取最后一次
            pairs = [p for p in pairs if p[0] != src]
        seen.add(src)
        pairs.append((src, dst))
    # 长词优先：不然 "AI" 会把 "AI 芯片" 里的 AI 先换掉，剩下半个"芯片"
    pairs.sort(key=lambda p: len(p[0]), reverse=True)
    return pairs


def format_glossary(pairs: Iterable[tuple[str, str]]) -> str:
    items = list(pairs)
    if not items:
        return "（无）"
    return "\n".join(f"{src} = {dst}" for src, dst in items)


def apply_glossary(text: str, pairs: Iterable[tuple[str, str]]) -> str:
    """术语强制替换。译文里出现术语表**源词**时替换成指定译法。"""
    out = text
    for src, dst in pairs:
        if src and src in out:
            out = out.replace(src, dst)
    return out


# ------------------------------------------------------------------ prompt


def _hash_text(text: str) -> str:
    """prompt 指纹：模板改一个字，缓存就整批失效。"""
    return hashlib.sha256((text or "").encode("utf-8")).hexdigest()


def load_prompt() -> str:
    return load_prompt_file(resolve_prompt_path(PROMPT_PATH, "translate.md"))


def load_reflect_prompt() -> str:
    return load_prompt_file(resolve_prompt_path(REFLECT_PROMPT_PATH, "translate_reflect.md"))


def _line(seg: dict[str, Any]) -> str:
    return (
        f"{seg.get('id')}\t"
        f"[{int(seg.get('start_ms') or 0)}-{int(seg.get('end_ms') or 0)}]\t"
        f"{seg.get('text') or ''}"
    )


def _reference_block(extra_context: str | None) -> str:
    """素材级背景。没有就返回空串，模板里的 ``$reference`` 留白。

    术语表由模板自己的 ``$glossary`` 区块负责，这里不再重复，否则模型会看到两份。
    """
    return (extra_context or "").strip()


def _context_slices(
    batch: list[dict[str, Any]],
    context: list[dict[str, Any]] | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """这批在整条里的前后邻居，各最多 ``CONTEXT_WINDOW`` 条。"""
    first = context.index(batch[0]) if context and batch[0] in context else -1
    before = context[:first] if first > 0 else []
    after = context[first + len(batch) :] if first >= 0 else []
    return before[-CONTEXT_WINDOW:], after[:CONTEXT_WINDOW]


def build_prompt(
    batch: list[dict[str, Any]],
    *,
    target: str,
    context: list[dict[str, Any]] | None = None,
    glossary: list[tuple[str, str]] | None = None,
    template: str | None = None,
    extra_context: str | None = None,
) -> str:
    """组装一批的 prompt。``context`` 是整条字幕（含前后各 ``CONTEXT_WINDOW`` 条）。

    上下文取的是"这批在整条里的前后邻居"，不是"这批自己"——所以本批第一条的前一句
    可能是上一批的最后一句，那也要给，否则跨批边界的地方代词会断。
    ``$reference`` 是素材级背景（领域、人物、补充要求），只用来定用词和口吻。
    """
    text = template if template is not None else load_prompt()
    before, after = _context_slices(batch, context)
    return (
        text.replace("$target_name", LANG_NAMES.get(target, target))
        .replace("$glossary", format_glossary(glossary or []))
        .replace("$reference", _reference_block(extra_context))
        .replace("$context_before", "\n".join(_line(seg) for seg in before) or "（无）")
        .replace("$context_after", "\n".join(_line(seg) for seg in after) or "（无）")
        .replace("$lines", "\n".join(_line(seg) for seg in batch))
    )


def build_reflect_prompt(
    batch: list[dict[str, Any]],
    *,
    target: str,
    draft: dict[str, str],
    context: list[dict[str, Any]] | None = None,
    glossary: list[tuple[str, str]] | None = None,
    template: str | None = None,
    extra_context: str | None = None,
) -> str:
    """第二轮审校 prompt：原文 + 第一轮译文一起给，要求逐条复核并输出全量。"""
    text = template if template is not None else load_reflect_prompt()
    before, after = _context_slices(batch, context)
    draft_text = json.dumps(
        [{"id": sid, "text": value} for sid, value in draft.items()],
        ensure_ascii=False,
    )
    return (
        text.replace("$target_name", LANG_NAMES.get(target, target))
        .replace("$glossary", format_glossary(glossary or []))
        .replace("$reference", _reference_block(extra_context))
        .replace("$context_before", "\n".join(_line(seg) for seg in before) or "（无）")
        .replace("$context_after", "\n".join(_line(seg) for seg in after) or "（无）")
        .replace("$lines", "\n".join(_line(seg) for seg in batch))
        .replace("$draft", draft_text)
    )


def split_batches(
    segments: Iterable[dict[str, Any]], size: int = DEFAULT_BATCH
) -> list[list[dict[str, Any]]]:
    items = list(segments)
    step = max(1, int(size or DEFAULT_BATCH))
    return [items[i : i + step] for i in range(0, len(items), step)]


# ------------------------------------------------------------------ 解析与校验


_RETRYABLE_ERRORS = ("LLM_BAD_RESPONSE", "LLM_EMPTY")


_WRAPPER_KEYS = ("items", "results", "data", "subtitles", "segments")
_TEXT_KEYS = ("translated_text", "translation", "text")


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


def _unwrap_object(data: Any) -> Any:
    """模型偶尔把数组包进一个对象里，开了 json_mode 更容易这样。

    认三种形状：包装键下面挂数组、只有一个键且值是数组、{id: 译文} 映射。
    另外单独认"整条就是一个元素"的写法。认不出来就原样返回，交给原来的失败路径。
    """
    if not isinstance(data, dict):
        return data
    if data.get("id") is not None and any(key in data for key in _TEXT_KEYS):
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
            items.append({"id": seg_id, _TEXT_KEYS[0]: value})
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
        data = _unwrap_object(data)
    if not isinstance(data, list):
        data = parse_json_array(raw)
    if data is None:
        msg = "模型没有返回 JSON 数组" if not candidate else "模型返回的 JSON 解析失败"
        raise ChatError("LLM_BAD_RESPONSE", msg, text[:300])
    return data


def parse_reply(raw: str) -> dict[str, str]:
    """从模型回复里抠出 ``{id: text}``。允许代码围栏与前后废话。"""
    data = _extract_json_array(raw)
    out: dict[str, str] = {}
    for item in data:
        if not isinstance(item, dict):
            continue
        seg_id = str(item.get("id") or "").strip()
        if not seg_id:
            continue
        value = item.get("translated_text")
        if value is None:
            value = item.get("translation")
        if value is None:
            value = item.get("text")
        out[seg_id] = str(value if value is not None else "").strip()
    return out


def check_batch(batch: list[dict[str, Any]], after: dict[str, str]) -> list[str]:
    """一批的健全性检查。返回问题清单，空表示可用。

    翻译比优化宽松：译文长短与原文不成正比是常态（中→英长度能翻倍再翻倍），
    所以**这里不校验长度**。只拦三类真事故：漏行、整行原样照抄、空行/纯标点。
    """
    problems: list[str] = []
    expected = [str(seg.get("id")) for seg in batch]
    missing = [sid for sid in expected if sid not in after]
    if missing and len(missing) > len(expected) * MAX_MISSING:
        problems.append(
            f"漏了 {len(missing)} 行（{missing[:3]}…）" if len(missing) > 3 else f"漏行：{missing}"
        )
    for seg in batch:
        sid = str(seg.get("id"))
        got = after.get(sid)
        if got is None:
            continue
        if "\n" in got or "\r" in got:
            problems.append(f"{sid} 含换行（字幕一行只能一行）")
        elif not got or len(got) < MIN_TARGET or _PUNCT_ONLY.match(got):
            problems.append(f"{sid} 译文过短或无效：{got!r}")
        else:
            old = str(seg.get("text") or "").strip()
            lang_chars = len(_CJK.findall(old)) + len(_KANA.findall(old)) + len(_LATIN.findall(old))
            if len(old) >= 12 and lang_chars >= 4 and got.strip() == old:
                problems.append(f"{sid} 疑似未翻译（与原文完全相同）")
    return problems


# ------------------------------------------------------------------ 主流程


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


def _usage(client: ChatClient) -> dict[str, Any]:
    """本次调用的 token 账。桩客户端没有 usage_summary 时返回空 dict。"""
    fn = getattr(client, "usage_summary", None)
    if not callable(fn):
        return {}
    try:
        data = fn()
    except Exception:  # pragma: no cover - 客户端统计失败不该拖垮翻译
        return {}
    return dict(data) if isinstance(data, dict) else {}


def _warnings(client: ChatClient) -> list[dict[str, Any]]:
    """把"思考关不掉"这类软告警带出去；没有就是空列表。"""
    try:
        item = thinking_warning(client)
    except Exception:  # pragma: no cover - 同上，告警不能反噬主流程
        return []
    return [item] if item else []


def translate(
    segments: Iterable[dict[str, Any]],
    client: ChatClient,
    *,
    target: str = "en",
    glossary: Iterable[Any] | None = None,
    batch_size: int = DEFAULT_BATCH,
    temperature: float = 0.3,
    max_tokens: int | None = None,
    cancel: Callable[[], bool] | None = None,
    on_progress: Callable[[int, int], None] | None = None,
    prompt_template: str | None = None,
    retry_ids: Iterable[str] | None = None,
    concurrency: int = 1,
    on_log: Callable[[str], None] | None = None,
    sleep: Callable[[float], None] = time.sleep,
    context_hint: str = "",
    extra_context: str = "",
    cache: SubtitleCache | None = None,
    json_mode: bool = False,
    mode: str = "standard",
) -> dict[str, Any]:
    """翻译一批字幕，返回 ``{segments, failed, model, target, usage, warnings}``。

    - ``segments`` 是**全量**（含本次没重跑的段），每条多一个 ``translated_text``；
      没译出来的段这个字段是空串——界面据此显示"这段失败了，可重试"。
    - ``retry_ids`` 只重跑指定段（单条重试），其余保持库里已有译文。
    - 失败段进 ``failed``，带 id/code/message，界面按 id 挂"重试这一段"按钮。
    - ``extra_context`` / ``context_hint`` 是素材级背景，只进 ``$reference`` 区块。
    - ``cache`` 给了就按批读写磁盘缓存；键里含 mode 与 prompt 指纹，改模板即失效。
    - ``mode="reflect"`` 时跑两轮：先直译，再让模型带原文自审一遍。
    """
    client.require()
    items = [dict(seg) for seg in segments]
    # 输出契约：每条一定有 translated_text（没译出来就是空串）。
    # 不在这里补齐的话，前端要同时处理"没有这个键"和"键是空串"两种情况，
    # 而它只会写 `seg.translated_text || ""`——缺键在 JS 里不报错，在 Python 里会。
    for seg in items:
        seg.setdefault("translated_text", "")
    if not items:
        raise ChatError("VALIDATION", "没有可翻译的字幕")
    target = (target or "en").strip().lower()
    if target not in TRANSLATE_TARGETS or target == "auto":
        raise ChatError("VALIDATION", "目标语言只支持 zh / en / ja", target)

    pairs = parse_glossary(glossary)
    wanted = {str(i) for i in (retry_ids or []) if str(i).strip()}
    todo = [seg for seg in items if not wanted or str(seg.get("id")) in wanted]
    if not todo:
        raise ChatError("VALIDATION", "没有要翻译的字幕段")

    mode = (mode or "standard").strip().lower()
    if mode not in TRANSLATE_MODES:
        raise ChatError("VALIDATION", "翻译模式只支持 standard / reflect", mode)

    template = prompt_template if prompt_template is not None else load_prompt()
    reflect_template = load_reflect_prompt() if mode == "reflect" else None
    # 反思档第二轮用的是另一份模板；它改字也必须让缓存失效，所以一起进指纹。
    prompt_hash = _hash_text(template + (reflect_template or ""))
    # 两个背景字段都只进 $reference：context_hint 是调用方给的短提示，
    # extra_context 是素材级补充要求，拼在一起交给模型判断用词与口吻。
    reference_extra = "\n".join(
        part.strip() for part in (context_hint, extra_context) if part and part.strip()
    )
    groups = split_batches(todo, batch_size)
    failed: list[dict[str, Any]] = []
    fresh: set[str] = set()  # 本次真写进去的 id；旧的译文不算

    chat_kwargs: dict[str, Any] = {"temperature": temperature}
    if max_tokens is not None and int(max_tokens) > 0:
        chat_kwargs["max_tokens"] = int(max_tokens)
    if json_mode:
        chat_kwargs["json_mode"] = True

    by_id = {str(seg.get("id")): seg for seg in items}

    def _cache_key(batch: list[dict[str, Any]]) -> str:
        before, after = _context_slices(batch, items)
        payload = {
            "target": target,
            "mode": mode,
            "temperature": temperature,
            "glossary": [{"source": s, "target": d} for s, d in pairs],
            "context_hint": context_hint,
            "extra_context": extra_context,
            "segments": [
                {
                    "id": str(seg.get("id")),
                    "text": seg.get("text") or "",
                    "start_ms": int(seg.get("start_ms") or 0),
                    "end_ms": int(seg.get("end_ms") or 0),
                }
                for seg in batch
            ],
            "context_before": [str(seg.get("text") or "") for seg in before],
            "context_after": [str(seg.get("text") or "") for seg in after],
        }
        return SubtitleCache.make_key(
            CACHE_NAMESPACE,
            model=client.model,
            prompt_hash=prompt_hash,
            payload=payload,
        )

    def _cache_get(batch: list[dict[str, Any]]) -> dict[str, str] | None:
        if cache is None:
            return None
        try:
            hit = cache.get(CACHE_NAMESPACE, _cache_key(batch))
        except Exception:  # pragma: no cover - 缓存坏了不该拖垮翻译
            return None
        values = hit.get("translations") if isinstance(hit, dict) else None
        if not isinstance(values, dict):
            return None
        # 只收本批的 id：缓存里混进别的批也不能污染结果
        picked = {str(sid): str(value) for sid, value in values.items() if str(sid) in by_id}
        return picked or None

    def _cache_set(batch: list[dict[str, Any]], updates: dict[str, str]) -> None:
        if cache is None or not updates:
            return
        try:
            cache.set(
                CACHE_NAMESPACE,
                _cache_key(batch),
                {"translations": updates},
                model=client.model,
            )
        except Exception:  # pragma: no cover - 写缓存失败不影响本次译文
            return

    def _reflect_once(batch: list[dict[str, Any]], draft: dict[str, str]) -> dict[str, str]:
        prompt = build_reflect_prompt(
            batch,
            target=target,
            draft=draft,
            context=items,
            glossary=pairs,
            template=reflect_template,
            extra_context=reference_extra or None,
        )
        raw = client.chat(
            [
                {"role": "system", "content": "你只输出 JSON 数组，不输出任何解释。"},
                {"role": "user", "content": prompt},
            ],
            **chat_kwargs,
        )
        after = parse_reply(raw)
        problems = check_batch(batch, after)
        if problems:
            raise ChatError("LLM_BAD_RESPONSE", "模型审校译文不合格", "；".join(problems[:4]))
        # 第二轮漏掉的条目保留第一轮译文：审校只该改错，不该丢段。
        merged = dict(draft)
        for sid, value in after.items():
            if sid not in by_id:
                continue
            merged[sid] = apply_glossary(value, pairs)
        return merged

    def _run_once(batch: list[dict[str, Any]]) -> dict[str, str]:
        cached = _cache_get(batch)
        if cached is not None:
            return cached
        prompt = build_prompt(
            batch,
            target=target,
            context=items,
            glossary=pairs,
            template=template,
            extra_context=reference_extra or None,
        )
        raw = client.chat(
            [
                {"role": "system", "content": "你只输出 JSON 数组，不输出任何解释。"},
                {"role": "user", "content": prompt},
            ],
            **chat_kwargs,
        )
        after = parse_reply(raw)
        problems = check_batch(batch, after)
        if problems:
            raise ChatError("LLM_BAD_RESPONSE", "模型译文不合格", "；".join(problems[:4]))
        updates: dict[str, str] = {}
        # 只收本批的 id：模型把"上文"也顺手译了的情况，多余行直接丢
        for sid, value in after.items():
            if sid not in by_id:
                continue
            updates[sid] = apply_glossary(value, pairs)
        if mode == "reflect":
            updates = _reflect_once(batch, updates)
        _cache_set(batch, updates)
        return updates

    def _run_group(
        group: list[dict[str, Any]], depth: int = 0
    ) -> tuple[dict[str, str], list[dict[str, Any]], bool]:
        if cancel is not None and cancel():
            return {}, [_canceled_record(group)], True
        try:
            return _run_once(group), [], False
        except ChatError as exc:
            if exc.code == "LLM_RATE_LIMIT":
                raise RateLimitSignal(exc) from exc
            if exc.code not in _RETRYABLE_ERRORS or depth > 0:
                return {}, [_failed_record(group, exc)], False

        if cancel is not None and cancel():
            return {}, [_canceled_record(group)], True
        try:
            return _run_once(group), [], False
        except ChatError as exc:
            if exc.code == "LLM_RATE_LIMIT":
                raise RateLimitSignal(exc) from exc
            if exc.code not in _RETRYABLE_ERRORS or len(group) <= 1:
                return {}, [_failed_record(group, exc)], False

        mid = len(group) // 2
        left_updates, left_failed, left_canceled = _run_group(group[:mid], depth=1)
        if left_canceled:
            return left_updates, left_failed, True
        right_updates, right_failed, right_canceled = _run_group(group[mid:], depth=1)

        merged_updates = {**left_updates, **right_updates}
        wrote_count = sum(1 for val in merged_updates.values() if val.strip())
        if wrote_count == 0 and left_failed and right_failed and not right_canceled:
            first_err = left_failed[0]
            merged_err = {
                "ids": [str(g.get("id")) for g in group],
                "code": first_err["code"],
                "message": first_err["message"],
                "detail": first_err.get("detail", ""),
            }
            return {}, [merged_err], False
        return merged_updates, left_failed + right_failed, right_canceled

    results, _ = run_batches_concurrently(
        groups,
        lambda g: _run_group(g, depth=0),
        concurrency=concurrency,
        cancel=cancel,
        on_progress=on_progress,
        on_log=on_log,
        on_rate_limit_exhausted=lambda g, err: ({}, [_failed_record(g, err)], False),
        on_canceled=lambda g: ({}, [_canceled_record(g)], True),
        sleep=sleep,
    )
    for idx, item in enumerate(results):
        if item is None:
            failed.append(_canceled_record(groups[idx]))
            break
        updates, group_failed, was_canceled = item
        for sid, translated_val in updates.items():
            if sid in by_id:
                by_id[sid]["translated_text"] = translated_val
                fresh.add(sid)
        failed.extend(group_failed)
        if was_canceled:
            break

    # 两个计数不能合并成一个：
    # - ``translated``＝**本次**真译出来的条数。重试两段时它只该是 2，
    #   服务层拿它判"整批都失败了"，合并成"有译文的段数"会让全批失败看起来像成功
    #   （库里还留着上次的译文，一加就是 19）。
    # - ``filled``＝全量里有译文的段数，界面显示"已译 19/19"要用它。
    translated = sum(
        1
        for seg in items
        if str(seg.get("id")) in fresh and str(seg.get("translated_text") or "").strip()
    )
    filled = sum(1 for seg in items if str(seg.get("translated_text") or "").strip())
    return {
        "segments": items,
        "failed": failed,
        "batches": len(groups),
        "translated": translated,
        "filled": filled,
        "total": len(items),
        "model": client.model,
        "target": target,
        "mode": mode,
        "glossary": [{"source": s, "target": d} for s, d in pairs],
        "usage": _usage(client),
        "warnings": _warnings(client),
    }


# ------------------------------------------------------------------ 双语合并


def bilingual_lines(
    seg: dict[str, Any],
    mode: str = "original_top",
) -> list[str]:
    """一条字幕按双语模式拆成 1–2 行文本。

    译文缺失时**退回原文单行**而不是留空：宁可看到原文，不要看到空白屏。
    """
    source = str(seg.get("text") or "").strip()
    target = str(seg.get("translated_text") or "").strip()
    if mode == "original_only" or not target:
        return [source] if source else []
    if mode == "translated_only":
        return [target]
    if mode == "translated_top":
        return [target, source]
    return [source, target]


def merge_bilingual(
    segments: Iterable[dict[str, Any]],
    mode: str = "original_top",
) -> list[dict[str, Any]]:
    """导出用的"文本已合并"段列表：``text`` 是合并后的行，原文另存 ``source_text``。"""
    if mode not in BILINGUAL_MODES:
        raise ChatError("VALIDATION", "双语模式只支持 " + " / ".join(BILINGUAL_MODES), mode)
    out: list[dict[str, Any]] = []
    for seg in segments:
        lines = bilingual_lines(seg, mode)
        if not lines:
            continue
        out.append(
            {
                "id": str(seg.get("id")),
                "start_ms": int(seg.get("start_ms") or 0),
                "end_ms": int(seg.get("end_ms") or 0),
                "text": "\n".join(lines),
                "lines": lines,
                "source_text": str(seg.get("text") or ""),
                "translated_text": str(seg.get("translated_text") or ""),
            }
        )
    return out
