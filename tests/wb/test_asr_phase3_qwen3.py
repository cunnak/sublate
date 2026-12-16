"""Phase 3：Qwen3-ASR（1.7B / 0.6B 纯 ONNX）+ 伴生 ForcedAligner + 词级对齐与降级闭环。

本测试套件离线运行，锁定 Phase 3 四条硬约束与四项拍板决策：

1. **D7.4 硬坑 ②**：``from_qwen3_asr`` 显式传 ``max_total_len=2048``、
   ``max_new_tokens=256``、``provider="cpu"``；热词仅走 ``from_qwen3_asr(hotwords=...)``，
   绝不传给 ``create_stream()``，且遵守 ``<= 20`` 词 / ``<= 100`` 字上限；Aligner 仅喂入
   对应 VAD 语音段切片（单片严格 ``<= 20 s``，Qwen3 传 ``min_silence_duration_ms=300``
   且不改 ``onnx_utils`` 默认 600）。
2. **D7.5 #3 两段式内存编排**：严禁同时常驻 Qwen3-ASR 与 ForcedAligner；生命周期日志
   + ``weakref`` 钉死 Recognizer 在 Aligner 初始化前已被释放与回收，Aligner 结束时同样
   ``close()`` + 回收。
3. **D5.3 标点回映、降级与 ``qc()``**：标点归附相邻词（拉丁前导空格、CJK 无边界空格），
   超 12 s / 80 字优先按标点断段并让 ``subtitle_split`` 命中精确对齐路径；伴生缺失推理前
   报 ``DEPENDENCY_MISSING``；会话初始化失败或单切片异常/空结果降级线性插值并标
   ``unaligned_words``；``word_timestamps=False`` 跳过 Aligner 直接插值；``subtitles.qc()``
   每段最多产出 1 条 ``level="warn"`` 项且兼容无 ``qa_flags`` 旧项目。
4. **伴生路径传递与打包接线**：``models.resolve_for_use`` / ``transcriber`` 传递
   ``companions`` 与 ``aligner_version``，``video_workbench_sidecar.spec`` 收录
   ``.qwen3``、``.qwen3_aligner`` 与 ``tokenizers``。
"""

from __future__ import annotations

import ast
import json
import weakref
from pathlib import Path
from typing import Any

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core import subtitle_split, subtitles, transcriber
from video_workbench.infra import models as models_mod
from video_workbench.workers import asr_engines, asr_worker
from video_workbench.workers.asr_engines import onnx_utils, qwen3, qwen3_aligner
from video_workbench.workers.asr_engines.base import EngineRuntime, normalize_segments

ROOT = Path(__file__).resolve().parents[2]


class _FakeAudio(list):
    """够 len 与切片用的轻量音频对象。"""


def _audio(seconds: float, rate: int = 16000) -> _FakeAudio:
    return _FakeAudio([0.0] * int(round(seconds * rate)))


def _make_qwen_model_dir(root: Path, *, with_17b_data: bool = True) -> Path:
    model_dir = root / ("qwen3-1.7b" if with_17b_data else "qwen3-0.6b")
    (model_dir / "tokenizer").mkdir(parents=True, exist_ok=True)
    for name in ("conv_frontend.onnx", "encoder.int8.onnx", "decoder.int8.onnx"):
        (model_dir / name).write_bytes(b"onnx")
    for name in ("vocab.json", "merges.txt", "tokenizer_config.json"):
        (model_dir / "tokenizer" / name).write_bytes(b"{}")
    if with_17b_data:
        (model_dir / "decoder.q8a4g4.onnx.data").write_bytes(b"weights")
    return model_dir


def _make_aligner_dir(root: Path) -> Path:
    aln_dir = root / "qwen3-forced-aligner-0.6b"
    (aln_dir / "onnx").mkdir(parents=True, exist_ok=True)
    (aln_dir / "onnx" / "model_q4.onnx").write_bytes(b"aligner-onnx")
    (aln_dir / "tokenizer.json").write_text("{}", encoding="utf-8")
    return aln_dir


def _spec(
    tmp_path: Path,
    *,
    model: str = "qwen3-asr-1.7b",
    with_17b_data: bool = True,
    with_aligner: bool = True,
    **extra: Any,
) -> dict[str, Any]:
    model_dir = _make_qwen_model_dir(tmp_path, with_17b_data=with_17b_data)
    companions: dict[str, str] = {}
    if with_aligner:
        companions[qwen3_aligner.ALIGNER_COMPONENT_ID] = str(_make_aligner_dir(tmp_path))
    payload: dict[str, Any] = {
        "audio": str(tmp_path / "a.wav"),
        "model_path": str(model_dir),
        "model": model,
        "engine": "qwen3-asr",
        "language": "zh",
        "hotwords": [],
        "vad": True,
        "word_timestamps": True,
        "duration_ms": 0,
        "companions": companions,
    }
    payload.update(extra)
    return payload


def _runtime(audio_seconds: float = 4.0, events: list[dict] | None = None) -> EngineRuntime:
    sink = events if events is not None else []
    return EngineRuntime(
        emit=sink.append,
        load_audio=lambda *_a, **_k: _audio(audio_seconds),
        cpu_limit=lambda: 4,
    )


