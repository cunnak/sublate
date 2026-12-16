"""Parakeet-TDT 引擎（Phase 2，sherpa-onnx 纯 CPU 腿）。

**为什么是 Parakeet + sherpa-onnx。** 决策档 D2.1 / D7.5：全纯 ONNX 生态、零 PyTorch、
零 CUDA 运行时。Parakeet-TDT-0.6B-v3 INT8 在纯 CPU 上实测 RTF 0.042–0.072
（10 分钟素材 28–42 秒跑完），比 Whisper 在同机 CPU 上快一个数量级，而且
**不漏转章节播报**——Whisper 在《傲慢与偏见》样本上丢掉了 3 段真实朗读的 LibriVox
播报（约 90 词），Parakeet 忠实转录（D7.4 第 5 条）。

**这个引擎的四条硬约束，每条都来自一次实测。**

1. **VAD 切段必须 min_silence_duration=0.6 s、单片不超过 20 s。** 0.3 s 时正文 WER
   5.15%，0.6 s 降到 2.49%；而 max_speech_duration 放到 120 s 会触发 transducer
   提前截断（D7.4 硬坑 ③）。切块实现不在本文件，在 onnx_utils.segment_speech_vad。
2. **bpe_vocab 与 hotwords_file 的路径必须纯 ASCII。** 带中文时 sherpa 报
   Open vocab file failed（同一硬坑的后半段）。走 onnx_utils.ascii_safe_path。
3. **热词只有开 modified_beam_search + modeling_unit=bpe 才生效。**
   greedy_search 下 hotwords_file 被忽略；空热词时**不要**开 beam search——
   它只会更慢，命中一点不变。
4. **_sherpa_onnx.pyd 必须先 import onnxruntime 再 import**，否则 Windows ML 的
   1.17.1 会抢注 onnxruntime.dll 导致 0xC0000005。顺序封装在
   onnx_utils.ensure_sherpa_onnx()，本文件不直接 import sherpa_onnx。

**本文件只管「把原生输出摊成 dict」。** seq 连续编号、时间戳钳制、SentencePiece
边界标记剥离、空格规范全部由 normalize_segments 统一做（D5.3）——引擎自己再排一遍
就是第二份真源。
"""

from __future__ import annotations

import shutil
import tempfile
import time
from pathlib import Path
from typing import Any

from .base import SP_MARKER, EngineRuntime, normalize_word_text, register_engine
from .onnx_utils import MAX_SPEECH_SECONDS, SAMPLE_RATE, ascii_safe_path, ensure_sherpa_onnx
from .onnx_utils import segment_speech_vad as _segment_speech_vad
from .whisper import _thread_limit

#: 段的时间跨度上限。12 s 是 PoC 定下来的：再长 subtitle_split 会把它当长段拆，
#: 而拆完的边界不如识别器自己按词边界分组自然。
SEGMENT_MAX_SPAN_MS = 12_000

#: 段的字符上限。中英共用 80，与 PoC 一致。
SEGMENT_MAX_CHARS = 80

#: 热词 beam search 的加分。PoC 实测 2.0 时 LibriVox 命中 0 变 2、误拼 1 变 0。
HOTWORDS_SCORE = 2.0

#: 引擎标识。与 config.ASR_ENGINES / infra/model_catalog.ENGINE_PARAKEET 同源。
ENGINE_NAME = "parakeet"

#: 没注入线程闸门时的默认线程数。sherpa 的默认是 1，实测 4 线程 RTF 明显更好，
#: 而 cpu_threads() 的闸门（min(4, max(2, cpu//3))）本来就落在 2 到 4 之间。
DEFAULT_THREADS = 4

#: 进度节流。方案书 §5.4：太密会把 RPC 通道刷满。
PROGRESS_MIN_INTERVAL_S = 2.0


def _ms(seconds: Any) -> int:
    """秒转整数毫秒，坏值按 0（与 base._clamp_ms 同口径）。"""
    try:
        return max(0, int(round(float(seconds or 0) * 1000)))
    except (TypeError, ValueError):
        return 0


