"""Whisper-tiny 语种识别（LID）+ Silero VAD 门控三点抽样（Phase 4A）。

**为什么是 Whisper-tiny 的 encoder/decoder 而不是 fastText/langid。** 决策档 D4.3 已定：
LID 只在 `engine=="auto"` 且 `language=="auto"` 且本地已下载 ≥2 个引擎时才跑，一年跑不了几次，
为它多带一个运行时（fastText 的 C++ 扩展、langid 的 100 MB 模型）换不来任何用户可见收益。
sherpa-onnx 已经是 Parakeet / Qwen3 的推理腿，Whisper-tiny 的 encoder+decoder 直接复用同一条
`SpokenLanguageIdentification` 通道，零新增依赖、零新增运行时。

**三条硬约束，都是实测出来的，不是风格偏好：**

1. **`compute()` 在极短音频上会直接崩进程，不是抛异常。** 本机实测（sherpa-onnx 2.0.4，
   Windows x64）：采样点 0 / 1 / 2 / 8 / 16 / 40 / 50 / 64 一律 `EXIT=-1073741819`
   （`0xC0000005` 访问冲突，进程当场死，Python 层捕不到），80 / 96 / 100 / 200 / 400 /
   1600 起正常返回。所以 :data:`MIN_SPEECH_SAMPLES`（1600，即 0.1 s）不是"精度参数"，
   是**崩溃闸**——它在调用 `compute()` 之前就把过短的人声挡掉，留 20 倍余量。
   任何改动这个下界的提交都必须重跑那条边界读数。
2. **裸 BGM 会被 LID 判成随便什么语种。** PoC 实测 `zh_bgm.wav` 的 30 s / 150 s 窗口
   不过 VAD 时 raw LID 给的是 `la` / `km`（拉丁语 / 高棉语），正是要跳过的误判；
   过 VAD 之后 `vad_segs=0` ⇒ 无有效票。所以抽样**必须先过 VAD 再送 LID**，
   不能"先 LID 再看人声占比"。
3. **`SpokenLanguageIdentification` 没有 `close()`。** 实测 `dir(lid)` 只有
   `compute` / `create_stream`（`hasattr(lid, "close") is False`）。释放只能靠丢引用 +
   `gc.collect()`，所以推理那段被收进独立栈帧（:func:`_vote`），`finally` 里显式 `del`。

**为什么模块顶层零 `numpy` / `onnxruntime` / `sherpa_onnx` import。** `asr_engines` 包在
`asr_worker` 顶层被 import，也在父进程的 `core/asr_router.py` 里被 import。只要这条链上
有一个可选依赖在模块顶层 import 失败，连只跑 Whisper 的机器都起不来——和
`onnx_utils.py` / `qwen3.py` 同一个口径。

**为什么复用 `onnx_utils._vad_spans` 而不是自己建 VAD。** 它用的是 faster-whisper 随包
内置的那份 `silero_vad_v6.onnx`（MIT），不额外下载 `silero-vad` 组件；而且 VAD 参数
（`min_silence_duration_ms=600` / `min_speech_duration_ms=250` / `speech_pad_ms=200`）
与 Parakeet / Qwen3 的切片腿逐字同源，两处各自调参只会漂移。实测同参数下
`zh_bgm.wav` 的 30 s / 150 s 窗口都给 `vad_segs=0`，与 PoC 结论一致。

**不做 ASCII 路径退让。** `ascii_safe_path` 服务的是 sherpa 读**文本**词表/热词文件
（`Open vocab file failed`），LID 只吃两个 `.onnx` 二进制；Phase 3 已在纯中文
`models_root` 下实测 `from_qwen3_asr` / `InferenceSession` / `Tokenizer.from_file` 全通。
这里复制 100 MB 权重没有收益。
"""

from __future__ import annotations

import gc
import time
import wave
from pathlib import Path
from typing import Any, Callable

from .onnx_utils import SAMPLE_RATE, ensure_sherpa_onnx

#: LID 组件登记名（owner 是 `infra/model_catalog.py` 的 `ModelSpec`，此处只引用）。
LID_COMPONENT_ID = "lid-whisper-tiny"

