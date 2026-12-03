r"""`sidecar.register_picked_dir` 传输层控制命令的回归测试（D17.3）。

背景：`fs.pick` 搬到 Electron 主进程后，Python 侧再也看不到「用户真的在系统对话框里
点过哪个目录」。没有这条登记命令，用户在工作区外选一次输出目录，`merge.start` 就会
判 `VALIDATION`（`service._resolve_manual_out_dir` 只认工作区内或本进程登记过的目录）。

覆盖三件事：

1. 经传输层登记一个工作区外目录后，`_resolve_manual_out_dir` 从抛 `VALIDATION`
   变成通过（登记前必须先红一次，否则用例测不到效果）；
2. 相对路径、空路径、`\\?\` / `\\.\` 设备路径、非字符串与缺参一律被拒，且不进
   `service._picked_dirs`；
3. 该命令**不在** `service.router` 里——RPC 基线仍然是 147 条。

真实 Named Pipe 那一条只在环境允许客户端连管道时才跑：某些沙箱（AppContainer 类）
里 `CreateFileW` 连本进程刚建的实例会 ACCESS_DENIED，`test_sidecar_pipe.py` 的三条
真管道用例在同样环境下一样是红的。那是环境差异，不是产品差异，所以这里按
`PermissionError` 精确 skip，连上之后的任何断言失败都是真红。
"""

from __future__ import annotations

import os
import secrets
import threading
import time
from pathlib import Path
from typing import Any, BinaryIO, Mapping

import pytest

from video_workbench.app.errors import WBError
from video_workbench.app.sidecar import (
    _handle_frame,
    _serve_forever,
    encode_frame,
    normalize_pipe_name,
    read_frame,
)

windows_only = pytest.mark.skipif(os.name != "nt", reason="Named Pipe 只在 Windows 上可用")


class _RecordingWriter:
    """`_handle_frame` 需要的写入口，只把帧记下来（不碰真管道）。"""

    def __init__(self) -> None:
        self.frames: list[dict[str, Any]] = []

    def send(self, frame: Mapping[str, Any], *, wait: bool = False, timeout: float = 30.0) -> None:
        self.frames.append(dict(frame))


def _request(service: Any, method: str, params: Any = None) -> dict[str, Any]:
    writer = _RecordingWriter()
    frame: dict[str, Any] = {"v": 1, "type": "req", "id": "pick-dir-1", "method": method}
    if params is not None:
        frame["params"] = params
    _handle_frame(service, writer, frame, threading.Event())
    assert writer.frames, "传输层对 sidecar.register_picked_dir 没有回帧"
    return writer.frames[0]


def _external_dir(tmp_path: Path) -> Path:
    """造一个**不在** `_allowed_roots` 里的目录。

    conftest 的夹具把 `source_path` 放在 tmp_path 里，于是 `_allowed_roots()` 会把整个
    tmp_path 算成工作区（`dirname(source_path)`）——所以「工作区外」必须落在 tmp_path 的
    **同级**目录上，不能是 tmp_path 的子目录。
    """
    target = tmp_path.parent / (tmp_path.name + "-external-out")
    target.mkdir()
    return target


def test_registering_a_picked_dir_unblocks_a_folder_outside_the_workspace(
    service, tmp_path: Path
) -> None:
    external = _external_dir(tmp_path)

    with pytest.raises(WBError) as rejected:
        service._resolve_manual_out_dir(str(external))
    assert rejected.value.code == "VALIDATION", (
        "工作区外目录必须先是 VALIDATION，否则本用例测不到登记的作用"
    )

    frame = _request(service, "sidecar.register_picked_dir", {"path": str(external)})
    assert frame["ok"] is True, frame
    assert frame["result"] == {"ok": True, "path": str(external)}, frame

    assert service._resolve_manual_out_dir(str(external)) == Path(os.path.abspath(str(external)))


