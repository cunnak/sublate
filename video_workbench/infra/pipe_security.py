"""Named Pipe DACL and access constants for local-only sidecar IPC."""

from __future__ import annotations

import ctypes
import logging
import os

PIPE_REJECT_REMOTE_CLIENTS = 0x00000008
FILE_FLAG_FIRST_PIPE_INSTANCE = 0x00080000
PIPE_SDDL = "D:(A;;GA;;;OW)(A;;GA;;;SY)(A;;GA;;;BA)"


class _SecurityAttributes(ctypes.Structure):
    _fields_ = [
        ("nLength", ctypes.c_uint32),
        ("lpSecurityDescriptor", ctypes.c_void_p),
        ("bInheritHandle", ctypes.c_int),
    ]


class PipeSecurityDescriptor:
    """Own an SDDL security descriptor for the lifetime of CreateNamedPipeW."""

    def __init__(self, logger: logging.Logger | None = None) -> None:
        self._log = logger or logging.getLogger(__name__)
        self._attrs: _SecurityAttributes | None = None
        self._sd = ctypes.c_void_p()
        self._kernel32 = None
        if os.name != "nt":
            return
        try:
            advapi = ctypes.WinDLL("advapi32", use_last_error=True)
            kernel = ctypes.WinDLL("kernel32", use_last_error=True)
            advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [
                ctypes.c_wchar_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_void_p),
                ctypes.POINTER(ctypes.c_uint32),
            ]
            advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW.restype = ctypes.c_int
            kernel.LocalFree.argtypes = [ctypes.c_void_p]
            kernel.LocalFree.restype = ctypes.c_void_p
            sd = ctypes.c_void_p()
            size = ctypes.c_uint32(0)
            if not advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PIPE_SDDL, 1, ctypes.byref(sd), ctypes.byref(size)
            ):
                raise ctypes.WinError(ctypes.get_last_error())
            self._sd = sd
            self._kernel32 = kernel
            self._attrs = _SecurityAttributes(ctypes.sizeof(_SecurityAttributes), sd, 0)
        except Exception as exc:  # noqa: BLE001 - ACL setup failure degrades with a warning
            self._log.warning("Named Pipe DACL 构造失败，回退默认安全描述符：%s", exc)
            self.close()

    @property
    def pointer(self):
        return ctypes.byref(self._attrs) if self._attrs is not None else None

    def close(self) -> None:
        if self._sd and self._kernel32 is not None:
            try:
                self._kernel32.LocalFree(self._sd)
            except Exception:  # noqa: BLE001
                pass
        self._sd = ctypes.c_void_p()
        self._attrs = None

    def __enter__(self) -> "PipeSecurityDescriptor":
        return self

    def __exit__(self, *_args) -> None:
        self.close()
