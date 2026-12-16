"""Phase 4A：Whisper-tiny LID 三点抽样 + Auto 引擎路由。

**这组用例守的是"崩溃闸"和"零回归"，不是"识别准不准"。** 准确率是 PoC 与宿主机
实测的事（决策档 §7.9 有读数），单测能钉住的是三条不许退的工程约束：

1. **``compute()`` 之前必须夹住下限。** 实测采样点 0/1/2/8/16/40/50/64 一律
   ``0xC0000005``（进程当场死，Python 捕不到），80 起才正常。所以"过短就不调
   ``compute()``"是**崩溃闸**，不是优化——这条用假 sherpa 记调用次数来钉。
2. **单引擎机器必须 0 开销跳过 LID。** D4.3 的原文。钉法是"LID 模块零调用"，
   而不是"结果对不对"——后者在单引擎时恒等，测不出有没有白跑。
3. **手动优先与显式语种静态路由不许被 LID 抢走。** 用户选了引擎就执行它。

其余是形状锁：聚合规则、VAD 门控跳过纯 BGM、缺失与异常安静降级、会话释放、
打包链接线、``recommended_asr`` 中英分流。
"""

from __future__ import annotations

import ast
import types
from pathlib import Path
from typing import Any

import pytest

from video_workbench.core import asr_router as router
from video_workbench.core import onboard as onboard_mod
from video_workbench.core import transcriber as t
from video_workbench.infra import models as models_mod
from video_workbench.infra.db import open_and_migrate
from video_workbench.infra.repo import Repo
from video_workbench.workers.asr_engines import lid as lid_mod

ROOT = Path(__file__).resolve().parents[2]


# ------------------------------------------------ 一、模块顶层懒加载守卫


