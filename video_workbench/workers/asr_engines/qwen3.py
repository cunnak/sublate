"""Qwen3-ASR 引擎（Phase 3，sherpa-onnx 纯 CPU + 伴生 ONNX ForcedAligner 两段式编排）。

**为什么是 Qwen3-ASR + 伴生 ForcedAligner（D1 / D7.1 / D7.5）。**
中文、粤语、中英混杂与带 BGM 场景下，Qwen3-ASR 1.7B / 0.6B（纯 CPU ONNX）精度与稳定性
显著优于 faster-whisper，且零 PyTorch、零 TCP 端口、零额外运行时。因为 Qwen3 自身不输出
词级时间戳，由同目录生态的纯 ONNX ``Qwen3-ForcedAligner-0.6B`` 补齐词级时间轴。

**本模块必须死守的四条硬约束（来自 Phase 0 实测）：**

1. **``from_qwen3_asr`` 硬参数与热词路径（D7.4 硬坑 ②）**：显式传 ``max_total_len=2048``
   （默认 512 会截断音频）、``max_new_tokens=256``、``provider="cpu"``；热词只能通过
   ``OfflineRecognizer.from_qwen3_asr(..., hotwords=...)`` 注入，**严禁**传给
   ``create_stream()``，并执行安全上限 ``<= 20`` 词 / ``<= 100`` 字。
2. **单片严格 ``<= 20 s`` + VAD ``min_silence_duration_ms=300``**：复用
   ``onnx_utils.segment_speech_vad``（不改动其默认 600 以免影响 Parakeet）；Aligner 只喂入
   对应 VAD 语音段切片，严禁传入整段或到文件末尾的音频。
3. **两段式内存编排（D7.5 #3）**：严禁同时常驻 Qwen3-ASR（~2.2 GB）与 ForcedAligner
   （~1.0 GB）两个大 ONNX Session；必须先跑完全部切片 ASR → 在 ``finally`` 中释放 Recognizer
   并 ``gc.collect()`` → 再加载 Aligner 对齐并在 ``finally`` 中 ``close()`` + ``gc.collect()``。
4. **词级对齐与降级闭环（D5.3）**：伴生文件缺失时在推理前直接抛 ``WBError("DEPENDENCY_MISSING")``
   点名 ``qwen3-forced-aligner-0.6b``；文件齐全但会话初始化异常或单切片对齐失败/空结果时，
   按字数线性插值补齐词表并标 ``qa_flags: ["unaligned_words"]``，绝不丢词或整条失败。
"""

from __future__ import annotations

import gc
import re
import time
from pathlib import Path
from typing import Any

from ...app.errors import WBError
from .base import EngineRuntime, register_engine
from .onnx_utils import MAX_SPEECH_SECONDS, SAMPLE_RATE, ensure_sherpa_onnx
from .onnx_utils import segment_speech_vad as _segment_speech_vad
from .qwen3_aligner import (
    ALIGNER_COMPONENT_ID,
    UNALIGNED_FLAG,
    Qwen3ForcedAligner,
    interpolate_words,
    map_aligned_words_to_text,
    validate_aligner_dir,
)
from .whisper import _thread_limit

#: 引擎注册名（与 config.ASR_ENGINES / infra/model_catalog.ENGINE_QWEN3 同源）。
ENGINE_NAME = "qwen3-asr"

#: D7.4 硬坑 ②：from_qwen3_asr 默认 max_total_len=512 会截断音频，必须 >= 2048。
MAX_TOTAL_LEN = 2048
MAX_NEW_TOKENS = 256

#: 决策 #3：Qwen3 专用静音切分阈值 300 ms（不改 onnx_utils 默认 600 以保住 Parakeet）。
QWEN3_MIN_SILENCE_MS = 300

#: D7.2 热词安全上限：<= 20 词且 <= 100 字，避免挤占 max_total_len 截断音频。
HOTWORDS_MAX_ITEMS = 20
HOTWORDS_MAX_CHARS = 100