class _StrictStream:
    def __init__(self, text: str) -> None:
        self.result = type("R", (), {"text": text})()
        self.accepted: list[tuple[int, int]] = []

    def accept_waveform(self, rate: int, samples: Any) -> None:
        self.accepted.append((rate, len(samples)))


class _TrackingRecognizer:
    """记录 create_stream 调用签名的假识别器（绝不允许收到 hotwords）。"""

    def __init__(self, texts: list[str], lifecycle: list[str] | None = None) -> None:
        self._texts = list(texts)
        self._idx = 0
        self._lifecycle = lifecycle
        self.stream_calls: list[tuple[tuple, dict]] = []
        self.closed = False

    def create_stream(self, *args: Any, **kwargs: Any) -> _StrictStream:
        self.stream_calls.append((args, dict(kwargs)))
        assert not args and not kwargs, f"create_stream 不许传参（尤其 hotwords）：{args} {kwargs}"
        text = self._texts[min(self._idx, len(self._texts) - 1)] if self._texts else ""
        self._idx += 1
        return _StrictStream(text)

    def decode_stream(self, stream: _StrictStream) -> None:
        return None

    def close(self) -> None:
        self.closed = True
        if self._lifecycle is not None:
            self._lifecycle.append("recognizer:close")


class _FakeSherpa:
    def __init__(self, factory: Any) -> None:
        self.calls: list[dict[str, Any]] = []
        self._factory = factory
        self.OfflineRecognizer = type("OR", (), {"from_qwen3_asr": self._make})

    def _make(self, **kwargs: Any) -> Any:
        self.calls.append(dict(kwargs))
        return self._factory(kwargs)


# ------------------------------------------------ 一、模块顶层懒加载守卫


def test_qwen3_modules_have_no_top_level_optional_imports():
    """模块顶层不许 import numpy / onnxruntime / sherpa_onnx / tokenizers。"""
    banned = {"numpy", "onnxruntime", "sherpa_onnx", "tokenizers"}
    for rel in (
        "video_workbench/workers/asr_engines/qwen3.py",
        "video_workbench/workers/asr_engines/qwen3_aligner.py",
    ):
        tree = ast.parse((ROOT / rel).read_text(encoding="utf-8"))
        top_imports: set[str] = set()
        for node in tree.body:
            if isinstance(node, ast.Import):
                top_imports.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                top_imports.add(node.module.split(".")[0])
        leaked = top_imports & banned
        assert not leaked, f"{rel} 顶层导入了可选依赖：{leaked}"


# ----------------------------------------- 二、logmel、feat_out_len、词表与 LIS


def test_logmel_defends_against_empty_and_ultra_short_audio():
    """空音频与 < 200 采样极短音频不许因 reflect padding 或空尾帧抛 ValueError。"""
    empty = qwen3_aligner.logmel([])
    assert empty.shape == (0, 128)

    for length in (1, 10, 50, 159, 160, 199, 200, 201, 400, 16000):
        feats = qwen3_aligner.logmel([0.01] * length)
        assert feats.ndim == 2 and feats.shape[1] == 128
        assert feats.shape[0] >= 1, f"length={length} 产出 0 帧特征"


def test_feat_out_len_matches_qwen3_conv_frontend():
    assert qwen3_aligner.feat_out_len(0) == 0
    assert qwen3_aligner.feat_out_len(-5) == 0
    assert qwen3_aligner.feat_out_len(1) == 1
    assert qwen3_aligner.feat_out_len(8) == 1
    assert qwen3_aligner.feat_out_len(9) == 2
    assert qwen3_aligner.feat_out_len(100) == 13
    assert qwen3_aligner.feat_out_len(200) == 26
    assert qwen3_aligner.feat_out_len(300) == 39


def test_word_list_of_handles_cjk_latin_numbers_and_punctuation():
    words = qwen3_aligner.word_list_of("今天讨论 Capitalist, don't 压榨 2026年！")
    assert words == ["今", "天", "讨", "论", "Capitalist", "don't", "压", "榨", "2026", "年"]


def test_fix_timestamp_defends_empty_single_and_repairs_non_monotonic():
    assert qwen3_aligner.fix_timestamp([]) == []
    assert qwen3_aligner.fix_timestamp([5]) == [5]
    assert qwen3_aligner.fix_timestamp([-3]) == [0]
    repaired = qwen3_aligner.fix_timestamp([1, 2, 100, 3, 4, 5])
    assert repaired == sorted(repaired)
    assert repaired[0] == 1 and repaired[-1] == 5


# ----------------------------------------- 三、标点回映、标点断段与精确对齐


def test_punctuated_tokens_preserve_punctuation_and_spacing_rules():
    raw = "“晚上好”，这个 Capitalist, 或者说 external goods，去压榨自然（3.14）！"
    pairs = qwen3_aligner.punctuated_tokens_of(raw)
    clean_words = [c for c, _d in pairs]
    displays = [d for _c, d in pairs]

    assert clean_words == qwen3_aligner.word_list_of(raw)
    # 标点完整保留：开引号/开括号归后词，闭标点归前词
    assert displays[0].startswith("“")
    assert any(d.endswith("”，") for d in displays)
    assert any(d.endswith("（3.14）！") for d in displays)
    # 拉丁词保留前导空格、CJK 词无边界空格
    assert " Capitalist," in displays
    assert " external" in displays
    assert " goods，" in displays
    for c, d in pairs:
        if qwen3_aligner.is_cjk(c[:1]):
            assert not d.startswith(" ") and not d.endswith(" "), f"CJK 词带边界空格：{d!r}"


