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


# ------------------------------------------------------------ 二、投票聚合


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


# --------------------------------------------------------- 三、命令行契约

#: 假权重路径。两个参数（``-m`` / ``--lid-model``）必须逐字相同。
_MODEL = "C:/models/crispasr/base/ggml-base.bin"


def _proc(returncode: int = 0, *, stderr: str = "", stdout: str = "") -> Any:
    """``subprocess.run`` 的返回形状。只带调用方真会读的三个字段。"""
    return types.SimpleNamespace(returncode=returncode, stderr=stderr, stdout=stdout)


def _lid_line(code: str, confidence: float) -> str:
    """CrispASR 每窗一行的逐字形状（``crispasr_parser._LID_LINE`` 认它）。"""
    return f"crispasr[lid]: detected '{code}' (p={confidence:.3f})"


def _stub_available(
    monkeypatch: Any,
    *,
    executable: str = "crispasr.exe",
    model: str = _MODEL,
    device_args: list[str] | None = None,
) -> None:
    """把「底座在哪」「权重在哪」两个探测点钉死。

    两处各有自己的 owner（``crispasr_runtime.resolve_active_runtime`` 与
    ``resolve_lid_model``），也各有自己的用例；这里只关心拿到它们之后
    ``detect_language`` 干了什么，所以直接把结果喂进去，不去造真文件。
    """
    args = ["--gpu-backend", "cpu", "-ng"] if device_args is None else list(device_args)
    monkeypatch.setattr(lid_mod, "_resolve_executable", lambda _root: (executable, args))
    monkeypatch.setattr(lid_mod, "resolve_lid_model", lambda _root: model)


def _run_lid(
    monkeypatch: Any,
    outcomes: list[Any],
    *,
    audio: str,
    log: list[str] | None = None,
) -> tuple[dict[str, Any], list[list[str]]]:
    """跑一次 ``detect_language``，按顺序吐出 ``outcomes``；返回 (结果, 每次的 argv)。"""
    seen: list[list[str]] = []
    queue = list(outcomes)

    def _once(args: list[str], **_kw: Any) -> Any:
        seen.append(list(args))
        return queue.pop(0) if queue else _proc()

    monkeypatch.setattr(lid_mod, "_run_once", _once)
    result = lid_mod.detect_language(
        audio, models_root="unused", log=(log.append if log is not None else None)
    )
    return result, seen


def test_detect_language_sends_the_documented_command_line(tmp_path, monkeypatch):
    """``-dl`` / ``--lid-full-recording`` / 同一份绝对路径喂两个参数 / 禁自动下载。

    **不许自己切窗口。** 上一版在 Python 里切三个 10 秒窗、自己过 VAD、自己投票，
    而二进制的 ``--lid-full-recording`` 内部就是按窗扫的——同一份信息两套实现。
    这条钉的是「那段切窗代码没有回来」：参数表里只有一次 ``-f``。
    """
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"RIFF0000WAVE")
    _stub_available(monkeypatch)

    result, seen = _run_lid(monkeypatch, [_proc(stderr=_lid_line("zh", 0.97))], audio=str(audio))

    assert result["language"] == "zh"
    assert len(seen) == 1
    args = seen[0]
    assert args[0] == "crispasr.exe"
    assert args[1:3] == ["--backend", "whisper"]
    assert args[args.index("-m") + 1] == _MODEL
    assert args[args.index("--lid-model") + 1] == _MODEL, "两个参数必须指同一份路径"
    assert "--lid-full-recording" in args
    assert "-dl" in args
    assert args.count("-f") == 1, "一次调用扫完整段，不许在 Python 侧再切窗口"
    assert args[args.index("-f") + 1] == str(audio)
    assert args[args.index("-t") + 1] == str(lid_mod.LID_THREADS)
    assert "--auto-download" not in " ".join(args), "禁自动下载：那会在转录中途拉 74 MB"


def test_pick_gpu_index_prefers_the_discrete_card():
    """独显优先、其次核显；没有设备返回 -1。"""
    devices = [{"kind": "igpu", "device_index": 0}, {"kind": "gpu", "device_index": 1}]
    assert lid_mod._pick_gpu_index(devices) == 1
    assert lid_mod._pick_gpu_index([{"kind": "igpu", "device_index": 2}]) == 2
    assert lid_mod._pick_gpu_index([]) == -1