#: 决策 #1：单片超过 12 s 或 80 字时优先按标点断段。
SEGMENT_MAX_SPAN_MS = 12_000
SEGMENT_MAX_CHARS = 80

#: 1.7B 模型的外部权重文件（严禁改名，须与 decoder.int8.onnx 同目录）。
MODEL_17B_NAME = "qwen3-asr-1.7b"
MODEL_17B_EXTERNAL_DATA = "decoder.q8a4g4.onnx.data"

DEFAULT_THREADS = 4
PROGRESS_MIN_INTERVAL_S = 2.0

_STRONG_PUNCT = frozenset("。！？；!?;")
_WEAK_PUNCT = frozenset("，,、：:")
_CLOSING_WRAP = frozenset("”’）》】」』)\"'")


def _ms(seconds: Any) -> int:
    try:
        return max(0, int(round(float(seconds or 0) * 1000)))
    except (TypeError, ValueError):
        return 0


def format_qwen3_hotwords(hotwords: Any) -> tuple[str, int]:
    """把热词规整为 Qwen3 消费的逗号串，并执行安全上限（<=20 词 / <=100 字）。"""
    if isinstance(hotwords, str):
        raw_items: list[Any] = re.split(r"[,，;；、\n\r\t]+", hotwords)
    elif isinstance(hotwords, (list, tuple, set)):
        raw_items = list(hotwords)
    else:
        raw_items = []

    seen: set[str] = set()
    kept: list[str] = []
    used = 0
    for item in raw_items:
        text = str(item or "").strip()
        if not text or text in seen:
            continue
        if len(kept) >= HOTWORDS_MAX_ITEMS:
            break
        extra = len(text) + (1 if kept else 0)
        if used + extra > HOTWORDS_MAX_CHARS:
            break
        seen.add(text)
        kept.append(text)
        used += extra
    return ",".join(kept), len(kept)


def validate_model_dir(model_path: Path, model_name: str = "") -> None:
    """校验 Qwen3-ASR 主模型必需文件（1.7B 额外校验外部权重 ``decoder.q8a4g4.onnx.data``）。"""
    required = [
        "conv_frontend.onnx",
        "encoder.int8.onnx",
        "decoder.int8.onnx",
        "tokenizer/vocab.json",
        "tokenizer/merges.txt",
        "tokenizer/tokenizer_config.json",
    ]
    if str(model_name or "").strip().lower() == MODEL_17B_NAME:
        required.append(MODEL_17B_EXTERNAL_DATA)

    missing: list[str] = []
    for rel in required:
        target = model_path.joinpath(*rel.split("/"))
        try:
            if not target.is_file() or target.stat().st_size <= 0:
                missing.append(rel)
        except OSError:
            missing.append(rel)
    if missing:
        label = model_name or model_path.name
        raise WBError(
            "DEPENDENCY_MISSING",
            f"缺少 Qwen3 模型文件：{label}",
            f"缺：{', '.join(missing)}（目录：{model_path}）",
        )


def clamp_words(words: Any, *, floor_ms: int = 0) -> list[dict[str, Any]]:
    """把词列表钳成非负、单调、不重叠的新列表，保留 ``qa_flags`` 等附加字段。"""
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


def _punct_rank(word_text: str) -> int:
    """词尾标点断点优先级：2=强标点（。！？；），1=弱标点（，、：），0=无标点。"""
    stripped = str(word_text or "").rstrip()
    while stripped and stripped[-1] in _CLOSING_WRAP:
        stripped = stripped[:-1]
    if not stripped:
        return 0
    tail = stripped[-1]
    if tail in _STRONG_PUNCT:
        return 2
    if tail in _WEAK_PUNCT:
        return 1
    return 0


