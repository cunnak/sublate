"""Phase 2：Parakeet 引擎接入、sherpa-onnx 加载顺序、双语演示素材。

**这一层守的四件事，每件都对应一个只在用户机器上暴露的失败形状。**

1. **_sherpa_onnx.pyd 的加载顺序。** 先 import onnxruntime 再 import sherpa，
   并把 onnxruntime/capi 挂进 DLL 搜索链。顺序反了会命中 System32 里那份 1.17.1，
   现场是 0xC0000005（决策档 D7.4 硬坑 ①）。源码态 import 顺序错了照样能跑，
   只有冻结包才崩——所以判据必须直接看 import 顺序与注册调用，而不是「能 import 就行」。
2. **切块上限 20 s。** Parakeet 的 transducer 在长段上会提前截断（硬坑 ③）。
   VAD 自己的 max_speech 分支只在「最后一段静音」处切，连续说话超 20 s 时它仍可能
   吐超长段，所以二次定长切分是**硬保证**，不是冗余。
3. **子词合词与毫秒偏移。** Parakeet 出的是 SentencePiece 子词，片内时间必须叠加
   片起点，否则拼回全局时间轴时后面每段都前移。合词算法与 PoC 的权威实现同形
   （Temp/asr-poc/scripts/poc_common.py 的 words_from_subword_tokens）。
4. **英文演示素材与引擎配对。** 英文界面的默认引擎是 Parakeet（只支持英文与欧洲
   语言），拿中文语音喂它转出乱码。所以英文界面必须拿英文语音素材，而缺英文素材时
   要平滑回退到原版——少一个 mp4 不该让演示整块消失。

**不在这里跑真推理。** 真模型 671 MB、真 10 分钟闭环归宿主机上跑；这里只测契约与
文件判定，全部离线。
"""

from __future__ import annotations

import shutil
import sys
import tempfile
from pathlib import Path

from test_onboard import clean_env as clean_env  # noqa: F401  （pytest 夹具，本文件直接用）

from video_workbench.core import onboard
from video_workbench.workers.asr_engines import onnx_utils
from video_workbench.workers.asr_engines.base import EngineRuntime, normalize_segments

ROOT = Path(__file__).resolve().parents[2]
DEMO_DIR = ROOT / "video_workbench" / "resources" / "demo"


# ---------------------------------------------------- 一、sherpa 加载顺序与 ASCII 路径


def test_sherpa_is_imported_after_onnxruntime(monkeypatch, tmp_path):
    """ensure_sherpa_onnx() 必须**先** import onnxruntime，再 import sherpa。

    顺序不是风格问题：_sherpa_onnx.pyd 按名字找 onnxruntime.dll，先加载的那一份赢。
    System32 里是 1.17.1，抢到就 0xC0000005（D7.4 硬坑 ①）。

    这里不 import 真的 sherpa（会拉 700 MB 模型目录的依赖），而是自己当 meta_path
    上的 finder 现场造两个模块：判据是**真的 import 语句的执行顺序**，不是能不能
    import。已经 import 过的名字命中 sys.modules、绕过 finder，所以两个名字都先从
    sys.modules 摘掉，否则这条会假绿（现读的第一次失败就是这么来的）。
    """
    order: list[str] = []

    class _Loader:
        def __init__(self, name):
            self.name = name

        def create_module(self, spec):
            module = type(sys)(self.name)
            module.__file__ = str(tmp_path / self.name / "__init__.py")
            return module

        def exec_module(self, module):
            return None

    class _Finder:
        def find_spec(self, name, path=None, target=None):
            if name in ("onnxruntime", "sherpa_onnx"):
                order.append(name)
                import importlib.machinery as _machinery

                return _machinery.ModuleSpec(name, _Loader(name), is_package=True)
            return None

    for name in ("onnxruntime", "sherpa_onnx"):
        monkeypatch.delitem(sys.modules, name, raising=False)
    monkeypatch.setattr(sys, "meta_path", [_Finder(), *sys.meta_path])
    monkeypatch.setattr(onnx_utils, "_REGISTERED_DIRS", set())
    monkeypatch.setattr(onnx_utils, "_DLL_DIR_HANDLES", [])

    got = onnx_utils.ensure_sherpa_onnx()

    assert got.__name__ == "sherpa_onnx"
    assert order == ["onnxruntime", "sherpa_onnx"], f"import 顺序反了：{order}"
    # 造出来的两个模块不许漏进后续用例
    monkeypatch.delitem(sys.modules, "onnxruntime", raising=False)
    monkeypatch.delitem(sys.modules, "sherpa_onnx", raising=False)


def test_dll_dir_is_registered_and_the_handle_is_kept(monkeypatch, tmp_path):
    """os.add_dll_directory 的句柄必须留着，否则目录立刻从搜索链上消失。

    这不是理论风险：add_dll_directory 的返回值一被 GC 回收，那个目录就失效。
    所以句柄存进模块级 list，且按路径去重——重复调用不该把同一个目录挂 N 次。
    """
    capi = tmp_path / "onnxruntime" / "capi"
    capi.mkdir(parents=True)
    fake_ort = type(sys)("onnxruntime")
    fake_ort.__file__ = str(tmp_path / "onnxruntime" / "__init__.py")
    monkeypatch.setitem(sys.modules, "onnxruntime", fake_ort)
    monkeypatch.setitem(sys.modules, "sherpa_onnx", type(sys)("sherpa_onnx"))
    monkeypatch.setattr(onnx_utils, "_REGISTERED_DIRS", set())
    monkeypatch.setattr(onnx_utils, "_DLL_DIR_HANDLES", [])

    added: list[str] = []
    sentinel = object()

    def _fake_add(path):
        added.append(str(path))
        return sentinel

    monkeypatch.setattr(onnx_utils.os, "add_dll_directory", _fake_add, raising=False)
    monkeypatch.setattr(onnx_utils.os, "name", "nt")

    onnx_utils.ensure_sherpa_onnx()
    onnx_utils.ensure_sherpa_onnx()

    assert added == [str(capi)], f"注册次数不对（应去重）：{added}"
    assert onnx_utils._DLL_DIR_HANDLES == [sentinel], "句柄没留住 —— 目录会立刻失效"


