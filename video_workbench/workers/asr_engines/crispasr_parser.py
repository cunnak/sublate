"""CrispASR 输出解析（纯函数，零 IO、零可选依赖）。

**为什么单独一个模块。** 这里全是「把一份 JSON / 一行 stderr 变成标准形状」的
纯变换，没有子进程、没有文件系统。把它和 ``crispasr.py`` 的执行腿混在一起，会让
「我想加一条 token 合并规则」变成「我要在一个会起进程的文件里找插入点」，而且
每条规则都没法离线喂样本验证。

**核心难点只有一个：Whisper 的 ``tokens[]``。** CrispASR（whisper.cpp 后端）的
``words[]`` 按空格切词，中文和日语整句会被折叠成**一个大词**——直接拿它做词级
时间轴，等于整段只有一个时间点。真正的毫秒级时间戳在 ``tokens[]`` 里（需要
``-dtw`` 打开 DTW）。但 ``tokens[]`` 是按 BPE 切的，还带着两类脏东西：

1. **控制 token**（``[_BEG_]``、``<|zh|>`` 这类），必须整条跳过；
2. **多字节 UTF-8 被拆开的空字节 token**：一个汉字占 3 字节，BPE 可能在中间切
   一刀，于是吐出 ``""`` 或 ``"\ufffd"``。这些 token **有自己的起始时间**，只是没有
   可显示的字符。如果直接丢掉它们，那个汉字的起始时间会缩水到下一个 token 的
   起点——整句字幕会往后错，越长错得越多。

所以合并器要**记住首个空字节 token 的 ``from`` 毫秒，向后继承给下一个完整字符**。
这不是精度优化，是「字幕不整体错位」的必要条件。

**三族的词来源不同，判定必须分开**（决策档 D3.1 第 2 条）：

* Whisper：有 ``tokens[]`` 就从 ``tokens[]`` 合成（**严禁裸用 ``words[]``**）；
* Parakeet / Qwen3：读 ``words[]``，Qwen3 的拉丁词缺前导空格时补上；
* Qwen3 未启用对齐器 / 局部对齐失败时 ``words[]`` 为空：按字符数线性插值补齐，
  并给每个词挂 ``qa_flags: ["unaligned_words"]``，让 ``subtitles.qc()`` 标黄提示
  人工复核——**静默给一个看起来精确的假时间轴比不给更糟**。
"""

from __future__ import annotations

import re
from typing import Any, Iterable

from .base import normalize_segments

#: CJK / 假名 / 谚文。这些字符**逐字**保留 DTW 时间戳，不做拉丁式的子词合并。
_CJK = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]")

#: 控制 token。``[_BEG_]`` / ``[_TT_123]`` 是 whisper.cpp 的标记，``<|zh|>`` 是特殊词元。
_CONTROL = re.compile(r"^(?:\[_.*\]|<\|.*\|>)$")

#: 紧跟 CJK 字符时要**粘到前一个词**的闭标点（中英日混排都会出现）。
_TRAILING_PUNCT = frozenset("，。！？；：、.,!?;:）】》」』”’…)】〕〉·")

#: 空白。用于判「这个词要不要前导空格」。
_SPACE = re.compile(r"\s")

#: 拉丁 / 数字 / 半角符号。判「是不是拉丁词」只看首字符够用。
_LATIN_START = re.compile(r"[0-9A-Za-z]")

#: LID 每窗一行：``crispasr[lid]: detected 'zh' (p=0.971)``。
_LID_LINE = re.compile(
    r"crispasr\[lid\]\s*:\s*detected\s+'([A-Za-z_-]+)'\s*\(\s*p\s*=\s*([0-9.]+)\s*\)"
)

#: ``HH:MM:SS,mmm`` 或 ``HH:MM:SS.mmm``。
_CLOCK = re.compile(r"^(\d+):(\d{2}):(\d{2})[,.](\d{1,3})$")


def _ms(value: Any) -> int:
    """非负整数毫秒。坏值按 0 处理——宁可行错位，也不让 JSON 里出现 None。"""
    try:
        return max(0, int(round(float(value or 0))))
    except (TypeError, ValueError):
        return 0