def test_pick_gpu_index_delegates_to_the_crispasr_owner(monkeypatch):
    """**单一 owner**：``crispasr._pick_gpu_index`` 换掉之后 LID 必须跟着变。

    抄第二份的实现会纹丝不动——而两处各挑一个的结果是「一处选独显、一处选核显」，
    用户只看到「有时快有时慢」。
    """
    from video_workbench.workers.asr_engines import crispasr as engine_mod

    monkeypatch.setattr(engine_mod, "_pick_gpu_index", lambda _devices: 7)
    assert lid_mod._pick_gpu_index([{"kind": "gpu", "device_index": 1}]) == 7


def test_resolve_executable_uses_vulkan_with_a_gpu(monkeypatch):
    """有显卡走 Vulkan：实测同一段 300s 音频 CPU 19.21s、Vulkan 2.18s。"""
    monkeypatch.setattr(
        lid_mod.rt,
        "resolve_active_runtime",
        lambda _root, **_kw: {
            "ok": True,
            "variant": "vulkan",
            "executable": "crispasr.exe",
            "gpu_devices": [{"kind": "gpu", "device_index": 1}],
        },
    )
    assert lid_mod._resolve_executable("root") == (
        "crispasr.exe",
        ["--gpu-backend", "vulkan", "-dev", "1"],
    )


def test_resolve_executable_falls_back_to_cpu_without_a_gpu(monkeypatch):
    monkeypatch.setattr(
        lid_mod.rt,
        "resolve_active_runtime",
        lambda _root, **_kw: {
            "ok": True,
            "variant": "cpu",
            "executable": "crispasr.exe",
            "gpu_devices": [],
        },
    )
    assert lid_mod._resolve_executable("root") == (
        "crispasr.exe",
        ["--gpu-backend", "cpu", "-ng"],
    )


def test_resolve_executable_returns_empty_on_every_unusable_probe(monkeypatch):
    """三种「不能用」都必须返回 ``("", [])``，不许把空路径当可执行文件往下传。"""
    probes = (
        {"ok": False, "executable": "crispasr.exe"},
        {"ok": True, "executable": "", "variant": "cpu"},
    )
    for info in probes:
        monkeypatch.setattr(lid_mod.rt, "resolve_active_runtime", lambda _r, _i=info, **_k: _i)
        assert lid_mod._resolve_executable("root") == ("", [])

    def _boom(_root: Any, **_kw: Any) -> Any:
        raise RuntimeError("probe exploded")

    monkeypatch.setattr(lid_mod.rt, "resolve_active_runtime", _boom)
    assert lid_mod._resolve_executable("root") == ("", [])
    assert lid_mod._resolve_executable("") == ("", [])


# --------------------------------------------------- 四、失败降级与重试


def test_detect_language_reports_audio_missing_without_spawning(tmp_path, monkeypatch):
    """路径空 / 文件不在 ⇒ ``audio_missing``，**一次子进程都不起**。"""
    _stub_available(monkeypatch)
    called: list[list[str]] = []
    monkeypatch.setattr(lid_mod, "_run_once", lambda args, **_kw: called.append(args) or _proc())

    for value in ("", "   ", str(tmp_path / "nope.wav")):
        assert lid_mod.detect_language(value, models_root="unused")["reason"] == "audio_missing"
    assert called == []


def test_detect_language_reports_runtime_missing(tmp_path, monkeypatch):
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"x")
    _stub_available(monkeypatch, executable="")
    said: list[str] = []
    result = lid_mod.detect_language(str(audio), models_root="unused", log=said.append)
    assert result["reason"] == "runtime_missing"
    assert said and "底座" in said[0]


def test_detect_language_reports_model_missing(tmp_path, monkeypatch):
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"x")
    _stub_available(monkeypatch, model="")
    said: list[str] = []
    result = lid_mod.detect_language(str(audio), models_root="unused", log=said.append)
    assert result["reason"] == "model_missing"
    assert said and "权重" in said[0]


def test_detect_language_reports_timeout_when_the_binary_hangs(tmp_path, monkeypatch):
    """超时与「起不来」必须是两个不同的 ``reason``。

    ``_run_once`` 把 ``subprocess.TimeoutExpired`` 折成 ``None``、``OSError`` 折成
    异常对象；两者在这里各有一条用例，合起来才证明排障时能分清「慢」和「没有那个
    文件」。
    """
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"x")
    _stub_available(monkeypatch)
    result, _seen = _run_lid(monkeypatch, [None], audio=str(audio))
    assert result["reason"] == "timeout"