def test_segments_prefer_punctuation_breaks_and_hit_subtitle_split_exact_path():
    """超 12 s / 80 字优先按标点断段，且段文本与词拼接逐字一致以命中精确对齐路径。"""
    s1 = "今天我们来拆解一套面向本地视频工作台的多引擎语音识别架构设计，重点分析纯桌面端离线推理与内存编排。"
    s2 = "第二句紧随其后，用来验证超过八十字上限时优先在句号处切分，而不是把句子从中间劈开。"
    raw = s1 + s2
    words = qwen3_aligner.interpolate_words(raw, 0, 14_000, qa_flag="")
    segs = qwen3.segments_from_words(words)

    assert len(segs) == 2
    assert segs[0]["text"] == s1, f"未在句号处优先断段：{segs[0]['text']!r}"
    assert segs[1]["text"] == s2
    for seg in segs:
        joined = "".join(w["text"] for w in seg["words"])
        assert joined == seg["text"], "段文本与词拼接不一致，会退化 subtitle_split 精确对齐"
        units = subtitle_split._build_units_for_segment(seg, 0)
        assert "".join(u.char for u in units) == seg["text"]
        assert all(u.word_idx >= 0 for u in units)


def test_interpolate_words_distributes_by_char_length_and_flags_unaligned():
    words = qwen3_aligner.interpolate_words("中文 Capitalist。", 1000, 4000)
    assert [w["text"] for w in words] == ["中", "文", " Capitalist。"]
    # Capitalist（10 字）占比应明显大于单字「中」（1 字）
    dur_zh = words[0]["end_ms"] - words[0]["start_ms"]
    dur_en = words[2]["end_ms"] - words[2]["start_ms"]
    assert dur_en > dur_zh * 5
    for prev, cur in zip(words, words[1:]):
        assert cur["start_ms"] >= prev["end_ms"]
    assert all(w["qa_flags"] == ["unaligned_words"] for w in words)


# ------------------------- 四、硬约束 ①：from_qwen3_asr 参数、热词与切片边界


def test_qwen3_hard_params_hotwords_cap_vad_300ms_and_slice_only_aligner(tmp_path, monkeypatch):
    """钉死 D7.4 硬坑 ② + 决策 #3：硬参数、热词通道、VAD=300ms、Aligner 仅收单片音频。"""
    rec = _TrackingRecognizer(["第一句。", "第二句。"])
    fake_sherpa = _FakeSherpa(lambda _kw: rec)
    monkeypatch.setattr(qwen3, "ensure_sherpa_onnx", lambda: fake_sherpa)

    vad_calls: list[dict[str, Any]] = []
    slice_1 = _audio(3.0)
    slice_2 = _audio(4.0)

    def _fake_vad(audio, **kwargs):
        vad_calls.append(dict(kwargs))
        return [(0.5, slice_1), (5.0, slice_2)]

    monkeypatch.setattr(qwen3, "_segment_speech_vad", _fake_vad)

    align_lengths: list[int] = []

    class _FakeAligner:
        def __init__(self, model_dir, *, threads=4):
            self.closed = False

        def align(self, wav, text):
            align_lengths.append(len(wav))
            wl = qwen3_aligner.word_list_of(text)
            return [
                {"text": w, "start_time": i * 0.2, "end_time": (i + 1) * 0.2}
                for i, w in enumerate(wl)
            ]

        def close(self):
            self.closed = True

    monkeypatch.setattr(qwen3, "Qwen3ForcedAligner", _FakeAligner)

    # 给超过 20 个的热词，验证安全上限（<=20 词且 <=100 字）
    many_hotwords = [f"热词{i}" for i in range(30)]
    spec = _spec(tmp_path, model="qwen3-asr-1.7b", hotwords=many_hotwords)
    out = qwen3.Qwen3ASREngine().transcribe(spec, _runtime(audio_seconds=30.0))

    # 1. from_qwen3_asr 硬参数
    kw = fake_sherpa.calls[0]
    assert kw["max_total_len"] == 2048 and kw["max_total_len"] >= 2048
    assert kw["max_new_tokens"] == 256
    assert kw["provider"] == "cpu"
    hw_items = [x for x in kw["hotwords"].split(",") if x]
    assert 1 <= len(hw_items) <= 20
    assert len(kw["hotwords"]) <= 100
    # create_stream 严禁传 hotwords（_TrackingRecognizer 内部已断言 args/kwargs 为空）
    assert len(rec.stream_calls) == 2

    # 2. VAD 参数：Qwen3 显式传 300ms 且 <=20s，同时 onnx_utils 默认仍为 600ms（不影响 Parakeet）
    assert vad_calls[0]["max_speech_duration_s"] == 20.0
    assert vad_calls[0]["min_silence_duration_ms"] == 300
    import inspect

    assert (
        inspect.signature(onnx_utils.segment_speech_vad)
        .parameters["min_silence_duration_ms"]
        .default
        == 600
    )

    # 3. Aligner 只收到每个 VAD 切片，绝不收整段 30s 音频
    assert align_lengths == [len(slice_1), len(slice_2)]
    assert out["device"] == "cpu" and out["compute_type"] == "q8"
    assert out["segments"][0]["text"] == "第一句。第二句。"
    assert "qa_flags" not in out["segments"][0]


