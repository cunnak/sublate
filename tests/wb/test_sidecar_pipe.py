"""Named Pipe sidecar 的回归测试。

覆盖四件事：

1. 4 字节大端长度头的帧编解码（含 64 KiB 大帧与 32 MiB 超限拒绝）；
2. 既有 146 条 RPC 一条不少，且核心方法仍在白名单里；
3. 真子进程 + 真 Named Pipe 的 app.info 往返、ping/pong、app.shutdown 退出码 0；
4. EventBus 的推送真的变成 evt 帧（app.skin.set 触发 app.skin）；
5. 客户端空闲不发请求时，后台 EventBus 推送仍能在 200ms 内到达（overlapped 回归）。

测试只碰 tmp_path 下的配置；子进程用显式 --config，不会读写用户的
~/.video-workbench 或 ~/.bili-scribe。
"""

from __future__ import annotations

import ctypes
import io
import os
import secrets
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable

import pytest

from video_workbench.app.sidecar import (
    MAX_FRAME_BYTES,
    FrameTooLarge,
    ProtocolError,
    decode_frame,
    encode_frame,
    normalize_pipe_name,
    read_frame,
)

ROOT = Path(__file__).resolve().parents[2]
windows_only = pytest.mark.skipif(os.name != "nt", reason="Named Pipe 只在 Windows 上可用")

_INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
_GENERIC_READ = 0x80000000
_GENERIC_WRITE = 0x40000000
_OPEN_EXISTING = 3
_ERROR_FILE_NOT_FOUND = 2
_ERROR_PIPE_BUSY = 231

_KERNEL32: Any = None
if os.name == "nt":
    from ctypes import wintypes

    _KERNEL32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _KERNEL32.CreateFileW.argtypes = [
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HANDLE,
    ]
    _KERNEL32.CreateFileW.restype = wintypes.HANDLE
    _KERNEL32.WaitNamedPipeW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD]
    _KERNEL32.WaitNamedPipeW.restype = wintypes.BOOL
    _KERNEL32.PeekNamedPipe.argtypes = [
        wintypes.HANDLE,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.LPDWORD,
        wintypes.LPDWORD,
        wintypes.LPDWORD,
    ]
    _KERNEL32.PeekNamedPipe.restype = wintypes.BOOL


def test_frame_codec_round_trips_a_64k_payload() -> None:
    frame = {
        "v": 1,
        "type": "req",
        "id": "frame-1",
        "method": "app.info",
        "params": {"blob": "x" * (64 * 1024)},
    }
    encoded = encode_frame(frame)
    assert int.from_bytes(encoded[:4], "big") == len(encoded) - 4
    assert decode_frame(encoded[4:]) == frame
    assert read_frame(io.BytesIO(encoded)) == frame
    assert read_frame(io.BytesIO(b"")) is None


def test_frames_over_32_mib_are_rejected_on_both_sides() -> None:
    oversized = {
        "v": 1,
        "type": "req",
        "id": "too-big",
        "method": "app.info",
        "params": "x" * (MAX_FRAME_BYTES + 1),
    }
    with pytest.raises(FrameTooLarge):
        encode_frame(oversized)
    # 只看 4 字节头就拒绝，不按声明长度分配 32 MiB 的帧体。
    header_only = io.BytesIO((MAX_FRAME_BYTES + 1).to_bytes(4, "big"))
    with pytest.raises(FrameTooLarge):
        read_frame(header_only)


def test_malformed_json_and_non_object_frames_are_rejected() -> None:
    with pytest.raises(ProtocolError):
        decode_frame(b"not json")
    with pytest.raises(ProtocolError):
        decode_frame(b"[1, 2, 3]")


def test_existing_rpc_table_is_not_reduced(service) -> None:
    baseline_path = Path(__file__).with_name("rpc_baseline.txt")
    baseline = {
        line.strip()
        for line in baseline_path.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.startswith("#")
    }
    assert len(baseline) == 148, f"基线名单应为 148 条，实际 {len(baseline)} 条"
    names = set(service.router.names())
    missing = sorted(baseline - names)
    added = sorted(names - baseline)
    assert not missing, f"既有 RPC 被删：{missing}"
    assert not added, f"出现未登记的新 RPC：{added}"
    assert len(names) == 148, f"RPC 总数应为 148，实际 {len(names)}"