def test_registering_a_missing_dir_does_not_raise(monkeypatch, tmp_path):
    """目录不在时安静跳过。

    注册不上还有「先 import onnxruntime」那条腿，把它变成异常只会让一台本来能跑
    Whisper 的机器连转都转不了。
    """
    fake_ort = type(sys)("onnxruntime")
    fake_ort.__file__ = str(tmp_path / "nope" / "__init__.py")
    monkeypatch.setitem(sys.modules, "onnxruntime", fake_ort)
    monkeypatch.setitem(sys.modules, "sherpa_onnx", type(sys)("sherpa_onnx"))
    monkeypatch.setattr(onnx_utils, "_REGISTERED_DIRS", set())
    monkeypatch.setattr(onnx_utils, "_DLL_DIR_HANDLES", [])

    def _boom(path):
        raise OSError("注册失败")

    monkeypatch.setattr(onnx_utils.os, "add_dll_directory", _boom, raising=False)
    monkeypatch.setattr(onnx_utils.os, "name", "nt")

    assert onnx_utils.ensure_sherpa_onnx() is not None
    assert onnx_utils._DLL_DIR_HANDLES == []


def test_an_ascii_path_is_returned_untouched():
    """纯 ASCII 直返，不碰磁盘、不复制。"""
    assert onnx_utils.ascii_safe_path("C:/ascii-only/bpe.vocab") == "C:/ascii-only/bpe.vocab"


def test_a_non_ascii_path_is_copied_to_an_ascii_folder(tmp_path, monkeypatch):
    """非 ASCII 路径必须变成一条真的纯 ASCII 路径，且指向同一份内容。

    判据不能只测「返回了字符串」：sherpa 的 Open vocab file failed 只看**最终传给
    它的那个路径**。所以断言落在「返回的路径是纯 ASCII 且内容一致」上。

    短路径那条腿（_short_path）在这里被掐掉：它在真 Windows 上常常能成，
    要单独测复制那条腿就得先让它失败。落点用系统临时区——它在本机是纯 ASCII，
    而 pytest 的 tmp_path 恰好不是（仓库目录名带全角括号），拿它当落点测不出东西。
    """
    cn_dir = tmp_path / "模型"
    cn_dir.mkdir()
    vocab = cn_dir / "bpe.vocab"
    vocab.write_bytes(b"a 1\nb 2\n")

    out_dir = Path(tempfile.mkdtemp(prefix="wb-ascii-out-"))
    try:
        monkeypatch.setattr(onnx_utils, "_short_path", lambda _p: "")
        got = onnx_utils.ascii_safe_path(vocab, tmp_dir=out_dir, name="bpe.vocab")

        assert got != str(vocab), "非 ASCII 路径被原样返回了"
        assert got.isascii(), f"回退路径仍非 ASCII：{got}"
        assert Path(got).read_bytes() == vocab.read_bytes(), "复制出来的内容不一致"
    finally:
        shutil.rmtree(out_dir, ignore_errors=True)


def test_ascii_safe_path_never_raises_on_junk():
    assert onnx_utils.ascii_safe_path("") == ""
    assert onnx_utils.ascii_safe_path(None) == ""
    # 不存在的非 ASCII 路径：复制不出来就返回原路径，不抛
    got = onnx_utils.ascii_safe_path("C:/不存在的目录/x.vocab")
    assert isinstance(got, str) and got


# ------------------------------------------------------------ 二、切块上限与参数


class _FakeAudio(list):
    """够 chunk_audio / 切片用的最小音频形状（只用到 len 与切片）。"""


def _audio(seconds: float, rate: int = 16000) -> _FakeAudio:
    return _FakeAudio([0.0] * int(seconds * rate))


def test_chunk_audio_splits_at_the_limit_and_offsets_are_monotonic():
    audio = _audio(45.0)
    pieces = onnx_utils.chunk_audio(audio, max_speech_duration_s=20.0)

    assert len(pieces) == 3, f"45 s 按 20 s 切应该是 3 片，实际 {len(pieces)}"
    assert [round(start, 3) for start, _ in pieces] == [0.0, 20.0, 40.0]
    assert all(len(chunk) <= 20 * 16000 for _, chunk in pieces)


def test_chunk_audio_adds_the_parent_offset():
    """片内相对时间必须叠加外层起点，否则拼回全局时间轴全体前移。"""
    pieces = onnx_utils.chunk_audio(_audio(30.0), max_speech_duration_s=20.0, offset_s=100.0)
    assert [round(start, 3) for start, _ in pieces] == [100.0, 120.0]


def test_vad_false_falls_back_to_fixed_chunking():
    """vad=False 是「VAD 判整段没语音」那条回退腿，必须能独立工作。"""
    pieces = onnx_utils.segment_speech_vad(_audio(25.0), vad=False, max_speech_duration_s=20.0)
    assert len(pieces) == 2
    assert all(len(chunk) <= 20 * 16000 for _, chunk in pieces)


def test_every_vad_piece_is_forced_under_the_twenty_second_ceiling(monkeypatch):
    """**这条是硬保证。**

    VAD 自己可能吐一个 60 s 的段（max_speech 分支只在最后一段静音处切），二次定长
    切分必须把它压到 20 s 以内——否则 transducer 提前截断，尾部整段丢失。
    """
    monkeypatch.setattr(onnx_utils, "_vad_spans", lambda *a, **k: [(0.0, 60.0)])
    pieces = onnx_utils.segment_speech_vad(_audio(60.0), vad=True, max_speech_duration_s=20.0)

    assert len(pieces) == 3
    assert max(len(chunk) for _, chunk in pieces) <= 20 * 16000
    assert [round(start, 3) for start, _ in pieces] == [0.0, 20.0, 40.0]