def test_lid_module_has_no_top_level_optional_imports():
    """``lid.py`` 顶层不许 import numpy / onnxruntime / sherpa_onnx / tokenizers。

    形状照抄 ``test_asr_phase3_qwen3.py`` 的那条守卫。这条链上任何一处顶层
    import 失败，连只跑 Whisper 的机器都起不来——而 LID 还多一条：它被
    ``core/asr_router.py`` 从**父进程**懒加载，父进程本来完全不碰 sherpa。
    """
    banned = {"numpy", "onnxruntime", "sherpa_onnx", "tokenizers"}
    for rel in (
        "video_workbench/workers/asr_engines/lid.py",
        "video_workbench/core/asr_router.py",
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


# ------------------------------------------------------ 二、抽样窗口与聚合


def test_probe_offsets_covers_front_middle_back():
    """三点抽样必须摊到全片前/中/后，不许全挤在开头。"""
    points = lid_mod.probe_offsets(600.0)
    assert len(points) == 3
    starts = [start for start, _stop in points]
    assert starts == sorted(starts)
    assert starts[0] < 120, f"第一点太靠后：{starts[0]}"
    assert 250 <= starts[1] <= 350, f"中点不在中间：{starts[1]}"
    assert starts[2] > 450, f"末点太靠前：{starts[2]}"
    for start, stop in points:
        assert stop - start == pytest.approx(lid_mod.WINDOW_SECONDS)


def test_probe_offsets_handles_short_and_empty_audio():
    """短于一个窗口的素材整段用一次，**不许同一段投三票**凑多数。"""
    assert lid_mod.probe_offsets(5.0) == [(0.0, 5.0)]
    assert lid_mod.probe_offsets(0.0) == []
    assert lid_mod.probe_offsets(-3.0) == []
    # 恰好一个窗口：整段，一点
    assert len(lid_mod.probe_offsets(lid_mod.WINDOW_SECONDS)) == 1


def test_aggregate_prefers_chinese_on_any_vote():
    """中英混杂里只要有一票中文就按中文——用户要的是中文模型。"""
    assert lid_mod.aggregate(["zh", "en", "en"]) == "zh"
    assert lid_mod.aggregate(["en", "yue", "en"]) == "zh"
    assert lid_mod.aggregate(["zh", "zh", "zh"]) == "zh"


def test_aggregate_routes_all_european_to_a_specific_code():
    """全欧语 ⇒ 多数票那个具体码（路由层据此判能否交给 Parakeet）。"""
    assert lid_mod.aggregate(["en", "en", "de"]) == "en"
    assert lid_mod.aggregate(["de", "de", "en"]) == "de"


def test_aggregate_returns_agreement_on_non_european_and_blank_on_dispute():
    assert lid_mod.aggregate(["ja", "ja", "ja"]) == "ja"
    assert lid_mod.aggregate([]) == ""
    assert lid_mod.aggregate(["", "", ""]) == ""
    # 跨语系分歧（一个欧语一个非欧）⇒ 不确定，交给默认引擎
    assert lid_mod.aggregate(["en", "ja"]) == ""


def test_aggregate_reads_the_single_source_language_table(monkeypatch):
    """欧洲语表必须读 ``model_catalog._EUROPEAN``，不许在 lid.py 里抄第二份。

    做法是把它换掉再看行为跟不跟着变：抄了第二份的实现会纹丝不动。
    """
    import video_workbench.infra.model_catalog as catalog

    monkeypatch.setattr(catalog, "_EUROPEAN", ("xx", "yy"))
    assert lid_mod.aggregate(["xx", "yy", "xx"]) == "xx"
    # en 不再算欧洲语，两票 en + 一票 de 就不满足"全欧语"
    assert lid_mod.aggregate(["en", "de"]) == ""


# ------------------------------------------- 三、崩溃闸：短音频不许进 compute


class _FakeLid:
    """假 LID 会话：只记账，不加载任何模型。"""

    def __init__(self, answer: str = "en") -> None:
        self.answer = answer
        self.computed: list[int] = []
        self.streams = 0

    def create_stream(self) -> Any:
        self.streams += 1
        return types.SimpleNamespace(accept_waveform=lambda sr, data: None)

    def compute(self, _stream: Any) -> str:
        self.computed.append(1)
        return self.answer


def test_compute_is_never_called_below_the_crash_threshold():
    """``len(speech) < MIN_SPEECH_SAMPLES`` 时**一次都不许调 compute()**。

    实测 64 采样点会 ``0xC0000005``（进程级崩溃，不是异常）。所以这里断的是
    "调用次数为零"，而不是"返回空串"——后者在真崩的环境里根本跑不到。
    """
    fake = _FakeLid()
    for length in (0, 1, 2, 8, 16, 40, 50, 64, 79, 80, lid_mod.MIN_SPEECH_SAMPLES - 1):
        assert lid_mod._compute(fake, [0.01] * length, 16000) == ""
    assert fake.computed == [], "过短音频仍然调用了 compute()，真机上会 0xC0000005"

    # 阈值本身必须够安全：0.1 s = 1600 采样点，实测 64 崩、80 起正常
    assert lid_mod.MIN_SPEECH_SAMPLES >= 1600


def test_compute_returns_lowercased_code_at_or_above_the_threshold():
    fake = _FakeLid(" ZH ")
    assert lid_mod._compute(fake, [0.01] * lid_mod.MIN_SPEECH_SAMPLES, 16000) == "zh"
    assert len(fake.computed) == 1
    assert fake.streams == 1


def test_compute_swallows_a_failing_session():
    """单窗口失败返回空串，不许把整次语种识别带崩。"""

    class _Boom:
        def create_stream(self):
            raise RuntimeError("session dead")

    assert lid_mod._compute(_Boom(), [0.01] * 16000, 16000) == ""


# ---------------------------------------------- 四、VAD 门控与纯 BGM 跳过


def _sherpa_stub(answers: list[str]) -> tuple[types.SimpleNamespace, list[int]]:
    """装一个假 sherpa_onnx 模块，按顺序吐出 answers。返回 (模块, 调用记录)。"""
    used: list[int] = []

    class _Session:
        def __init__(self, _config: Any) -> None:
            pass

        def create_stream(self) -> Any:
            return types.SimpleNamespace(accept_waveform=lambda sr, data: None)

        def compute(self, _stream: Any) -> str:
            index = len(used)
            used.append(index)
            return answers[index] if index < len(answers) else ""

    class _Whisper:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

    class _Config:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

    module = types.SimpleNamespace(
        SpokenLanguageIdentification=_Session,
        SpokenLanguageIdentificationWhisperConfig=_Whisper,
        SpokenLanguageIdentificationConfig=_Config,
    )
    return module, used


def _fake_audio(seconds: float, *, sample_rate: int = 16000) -> Any:
    import numpy as np

    return np.full(int(seconds * sample_rate), 0.05, dtype=np.float32)


def test_detect_language_skips_windows_without_speech(monkeypatch):
    """VAD 说"没有有效人声"的窗口必须被跳过，不许送进 LID。

    裸 BGM 的实测症状：不过 VAD 时 raw LID 给出 ``la`` / ``km`` 这类噪声答案。
    所以这里让 VAD 对两个窗口返回空、一个返回人声，断言只投出一票。
    """
    module, used = _sherpa_stub(["zh"])
    monkeypatch.setattr(lid_mod, "ensure_sherpa_onnx", lambda: module)
    monkeypatch.setattr(lid_mod, "_model_paths", lambda _root: ("enc.onnx", "dec.onnx"))

    calls: list[float] = []

    def _speech(audio: Any, *, sample_rate: int) -> Any:
        calls.append(len(audio))
        # 第 2 次调用（中间窗口）给人声，其余当纯 BGM
        if len(calls) == 2:
            return _fake_audio(9.0, sample_rate=sample_rate)
        return _fake_audio(0.0, sample_rate=sample_rate)

    monkeypatch.setattr(lid_mod, "_speech_of", _speech)

    result = lid_mod.detect_language(
        "ignored.wav",
        models_root="unused",
        decode=lambda _p: _fake_audio(600.0),
    )
    assert result["language"] == "zh"
    assert result["windows"] == 1
    assert result["skipped"] == 2
    assert result["reason"] == ""
    assert used == [0], "被 VAD 跳过的窗口仍然进了 compute()"


def test_detect_language_reports_no_speech_when_every_window_is_music(monkeypatch):
    """全片无有效人声（纯 BGM / 静音）⇒ 空结论 + reason=no_speech，且不加载模型。"""
    module, used = _sherpa_stub(["la"])
    monkeypatch.setattr(lid_mod, "ensure_sherpa_onnx", lambda: module)
    monkeypatch.setattr(lid_mod, "_model_paths", lambda _root: ("enc.onnx", "dec.onnx"))
    monkeypatch.setattr(
        lid_mod,
        "_speech_of",
        lambda audio, *, sample_rate: _fake_audio(0.0, sample_rate=sample_rate),
    )

    result = lid_mod.detect_language(
        "ignored.wav", models_root="unused", decode=lambda _p: _fake_audio(300.0)
    )
    assert result["language"] == ""
    assert result["windows"] == 0
    assert result["reason"] == "no_speech"
    assert used == [], "没有有效人声却仍然建了会话"


def test_detect_language_degrades_quietly_when_model_is_missing(monkeypatch):
    """模型没下载 ⇒ reason=model_missing、空结论，**不抛**。"""
    monkeypatch.setattr(lid_mod, "_model_paths", lambda _root: None)
    monkeypatch.setattr(
        lid_mod,
        "_speech_of",
        lambda audio, *, sample_rate: _fake_audio(9.0, sample_rate=sample_rate),
    )
    said: list[str] = []
    result = lid_mod.detect_language(
        "ignored.wav",
        models_root="unused",
        log=said.append,
        decode=lambda _p: _fake_audio(60.0),
    )
    assert result["language"] == ""
    assert result["reason"] == "model_missing"
    assert said and "没下载" in said[0]


def test_detect_language_degrades_quietly_when_decode_fails():
    def _boom(_path: Any) -> Any:
        raise OSError("no such file")

    result = lid_mod.detect_language("missing.wav", models_root="unused", decode=_boom)
    assert result["language"] == ""
    assert result["reason"] == "decode_failed"


def test_detect_language_degrades_quietly_when_runtime_is_unavailable(monkeypatch):
    monkeypatch.setattr(lid_mod, "_model_paths", lambda _root: ("enc.onnx", "dec.onnx"))
    monkeypatch.setattr(
        lid_mod,
        "_speech_of",
        lambda audio, *, sample_rate: _fake_audio(9.0, sample_rate=sample_rate),
    )

    def _boom() -> Any:
        raise RuntimeError("sherpa missing")

    monkeypatch.setattr(lid_mod, "ensure_sherpa_onnx", _boom)
    result = lid_mod.detect_language(
        "ignored.wav", models_root="unused", decode=lambda _p: _fake_audio(60.0)
    )
    assert result["language"] == ""
    assert result["reason"] == "runtime_unavailable"


def test_detect_language_degrades_quietly_when_inference_raises(monkeypatch):
    """推理抛异常 ⇒ reason=inference_failed，**不向上抛**（D4.2 静默回退）。"""

    class _Boom:
        def __init__(self, _config: Any) -> None:
            raise RuntimeError("cannot load model")

    module = types.SimpleNamespace(
        SpokenLanguageIdentification=_Boom,
        SpokenLanguageIdentificationWhisperConfig=lambda **kw: kw,
        SpokenLanguageIdentificationConfig=lambda **kw: kw,
    )
    monkeypatch.setattr(lid_mod, "ensure_sherpa_onnx", lambda: module)
    monkeypatch.setattr(lid_mod, "_model_paths", lambda _root: ("enc.onnx", "dec.onnx"))
    monkeypatch.setattr(
        lid_mod,
        "_speech_of",
        lambda audio, *, sample_rate: _fake_audio(9.0, sample_rate=sample_rate),
    )
    result = lid_mod.detect_language(
        "ignored.wav", models_root="unused", decode=lambda _p: _fake_audio(60.0)
    )
    assert result["language"] == ""
    assert result["reason"] == "inference_failed"


def test_detect_language_releases_the_session(monkeypatch):
    """会话必须在**推理栈帧退出时**就释放（没有 close()，只能靠丢引用 + gc）。"""
    module, _used = _sherpa_stub(["en", "en", "en"])
    monkeypatch.setattr(lid_mod, "ensure_sherpa_onnx", lambda: module)
    monkeypatch.setattr(lid_mod, "_model_paths", lambda _root: ("enc.onnx", "dec.onnx"))
    monkeypatch.setattr(
        lid_mod,
        "_speech_of",
        lambda audio, *, sample_rate: _fake_audio(9.0, sample_rate=sample_rate),
    )

    collected: list[int] = []
    real_collect = lid_mod.gc.collect

    def _counting_collect(*args: Any, **kwargs: Any) -> Any:
        collected.append(1)
        return real_collect(*args, **kwargs)

    monkeypatch.setattr(lid_mod.gc, "collect", _counting_collect)

    result = lid_mod.detect_language(
        "ignored.wav", models_root="unused", decode=lambda _p: _fake_audio(60.0)
    )
    assert result["language"] == "en"
    assert collected, "退出时没有 gc.collect()，会话会留在内存里"


def test_detect_language_handles_audio_shorter_than_the_gate():
    """整段音频短于崩溃闸 ⇒ audio_too_short，且**不碰模型、不碰 VAD**。"""
    import numpy as np

    result = lid_mod.detect_language(
        "ignored.wav", models_root="unused", decode=lambda _p: np.zeros(10, dtype=np.float32)
    )
    assert result["reason"] == "audio_too_short"
    assert result["language"] == ""


# ------------------------------------------------------- 五、Auto 路由决策


def _make_model(models_root: Path, name: str) -> None:
    """造一个"已下载"的模型目录。

    **只建目录，不写文件体。** Qwen3-1.7B 的 ``decoder.q8a4g4.onnx.data`` 有 1.9 GB，
    照真字节造一次要 1.6 秒（实测 truncate 1.9 GB = 1.594 s），十来个用例就三十秒。
    文件体的存在性交给下面 :func:`_fake_downloads` 换掉的 ``_files_ok`` ——
    ``is_downloaded`` / ``downloaded_engines`` / ``resolve_for_use`` 三条都从它走，
    所以这里换掉的是**判定实现**，不是判定结果，路由层看到的仍是同一条真链路。
    """
    found = models_mod.spec(name)
    models_mod.model_dir(models_root, found.name).mkdir(parents=True, exist_ok=True)
    for cid in found.companions:
        comp = models_mod.spec(cid)
        models_mod.model_dir(models_root, comp.name).mkdir(parents=True, exist_ok=True)


@pytest.fixture(autouse=True)
def _no_disk_fill(monkeypatch: Any) -> None:
    """全模块统一把"文件齐不齐"降级成"目录在不在"。理由见 :func:`_fake_downloads`。"""
    _fake_downloads(monkeypatch)


def _fake_downloads(monkeypatch: Any) -> None:
    """把"文件齐不齐"降级成"目录在不在"。

    ``_files_ok`` 是 ``is_downloaded`` / ``downloaded_engines`` / ``resolve_for_use``
    的唯一判据点，换掉它等于换掉"怎么算下完了"，而三条调用链、目录布局、
    伴生解析全部照旧。要钉的是路由行为，不是磁盘配额。
    """
    real = models_mod._files_ok

    def _ok(path: Any, found: Any = None) -> bool:
        if found is not None and Path(path).is_dir():
            return True
        return real(path, found)

    monkeypatch.setattr(models_mod, "_files_ok", _ok)


def test_engine_for_language_maps_the_three_branches():
    assert router.engine_for_language("zh") == "qwen3-asr"
    assert router.engine_for_language("yue") == "qwen3-asr"
    assert router.engine_for_language("zh-CN") == "qwen3-asr"
    assert router.engine_for_language("en") == "parakeet"
    assert router.engine_for_language("de") == "parakeet"
    assert router.engine_for_language("ja") == "faster-whisper"
    assert router.engine_for_language("") == ""
    assert router.engine_for_language("auto") == ""


def test_engine_for_language_reads_the_single_source_table(monkeypatch):
    """欧语判断必须来自 ``model_catalog._EUROPEAN``，抄第二份的实现会纹丝不动。"""
    import video_workbench.infra.model_catalog as catalog

    monkeypatch.setattr(catalog, "_EUROPEAN", ("zz",))
    assert router.engine_for_language("zz") == "parakeet"
    assert router.engine_for_language("en") == "faster-whisper"


def test_manual_engine_wins_and_skips_lid(tmp_path, monkeypatch):
    """显式引擎一律原样执行，连语种都不看，更不许跑 LID。"""
    monkeypatch.setattr(router, "lid_ready", lambda _r: True)

    def _never(*_a: Any, **_k: Any) -> Any:
        raise AssertionError("手动指定引擎时不该跑 LID")

    decision = router.route(
        engine="parakeet",
        model="parakeet-tdt-0.6b-v3",
        language="zh",
        models_root=tmp_path,
        audio_path="x.wav",
        detect=_never,
    )
    assert decision["engine"] == "parakeet"
    assert decision["reason"] == "manual"
    assert decision["lid_used"] is False
    assert decision["model"] == "parakeet-tdt-0.6b-v3"


def test_explicit_language_routes_statically_without_lid(tmp_path, monkeypatch):
    """auto 引擎 + 显式语种 ⇒ 静态路由，不许跑 LID。"""
    _make_model(tmp_path, "qwen3-asr-1.7b")
    _make_model(tmp_path, "large-v3-turbo")
    monkeypatch.setattr(router, "lid_ready", lambda _r: True)

    def _never(*_a: Any, **_k: Any) -> Any:
        raise AssertionError("显式语种时不该跑 LID")

    decision = router.route(
        engine="auto",
        model="large-v3-turbo",
        language="zh",
        models_root=tmp_path,
        audio_path="x.wav",
        detect=_never,
    )
    assert decision["reason"] == "language"
    assert decision["engine"] == "qwen3-asr"
    assert decision["model"] == "qwen3-asr-1.7b"
    assert decision["lid_used"] is False


def test_single_engine_machine_skips_lid_entirely(tmp_path, monkeypatch):
    """本地只有一个引擎时**零开销跳过 LID**，且结论与旧语义逐字相同。"""
    _make_model(tmp_path, "tiny")

    def _never(*_a: Any, **_k: Any) -> Any:
        raise AssertionError("单引擎机器不该跑 LID（D4.3 要求 0 秒额外开销）")

    decision = router.route(
        engine="auto",
        model="tiny",
        language="auto",
        models_root=tmp_path,
        audio_path="x.wav",
        detect=_never,
    )
    assert decision["reason"] == "single_engine"
    assert decision["engine"] == "faster-whisper"
    assert decision["model"] == "tiny", "单引擎时模型字段必须原样保留"
    assert decision["lid_used"] is False


def test_multi_engine_machine_runs_lid_and_routes_to_qwen3(tmp_path, monkeypatch):
    """两个以上引擎 + auto 语种 ⇒ 跑 LID，中文票路由到 Qwen3。"""
    _make_model(tmp_path, "qwen3-asr-1.7b")
    _make_model(tmp_path, "large-v3-turbo")
    monkeypatch.setattr(router, "lid_ready", lambda _r: True)
    calls: list[Any] = []

    def _detect(audio_path: Any, models_root: Any, log: Any) -> dict[str, Any]:
        calls.append(audio_path)
        return {"language": "zh", "votes": [{"language": "zh"}], "reason": ""}

    decision = router.route(
        engine="auto",
        model="large-v3-turbo",
        language="auto",
        models_root=tmp_path,
        audio_path="audio.wav",
        detect=_detect,
    )
    assert calls == ["audio.wav"]
    assert decision["reason"] == "lid"
    assert decision["engine"] == "qwen3-asr"
    assert decision["model"] == "qwen3-asr-1.7b"
    assert decision["lid_used"] is True


def test_multi_engine_machine_routes_european_votes_to_parakeet(tmp_path, monkeypatch):
    _make_model(tmp_path, "parakeet-tdt-0.6b-v3")
    _make_model(tmp_path, "large-v3-turbo")
    monkeypatch.setattr(router, "lid_ready", lambda _r: True)

    decision = router.route(
        engine="auto",
        model="large-v3-turbo",
        language="auto",
        models_root=tmp_path,
        audio_path="audio.wav",
        detect=lambda *_a, **_k: {"language": "en", "votes": [{"language": "en"}], "reason": ""},
    )
    assert decision["engine"] == "parakeet"
    assert decision["model"] == "parakeet-tdt-0.6b-v3"


def test_lid_without_a_conclusion_falls_back_to_the_current_model(tmp_path, monkeypatch):
    """LID 跑了但没结论 ⇒ 静默回退当前模型，reason=lid_empty。"""
    _make_model(tmp_path, "qwen3-asr-1.7b")
    _make_model(tmp_path, "large-v3-turbo")
    monkeypatch.setattr(router, "lid_ready", lambda _r: True)

    decision = router.route(
        engine="auto",
        model="large-v3-turbo",
        language="auto",
        models_root=tmp_path,
        audio_path="audio.wav",
        detect=lambda *_a, **_k: {"language": "", "votes": [], "reason": "no_speech"},
    )
    assert decision["reason"] == "lid_empty"
    assert decision["engine"] == "faster-whisper"
    assert decision["model"] == "large-v3-turbo"


def test_lid_exception_is_swallowed_and_never_breaks_the_task(tmp_path, monkeypatch):
    """LID 抛异常 ⇒ 不向上抛（D4.2：绝不因 LID 阻断转录）。"""
    _make_model(tmp_path, "qwen3-asr-1.7b")
    _make_model(tmp_path, "large-v3-turbo")
    monkeypatch.setattr(router, "lid_ready", lambda _r: True)

    def _boom(*_a: Any, **_k: Any) -> Any:
        raise RuntimeError("lid exploded")

    decision = router.route(
        engine="auto",
        model="large-v3-turbo",
        language="auto",
        models_root=tmp_path,
        audio_path="audio.wav",
        detect=_boom,
    )
    assert decision["engine"] == "faster-whisper"
    assert decision["model"] == "large-v3-turbo"
    assert decision["reason"] in ("lid_empty", "lid_error")


def test_lid_not_downloaded_skips_detection(tmp_path, monkeypatch):
    """LID 权重没下载 ⇒ 不跑检测、不发请求，安静回退。"""
    _make_model(tmp_path, "qwen3-asr-1.7b")
    _make_model(tmp_path, "large-v3-turbo")
    monkeypatch.setattr(router, "lid_ready", lambda _r: False)

    def _never(*_a: Any, **_k: Any) -> Any:
        raise AssertionError("LID 没下载时不该尝试检测")

    decision = router.route(
        engine="auto",
        model="large-v3-turbo",
        language="auto",
        models_root=tmp_path,
        audio_path="audio.wav",
        detect=_never,
    )
    assert decision["reason"] == "lid_empty"
    assert decision["lid_used"] is False
    assert "没下载" in decision["note"]


def test_missing_target_engine_falls_back_deterministically(tmp_path, monkeypatch):
    """目标引擎没下载 ⇒ 按确定性回退链降级，并在 note 里说清。"""
    _make_model(tmp_path, "large-v3-turbo")
    _make_model(tmp_path, "parakeet-tdt-0.6b-v3")
    monkeypatch.setattr(router, "lid_ready", lambda _r: True)

    decision = router.route(
        engine="auto",
        model="large-v3-turbo",
        language="zh",  # 想要 Qwen3，但池里没有
        models_root=tmp_path,
        audio_path="audio.wav",
    )
    assert decision["target"] == "qwen3-asr"
    assert decision["engine"] == "faster-whisper", "缺 Qwen3 时回退链的第一位是 Whisper"
    assert "降级" in decision["note"]


def test_model_preference_within_an_engine(tmp_path, monkeypatch):
    """同一引擎内按优先序挑模型（Qwen3：1.7B > 0.6B）。"""
    _make_model(tmp_path, "qwen3-asr-0.6b")
    _make_model(tmp_path, "qwen3-asr-1.7b")
    _make_model(tmp_path, "large-v3-turbo")
    monkeypatch.setattr(router, "lid_ready", lambda _r: True)

    decision = router.route(
        engine="auto",
        model="large-v3-turbo",
        language="zh",
        models_root=tmp_path,
        audio_path="audio.wav",
    )
    assert decision["engine"] == "qwen3-asr"
    assert decision["model"] == "qwen3-asr-1.7b"

    # 只有 0.6B 时退而用它，不许报"没模型"
    models_mod.remove(tmp_path, "qwen3-asr-1.7b")
    again = router.route(
        engine="auto",
        model="large-v3-turbo",
        language="zh",
        models_root=tmp_path,
        audio_path="audio.wav",
    )
    assert again["model"] == "qwen3-asr-0.6b"


def test_route_never_mutates_its_inputs(tmp_path, monkeypatch):
    """路由层**不许改 cfg / payload**——那是"我没动过它自己变了"的来源。"""
    _make_model(tmp_path, "qwen3-asr-1.7b")
    _make_model(tmp_path, "large-v3-turbo")
    monkeypatch.setattr(router, "lid_ready", lambda _r: True)

    cfg = type("C", (), {"engine": "auto", "model": "large-v3-turbo", "hotwords": []})()
    payload = {"engine": "auto", "model": "large-v3-turbo", "hotwords": ["甲"]}
    before_cfg = dict(vars(cfg))
    before_payload = dict(payload)

    router.route(
        engine="auto",
        model="large-v3-turbo",
        language="zh",
        models_root=tmp_path,
        audio_path="audio.wav",
    )
    assert dict(vars(cfg)) == before_cfg
    assert payload == before_payload


def test_describe_states_facts_without_claiming_quality():
    """日志只报"从谁换成谁、为什么"，不写"已选最优模型"这类假保证。"""
    manual = router.describe({"engine": "parakeet", "model": "x", "reason": "manual"})
    assert "parakeet" in manual
    single = router.describe(
        {"engine": "faster-whisper", "model": "tiny", "reason": "single_engine"}
    )
    assert "跳过语种识别" in single
    assert "最优" not in single and "最优" not in manual
    assert router.describe({}) == ""


# ---------------------------------- 五之二、池内兜底（P1 缺陷的锁死用例）


def test_single_engine_pool_still_lands_inside_the_pool(tmp_path, monkeypatch):
    """池里只有 qwen3-asr，而配置模型还是默认 Whisper ⇒ **必须切到池内**。

    这是 P1-1 的复现：中文首启向导只下 `qwen3-asr-1.7b`（`len(pool) == 1`），
    `engine="auto"` / `model="large-v3-turbo"`。旧实现走「单引擎短路」直接返回
    `("faster-whisper", "large-v3-turbo")`，`resolve_for_use` 当场
    `DEPENDENCY_MISSING` 阻断转录——D4.2 说好了绝不阻断。

    同时钉住另一半：**零 LID**（`lid_used is False`、`_detect` 零调用），D4.3 的
    「单引擎 0 秒额外开销」不许因为这次修复被拿掉。
    """
    _make_model(tmp_path, "qwen3-asr-1.7b")

    def _never(*_a: Any, **_k: Any) -> Any:
        raise AssertionError("单引擎池仍然不该跑 LID（D4.3 要求 0 秒开销）")

    decision = router.route(
        engine="auto",
        model="large-v3-turbo",
        language="auto",
        models_root=tmp_path,
        audio_path="audio.wav",
        detect=_never,
    )
    assert decision["pool"] == ["qwen3-asr"]
    assert decision["reason"] == "single_engine"
    assert decision["lid_used"] is False
    assert decision["engine"] == "qwen3-asr", "仍然返回了未下载的 Whisper 引擎"
    assert decision["model"] == "qwen3-asr-1.7b", "没有落到池内已下载的模型"


def test_single_engine_pool_keeps_an_existing_user_intact(tmp_path):
    """老用户：池里那个引擎 == 配置模型的引擎，且模型真下过 ⇒ 一个字节不动。"""
    _make_model(tmp_path, "tiny")
    decision = router.route(
        engine="auto",
        model="tiny",
        language="auto",
        models_root=tmp_path,
        audio_path="audio.wav",
    )
    assert decision["reason"] == "single_engine"
    assert decision["engine"] == "faster-whisper"
    assert decision["model"] == "tiny"
    assert decision["note"] == "", "本来就自洽的配置不该冒出降级提示"


def test_multi_engine_without_lid_never_returns_an_undownloaded_engine(tmp_path, monkeypatch):
    """池 = parakeet + qwen3-asr（**没装 Whisper**），LID 不可用 ⇒ 仍须落在池内。

    这是 P1-2 缺陷 B 的复现：`not lid_ready` 那条出口原本无条件写
    `engine = own_engine`，而 own_engine 是配置模型（large-v3-turbo）的引擎，
    它没下载 ⇒ DEPENDENCY_MISSING。**降级路径最不该崩。**
    """
    _make_model(tmp_path, "parakeet-tdt-0.6b-v3")
    _make_model(tmp_path, "qwen3-asr-1.7b")
    monkeypatch.setattr(router, "lid_ready", lambda _r: False)

    decision = router.route(
        engine="auto",
        model="large-v3-turbo",
        language="auto",
        models_root=tmp_path,
        audio_path="audio.wav",
    )
    assert set(decision["pool"]) == {"parakeet", "qwen3-asr"}
    assert decision["engine"] in ("parakeet", "qwen3-asr"), decision["engine"]
    assert decision["engine"] != "faster-whisper", "返回了池里根本没有的 Whisper"
    assert decision["model"] in ("parakeet-tdt-0.6b-v3", "qwen3-asr-1.7b")
    assert "没下载" in decision["note"]


def test_multi_engine_empty_lid_conclusion_never_returns_an_undownloaded_engine(
    tmp_path, monkeypatch
):
    """同一台机器，LID 跑了但没结论（纯音乐）⇒ 同样必须落在池内。"""
    _make_model(tmp_path, "parakeet-tdt-0.6b-v3")
    _make_model(tmp_path, "qwen3-asr-1.7b")
    monkeypatch.setattr(router, "lid_ready", lambda _r: True)

    decision = router.route(
        engine="auto",
        model="large-v3-turbo",
        language="auto",
        models_root=tmp_path,
        audio_path="audio.wav",
        detect=lambda *_a, **_k: {"language": "", "votes": [], "reason": "no_speech"},
    )
    assert decision["reason"] == "lid_empty"
    assert decision["lid_used"] is True
    assert decision["engine"] != "faster-whisper", "返回了池里根本没有的 Whisper"
    assert decision["model"] != "large-v3-turbo"


def test_multi_engine_lid_exception_reports_lid_error_and_lands_in_pool(tmp_path, monkeypatch):
    """LID 抛异常 ⇒ `reason` 必须是 **`lid_error`**，不是 `lid_empty`。

    这是 P1-2 缺陷 A：旧代码在 catch 里构造了 `lid_error`，但随后无条件写
    `result["reason"] = "lid_empty"`，于是文档与 `describe()` 里声明的
    `lid_error` 永远不可达——一段假代码。
    """
    _make_model(tmp_path, "parakeet-tdt-0.6b-v3")
    _make_model(tmp_path, "qwen3-asr-1.7b")
    monkeypatch.setattr(router, "lid_ready", lambda _r: True)

    def _boom(*_a: Any, **_k: Any) -> Any:
        raise RuntimeError("lid exploded")

    decision = router.route(
        engine="auto",
        model="large-v3-turbo",
        language="auto",
        models_root=tmp_path,
        audio_path="audio.wav",
        detect=_boom,
    )
    assert decision["reason"] == "lid_error", "lid_error 仍然是死代码"
    assert decision["lid_used"] is True
    assert decision["engine"] != "faster-whisper", "返回了池里根本没有的 Whisper"
    # describe 必须认这个码，否则日志会退回光秃秃的一行
    assert "语种识别异常" in router.describe(decision)


def test_same_engine_but_undownloaded_model_is_replaced(tmp_path, monkeypatch):
    """池内只下了 `tiny`，配置写 `large-v3-turbo` ⇒ 必须换成 `tiny`。

    这是 P1-2 缺陷 C：`landed == own_engine and said_model` 少了
    「said_model 真下过」这一半，于是保留未下载的 `large-v3-turbo` 而崩。
    """
    _make_model(tmp_path, "tiny")
    _make_model(tmp_path, "qwen3-asr-1.7b")
    monkeypatch.setattr(router, "lid_ready", lambda _r: True)

    decision = router.route(
        engine="auto",
        model="large-v3-turbo",  # Whisper 引擎对，但这个模型没下
        language="auto",
        models_root=tmp_path,
        audio_path="audio.wav",
        detect=lambda *_a, **_k: {"language": "ja", "votes": [{"language": "ja"}], "reason": ""},
    )
    # ja ⇒ 非欧非中 ⇒ 目标就是 Whisper，池内也确实有 Whisper
    assert decision["engine"] == "faster-whisper"
    assert decision["model"] == "tiny", "保留了未下载的 large-v3-turbo"
    assert decision["note"], "换掉了模型却没告诉用户"


# -------------------------------------- 六、handler 端到端：路由 + 缓存键


class _Ctx:
    def __init__(self) -> None:
        self.logs: list[str] = []

    def progress(self, *_a: Any, **_k: Any) -> None:
        pass

    def log(self, line: Any) -> None:
        self.logs.append(str(line))

    def check_cancel(self) -> None:
        pass

    def should_cancel(self) -> bool:
        return False


class _FF:
    def __init__(self) -> None:
        self.calls = 0

    def extract_audio(self, _src: Any, dest: Any, **_kw: Any) -> Any:
        self.calls += 1
        Path(dest).parent.mkdir(parents=True, exist_ok=True)
        Path(dest).write_bytes(b"RIFF0000WAVE" + b"x" * 1024)
        return Path(dest)


def _repo(tmp_path: Path) -> Repo:
    return Repo(open_and_migrate(str(tmp_path / "wb.db")))


def _project(repo: Repo, tmp_path: Path) -> dict:
    root = tmp_path / "media" / "UP" / "标题"
    root.mkdir(parents=True, exist_ok=True)
    (root / "source.mp4").write_bytes(b"fake-mp4")
    project = repo.project_create(
        title="标题", up_name="UP", root_dir=str(root), stage="downloaded", status="ready"
    )
    repo.asset_upsert(
        project["id"],
        "source",
        str(root / "source.mp4"),
        bytes=9,
        duration_ms=60000,
        status="ready",
    )
    return project


def _runner(specs: list[dict]) -> Any:
    import json as _json

    def run(spec: dict, on_event: Any, _cancel: Any) -> int:
        specs.append(dict(spec))
        payload = {
            "language": "zh",
            "duration_ms": 60000,
            "model": spec.get("model"),
            "segments": [{"id": "s1", "start_ms": 0, "end_ms": 900, "text": "第一句", "words": []}],
        }
        Path(spec["out_json"]).write_text(
            _json.dumps(payload, ensure_ascii=False), encoding="utf-8"
        )
        Path(spec["out_srt"]).write_text(t.format_srt(payload["segments"]), encoding="utf-8")
        return 0

    return run


def test_handler_routes_auto_engine_to_qwen3_and_uses_the_new_pair(tmp_path, monkeypatch):
    """端到端：auto + 显式中文 ⇒ 引擎/模型/热词/缓存键全部吃路由后的那一对。"""
    models = tmp_path / "models"
    _make_model(models, "qwen3-asr-1.7b")
    _make_model(models, "large-v3-turbo")

    repo = _repo(tmp_path)
    project = _project(repo, tmp_path)
    specs: list[dict] = []
    cfg = type(
        "C",
        (),
        {
            "engine": "auto",
            "model": "large-v3-turbo",
            "language": "zh",
            "vad": True,
            "word_timestamps": False,
            "device": "cpu",
            "compute_type": "int8",
            "hotwords": [],
        },
    )()
    handler = t.make_transcribe_handler(
        repo=repo, models_root=models, cfg=cfg, ff=_FF(), runner=_runner(specs)
    )
    ctx = _Ctx()
    out = handler(ctx, {"project_id": project["id"]})

    assert out["cached"] is False
    assert specs, "runner 没被调用"
    assert specs[0]["engine"] == "qwen3-asr"
    assert specs[0]["model"] == "qwen3-asr-1.7b"
    # 缓存键必须记路由后的那一对，否则下次会错判命中
    cached = t.read_cache(Path(project["root_dir"]))
    assert cached["engine"] == "qwen3-asr"
    assert cached["model"] == "qwen3-asr-1.7b"
    assert any("引擎" in line for line in ctx.logs), f"没有路由日志：{ctx.logs}"


def test_handler_keeps_manual_engine_and_rejects_a_mismatched_model(tmp_path):
    """手动引擎 + 不匹配的模型仍然报 VALIDATION —— 路由不许把坏请求改成能跑的。"""
    from video_workbench.app.errors import WBError

    models = tmp_path / "models"
    _make_model(models, "parakeet-tdt-0.6b-v3")
    _make_model(models, "large-v3-turbo")
    repo = _repo(tmp_path)
    project = _project(repo, tmp_path)
    cfg = type(
        "C",
        (),
        {
            "engine": "parakeet",
            "model": "large-v3-turbo",
            "language": "auto",
            "vad": True,
            "word_timestamps": False,
            "device": "cpu",
            "compute_type": "int8",
            "hotwords": [],
        },
    )()
    handler = t.make_transcribe_handler(
        repo=repo, models_root=models, cfg=cfg, ff=_FF(), runner=_runner([])
    )
    with pytest.raises(WBError) as info:
        handler(_Ctx(), {"project_id": project["id"]})
    assert info.value.code == "VALIDATION"


def test_handler_single_engine_machine_is_byte_identical_to_before(tmp_path, monkeypatch):
    """单引擎机器：路由不许改变任何东西（模型、引擎、缓存键与旧行为一致）。"""
    models = tmp_path / "models"
    _make_model(models, "tiny")

    def _never(*_a: Any, **_k: Any) -> Any:
        raise AssertionError("单引擎机器不该跑 LID")

    monkeypatch.setattr(router, "lid_ready", lambda _r: True)
    monkeypatch.setattr(router, "_detect", _never)

    repo = _repo(tmp_path)
    project = _project(repo, tmp_path)
    specs: list[dict] = []
    cfg = type(
        "C",
        (),
        {
            "engine": "auto",
            "model": "tiny",
            "language": "auto",
            "vad": True,
            "word_timestamps": False,
            "device": "cpu",
            "compute_type": "int8",
            "hotwords": [],
        },
    )()
    handler = t.make_transcribe_handler(
        repo=repo, models_root=models, cfg=cfg, ff=_FF(), runner=_runner(specs)
    )
    handler(_Ctx(), {"project_id": project["id"]})
    assert specs[0]["engine"] == "faster-whisper"
    assert specs[0]["model"] == "tiny"


def test_handler_surfaces_the_downgrade_note_and_routing_fields(tmp_path, monkeypatch):
    """降级时 `ctx.log` 必须带 note，返回值与缓存必须带 `routing_reason`/`routing_note`。

    这是 P1-3：`route()` 写了 `note`，但 `describe()` 与 `transcriber` 都不消费它，
    降级轻提示成了死字段——用户只看到「怎么比上次差了」，日志里一个字都没有。

    场景取最典型的一条：池里只有 `qwen3-asr`，配置模型还是默认 Whisper，
    于是路由既换引擎又换模型，`note` 必然非空。
    """
    models = tmp_path / "models"
    _make_model(models, "qwen3-asr-1.7b")

    repo = _repo(tmp_path)
    project = _project(repo, tmp_path)
    specs: list[dict] = []
    cfg = type(
        "C",
        (),
        {
            "engine": "auto",
            "model": "large-v3-turbo",
            "language": "auto",
            "vad": True,
            "word_timestamps": False,
            "device": "cpu",
            "compute_type": "int8",
            "hotwords": [],
        },
    )()
    handler = t.make_transcribe_handler(
        repo=repo, models_root=models, cfg=cfg, ff=_FF(), runner=_runner(specs)
    )
    ctx = _Ctx()
    out = handler(ctx, {"project_id": project["id"]})

    # 真的切到了池内那一对
    assert specs[0]["engine"] == "qwen3-asr"
    assert specs[0]["model"] == "qwen3-asr-1.7b"

    # 日志里那半句降级提示必须真的出现过（不是只存在于 decision 里）
    joined = "\n".join(ctx.logs)
    assert "引擎：qwen3-asr / qwen3-asr-1.7b" in joined, joined
    # 单引擎那一支的文案是「当前模型不在本地，已换成…」；多引擎降级那支才是
    # 「目标引擎没下载…」。断「提示非空且点明了原因」，不钉具体措辞——
    # 钉措辞会让改一个字就假红。
    assert "不在本地" in joined or "没下载" in joined, f"降级提示没进日志：{ctx.logs}"

    # 返回值 additive 透出
    assert out["routing_reason"] == "single_engine"
    assert out.get("routing_note"), f"返回值没带 routing_note：{out}"

    # 缓存也要记下来，事后能回答「这一版是怎么被路由出来的」
    cached = t.read_cache(Path(project["root_dir"]))
    assert cached["routing_reason"] == "single_engine"
    assert cached.get("routing_note")

    # 两个键**不进 cache_key**：改它们不该让缓存失效
    assert "routing_reason" not in (cached.get("cache_key") or "")


def test_handler_omits_routing_note_when_nothing_was_downgraded(tmp_path):
    """没降级时不许凭空塞一个空的 `routing_note`（否则前端要判空串）。"""
    models = tmp_path / "models"
    _make_model(models, "tiny")
    repo = _repo(tmp_path)
    project = _project(repo, tmp_path)
    specs: list[dict] = []
    cfg = type(
        "C",
        (),
        {
            "engine": "auto",
            "model": "tiny",
            "language": "auto",
            "vad": True,
            "word_timestamps": False,
            "device": "cpu",
            "compute_type": "int8",
            "hotwords": [],
        },
    )()
    handler = t.make_transcribe_handler(
        repo=repo, models_root=models, cfg=cfg, ff=_FF(), runner=_runner(specs)
    )
    out = handler(_Ctx(), {"project_id": project["id"]})
    assert out["routing_reason"] == "single_engine"
    assert "routing_note" not in out


def test_normal_multi_engine_auto_switch_does_not_claim_a_downgrade(tmp_path, monkeypatch):
    """三引擎全下载时的**正常** Auto 切引擎，`note` 必须是空串。

    这是二审抓到的回归：`_settle()` 里曾用 `elif result["model"] != said_model`
    判「当前模型没下载」，而正常路由（auto + large-v3-turbo + zh ⇒ qwen3-asr）
    必然换模型。于是每一次成功的 Auto 切换都会写一句「当前模型没下载」，
    哪怕 `large-v3-turbo` 明明就在本地——**误报比不报更糟**，用户会去重下
    一个根本不缺的模型。判据必须带 `landed == own_engine` 这一半。
    """
    _make_model(tmp_path, "qwen3-asr-1.7b")
    _make_model(tmp_path, "parakeet-tdt-0.6b-v3")
    _make_model(tmp_path, "large-v3-turbo")
    monkeypatch.setattr(router, "lid_ready", lambda _r: True)

    # ① 显式中文：静态路由到 qwen3-asr，引擎和模型都变了，但**没有缺件**
    zh = router.route(
        engine="auto",
        model="large-v3-turbo",
        language="zh",
        models_root=tmp_path,
        audio_path="audio.wav",
    )
    assert zh["engine"] == "qwen3-asr"
    assert zh["model"] == "qwen3-asr-1.7b"
    assert zh["reason"] == "language"
    assert zh["note"] == "", f"正常路由却报了降级：{zh['note']}"

    # ② auto 语种 + LID 判 en ⇒ parakeet，同样不该有降级提示
    en = router.route(
        engine="auto",
        model="large-v3-turbo",
        language="auto",
        models_root=tmp_path,
        audio_path="audio.wav",
        detect=lambda *_a, **_k: {"language": "en", "votes": [{"language": "en"}], "reason": ""},
    )
    assert en["engine"] == "parakeet"
    assert en["model"] == "parakeet-tdt-0.6b-v3"
    assert en["reason"] == "lid"
    assert en["note"] == "", f"正常 LID 路由却报了降级：{en['note']}"

    # ③ 日志与返回值也不许出现那句假话
    assert "没下载" not in router.describe_with_note(zh)
    assert "没下载" not in router.describe_with_note(en)


def test_handler_omits_routing_note_on_a_healthy_multi_engine_switch(tmp_path, monkeypatch):
    """同一件事在 handler 层的落点：正常切引擎 ⇒ 返回值无 `routing_note`、日志无「没下载」。"""
    models = tmp_path / "models"
    _make_model(models, "qwen3-asr-1.7b")
    _make_model(models, "parakeet-tdt-0.6b-v3")
    _make_model(models, "large-v3-turbo")
    monkeypatch.setattr(router, "lid_ready", lambda _r: True)

    repo = _repo(tmp_path)
    project = _project(repo, tmp_path)
    specs: list[dict] = []
    cfg = type(
        "C",
        (),
        {
            "engine": "auto",
            "model": "large-v3-turbo",
            "language": "zh",
            "vad": True,
            "word_timestamps": False,
            "device": "cpu",
            "compute_type": "int8",
            "hotwords": [],
        },
    )()
    handler = t.make_transcribe_handler(
        repo=repo, models_root=models, cfg=cfg, ff=_FF(), runner=_runner(specs)
    )
    ctx = _Ctx()
    out = handler(ctx, {"project_id": project["id"]})

    assert specs[0]["engine"] == "qwen3-asr"
    assert specs[0]["model"] == "qwen3-asr-1.7b"
    assert out["routing_reason"] == "language"
    assert "routing_note" not in out, f"正常路由却带了降级提示：{out.get('routing_note')}"
    joined = "\n".join(ctx.logs)
    assert "没下载" not in joined, f"日志里出现了假降级提示：{ctx.logs}"
    assert "引擎：qwen3-asr / qwen3-asr-1.7b" in joined


# ------------------------------------------------- 七、首启推荐引擎分流


def _onboard_cfg(language: str) -> Any:
    """``FakeCfg`` 形状：有 app/transcribe/models_root，其余留空。"""
    return types.SimpleNamespace(
        app=types.SimpleNamespace(language=language),
        transcribe=types.SimpleNamespace(device="cpu", engine="auto", model="large-v3-turbo"),
        models_root="",
        storage=types.SimpleNamespace(),
        llm=types.SimpleNamespace(),
        ui=types.SimpleNamespace(onboarded=False),
        download=types.SimpleNamespace(),
    )


def test_recommended_asr_splits_on_ui_language(monkeypatch):
    """英文界面推 Parakeet，中文界面推 Qwen3-1.7B；两边都带备选。"""
    monkeypatch.setattr(onboard_mod, "cuda_state", lambda _cfg: {"has_nvidia": False})

    en = onboard_mod.recommended_asr(_onboard_cfg("en-US"))
    assert en["engine"] == "parakeet"
    assert en["model"] == "parakeet-tdt-0.6b-v3"
    assert "large-v3-turbo" in en["alternatives"]
    assert en["cpu_slow_warning"] is False

    zh = onboard_mod.recommended_asr(_onboard_cfg("zh-CN"))
    assert zh["engine"] == "qwen3-asr"
    assert zh["model"] == "qwen3-asr-1.7b"
    assert "qwen3-asr-0.6b" in zh["alternatives"]
    assert zh["cpu_slow_warning"] is True
    assert zh["note"], "中文推荐必须说清纯 CPU 的时间与内存代价"


def test_recommended_asr_tolerates_a_missing_app_section(monkeypatch):
    """``FakeCfg`` 没有 app 段（既有测试就是这个形状）时不许抛。"""
    monkeypatch.setattr(onboard_mod, "cuda_state", lambda _cfg: {"has_nvidia": False})
    cfg = types.SimpleNamespace()
    data = onboard_mod.recommended_asr(cfg)
    assert data["engine"] == "qwen3-asr", "读不到语言时走中文那一支"


def test_recommended_asr_survives_a_broken_cuda_probe(monkeypatch):
    def _boom(_cfg: Any) -> Any:
        raise RuntimeError("no wmi")

    monkeypatch.setattr(onboard_mod, "cuda_state", _boom)
    data = onboard_mod.recommended_asr(_onboard_cfg("zh-CN"))
    assert data["engine"] == "qwen3-asr"
    assert data["has_nvidia"] is False


def test_report_exposes_recommended_asr_without_touching_existing_keys(monkeypatch):
    """``report()`` 只加键，既有六个 step 与既有键一个不动。"""
    monkeypatch.setattr(onboard_mod, "cuda_state", lambda _cfg: {"has_nvidia": False})
    cfg = _onboard_cfg("zh-CN")
    cfg.models_root = str(ROOT / "no-such-models-root")

    class _Gateway:
        def info(self) -> dict:
            return {"logged_in": False, "nickname": "", "mid": ""}

    data = onboard_mod.report(cfg=cfg, gateway=_Gateway())
    assert "recommended_asr" in data
    assert data["recommended_asr"]["engine"] == "qwen3-asr"
    # 既有键形状不变
    for key in ("steps", "ok_count", "total", "ready", "blocking", "missing", "done"):
        assert key in data
    assert [step["id"] for step in data["steps"]] == [
        "webview2",
        "ffmpeg",
        "model",
        "cuda",
        "bili",
        "llm",
    ]


# --------------------------------------------------- 八、打包链与合规接线


def test_sidecar_spec_wires_the_lid_module():
    """冻结态必须收录 ``lid``：它只在 ``asr_router`` 的函数体内 import。"""
    text = (ROOT / "video_workbench_sidecar.spec").read_text(encoding="utf-8")
    assert '"video_workbench.workers.asr_engines.lid"' in text


def test_check_sidecar_tokenizers_locks_the_rust_extension(tmp_path):
    """空壳目录必须红；有 pyd 才绿。形状与 cv2 / sherpa 两条同族。"""
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "accept_pkg", ROOT / "scripts" / "accept_desktop_package.py"
    )
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)

    sidecar = tmp_path / "sidecar"
    sidecar.mkdir()

    ok, note = module.check_sidecar_tokenizers(sidecar)
    assert ok is False and "缺目录" in note

    root = sidecar / "_internal" / "tokenizers"
    root.mkdir(parents=True)
    ok, note = module.check_sidecar_tokenizers(sidecar)
    assert ok is False, "空壳目录必须红——import 会成功，只有推理才崩"

    (root / "tokenizers.cp314-win_amd64.pyd").write_bytes(b"x")
    ok, note = module.check_sidecar_tokenizers(sidecar)
    assert ok is True and "tokenizers" in note


def test_build_script_reuses_the_tokenizers_gate():
    """构建脚本必须**复用**判据，不许写第二份 glob（与 sherpa 那条同一形状）。"""
    text = (ROOT / "scripts" / "build_desktop_release.py").read_text(encoding="utf-8")
    assert (
        "from accept_desktop_package import check_sidecar_sherpa, check_sidecar_tokenizers" in text
    )
    assert "check_sidecar_tokenizers(sidecar_root)" in text
    assert "tokenizers*.pyd" not in text, "构建脚本里不许出现第二份 glob 字面"


def test_models_payload_exposes_lid_downloaded(tmp_path):
    """``transcribe.models`` 的附加键 ``lid_downloaded``：缺件 False、齐了 True。"""
    from video_workbench.app.service import WorkbenchService

    service = object.__new__(WorkbenchService)
    service.cfg = types.SimpleNamespace(
        models_root=str(tmp_path),
        transcribe=types.SimpleNamespace(
            model="large-v3-turbo", engine="faster-whisper", hotwords=[]
        ),
    )
    assert service.transcribe_models()["lid_downloaded"] is False

    _make_model(tmp_path, "lid-whisper-tiny")
    assert service.transcribe_models()["lid_downloaded"] is True
