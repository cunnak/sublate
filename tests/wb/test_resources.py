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
    """取值域收成 auto / cpu：显卡选哪档由引擎自己看底座状态决定。

    旧域是 ``cuda`` / ``cpu``——那时父进程要显式告诉 CTranslate2「用不用 CUDA」。
    现在父进程只能表达「可以试加速」还是「只准用 CPU」，具体走 Vulkan 还是 CPU 是
    ``crispasr_runtime.resolve_active_runtime`` 的事。
    """
    assert resources.resolve_transcribe_device("cpu", has_nvidia=True) == "cpu"
    assert resources.resolve_transcribe_device("cpu", has_nvidia=False) == "cpu"
    # 老配置里的 cuda 折成 auto：旧语义「有 N 卡就用」与新语义「能加速就加速」同一件事。
    assert resources.resolve_transcribe_device("cuda", has_nvidia=True) == "auto"
    assert resources.resolve_transcribe_device("cuda", has_nvidia=False) == "cpu"
    assert resources.resolve_transcribe_device("", has_nvidia=True) == "auto"
    assert resources.resolve_transcribe_device("auto", has_nvidia=False) == "cpu"
    assert resources.resolve_transcribe_device("gpu", has_nvidia=True) == "auto"


def test_hardware_probe_keys_are_stable(monkeypatch, tmp_path):
    """``detect_nvidia_cuda`` 的键集**一个都不许少**。

    这个名字和它的键名都是历史包袱（``has_nvidia`` / ``cuda_ready`` / ``dll_dirs``
    / ``cuda_dlls``），但 ``desktop/`` 与既有用例按它们读。语义已经换成「有没有能
    加速的显卡」「底座装没装」——改名等于让 Batch 4 的桌面壳跟着改一遍，而问题没变。

    ``dll_dirs`` / ``cuda_dlls`` 现在是**恒空列表**：Vulkan 底座的 DLL 就在变体目录里、
    由二进制自己加载，不需要我们挂任何路径。删掉这两个键会让读它的旧代码拿到
    ``KeyError``，所以留着——空列表恰好是事实。
    """
    monkeypatch.setattr(resources, "_NVIDIA_CACHE", {})
    monkeypatch.setattr(resources, "_runtime_status", lambda root=None: {})
    # **未装底座的机器上不许有卡预判成「有」。** 这条把接缝钉成 False，否则本机
    # 装了 Vulkan 运行时的开发机会读到 True，判据随机器漂移。
    monkeypatch.setattr(resources, "_has_vulkan_loader", lambda: False)
    info = resources.detect_asr_hardware(tmp_path)
    assert set(info) == {
        "has_nvidia",
        "cuda_ready",
        "gpu_name",
        "reason",
        "cpu_threads",
        "dll_dirs",
        "cuda_dlls",
    }
    assert info["has_nvidia"] is False
    assert info["cuda_ready"] is False
    assert info["dll_dirs"] == [] and info["cuda_dlls"] == []
    assert info["cpu_threads"] == resources.cpu_threads()
    assert "底座" in info["reason"], "没装底座时必须给一句能直接显示的中文"


def test_hardware_probe_reads_the_runtime_status(monkeypatch, tmp_path):
    """底座就绪 + 有独显 ⇒ ready 为真、gpu_name 报独显名字。

    顺序必须与 ``crispasr._pick_gpu_index`` 一致（独显优先、其次核显）。两处不一致的
    后果是「底栏说 RTX 4060、实际跑在 Intel UHD 上」——用户看到的加速是真的，但慢得
    莫名其妙。
    """
    monkeypatch.setattr(resources, "_NVIDIA_CACHE", {})
    monkeypatch.setattr(
        resources,
        "_runtime_status",
        lambda root=None: {
            "ready": True,
            "active_variant": "vulkan",
            "installed": {"vulkan": True, "cpu": True},
            "gpu_devices": [
                {"kind": "igpu", "name": "Intel UHD Graphics"},
                {"kind": "gpu", "name": "NVIDIA RTX 4060"},
            ],
        },
    )
    info = resources.detect_asr_hardware(tmp_path)
    assert info["cuda_ready"] is True
    assert info["gpu_name"] == "NVIDIA RTX 4060", "独显必须优先于核显"
    assert "RTX 4060" in info["reason"]


