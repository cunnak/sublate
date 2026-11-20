"""asr_worker 的资源守卫与 CUDA 负缓存判据（全部离线，不加载真实模型）。

守三件事：
1. 线程上限来自共享资源闸门（infra.resources.cpu_threads），不是各处自己拍脑袋；
2. native_thread_env 只补缺失键，绝不覆盖用户已设置的环境变量；
3. .asr_device.json 负缓存绑定 CUDA 环境签名——DLL 变了旧结论就作废，
   绝不允许“一次 GPU 失败 = 永久降级 CPU”。
"""

from __future__ import annotations

import json
import os
import sys
import types
from pathlib import Path
from typing import ClassVar

import pytest

PROJ = Path(__file__).resolve().parents[2]
if str(PROJ) not in sys.path:
    sys.path.insert(0, str(PROJ))

from video_workbench.infra import resources
from video_workbench.workers import asr_worker

THREAD_KEYS = (
    "OMP_NUM_THREADS",
    "MKL_NUM_THREADS",
    "OPENBLAS_NUM_THREADS",
    "NUMEXPR_NUM_THREADS",
    "VECLIB_MAXIMUM_THREADS",
)


@pytest.fixture(autouse=True)
def _clean_thread_env(monkeypatch: pytest.MonkeyPatch):
    for key in THREAD_KEYS:
        monkeypatch.delenv(key, raising=False)
    yield


def _fake_native_env(threads=None):
    value = str(threads or 4)
    return {key: value for key in THREAD_KEYS}


class _FakeInfo:
    duration = 0.0
    language = "zh"
    language_probability = 0.9


class _FakeModel:
    """记录每次构造参数；transcribe 返回空段列表。"""

    instances: ClassVar[list[dict]] = []

    def __init__(self, model_path, device=None, compute_type=None, cpu_threads=None):
        self.model_path = model_path
        self.device = device
        self.compute_type = compute_type
        self.cpu_threads = cpu_threads
        type(self).instances.append(
            {
                "model_path": model_path,
                "device": device,
                "compute_type": compute_type,
                "cpu_threads": cpu_threads,
            }
        )

    def transcribe(self, audio, **kwargs):
        return [], _FakeInfo()


def _install_fake_faster_whisper(monkeypatch: pytest.MonkeyPatch):
    module = types.ModuleType("faster_whisper")
    module.WhisperModel = _FakeModel
    monkeypatch.setitem(sys.modules, "faster_whisper", module)
    return module


