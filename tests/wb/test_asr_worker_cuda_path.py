# -*- coding: utf-8 -*-
r"""ASR 子进程里 CUDA 运行库的挂载方式（v0.3.4）。

**这条守的是一个真实故障，不是一个偏好。** 转录走的是独立子进程
(workers/asr_worker.py)，CUDA 的 11 个 DLL 放在 <models_root>/cuda。
父进程把目录告诉子进程只有两条路：

1. os.add_dll_directory（进程内注册）——resources.register_cuda_dll_dirs；
2. 把目录前置进 PATH——resources.cuda_dll_search_path。

实测（%TEMP%\wb-e2e2b-dllpath.json，同一段 60s 音频、同一台 RTX 4060）：

* 只做 ① ⇒ device=cpu，日志里一句
  「GPU 运行失败（RuntimeError: Library cublas64_12.dll is not found or cannot
  be loaded），改用 CPU」；
* 只做 ② ⇒ device=cuda / compute_type=float16，无失败行；
* ①②都做 ⇒ 与「只做 ②」逐字相同。

原因写在 _register_cuda_dirs 的注释里：CTranslate2 是在 ctranslate2.dll 内部
按文件名 LoadLibrary，而 AddDllDirectory 注册的目录不参与那条搜索链，只有 PATH
参与。⇒ 少写这一行，GPU 一定静默退回 CPU，用户只感觉「开了还是慢」。

这里只测「两条路都被走过」，不碰真 GPU、不起真进程。
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest

PROJ = Path(__file__).resolve().parents[2]
if str(PROJ) not in sys.path:
    sys.path.insert(0, str(PROJ))

from video_workbench.infra import resources  # noqa: E402
from video_workbench.workers import asr_worker  # noqa: E402


@pytest.fixture()
def clean_path(monkeypatch):
    """把 PATH 换成一条固定的短值，避免动到真环境。"""
    monkeypatch.setenv("PATH", r"C:\Windows\system32")
    return r"C:\Windows\system32"


def test_the_worker_prepends_the_cuda_dir_to_path(monkeypatch, clean_path, tmp_path):
    """主修复点：子进程必须把 <models_root>/cuda 前置进自己的 PATH。"""
    cuda_dir = tmp_path / "models" / "cuda"
    cuda_dir.mkdir(parents=True)

    monkeypatch.setattr(resources, "register_cuda_dll_dirs", lambda root: [])
    monkeypatch.setattr(
        resources, "cuda_dll_search_path", lambda root: str(cuda_dir) + os.pathsep + clean_path
    )

    asr_worker._register_cuda_dirs(str(tmp_path / "models"))

    assert os.environ["PATH"].split(os.pathsep)[0] == str(cuda_dir), (
        "PATH 首位不是 CUDA 目录 ⇒ CTranslate2 的 LoadLibrary 找不到 cublas64_12.dll，"
        "GPU 会静默退回 CPU（实测读数见本文件 docstring）"
    )


def test_the_worker_still_registers_the_dll_directory(monkeypatch, clean_path, tmp_path):
    """两条路都要走：add_dll_directory 那一路也不能被这次改动挤掉。"""
    cuda_dir = tmp_path / "models" / "cuda"
    cuda_dir.mkdir(parents=True)
    seen: list[str] = []

    def fake_register(root):
        seen.append(str(root))
        return [str(cuda_dir)]

    monkeypatch.setattr(resources, "register_cuda_dll_dirs", fake_register)
    monkeypatch.setattr(resources, "cuda_dll_search_path", lambda root: "")

    asr_worker._register_cuda_dirs(str(tmp_path / "models"))

    assert seen == [str(tmp_path / "models")], "add_dll_directory 那一路被跳过了"


def test_the_worker_logs_which_directory_it_mounted(monkeypatch, clean_path, tmp_path, capsys):
    """挂上了要能看见——否则下一次「GPU 还是回退」又要从头查。"""
    cuda_dir = tmp_path / "models" / "cuda"
    cuda_dir.mkdir(parents=True)

    monkeypatch.setattr(resources, "register_cuda_dll_dirs", lambda root: [str(cuda_dir)])
    monkeypatch.setattr(resources, "cuda_dll_search_path", lambda root: "")

    asr_worker._register_cuda_dirs(str(tmp_path / "models"))

    lines = [ln for ln in capsys.readouterr().out.splitlines() if ln.strip()]
    events = [json.loads(ln) for ln in lines]
    logs = [e for e in events if e.get("event") == "log"]
    assert logs, f"没有挂载日志，实际输出：{lines!r}"
    assert str(cuda_dir) in logs[0]["message"], (
        f"日志里没写清挂了哪个目录：{logs[0]['message']!r}"
    )


def test_the_worker_does_nothing_without_a_models_root(monkeypatch, clean_path):
    """没有 models_root 时不许瞎猜目录，也不许动 PATH。"""
    called: list[str] = []
    monkeypatch.setattr(
        resources, "register_cuda_dll_dirs", lambda root: called.append(str(root)) or []
    )
    monkeypatch.setattr(resources, "cuda_dll_search_path", lambda root: called.append("path") or "")

    asr_worker._register_cuda_dirs("")

    assert called == []
    assert os.environ["PATH"] == clean_path


def test_the_worker_survives_a_broken_resources_module(monkeypatch, clean_path):
    """取模块失败只能当「没配 CUDA」，不许把整条转录带下水。"""

    def boom(*_a, **_kw):
        raise ImportError("模拟：拿不到 resources 模块")

    monkeypatch.setattr(resources, "register_cuda_dll_dirs", boom)
    monkeypatch.setattr(resources, "cuda_dll_search_path", boom)

    asr_worker._register_cuda_dirs("C:\\whatever")  # 不抛就是通过

    assert os.environ["PATH"] == clean_path