def test_the_vad_defaults_match_the_measured_parameters(monkeypatch):
    """min_silence_duration_ms=600 是实测值：0.3 s 时正文 WER 5.15%，0.6 s 时 2.49%。

    判据落在**传给 VadOptions 的值**上，不是「函数能跑」——参数被改回默认 2000 或
    改回 300 都会让 WER 变差，而代码照样跑得好好的。
    """
    seen: dict[str, object] = {}

    class _Options:
        def __init__(self, **kwargs):
            seen.update(kwargs)

    def _fake_timestamps(audio, options, sampling_rate=16000):
        return [{"start": 0, "end": int(len(audio))}]

    fake_vad = type(sys)("faster_whisper.vad")
    fake_vad.VadOptions = _Options
    fake_vad.get_speech_timestamps = _fake_timestamps
    fake_fw = type(sys)("faster_whisper")
    fake_fw.vad = fake_vad
    monkeypatch.setitem(sys.modules, "faster_whisper", fake_fw)
    monkeypatch.setitem(sys.modules, "faster_whisper.vad", fake_vad)

    onnx_utils.segment_speech_vad(_audio(5.0), vad=True, max_speech_duration_s=20.0)

    assert seen["min_silence_duration_ms"] == 600
    assert seen["max_speech_duration_s"] == 20.0
    assert seen["min_speech_duration_ms"] == 250


# ------------------------------------------------ 三、子词合词与段组装


def test_subword_tokens_merge_into_words_on_the_boundary_marker():
    """边界标记开头的片段开新词，否则拼到当前词上。"""
    from video_workbench.workers.asr_engines.parakeet import words_from_subword_tokens

    tokens = ["\u2581Hel", "lo", "\u2581world"]
    words = words_from_subword_tokens(tokens, [0.0, 0.2, 0.5], [0.2, 0.3, 0.4])

    assert [w["text"] for w in words] == [" Hello", " world"]
    assert words[0]["start_ms"] == 0 and words[0]["end_ms"] == 500
    assert words[1]["start_ms"] == 500


def test_punctuation_attaches_to_the_previous_word():
    """标点片段不带边界标记，天然归附到前一个词上——这是要的，不是 bug。"""
    from video_workbench.workers.asr_engines.parakeet import words_from_subword_tokens

    words = words_from_subword_tokens(
        ["\u2581Hi", ",", "\u2581there"], [0.0, 0.3, 0.6], [0.3, 0.05, 0.3]
    )
    assert [w["text"] for w in words] == [" Hi,", " there"]


def test_the_slice_offset_is_added_to_every_word():
    """片内时间是相对的；拼回全局时间轴必须叠加片起点。

    这条不测会漏：单看一片时时间轴永远从 0 开始，看不出错，而全片字幕会整体前移。
    """
    from video_workbench.workers.asr_engines.parakeet import words_from_subword_tokens

    words = words_from_subword_tokens(
        ["\u2581a", "\u2581b"], [0.0, 0.5], [0.5, 0.5], offset_s=120.0
    )
    assert [w["start_ms"] for w in words] == [120000, 120500]


def test_words_are_monotonic_and_never_overlap():
    """相邻片段偶有 10 到 20 ms 交叠；那种交叠在 subtitles.qc() 里算 overlap error。"""
    from video_workbench.workers.asr_engines.parakeet import words_from_subword_tokens

    words = words_from_subword_tokens(
        ["\u2581a", "\u2581b", "\u2581c"],
        [0.0, 0.9, 0.95],
        [1.0, 1.0, 1.0],
    )
    for prev, cur in zip(words, words[1:]):
        assert cur["start_ms"] >= prev["end_ms"], f"词重叠：{prev} 到 {cur}"
    assert all(w["end_ms"] > w["start_ms"] for w in words), "出现零或负时长词"


def test_zero_durations_do_not_produce_zero_length_words():
    """sherpa 偶尔给 0 时长；直接拿 ts 当 end 会产生零长度词（qc 记成负时长）。"""
    from video_workbench.workers.asr_engines.parakeet import words_from_subword_tokens

    words = words_from_subword_tokens(["\u2581a"], [1.0], [0.0])
    assert words[0]["end_ms"] > words[0]["start_ms"]
    assert words[0]["end_ms"] - words[0]["start_ms"] >= 20


def test_segments_respect_the_span_and_char_caps():
    from video_workbench.workers.asr_engines import parakeet

    words = [{"start_ms": i * 1000, "end_ms": i * 1000 + 900, "text": f" w{i}"} for i in range(20)]
    segs = parakeet.segments_from_words(words)

    assert segs, "一个词都没分出去"
    for seg in segs:
        assert seg["end_ms"] - seg["start_ms"] <= parakeet.SEGMENT_MAX_SPAN_MS
        assert len(seg["text"]) <= parakeet.SEGMENT_MAX_CHARS
        assert seg["words"], "空段不该出现"


def test_cjk_segment_text_has_no_inner_spaces():
    """中文词之间插空格是纯脏数据，下游按字数切分时还会被算进长度。"""
    from video_workbench.workers.asr_engines.parakeet import segment_text

    assert segment_text([{"text": "第一"}, {"text": "句话"}]) == "第一句话"
    assert segment_text([{"text": " the"}, {"text": " end"}]) == "the end"


def test_normalize_segments_accepts_the_engine_output_unchanged():
    """引擎不排 seq，normalize_segments 统一排 1-based 连续编号（D5.3）。"""
    from video_workbench.workers.asr_engines.parakeet import segments_from_words

    words = [
        {"start_ms": 0, "end_ms": 400, "text": " Hello"},
        {"start_ms": 400, "end_ms": 900, "text": " world"},
    ]
    got = normalize_segments(segments_from_words(words))

    assert [w["seq"] for w in got[0]["words"]] == [1, 2]
    assert got[0]["text"] == "Hello world"


# ------------------------------------------------------ 四、热词腿与解码方式选择


class _FakeStream:
    def __init__(self, tokens, timestamps, durations, text):
        self.result = type(
            "R",
            (),
            {"tokens": tokens, "timestamps": timestamps, "durations": durations, "text": text},
        )()
        self.accepted: list = []

    def accept_waveform(self, rate, samples):
        self.accepted.append((rate, len(samples)))


class _FakeRecognizer:
    def __init__(self, tokens=("\u2581Hello",), timestamps=(0.0,), durations=(0.4,)):
        self.tokens = list(tokens)
        self.timestamps = list(timestamps)
        self.durations = list(durations)
        self.streams: list[_FakeStream] = []

    def create_stream(self):
        stream = _FakeStream(self.tokens, self.timestamps, self.durations, "Hello")
        self.streams.append(stream)
        return stream

    def decode_stream(self, stream):
        return None