#: 抽样窗口长度与窗口数。D4.3：前/中/后各 ~10 s **有效人声**。
WINDOW_SECONDS = 10.0
WINDOW_COUNT = 3

#: 有效人声下限（0.1 s / 1600 采样点）。**这是崩溃闸，不是精度参数**，理由见模块 docstring 第 1 条。
MIN_SPEECH_SECONDS = 0.1
MIN_SPEECH_SAMPLES = int(SAMPLE_RATE * MIN_SPEECH_SECONDS)

#: 窗口内人声占比下限。低于它说明这个窗口基本是静音或纯 BGM，投票没有意义。
MIN_SPEECH_RATIO = 0.02

#: LID 会话线程数。LID 只跑 3 个 10 s 窗口，给满 4 线程即可，不必跟随转录线程闸。
DEFAULT_THREADS = 4

#: 中文系语种码。任一票落在里面就按中文路由（粤语用户要的是中文模型，不是欧语模型）。
ZH_LIKE = ("zh", "yue")


def probe_offsets(
    duration_s: Any,
    window_seconds: float = WINDOW_SECONDS,
    count: int = WINDOW_COUNT,
) -> list[tuple[float, float]]:
    """把整段素材切成「前 / 中 / 后」`count` 个等宽区带，各取中心一个窗口。

    取**区带中心**而不是从 0 s 起步：从 0 起步时前三个窗口全挤在开头，片头
    常有 5–10 s 的片头曲/静音，等于把抽样预算浪费在同一段无声区间上。
    区带中心把 `count` 个窗口均匀摊到全片，前后各留半区带余量。

    素材短于一个窗口时直接返回整段（不做插值、不重复同一段去凑票数——
    同一段音频投三票不是"多数票"，是自欺）。
    """
    total = max(0.0, float(duration_s or 0))
    span = max(0.1, float(window_seconds or 0))
    if total <= 0:
        return []
    if total <= span:
        return [(0.0, round(total, 3))]
    bands = max(1, int(count or 1))
    out: list[tuple[float, float]] = []
    for index in range(bands):
        center = total * (2.0 * index + 1.0) / (2.0 * bands)
        start = min(max(0.0, center - span / 2.0), total - span)
        out.append((round(start, 3), round(start + span, 3)))
    return out


def load_wav(path: Any, *, sample_rate: int = SAMPLE_RATE) -> Any:
    """读 16k 单声道 float32 波形。**只吃 wav**——转录链上的音频恒为
    `ffmpeg.extract_audio` 出的 `pcm_s16le / 16 kHz / 单声道`，LID 是它的下游，
    不需要为了"万一"再带一条解码腿。

    非 16k / 多声道 / 8 位 / 32 位仍然处理：那是**防御**，不是承诺。真遇到时
    降级成"能算就算"，而不是让一次语种识别把整条转录带崩。
    """
    import numpy as np

    with wave.open(str(path), "rb") as handle:
        rate = int(handle.getframerate() or 0)
        channels = max(1, int(handle.getnchannels() or 1))
        width = int(handle.getsampwidth() or 0)
        raw = handle.readframes(handle.getnframes())
    if width == 2:
        data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    elif width == 1:
        data = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    elif width == 4:
        data = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
    else:
        raise ValueError(f"不支持的 wav 位宽：{width}")
    if channels > 1 and data.size:
        data = data.reshape(-1, channels).mean(axis=1)
    if rate and rate != int(sample_rate) and data.size:
        # 线性重采样。只为"能算"服务，精度不参与路由决策（3 个 10 s 窗口足够鲁棒）。
        count = int(round(data.size * float(sample_rate) / float(rate)))
        if count <= 0:
            return np.zeros(0, dtype=np.float32)
        idx = np.linspace(0.0, float(data.size) - 1.0, count, dtype=np.float64)
        low = np.floor(idx).astype(np.int64)
        high = np.minimum(low + 1, data.size - 1)
        frac = (idx - low).astype(np.float32)
        data = (data[low] * (1.0 - frac) + data[high] * frac).astype(np.float32)
    return np.ascontiguousarray(data, dtype=np.float32)