def _supported_languages(model_name: str) -> list[str]:
    """从模型登记表读这个模型支持的语种，读不到返回空表（等于不拦）。

    **不抄第二份语种表**：_EUROPEAN 的 owner 是 infra/model_catalog.py，
    抄到这里就变成两处各自漂移。读不到时返回空表，语种提示降级为不提示——
    宁可少一句提醒，也不要因为登记表改名就误报「这个语种不支持」。
    """
    name = str(model_name or "").strip()
    if not name:
        return []
    try:
        from ...infra import models as models_mod

        caps = models_mod.spec(name).capabilities or {}
    except Exception:  # noqa: BLE001 —— 登记表读不到不该让转录挂掉
        return []
    raw = caps.get("supported_languages") or []
    return [str(item).strip().lower() for item in raw if str(item).strip()]


def words_from_subword_tokens(
    tokens: Any,
    timestamps: Any,
    durations: Any,
    offset_s: float = 0.0,
) -> list[dict[str, Any]]:
    """把 SentencePiece 子词片段合成「词」。

    Parakeet 出的是**子词**：`▁Hel` + `lo` + `▁world`。词边界只有一个信号——
    片段是否以 SentencePiece 的边界标记（或空格）开头。开新词就收上一个，否则拼到
    当前词并把 end 延展过去。标点片段不带边界标记，所以天然归附到前一个词上，
    这正是要的。

    offset_s 是这一片音频在整段素材里的起点：片内时间必须叠加它，否则拼回全局
    时间轴时后面每一段都前移。

    end 用 ts + max(0.02, duration)：sherpa 偶尔给 0 时长，直接拿 ts 当 end
    会产生零长度词，subtitles.qc() 把它记成负时长（PoC 在 Whisper 上见过 68 个）。
    """
    toks = [str(item or "") for item in (tokens or [])]
    stamps = [float(item or 0) for item in (timestamps or [])]
    durs = [float(item or 0) for item in (durations or [])]
    words: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    for index, token in enumerate(toks):
        start = stamps[index] if index < len(stamps) else 0.0
        duration = durs[index] if index < len(durs) else 0.0
        end = start + max(0.02, duration)
        lead = token.startswith(SP_MARKER) or token.startswith(" ")
        if lead:
            if current is not None:
                words.append(current)
            current = {"text": token, "start_s": start, "end_s": end}
            continue
        if current is None:
            current = {"text": token, "start_s": start, "end_s": end}
            continue
        current["text"] = str(current["text"]) + token
        current["end_s"] = end
    if current is not None:
        words.append(current)

    flat: list[dict[str, Any]] = []
    for item in words:
        text = normalize_word_text(item["text"])
        if not text:
            # 空词进 words[] 会让 subtitle_split 的 SequenceMatcher 对齐退化。
            continue
        flat.append(
            {
                "start_ms": _ms(float(item["start_s"]) + float(offset_s)),
                "end_ms": _ms(float(item["end_s"]) + float(offset_s)),
                "text": text,
            }
        )
    # 单调、非负、不重叠：识别器给的相邻片段偶有 10 到 20 ms 交叠，那种交叠在
    # subtitles.qc() 里算 overlap error。片内钳制交给 clamp_words，跨片再由
    # _decode 带上一片的 end_ms 续钳——两处共用一个 owner。
    return clamp_words(flat)


def clamp_words(words: Any, *, floor_ms: int = 0) -> list[dict[str, Any]]:
    """把词列表钳成「非负、单调、不重叠」，返回新列表（不改入参）。

    ``floor_ms`` 是**上一片最后一个词的 end_ms**。片内单调不够：第 k 片末词会被
    ``max(0.02, duration)`` 推延，相邻 Silero 段又常被 ``speech_pad_ms=200`` 顶到
    边界，于是它的 end_ms 会越过第 k+1 片的 ``offset_s``——拼接后就是
    ``words[i+1].start_ms < words[i].end_ms``，``subtitles.qc()`` 把它记成 overlap
    error（界面上是红点，用户以为字幕坏了）。跨片拼接必须带这个 floor。
    """
    out: list[dict[str, Any]] = []
    last_end = max(0, int(floor_ms or 0))
    for item in words or []:
        try:
            start_ms = int(item["start_ms"])
            end_ms = int(item["end_ms"])
        except (KeyError, TypeError, ValueError):
            continue
        start_ms = max(0, start_ms)
        if start_ms < last_end:
            start_ms = last_end
        if end_ms <= start_ms:
            end_ms = start_ms + 1
        last_end = end_ms
        row = dict(item)
        row["start_ms"] = start_ms
        row["end_ms"] = end_ms
        out.append(row)
    return out