@pytest.mark.parametrize(
    ("params", "label"),
    [
        ({"path": "outputs"}, "相对路径"),
        ({"path": ""}, "空路径"),
        ({"path": "   "}, "全空白路径"),
        ({"path": "\\\\.\\C:\\Windows"}, "设备命名空间 \\.\\"),
        ({"path": "\\\\?\\C:\\Windows"}, "设备命名空间 \\\\?\\"),
        ({}, "缺 path 键"),
        ({"path": 123}, "path 不是字符串"),
        ("C:\\Windows", "params 不是 dict"),
        (None, "params 缺失"),
    ],
)
def test_invalid_picked_dirs_are_rejected_and_never_remembered(
    service, params: Any, label: str
) -> None:
    before = list(service._picked_dirs)

    frame = _request(service, "sidecar.register_picked_dir", params)

    assert frame["ok"] is False, label
    assert frame["error"] == {
        "code": "VALIDATION",
        "message": "目录路径不合法",
        "detail": "",
    }, label
    assert list(service._picked_dirs) == before, f"{label} 不该被写进 _picked_dirs"


def test_the_control_command_does_not_touch_the_147_rpc_baseline(service) -> None:
    baseline_path = Path(__file__).with_name("rpc_baseline.txt")
    baseline = [
        line.strip()
        for line in baseline_path.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.startswith("#")
    ]
    assert len(baseline) == 147, f"基线名单应为 147 条，实际 {len(baseline)} 条"

    names = set(service.router.names())
    assert len(names) == 147, f"RPC 总数应为 147，实际 {len(names)}"
    assert "sidecar.register_picked_dir" not in names, "传输层控制命令不许进 RPC 路由表"
    leaked = sorted(name for name in names if name.startswith("sidecar."))
    assert not leaked, f"路由表里出现了 sidecar.* 传输层命令：{leaked}"


def _connect_client(pipe_name: str, timeout: float = 15.0) -> BinaryIO:
    """连上一条真管道；环境不给连（沙箱 ACL）就 skip，连上之后一律不兜底。"""
    full_name = normalize_pipe_name(pipe_name)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            return open(full_name, "r+b", buffering=0)
        except FileNotFoundError:
            time.sleep(0.05)
        except PermissionError as exc:  # 沙箱/AppContainer 不给客户端连管道
            pytest.skip(f"环境禁止 Named Pipe 客户端连接（{exc.__class__.__name__}: {exc}）")
    raise AssertionError(f"15s 内连不上 Named Pipe {full_name}")


@windows_only
def test_a_real_named_pipe_registers_the_folder(service, tmp_path: Path) -> None:
    external = _external_dir(tmp_path)
    with pytest.raises(WBError) as rejected:
        service._resolve_manual_out_dir(str(external))
    assert rejected.value.code == "VALIDATION"

    pipe_name = f"wb-rpc-{os.getpid()}-{secrets.token_hex(4)}"
    stop = threading.Event()
    server = threading.Thread(
        target=_serve_forever,
        args=(normalize_pipe_name(pipe_name), service, stop),
        daemon=True,
    )
    server.start()
    stream = _connect_client(pipe_name)
    try:
        stream.write(
            encode_frame(
                {
                    "v": 1,
                    "type": "req",
                    "id": "pick-over-pipe-1",
                    "method": "sidecar.register_picked_dir",
                    "params": {"path": str(external)},
                }
            )
        )
        reply: dict[str, Any] | None = None
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            frame = read_frame(stream)
            if frame is None:
                break
            if frame.get("type") == "res" and frame.get("id") == "pick-over-pipe-1":
                reply = frame
                break
        assert reply is not None, "管道上没有等到 sidecar.register_picked_dir 的回帧"
        assert reply["ok"] is True, reply
        assert reply["result"] == {"ok": True, "path": str(external)}, reply

        assert service._resolve_manual_out_dir(str(external)) == Path(
            os.path.abspath(str(external))
        )
    finally:
        try:
            stream.close()
        except OSError:
            pass
        stop.set()
        server.join(timeout=10)