class _FakeSherpa:
    """记录 from_transducer 收到的关键字；OfflineRecognizer 只是挂靠点。

    额外记一条 ``hotword_bytes``：热词文件写在引擎的临时工作目录里，transcribe
    返回前就被 rmtree 掉了，所以「文件写没写出来」只能在**调用当刻**读，
    事后再去 is_file() 一定是 False（那不是 bug，是生命周期）。
    """

    def __init__(self, recognizer):
        self.calls: list[dict] = []
        self.hotword_bytes: bytes | None = None
        self.OfflineRecognizer = type("OR", (), {"from_transducer": self._make})
        self._recognizer = recognizer

    def _make(self, **kwargs):
        self.calls.append(dict(kwargs))
        raw = kwargs.get("hotwords_file")
        if raw:
            try:
                self.hotword_bytes = Path(raw).read_bytes()
            except OSError:
                self.hotword_bytes = None
        return self._recognizer


def _spec(tmp_path: Path, **extra):
    model = tmp_path / "parakeet"
    model.mkdir(exist_ok=True)
    for name in ("encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"):
        (model / name).write_bytes(b"x")
    payload = {
        "audio": str(tmp_path / "a.wav"),
        "model_path": str(model),
        "model": "parakeet-tdt-0.6b-v3",
        "engine": "parakeet",
        "language": "",
        "hotwords": [],
        "vad": True,
        "duration_ms": 0,
    }
    payload.update(extra)
    return payload


def _runtime(audio_seconds: float = 2.0) -> EngineRuntime:
    events: list[dict] = []
    return EngineRuntime(
        emit=events.append,
        load_audio=lambda *_a, **_k: _audio(audio_seconds),
        cpu_limit=lambda: 4,
    )


def test_no_hotwords_keeps_greedy_search(tmp_path, monkeypatch):
    """空热词**不许**开 beam search：它只会更慢，命中一点不变。"""
    from video_workbench.workers.asr_engines import parakeet

    fake = _FakeSherpa(_FakeRecognizer())
    monkeypatch.setattr(parakeet, "ensure_sherpa_onnx", lambda: fake)
    monkeypatch.setattr(parakeet, "_segment_speech_vad", lambda *a, **k: [(0.0, _audio(1.0))])

    parakeet.ParakeetEngine().transcribe(_spec(tmp_path), _runtime())

    kwargs = fake.calls[0]
    assert kwargs["decoding_method"] == "greedy_search"
    assert "hotwords_file" not in kwargs
    assert kwargs["provider"] == "cpu", "这条腿必须纯 CPU（零 CUDA 运行时）"
    assert kwargs["model_type"] == "nemo_transducer"


def test_hotwords_switch_to_beam_search_with_an_ascii_bpe_vocab(tmp_path, monkeypatch):
    """有热词时必须 modified_beam_search + modeling_unit=bpe，且两条路径都是 ASCII。

    中文路径下 sherpa 报 Open vocab file failed（D7.4 硬坑 ③ 后半段），所以判据要
    落在**传给它的那个字符串**上，不是「文件存在」。
    """
    from video_workbench.workers.asr_engines import parakeet

    model = tmp_path / "中文模型目录"
    model.mkdir()
    for name in ("encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"):
        (model / name).write_bytes(b"x")
    (model / "bpe.vocab").write_bytes(b"a 1\n")

    fake = _FakeSherpa(_FakeRecognizer())
    monkeypatch.setattr(parakeet, "ensure_sherpa_onnx", lambda: fake)
    monkeypatch.setattr(parakeet, "_segment_speech_vad", lambda *a, **k: [(0.0, _audio(1.0))])

    spec = _spec(tmp_path, hotwords=["LibriVox", "Austen"])
    spec["model_path"] = str(model)
    parakeet.ParakeetEngine().transcribe(spec, _runtime())

    kwargs = fake.calls[0]
    assert kwargs["decoding_method"] == "modified_beam_search"
    assert kwargs["modeling_unit"] == "bpe"
    assert kwargs["bpe_vocab"].isascii(), f"bpe_vocab 仍非 ASCII：{kwargs['bpe_vocab']}"
    assert kwargs["hotwords_file"].isascii(), f"热词文件路径仍非 ASCII：{kwargs['hotwords_file']}"
    assert kwargs["hotwords_score"] == 2.0
    # 热词文件在调用当刻必须真的存在且一行一条（临时目录随后就被 rmtree）
    assert fake.hotword_bytes == b"LibriVox\nAusten\n", f"热词文件内容不对：{fake.hotword_bytes!r}"


def test_missing_bpe_vocab_falls_back_to_greedy_and_says_so(tmp_path, monkeypatch):
    """缺 bpe.vocab 时开 beam search 只会更慢；退回 greedy 并在日志里说清原因。"""
    from video_workbench.workers.asr_engines import parakeet

    events: list[dict] = []
    runtime = EngineRuntime(
        emit=events.append,
        load_audio=lambda *_a, **_k: _audio(1.0),
        cpu_limit=lambda: 4,
    )
    fake = _FakeSherpa(_FakeRecognizer())
    monkeypatch.setattr(parakeet, "ensure_sherpa_onnx", lambda: fake)
    monkeypatch.setattr(parakeet, "_segment_speech_vad", lambda *a, **k: [(0.0, _audio(1.0))])

    out = parakeet.ParakeetEngine().transcribe(_spec(tmp_path, hotwords=["LibriVox"]), runtime)

    assert fake.calls[0]["decoding_method"] == "greedy_search"
    assert "hotwords_unavailable" in out["notes"]
    assert any("bpe.vocab" in str(e.get("message", "")) for e in events)


def test_hotwords_file_is_one_per_line_with_lf_only(tmp_path):
    """sherpa 的 hotwords_file 是每行一条，且行尾必须是裸 LF。

    两件事都会静默失败：写成逗号串时它把整行当一个词；Windows 上 write_text 默认把
    \n 翻成 \r\n，而 sherpa 是 C++ 读文件按 \n 切行，粘在词尾的 \r 让热词一条也命中
    不了，日志里什么都不报。所以这里读**原始字节**，不用 read_text（它会把 CRLF 折成
    LF，正好把这条腿测没）。
    """
    from video_workbench.workers.asr_engines.parakeet import write_hotwords_file

    folder = tmp_path / "hw"
    path = write_hotwords_file(["LibriVox", " Austen ", ""], folder)

    assert Path(path).read_bytes() == b"LibriVox\nAusten\n"
    assert write_hotwords_file([], folder) == ""


