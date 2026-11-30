r"""Windows Named Pipe JSON-RPC sidecar。

**为什么不是 HTTP。** 桌面壳要求全链路零监听端口：渲染进程 CSP 是
connect-src 'none'，页面与后端的唯一通道就是这条 Named Pipe。管道名由
Electron 主进程生成（\\.\pipe\wb-rpc-<pid>-<hex8>）并通过
--sidecar-pipe 传进来；本模块不解析任何 TCP 地址，也不启动任何服务端 socket。

**帧格式。** 每条消息是 4 字节大端 payload 长度 + UTF-8 JSON。长度前缀
解决粘包/半包；单帧上限 32 MiB（冻结契约见 desktop/shared/ipc-contract.ts），
超限的帧在编码端直接拒绝、在解码端只读 4 字节头就拒绝，不会按声明长度分配内存。

**并发模型。** 一个连接一个读循环；Response 与 EventBus 推送共用一把写锁，
保证一帧不会被另一帧从中间切开。WorkbenchService.dispatch 在 Python 侧
本来就是线程安全的（既有 pywebview 每个 js_api 调用一个线程），这里不额外
包一层线程池：M0 的请求都是毫秒级元数据调用，真正的长任务走 JobManager。
"""

from __future__ import annotations

import ctypes
import json
import os
import struct
import threading
from typing import Any, BinaryIO, Mapping

PROTOCOL_VERSION = 1
MAX_FRAME_BYTES = 32 * 1024 * 1024

# Named Pipe 常量（winbase.h）
PIPE_ACCESS_DUPLEX = 0x00000003
PIPE_TYPE_BYTE = 0x00000000
PIPE_READMODE_BYTE = 0x00000000
PIPE_WAIT = 0x00000000
PIPE_UNLIMITED_INSTANCES = 255
ERROR_PIPE_CONNECTED = 535
_BUFFER_SIZE = 64 * 1024

_HEADER = struct.Struct(">I")
_PIPE_PREFIX = "\\\\.\\pipe\\"
_INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

_KERNEL32: Any = None
_KERNEL32_LOCK = threading.Lock()


class FrameError(ValueError):
    """帧层错误：协议不合法或超过上限。"""


class FrameTooLarge(FrameError):
    """payload 超过 32 MiB。"""


class ProtocolError(FrameError):
    """帧头/帧体/JSON 不是本协议要求的形状。"""


def normalize_pipe_name(pipe_name: str) -> str:
    r"""把裸名 wb-rpc-… 补成 \\.\pipe\wb-rpc-…；全名原样返回。"""
    text = str(pipe_name or "").strip()
    if not text:
        raise ValueError("管道名不能为空")
    if text.startswith("\\\\"):
        return text
    return _PIPE_PREFIX + text


def _read_exact(stream: BinaryIO, size: int) -> bytes:
    """从流里读满 size 字节；开头就 EOF 返回空串，半截 EOF 抛协议错。"""
    chunks: list[bytes] = []
    remaining = size
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    if remaining > 0:
        if not chunks:
            return b""
        raise ProtocolError(f"帧被截断：还差 {remaining} 字节")
    return b"".join(chunks)


def encode_frame(frame: Mapping[str, Any]) -> bytes:
    """把一帧编码成 4 字节大端长度 + UTF-8 JSON。"""
    try:
        payload = json.dumps(
            dict(frame), ensure_ascii=False, separators=(",", ":"), default=str
        ).encode("utf-8")
    except (TypeError, ValueError) as exc:  # pragma: no cover - default=str 已兜底
        raise ProtocolError(f"帧无法序列化：{exc}") from exc
    if len(payload) > MAX_FRAME_BYTES:
        raise FrameTooLarge(f"帧体 {len(payload)} 字节超过上限 {MAX_FRAME_BYTES} 字节")
    return _HEADER.pack(len(payload)) + payload


def decode_frame(payload: bytes | bytearray | memoryview) -> dict[str, Any]:
    """把已经去掉长度头的 payload 解成 JSON 对象。"""
    raw = bytes(payload)
    if len(raw) > MAX_FRAME_BYTES:
        raise FrameTooLarge(f"帧体 {len(raw)} 字节超过上限 {MAX_FRAME_BYTES} 字节")
    try:
        value = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ProtocolError(f"帧体不是合法 UTF-8 JSON：{exc}") from exc
    if not isinstance(value, dict):
        raise ProtocolError("帧体必须是 JSON 对象")
    return value