def test_qwen3_17b_validates_external_data_and_06b_does_not_require_it(tmp_path, monkeypatch):
    """1.7B 缺 decoder.q8a4g4.onnx.data 必须报错；0.6B 无此文件可正常识别。"""
    spec_17b_missing = _spec(tmp_path, model="qwen3-asr-1.7b", with_17b_data=False)
    monkeypatch.setattr(qwen3, "ensure_sherpa_onnx", lambda: _FakeSherpa(lambda _k: None))
    with pytest.raises(WBError) as info:
        qwen3.Qwen3ASREngine().transcribe(spec_17b_missing, _runtime())
    assert info.value.code == "DEPENDENCY_MISSING"
    assert "decoder.q8a4g4.onnx.data" in str(info.value.detail or "")

    # 0.6B 不需要 external data，且返回 compute_type="int8"
    rec = _TrackingRecognizer(["你好。"])
    monkeypatch.setattr(qwen3, "ensure_sherpa_onnx", lambda: _FakeSherpa(lambda _k: rec))
    monkeypatch.setattr(qwen3, "_segment_speech_vad", lambda *a, **k: [(0.0, _audio(1.0))])
    spec_06b = _spec(
        tmp_path / "m06", model="qwen3-asr-0.6b", with_17b_data=False, word_timestamps=False
    )
    out = qwen3.Qwen3ASREngine().transcribe(spec_06b, _runtime())
    assert out["compute_type"] == "int8"
    assert out["segments"][0]["text"] == "你好。"


# ------------------------- 五、硬约束 ②：两段式内存编排（日志 + weakref）


def test_two_stage_memory_orchestration_releases_recognizer_before_loading_aligner(
    tmp_path, monkeypatch
):
    """硬约束 ②（D7.5 #3）：Recognizer 必须先释放并被 GC，之后才允许初始化 Aligner。"""
    lifecycle: list[str] = []
    rec_refs: list[weakref.ref] = []
    aln_refs: list[weakref.ref] = []

    def _make_rec(_kw: dict[str, Any]) -> _TrackingRecognizer:
        lifecycle.append("recognizer:init")
        inst = _TrackingRecognizer(["第一句。", "第二句。"], lifecycle=lifecycle)
        rec_refs.append(weakref.ref(inst))
        return inst

    class _LifecycleAligner:
        def __init__(self, model_dir: Path, *, threads: int = 4) -> None:
            lifecycle.append("aligner:init")
            # 核心断言：Aligner 初始化瞬间，Recognizer 的 weakref 必须已归零！
            assert rec_refs and rec_refs[0]() is None, (
                "违反两段式内存编排：加载 Aligner 时 Qwen3-ASR Recognizer 仍驻留内存"
            )
            aln_refs.append(weakref.ref(self))

        def align(self, wav: Any, text: str) -> list[dict[str, Any]]:
            lifecycle.append("aligner:align")
            wl = qwen3_aligner.word_list_of(text)
            return [
                {"text": w, "start_time": i * 0.1, "end_time": (i + 1) * 0.1}
                for i, w in enumerate(wl)
            ]

        def close(self) -> None:
            lifecycle.append("aligner:close")

    monkeypatch.setattr(qwen3, "ensure_sherpa_onnx", lambda: _FakeSherpa(_make_rec))
    monkeypatch.setattr(
        qwen3, "_segment_speech_vad", lambda *a, **k: [(0.0, _audio(1.0)), (2.0, _audio(1.0))]
    )
    monkeypatch.setattr(qwen3, "Qwen3ForcedAligner", _LifecycleAligner)

    out = qwen3.Qwen3ASREngine().transcribe(_spec(tmp_path), _runtime())
    assert out["segments"]
    assert lifecycle == [
        "recognizer:init",
        "recognizer:close",
        "aligner:init",
        "aligner:align",
        "aligner:align",
        "aligner:close",
    ]
    assert rec_refs[0]() is None
    assert aln_refs[0]() is None, "Aligner 在 transcribe 返回后未被释放"


# ------------------------- 六、决策 #2 & 硬约束 ③：缺失、降级与跨片防重叠


def test_missing_companion_fails_fast_before_loading_asr(tmp_path, monkeypatch):
    """伴生文件缺失时在推理前直接抛 DEPENDENCY_MISSING 并点名 qwen3-forced-aligner-0.6b。"""
    asr_loaded = False

    def _should_not_run(_kw: dict[str, Any]) -> Any:
        nonlocal asr_loaded
        asr_loaded = True
        return _TrackingRecognizer(["不应跑到这里"])

    monkeypatch.setattr(qwen3, "ensure_sherpa_onnx", lambda: _FakeSherpa(_should_not_run))

    # 1. 完全未传 companions
    with pytest.raises(WBError) as info:
        qwen3.Qwen3ASREngine().transcribe(_spec(tmp_path, with_aligner=False), _runtime())
    assert info.value.code == "DEPENDENCY_MISSING"
    assert "qwen3-forced-aligner-0.6b" in str(info.value)
    assert asr_loaded is False

    # 2. 传了目录但缺少 onnx/model_q4.onnx
    broken = tmp_path / "broken-aln"
    broken.mkdir()
    (broken / "tokenizer.json").write_text("{}", encoding="utf-8")
    spec = _spec(tmp_path / "m2", with_aligner=False)
    spec["companions"] = {qwen3_aligner.ALIGNER_COMPONENT_ID: str(broken)}
    with pytest.raises(WBError) as info2:
        qwen3.Qwen3ASREngine().transcribe(spec, _runtime())
    assert info2.value.code == "DEPENDENCY_MISSING"
    assert "qwen3-forced-aligner-0.6b" in str(info2.value)
    assert "model_q4.onnx" in str(info2.value.detail or "")
    assert asr_loaded is False