def test_hardware_probe_marks_a_burnt_vulkan_as_not_ready(monkeypatch, tmp_path):
    """熔断之后不能报「已就绪」——那会让用户以为加速在用，实际在跑 CPU。

    熔断标志由 ``crispasr_runtime`` 在探活失败时写；这里只负责把它翻译成一句人话。
    """
    monkeypatch.setattr(resources, "_NVIDIA_CACHE", {})
    monkeypatch.setattr(
        resources,
        "_runtime_status",
        lambda root=None: {
            "ready": True,
            "active_variant": "cpu",
            "installed": {"vulkan": True, "cpu": True},
            "gpu_devices": [{"kind": "gpu", "name": "AMD RX 7800"}],
            "vulkan_unhealthy": True,
            "vulkan_unhealthy_reason": "VK_ERROR_DEVICE_LOST",
        },
    )
    info = resources.detect_asr_hardware(tmp_path)
    assert "CPU" in info["reason"]
    assert "VK_ERROR_DEVICE_LOST" in info["reason"], "熔断原因要透出来，否则没法排障"


def test_hardware_probe_is_cached_and_never_probes_twice(monkeypatch, tmp_path):
    """第二次读必须走缓存，**不许再探一次**。

    ``hardware_summary`` 会被底栏在每次刷新时调用；任何一次真探测都会把它的耗时
    转嫁给首屏。这条判据钉的就是「缓存真的生效」——把缓存那一行删掉不会报错，
    只会让首屏慢下去。
    """
    calls: list[int] = []

    def _status(root=None):
        calls.append(1)
        return {"ready": True, "active_variant": "cpu", "installed": {"cpu": True}}

    monkeypatch.setattr(resources, "_runtime_status", _status)
    monkeypatch.setattr(resources, "_NVIDIA_CACHE", {})
    resources.detect_asr_hardware(tmp_path)
    resources.detect_asr_hardware(tmp_path)
    assert len(calls) == 1, "第二次必须命中缓存"


def test_merger_reexports_are_the_same_objects():
    from video_workbench.core import merger

    assert merger.cpu_threads is resources.cpu_threads
    assert merger.encoder_threads is resources.encoder_threads
    assert merger.encoder_video_args is resources.encoder_video_args
    assert merger.SOFTWARE_ENCODER == resources.SOFTWARE_ENCODER
    assert merger.PRECISE_CRF == resources.PRECISE_CRF


# ------------------------------------- Batch 3 复审：三个真 bug 的锁死用例


def test_a_cpu_only_runtime_does_not_claim_gpu_acceleration(monkeypatch, tmp_path):
    """**只装了 CPU 底座 ⇒ ``cuda_ready`` 必须是 False。**

    旧写法写 ``"cuda_ready": ready``，而 ``ready`` 的语义是「任何一个变体能跑」。
    于是纯 CPU 机器报「GPU 加速就绪」，底栏显示加速在用、实际每一次转录都走 CPU。
    ``cuda_ready`` 这个名字是历史包袱，语义是**GPU 加速**能用，三个条件缺一不可：
    底座就绪 + 活跃变体是 vulkan + 没有熔断。
    """
    monkeypatch.setattr(resources, "_NVIDIA_CACHE", {})
    monkeypatch.setattr(
        resources,
        "_runtime_status",
        lambda root=None: {
            "ready": True,
            "active_variant": "cpu",
            "installed": {"cpu": True},
            "usable": {"vulkan": False, "cpu": True, "cpu-legacy": False},
            "gpu_devices": [],
            "vulkan_unhealthy": False,
        },
    )
    monkeypatch.setattr(resources, "_has_vulkan_loader", lambda: True)
    info = resources.detect_asr_hardware(tmp_path)
    assert info["cuda_ready"] is False, "纯 CPU 底座谎报了 GPU 加速就绪"
    assert "CPU 底座" in info["reason"]


