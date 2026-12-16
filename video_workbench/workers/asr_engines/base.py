"""ASR 引擎抽象层：统一 WordToken 归一化与引擎注册表（Phase 1）。

**这一层存在的理由。** 三个引擎（faster-whisper / Parakeet / Qwen3）的词级时间戳
形状不一样：Whisper 的 ``word.word`` 带前导空格，Parakeet 的 SentencePiece 片段带
``\u2581``，Qwen3 自己完全不出时间戳（要靠伴生 ForcedAligner）。下游的
``core/subtitle_split.py`` 与 ``core/subtitles.py`` 只认一种形状：
``{start_ms, end_ms, text, words:[{start_ms, end_ms, text, seq}]}``。
把归一化收在**一处**，下游就永远零感知差异——这是 D5.3 的原话。

**为什么不在这里 import ``asr_worker``。** worker 反过来要用引擎，直接互相 import
就是循环。运行期依赖（emit / load_audio / 线程闸门 / 设备探测）走
``EngineRuntime`` 显式注入：worker 在 ``transcribe()`` 里按**当时的模块全局**构造它，
所以测试 monkeypatch ``asr_worker.load_audio`` 依然生效（这是既有用例的既有写法，
不能被"抽离"顺手打红）。
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable, Protocol

from ...app.errors import WBError

#: SentencePiece 的词边界标记。Parakeet / Qwen3 的 token 里到处都是它。
SP_MARKER = "\u2581"

#: 中日韩字符（含扩展 A、兼容区、假名、谚文）。用来判断"这里该不该有空格"。
_CJK = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]")
_WS = re.compile(r"\s+")


def _is_cjk_char(ch: str) -> bool:
    return bool(ch) and _CJK.match(ch) is not None


def normalize_word_text(text: Any) -> str:
    """把一个**词**规范成"下游可以直接拼"的形状。

    四条规则，每条都对应一个真实来源：

    1. ``\u2581`` → 普通空格（SentencePiece 的词边界）。
    2. 连续空白折成一个空格（Parakeet 会给出 ``"  the"`` 这种双空格）。
    3. 纯空白返回空串——调用方据此丢弃该词（空词进 ``words[]`` 会让
       ``subtitle_split`` 的 SequenceMatcher 对齐退化）。
    4. **CJK 词不留边界空格，拉丁词保留前导空格、但绝不留尾随空格**。
       faster-whisper 的约定是"词文本自带前导空格"，中文词不带；两边统一到这条
       规则上，英文的 ``" the"`` 与中文的 ``"第一"`` 都能原样保留，下游拼接
       不用分支。

    尾随空格必须去掉：``"▁foo▁"`` 折完是 ``" foo "``，留着尾巴会让下游按
    空格拼词时出现双空格，而 ``"第一 "`` 这种 CJK 词尾巴上的空格更是纯脏数据。
    **段文本不走这个函数**（它要的是 ``strip()`` 后的整段），见
    ``normalize_segments``。
    """
    raw = str(text or "").replace(SP_MARKER, " ")
    collapsed = _WS.sub(" ", raw)
    if not collapsed.strip():
        return ""
    collapsed = collapsed.rstrip(" ")
    stripped = collapsed.lstrip(" ")
    if not stripped:
        return ""
    # 判"是不是 CJK 开头"必须看 lstrip 之后的首字，否则 " 第一" 会因为首字是空格
    # 而被当成拉丁词，把那个前导空格留下——中文词前面多一个空格，拼句时就是洞。
    if _is_cjk_char(stripped[:1]):
        return stripped
    return collapsed


def _clamp_ms(value: Any) -> int:
    """非负整数毫秒。坏值按 0 处理——宁可行错位，也不让 JSON 里出现 None/NaN。"""
    try:
        return max(0, int(round(float(value or 0))))
    except (TypeError, ValueError):
        return 0


def _flags(value: Any) -> list[str]:
    if isinstance(value, str):
        items: list[Any] = [value]
    elif isinstance(value, (list, tuple, set)):
        items = list(value)
    else:
        return []
    return [str(item).strip() for item in items if str(item).strip()]


@dataclass
class WordToken:
    """一个词。``seq`` 由 ``normalize_segments`` 跨段连续重排，引擎不要自己填。"""

    start_ms: int
    end_ms: int
    text: str
    seq: int = 0
    qa_flags: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        row: dict[str, Any] = {
            "start_ms": self.start_ms,
            "end_ms": self.end_ms,
            "text": self.text,
            "seq": self.seq,
        }
        flags = _flags(self.qa_flags)
        if flags:
            row["qa_flags"] = flags
        return row


@dataclass
class Segment:
    start_ms: int
    end_ms: int
    text: str
    words: list[WordToken] = field(default_factory=list)
    id: str = ""
    qa_flags: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        row: dict[str, Any] = {
            "id": self.id,
            "start_ms": self.start_ms,
            "end_ms": self.end_ms,
            "text": self.text,
            "words": [w.to_dict() for w in self.words],
        }
        flags = _flags(self.qa_flags)
        if flags:
            row["qa_flags"] = flags
        return row


_CONSUMED_KEYS = frozenset(
    {"id", "start_ms", "end_ms", "text", "words", "qa_flags", "start", "end", "seq"}
)


def _as_mapping(item: Any) -> dict[str, Any]:
    if isinstance(item, dict):
        return item
    to_dict = getattr(item, "to_dict", None)
    if callable(to_dict):
        got = to_dict()
        return got if isinstance(got, dict) else {}
    return {}


def normalize_segments(
    segments: Iterable[Any] | None,
    *,
    first_seq: int = 1,
) -> list[dict[str, Any]]:
    """把任意引擎的段列表归一成 ``transcript.json`` 契约。

    做四件事：

    * 剥离 ``\u2581`` 并规范中英混杂空格（``normalize_word_text``）；
    * 时间戳强制非负且 ``end_ms >= start_ms``（段与词都管）；
    * ``seq`` 跨段连续 1-based 重排；
    * ``qa_flags`` 有值才写键——**空列表不写**，这样现有 Whisper 的 JSON
      结构逐字不变（D5.3 要求的"旧项目无此字段完全兼容"反过来也成立）。

    空文本的词会被丢弃；空文本的**段会保留**（``format_srt`` 本来就跳过它，
    在这里删段会让"段数"这个读数跟旧版对不上）。
    """
    out: list[dict[str, Any]] = []
    seq = int(first_seq)
    for index, seg in enumerate(segments or [], start=1):
        item = _as_mapping(seg)
        if not item:
            continue
        start = _clamp_ms(item.get("start_ms", item.get("start")))
        end = max(start, _clamp_ms(item.get("end_ms", item.get("end"))))
        words: list[dict[str, Any]] = []
        for word in item.get("words") or []:
            src = _as_mapping(word)
            if not src:
                continue
            text = normalize_word_text(src.get("text", src.get("word")))
            if not text:
                continue
            wstart = _clamp_ms(src.get("start_ms", src.get("start")))
            wend = max(wstart, _clamp_ms(src.get("end_ms", src.get("end"))))
            token = WordToken(start_ms=wstart, end_ms=wend, text=text, seq=seq)
            token.qa_flags = _flags(src.get("qa_flags"))
            seq += 1
            words.append(token.to_dict())
        row: dict[str, Any] = {
            "id": str(item.get("id") or f"s{index}"),
            "start_ms": start,
            "end_ms": end,
            # 段文本是"整段话"，不是"一个词"：必须 strip 掉两端空白。
            # 拿 normalize_word_text 直接套会把拉丁段的前导空格留下来（
            # "▁Hello▁world" → " Hello world"），下游按空格拼句时多出一个空格。
            "text": normalize_word_text(item.get("text")).strip(),
            "words": words,
        }
        flags = _flags(item.get("qa_flags"))
        if flags:
            row["qa_flags"] = flags
        # 引擎给的额外字段原样透传：归一化不该成为"信息丢失"的同义词。
        for key, value in item.items():
            if key not in row and key not in _CONSUMED_KEYS:
                row[key] = value
        out.append(row)
    return out


# ---------------------------------------------------------------------------
# 引擎契约
# ---------------------------------------------------------------------------


@dataclass
class EngineRuntime:
    """引擎能用的运行期能力，由 worker 显式注入。

    每个字段都是**可调用对象**而不是值：设备探测、线程闸门、音频解码都有副作用
    或需要现读环境，注入函数才能让 worker 侧的 monkeypatch 继续生效（既有用例把
    ``asr_worker.load_audio`` 换成单参 lambda 就是靠这一点）。字段为 ``None``
    表示这次没注入，引擎必须自己降级而不是崩。
    """

    emit: Callable[[dict[str, Any]], None] | None = None
    load_audio: Callable[..., Any] | None = None
    cpu_limit: Callable[[], int] | None = None
    register_cuda_dirs: Callable[[str], None] | None = None
    pick_device: Callable[[str, str], tuple[str, str]] | None = None
    apply_native_thread_env: Callable[[], None] | None = None

    def log(self, message: str) -> None:
        if self.emit is not None:
            self.emit({"event": "log", "message": message})

    def progress(self, value: float, stage: str = "", text: str = "") -> None:
        if self.emit is None:
            return
        payload: dict[str, Any] = {"event": "progress", "progress": round(float(value), 3)}
        if stage:
            payload["stage"] = stage
        if text:
            payload["text"] = text
        self.emit(payload)

    def decode_audio(self, path: str, ffmpeg_dir: str = "") -> Any:
        """解码音频。``ffmpeg_dir`` 为空时**不传该关键字**。

        这不是风格问题：guardrails 那几条把 ``load_audio`` 换成单参 lambda，
        无条件传关键字会把它们打红。
        """
        if self.load_audio is None:
            raise WBError("INTERNAL", "没有注入 load_audio，无法解码音频")
        if ffmpeg_dir:
            return self.load_audio(path, ffmpeg_dir=ffmpeg_dir)
        return self.load_audio(path)


class ASREngine(Protocol):
    """一个引擎要满足的最小契约。

    ``name`` 是注册名，与 ``config.ASR_ENGINES`` 里的取值同源；``transcribe``
    吃 spec、返回 worker 直接能落盘的摘要字典（形状见 ``asr_worker.transcribe``
    的返回值）。引擎只管识别本身：落盘、事件封装、引擎路由都在 worker 侧。
    """

    name: str

    def transcribe(self, spec: dict[str, Any], runtime: EngineRuntime) -> dict[str, Any]: ...


_ENGINES: dict[str, Any] = {}


def register_engine(name: str, engine: Any = None) -> Any:
    """注册引擎。两种用法都支持：直接传类，或当装饰器用。

    重名**覆盖**而不报错：模块重载、测试里装假引擎都靠这条，不然 import 两次
    就炸。真要拦重名，那是测试的事，不是运行期的事。
    """
    key = str(name or "").strip()
    if not key:
        raise WBError("INTERNAL", "引擎注册名不能为空")
    if engine is None:

        def _decorator(target: Any) -> Any:
            _ENGINES[key] = target
            return target

        return _decorator
    _ENGINES[key] = engine
    return engine


def list_engines() -> list[str]:
    """已注册的引擎名，字典序。"""
    return sorted(_ENGINES)


def get_engine(name: str) -> ASREngine:
    """按名字取引擎实例。未知名字抛 ``UNSUPPORTED``，**绝不静默回落 Whisper**。

    静默回落是这一层最该防的事故：用户选了 Qwen3 却跑出 Whisper 的字幕，
    界面上一切正常，只有准确率悄悄掉了——这种错没人会去查。
    """
    key = str(name or "").strip()
    found = _ENGINES.get(key)
    if found is None:
        available = ", ".join(list_engines()) or "（尚未注册任何引擎）"
        raise WBError(
            "UNSUPPORTED",
            f"不支持的语音引擎：{key or '（空）'}",
            f"可用引擎：{available}",
        )
    return found() if isinstance(found, type) else found


def hotword_prompt(hotwords: Any, *, max_chars: int = 200) -> str:
    """把热词拼成一段 prompt。空表返回空串——调用方据此**不传**该关键字。

    归一化（去空、去重、保序、条数与字符上限）的 owner 是
    ``video_workbench.config.normalize_hotwords``；这里只做"拼 + 截断"，因为
    subprocess 侧的引擎不该为拼一句话去 import 整个 config（那会连带拉进
    ``core.task_modes``）。接收字符串是给"直接调引擎"的调用方留的兜底。

    截断按条边界退让：宁可变短，也不要切出半个词——半个词进 ``initial_prompt``
    比不给热词更糟。
    """
    if isinstance(hotwords, str):
        items: list[Any] = re.split(r"[,，;；、\n\r\t]+", hotwords)
    elif isinstance(hotwords, (list, tuple, set)):
        items = list(hotwords)
    else:
        items = []
    seen: set[str] = set()
    ordered: list[str] = []
    for item in items:
        text = str(item or "").strip()
        if not text or text in seen:
            continue
        seen.add(text)
        ordered.append(text)
    if not ordered:
        return ""
    joined = ", ".join(ordered)
    limit = int(max_chars or 0)
    if limit > 0 and len(joined) > limit:
        head, sep, _tail = joined[:limit].rpartition(", ")
        joined = head if (sep and head) else joined[:limit].rstrip(" ,，、")
    return joined