def _clock_ms(text: Any) -> int:
    """``00:01:23,456`` → 83456。认不出来返回 0。"""
    match = _CLOCK.match(str(text or "").strip())
    if match is None:
        return 0
    hours, minutes, seconds, millis = match.groups()
    return ((int(hours) * 60 + int(minutes)) * 60 + int(seconds)) * 1000 + int(millis.ljust(3, "0"))


def _span(item: Any, *, keys: tuple[str, ...] = ("offsets", "timestamps")) -> tuple[int, int]:
    """从一段/一个 token 里抠出 ``(start_ms, end_ms)``。

    CrispASR 三种写法都出现过：``offsets: {from, to}``（毫秒）、``timestamps:
    {from, to}``（时钟串）、以及平铺的 ``from`` / ``to``。按优先级试，认不出给 0。
    """
    if not isinstance(item, dict):
        return 0, 0
    for key in keys:
        block = item.get(key)
        if isinstance(block, dict):
            start = _ms(block.get("from"))
            end = _ms(block.get("to"))
            if start or end:
                return start, end
    start_raw = item.get("from")
    end_raw = item.get("to")
    start = _ms(start_raw) if not isinstance(start_raw, str) else _clock_ms(start_raw)
    end = _ms(end_raw) if not isinstance(end_raw, str) else _clock_ms(end_raw)
    if not start and not end:
        # 最后一条腿：``t_dtw`` 是 whisper.cpp 给的 DTW 终点毫秒。
        end = _ms(item.get("t_dtw"))
    return start, end


def _segments_of(data: Any) -> list[dict[str, Any]]:
    """取出段列表。认 ``transcription``（whisper.cpp）与裸 ``segments`` 两种外壳。"""
    if isinstance(data, list):
        return [item for item in data if isinstance(item, dict)]
    if not isinstance(data, dict):
        return []
    for key in ("transcription", "segments", "result"):
        block = data.get(key)
        if isinstance(block, list):
            return [item for item in block if isinstance(item, dict)]
        if isinstance(block, dict):
            inner = block.get("segments") or block.get("transcription")
            if isinstance(inner, list):
                return [item for item in inner if isinstance(item, dict)]
    return []


# ------------------------------------------------------------------ token 合成


def _is_blank_token(text: str) -> bool:
    """多字节 UTF-8 被拆开时留下的空壳。**它的起始时间是有效信息**，别丢。"""
    return text == "" or text == "\ufffd" or not text.strip() and not text


def _split_runs(text: str) -> list[tuple[str, bool]]:
    """把一段 token 文本切成 ``(片段, 是否逐字)``。

    汉字/假名/谚文**逐字**切开（每个字一个词，各自挂 DTW 时间）；
    其余连续片段（``" industrialized"``、``"ized"``）整段保留，交给后面的子词合并。
    """
    runs: list[tuple[str, bool]] = []
    buffer = ""
    for ch in text:
        if _CJK.match(ch):
            if buffer:
                runs.append((buffer, False))
                buffer = ""
            runs.append((ch, True))
        else:
            buffer += ch
    if buffer:
        runs.append((buffer, False))
    return runs


def _atoms_from_tokens(tokens: Iterable[Any]) -> list[dict[str, Any]]:
    """把 ``tokens[]`` 摊成原子序列，并处理空字节 token 的时间继承。

    返回的每个原子是 ``{"text", "start_ms", "end_ms", "char"}``：
    ``char=True`` 表示它是单个 CJK 字符（逐字成词），否则是拉丁片段（可合并）。
    """
    atoms: list[dict[str, Any]] = []
    pending: int | None = None
    for token in tokens or []:
        if not isinstance(token, dict):
            continue
        text = str(token.get("text") or "")
        if _CONTROL.match(text.strip()):
            continue
        start, end = _span(token)
        if _is_blank_token(text):
            # **只记第一个**：连续多个空壳属于同一个字，取最早的起点才不会缩水。
            if pending is None:
                pending = start
            continue
        if pending is not None:
            start = min(pending, start) if start else pending
            pending = None
        if end <= start:
            end = start
        for piece, is_char in _split_runs(text):
            atoms.append({"text": piece, "start_ms": start, "end_ms": end, "char": is_char})
    return atoms


