# -*- coding: utf-8 -*-
"""v0.3.4 全局资源护栏：infra/resources.py 的单一权威面。

这里只测纯函数与环境变量解析，不起 ffmpeg、不碰真 GPU；
真硬编/真 CUDA 的端到端读数在 scripts / Wave 3 实测里。
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

PROJ = Path(__file__).resolve().parents[2]
if str(PROJ) not in sys.path:
    sys.path.insert(0, str(PROJ))

import pytest  # noqa: E402

from video_workbench.infra import resources  # noqa: E402


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for name in ("WB_CPU_THREADS", "WB_DISABLE_HWENC", "WB_HEAVY_CONCURRENCY"):
        monkeypatch.delenv(name, raising=False)


def test_cpu_threads_default_formula():
    assert resources.cpu_threads(16) == 4
    assert resources.cpu_threads(12) == 4
    assert resources.cpu_threads(6) == 2
    assert resources.cpu_threads(4) == 2
    assert resources.cpu_threads(1) == 2  # 下限 2，不因单核变 0


def test_cpu_threads_env_override_clamped_to_core_count(monkeypatch):
    monkeypatch.setenv("WB_CPU_THREADS", "7")
    assert resources.cpu_threads(16) == 7
    monkeypatch.setenv("WB_CPU_THREADS", "999")
    assert resources.cpu_threads(16) == 16  # 钳位到核数
    monkeypatch.setenv("WB_CPU_THREADS", "0")
    assert resources.cpu_threads(16) == 4  # 非正整数忽略，回落默认
    monkeypatch.setenv("WB_CPU_THREADS", "abc")
    assert resources.cpu_threads(16) == 4


def test_hwenc_disabled_only_truthy_words():
    assert resources.hwenc_disabled() is False
    for value in ("1", "true", "on", " TRUE ", "On"):
        os.environ["WB_DISABLE_HWENC"] = value
        assert resources.hwenc_disabled() is True
    for value in ("0", "false", "off", "", "yes"):
        os.environ["WB_DISABLE_HWENC"] = value
        assert resources.hwenc_disabled() is False
    os.environ.pop("WB_DISABLE_HWENC", None)


def test_heavy_concurrency_default_and_override(monkeypatch):
    assert resources.heavy_concurrency() == 1
    monkeypatch.setenv("WB_HEAVY_CONCURRENCY", "3")
    assert resources.heavy_concurrency() == 3
    monkeypatch.setenv("WB_HEAVY_CONCURRENCY", "0")
    assert resources.heavy_concurrency() == 1


def test_low_priority_flags_windows_contains_below_normal_and_no_window():
    flags = resources.low_priority_flags()
    if sys.platform.startswith("win"):
        assert flags & 0x4000  # BELOW_NORMAL_PRIORITY_CLASS
        assert flags & 0x08000000  # CREATE_NO_WINDOW
        assert resources.low_priority_flags(0x20) == flags | 0x20
    else:
        assert flags == 0


def test_native_thread_env_sets_all_five_keys():
    env = resources.native_thread_env(3)
    assert env == {
        "OMP_NUM_THREADS": "3",
        "MKL_NUM_THREADS": "3",
        "OPENBLAS_NUM_THREADS": "3",
        "NUMEXPR_NUM_THREADS": "3",
        "VECLIB_MAXIMUM_THREADS": "3",
    }
    assert resources.native_thread_env()["OMP_NUM_THREADS"] == str(resources.cpu_threads())


def test_encoder_threads_hardware_only_limits_decode():
    assert resources.encoder_threads("h264_nvenc") == (resources.DECODE_THREADS_HARDWARE, 0)
    assert resources.encoder_threads("h264_amf", cpu_count=16) == (2, 0)
    assert resources.encoder_threads("libx264", cpu_count=16) == (4, 4)
    assert resources.encoder_threads("", cpu_count=16) == (4, 4)


def test_encoder_video_args_passes_crf_and_preset_through():
    args = resources.encoder_video_args("libx264", crf=23, preset="medium", threads=5)
    assert args[:2] == ["-c:v", "libx264"]
    assert args[args.index("-crf") + 1] == "23"
    assert args[args.index("-preset") + 1] == "medium"
    assert args[args.index("-threads") + 1] == "5"


def test_encoder_video_args_hardware_ignores_crf_and_threads():
    for encoder in ("h264_nvenc", "h264_amf", "h264_qsv"):
        args = resources.encoder_video_args(encoder, crf=30, threads=9)
        assert args[0:2] == ["-c:v", encoder]
        assert "-crf" not in args
        assert "-threads" not in args


def test_resolve_transcribe_device():
    assert resources.resolve_transcribe_device("cpu", has_nvidia=True) == "cpu"
    assert resources.resolve_transcribe_device("cuda", has_nvidia=False) == "cpu"
    assert resources.resolve_transcribe_device("cuda", has_nvidia=True) == "cuda"
    assert resources.resolve_transcribe_device("", has_nvidia=True) == "cuda"
    assert resources.resolve_transcribe_device("auto", has_nvidia=False) == "cpu"


def test_cuda_env_signature_changes_with_files(tmp_path):
    first = resources.cuda_env_signature(tmp_path)
    assert isinstance(first, str) and first
    cuda_dir = tmp_path / "cuda"
    cuda_dir.mkdir()
    (cuda_dir / "cublas64_12.dll").write_bytes(b"x")
    assert resources.cuda_env_signature(tmp_path) != first


def test_detect_nvidia_cuda_without_gpu_reports_reason(monkeypatch, tmp_path):
    monkeypatch.setattr(resources, "_probe_nvidia_smi", lambda: (False, "", "未检测到 NVIDIA GPU"))
    info = resources.detect_nvidia_cuda(tmp_path)
    assert info["has_nvidia"] is False
    assert info["cuda_ready"] is False
    assert "NVIDIA" in info["reason"]
    assert info["cpu_threads"] == resources.cpu_threads()


def test_merger_reexports_are_the_same_objects():
    from video_workbench.core import merger

    assert merger.cpu_threads is resources.cpu_threads
    assert merger.encoder_threads is resources.encoder_threads
    assert merger.encoder_video_args is resources.encoder_video_args
    assert merger.SOFTWARE_ENCODER == resources.SOFTWARE_ENCODER
    assert merger.PRECISE_CRF == resources.PRECISE_CRF


# ---------------------------------------------------------------------------
# cuda_dll_search_path：PATH 前置是 GPU 能不能真起来的那一行
#
# 三种变体实测（%TEMP%\wb-e2e2b-dllpath.json，同一段 60s 音频）：
#   只 os.add_dll_directory ⇒ device=cpu（RuntimeError: Library cublas64_12.dll
#                             is not found or cannot be loaded）
#   只把 <models_root>/cuda 前置进 PATH ⇒ device=cuda / float16
#   两者都做 ⇒ 与「只 PATH」逐字相同
# ⇒ 光注册 DLL 目录不够，PATH 必须参与；下面这组锁住的就是「PATH 参与了」。
# ---------------------------------------------------------------------------


def _fake_windows(monkeypatch):
    monkeypatch.setattr(resources.sys, "platform", "win32")


def test_cuda_dll_search_path_prepends_the_cuda_dir(monkeypatch, tmp_path):
    _fake_windows(monkeypatch)
    (tmp_path / "cuda").mkdir()
    got = resources.cuda_dll_search_path(tmp_path, current=r"C:\Windows")
    assert got.split(os.pathsep)[0] == str(tmp_path / "cuda")
    assert got.endswith(os.pathsep + r"C:\Windows")


def test_cuda_dll_search_path_is_idempotent_when_already_at_head(monkeypatch, tmp_path):
    _fake_windows(monkeypatch)
    (tmp_path / "cuda").mkdir()
    head = str(tmp_path / "cuda")
    current = head + os.pathsep + r"C:\Windows"
    assert resources.cuda_dll_search_path(tmp_path, current=current) == current


def test_cuda_dll_search_path_returns_empty_when_the_dir_is_missing(monkeypatch, tmp_path):
    _fake_windows(monkeypatch)
    assert resources.cuda_dll_search_path(tmp_path, current=r"C:\Windows") == ""


def test_cuda_dll_search_path_returns_empty_off_windows(monkeypatch, tmp_path):
    monkeypatch.setattr(resources.sys, "platform", "linux")
    (tmp_path / "cuda").mkdir()
    assert resources.cuda_dll_search_path(tmp_path, current="/usr/bin") == ""


def test_cuda_dll_search_path_handles_an_empty_base(monkeypatch, tmp_path):
    _fake_windows(monkeypatch)
    (tmp_path / "cuda").mkdir()
    assert resources.cuda_dll_search_path(tmp_path, current="") == str(tmp_path / "cuda")