def test_main_dispatches_sidecar_before_opening_a_window(monkeypatch, tmp_path) -> None:
    import video_workbench.app.sidecar as sidecar_module
    from video_workbench import desktop

    seen: dict[str, Any] = {}

    def fake_serve(pipe_name: str, config_path: str | None = None) -> int:
        seen["pipe"] = pipe_name
        seen["config"] = config_path
        return 0

    def boom(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("--sidecar-pipe 不该建窗：分叉必须发生在 create_window 之前")

    monkeypatch.setattr(sidecar_module, "serve_pipe", fake_serve)
    monkeypatch.setattr(desktop, "create_window", boom)

    cfg = tmp_path / "config.yaml"
    rc = desktop.main(["--sidecar-pipe", "wb-rpc-1-deadbeef", "--config", str(cfg)])
    assert rc == 0
    assert seen == {"pipe": "wb-rpc-1-deadbeef", "config": str(cfg)}


class _PipeClient:
    """测试侧最小客户端：同步发送 + PeekNamedPipe 轮询读。

    不用「一个读线程 + 主线程写」：Windows 的 FileIO 在另一个线程阻塞 read 时，
    主线程 write 可能一直等同一把内部锁。测试里的请求都是串行的，同步读就够。
    """

    def __init__(self, pipe_name: str, timeout: float = 30.0) -> None:
        self._handle, self._stream = _connect_pipe(pipe_name, timeout)

    def send(self, frame: dict[str, Any]) -> None:
        self._stream.write(encode_frame(frame))
        self._stream.flush()

    def next_frame(self, timeout: float = 30.0) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        while True:
            available = _peek_bytes(self._handle)
            if available > 0:
                if available < 4:
                    time.sleep(0.01)
                    continue
                frame = read_frame(self._stream)
                if frame is None:
                    raise ConnectionError("Named Pipe 已关闭")
                return frame
            if time.monotonic() >= deadline:
                raise TimeoutError("等待 Named Pipe 响应超时")
            time.sleep(0.01)

    def wait_for(
        self, predicate: Callable[[dict[str, Any]], bool], timeout: float = 30.0
    ) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("等待 Named Pipe 响应超时")
            frame = self.next_frame(remaining)
            if predicate(frame):
                return frame

    def close(self) -> None:
        try:
            self._stream.close()
        except OSError:
            pass


def _peek_bytes(handle: int) -> int:
    available = wintypes.DWORD()
    ok = _KERNEL32.PeekNamedPipe(handle, None, 0, None, ctypes.byref(available), None)
    if not ok:
        error = ctypes.get_last_error()
        if error in (109, 233):  # ERROR_BROKEN_PIPE / ERROR_PIPE_NOT_CONNECTED
            return 0
        raise OSError(error, "PeekNamedPipe 失败")
    return int(available.value)


def _connect_pipe(pipe_name: str, timeout: float = 30.0):
    full_name = normalize_pipe_name(pipe_name)
    deadline = time.monotonic() + timeout
    last_error = 0
    while time.monotonic() < deadline:
        handle = _KERNEL32.CreateFileW(
            full_name,
            _GENERIC_READ | _GENERIC_WRITE,
            0,
            None,
            _OPEN_EXISTING,
            0,
            None,
        )
        if handle:
            raw = int(handle)
            if raw != _INVALID_HANDLE_VALUE:
                import msvcrt

                fd = msvcrt.open_osfhandle(raw, os.O_RDWR | getattr(os, "O_BINARY", 0))
                return raw, os.fdopen(fd, "r+b", buffering=0)
        last_error = ctypes.get_last_error()
        if last_error == _ERROR_PIPE_BUSY:
            _KERNEL32.WaitNamedPipeW(full_name, 200)
        else:
            time.sleep(0.05)
    raise TimeoutError(f"连不上 Named Pipe {full_name}（last_error={last_error}）")


def _start_sidecar(cfg_path: Path) -> tuple[str, subprocess.Popen[bytes]]:
    pipe_name = f"wb-rpc-{os.getpid()}-{secrets.token_hex(4)}"
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    proc = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "video_workbench.desktop",
            "--sidecar-pipe",
            pipe_name,
            "--config",
            str(cfg_path),
        ],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    return pipe_name, proc