def read_frame(stream: BinaryIO) -> dict[str, Any] | None:
    """从二进制流读一帧；干净 EOF 返回 None。"""
    header = _read_exact(stream, _HEADER.size)
    if header == b"":
        return None
    length = _HEADER.unpack(header)[0]
    if length > MAX_FRAME_BYTES:
        raise FrameTooLarge(f"帧体 {length} 字节超过上限 {MAX_FRAME_BYTES} 字节")
    payload = _read_exact(stream, length)
    if payload == b"" and length:
        raise ProtocolError("帧体被截断：连接在帧头之后关闭")
    return decode_frame(payload)


# ---------------------------------------------------------------- Win32 管道


def _kernel32() -> Any:
    """懒加载 kernel32，避免在非 Windows 上 import 时炸掉。"""
    global _KERNEL32
    if _KERNEL32 is not None:
        return _KERNEL32
    if os.name != "nt":
        raise OSError("Named Pipe 只在 Windows 上可用")
    with _KERNEL32_LOCK:
        if _KERNEL32 is not None:
            return _KERNEL32
        from ctypes import wintypes

        lib = ctypes.WinDLL("kernel32", use_last_error=True)
        lib.CreateNamedPipeW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.LPVOID,
        ]
        lib.CreateNamedPipeW.restype = wintypes.HANDLE
        lib.ConnectNamedPipe.argtypes = [wintypes.HANDLE, wintypes.LPVOID]
        lib.ConnectNamedPipe.restype = wintypes.BOOL
        lib.DisconnectNamedPipe.argtypes = [wintypes.HANDLE]
        lib.DisconnectNamedPipe.restype = wintypes.BOOL
        lib.CloseHandle.argtypes = [wintypes.HANDLE]
        lib.CloseHandle.restype = wintypes.BOOL
        _KERNEL32 = lib
        return lib


def _create_pipe_instance(pipe_name: str) -> int:
    api = _kernel32()
    handle = api.CreateNamedPipeW(
        pipe_name,
        PIPE_ACCESS_DUPLEX,
        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
        PIPE_UNLIMITED_INSTANCES,
        _BUFFER_SIZE,
        _BUFFER_SIZE,
        0,
        None,
    )
    if not handle or int(handle) == _INVALID_HANDLE_VALUE:
        raise ctypes.WinError(ctypes.get_last_error())
    return int(handle)


def _pipe_stream(handle: int) -> BinaryIO:
    """把 Win32 HANDLE 包成无缓冲二进制文件对象（读循环/写锁都复用它）。"""
    import msvcrt

    fd = msvcrt.open_osfhandle(int(handle), os.O_RDWR | getattr(os, "O_BINARY", 0))
    return os.fdopen(fd, "r+b", buffering=0)


class _FrameWriter:
    """串行写帧：EventBus 线程与请求线程共用同一个管道。"""

    def __init__(self, stream: BinaryIO) -> None:
        self._stream = stream
        self._lock = threading.Lock()
        self._closed = False

    def send(self, frame: Mapping[str, Any]) -> None:
        data = encode_frame(frame)
        with self._lock:
            if self._closed:
                raise ConnectionError("管道已关闭")
            view = memoryview(data)
            while view:
                written = self._stream.write(view)
                if not written:
                    raise ConnectionError("Named Pipe 写入返回 0")
                view = view[written:]
            try:
                self._stream.flush()
            except OSError:
                pass

    def close(self) -> None:
        with self._lock:
            self._closed = True


def _serve_connection(service: Any, stream: BinaryIO, stop_event: threading.Event) -> None:
    writer = _FrameWriter(stream)

    def sink(name: str, body: str) -> None:
        try:
            payload: Any = json.loads(body)
        except (TypeError, ValueError):
            payload = body
        try:
            writer.send(
                {
                    "v": PROTOCOL_VERSION,
                    "type": "evt",
                    "name": name,
                    "payload": payload,
                }
            )
        except Exception:  # noqa: BLE001 - 事件是旁路，不能反过来杀任务
            pass

    service.events.set_sink(sink)
    try:
        while not stop_event.is_set():
            try:
                frame = read_frame(stream)
            except FrameError:
                break
            if frame is None:
                break
            _handle_frame(service, writer, frame, stop_event)
    finally:
        try:
            service.events.set_sink(None)
        except Exception:  # noqa: BLE001
            pass


