"""asr_worker 的资源守卫判据（全部离线，不加载真实模型、不起子进程）。

守两件事：

1. 线程上限来自共享资源闸门（``infra.resources.cpu_threads``），不是各处自己拍脑袋；
2. ``native_thread_env`` 只补缺失键，绝不覆盖用户已设置的环境变量。

**Batch 3 删掉了本文件原来的第三件事：``.asr_device.json`` 负缓存绑定 CUDA 环境签名。**
那套机制存在的前提是「父进程里加载 CTranslate2，GPU 加载失败要记住别再试」——
迁移到 CrispASR 之后，显卡选择发生在**子进程内部**（``--gpu-backend vulkan``），
失败由 ``crispasr_runtime`` 的熔断标志（``vulkan_unhealthy``）记录，父进程既没有
``.asr_device.json`` 也不再写它。留着一份「绑定 DLL 签名」的判据只会让它恒绿——
因为被测对象已经不存在了，那种绿比红更危险。
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

PROJ = Path(__file__).resolve().parents[2]
if str(PROJ) not in sys.path:
    sys.path.insert(0, str(PROJ))

# 上面那两行 ``sys.path.insert`` 是仓库里 35 个测试文件的同一套写法：先把仓库根塞进
# 路径，再 import 产品代码。``ruff`` 的 E402 对这套写法只会误报，所以就地标注。
from video_workbench.infra import resources  # noqa: E402
from video_workbench.workers import asr_worker  # noqa: E402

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


def test_the_runtime_carries_exactly_four_callbacks():
    """``EngineRuntime`` 只剩 4 个字段——退役字段不许悄悄回来。

    ``register_cuda_dirs`` / ``pick_device`` 随 CTranslate2 一起删了。它们被删不是
    因为「没人用」，而是因为**新引擎不需要**：CrispASR 是独立子进程，显卡走
    ``--gpu-backend vulkan``，父进程既不挂 DLL 目录也不做设备探测。

    这条判据拦的是「有人照着旧记忆把字段加回去」：加回去不会报错，只会让下一个
    读代码的人以为那两个回调真的会被调用。
    """
    runtime = asr_worker._runtime()
    assert runtime.emit is asr_worker.emit
    assert runtime.load_audio is asr_worker.load_audio
    assert runtime.cpu_limit is asr_worker._cpu_limit
    assert runtime.apply_native_thread_env is asr_worker._apply_native_thread_env
    for gone in ("register_cuda_dirs", "pick_device"):
        assert not hasattr(runtime, gone), (
            f"{gone} 已随 CUDA 12 退役；CrispASR 是子进程，父进程不需要它"
        )


def test_default_engine_is_the_canonical_whisper_name():
    """默认引擎名必须是 ``whisper``，不是 ``faster-whisper``。

    ``faster-whisper`` 现在只是 ``normalize_engine_name`` 认的一个**老别名**。
    默认值写回别名会让新配置文件里出现一个规范名之外的值，而下游每一处都得再折
    一次——那正是「一张表抄三遍」的开端。
    """
    assert asr_worker.DEFAULT_ENGINE == "whisper"


def test_the_worker_no_longer_writes_a_device_probe_file():
    """``.asr_device.json`` 这套负缓存必须彻底消失。

    它曾解决「一次 GPU 加载失败 = 永久降级 CPU」的问题；现在显卡选择在子进程里，
    失败由 ``crispasr_runtime`` 的熔断标志记录。如果这个文件还被写，说明有人把
    父进程探测那条腿接回来了，而那会与底座自己的熔断互相打架。
    """
    source = Path(asr_worker.__file__).read_text(encoding="utf-8")
    code_lines = [line for line in source.splitlines() if not line.lstrip().startswith("#")]
    assert not any(".asr_device.json" in line for line in code_lines), (
        "asr_worker 的代码行里还有 .asr_device.json ⇒ 父进程探测那条腿被接回来了"
    )