def aggregate(codes: Any) -> str:
    """把各窗口的语种票聚成一个结论。空串 = 不确定。

    规则逐字来自决策档 D4.3：

    * **任一票 zh / yue ⇒ `"zh"`**。中英混杂素材里 Whisper-tiny 常在三个窗口给出
      `zh` / `en` / `zh`，按多数票会输给英文——而用户真正要的是中文模型。
      这里刻意用"任一"而不是"多数"。
    * **全部票都是欧洲语 ⇒ 多数票那个具体码**（`en` / `de` / `es` …），
      供路由层判定能否交给 Parakeet。语种表读 `infra/model_catalog._EUROPEAN`
      这一份单一真源，**不抄第二份**。
    * **非欧非中且票面一致 ⇒ 那个码**（日/韩等，路由层据此避开 Parakeet）。
    * 其余（无票、或跨语系分歧）⇒ `""`，由路由层静默回退默认引擎。

    读不到语种表时 `_EUROPEAN` 退化成空元组 ⇒ 欧洲语那支走不到，但"任一票 zh"
    与"票面一致"两支仍然成立：宁可少一条路由理由，也不要因为登记表改名就抛错。
    """
    values = [str(item or "").strip().lower() for item in (codes or [])]
    values = [item for item in values if item]
    if not values:
        return ""
    if any(item in ZH_LIKE for item in values):
        return "zh"
    european = _european_codes()
    if european and all(item in european for item in values):
        return _majority(values)
    unique = list(dict.fromkeys(values))
    return unique[0] if len(unique) == 1 else ""


def _european_codes() -> tuple[str, ...]:
    """`infra/model_catalog._EUROPEAN` 的只读视图；读不到返回空元组。"""
    try:
        from ...infra import model_catalog as catalog_mod
    except Exception:  # noqa: BLE001 —— 登记表读不到不该让语种识别挂掉
        return ()
    # 现取模块属性，不用 ``from ... import _EUROPEAN``：别名在 import 期绑死，
    # 登记表后来加了语种下游也纹丝不动，那正是「单一 owner」退化成「两份值恰好
    # 相等」的形状（asr_router 那边同一个理由，两处必须同源）。
    table = getattr(catalog_mod, "_EUROPEAN", ())
    return tuple(str(item).strip().lower() for item in table if str(item).strip())


def _majority(values: list[str]) -> str:
    """出现次数最多的那个码；并列时取**先出现的**（保序，结果可复现）。"""
    counts: dict[str, int] = {}
    for item in values:
        counts[item] = counts.get(item, 0) + 1
    best = values[0]
    for item in values:
        if counts[item] > counts[best]:
            best = item
    return best


def _model_paths(models_root: Any) -> tuple[str, str] | None:
    """LID 的 encoder / decoder 绝对路径；缺件或登记表读不到返回 `None`。

    文件名**从 spec 的 `required_files` 现推**，不在这里抄第二份
    `tiny-encoder.int8.onnx`：那两个名字是 `infra/model_catalog.py` 的 owner，
    抄一份就多一处漂移点。
    """
    try:
        from ...infra import models as models_mod

        found = models_mod.spec(LID_COMPONENT_ID)
        folder = models_mod.model_dir(models_root, found.name)
    except Exception:  # noqa: BLE001 —— 登记表/路径算不出来就安静降级
        return None
    encoder = ""
    decoder = ""
    for item in found.required_files:
        rel = str(item.relpath or "")
        if not rel.endswith(".onnx"):
            continue
        target = folder.joinpath(*rel.split("/"))
        if "encoder" in rel:
            encoder = str(target)
        elif "decoder" in rel:
            decoder = str(target)
    if not encoder or not decoder:
        return None
    for path in (encoder, decoder):
        if not Path(path).is_file():
            return None
    return encoder, decoder


