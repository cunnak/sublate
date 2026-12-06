r"""Windows Named Pipe JSON-RPC sidecar。

为什么不是 HTTP。桌面壳要求全链路零监听端口：渲染进程 CSP 是
connect-src 'none'，页面与后端的唯一通道就是这条 Named Pipe。管道名由
Electron 主进程生成（\\.\pipe\wb-rpc-<pid>-<hex8>）并通过
--sidecar-pipe 传进来；本模块不解析任何 TCP 地址，也不启动任何服务端 socket。

帧格式。每条消息是 4 字节大端 payload 长度 + UTF-8 JSON。长度前缀
解决粘包/半包；单帧上限 32 MiB（冻结契约见 desktop/shared/ipc-contract.ts），
超限的帧在编码端直接拒绝、在解码端只读 4 字节头就拒绝，不会按声明长度分配内存。

并发模型。连接句柄以 FILE_FLAG_OVERLAPPED 打开；读、写各自用 OVERLAPPED +
事件等待，读循环不会被一次写操作堵住。请求交给 ThreadPoolExecutor 分发；
响应与 EventBus 推送统一进入一个专用写队列线程，保证一帧不会被另一帧从
中间切开，也不会因为客户端暂时不读而把后台事件线程卡死。
"""

from __future__ import annotations

import ctypes
import json
import os
import queue
import struct
import threading
from concurrent.futures import ThreadPoolExecutor
from typing import Any, BinaryIO, Mapping

PROTOCOL_VERSION = 1
MAX_FRAME_BYTES = 32 * 1024 * 1024

# Named Pipe 常量（winbase.h）
PIPE_ACCESS_DUPLEX = 0x00000003
PIPE_TYPE_BYTE = 0x00000000
PIPE_READMODE_BYTE = 0x00000000
PIPE_WAIT = 0x00000000
PIPE_UNLIMITED_INSTANCES = 255
FILE_FLAG_OVERLAPPED = 0x40000000
ERROR_PIPE_CONNECTED = 535
ERROR_PIPE_BUSY = 231
ERROR_BROKEN_PIPE = 109
ERROR_PIPE_NOT_CONNECTED = 233
ERROR_IO_PENDING = 997
ERROR_OPERATION_ABORTED = 995
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 258
INFINITE = 0xFFFFFFFF
_BUFFER_SIZE = 64 * 1024
_READ_CHUNK = 1024 * 1024

_HEADER = struct.Struct(">I")
_PIPE_PREFIX = "\\\\.\\pipe\\"
_INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value


class _Overlapped(ctypes.Structure):
    """OVERLAPPED 的最小布局；不依赖 ctypes.wintypes（它没有这个类型）。"""

    _fields_ = [
        ("Internal", ctypes.c_size_t),
        ("InternalHigh", ctypes.c_size_t),
        ("Offset", ctypes.c_uint32),
        ("OffsetHigh", ctypes.c_uint32),
        ("hEvent", ctypes.c_void_p),
    ]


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

        lib = ctypes.WinDLL("kernel32", use_last_error=True)
        handle = ctypes.c_void_p
        dword = ctypes.c_uint32
        bool_int = ctypes.c_int

        lib.CreateNamedPipeW.argtypes = [
            ctypes.c_wchar_p,
            dword,
            dword,
            dword,
            dword,
            dword,
            dword,
            ctypes.c_void_p,
        ]
        lib.CreateNamedPipeW.restype = handle
        lib.ConnectNamedPipe.argtypes = [handle, ctypes.POINTER(_Overlapped)]
        lib.ConnectNamedPipe.restype = bool_int
        lib.DisconnectNamedPipe.argtypes = [handle]
        lib.DisconnectNamedPipe.restype = bool_int
        lib.ReadFile.argtypes = [
            handle,
            ctypes.c_void_p,
            dword,
            ctypes.POINTER(dword),
            ctypes.POINTER(_Overlapped),
        ]
        lib.ReadFile.restype = bool_int
        lib.WriteFile.argtypes = [
            handle,
            ctypes.c_void_p,
            dword,
            ctypes.POINTER(dword),
            ctypes.POINTER(_Overlapped),
        ]
        lib.WriteFile.restype = bool_int
        lib.GetOverlappedResult.argtypes = [
            handle,
            ctypes.POINTER(_Overlapped),
            ctypes.POINTER(dword),
            bool_int,
        ]
        lib.GetOverlappedResult.restype = bool_int
        lib.CreateEventW.argtypes = [ctypes.c_void_p, bool_int, bool_int, ctypes.c_wchar_p]
        lib.CreateEventW.restype = handle
        lib.WaitForSingleObject.argtypes = [handle, dword]
        lib.WaitForSingleObject.restype = dword
        lib.CloseHandle.argtypes = [handle]
        lib.CloseHandle.restype = bool_int
        if hasattr(lib, "CancelIoEx"):
            lib.CancelIoEx.argtypes = [handle, ctypes.POINTER(_Overlapped)]
            lib.CancelIoEx.restype = bool_int
        _KERNEL32 = lib
        return lib