def test_empty_vad_result_triggers_a_fallback_pass(tmp_path, monkeypatch):
    """VAD 判整段没语音时必须关 VAD 重跑一次并记 vad_fallback。

    不这么做的话，唱歌、说唱、强 BGM 素材永远转不出东西（Whisper 侧同一条经验）。
    """
    from video_workbench.workers.asr_engines import parakeet

    fake = _FakeSherpa(_FakeRecognizer(tokens=(), timestamps=(), durations=()))
    monkeypatch.setattr(parakeet, "ensure_sherpa_onnx", lambda: fake)
    seen: list[bool] = []

    def _slice(audio, *, vad, **_kw):
        seen.append(vad)
        return [(0.0, _audio(1.0))]

    monkeypatch.setattr(parakeet, "_segment_speech_vad", _slice)

    out = parakeet.ParakeetEngine().transcribe(_spec(tmp_path), _runtime())

    assert seen == [True, False], f"回退腿没跑：{seen}"
    assert "vad_fallback" in out["notes"]
    assert out["segments"] == []


def test_vad_failure_degrades_to_fixed_chunking_instead_of_failing(tmp_path, monkeypatch):
    """VAD 起不来（缺模型或依赖）不该让整条转录失败——它是优化，不是前提。"""
    from video_workbench.workers.asr_engines import parakeet

    fake = _FakeSherpa(_FakeRecognizer())
    monkeypatch.setattr(parakeet, "ensure_sherpa_onnx", lambda: fake)

    def _boom(audio, *, vad, **_kw):
        if vad:
            raise RuntimeError("VAD 模型缺失")
        return [(0.0, _audio(1.0))]

    monkeypatch.setattr(parakeet, "_segment_speech_vad", _boom)

    out = parakeet.ParakeetEngine().transcribe(_spec(tmp_path), _runtime())

    assert "vad_unavailable" in out["notes"]
    assert out["segments"], "退回定长切块后应当还能出段"


def test_a_language_outside_the_supported_list_is_logged_but_not_switched(tmp_path, monkeypatch):
    """**不私自切 Whisper。** 静默换引擎会让用户以为 Parakeet 的中文能用（D5.1）。

    判据两半：日志里说了不支持，且设备仍是 cpu（没有偷偷换到别的腿）。
    """
    from video_workbench.workers.asr_engines import parakeet

    events: list[dict] = []
    runtime = EngineRuntime(
        emit=events.append,
        load_audio=lambda *_a, **_k: _audio(1.0),
        cpu_limit=lambda: 4,
    )
    fake = _FakeSherpa(_FakeRecognizer())
    monkeypatch.setattr(parakeet, "ensure_sherpa_onnx", lambda: fake)
    monkeypatch.setattr(parakeet, "_segment_speech_vad", lambda *a, **k: [(0.0, _audio(1.0))])

    out = parakeet.ParakeetEngine().transcribe(_spec(tmp_path, language="zh"), runtime)

    assert any("只支持英文与欧洲语言" in str(e.get("message", "")) for e in events)
    assert out["device"] == "cpu"
    assert parakeet.ParakeetEngine.name == "parakeet"


def test_the_engine_reports_the_contract_shape(tmp_path, monkeypatch):
    """返回字典必须带 worker 落盘要用的那几个键，且 seq 不在这里排。"""
    from video_workbench.workers.asr_engines import parakeet

    fake = _FakeSherpa(_FakeRecognizer())
    monkeypatch.setattr(parakeet, "ensure_sherpa_onnx", lambda: fake)
    monkeypatch.setattr(parakeet, "_segment_speech_vad", lambda *a, **k: [(0.0, _audio(1.0))])

    out = parakeet.ParakeetEngine().transcribe(_spec(tmp_path), _runtime())

    for key in ("segments", "language", "language_probability", "duration_ms", "elapsed_s"):
        assert key in out, f"缺契约键 {key}"
    assert out["device"] == "cpu" and out["compute_type"] == "int8"
    assert "seq" not in out["segments"][0]["words"][0], "引擎不该自己排 seq"
    # Parakeet 不做语种识别，编一个高置信度会骗人
    assert out["language_probability"] == 0.0


# --------------------------------------------------- 五、双语演示素材与打包接线


def test_the_repository_ships_a_non_empty_english_demo():
    """英文演示素材真的在、非空、且小于 1.5 MB（D7 的 Phase 2 验收项）。"""
    asset = DEMO_DIR / onboard.DEMO_VIDEO_NAME_EN

    assert asset.is_file(), f"英文示例素材不见了：{asset}"
    size = asset.stat().st_size
    assert 0 < size < 1_500_000, f"英文示例素材 {size} B 超出 1.5 MB 上限"


def test_demo_path_picks_the_english_asset_only_for_en_prefixes(monkeypatch):
    """en 前缀走英文版，其余（含空串）走原版。空串必须与原版逐字一致。"""
    monkeypatch.delenv(onboard.DEMO_DIR_ENV, raising=False)

    assert onboard.demo_path().name == onboard.DEMO_VIDEO_NAME
    assert onboard.demo_path("").name == onboard.DEMO_VIDEO_NAME
    assert onboard.demo_path("zh-CN").name == onboard.DEMO_VIDEO_NAME
    assert onboard.demo_path("en-US").name == onboard.DEMO_VIDEO_NAME_EN
    assert onboard.demo_path("en").name == onboard.DEMO_VIDEO_NAME_EN


def test_a_missing_english_asset_falls_back_to_the_original(tmp_path, monkeypatch):
    """英文版不在包里：平滑回退到原版，并把 language 报成实际选中那份。

    这条不是宽容，是必需——打包漏一个 mp4 时英文界面该继续能演示，而不是整块
    素材消失。回退必须**可观测**，所以 language 要跟着变。
    """
    (tmp_path / onboard.DEMO_VIDEO_NAME).write_bytes(b"\x00\x00\x00\x18ftypmp42")
    monkeypatch.setenv(onboard.DEMO_DIR_ENV, str(tmp_path))

    state = onboard.demo_state("en-US")

    assert state["available"] is True
    assert state["path"].endswith(onboard.DEMO_VIDEO_NAME)
    assert state["language"] == "zh", "回退必须可观测，否则界面说不清用的是哪份"


