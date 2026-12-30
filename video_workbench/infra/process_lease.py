"""跨进程任务租约：操作系统级 PID 存活探测（不依赖 psutil）。"""

from __future__ import annotations

import os
import sys


def current_pid() -> int:
    return os.getpid()


def is_pid_alive(pid: int) -> bool:
    """Windows 查退出码，POSIX 用 signal 0；权限不足时保守视为存活。"""
    try:
        target = int(pid)
    except (TypeError, ValueError):
        return False
    if target <= 0:
        return False
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.GetExitCodeProcess.argtypes = [
            wintypes.HANDLE,
            ctypes.POINTER(wintypes.DWORD),
        ]
        kernel32.GetExitCodeProcess.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel32.OpenProcess(0x1000, False, target)
        if not handle:
            err = ctypes.get_last_error()
            if err == 5:  # ERROR_ACCESS_DENIED：进程存在但无权查询
                return True
            return False  # 87 ERROR_INVALID_PARAMETER 及其它失败按死亡处理
        try:
            code = wintypes.DWORD(0)
            ok = kernel32.GetExitCodeProcess(handle, ctypes.byref(code))
            if not ok:
                return True  # 查询失败时保守视为存活，避免误回收活进程的任务
            return code.value == 259  # STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(target, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True