def _new_overlapped(api: Any) -> tuple[_Overlapped, int]:
    event = api.CreateEventW(None, 1, 0, None)
    if not event:
        raise ctypes.WinError(ctypes.get_last_error())
    overlapped = _Overlapped()
    overlapped.hEvent = event
    return overlapped, int(event)


def _wait_handle(api: Any, event: int, timeout: int = INFINITE) -> int:
    result = int(api.WaitForSingleObject(event, timeout))
    if result == WAIT_OBJECT_0:
        return result
    if result == WAIT_TIMEOUT:
        return result
    raise ctypes.WinError(ctypes.get_last_error())


def _overlapped_result(api: Any, handle: int, overlapped: _Overlapped) -> int:
    transferred = ctypes.c_uint32(0)
    ok = api.GetOverlappedResult(handle, ctypes.byref(overlapped), ctypes.byref(transferred), 0)
    if not ok:
        raise ctypes.WinError(ctypes.get_last_error())
    return int(transferred.value)


def _create_pipe_instance(pipe_name: str) -> int:
    api = _kernel32()
    handle = api.CreateNamedPipeW(
        pipe_name,
        PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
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


def _connect_pipe(api: Any, handle: int, stop_event: threading.Event | None = None) -> bool:
    overlapped, event = _new_overlapped(api)
    try:
        ok = api.ConnectNamedPipe(handle, ctypes.byref(overlapped))
        if not ok:
            error = ctypes.get_last_error()
            if error == ERROR_PIPE_CONNECTED:
                return True
            if error != ERROR_IO_PENDING:
                raise ctypes.WinError(error)
            while True:
                wait = _wait_handle(api, event, 100 if stop_event is not None else INFINITE)
                if wait == WAIT_OBJECT_0:
                    break
                if wait == WAIT_TIMEOUT and stop_event is not None:
                    if stop_event.is_set():
                        if hasattr(api, "CancelIoEx"):
                            api.CancelIoEx(handle, ctypes.byref(overlapped))
                        return False
                    continue
                raise ctypes.WinError(ctypes.get_last_error())
        _overlapped_result(api, handle, overlapped)
        return True
    finally:
        api.CloseHandle(event)


def _read_exact_handle(
    handle: int,
    size: int,
    api: Any,
    stop_event: threading.Event | None = None,
) -> bytes:
    if size <= 0:
        return b""
    chunks: list[bytes] = []
    remaining = size
    while remaining > 0:
        chunk_size = min(remaining, _READ_CHUNK)
        buffer = ctypes.create_string_buffer(chunk_size)
        overlapped, event = _new_overlapped(api)
        try:
            ok = api.ReadFile(
                handle,
                buffer,
                chunk_size,
                None,
                ctypes.byref(overlapped),
            )
            pending = not ok
            if pending:
                error = ctypes.get_last_error()
                if error in (ERROR_BROKEN_PIPE, ERROR_PIPE_NOT_CONNECTED):
                    if not chunks:
                        return b""
                    raise ProtocolError(f"帧被截断：还差 {remaining} 字节")
                if error != ERROR_IO_PENDING:
                    raise ctypes.WinError(error)
            # 同步完成时事件不会置位，必须直接取结果，不能等 event。
            if pending:
                while True:
                    wait = _wait_handle(api, event, 100 if stop_event is not None else INFINITE)
                    if wait == WAIT_OBJECT_0:
                        break
                    if wait == WAIT_TIMEOUT and stop_event is not None:
                        if stop_event.is_set():
                            if hasattr(api, "CancelIoEx"):
                                api.CancelIoEx(handle, ctypes.byref(overlapped))
                            api.WaitForSingleObject(event, INFINITE)
                            return b""
                        continue
                    raise ctypes.WinError(ctypes.get_last_error())
            count = _overlapped_result(api, handle, overlapped)
            if count <= 0:
                if not chunks:
                    return b""
                raise ProtocolError(f"帧被截断：还差 {remaining} 字节")
            chunks.append(buffer.raw[:count])
            remaining -= count
        finally:
            api.CloseHandle(event)
    return b"".join(chunks)


def _read_frame_handle(
    handle: int,
    api: Any,
    stop_event: threading.Event | None = None,
) -> dict[str, Any] | None:
    header = _read_exact_handle(handle, _HEADER.size, api, stop_event)
    if header == b"":
        return None
    length = _HEADER.unpack(header)[0]
    if length > MAX_FRAME_BYTES:
        raise FrameTooLarge(f"帧体 {length} 字节超过上限 {MAX_FRAME_BYTES} 字节")
    payload = _read_exact_handle(handle, length, api, stop_event)
    if payload == b"" and length:
        raise ProtocolError("帧体被截断：连接在帧头之后关闭")
    return decode_frame(payload)


def _write_all_handle(handle: int, data: bytes, api: Any) -> None:
    view = memoryview(data)
    while view:
        chunk = bytes(view)
        buffer = ctypes.create_string_buffer(chunk)
        overlapped, event = _new_overlapped(api)
        try:
            ok = api.WriteFile(
                handle,
                buffer,
                len(chunk),
                None,
                ctypes.byref(overlapped),
            )
            pending = not ok
            if pending:
                error = ctypes.get_last_error()
                if error in (ERROR_BROKEN_PIPE, ERROR_PIPE_NOT_CONNECTED):
                    raise ConnectionError("Named Pipe 连接已关闭")
                if error != ERROR_IO_PENDING:
                    raise ctypes.WinError(error)
                _wait_handle(api, event, INFINITE)
            # 同步完成时事件不会置位，必须直接取结果，不能等 event。
            count = _overlapped_result(api, handle, overlapped)
            if count <= 0:
                raise ConnectionError("Named Pipe 写入返回 0")
            view = view[count:]
        finally:
            api.CloseHandle(event)


_STOP = object()


class _WriteRequest:
    __slots__ = ("data", "done", "error")

    def __init__(self, data: bytes) -> None:
        self.data = data
        self.done = threading.Event()
        self.error: BaseException | None = None


class _FrameWriter:
    """专用写队列线程：所有 WriteFile 串行，调用方只入队，不阻塞读循环。"""

    def __init__(self, handle: int, api: Any, stop_event: threading.Event) -> None:
        self._handle = handle
        self._api = api
        self._stop_event = stop_event
        self._queue: queue.Queue[Any] = queue.Queue()
        self._closed = False
        self._error: BaseException | None = None
        self._thread = threading.Thread(target=self._run, name="wb-sidecar-writer", daemon=True)
        self._thread.start()

    def send(self, frame: Mapping[str, Any], *, wait: bool = False, timeout: float = 30.0) -> None:
        request = _WriteRequest(encode_frame(frame))
        if self._closed:
            raise ConnectionError("管道已关闭")
        self._queue.put(request)
        if wait:
            if not request.done.wait(timeout):
                raise TimeoutError("等待 Named Pipe 写入超时")
            if request.error is not None:
                raise request.error

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._queue.put(_STOP)
        self._thread.join(timeout=5)

    def _fail_pending(self, error: BaseException) -> None:
        while True:
            try:
                item = self._queue.get_nowait()
            except queue.Empty:
                return
            if item is _STOP:
                continue
            if isinstance(item, _WriteRequest):
                item.error = error
                item.done.set()

    def _run(self) -> None:
        while True:
            item = self._queue.get()
            if item is _STOP:
                return
            request = item
            try:
                _write_all_handle(self._handle, request.data, self._api)
            except BaseException as exc:  # noqa: BLE001 - 写失败要通知所有等待者并停服务
                self._error = exc
                request.error = exc
                try:
                    self._stop_event.set()
                except Exception:  # noqa: BLE001
                    pass
                self._fail_pending(exc)
                return
            finally:
                request.done.set()


def _serve_connection(
    service: Any,
    handle: int,
    api: Any,
    stop_event: threading.Event,
) -> None:
    writer = _FrameWriter(handle, api, stop_event)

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

    try:
        service.events.set_sink(sink)
    except Exception:  # noqa: BLE001
        pass

    pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix="wb-sidecar")
    try:
        while not stop_event.is_set():
            try:
                frame = _read_frame_handle(handle, api, stop_event)
            except FrameError:
                break
            except OSError:
                break
            if frame is None:
                break
            if frame.get("type") == "ping":
                writer.send(
                    {
                        "v": PROTOCOL_VERSION,
                        "type": "pong",
                        "ts": frame.get("ts"),
                    }
                )
                continue
            pool.submit(_handle_frame, service, writer, frame, stop_event)
    finally:
        try:
            service.events.set_sink(None)
        except Exception:  # noqa: BLE001
            pass
        pool.shutdown(wait=True)
        writer.close()