def _config(sherpa: Any, paths: tuple[str, str], threads: int) -> Any:
    """构造 LID 配置。**只能用关键字实参**——这两个类是 pybind11 内建，
    `inspect.signature` 对它们的 `__init__` 抛 `ValueError: no signature found
    for builtin`（实测），探参只能靠关键字。
    """
    whisper = sherpa.SpokenLanguageIdentificationWhisperConfig(
        encoder=paths[0],
        decoder=paths[1],
    )
    return sherpa.SpokenLanguageIdentificationConfig(
        whisper=whisper,
        num_threads=max(1, int(threads or DEFAULT_THREADS)),
        provider="cpu",
    )


def _vote(
    sherpa: Any,
    paths: tuple[str, str],
    windows: list[tuple[float, Any]],
    *,
    threads: int,
    sample_rate: int,
) -> list[dict[str, Any]]:
    """在独立栈帧里建会话、逐窗口投票，退出时丢引用 + `gc.collect()`。

    **独立栈帧不是洁癖**：`SpokenLanguageIdentification` 没有 `close()`（实测），
    会话对象只能靠引用计数归零释放。把推理留在 `detect_language` 里做，那个栈帧
    要等整个函数返回才退，模型会在内存里多待一段（Qwen3 两段式编排踩过同一族问题）。
    """
    lid = sherpa.SpokenLanguageIdentification(_config(sherpa, paths, threads))
    try:
        votes: list[dict[str, Any]] = []
        for offset_s, speech in windows:
            votes.append(
                {
                    "offset_s": round(float(offset_s), 3),
                    "speech_s": round(float(len(speech)) / float(sample_rate), 3),
                    "language": _compute(lid, speech, sample_rate),
                }
            )
        return votes
    finally:
        del lid
        gc.collect()


def _compute(lid: Any, speech: Any, sample_rate: int) -> str:
    """一个窗口投一票。过短直接返回空串，**绝不调用** `compute()`。

    这里就是那条崩溃闸的落点：`len(speech) < MIN_SPEECH_SAMPLES` 时返回 `""`。
    实测 64 采样点会 `0xC0000005`，1600 采样点（0.1 s）是 20 倍余量。
    """
    try:
        if len(speech) < MIN_SPEECH_SAMPLES:
            return ""
        stream = lid.create_stream()
        stream.accept_waveform(int(sample_rate), speech)
        return str(lid.compute(stream) or "").strip().lower()
    except Exception:  # noqa: BLE001 —— 单窗口失败不该拖垮整次语种识别
        return ""


def _speech_of(audio: Any, *, sample_rate: int) -> Any:
    """VAD 门控后的有效人声。没有语音时返回长度为 0 的数组。

    参数与 Parakeet / Qwen3 的切片腿同源（`onnx_utils._vad_spans` 的默认值），
    两处各自调参只会漂移。
    """
    import numpy as np

    from .onnx_utils import _vad_spans

    spans = _vad_spans(
        audio,
        max_speech_duration_s=WINDOW_SECONDS,
        min_silence_duration_ms=600,
        min_speech_duration_ms=250,
        speech_pad_ms=200,
        sample_rate=int(sample_rate),
    )
    pieces = []
    for start, stop in spans:
        piece = audio[int(start * sample_rate) : int(stop * sample_rate)]
        if len(piece) > 0:
            pieces.append(piece)
    if not pieces:
        return np.zeros(0, dtype=np.float32)
    return np.concatenate(pieces).astype(np.float32)