def _prepare_group_words(group: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """整理一段内词的边界空格：首词去前导空白，跨片拼接的相邻拉丁词补空格。"""
    prepared: list[dict[str, Any]] = []
    for idx, item in enumerate(group):
        row = dict(item)
        text = str(row.get("text") or "")
        if idx == 0:
            text = text.lstrip(" ")
        elif prepared and text and not text.startswith(" "):
            prev_text = str(prepared[-1].get("text") or "")
            if (
                prev_text
                and prev_text[-1].isascii()
                and (prev_text[-1].isalnum() or prev_text[-1] in ",.!?;:'\")")
                and text[0].isascii()
                and (text[0].isalnum() or text[0] in "\"'(")
            ):
                text = " " + text
        row["text"] = text
        prepared.append(row)
    return prepared


def _group_text(group: list[dict[str, Any]]) -> str:
    return "".join(str(item.get("text") or "") for item in _prepare_group_words(group)).strip()


def _pick_punct_break(current: list[dict[str, Any]]) -> int:
    """在 ``current`` 尾部回溯寻找最佳标点切点，返回前段长度（1..len(current)）。"""
    if len(current) <= 1 or _punct_rank(str(current[-1].get("text") or "")) > 0:
        return len(current)
    floor = max(1, len(current) // 4)
    for want_rank in (2, 1):
        for idx in range(len(current) - 2, floor - 1, -1):
            if _punct_rank(str(current[idx].get("text") or "")) >= want_rank:
                return idx + 1
    return len(current)


def _exceeds_limits(group: list[dict[str, Any]]) -> bool:
    if len(group) <= 1:
        return False
    span = int(group[-1]["end_ms"]) - int(group[0]["start_ms"])
    if span > SEGMENT_MAX_SPAN_MS:
        return True
    return len(_group_text(group)) > SEGMENT_MAX_CHARS


def segments_from_words(words: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """按 12 s / 80 字双上限分组，超限时优先在标点处断段并传播 ``qa_flags``。

    段内首词去掉前导空格、段文本直接由段内词拼接生成，保证 ``"".join(w["text"]) == seg["text"]``，
    使下游 ``subtitle_split._build_units_for_segment`` 直接命中精确对齐路径。
    """
    groups: list[list[dict[str, Any]]] = []
    current: list[dict[str, Any]] = []
    for word in words:
        if current and _exceeds_limits([*current, word]):
            cut = _pick_punct_break(current)
            groups.append(current[:cut])
            current = [*current[cut:], word]
            # 若回溯切点后剩余部分加上新词依然超限，再就近切一刀避免死循环或超标段。
            while len(current) > 1 and _exceeds_limits(current):
                groups.append(current[:-1])
                current = [current[-1]]
            continue
        current.append(word)
    if current:
        groups.append(current)

    out: list[dict[str, Any]] = []
    last_end = 0
    for index, group in enumerate(groups, start=1):
        prepared = _prepare_group_words(group)
        start_ms = int(prepared[0]["start_ms"])
        if start_ms < last_end:
            start_ms = last_end
        clamped = clamp_words(prepared, floor_ms=start_ms)
        if not clamped:
            continue
        end_ms = max(start_ms + 1, max(int(w["end_ms"]) for w in clamped))
        last_end = end_ms
        text = "".join(str(w["text"]) for w in clamped).strip()

        has_unaligned = any(
            UNALIGNED_FLAG in (w.get("qa_flags") or ())
            for w in clamped
            if isinstance(w.get("qa_flags"), (list, tuple, set))
        )
        row: dict[str, Any] = {
            "id": f"s{index}",
            "start_ms": start_ms,
            "end_ms": end_ms,
            "text": text,
            "words": clamped,
        }
        if has_unaligned:
            row["qa_flags"] = [UNALIGNED_FLAG]
        out.append(row)
    return out


class Qwen3ASREngine:
    """sherpa-onnx Qwen3-ASR（1.7B / 0.6B）+ 伴生 ONNX ForcedAligner，两段式内存编排。"""

    name = ENGINE_NAME

    def transcribe(self, spec: dict[str, Any], runtime: EngineRuntime) -> dict[str, Any]:
        if runtime.apply_native_thread_env is not None:
            runtime.apply_native_thread_env()
        sherpa = ensure_sherpa_onnx()

        audio_path = str(spec["audio"])
        model_path = Path(str(spec["model_path"]))
        model_name = str(spec.get("model") or "").strip()
        language = str(spec.get("language") or "").strip()
        if language.lower() in ("auto", ""):
            language = ""
        vad = bool(spec.get("vad", True))
        want_words = bool(spec.get("word_timestamps", True))
        duration_ms = int(spec.get("duration_ms") or 0)
        threads = _thread_limit(runtime) or DEFAULT_THREADS

        validate_model_dir(model_path, model_name)
        aligner_dir: Path | None = None
        if want_words:
            companions = spec.get("companions")
            raw_aligner = (
                companions.get(ALIGNER_COMPONENT_ID) if isinstance(companions, dict) else ""
            )
            aligner_dir = validate_aligner_dir(raw_aligner)

        runtime.progress(0.02, "解码音频")
        audio = runtime.decode_audio(audio_path, str(spec.get("ffmpeg_dir") or ""))
        if not duration_ms:
            duration_ms = _ms(len(audio) / float(SAMPLE_RATE))
        runtime.log(f"音频已载入内存 {len(audio) / float(SAMPLE_RATE):.1f}s")

        compute_type = (
            "q8"
            if (
                model_name.lower() == MODEL_17B_NAME
                or (model_path / MODEL_17B_EXTERNAL_DATA).is_file()
            )
            else "int8"
        )
        notes: list[str] = []
        started = time.time()
        hotwords_str, hotword_count = format_qwen3_hotwords(spec.get("hotwords"))
        if hotword_count:
            runtime.log(f"热词已启用 {hotword_count} 条（Qwen3 prompt 注入）")

        slices = self._slice(audio, vad=vad, runtime=runtime, notes=notes)

        # Stage 1：完成全部切片 ASR 推理，并在函数退出前显式释放 Recognizer + gc.collect()。
        decoded, empty_slices = self._run_asr_stage(
            sherpa,
            model_path=model_path,
            threads=threads,
            hotwords_str=hotwords_str,
            audio=audio,
            slices=slices,
            vad=vad,
            runtime=runtime,
            notes=notes,
        )

        if empty_slices:
            runtime.log(f"{empty_slices} 个切片没有识别出文本")

        if not decoded:
            elapsed = round(time.time() - started, 1)
            runtime.progress(1.0, "未识别到语音")
            return {
                "segments": [],
                "language": language,
                "language_probability": 0.0,
                "duration_ms": duration_ms,
                "elapsed_s": elapsed,
                "device": "cpu",
                "compute_type": compute_type,
                "notes": notes,
            }

        # Stage 2：ASR 已释放后再加载 Aligner 对齐（或 word_timestamps=False 时直接插值）。
        if not want_words:
            runtime.log("word_timestamps=False，跳过 ForcedAligner，按字数线性插值词级时间轴")
            words = self._interpolate_all(decoded)
        else:
            assert aligner_dir is not None
            words = self._run_align_stage(
                decoded,
                aligner_dir=aligner_dir,
                threads=threads,
                runtime=runtime,
                notes=notes,
            )

        segments = segments_from_words(words)
        elapsed = round(time.time() - started, 1)
        if not segments:
            runtime.progress(1.0, "未识别到语音")
            return {
                "segments": [],
                "language": language,
                "language_probability": 0.0,
                "duration_ms": duration_ms,
                "elapsed_s": elapsed,
                "device": "cpu",
                "compute_type": compute_type,
                "notes": notes,
            }
        runtime.progress(1.0, f"转录完成 {len(segments)} 段")
        return {
            "segments": segments,
            "language": language,
            "language_probability": 0.0,
            "duration_ms": duration_ms,
            "elapsed_s": elapsed,
            "device": "cpu",
            "compute_type": compute_type,
            "notes": notes,
        }

    # ------------------------------------------------------------------ 内部

    def _slice(
        self,
        audio: Any,
        *,
        vad: bool,
        runtime: EngineRuntime,
        notes: list[str],
    ) -> list[tuple[float, Any]]:
        """复用 onnx_utils.segment_speech_vad（Qwen3 使用 min_silence=300ms、单片 <=20s）。"""
        runtime.progress(0.05, "语音切分")
        try:
            return _segment_speech_vad(
                audio,
                vad=vad,
                max_speech_duration_s=MAX_SPEECH_SECONDS,
                min_silence_duration_ms=QWEN3_MIN_SILENCE_MS,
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
                min_silence_duration_ms=QWEN3_MIN_SILENCE_MS,
                sample_rate=SAMPLE_RATE,
            )

    def _build_recognizer(
        self,
        sherpa: Any,
        *,
        model_path: Path,
        threads: int,
        hotwords_str: str,
        runtime: EngineRuntime,
    ) -> Any:
        """构造 Qwen3-ASR OfflineRecognizer（显式传入硬参数，热词仅在此处注入）。"""
        kwargs: dict[str, Any] = {
            "conv_frontend": str(model_path / "conv_frontend.onnx"),
            "encoder": str(model_path / "encoder.int8.onnx"),
            "decoder": str(model_path / "decoder.int8.onnx"),
            "tokenizer": str(model_path / "tokenizer"),
            "num_threads": max(1, int(threads)),
            "sample_rate": SAMPLE_RATE,
            "provider": "cpu",
            "max_total_len": MAX_TOTAL_LEN,
            "max_new_tokens": MAX_NEW_TOKENS,
            "hotwords": hotwords_str,
        }
        runtime.log(
            f"加载 Qwen3-ASR num_threads={kwargs['num_threads']} "
            f"max_total_len={MAX_TOTAL_LEN} max_new_tokens={MAX_NEW_TOKENS}"
        )
        return sherpa.OfflineRecognizer.from_qwen3_asr(**kwargs)

    def _decode_asr(
        self,
        recognizer: Any,
        slices: list[tuple[float, Any]],
        *,
        runtime: EngineRuntime,
    ) -> tuple[list[tuple[float, Any, str]], int]:
        """逐片执行 Qwen3-ASR 解码（create_stream 严禁传 hotwords），返回 ``(offset_s, samples, text)``。"""
        decoded: list[tuple[float, Any, str]] = []
        empty = 0
        total = max(1, len(slices))
        last = 0.0
        for index, (offset_s, samples) in enumerate(slices, start=1):
            stream = recognizer.create_stream()
            stream.accept_waveform(SAMPLE_RATE, samples)
            recognizer.decode_stream(stream)
            text = str(getattr(stream.result, "text", "") or "").strip()
            if text:
                decoded.append((float(offset_s), samples, text))
            else:
                empty += 1
            now = time.time()
            if now - last >= PROGRESS_MIN_INTERVAL_S:
                last = now
                runtime.progress(
                    round(0.08 + (index / total) * 0.45, 3),
                    f"识别中 {index}/{total} 片",
                    text[:80],
                )
        return decoded, empty

    def _run_asr_stage(
        self,
        sherpa: Any,
        *,
        model_path: Path,
        threads: int,
        hotwords_str: str,
        audio: Any,
        slices: list[tuple[float, Any]],
        vad: bool,
        runtime: EngineRuntime,
        notes: list[str],
    ) -> tuple[list[tuple[float, Any, str]], int]:
        """两段式编排第一段：独立栈帧持 Recognizer，退出前必定释放并 ``gc.collect()``。"""
        recognizer: Any = None
        try:
            recognizer = self._build_recognizer(
                sherpa,
                model_path=model_path,
                threads=threads,
                hotwords_str=hotwords_str,
                runtime=runtime,
            )
            decoded, empty_slices = self._decode_asr(recognizer, slices, runtime=runtime)
            if vad and not decoded:
                runtime.log("VAD 判断整段没有语音，关闭 VAD 重跑一次")
                notes.append("vad_fallback")
                fallback_slices = self._slice(audio, vad=False, runtime=runtime, notes=notes)
                decoded, empty_slices = self._decode_asr(
                    recognizer, fallback_slices, runtime=runtime
                )
            return decoded, empty_slices
        finally:
            if recognizer is not None:
                close_fn = getattr(recognizer, "close", None)
                if callable(close_fn):
                    close_fn()
                recognizer = None
            gc.collect()
            runtime.log("阶段 1 完成：已释放 Qwen3-ASR 识别器并回收内存")

    def _build_aligner(
        self,
        aligner_dir: Path,
        *,
        threads: int,
        runtime: EngineRuntime,
    ) -> Qwen3ForcedAligner:
        runtime.log(f"加载伴生 ForcedAligner num_threads={max(1, int(threads))}")
        return Qwen3ForcedAligner(aligner_dir, threads=threads)

    def _interpolate_all(
        self,
        decoded: list[tuple[float, Any, str]],
    ) -> list[dict[str, Any]]:
        words: list[dict[str, Any]] = []
        cursor_ms = 0
        for offset_s, samples, text in decoded:
            start_ms = _ms(offset_s)
            end_ms = _ms(offset_s + len(samples) / float(SAMPLE_RATE))
            got = interpolate_words(text, start_ms, end_ms, qa_flag=UNALIGNED_FLAG)
            if got:
                got = clamp_words(got, floor_ms=cursor_ms)
                cursor_ms = int(got[-1]["end_ms"])
                words.extend(got)
        return words

    def _run_align_stage(
        self,
        decoded: list[tuple[float, Any, str]],
        *,
        aligner_dir: Path,
        threads: int,
        runtime: EngineRuntime,
        notes: list[str],
    ) -> list[dict[str, Any]]:
        """两段式编排第二段：加载 Aligner 逐片对齐并在 ``finally`` 中关闭 + ``gc.collect()``。"""
        aligner: Any = None
        try:
            try:
                aligner = self._build_aligner(aligner_dir, threads=threads, runtime=runtime)
            except Exception as exc:  # noqa: BLE001 —— 文件齐全但会话初始化异常时整批降级
                runtime.log(
                    f"ForcedAligner 初始化失败（{type(exc).__name__}: {exc}），降级为按字数线性插值"
                )
                if "aligner_fallback" not in notes:
                    notes.append("aligner_fallback")
                return self._interpolate_all(decoded)

            words: list[dict[str, Any]] = []
            cursor_ms = 0
            total = max(1, len(decoded))
            last = 0.0
            for index, (offset_s, samples, text) in enumerate(decoded, start=1):
                slice_start_ms = _ms(offset_s)
                slice_end_ms = _ms(offset_s + len(samples) / float(SAMPLE_RATE))
                mapped: list[dict[str, Any]] = []
                try:
                    aligned = aligner.align(samples, text)
                    if aligned:
                        mapped = map_aligned_words_to_text(text, aligned, offset_s=offset_s)
                except Exception as exc:  # noqa: BLE001 —— 单片对齐异常只降级该片
                    runtime.log(
                        f"第 {index}/{total} 片对齐异常（{type(exc).__name__}: {exc}），"
                        "该片降级为线性插值"
                    )
                    mapped = []

                if not mapped:
                    mapped = interpolate_words(
                        text, slice_start_ms, slice_end_ms, qa_flag=UNALIGNED_FLAG
                    )
                    if mapped and "aligner_partial_fallback" not in notes:
                        notes.append("aligner_partial_fallback")

                if mapped:
                    mapped = clamp_words(mapped, floor_ms=cursor_ms)
                    cursor_ms = int(mapped[-1]["end_ms"])
                    words.extend(mapped)

                now = time.time()
                if now - last >= PROGRESS_MIN_INTERVAL_S:
                    last = now
                    runtime.progress(
                        round(0.55 + (index / total) * 0.40, 3),
                        f"词级对齐 {index}/{total} 片",
                        text[:80],
                    )
            return words
        finally:
            if aligner is not None:
                close_fn = getattr(aligner, "close", None)
                if callable(close_fn):
                    close_fn()
                aligner = None
            gc.collect()
            runtime.log("阶段 2 完成：已释放 ForcedAligner 并回收内存")


register_engine(ENGINE_NAME, Qwen3ASREngine)