def test_detect_language_reports_spawn_failed_on_oserror(tmp_path, monkeypatch):
    """起不来与超时必须是两个不同的 ``reason``，否则排障时分不清慢还是没文件。"""
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"x")
    _stub_available(monkeypatch)
    result, _seen = _run_lid(monkeypatch, [OSError("no such binary")], audio=str(audio))
    assert result["reason"] == "spawn_failed"


def test_detect_language_reads_both_streams(tmp_path, monkeypatch):
    """有些版本的 ``-dl`` 把结果打到 stdout —— 只读一边会在换版本时静默失效。"""
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"x")
    _stub_available(monkeypatch)
    result, _seen = _run_lid(
        monkeypatch,
        [_proc(stderr=_lid_line("zh", 0.97), stdout=_lid_line("zh", 0.96))],
        audio=str(audio),
    )
    assert result["language"] == "zh"
    assert result["windows"] == 2
    assert result["skipped"] == 0


def test_detect_language_drops_low_confidence_windows(tmp_path, monkeypatch):
    """``p < 0.75`` 不进票箱。

    实测 ``zh_bgm.wav``：16 票 ``la(0.26–0.68)`` 混着 4 票 ``zh(0.96–0.997)``。
    不设阈值时多数票会把这段中文判成老挝语。
    """
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"x")
    _stub_available(monkeypatch)
    stderr = "\n".join(
        [
            _lid_line("la", 0.26),
            _lid_line("la", 0.68),
            _lid_line("zh", 0.96),
            _lid_line("zh", 0.997),
        ]
    )
    result, _seen = _run_lid(monkeypatch, [_proc(stderr=stderr)], audio=str(audio))
    assert result["language"] == "zh"
    assert result["windows"] == 4
    assert result["skipped"] == 2
    assert [vote["language"] for vote in result["votes"]] == ["zh", "zh"]


def test_detect_language_reports_no_confident_window(tmp_path, monkeypatch):
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"x")
    _stub_available(monkeypatch)
    result, _seen = _run_lid(monkeypatch, [_proc(stderr=_lid_line("la", 0.26))], audio=str(audio))
    assert result["language"] == ""
    assert result["reason"] == "no_confident_window"
    assert result["windows"] == 1 and result["skipped"] == 1


def test_detect_language_reports_no_output_when_the_binary_says_nothing(tmp_path, monkeypatch):
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"x")
    _stub_available(monkeypatch)
    result, _seen = _run_lid(monkeypatch, [_proc(stderr="hello")], audio=str(audio))
    assert result["reason"] == "no_output"


def test_detect_language_reports_process_failed_on_a_nonzero_exit(tmp_path, monkeypatch):
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"x")
    _stub_available(monkeypatch)
    result, _seen = _run_lid(monkeypatch, [_proc(1, stderr="boom")], audio=str(audio))
    assert result["reason"] == "process_failed"


def test_detect_language_retries_on_cpu_when_vulkan_fails(tmp_path, monkeypatch):
    """显卡这条腿在 LID 上跑不了 ⇒ 换 CPU 重跑一次。

    LID 只是「猜」，但「显卡跑不了」不该把整个识别判死——CPU 一定跑得动。
    """
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"x")
    _stub_available(monkeypatch, device_args=["--gpu-backend", "vulkan", "-dev", "0"])
    said: list[str] = []
    result, seen = _run_lid(
        monkeypatch,
        [_proc(1, stderr="vulkan device lost"), _proc(stderr=_lid_line("zh", 0.97))],
        audio=str(audio),
        log=said,
    )
    assert result["language"] == "zh"
    assert len(seen) == 2, "没有重试"
    assert "--gpu-backend" in seen[1] and "cpu" in seen[1], seen[1]
    assert "-ng" in seen[1]
    assert "--gpu-backend" not in [item for item in seen[1] if item == "vulkan"]
    assert any("CPU" in line for line in said)


def test_detect_language_does_not_retry_when_cpu_already_failed(tmp_path, monkeypatch):
    """CPU 那条腿本来就失败 ⇒ 不许再跑一遍（重试只对显卡有意义）。"""
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"x")
    _stub_available(monkeypatch)
    result, seen = _run_lid(monkeypatch, [_proc(1, stderr="boom")], audio=str(audio))
    assert len(seen) == 1
    assert result["reason"] == "process_failed"