def test_aligner_init_failure_falls_back_to_linear_interpolation_with_flags(tmp_path, monkeypatch):
    """伴生文件齐全但 ONNX 会话初始化异常 → 整批降级线性插值 + aligner_fallback + unaligned_words。"""
    rec = _TrackingRecognizer(["第一句。", "第二句。"])
    monkeypatch.setattr(qwen3, "ensure_sherpa_onnx", lambda: _FakeSherpa(lambda _k: rec))
    monkeypatch.setattr(
        qwen3, "_segment_speech_vad", lambda *a, **k: [(0.0, _audio(2.0)), (3.0, _audio(2.0))]
    )

    class _BoomAligner:
        def __init__(self, *_a: Any, **_k: Any) -> None:
            raise RuntimeError("ORT session init failed")

    monkeypatch.setattr(qwen3, "Qwen3ForcedAligner", _BoomAligner)

    out = qwen3.Qwen3ASREngine().transcribe(_spec(tmp_path), _runtime())
    assert "aligner_fallback" in out["notes"]
    assert out["segments"]
    assert "".join(s["text"] for s in out["segments"]) == "第一句。第二句。"
    for seg in out["segments"]:
        assert "unaligned_words" in seg.get("qa_flags", [])
        assert all("unaligned_words" in w.get("qa_flags", []) for w in seg["words"])


def test_single_slice_align_failure_degrades_only_that_slice_without_dropping_words(
    tmp_path, monkeypatch
):
    """单切片对齐异常或空结果时只降级该切片，不丢词也不拖垮整条任务。"""
    rec = _TrackingRecognizer(["正常句。", "异常句。", "空结果句。"])
    monkeypatch.setattr(qwen3, "ensure_sherpa_onnx", lambda: _FakeSherpa(lambda _k: rec))
    monkeypatch.setattr(
        qwen3,
        "_segment_speech_vad",
        lambda *a, **k: [(0.0, _audio(2.0)), (15.0, _audio(2.0)), (30.0, _audio(2.0))],
    )

    class _FlakyAligner:
        def __init__(self, *_a: Any, **_k: Any) -> None:
            pass

        def align(self, wav: Any, text: str) -> list[dict[str, Any]]:
            if "异常" in text:
                raise ValueError("bad frame")
            if "空结果" in text:
                return []
            wl = qwen3_aligner.word_list_of(text)
            return [
                {"text": w, "start_time": i * 0.3, "end_time": (i + 1) * 0.3}
                for i, w in enumerate(wl)
            ]

        def close(self) -> None:
            pass

    monkeypatch.setattr(qwen3, "Qwen3ForcedAligner", _FlakyAligner)

    out = qwen3.Qwen3ASREngine().transcribe(_spec(tmp_path), _runtime())
    segs = normalize_segments(out["segments"])
    assert [s["text"] for s in segs] == ["正常句。", "异常句。", "空结果句。"]
    # 第 1 段正常对齐无 qa_flags；第 2/3 段降级带 unaligned_words
    assert "qa_flags" not in segs[0]
    assert segs[1]["qa_flags"] == ["unaligned_words"]
    assert segs[2]["qa_flags"] == ["unaligned_words"]
    # 经 qc() 产生恰好 2 条 warn 级 unaligned_words
    issues = [i for i in subtitles.qc(segs) if i["kind"] == "unaligned_words"]
    assert len(issues) == 2
    assert all(i["level"] == "warn" for i in issues)


def test_word_timestamps_false_skips_aligner_and_interpolates_with_unaligned_flag(
    tmp_path, monkeypatch
):
    """显式 word_timestamps=False 时跳过加载 Aligner，直接插值并标 unaligned_words。"""
    rec = _TrackingRecognizer(["直接插值。"])
    monkeypatch.setattr(qwen3, "ensure_sherpa_onnx", lambda: _FakeSherpa(lambda _k: rec))
    monkeypatch.setattr(qwen3, "_segment_speech_vad", lambda *a, **k: [(1.0, _audio(2.0))])

    def _must_not_init(*_a: Any, **_k: Any) -> Any:
        raise AssertionError("word_timestamps=False 不应加载 Aligner")

    monkeypatch.setattr(qwen3, "Qwen3ForcedAligner", _must_not_init)

    out = qwen3.Qwen3ASREngine().transcribe(
        _spec(tmp_path, with_aligner=False, word_timestamps=False), _runtime()
    )
    assert "aligner_fallback" not in out["notes"]
    assert out["segments"][0]["text"] == "直接插值。"
    assert out["segments"][0]["qa_flags"] == ["unaligned_words"]