def _error_payload(error: Mapping[str, Any]) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "code": str(error.get("code") or "INTERNAL"),
        "message": str(error.get("message") or "内部错误"),
        "detail": error.get("detail", ""),
    }
    if "retryable" in error:
        payload["retryable"] = bool(error["retryable"])
    # 语义码是**追加**字段，与 WBError.to_payload() 同一套键名、同一套省略规则：
    # 两个键各自独立判断，只有存在且非空才挂上去。都不给时这里仍然只返回
    # code / message / detail（+ 有 retryable 时那一键）——那是既有用例逐字比过的形状。
    msg_code = error.get("msg_code")
    if isinstance(msg_code, str) and msg_code:
        payload["msg_code"] = msg_code
    msg_params = error.get("msg_params")
    if isinstance(msg_params, Mapping) and msg_params:
        payload["msg_params"] = dict(msg_params)
    return payload


_PICKED_DIR_INVALID = {
    "code": "VALIDATION",
    "message": "目录路径不合法",
    "detail": "",
}


def _register_picked_dir_envelope(service: Any, params: Any) -> dict[str, Any]:
    """校验 `sidecar.register_picked_dir` 的入参并登记一个用户手选目录。

    这是**传输层控制命令**，不是业务 RPC：它不进 `service.dispatch` 的路由表，
    所以 RPC 基线仍然是 146 条。只有 Electron 主进程（经 Named Pipe）能调它，
    渲染进程在 `shell-ipc.ts` 的 `wb:rpc` 就被挡掉了。

    为什么必须有这一条：`fs.pick` 现在由 Electron 的 `dialog.showOpenDialog`
    接管，Python 侧再也看不到"用户真的在系统对话框里点过哪个目录"这件事；
    而 `merge.start` 只肯往工作区内或本进程登记过的目录写文件（见
    `service._resolve_manual_out_dir`）。没有这个登记口，用户在工作区外选一次
    输出目录就会被判 VALIDATION。
    """
    raw = params.get("path") if isinstance(params, Mapping) else None
    candidate = raw.strip() if isinstance(raw, str) else ""
    if candidate:
        try:
            absolute = os.path.isabs(candidate)
        except (TypeError, ValueError):  # 含 NUL 等非法字符时 isabs 自己会抛
            absolute = False
        device = candidate.startswith("\\\\?\\") or candidate.startswith("\\\\.\\")
        if not absolute or device:
            candidate = ""
    if not candidate:
        return {"ok": False, "error": dict(_PICKED_DIR_INVALID)}
    try:
        service._remember_picked_dir(candidate)
    except Exception as exc:  # noqa: BLE001 - 记账失败不能把整条连接打断
        return {
            "ok": False,
            "error": {"code": "INTERNAL", "message": str(exc) or type(exc).__name__, "detail": ""},
        }
    return {"ok": True, "result": {"ok": True, "path": candidate}}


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
            },
            wait=True,
        )
        stop_event.set()
        return

    if method == "sidecar.register_picked_dir":
        # 传输层控制命令：与 app.shutdown 同级，走自己的校验分支，不进
        # service.dispatch，因此 146 条 RPC 基线不变。
        reply = _register_picked_dir_envelope(service, frame.get("params"))
        payload: dict[str, Any] = {
            "v": PROTOCOL_VERSION,
            "type": "res",
            "id": request_id,
            "ok": bool(reply.get("ok")),
        }
        if reply.get("ok"):
            payload["result"] = reply.get("result")
        else:
            payload["error"] = reply.get("error")
        writer.send(payload)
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
            if not _connect_pipe(api, handle, stop_event):
                break
            _serve_connection(service, handle, api, stop_event)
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