def detect_language(
    audio_path: Any,
    *,
    models_root: Any,
    log: Callable[[str], None] | None = None,
    sample_rate: int = SAMPLE_RATE,
    window_seconds: float = WINDOW_SECONDS,
    window_count: int = WINDOW_COUNT,
    threads: int = DEFAULT_THREADS,
    decode: Callable[[Any], Any] | None = None,
) -> dict[str, Any]:
    """识别整段素材的主语种。**永不抛异常**，失败时 `language` 为空串。

    返回形状（全部键恒在，调用方不必 `in` 探测）::

        {
            "language": "zh" | "en" | "",   # "" = 不确定，路由层静默回退
            "votes": [{"offset_s": float, "speech_s": float, "language": str}],
            "windows": int,                  # 实际投出有效票的窗口数
            "skipped": int,                  # 被 VAD / 长度闸挡掉的窗口数
            "reason": str,                   # 空串 = 正常；否则是降级原因码
            "elapsed_s": float,
        }

    **为什么永不抛。** 它站在 `auto` 路由的关键路径上：LID 只是"猜得更准一点"的
    优化，猜不出来必须能安静退回默认引擎。抛出去的话，一台本来能转录的机器会因为
    一个可选的 100 MB 组件变成"点了转录就报错"——这是决策档 D4.2 明令禁止的形状。
    """
    started = time.time()
    result: dict[str, Any] = {
        "language": "",
        "votes": [],
        "windows": 0,
        "skipped": 0,
        "reason": "",
        "elapsed_s": 0.0,
    }

    def _say(message: str) -> None:
        if log is None:
            return
        try:
            log(message)
        except Exception:  # noqa: BLE001 —— 日志通道坏了不该影响识别
            pass

    try:
        audio = decode(audio_path) if decode is not None else load_wav(audio_path)
    except Exception as exc:  # noqa: BLE001
        result["reason"] = "decode_failed"
        result["elapsed_s"] = round(time.time() - started, 3)
        _say(f"语种识别跳过：音频读不出来（{exc}）")
        return result

    try:
        total = int(len(audio))
    except Exception:  # noqa: BLE001
        total = 0
    if total < MIN_SPEECH_SAMPLES:
        result["reason"] = "audio_too_short"
        result["elapsed_s"] = round(time.time() - started, 3)
        return result

    duration_s = float(total) / float(sample_rate)
    offsets = probe_offsets(duration_s, float(window_seconds), int(window_count))
    gated: list[tuple[float, Any]] = []
    for start, stop in offsets:
        clip = audio[int(start * sample_rate) : int(stop * sample_rate)]
        if len(clip) <= 0:
            result["skipped"] += 1
            continue
        try:
            speech = _speech_of(clip, sample_rate=int(sample_rate))
        except Exception:  # noqa: BLE001 —— VAD 不可用（没装 faster-whisper 等）
            result["reason"] = "vad_unavailable"
            result["skipped"] += 1
            continue
        ratio = float(len(speech)) / float(len(clip))
        if len(speech) < MIN_SPEECH_SAMPLES or ratio < MIN_SPEECH_RATIO:
            result["skipped"] += 1
            continue
        gated.append((start, speech))

    if not gated:
        # 纯 BGM / 全静音素材走到这里。PoC 实测 raw LID 在这种窗口上会给出
        # `la` / `km` 这类噪声答案——跳过它们是这个功能存在的主要理由。
        if not result["reason"]:
            result["reason"] = "no_speech"
        result["elapsed_s"] = round(time.time() - started, 3)
        _say(f"语种识别跳过：{len(offsets)} 个抽样窗口里没有有效人声")
        return result

    paths = _model_paths(models_root)
    if paths is None:
        result["reason"] = "model_missing"
        result["elapsed_s"] = round(time.time() - started, 3)
        _say("语种识别跳过：LID 模型没下载或不完整")
        return result

    try:
        sherpa = ensure_sherpa_onnx()
    except Exception as exc:  # noqa: BLE001
        result["reason"] = "runtime_unavailable"
        result["elapsed_s"] = round(time.time() - started, 3)
        _say(f"语种识别跳过：sherpa-onnx 起不来（{exc}）")
        return result

    try:
        votes = _vote(sherpa, paths, gated, threads=threads, sample_rate=int(sample_rate))
    except Exception as exc:  # noqa: BLE001
        result["reason"] = "inference_failed"
        result["elapsed_s"] = round(time.time() - started, 3)
        _say(f"语种识别失败，按默认引擎继续（{exc}）")
        return result

    result["votes"] = votes
    result["windows"] = len(votes)
    result["language"] = aggregate([item.get("language") for item in votes])
    result["elapsed_s"] = round(time.time() - started, 3)
    if result["language"]:
        detail = " / ".join(f"{item['offset_s']:.0f}s→{item['language'] or '?'}" for item in votes)
        _say(f"语种识别：{result['language']}（{detail}，{result['elapsed_s']:.2f}s）")
    else:
        _say(f"语种识别无确定结论（{len(votes)} 票分歧），按默认引擎继续")
    return result