def test_a_vulkan_runtime_with_a_device_is_gpu_ready(monkeypatch, tmp_path):
    """控制组：同一份读数里活跃变体换成 vulkan ⇒ ``cuda_ready`` 必须转 True。

    没有这一条，上一条的 ``False`` 可能来自「怎么都 False」（例如键名写错），
    两条一起才证明那个 ``False`` 是被活跃变体判出来的。
    """
    monkeypatch.setattr(resources, "_NVIDIA_CACHE", {})
    monkeypatch.setattr(
        resources,
        "_runtime_status",
        lambda root=None: {
            "ready": True,
            "active_variant": "vulkan",
            "installed": {"vulkan": True},
            "usable": {"vulkan": True, "cpu": False, "cpu-legacy": False},
            "gpu_devices": [{"kind": "gpu", "name": "NVIDIA RTX 4060"}],
            "vulkan_unhealthy": False,
        },
    )
    info = resources.detect_asr_hardware(tmp_path)
    assert info["cuda_ready"] is True
    assert info["gpu_name"] == "NVIDIA RTX 4060"


def test_a_burnt_vulkan_is_not_gpu_ready_even_though_it_is_installed(monkeypatch, tmp_path):
    """熔断之后 ``installed["vulkan"]`` 仍是 True，但 ``cuda_ready`` 必须是 False。

    只看 ``installed`` 会让「装了、但驱动探活失败」报成就绪——用户点转录立刻失败。
    """
    monkeypatch.setattr(resources, "_NVIDIA_CACHE", {})
    monkeypatch.setattr(
        resources,
        "_runtime_status",
        lambda root=None: {
            "ready": True,
            "active_variant": "cpu",
            "installed": {"vulkan": True, "cpu": True},
            "usable": {"vulkan": False, "cpu": True, "cpu-legacy": False},
            "gpu_devices": [{"kind": "gpu", "name": "NVIDIA RTX 4060"}],
            "vulkan_unhealthy": True,
            "vulkan_unhealthy_reason": "device lost",
        },
    )
    info = resources.detect_asr_hardware(tmp_path)
    assert info["cuda_ready"] is False
    assert "失败" in info["reason"] and "device lost" in info["reason"]


def test_a_fresh_machine_with_a_vulkan_loader_is_predicted_to_have_a_gpu(monkeypatch, tmp_path):
    """**未装底座的新机也要判得出「这机器有卡」。**

    旧写法只看 ``gpu_name`` 与 ``installed["vulkan"]``，两者都依赖探活结果，而探活
    发生在底座装完之后。于是 RTX 4060 新机首启前 ``has_nvidia=False``，
    ``resolve_transcribe_device("auto", has_nvidia=False)`` 落成 ``"cpu"``——用户装完
    底座才发现配置里写着「只用 CPU」。

    未装底座且未熔断时用 ``has_vulkan_loader()`` 做有卡预判：它是必要条件，不是
    充分条件；装完探活后 ``gpu_devices`` 有值，那两条就接管了。
    """
    monkeypatch.setattr(resources, "_NVIDIA_CACHE", {})
    monkeypatch.setattr(resources, "_runtime_status", lambda root=None: {})
    monkeypatch.setattr(resources, "_has_vulkan_loader", lambda: True)
    info = resources.detect_asr_hardware(tmp_path)
    assert info["has_nvidia"] is True, "有 Vulkan 加载器的新机被判成没卡"
    # 预判只影响「能不能试显卡」，不该顺手把「就绪」也报成真。
    assert info["cuda_ready"] is False
    assert "尚未安装" in info["reason"]
    assert resources.resolve_transcribe_device("auto", has_nvidia=info["has_nvidia"]) == "auto"