def test_the_report_follows_the_ui_language(clean_env):
    """英文界面汇报英文素材；demo_language 与实际文件一致。"""
    from test_onboard import FakeCfg, FakeGateway

    cfg = FakeCfg(api_key="sk-x")
    # FakeCfg 只带 report() 真读的字段，app 那一支自己挂：语言是这次新接的那根线
    cfg.app = type("App", (), {"language": "en-US"})()
    report = onboard.report(cfg=cfg, gateway=FakeGateway(logged_in=True, who="小村"))

    assert report["demo_language"] == "en"
    assert report["demo_path"].endswith(onboard.DEMO_VIDEO_NAME_EN)
    assert report["demo_available"] is True


def test_demo_import_serves_the_english_asset_to_an_english_ui(service, monkeypatch):
    """英文界面导入的是英文那份；中文界面导入的是原版。

    这条是**引擎配对的根**：英文界面默认引擎是 Parakeet（只支持英文与欧洲语言），
    拿中文语音喂它转出乱码，用户第一次见这个产品就学到「它不准」。
    """
    monkeypatch.setenv("WB_DEMO_DIR", str(onboard.DEMO_DIR))

    class Info:
        duration_ms = 18_000
        width, height, fps, vcodec, acodec = 1280, 720, 30.0, "h264", "aac"

    monkeypatch.setattr(service, "_probe", staticmethod(lambda _p: Info()))
    monkeypatch.setattr(service, "_thumb", staticmethod(lambda _src, _root: None))

    service.cfg.app.language = "en-US"
    payload = service.dispatch("app.demo.import", {})["data"]

    assert payload["language"] == "en"
    assert payload["name"] == onboard.DEMO_VIDEO_NAME_EN.rsplit(".", 1)[0]


def test_demo_import_keeps_the_chinese_default_for_a_zero_arg_call(service, monkeypatch):
    """零参调用在中文界面下拿原版——加参数不许改既有行为。"""
    monkeypatch.setenv("WB_DEMO_DIR", str(onboard.DEMO_DIR))

    class Info:
        duration_ms = 18_000
        width, height, fps, vcodec, acodec = 1280, 720, 30.0, "h264", "aac"

    monkeypatch.setattr(service, "_probe", staticmethod(lambda _p: Info()))
    monkeypatch.setattr(service, "_thumb", staticmethod(lambda _src, _root: None))

    payload = service.dispatch("app.demo.import", {})["data"]

    assert payload["language"] == "zh"
    assert payload["name"] == onboard.DEMO_VIDEO_NAME.rsplit(".", 1)[0]


def test_the_sidecar_spec_collects_sherpa_and_the_engine_modules():
    """spec 少一条 hiddenimport，冻结态选 parakeet 就报 UNSUPPORTED（源码态一切正常）。"""
    text = (ROOT / "video_workbench_sidecar.spec").read_text(encoding="utf-8")

    assert '"sherpa_onnx"' in text, "spec 的 _WANT 没收录 sherpa_onnx"
    for name in (
        "video_workbench.workers.asr_engines",
        "video_workbench.workers.asr_engines.onnx_utils",
        "video_workbench.workers.asr_engines.parakeet",
    ):
        assert name in text, f"spec 缺 hiddenimport：{name}"


def test_requirements_declare_sherpa_with_a_version_floor():
    lines = [
        line.split("#", 1)[0].strip()
        for line in (ROOT / "requirements-wb.txt").read_text(encoding="utf-8").splitlines()
    ]
    declared = [line for line in lines if line.lower().startswith("sherpa-onnx")]

    assert declared, f"requirements-wb.txt 里没有 sherpa-onnx；实际：{lines}"
    assert any(">=" in item for item in declared), f"没钉版本下限：{declared}"


def test_every_engine_declares_how_hotword_overflow_behaves():
    """三档必须全覆盖：超限「没用」「变慢」「截断音频」是三件不同的事。"""
    from video_workbench.infra import models as models_mod

    kinds = {spec.engine: spec.capabilities.get("hotwords_limit_kind") for spec in models_mod.SPECS}
    assert kinds == {
        "faster-whisper": "best_effort",
        "parakeet": "slow_down",
        "qwen3-asr": "hard_cut",
    }, kinds


def test_the_accept_script_gates_the_sherpa_native_module(tmp_path):
    """随包判据：pyd 与 onnxruntime 缺一就红，且说明里点名缺的是哪条。"""
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "wb_accept_module_p2", ROOT / "scripts" / "accept_desktop_package.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    sidecar = tmp_path / "sidecar"
    ok, note = module.check_sidecar_sherpa(sidecar)
    assert ok is False and "sherpa_onnx" in note

    lib = sidecar / "_internal" / "sherpa_onnx" / "lib"
    lib.mkdir(parents=True)
    ok, note = module.check_sidecar_sherpa(sidecar)
    assert ok is False and ".pyd" in note, f"空壳目录被判通过：{note}"

    (lib / "_sherpa_onnx.cp314-win_amd64.pyd").write_bytes(b"\x00fake")
    ok, note = module.check_sidecar_sherpa(sidecar)
    assert ok is False and "onnxruntime" in note, "缺 onnxruntime 却判通过（会 0xC0000005）"

    capi = sidecar / "_internal" / "onnxruntime" / "capi"
    capi.mkdir(parents=True)
    (capi / "onnxruntime.dll").write_bytes(b"\x00fake")
    ok, note = module.check_sidecar_sherpa(sidecar)
    assert ok is True, note
    assert "_sherpa_onnx.cp314-win_amd64.pyd" in note


# ------------------------------------------- 六、跨切片时间戳（回归：段/词全局不重叠）


class _SeqRecognizer:
    """按片返回不同结果的识别器。

    `_FakeRecognizer` 每片吐同一份 token，测不出「第 k 片末词越过第 k+1 片起点」
    这种形状——而它恰恰是真实长音频里最常见的那一种。
    """

    def __init__(self, per_slice):
        self.per_slice = list(per_slice)
        self.calls = 0

    def create_stream(self):
        tokens, stamps, durs = self.per_slice[min(self.calls, len(self.per_slice) - 1)]
        self.calls += 1
        return _FakeStream(list(tokens), list(stamps), list(durs), "x")

    def decode_stream(self, stream):
        return None