def test_cross_slice_spilling_timestamps_are_clamped_monotonically_for_qc_and_worker(
    tmp_path, monkeypatch
):
    """相邻切片时间戳越界叠加 offset_s 后仍保持全局单调无重叠，且 asr_worker 正常归一。"""
    rec = _TrackingRecognizer(["第一。", "第二。"])
    monkeypatch.setattr(qwen3, "ensure_sherpa_onnx", lambda: _FakeSherpa(lambda _k: rec))
    monkeypatch.setattr(
        qwen3, "_segment_speech_vad", lambda *a, **k: [(0.0, _audio(2.0)), (1.5, _audio(2.0))]
    )

    class _SpillAligner:
        def __init__(self, *_a: Any, **_k: Any) -> None:
            pass

        def align(self, wav: Any, text: str) -> list[dict[str, Any]]:
            wl = qwen3_aligner.word_list_of(text)
            # 第 1 片输出 0..2.5s，越过第 2 片起点 1.5s
            return [
                {"text": w, "start_time": i * 1.2, "end_time": (i + 1) * 1.25}
                for i, w in enumerate(wl)
            ]

        def close(self) -> None:
            pass

    monkeypatch.setattr(qwen3, "Qwen3ForcedAligner", _SpillAligner)
    monkeypatch.setattr(asr_worker, "load_audio", lambda *_a, **_k: _audio(5.0))

    result = asr_worker.transcribe(_spec(tmp_path))
    segs = result["segments"]
    all_words = [w for seg in segs for w in seg["words"]]
    assert [w["seq"] for w in all_words] == list(range(1, len(all_words) + 1))
    for prev, cur in zip(all_words, all_words[1:]):
        assert cur["start_ms"] >= prev["end_ms"]
    for prev, cur in zip(segs, segs[1:]):
        assert cur["start_ms"] >= prev["end_ms"]
    assert not [i for i in subtitles.qc(segs) if i["level"] == "error"]


# ----------------------------------------- 七、subtitles.qc() unaligned_words


def test_qc_flags_unaligned_words_at_most_once_per_segment_and_stays_legacy_compatible():
    """段级、词级、双级均每段最多 1 条 level=warn；无 qa_flags 旧项目 0 告警。"""
    segs = [
        # 1. 旧项目（无 qa_flags）
        {
            "id": "s1",
            "start_ms": 0,
            "end_ms": 2000,
            "text": "旧项目正常字幕",
            "words": [{"start_ms": 0, "end_ms": 2000, "text": "旧项目正常字幕", "seq": 1}],
        },
        # 2. 仅段级标记
        {
            "id": "s2",
            "start_ms": 2100,
            "end_ms": 4000,
            "text": "段级标记",
            "qa_flags": ["unaligned_words"],
            "words": [{"start_ms": 2100, "end_ms": 4000, "text": "段级标记", "seq": 2}],
        },
        # 3. 仅词级标记（多词带标记，仍最多 1 条）
        {
            "id": "s3",
            "start_ms": 4100,
            "end_ms": 6000,
            "text": "词级标记",
            "words": [
                {"start_ms": 4100, "end_ms": 5000, "text": "词级", "qa_flags": ["unaligned_words"]},
                {"start_ms": 5000, "end_ms": 6000, "text": "标记", "qa_flags": ["unaligned_words"]},
            ],
        },
        # 4. 段级 + 词级同时标记，仍最多 1 条
        {
            "id": "s4",
            "start_ms": 6100,
            "end_ms": 8000,
            "text": "双级标记",
            "qa_flags": ["unaligned_words"],
            "words": [
                {
                    "start_ms": 6100,
                    "end_ms": 8000,
                    "text": "双级标记",
                    "qa_flags": ["unaligned_words"],
                }
            ],
        },
    ]
    issues = subtitles.qc(segs)
    unaligned = [i for i in issues if i["kind"] == "unaligned_words"]
    assert len(unaligned) == 3
    assert [i["segment_ids"] for i in unaligned] == [["s2"], ["s3"], ["s4"]]
    assert all(i["level"] == "warn" for i in unaligned)


# ------------------------------- 八、伴生传递（models + transcriber）与 spec 接线