def test_a_fresh_machine_without_a_vulkan_loader_has_no_gpu(monkeypatch, tmp_path):
    """控制组：同一个空状态、加载器判 False ⇒ ``has_nvidia`` 必须是 False。"""
    monkeypatch.setattr(resources, "_NVIDIA_CACHE", {})
    monkeypatch.setattr(resources, "_runtime_status", lambda root=None: {})
    monkeypatch.setattr(resources, "_has_vulkan_loader", lambda: False)
    info = resources.detect_asr_hardware(tmp_path)
    assert info["has_nvidia"] is False
    assert resources.resolve_transcribe_device("auto", has_nvidia=False) == "cpu"


def test_a_burnt_vulkan_does_not_get_the_optimistic_prediction(monkeypatch, tmp_path):
    """熔断之后不许再拿加载器做有卡预判——那正是「装过但跑不了」的机器。

    这种机器 ``ready`` 可能是 False（vulkan 熔断、cpu 也没装），若照样预判成有卡，
    ``resolve_transcribe_device`` 会给出 ``auto``，引擎再去撞一次已经证明跑不了的
    Vulkan。
    """
    monkeypatch.setattr(resources, "_NVIDIA_CACHE", {})
    monkeypatch.setattr(
        resources,
        "_runtime_status",
        lambda root=None: {
            "ready": False,
            "active_variant": "none",
            "installed": {"vulkan": False},
            "vulkan_unhealthy": True,
            "vulkan_unhealthy_reason": "enumeration failed",
        },
    )
    monkeypatch.setattr(resources, "_has_vulkan_loader", lambda: True)
    info = resources.detect_asr_hardware(tmp_path)
    assert info["has_nvidia"] is False
    assert info["cuda_ready"] is False


def test_installing_the_runtime_invalidates_the_hardware_cache(monkeypatch, tmp_path):
    """**装完底座必须清缓存。**

    ``_NVIDIA_CACHE`` 是「上次探测结果」，而 ``gpu_name`` / ``cuda_ready`` 都来自
    装完之后的探活。不清缓存，前端重启前一直读到装之前那份「尚未安装底座」——
    用户看到「装完了，可它还说没装」。
    """
    monkeypatch.setattr(resources, "_NVIDIA_CACHE", {})
    monkeypatch.setattr(resources, "_runtime_status", lambda root=None: {})
    monkeypatch.setattr(resources, "_has_vulkan_loader", lambda: False)
    before = resources.detect_asr_hardware(tmp_path)
    assert before["has_nvidia"] is False
    assert resources.cached_nvidia(tmp_path) is not None, "第一次探测该进缓存"

    # 底座装好了：盘上状态变了，但缓存还在，读到的仍是旧值。
    monkeypatch.setattr(
        resources,
        "_runtime_status",
        lambda root=None: {
            "ready": True,
            "active_variant": "vulkan",
            "installed": {"vulkan": True},
            "gpu_devices": [{"kind": "gpu", "name": "NVIDIA RTX 4060"}],
        },
    )
    assert resources.detect_asr_hardware(tmp_path)["has_nvidia"] is False, (
        "这条证明缓存真的在起作用——不清就是读到旧值"
    )

    resources.invalidate_hardware_cache(tmp_path)
    assert resources.cached_nvidia(tmp_path) is None
    after = resources.detect_asr_hardware(tmp_path)
    assert after["has_nvidia"] is True
    assert after["cuda_ready"] is True
    assert after["gpu_name"] == "NVIDIA RTX 4060"