def _error_payload(error: Mapping[str, Any]) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "code": str(error.get("code") or "INTERNAL"),
        "message": str(error.get("message") or "内部错误"),
        "detail": error.get("detail", ""),
    }
    if "retryable" in error:
        payload["retryable"] = bool(error["retryable"])
    return payload


def _handle_frame(
    service: Any,
    writer: _FrameWriter,
    frame: Mapping[str, Any],
    stop_event: threading.Event,
) -> None:
    kind = frame.get("type")
    if kind == "ping":
        writer.send({"v": PROTOCOL_VERSION, "type": "pong", "ts": frame.get("ts")})
        return
    if kind != "req":
        return

    request_id = str(frame.get("id") or "")
    if frame.get("v") != PROTOCOL_VERSION:
        writer.send(
            {
                "v": PROTOCOL_VERSION,
                "type": "res",
                "id": request_id,
                "ok": False,
                "error": {
                    "code": "VALIDATION",
                    "message": f"不支持的协议版本：{frame.get('v')!r}",
                    "detail": "",
                },
            }
        )
        return

    method = str(frame.get("method") or "")
    if method == "app.shutdown":
        # 先回包、再停循环：Electron 侧超时 2s 会强杀，回包必须走在关服务之前。
        writer.send(
            {
                "v": PROTOCOL_VERSION,
                "type": "res",
                "id": request_id,
                "ok": True,
                "result": {"ok": True},
            }
        )
        stop_event.set()
        return

    try:
        envelope = service.dispatch(method, frame.get("params"), request_id or None)
    except Exception as exc:  # noqa: BLE001 - 任何分发异常都要变成可读错误帧
        envelope = {
            "ok": False,
            "error": {"code": "INTERNAL", "message": str(exc) or type(exc).__name__},
        }

    if envelope.get("ok"):
        writer.send(
            {
                "v": PROTOCOL_VERSION,
                "type": "res",
                "id": request_id,
                "ok": True,
                "result": envelope.get("data"),
            }
        )
        return
    writer.send(
        {
            "v": PROTOCOL_VERSION,
            "type": "res",
            "id": request_id,
            "ok": False,
            "error": _error_payload(envelope.get("error") or {}),
        }
    )


def _serve_forever(pipe_name: str, service: Any, stop_event: threading.Event) -> None:
    api = _kernel32()
    while not stop_event.is_set():
        handle: int | None = _create_pipe_instance(pipe_name)
        try:
            connected = api.ConnectNamedPipe(handle, None)
            if not connected:
                error = ctypes.get_last_error()
                # 客户端在 Create 与 Connect 之间就接上了：ERROR_PIPE_CONNECTED 算成功。
                if error != ERROR_PIPE_CONNECTED:
                    raise ctypes.WinError(error)
            stream = _pipe_stream(handle)
            handle = None  # 所有权已经交给 stream
            try:
                _serve_connection(service, stream, stop_event)
            finally:
                try:
                    stream.close()
                except OSError:
                    pass
        finally:
            if handle is not None:
                api.CloseHandle(handle)


def serve_pipe(pipe_name: str, config_path: str | None = None) -> int:
    """以 sidecar 模式运行，直到收到 app.shutdown；返回进程退出码。"""
    from video_workbench.app.service import WorkbenchService

    resolved = normalize_pipe_name(pipe_name)
    service = WorkbenchService(config_path=config_path)
    stop_event = threading.Event()
    try:
        service.logger.info("sidecar: Named Pipe 就绪 %s", resolved)
        _serve_forever(resolved, service, stop_event)
        return 0
    finally:
        try:
            service.events.set_sink(None)
        except Exception:  # noqa: BLE001
            pass
        service.close()


__all__ = [
    "FrameError",
    "FrameTooLarge",
    "MAX_FRAME_BYTES",
    "PROTOCOL_VERSION",
    "ProtocolError",
    "decode_frame",
    "encode_frame",
    "normalize_pipe_name",
    "read_frame",
    "serve_pipe",
]