def test_transcriber_passes_qwen3_companions_and_blocks_when_aligner_missing(tmp_path, monkeypatch):
    """硬约束 ④：models.resolve_for_use 与 transcriber 端到端传递 companions 并拦缺件。"""
    from video_workbench.infra.db import open_and_migrate
    from video_workbench.infra.repo import Repo

    repo = Repo(open_and_migrate(str(tmp_path / "wb.db")))
    root = tmp_path / "media" / "UP" / "Qwen3视频"
    root.mkdir(parents=True)
    (root / "source.mp4").write_bytes(b"mp4")
    project = repo.project_create(
        title="Qwen3视频", up_name="UP", root_dir=str(root), stage="downloaded", status="ready"
    )

    models_root = tmp_path / "models"
    main_spec = models_mod.spec("qwen3-asr-0.6b")
    aln_spec = models_mod.spec(qwen3_aligner.ALIGNER_COMPONENT_ID)

    # 只准备主模型，不准备伴生（用 monkeypatch 缩减 min_bytes 避免写 1GB 假文件）
    main_dir = models_mod.model_dir(models_root, main_spec.name)
    for item in main_spec.required_files:
        p = main_dir.joinpath(*item.relpath.split("/"))
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"x" * 16)
    monkeypatch.setattr(
        models_mod,
        "_files_ok",
        lambda path, found=None: (
            path.is_dir()
            and all(
                path.joinpath(*f.relpath.split("/")).is_file()
                for f in models_mod._required_files(found or models_mod.spec("tiny"))
            )
        ),
    )

    class _FF:
        def extract_audio(self, src: Any, dest: Any, **_kw: Any) -> Path:
            Path(dest).parent.mkdir(parents=True, exist_ok=True)
            Path(dest).write_bytes(b"RIFF0000WAVE" + b"0" * 64)
            return Path(dest)

    seen_specs: list[dict[str, Any]] = []

    def _runner(spec: dict[str, Any], on_event: Any, cancel: Any) -> int:
        seen_specs.append(dict(spec))
        payload = {
            "language": "zh",
            "duration_ms": 1000,
            "model": spec["model"],
            "segments": [{"id": "s1", "start_ms": 0, "end_ms": 900, "text": "你好。", "words": []}],
        }
        Path(spec["out_json"]).write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        Path(spec["out_srt"]).write_text(
            transcriber.format_srt(payload["segments"]), encoding="utf-8"
        )
        return 0

    cfg = type(
        "C",
        (),
        {
            "model": "qwen3-asr-0.6b",
            "language": "zh",
            "vad": True,
            "word_timestamps": True,
            "device": "cpu",
            "compute_type": "int8",
            "engine": "qwen3-asr",
            "hotwords": [],
        },
    )()

    class _Ctx:
        def progress(self, *a: Any, **k: Any) -> None:
            pass

        def log(self, *a: Any, **k: Any) -> None:
            pass

        def check_cancel(self) -> None:
            pass

        def should_cancel(self) -> bool:
            return False

    handler = transcriber.make_transcribe_handler(
        repo=repo, models_root=models_root, cfg=cfg, ff=_FF(), runner=_runner
    )

    # 1. 缺伴生 → 进不了 runner，直接 DEPENDENCY_MISSING 并点名 qwen3-forced-aligner-0.6b
    with pytest.raises(WBError) as info:
        handler(_Ctx(), {"project_id": project["id"]})
    assert info.value.code == "DEPENDENCY_MISSING"
    assert qwen3_aligner.ALIGNER_COMPONENT_ID in str(info.value.detail or "")
    assert seen_specs == []

    # 2. 补齐伴生文件 → companions 与 aligner_version 准确传入 spec
    aln_dir = models_mod.model_dir(models_root, aln_spec.name)
    for item in aln_spec.required_files:
        p = aln_dir.joinpath(*item.relpath.split("/"))
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"y" * 32)

    out = handler(_Ctx(), {"project_id": project["id"]})
    assert out["cached"] is False
    assert seen_specs[0]["companions"][qwen3_aligner.ALIGNER_COMPONENT_ID] == str(aln_dir)
    assert seen_specs[0]["aligner_version"].startswith(qwen3_aligner.ALIGNER_COMPONENT_ID)


def test_sidecar_spec_and_registry_wire_qwen3_and_tokenizers():
    """冻结态打包链必须收录 qwen3、qwen3_aligner 与 tokenizers，且注册表导出 Qwen3ASREngine。"""
    assert isinstance(asr_engines.get_engine("qwen3-asr"), qwen3.Qwen3ASREngine)
    assert hasattr(asr_engines, "Qwen3ASREngine")

    spec_text = (ROOT / "video_workbench_sidecar.spec").read_text(encoding="utf-8")
    assert '"video_workbench.workers.asr_engines.qwen3"' in spec_text
    assert '"video_workbench.workers.asr_engines.qwen3_aligner"' in spec_text
    assert '"tokenizers"' in spec_text


# ------------------------------ 九、Aligner 会话张量契约与 VAD 回退边界