def segment_text(words: list[dict[str, Any]]) -> str:
    """把一组词拼成段文本。

    normalize_word_text 已经给拉丁词留了前导空格，所以直接相连即可；含 CJK 时
    再折一遍空白（中文词之间插空格是纯脏数据，下游按字数切分时还会被算进长度）。
    段文本不走 normalize_word_text——那个函数服务的是「一个词」，拿它套整段会把
    拉丁段的前导空格留下来。
    """
    joined = "".join(str(item["text"]) for item in words)
    return " ".join(joined.split())


def segments_from_words(words: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """按跨度与字数把词分组成段。

    两个上限同时生效：跨度超过 12 s 或拼起来超过 80 字符就断段。**加词之前**判断，
    这样不会出现「先超限再补救」那种把最后一个词硬塞进上一段的形状。
    """
    groups: list[list[dict[str, Any]]] = []
    current: list[dict[str, Any]] = []
    for word in words:
        if current:
            span = int(word["end_ms"]) - int(current[0]["start_ms"])
            text = segment_text([*current, word])
            if span > SEGMENT_MAX_SPAN_MS or len(text) > SEGMENT_MAX_CHARS:
                groups.append(current)
                current = [word]
                continue
        current.append(word)
    if current:
        groups.append(current)

    out: list[dict[str, Any]] = []
    last_end = 0
    for index, group in enumerate(groups, start=1):
        start_ms = int(group[0]["start_ms"])
        end_ms = max(int(item["end_ms"]) for item in group)
        # 相对**上一段的 end** 钳，不是相对上一段的 start：只判 last_start 时
        # 后一段可以整段落在前一段的时间窗里（start 大于上一段 start、却小于它的
        # end），subtitles.qc() 那条 overlap 判的是 gap = start - prev.end，
        # 于是它会报红。分组的输入是 clamp_words 过的词，本来不该出现这种形状，
        # 但段这一层是导出前的最后一道，必须自己站得住。
        if start_ms < last_end:
            start_ms = last_end
        if end_ms <= start_ms:
            end_ms = start_ms + 1
        last_end = end_ms
        out.append(
            {
                "id": f"s{index}",
                "start_ms": start_ms,
                "end_ms": end_ms,
                "text": segment_text(group),
                # 段内词跟着段的时间窗一起收：段被前推时，词还留在原位会让
                # 「段.start_ms <= 首词.start_ms」这条常识在下游（字幕导出按词
                # 对齐）变成假话。
                "words": clamp_words(group, floor_ms=start_ms),
            }
        )
    return out


def write_hotwords_file(hotwords: Any, folder: Path) -> str:
    """把热词写成 sherpa 认的一行一词文件，返回绝对路径。空表返回空串。

    sherpa 的 hotwords_file 是**纯文本、每行一条**，不是逗号串。写成逗号串时它
    会把整行当一个词，于是热词一条也命中不了，而日志里什么都不报——这种失败最难查。
    """
    items = [str(item or "").strip() for item in (hotwords or [])]
    items = [item for item in items if item]
    if not items:
        return ""
    target = folder / "hotwords.txt"
    target.parent.mkdir(parents=True, exist_ok=True)
    # newline="\n" 不能省：Windows 上默认会把 \n 翻成 \r\n，而 sherpa 是 C++ 读文件、
    # 按 \n 切行，行尾多出来的 \r 会粘进热词里——一条也命中不了，日志里什么都不报。
    target.write_text("\n".join(items) + "\n", encoding="utf-8", newline="\n")
    return str(target)


class ParakeetEngine:
    """sherpa-onnx 上的 Parakeet-TDT-0.6B-v3，纯 CPU。"""

    name = ENGINE_NAME

    def transcribe(self, spec: dict[str, Any], runtime: EngineRuntime) -> dict[str, Any]:
        """识别入口。异常交给 worker 的 main() 转成 error 事件。"""
        if runtime.apply_native_thread_env is not None:
            runtime.apply_native_thread_env()
        sherpa = ensure_sherpa_onnx()

        audio_path = str(spec["audio"])
        model_path = Path(str(spec["model_path"]))
        language = str(spec.get("language") or "").strip()
        if language.lower() in ("auto", ""):
            language = ""
        supported = _supported_languages(str(spec.get("model") or ""))
        if language and supported and language.lower() not in supported:
            # **不私自切 Whisper。** 静默换引擎会让用户以为 Parakeet 的中文能用，
            # 而实际跑出的是 Whisper 的字幕——准确率悄悄变了，没人会去查（D5.1）。
            runtime.log(
                f"Parakeet 只支持英文与欧洲语言，当前语种 {language} 不在支持列表里；"
                "结果可能不可用，建议改用 Whisper 或 Qwen3"
            )
        vad = bool(spec.get("vad", True))
        duration_ms = int(spec.get("duration_ms") or 0)
        threads = _thread_limit(runtime) or DEFAULT_THREADS

        runtime.progress(0.02, "解码音频")
        audio = runtime.decode_audio(audio_path, str(spec.get("ffmpeg_dir") or ""))
        if not duration_ms:
            duration_ms = _ms(len(audio) / float(SAMPLE_RATE))
        runtime.log(f"音频已载入内存 {len(audio) / float(SAMPLE_RATE):.1f}s")

        notes: list[str] = []
        started = time.time()
        hotwords = [item for item in (spec.get("hotwords") or []) if str(item or "").strip()]
        work_dir = Path(tempfile.mkdtemp(prefix="wb-parakeet-"))
        # 落在 work_dir **之外**的 ASCII 副本（`ascii_safe_path` 的最后一步会退到
        # %PUBLIC%）。work_dir 整个 rmtree 清不掉它们，必须单独记账、单独删，
        # 否则中文用户名机器每跑一次就在 %PUBLIC% 里留一份 vocab 副本。
        spilled: list[str] = []
        try:
            recognizer = self._build_recognizer(
                sherpa,
                model_path=model_path,
                threads=threads,
                hotwords=hotwords,
                work_dir=work_dir,
                runtime=runtime,
                notes=notes,
                spilled=spilled,
            )
            slices = self._slice(audio, vad=vad, runtime=runtime, notes=notes)
            words, empty_slices = self._decode(recognizer, slices, runtime=runtime)
            if vad and not words:
                # silero 是「说话」检测器：唱歌、说唱、强背景音乐常被判成非语音。
                # 整段 0 词直接说「没识别到语音」是错的——音乐类素材会永远转不出
                # 东西（Whisper 侧同一条经验，见 whisper.py 的 vad_fallback）。
                runtime.log("VAD 判断整段没有语音，关闭 VAD 重跑一次")
                notes.append("vad_fallback")
                slices = self._slice(audio, vad=False, runtime=runtime, notes=notes)
                words, empty_slices = self._decode(recognizer, slices, runtime=runtime)
        finally:
            shutil.rmtree(work_dir, ignore_errors=True)
            for leftover in spilled:
                try:
                    Path(leftover).unlink(missing_ok=True)
                except OSError:
                    # 删不掉也不能把一次成功的转录变成失败：这是清理腿，不是主腿。
                    runtime.log(f"临时副本没删掉：{leftover}")

        segments = segments_from_words(words)
        elapsed = round(time.time() - started, 1)
        if empty_slices:
            runtime.log(f"{empty_slices} 个切片没有识别出词")
        if not segments:
            runtime.progress(1.0, "未识别到语音")
            return {
                "segments": [],
                "language": language,
                "language_probability": 0.0,
                "duration_ms": duration_ms,
                "elapsed_s": elapsed,
                "device": "cpu",
                "compute_type": "int8",
                "notes": notes,
            }
        runtime.progress(1.0, f"转录完成 {len(segments)} 段")
        return {
            "segments": segments,
            "language": language,
            # Parakeet 不做语种识别（LID 是另一条腿，Phase 3 才有）。给 0.0 而不是
            # 编一个 0.99：下游若拿它做置信度展示，编出来的数会骗人。
            "language_probability": 0.0,
            "duration_ms": duration_ms,
            "elapsed_s": elapsed,
            "device": "cpu",
            "compute_type": "int8",
            "notes": notes,
        }

    # ------------------------------------------------------------------ 内部

    def _build_recognizer(
        self,
        sherpa: Any,
        *,
        model_path: Path,
        threads: int,
        hotwords: list[Any],
        work_dir: Path,
        runtime: EngineRuntime,
        notes: list[str],
        spilled: list[str] | None = None,
    ) -> Any:
        """构造 OfflineRecognizer。热词腿是否开启只在这里决定。"""
        kwargs: dict[str, Any] = {
            "encoder": str(model_path / "encoder.int8.onnx"),
            "decoder": str(model_path / "decoder.int8.onnx"),
            "joiner": str(model_path / "joiner.int8.onnx"),
            "tokens": str(model_path / "tokens.txt"),
            "num_threads": max(1, int(threads)),
            "sample_rate": SAMPLE_RATE,
            # 纯 CPU。这条腿零 CUDA 运行时（D2.1 / D7.1 / D7.5）。
            "provider": "cpu",
            "model_type": "nemo_transducer",
            "decoding_method": "greedy_search",
        }
        if hotwords:
            vocab = model_path / "bpe.vocab"
            if not vocab.is_file():
                # 缺 bpe.vocab 时开 beam search 只会更慢、命中一点不变。
                runtime.log("模型目录缺 bpe.vocab，热词不可用，退回 greedy_search")
                notes.append("hotwords_unavailable")
            else:
                hotword_file = write_hotwords_file(hotwords, work_dir / "hw")
                kwargs.update(
                    {
                        # 两条路径都要 ASCII：带中文时 sherpa 报 Open vocab file failed，
                        # 而用户的 models_root 常带中文（D7.4 硬坑 ③）。
                        "bpe_vocab": ascii_safe_path(
                            vocab, tmp_dir=work_dir / "vocab", created=spilled
                        ),
                        "hotwords_file": ascii_safe_path(
                            hotword_file,
                            tmp_dir=work_dir / "hw-ascii",
                            name="hotwords.txt",
                            created=spilled,
                        ),
                        "hotwords_score": HOTWORDS_SCORE,
                        "modeling_unit": "bpe",
                        "decoding_method": "modified_beam_search",
                    }
                )
                runtime.log(f"热词已启用 {len(hotwords)} 条（modified_beam_search）")
        runtime.log(f"加载模型 num_threads={kwargs['num_threads']}")
        return sherpa.OfflineRecognizer.from_transducer(**kwargs)

    def _slice(
        self,
        audio: Any,
        *,
        vad: bool,
        runtime: EngineRuntime,
        notes: list[str],
    ) -> list[tuple[float, Any]]:
        """切块。VAD 不可用时退回定长切块，而不是让整条转录失败。"""
        runtime.progress(0.05, "语音切分")
        try:
            return _segment_speech_vad(
                audio,
                vad=vad,
                max_speech_duration_s=MAX_SPEECH_SECONDS,
                sample_rate=SAMPLE_RATE,
            )
        except Exception as exc:  # noqa: BLE001 —— VAD 是优化，不是前提
            if not vad:
                raise
            runtime.log(f"VAD 不可用（{type(exc).__name__}: {exc}），改用定长切块")
            notes.append("vad_unavailable")
            return _segment_speech_vad(
                audio,
                vad=False,
                max_speech_duration_s=MAX_SPEECH_SECONDS,
                sample_rate=SAMPLE_RATE,
            )

    def _decode(
        self,
        recognizer: Any,
        slices: list[tuple[float, Any]],
        *,
        runtime: EngineRuntime,
    ) -> tuple[list[dict[str, Any]], int]:
        """逐片识别，返回（全部词, 空片数）。"""
        words: list[dict[str, Any]] = []
        empty = 0
        total = max(1, len(slices))
        last = 0.0
        # 跨片的地板：第 k 片末词的 end_ms 会被 max(0.02, duration) 推延，相邻
        # Silero 段又被 speech_pad_ms 顶到边界，于是它可能越过第 k+1 片的
        # offset_s。片内单调挡不住这种「上一片拖进下一片」——必须在拼接处续钳，
        # 否则 subtitles.qc() 直接报 overlap。
        cursor_ms = 0
        for index, (offset_s, samples) in enumerate(slices, start=1):
            stream = recognizer.create_stream()
            stream.accept_waveform(SAMPLE_RATE, samples)
            recognizer.decode_stream(stream)
            result = stream.result
            tokens = list(getattr(result, "tokens", None) or [])
            stamps = list(getattr(result, "timestamps", None) or [])
            durs = list(getattr(result, "durations", None) or [])
            got = words_from_subword_tokens(tokens, stamps, durs, offset_s=offset_s)
            if got:
                got = clamp_words(got, floor_ms=cursor_ms)
                cursor_ms = int(got[-1]["end_ms"])
            else:
                empty += 1
            words.extend(got)
            now = time.time()
            if now - last >= PROGRESS_MIN_INTERVAL_S:
                last = now
                runtime.progress(
                    round(0.05 + (index / total) * 0.9, 3),
                    f"转录中 {index}/{total} 片",
                    str(getattr(result, "text", "") or "").strip()[:80],
                )
        return words, empty


register_engine(ENGINE_NAME, ParakeetEngine)