def test_cpu_limit_comes_from_the_shared_resource_gate(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(resources, "cpu_threads", lambda: 3)
    assert asr_worker._cpu_limit() == 3


def test_thread_env_only_fills_missing_keys(monkeypatch: pytest.MonkeyPatch):
    seen: list[int | None] = []

    def _native(threads=None):
        seen.append(threads)
        return _fake_native_env(threads)

    monkeypatch.setattr(resources, "cpu_threads", lambda: 3)
    monkeypatch.setattr(resources, "native_thread_env", _native)
    monkeypatch.setenv("OMP_NUM_THREADS", "2")
    monkeypatch.setenv("MKL_NUM_THREADS", "")  # 空串也算“没设”，应该补

    asr_worker._apply_native_thread_env()

    assert os.environ["OMP_NUM_THREADS"] == "2", "用户已设的值不许被覆盖"
    assert os.environ["MKL_NUM_THREADS"] == "3", "空串应当按缺失补上"
    assert os.environ["OPENBLAS_NUM_THREADS"] == "3"
    assert os.environ["NUMEXPR_NUM_THREADS"] == "3"
    assert os.environ["VECLIB_MAXIMUM_THREADS"] == "3"
    assert seen == [3], "环境变量必须按 cpu_threads 的上限取值"


def test_whisper_model_gets_cpu_threads_and_thread_env(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    _FakeModel.instances = []
    _install_fake_faster_whisper(monkeypatch)
    monkeypatch.setattr(resources, "cpu_threads", lambda: 3)
    monkeypatch.setattr(resources, "native_thread_env", _fake_native_env)
    monkeypatch.setattr(asr_worker, "load_audio", lambda path: "decoded-audio")

    result = asr_worker.transcribe(
        {
            "audio": "a.wav",
            "model_path": "m",
            "device": "cpu",
            "compute_type": "int8",
            "vad": False,
            "models_root": str(tmp_path),
        }
    )

    assert len(_FakeModel.instances) == 1
    made = _FakeModel.instances[0]
    assert made["device"] == "cpu"
    assert made["compute_type"] == "int8"
    assert made["cpu_threads"] == 3, "WhisperModel 必须收到资源闸门的线程数"
    assert result["device"] == "cpu"
    assert result["segments"] == []
    assert os.environ["OMP_NUM_THREADS"] == "3", "模型加载前必须注入原生线程上限"


def test_negative_cache_is_bound_to_cuda_signature(tmp_path: Path):
    cuda_dir = tmp_path / "cuda"
    cuda_dir.mkdir()
    dll = cuda_dir / "cublas64_12.dll"
    dll.write_bytes(b"AAA")
    probe = tmp_path / ".asr_device.json"

    asr_worker._write_probe(probe, "CUDA error: cudnn_ops64_9.dll missing")
    assert asr_worker._read_probe(probe).startswith("CUDA error")

    raw = json.loads(probe.read_text(encoding="utf-8"))
    assert raw["sig"] not in ("", "none"), "负缓存必须带真实环境签名"
    assert raw["sig"] == asr_worker._env_signature(probe)

    dll.write_bytes(b"AAA" * 100)  # 同一个文件名，字节数变了 => 签名变
    assert asr_worker._read_probe(probe) == "", "签名变了，旧结论必须作废并重探"

    asr_worker._write_probe(probe, "re-probed and failed again")
    assert asr_worker._read_probe(probe) == "re-probed and failed again"


def test_probe_ignores_missing_corrupt_and_foreign_signature(tmp_path: Path):
    probe = tmp_path / ".asr_device.json"

    assert asr_worker._read_probe(probe) == ""
    assert asr_worker._read_probe(None) == ""

    probe.write_text("{not json", encoding="utf-8")
    assert asr_worker._read_probe(probe) == ""

    probe.write_text(
        json.dumps({"cuda_error": "stale", "sig": "deadbeef"}), encoding="utf-8"
    )
    assert asr_worker._read_probe(probe) == ""

    probe.write_text(json.dumps(["not", "a", "dict"]), encoding="utf-8")
    assert asr_worker._read_probe(probe) == ""

    asr_worker._write_probe(None, "ignored")  # 没有 models_root 时不许炸


def test_probe_reason_is_truncated_to_400_chars(tmp_path: Path):
    probe = tmp_path / ".asr_device.json"
    asr_worker._write_probe(probe, "x" * 900)
    assert len(asr_worker._read_probe(probe)) == 400


def test_gpu_failure_writes_probe_then_falls_back_to_cpu(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    calls: list[str] = []

    class _GpuThenCpuModel(_FakeModel):
        def transcribe(self, audio, **kwargs):
            calls.append(str(self.device))
            if self.device == "cuda":
                raise RuntimeError("Could not locate cudnn_ops64_9.dll")
            return [], _FakeInfo()

    module = types.ModuleType("faster_whisper")
    module.WhisperModel = _GpuThenCpuModel
    monkeypatch.setitem(sys.modules, "faster_whisper", module)
    monkeypatch.setattr(resources, "cpu_threads", lambda: 2)
    monkeypatch.setattr(resources, "native_thread_env", _fake_native_env)
    monkeypatch.setattr(asr_worker, "load_audio", lambda path: "decoded-audio")

    result = asr_worker.transcribe(
        {
            "audio": "a.wav",
            "model_path": "m",
            "device": "cuda",
            "compute_type": "auto",
            "vad": False,
            "models_root": str(tmp_path),
        }
    )

    assert calls == ["cuda", "cpu"]
    assert result["device"] == "cpu"
    assert result["compute_type"] == "int8"
    assert "cpu_fallback" in result["notes"]

    probe = tmp_path / ".asr_device.json"
    reason = asr_worker._read_probe(probe)
    assert "cudnn_ops64_9.dll" in reason

    # 换一份 DLL（签名变）后，这条“GPU 坏了”的结论必须失效，允许下次重新试 GPU。
    cuda_dir = tmp_path / "cuda"
    cuda_dir.mkdir()
    (cuda_dir / "cudnn_ops64_9.dll").write_bytes(b"fixed")
    assert asr_worker._read_probe(probe) == ""


def test_param_error_is_not_cached_as_a_gpu_failure(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    class _BadParamModel(_FakeModel):
        def transcribe(self, audio, **kwargs):
            raise ValueError("invalid language code")

    module = types.ModuleType("faster_whisper")
    module.WhisperModel = _BadParamModel
    monkeypatch.setitem(sys.modules, "faster_whisper", module)
    monkeypatch.setattr(resources, "cpu_threads", lambda: 2)
    monkeypatch.setattr(resources, "native_thread_env", _fake_native_env)
    monkeypatch.setattr(asr_worker, "load_audio", lambda path: "decoded-audio")

    with pytest.raises(ValueError):
        asr_worker.transcribe(
            {
                "audio": "a.wav",
                "model_path": "m",
                "device": "cuda",
                "compute_type": "auto",
                "vad": False,
                "models_root": str(tmp_path),
            }
        )

    assert not (tmp_path / ".asr_device.json").exists(), (
        "参数错误在任何设备上都该原样抛出，不能写成 GPU 负缓存"
    )