def test_a_word_that_spills_past_the_next_slice_start_does_not_overlap():
    """**这条守的是 qc 的红点。**

    第 1 片末词 `ts=19.95s / duration=0.30s` ⇒ end 被推延到 20.25 s；第 2 片的
    `offset_s` 是 20.0 s、首词 `ts=0.0` ⇒ start 20.0 s。拼接后就是
    `words[1].start_ms(20000) < words[0].end_ms(20250)`。片内单调挡不住它，
    `subtitles.qc()` 会把它记成 overlap error —— 用户看到的是字幕标红。
    """
    from video_workbench.core.subtitles import qc
    from video_workbench.workers.asr_engines import parakeet

    recognizer = _SeqRecognizer(
        [
            (["\u2581one"], [19.95], [0.30]),
            (["\u2581two"], [0.0], [0.10]),
        ]
    )
    slices = [(0.0, _audio(20.0)), (20.0, _audio(20.0))]
    words, empty = parakeet.ParakeetEngine()._decode(recognizer, slices, runtime=_runtime())

    assert empty == 0
    assert len(words) == 2, words
    for prev, cur in zip(words, words[1:]):
        assert cur["start_ms"] >= prev["end_ms"], f"跨片词重叠：{prev} 到 {cur}"
    assert all(w["end_ms"] > w["start_ms"] for w in words), "出现零或负时长词"

    segs = parakeet.segments_from_words(words)
    for prev, cur in zip(segs, segs[1:]):
        assert cur["start_ms"] >= prev["end_ms"], f"跨段重叠：{prev} 到 {cur}"
    kinds = [item["kind"] for item in qc(segs)]
    assert "overlap" not in kinds, f"qc 仍报 overlap：{qc(segs)}"


def test_a_segment_never_starts_before_the_previous_segment_ends():
    """段这一层的钳制必须相对 `last_end`，不是相对 `last_start`。

    只判 last_start 时，后一段可以整段落在前一段的时间窗里（start 大于上一段
    start、却小于它的 end），而 qc 判的正是 `start - prev.end`。这里直接喂
    手工构造的重叠词，绕开 `clamp_words` 的下游保护，逼段这一层自己站住。
    """
    from video_workbench.core.subtitles import qc
    from video_workbench.workers.asr_engines import parakeet

    # 必须让**分组真的断成两段**，否则这条用例退化成恒真（一段永远不重叠）。
    # 断段靠跨度上限：w0..w1 共 11.5 s 留在第一组，w2 让跨度冲到 12.5 s 而另起一段，
    # 而 w2 的起点 11400 落在第一段的 [0, 11500) 里 —— 这正是 last_start-only 漏掉的形状。
    words = [
        {"start_ms": 0, "end_ms": 1000, "text": " a"},
        {"start_ms": 1000, "end_ms": 11500, "text": " b"},
        {"start_ms": 11400, "end_ms": 12500, "text": " c"},
    ]
    segs = parakeet.segments_from_words(words)
    assert len(segs) == 2, f"这条用例没有造出两段，判据是空的：{segs}"

    for prev, cur in zip(segs, segs[1:]):
        assert cur["start_ms"] >= prev["end_ms"], f"段重叠：{prev} 到 {cur}"
    assert "overlap" not in [item["kind"] for item in qc(segs)], qc(segs)
    # 段内词的时间窗也要跟着段走，否则「段.start <= 首词.start」在下游变假话。
    for seg in segs:
        assert seg["words"], "空段不该出现"
        assert seg["words"][0]["start_ms"] >= seg["start_ms"]
        assert seg["words"][-1]["end_ms"] <= seg["end_ms"]


# ---------------------------------------- 七、CI import 顺序与本地构建的 sherpa 门禁


def _ci_import_line() -> str:
    """CI 里那条「装完依赖当场 import 一遍」的命令原文。

    **必须认 python -c，不能只认「含 sherpa_onnx 且含 import」。** 这一行旁边
    就有一段解释 D7.4 硬坑 ① 的注释，注释里同时出现 import 与 sherpa_onnx；
    按关键词取第一条会取到注释，于是判据在注释上判顺序 —— 那种判据改代码不会红。
    """
    text = (ROOT / ".github" / "workflows" / "build-windows.yml").read_text(encoding="utf-8")
    hits = [
        line
        for line in text.splitlines()
        if "python -c" in line and "sherpa_onnx" in line and "import" in line
    ]
    assert hits, "CI 里找不到 import sherpa_onnx 的那条 python -c"
    return hits[0]


def test_the_ci_imports_onnxruntime_before_sherpa_onnx():
    """D7.4 硬坑 ①：顺序反了在带 System32 `onnxruntime.dll` 的 Runner 上就是 0xC0000005。

    `import faster_whisper` **不会**在顶层 import onnxruntime（它只在 VAD 路径里懒
    加载，宿主机实测 `onnxruntime in sys.modules` 为 False），所以那一行不能靠它
    顺带把 onnxruntime 拉起来 —— 必须自己显式排在 sherpa_onnx 前面。
    """
    line = _ci_import_line()

    assert "onnxruntime" in line, f"CI 没 import onnxruntime：{line}"
    assert line.index("onnxruntime") < line.index("sherpa_onnx"), (
        f"CI 里 onnxruntime 排在 sherpa_onnx 之后（D7.4 硬坑 ①）：{line}"
    )


def _load_script(name: str):
    """按路径加载 `scripts/` 下的脚本（`scripts/` 不是包，只能这么取）。"""
    import importlib.util

    scripts = str(ROOT / "scripts")
    if scripts not in sys.path:
        sys.path.insert(0, scripts)
    spec = importlib.util.spec_from_file_location(f"wb_script_{name}", ROOT / "scripts" / name)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_the_local_build_gates_the_sherpa_native_module(tmp_path, monkeypatch):
    """阶段 3 必须自己拦缺 pyd / 缺 onnxruntime 的 sidecar。

    只接在「验收脚本」上等于把这道门留在发布之后：本地 `--check` 一路绿，
    装到用户机上选 parakeet 才 0xC0000005。判据复用 accept 那一份（单一真源），
    所以这里断的是「它被调用了、而且否结论真的进了 problems」。
    """
    module = _load_script("build_desktop_release.py")
    sidecar = tmp_path / "sidecar"
    sidecar.mkdir()

    monkeypatch.setattr(module, "check_sidecar_sherpa", lambda _d: (False, "缺 _sherpa_onnx.pyd"))
    bad: list[str] = []
    module.verify_sidecar(bad, sidecar_dir=sidecar)
    assert any("sherpa" in item for item in bad), f"缺原生模块没被拦：{bad}"

    monkeypatch.setattr(module, "check_sidecar_sherpa", lambda _d: (True, "ok"))
    good: list[str] = []
    module.verify_sidecar(good, sidecar_dir=sidecar)
    assert not any("sherpa" in item for item in good), f"在位却报了红：{good}"