def test_invalidate_hardware_cache_without_a_root_clears_everything(monkeypatch, tmp_path):
    """``models_root=None`` 清全部：调用点常常刚做完一次「不知道落在哪个 root」的安装。"""
    monkeypatch.setattr(resources, "_NVIDIA_CACHE", {"a": {"has_nvidia": True}})
    monkeypatch.setattr(resources, "_has_vulkan_loader", lambda: False)
    monkeypatch.setattr(resources, "_runtime_status", lambda root=None: {})
    resources.detect_asr_hardware(tmp_path)
    assert len(resources._NVIDIA_CACHE) == 2
    resources.invalidate_hardware_cache()
    assert resources._NVIDIA_CACHE == {}


def test_the_gpu_name_prefers_the_driver_description_over_the_enumeration_name(
    monkeypatch, tmp_path
):
    """**卡名要取 `desc`，`name` 只是 Vulkan 的枚举序号。**

    真机 `crispasr.exe --diagnostics` 的 `gpu_devices` 逐字是::

        {"device_index": 0, "kind": "gpu", "name": "Vulkan0",
         "desc": "NVIDIA GeForce RTX 4060 Laptop GPU", ...}

    只读 `name` 的后果是界面显示「Vulkan0 的 Vulkan 加速已就绪」——用户既不知道那
    是哪张卡，也无从判断它有没有认错卡；而且 `Vulkan0` 这种枚举名换驱动就可能变。
    """
    monkeypatch.setattr(resources, "_NVIDIA_CACHE", {})
    monkeypatch.setattr(
        resources,
        "_runtime_status",
        lambda root=None: {
            "ready": True,
            "active_variant": "vulkan",
            "installed": {"vulkan": True},
            "gpu_devices": [
                {
                    "device_index": 0,
                    "kind": "gpu",
                    "name": "Vulkan0",
                    "desc": "NVIDIA GeForce RTX 4060 Laptop GPU",
                }
            ],
            "vulkan_unhealthy": False,
        },
    )
    info = resources.detect_asr_hardware(tmp_path)
    assert info["gpu_name"] == "NVIDIA GeForce RTX 4060 Laptop GPU"
    assert "Vulkan0" not in info["reason"], "枚举序号不许出现在给用户看的句子里"
    assert "NVIDIA GeForce RTX 4060 Laptop GPU 的 Vulkan 加速已就绪" == info["reason"]


def test_the_gpu_name_falls_back_to_name_when_there_is_no_desc(monkeypatch, tmp_path):
    """控制组：没有 `desc` 时回退 `name`——有名字总比空串好。

    某些驱动/平台（核显、软件渲染器）不给 `desc`。回退 `name` 让 `reason` 走
    「有卡名」那条分支，而不是退化成无卡名的「Vulkan 加速已就绪」。
    """
    monkeypatch.setattr(resources, "_NVIDIA_CACHE", {})
    monkeypatch.setattr(
        resources,
        "_runtime_status",
        lambda root=None: {
            "ready": True,
            "active_variant": "vulkan",
            "installed": {"vulkan": True},
            "gpu_devices": [{"kind": "gpu", "name": "Vulkan0"}],
            "vulkan_unhealthy": False,
        },
    )
    info = resources.detect_asr_hardware(tmp_path)
    assert info["gpu_name"] == "Vulkan0"
    assert info["reason"] == "Vulkan0 的 Vulkan 加速已就绪"


def test_an_empty_desc_still_falls_back_to_name(monkeypatch, tmp_path):
    """`desc` 是空串时也必须回退——空串 truthy 判断写反会让卡名整个消失。"""
    monkeypatch.setattr(resources, "_NVIDIA_CACHE", {})
    monkeypatch.setattr(
        resources,
        "_runtime_status",
        lambda root=None: {
            "ready": True,
            "active_variant": "vulkan",
            "installed": {"vulkan": True},
            "gpu_devices": [{"kind": "gpu", "name": "Vulkan0", "desc": "   "}],
            "vulkan_unhealthy": False,
        },
    )
    info = resources.detect_asr_hardware(tmp_path)
    assert info["gpu_name"] == "Vulkan0"