def test_every_outcome_keeps_the_same_six_keys(tmp_path, monkeypatch):
    """**永不抛异常、键集恒在。** 语种识别只是「猜得更准一点」，猜不出来按默认引擎走。"""
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"x")
    reasons: set[str] = set()

    def _collect(result: dict[str, Any]) -> None:
        assert set(result) == {
            "language",
            "votes",
            "windows",
            "skipped",
            "reason",
            "elapsed_s",
        }, result
        assert isinstance(result["votes"], list)
        assert isinstance(result["elapsed_s"], float)
        reasons.add(result["reason"])

    _stub_available(monkeypatch)
    monkeypatch.setattr(lid_mod, "_run_once", lambda *_a, **_k: None)
    _collect(lid_mod.detect_language(str(audio), models_root="unused"))

    _stub_available(monkeypatch, executable="")
    _collect(lid_mod.detect_language(str(audio), models_root="unused"))

    _stub_available(monkeypatch, model="")
    _collect(lid_mod.detect_language(str(audio), models_root="unused"))

    _collect(lid_mod.detect_language("", models_root="unused"))

    assert reasons == {"timeout", "runtime_missing", "model_missing", "audio_missing"}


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
    assert router.engine_for_language("ja") == "whisper"
    assert router.engine_for_language("") == ""
    assert router.engine_for_language("auto") == ""


def test_engine_for_language_reads_the_single_source_table(monkeypatch):
    """欧语判断必须来自 ``model_catalog._EUROPEAN``，抄第二份的实现会纹丝不动。"""
    import video_workbench.infra.model_catalog as catalog

    monkeypatch.setattr(catalog, "_EUROPEAN", ("zz",))
    assert router.engine_for_language("zz") == "parakeet"
    assert router.engine_for_language("en") == "whisper"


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
    _make_model(tmp_path, "base")

    def _never(*_a: Any, **_k: Any) -> Any:
        raise AssertionError("单引擎机器不该跑 LID（D4.3 要求 0 秒额外开销）")

    decision = router.route(
        engine="auto",
        model="base",
        language="auto",
        models_root=tmp_path,
        audio_path="x.wav",
        detect=_never,
    )
    assert decision["reason"] == "single_engine"
    assert decision["engine"] == "whisper"
    assert decision["model"] == "base", "单引擎时模型字段必须原样保留"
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
    assert decision["engine"] == "whisper"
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
    assert decision["engine"] == "whisper"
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
    assert decision["engine"] == "whisper", "缺 Qwen3 时回退链的第一位是 Whisper"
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
    single = router.describe({"engine": "whisper", "model": "base", "reason": "single_engine"})
    assert "跳过语种识别" in single
    assert "最优" not in single and "最优" not in manual
    assert router.describe({}) == ""


# ---------------------------------- 五之二、池内兜底（P1 缺陷的锁死用例）