def test_aligner_session_builds_expected_tensors_and_handles_close(tmp_path, monkeypatch):
    """离线验证 Qwen3ForcedAligner.align() 的张量形状、TS_TOKEN_ID 掩码提取与 close() 幂等。"""
    import sys
    import types

    import numpy as np

    aln_dir = _make_aligner_dir(tmp_path)
    seen_feeds: list[dict[str, Any]] = []

    class _FakeSessionOptions:
        intra_op_num_threads = 1
        inter_op_num_threads = 1
        graph_optimization_level = None

    class _FakeSession:
        def __init__(self, path: str, sess_options: Any = None, providers: Any = None) -> None:
            self.path = path
            self.providers = providers

        def run(self, _outputs: Any, feed: dict[str, Any]) -> list[Any]:
            seen_feeds.append(feed)
            ids = feed["input_ids"][0]
            seq_len = len(ids)
            # 造一个 [1, seq_len, 20] logits，在 TS_TOKEN_ID 位置按序指向递增的时间戳 bin
            logits = np.full((1, seq_len, 20), -10.0, dtype=np.float32)
            bin_val = 2
            for pos, tid in enumerate(ids):
                if int(tid) == qwen3_aligner.TS_TOKEN_ID:
                    logits[0, pos, bin_val] = 10.0
                    bin_val += 3
            return [logits]

    fake_ort = types.ModuleType("onnxruntime")
    fake_ort.SessionOptions = _FakeSessionOptions
    fake_ort.GraphOptimizationLevel = type("GOL", (), {"ORT_ENABLE_ALL": 99})
    fake_ort.InferenceSession = _FakeSession

    class _FakeTok:
        @staticmethod
        def from_file(path: str) -> "_FakeTok":
            return _FakeTok()

        def encode(self, text: str, add_special_tokens: bool = False) -> Any:
            ids: list[int] = []
            for part in text.split("<timestamp>"):
                if part:
                    ids.append(100)
                ids.append(qwen3_aligner.TS_TOKEN_ID)
            # split 多出末尾一个标记，去掉最后一个
            ids.pop()
            return type("Enc", (), {"ids": ids})()

    fake_tok_mod = types.ModuleType("tokenizers")
    fake_tok_mod.Tokenizer = _FakeTok

    monkeypatch.setitem(sys.modules, "onnxruntime", fake_ort)
    monkeypatch.setitem(sys.modules, "tokenizers", fake_tok_mod)

    with qwen3_aligner.Qwen3ForcedAligner(aln_dir, threads=2) as aligner:
        items = aligner.align(np.zeros(16000, dtype=np.float32), "你好！")
        assert [it["text"] for it in items] == ["你", "好"]
        assert items[0]["start_time"] < items[0]["end_time"] <= items[1]["start_time"]
        feed = seen_feeds[0]
        assert feed["input_features"].shape[0] == 1 and feed["input_features"].shape[1] == 128
        assert feed["feature_attention_mask"].shape == (1, feed["input_features"].shape[2])
        assert feed["input_ids"].dtype == np.int64

    # close() 幂等，关闭后再调 align() 应明确抛 RuntimeError
    aligner.close()
    with pytest.raises(RuntimeError):
        aligner.align(np.zeros(16000, dtype=np.float32), "你好")


def test_vad_fallback_and_unavailable_paths_release_recognizer_cleanly(tmp_path, monkeypatch):
    """VAD 异常退定长、VAD 空识别关 VAD 重跑、全空时跳过 Aligner 且释放 Recognizer。"""
    rec_refs: list[weakref.ref] = []

    def _empty_factory(_kw: dict[str, Any]) -> _TrackingRecognizer:
        inst = _TrackingRecognizer([""])
        rec_refs.append(weakref.ref(inst))
        return inst

    monkeypatch.setattr(qwen3, "ensure_sherpa_onnx", lambda: _FakeSherpa(_empty_factory))

    seen_vad_flags: list[bool] = []

    def _flaky_vad(audio: Any, *, vad: bool, **_kw: Any) -> list[tuple[float, Any]]:
        seen_vad_flags.append(vad)
        if vad and len(seen_vad_flags) == 1:
            raise RuntimeError("vad failed")
        return [(0.0, _audio(1.0))]

    monkeypatch.setattr(qwen3, "_segment_speech_vad", _flaky_vad)

    def _must_not_load_aligner(*_a: Any, **_k: Any) -> Any:
        raise AssertionError("全空语音时不应加载 Aligner")

    monkeypatch.setattr(qwen3, "Qwen3ForcedAligner", _must_not_load_aligner)

    out = qwen3.Qwen3ASREngine().transcribe(_spec(tmp_path), _runtime())
    assert "vad_unavailable" in out["notes"]
    assert "vad_fallback" in out["notes"]
    assert out["segments"] == []
    assert rec_refs[0]() is None


def test_segments_break_on_weak_punctuation_and_time_span_limit():
    """无强标点时退回弱标点（，）断段；超 12 s 时即使字数不足 80 也必须断段。"""
    part_a = (
        "这里是一段超过八十个字但是通篇没有句号只有逗号的中文示例文本用于测试弱标点回溯断段能力，"
    )
    part_b = "第二半段紧跟在逗号后面并继续延长字数直到触发八十字符上限从而验证在逗号处断开。"
    words_chars = qwen3_aligner.interpolate_words(part_a + part_b, 0, 8000, qa_flag="")
    segs_chars = qwen3.segments_from_words(words_chars)
    assert len(segs_chars) == 2
    assert segs_chars[0]["text"] == part_a

    # 时间跨度超过 12 s（仅 4 个字）也必须断段
    words_span = [
        {"start_ms": 0, "end_ms": 500, "text": "甲"},
        {"start_ms": 500, "end_ms": 1000, "text": "乙。"},
        {"start_ms": 11000, "end_ms": 13500, "text": "丙"},
    ]
    segs_span = qwen3.segments_from_words(words_span)
    assert len(segs_span) == 2
    assert segs_span[0]["text"] == "甲乙。"
    assert segs_span[1]["text"] == "丙"


def test_map_aligned_words_returns_empty_on_length_mismatch():
    assert (
        qwen3_aligner.map_aligned_words_to_text("你好世界", [{"start_time": 0.0, "end_time": 0.2}])
        == []
    )
    # 纯符号非空文本在插值路径下不丢字
    sym = qwen3_aligner.interpolate_words("……", 100, 500)
    assert len(sym) == 1 and sym[0]["text"] == "……" and sym[0]["qa_flags"] == ["unaligned_words"]