def _kill(proc: subprocess.Popen[bytes]) -> None:
    if proc.poll() is None:
        proc.kill()
    try:
        proc.communicate(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()


@windows_only
def test_real_pipe_app_info_roundtrip_ping_and_shutdown_exit_zero(cfg_path) -> None:
    pipe_name, proc = _start_sidecar(cfg_path)
    client: _PipeClient | None = None
    try:
        client = _PipeClient(pipe_name)
        client.send({"v": 1, "type": "ping", "ts": 1234})
        pong = client.wait_for(lambda frame: frame.get("type") == "pong")
        assert pong["ts"] == 1234

        client.send({"v": 1, "type": "req", "id": "info-1", "method": "app.info"})
        response = client.wait_for(
            lambda frame: frame.get("type") == "res" and frame.get("id") == "info-1"
        )
        assert response["ok"] is True
        assert response["result"]["name"]
        assert response["result"]["version"]

        client.send({"v": 1, "type": "req", "id": "shutdown-1", "method": "app.shutdown"})
        ack = client.wait_for(
            lambda frame: frame.get("type") == "res" and frame.get("id") == "shutdown-1"
        )
        assert ack == {
            "v": 1,
            "type": "res",
            "id": "shutdown-1",
            "ok": True,
            "result": {"ok": True},
        }
        assert proc.wait(timeout=30) == 0
    finally:
        _kill(proc)
        if client is not None:
            client.close()


@windows_only
def test_event_bus_push_arrives_as_an_evt_frame(cfg_path) -> None:
    pipe_name, proc = _start_sidecar(cfg_path)
    client: _PipeClient | None = None
    try:
        client = _PipeClient(pipe_name)
        client.send(
            {
                "v": 1,
                "type": "req",
                "id": "skin-1",
                "method": "app.skin.set",
                "params": {"skin": "exhibition"},
            }
        )
        seen: dict[str, dict[str, Any]] = {}
        deadline = time.monotonic() + 30
        while "evt" not in seen or "res" not in seen:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"没等到 app.skin 的 evt/res 帧：{seen}")
            frame = client.next_frame(remaining)
            if frame.get("type") == "evt" and frame.get("name") == "app.skin":
                seen["evt"] = frame
            elif frame.get("type") == "res" and frame.get("id") == "skin-1":
                seen["res"] = frame

        assert seen["evt"]["payload"] == {"skin": "exhibition"}
        assert seen["res"]["ok"] is True
        assert seen["res"]["result"] == {"skin": "exhibition"}

        client.send({"v": 1, "type": "req", "id": "shutdown-2", "method": "app.shutdown"})
        ack = client.wait_for(
            lambda frame: frame.get("type") == "res" and frame.get("id") == "shutdown-2"
        )
        assert ack["ok"] is True
        assert proc.wait(timeout=30) == 0
    finally:
        _kill(proc)
        if client is not None:
            client.close()


@windows_only
def test_idle_client_receives_background_event_without_sending_a_request() -> None:
    """客户端连上后不发任何帧，后台 EventBus 仍必须在 200ms 内推来 evt。

    旧实现把同步 ReadFile 和同步 WriteFile 放在同一个 FileIO 上，客户端一空闲
    （读线程阻塞）后台推送就可能卡在写锁/句柄内部锁上。这里不经过「先发请求再读」
    的路径，事件由独立线程直接投进 EventBus。
    """
    import logging

    import video_workbench.app.sidecar as sidecar_module
    from video_workbench.app.events import EventBus

    class _FakeService:
        def __init__(self) -> None:
            self.events = EventBus()
            self.logger = logging.getLogger("wb-sidecar-test")

        def close(self) -> None:
            self.events.close()

    pipe_name = f"wb-rpc-{os.getpid()}-{secrets.token_hex(4)}"
    service = _FakeService()
    stop = threading.Event()
    server = threading.Thread(
        target=sidecar_module._serve_forever,
        args=(normalize_pipe_name(pipe_name), service, stop),
        daemon=True,
    )
    server.start()
    client: _PipeClient | None = None
    try:
        client = _PipeClient(pipe_name)
        # 给 _serve_connection 一点时间安装 sink；这段时间不计入推送时延。
        time.sleep(0.1)
        pushed_at = time.perf_counter()

        def push() -> None:
            service.events.emit_now("test.background", {"seq": 1})

        threading.Thread(target=push, daemon=True).start()
        frame = client.next_frame(timeout=2.0)
        elapsed_ms = (time.perf_counter() - pushed_at) * 1000
        assert frame["type"] == "evt"
        assert frame["name"] == "test.background"
        assert frame["payload"] == {"seq": 1}
        assert elapsed_ms < 200, f"空闲客户端收到后台事件用了 {elapsed_ms:.1f}ms（预算 200ms）"

        client.send({"v": 1, "type": "req", "id": "shutdown-idle", "method": "app.shutdown"})
        ack = client.wait_for(
            lambda item: item.get("type") == "res" and item.get("id") == "shutdown-idle"
        )
        assert ack["ok"] is True
    finally:
        if client is not None:
            client.close()
        stop.set()
        server.join(timeout=5)
        service.close()