def test_single_engine_pool_still_lands_inside_the_pool(tmp_path, monkeypatch):
    """池里只有 qwen3-asr，而配置模型还是默认 Whisper ⇒ **必须切到池内**。

    这是 P1-1 的复现：中文首启向导只下 `qwen3-asr-1.7b`（`len(pool) == 1`），
    `engine="auto"` / `model="large-v3-turbo"`。旧实现走「单引擎短路」直接返回
    `("whisper", "large-v3-turbo")`，`resolve_for_use` 当场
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
    _make_model(tmp_path, "base")
    decision = router.route(
        engine="auto",
        model="base",
        language="auto",
        models_root=tmp_path,
        audio_path="audio.wav",
    )
    assert decision["reason"] == "single_engine"
    assert decision["engine"] == "whisper"
    assert decision["model"] == "base"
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
    assert decision["engine"] != "whisper", "返回了池里根本没有的 Whisper"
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
    assert decision["engine"] != "whisper", "返回了池里根本没有的 Whisper"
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
    assert decision["engine"] != "whisper", "返回了池里根本没有的 Whisper"
    # describe 必须认这个码，否则日志会退回光秃秃的一行
    assert "语种识别异常" in router.describe(decision)


def test_same_engine_but_undownloaded_model_is_replaced(tmp_path, monkeypatch):
    """池内只下了 `tiny`，配置写 `large-v3-turbo` ⇒ 必须换成 `tiny`。

    这是 P1-2 缺陷 C：`landed == own_engine and said_model` 少了
    「said_model 真下过」这一半，于是保留未下载的 `large-v3-turbo` 而崩。
    """
    _make_model(tmp_path, "base")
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
    assert decision["engine"] == "whisper"
    assert decision["model"] == "base", "保留了未下载的 large-v3-turbo"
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
    _make_model(models, "base")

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
            "model": "base",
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
    assert specs[0]["engine"] == "whisper"
    assert specs[0]["model"] == "base"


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
    _make_model(models, "base")
    repo = _repo(tmp_path)
    project = _project(repo, tmp_path)
    specs: list[dict] = []
    cfg = type(
        "C",
        (),
        {
            "engine": "auto",
            "model": "base",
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
    # **不再是 True。** 旧值来自 CTranslate2 + 3.1 GB 权重的时代；Batch 1 实测
    # 纯 CPU 0.53x 实时（比实时快），再挂这条警告就是在劝用户别用推荐项。
    assert zh["cpu_slow_warning"] is False
    assert zh["note"], "中文推荐必须说清纯 CPU 的实测速度"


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
    # Batch 3：cuda 步骤随 CTranslate2 一起撤了（底座统一走 crispasr_runtime）。
    assert [step["id"] for step in data["steps"]] == [
        "webview2",
        "ffmpeg",
        "model",
        "bili",
        "llm",
    ]


# --------------------------------------------------- 八、打包链与合规接线


def test_sidecar_spec_wires_the_lid_module():
    """冻结态必须收录 ``lid``：它只在 ``asr_router`` 的函数体内 import。"""
    text = (ROOT / "video_workbench_sidecar.spec").read_text(encoding="utf-8")
    assert '"video_workbench.workers.asr_engines.lid"' in text


def test_the_tokenizers_gate_is_gone_not_merely_relaxed():
    """`check_sidecar_tokenizers` 必须**消失**，不是被改成恒真。

    Batch 3 退役了 `tokenizers`（它是 `faster-whisper` 的传递依赖）。留着这个函数
    ——哪怕它现在恒返回绿——下一个人读代码时会以为 tokenizers 还是依赖，然后去
    requirements 里加回来。判据方向是「函数不存在」，不是「函数判得松」。
    """
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "accept_pkg", ROOT / "scripts" / "accept_desktop_package.py"
    )
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)

    assert not hasattr(module, "check_sidecar_tokenizers"), (
        "退役的 check_sidecar_tokenizers 又回来了"
    )
    assert not hasattr(module, "check_sidecar_sherpa"), "退役的 check_sidecar_sherpa 又回来了"
    # 替代它的是反偷渡门禁，两条判据都在里面。
    assert hasattr(module, "check_sidecar_crispasr_clean")
    assert "tokenizers" in module.LEGACY_ENGINE_DIRS
    assert "tokenizers*.pyd" in module.LEGACY_ENGINE_LIBS


def test_build_script_reuses_the_clean_gate():
    """构建脚本必须**复用**判据，不许写第二份 glob。"""
    text = (ROOT / "scripts" / "build_desktop_release.py").read_text(encoding="utf-8")
    assert "check_sidecar_crispasr_clean" in text
    assert "check_sidecar_tokenizers" not in text, "构建脚本还调着退役的 tokenizers 判据"
    assert "check_sidecar_sherpa" not in text, "构建脚本还调着退役的 sherpa 判据"
    assert "tokenizers*.pyd" not in text, "构建脚本里不许出现第二份 glob 字面"


def test_models_payload_exposes_lid_downloaded(tmp_path):
    """``transcribe.models`` 的附加键 ``lid_downloaded``：缺件 False、齐了 True。"""
    from video_workbench.app.service import WorkbenchService

    service = object.__new__(WorkbenchService)
    service.cfg = types.SimpleNamespace(
        models_root=str(tmp_path),
        transcribe=types.SimpleNamespace(model="large-v3-turbo", engine="whisper", hotwords=[]),
    )
    assert service.transcribe_models()["lid_downloaded"] is False

    # ``resolve_lid_model`` 在 ``is_downloaded`` 之外还要 ``model_file_path().is_file()``：
    # 空目录不算「有那份权重」（用户取消过一次下载就会留下这种空壳）。
    _make_model(tmp_path, "lid-whisper-tiny")
    models_mod.model_file_path(tmp_path, "lid-whisper-tiny").write_bytes(b"x")
    assert service.transcribe_models()["lid_downloaded"] is True