def _words_from_atoms(atoms: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """原子 → 词。三条规则都来自实测形状，不是风格偏好。

    1. **拉丁子词按「有没有前导空格」合并**：``" industrial"`` + ``"ized"`` 是一个词
       ``" industrialized"``。中间没空格说明是同一个词的 BPE 后半截。
    2. **CJK 逐字成词**，时间戳就是那个字自己的 DTW 值。
    3. **紧随 CJK 的闭标点粘到前一个词**：``"好"`` + ``"，"`` ⇒ 一个词 ``"好，"``。
       否则标点会变成一个零时长的独立词，下游按词对齐时会多出一堆碎片。
    """
    words: list[dict[str, Any]] = []
    latin: dict[str, Any] | None = None
    space_pending = False

    def flush() -> None:
        nonlocal latin
        if latin is not None and latin["text"].strip():
            words.append(latin)
        latin = None

    for atom in atoms:
        text = str(atom["text"])
        if atom["char"]:
            flush()
            words.append(
                {
                    "text": text,
                    "start_ms": atom["start_ms"],
                    "end_ms": atom["end_ms"],
                }
            )
            space_pending = False
            continue
        stripped = text.strip()
        if not stripped:
            # 纯空白原子：它是下一个拉丁词的前导空格标记，本身不成词。
            flush()
            space_pending = True
            continue
        leading = bool(text) and bool(_SPACE.match(text[0]))
        if _TRAILING_PUNCT and stripped[0] in _TRAILING_PUNCT and latin is None and words:
            # 闭标点紧跟在 CJK 词后面 ⇒ 粘上去，时间并到那个词里。
            prev = words[-1]
            prev["text"] += stripped
            prev["end_ms"] = max(int(prev["end_ms"]), int(atom["end_ms"]))
            continue
        # **先算出「要不要空格」，再清标志。** 反过来写会让纯空白原子后那个词丢空格：
        # 清零发生在判断之前，``leading or space_pending`` 读到的永远是 False。
        need_space = leading or space_pending
        space_pending = False
        if need_space:
            flush()
        if latin is None:
            latin = {
                "text": (" " if need_space else "") + stripped,
                "start_ms": atom["start_ms"],
                "end_ms": atom["end_ms"],
            }
        else:
            latin["text"] += stripped
            latin["end_ms"] = max(int(latin["end_ms"]), int(atom["end_ms"]))
    flush()
    return words


# ------------------------------------------------------- words[] 规范化与补齐


def _needs_leading_space(text: str) -> bool:
    """这个词是不是「该有前导空格的拉丁词」。CJK 与纯标点都不算。"""
    return bool(text) and bool(_LATIN_START.match(text[0]))


def _words_from_segment(seg: dict[str, Any]) -> list[dict[str, Any]]:
    """读 ``words[]`` 并规范拉丁词的前导空格。

    Qwen3 的 Aligner 有时给 ``"hello"``、``"world"`` 这样不带前导空格的拉丁词。
    下游按空格拼句，不补就会得到 ``"helloworld"``。判据是「前一个词也是拉丁词」——
    只在两个拉丁词之间补，CJK 之间绝不补空格。
    """
    out: list[dict[str, Any]] = []
    prev_latin = False
    for raw in seg.get("words") or []:
        if not isinstance(raw, dict):
            continue
        text = str(raw.get("text") or raw.get("word") or "")
        if not text.strip():
            continue
        start, end = _span(raw)
        # **先判、再拼空格。** 顺序反了就会出错：``_needs_leading_space`` 看的是首字符，
        # 拼完空格后首字符变成 ``" "``，于是 ``prev_latin`` 恒为 False，下一个词丢空格，
        # 拼出来是 ``"CHAPTER Iof Prideand PrejudiceThis is"``——隔一个词丢一次。
        is_latin = _needs_leading_space(text.lstrip())
        if not text.startswith(" ") and prev_latin and is_latin:
            text = " " + text
        prev_latin = is_latin
        out.append({"text": text, "start_ms": start, "end_ms": end})
    return out


def _interpolate_words(text: str, start_ms: int, end_ms: int) -> list[dict[str, Any]]:
    """没有 ``words[]`` 时按字符数线性插值。

    这是**兜底**，不是正常路径：Qwen3 没启用对齐器、或对齐器在中途失败时会走到
    这里。插值出来的时间戳只保证「整段首尾对得上、词间单调」，绝不等于真实发音
    位置——所以每个词都挂 ``unaligned_words``，让 ``subtitles.qc()`` 标黄。
    """
    chars = [ch for ch in str(text or "") if not ch.isspace()]
    if not chars:
        return []
    span = max(1, int(end_ms) - int(start_ms))
    step = span / float(len(chars))
    out: list[dict[str, Any]] = []
    for index, ch in enumerate(chars):
        wstart = int(round(start_ms + index * step))
        wend = int(round(start_ms + (index + 1) * step))
        out.append(
            {
                "text": ch,
                "start_ms": wstart,
                "end_ms": max(wstart, wend),
                "qa_flags": ["unaligned_words"],
            }
        )
    return out


# ------------------------------------------------------------------ 单调钳制


def _clamp(words: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """词级全局单调、零重叠、零负时长。

    ``subtitles.qc()`` 会对 ``end_ms <= start_ms`` 报 ``negative``（error）、对相邻段
    重叠超过 50ms 报 ``overlap``（error）。解析器是这两类 error 的**第一道也是
    唯一一道**防线：下游的 ``subtitle_split`` 只按字符数切，不会再修时间。
    """
    out: list[dict[str, Any]] = []
    cursor = 0
    for word in words:
        start = max(int(word["start_ms"]), cursor)
        end = max(int(word["end_ms"]), start)
        row = dict(word)
        row["start_ms"] = start
        row["end_ms"] = end
        cursor = end
        out.append(row)
    return out


def _clamp_segments(segments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """段级单调钳制。段内词再夹回段范围，避免出现「词在段外」的怪读数。"""
    out: list[dict[str, Any]] = []
    cursor = 0
    for seg in segments:
        start = max(int(seg["start_ms"]), cursor)
        end = max(int(seg["end_ms"]), start + 1)
        words = _clamp(seg.get("words") or [])
        for word in words:
            word["start_ms"] = max(word["start_ms"], start)
            word["end_ms"] = max(word["end_ms"], word["start_ms"])
            if word["end_ms"] > end:
                word["end_ms"] = max(word["start_ms"], end)
        row = dict(seg)
        row["start_ms"] = start
        row["end_ms"] = end
        row["words"] = words
        cursor = end
        out.append(row)
    return out


# ---------------------------------------------------------------------- 入口


def parse_crispasr_json(
    data: Any,
    *,
    backend: str,
    word_timestamps: bool = True,
) -> list[dict[str, Any]]:
    """把 CrispASR 的 JSON 变成 Sublate 标准段列表（已归一化、已钳制）。

    ``backend`` 决定词级时间戳从哪来——这是决策档 D3.1 第 2 条要求的分支，不是
    可选项：Whisper 必须走 ``tokens[]``，Parakeet / Qwen3 必须走 ``words[]``。
    """
    kind = str(backend or "").strip().lower()
    raw_segments = _segments_of(data)
    out: list[dict[str, Any]] = []
    for index, seg in enumerate(raw_segments, start=1):
        start, end = _span(seg)
        text = str(seg.get("text") or "").strip()
        words: list[dict[str, Any]] = []
        if word_timestamps:
            if kind == "whisper" and seg.get("tokens"):
                words = _words_from_atoms(_atoms_from_tokens(seg.get("tokens") or []))
            if not words:
                words = _words_from_segment(seg)
            if not words and text:
                words = _interpolate_words(text, start, end)
        out.append(
            {
                "id": str(seg.get("id") or f"s{index}"),
                "start_ms": start,
                "end_ms": end,
                "text": text,
                "words": words,
            }
        )
    return normalize_segments(_clamp_segments(out))


# ------------------------------------------------------------------ 语种提取

#: 自动检测的 stderr 行：Whisper 吐 ``auto-detected language: zh (p = 0.993999)``，
#: Qwen3 等原生后端吐 ``crispasr[qwen3]: detected 'zh' (p=1.000) via model output``。
_AUTO_LANG = re.compile(
    r"auto-detected\s+language\s*:\s*([A-Za-z_-]+)\s*\(\s*p\s*=\s*([0-9.]+)\s*\)",
    re.I,
)
_BACKEND_LANG = re.compile(
    r"crispasr\[[^\]]+\]\s*:\s*detected\s+'([A-Za-z_-]+)'\s*\(\s*p\s*=\s*([0-9.]+)\s*\)",
    re.I,
)

#: ``crispasr`` 块里语言字段为 ``"auto"`` 时表示「没定死，靠检测」。
_AUTO_LITERAL = "auto"


def extract_language(
    payload: Any,
    stderr_text: str = "",
    fallback: str = "",
) -> tuple[str, float]:
    """取出真实语种与概率。返回 ``(language, probability)``，取不到给 ``(fallback, 0.0)``。

    三条腿，按可靠性排序：

    1. ``payload["crispasr"]["language"]``（真 CrispASR 的落点，也认 ``payload["result"]``）；
    2. stderr 的 ``auto-detected language: zh (p = 0.994)``——自动检测时上面那个字段
       逐字是 ``"auto"``，**真结果只在这里**；
    3. 调用方给的 ``fallback``。

    字段里读到 ``"auto"`` 时必须继续往下找，不能直接返回：那样上层会把字面量
    ``"auto"`` 当成识别出的语种存进字幕元数据。
    """
    language = ""
    probability = 0.0
    if isinstance(payload, dict):
        for holder in ("crispasr", "result"):
            block = payload.get(holder)
            if not isinstance(block, dict):
                continue
            raw = str(block.get("language") or "").strip()
            if raw and raw.lower() != _AUTO_LITERAL:
                language = raw.lower()
                try:
                    probability = float(block.get("language_probability") or 0.0)
                except (TypeError, ValueError):
                    probability = 0.0
                break
    if language:
        return language, probability

    raw_err = str(stderr_text or "")
    for pat in (_AUTO_LANG, _BACKEND_LANG):
        match = pat.search(raw_err)
        if match is not None:
            try:
                return match.group(1).strip().lower(), float(match.group(2))
            except (TypeError, ValueError):
                return match.group(1).strip().lower(), 0.0

    fallback_text = str(fallback or "").strip().lower()
    if fallback_text == _AUTO_LITERAL:
        return "", 0.0
    return fallback_text, 0.0


# ------------------------------------------------------------------ 进度解析

#: CrispASR 在打开 ``-pp``（``--print-progress``）后逐片吐出的真实进度：
#: ``crispasr: processing 12 slice(s)`` / ``crispasr: progress =  33% (1/3 slices)``。
#: 三大引擎（Whisper / Parakeet / Qwen3）实测均按此格式输出，优先级高于模糊阶段正则。
_PROCESSING_SLICES = re.compile(r"crispasr:\s*processing\s+(\d+)\s+slice", re.I)
_SLICE_PROGRESS = re.compile(
    r"crispasr:\s*progress\s*=\s*(\d{1,3})%(?:\s*\((\d+)\s*/\s*(\d+)\s*slices?\))?",
    re.I,
)

#: 阶段 → (进度下限, 进度上限)。仅作为无 ``-pp`` 分片行时的阶段兜底。
#: 注意：**严禁**用裸 ``output`` 匹配「生成字幕」——Qwen3 加载模型时会打印
#: ``output_dim=2048``，每片结束会打印 ``via model output``，裸匹配会让进度条在第 3 秒
#: 就直接飙到 92.9%（0.08 + 0.88 * 0.965）并整场卡死不动。
_STAGES: tuple[tuple[re.Pattern[str], str, float, float], ...] = (
    (re.compile(r"load(?:ing)?\s+model|加载模型", re.I), "加载模型", 0.02, 0.12),
    (re.compile(r"vulkan|shader|ggml_vulkan", re.I), "显卡加速预热", 0.12, 0.18),
    (re.compile(r"vad|silero|speech\s*segment|检测人声", re.I), "检测人声段", 0.18, 0.24),
    (re.compile(r"crispasr:\s*transcribed\b", re.I), "生成字幕", 0.95, 0.98),
    # 兜底识别阶段只落到 0.26..0.30（下界附近），绝不跳到 0.59 压住前面 50% 的真实分片进度；
    # 也不匹配裸 encod/decod，避免加载模型时的 encoder/decoder 结构日志提前抢跑。
    (re.compile(r"transcrib(?:ing|e)|识别中|语音识别", re.I), "语音识别与对齐", 0.26, 0.30),
    (
        re.compile(r"\b(?:writing|saving|wrote|saved)\b|output_json|生成字幕", re.I),
        "生成字幕",
        0.95,
        0.99,
    ),
)

#: 首次 Vulkan 的预热提示（决策档 D1.2 第 3 条：6–15 秒一次性着色器编译）。
WARMUP_HINT = "首次显卡加速需预热约 6–15 秒，后续将秒开"


def parse_progress_line(line: str) -> dict[str, Any] | None:
    """解析一行 stderr。认不出返回 ``None``（**不要**为每行都推一次进度）。

    优先认 ``-pp`` 吐出的真实分片百分比（映射到 ``0.25..0.94``，带 ``exact=True``），
    认不出时再走阶段兜底正则。
    """
    body = str(line or "").strip()
    if not body:
        return None
    slice_match = _SLICE_PROGRESS.search(body)
    if slice_match is not None:
        pct = max(0, min(100, int(slice_match.group(1))))
        done, total = slice_match.group(2), slice_match.group(3)
        stage = f"语音识别与对齐 ({done}/{total})" if (done and total) else "语音识别与对齐"
        return {
            "stage": stage,
            "progress": round(0.25 + (pct / 100.0) * 0.69, 3),
            "text": body[:200],
            "warmup_hint": "",
            "exact": True,
        }
    proc_match = _PROCESSING_SLICES.search(body)
    if proc_match is not None:
        total = proc_match.group(1)
        return {
            "stage": f"语音识别与对齐 (0/{total})",
            "progress": 0.25,
            "text": body[:200],
            "warmup_hint": "",
            "exact": True,
        }
    for pattern, stage, low, high in _STAGES:
        if pattern.search(body) is None:
            continue
        return {
            "stage": stage,
            "progress": round((low + high) / 2.0, 3),
            "text": body[:200],
            "warmup_hint": WARMUP_HINT if stage == "显卡加速预热" else "",
            "exact": False,
        }
    return None


def parse_lid_stderr(text: str, *, min_confidence: float = 0.75) -> list[dict[str, Any]]:
    """解析 LID 的逐窗结果，**丢掉低置信度噪声窗**。

    纯音乐 / 静音素材上 Whisper-tiny 会给出 ``la(0.26)``、``km(0.31)`` 这类随机
    答案。这些窗如果参与投票，会把「这段是中文」稀释成「跨语系分歧 ⇒ 不确定」。
    决策档 D3.1 第 4 条因此定死 ``p < 0.75`` 一律不进票箱。

    返回 ``[{"language", "confidence"}]``，保持 stderr 里的出现顺序（投票顺序
    影响并列时的多数票结果，不能排序）。
    """
    floor = float(min_confidence)
    out: list[dict[str, Any]] = []
    for line in str(text or "").splitlines():
        match = _LID_LINE.search(line)
        if match is None:
            continue
        try:
            confidence = float(match.group(2))
        except (TypeError, ValueError):
            continue
        if confidence < floor:
            continue
        out.append({"language": match.group(1).strip().lower(), "confidence": confidence})
    return out