def test_the_build_script_reuses_the_accept_scripts_sherpa_check():
    """单一真源：不许在构建脚本里再写一份 glob。"""
    text = (ROOT / "scripts" / "build_desktop_release.py").read_text(encoding="utf-8")

    assert "from accept_desktop_package import check_sidecar_sherpa" in text
    assert "_sherpa_onnx*.pyd" not in text, "构建脚本自己又写了一份 pyd glob（判据该只有一处）"


# --------------------------------- 八、中文用户名 + 关掉 8.3 短名时的最后一步退让


def test_the_public_root_is_a_pure_ascii_decision():
    """`%PUBLIC%` 是退让链的最后一站：它必须是纯 ASCII 的**判断**。

    `public_ascii_root()` 只判断不建目录：建目录是一次可能失败的写盘，
    把它塞进这个纯函数会让「这一站存在吗」和「这一刻写得进去吗」混成同一个 None。
    """
    import os

    root = onnx_utils.public_ascii_root()
    if not str(os.environ.get("PUBLIC") or "").strip():
        assert root is None, "没有 %PUBLIC% 却返回了目录"
        return
    assert root is not None, "%PUBLIC% 在却拿不到落点（中文用户名 + 关短名的机器会退回非 ASCII）"
    assert str(root).isascii(), f"落点仍非 ASCII：{root}"
    assert root.parent.is_dir(), f"%PUBLIC% 本身不在：{root.parent}"
    assert root.name == onnx_utils.PUBLIC_SPILL_NAME


def _ascii_scratch() -> Path | None:
    """找一个**真能建目录**的纯 ASCII 临时区；这台机器上找不到就返回 None。

    为什么不能直接用 `tmp_path`：仓库根是 `videoworkbench（dsh）`
    （全角括号），`tmp_path` 的祖先路径天生非 ASCII，正好把这条用例要复现的
    形状搞没了。
    """
    import os
    import tempfile
    import uuid

    candidates = [Path(tempfile.gettempdir())]
    public = str(os.environ.get("PUBLIC") or "").strip()
    if public:
        candidates.append(Path(public))
    for base in candidates:
        if not str(base).isascii():
            continue
        probe = base / f"wb-ascii-{uuid.uuid4().hex[:8]}"
        try:
            probe.mkdir(parents=True, exist_ok=True)
        except OSError:
            continue
        return probe
    return None


def test_a_non_ascii_temp_dir_falls_back_to_the_public_root(tmp_path, monkeypatch):
    """**这条守的是「中文账户名 + `fsutil 8dot3name set 1`」那台机器。**

    前三步全依赖「临时目录本身是 ASCII」。中文账户名下 `%TEMP%` 带中文，短名被
    整卷关掉时 `_short_path` 返回空 ⇒ 复制出来的仍是带中文的路径。原实现到此为止，
    等于那台机器上热词腿必然 `Open vocab file failed`。
    """
    import shutil as _shutil

    import pytest

    from video_workbench.workers.asr_engines import onnx_utils as mod

    spill = _ascii_scratch()
    if spill is None:
        pytest.skip("这台机器上没有可写的纯 ASCII 临时区，最后一步退让无处可退（环境，不是通过）")
    try:
        src = tmp_path / "中文目录" / "bpe.vocab"
        src.parent.mkdir()
        src.write_bytes(b"a 1\n")
        non_ascii_tmp = tmp_path / "中文临时" / "vocab"

        monkeypatch.setattr(mod, "_short_path", lambda _p: "")
        monkeypatch.setattr(mod, "public_ascii_root", lambda: spill)

        created: list[str] = []
        got = mod.ascii_safe_path(src, tmp_dir=non_ascii_tmp, name="bpe.vocab", created=created)

        assert got.isascii(), f"退让链断裂，仍是非 ASCII：{got}"
        assert Path(got).parent == spill, f"没落到 %PUBLIC% 那一站：{got}"
        assert Path(got).read_bytes() == src.read_bytes(), "副本内容与原件不一致"
        assert created == [got], f"溢出登记簿没记：{created}"
    finally:
        _shutil.rmtree(spill, ignore_errors=True)


def test_the_spilled_copy_is_deleted_after_transcribe(tmp_path, monkeypatch):
    """落在 `work_dir` 之外的副本必须单独删，否则中文用户名机器每次跑都留一份。"""
    from video_workbench.workers.asr_engines import parakeet

    spill_dir = tmp_path / "public-ascii"
    spill_dir.mkdir()
    spilled_files: list[Path] = []

    def _fake_ascii_safe(path, *, tmp_dir=None, name="", created=None):
        target = spill_dir / (name or "copy.bin")
        target.write_bytes(b"x")
        spilled_files.append(target)
        if created is not None:
            created.append(str(target))
        return str(target)

    model = tmp_path / "m"
    model.mkdir()
    for entry in ("encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"):
        (model / entry).write_bytes(b"x")
    (model / "bpe.vocab").write_bytes(b"a 1\n")

    fake = _FakeSherpa(_FakeRecognizer())
    monkeypatch.setattr(parakeet, "ensure_sherpa_onnx", lambda: fake)
    monkeypatch.setattr(parakeet, "ascii_safe_path", _fake_ascii_safe)
    monkeypatch.setattr(parakeet, "_segment_speech_vad", lambda *a, **k: [(0.0, _audio(1.0))])

    spec = _spec(tmp_path, hotwords=["LibriVox"])
    spec["model_path"] = str(model)
    parakeet.ParakeetEngine().transcribe(spec, _runtime())

    assert spilled_files, "这条用例没造出溢出副本，判据是空的"
    assert all(not item.exists() for item in spilled_files), f"溢出副本没删：{spilled_files}"
