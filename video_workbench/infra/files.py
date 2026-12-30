r"""路径与文件名安全（方案书 5.3.3）。

三条规则各自对应一类真实事故：

1. **非法字符**。Windows 上 ``<>:"/\|?*`` 会让 ``open()`` 抛 OSError，
   而标题里出现 ``?`` ``|`` 在 B站 视频标题里很常见——不处理就是"下载到一半崩"。
2. **末尾空格与点**。Win32 会在创建时静默把这些字符吃掉，于是数据库里记的路径
   和磁盘上的实际路径不一致，下次按 DB 找文件就找不到。
3. **越界**。所有由前端传来的相对路径都必须落在配置的根目录下，
   否则一个 ``../../`` 就能把导出写到任意位置。
"""

from __future__ import annotations

import ctypes
import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path

from video_workbench.app.errors import WBError

_logger = logging.getLogger(__name__)
_USER_SID_LOCK = threading.Lock()
_USER_SID_CACHE: str | None = None

# Win32 文件名禁用字符。控制字符另算（\x00-\x1f）。
_INVALID = set('<>:"/\\|?*')

# 设备名不能作为文件名主干，即使带扩展名也不行（CON.txt 同样打不开）。
_RESERVED = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}

MAX_SEGMENT = 120


def sanitize_name(name: str, max_len: int = MAX_SEGMENT) -> str:
    """把任意标题变成可用的单级文件名。**空结果返回 ``untitled``**。

    这里不抛异常：标题来自外部（B站 / 用户输入），清洗失败就让整个下载任务失败
    是不合理的。宁可得到一个 ``untitled``，也不要让任务卡在一个无法满足的条件上。
    """
    text = str(name or "")
    text = "".join(ch for ch in text if ch not in _INVALID and ord(ch) >= 32)
    # 连续空白压成一个：既避免超长，也避免 "a    b" 这类看着像路径分隔的目录名
    text = re.sub(r"\s+", " ", text).strip()
    # 首尾的点在这里不是装饰：Win32 会把它们吃掉，导致 DB 与磁盘不一致
    text = text.strip(" .")
    if len(text) > max_len:
        text = text[:max_len].rstrip(" .")
    if not text:
        return "untitled"
    if text.split(".", 1)[0].upper() in _RESERVED:
        text = "_" + text
    return text


def sanitize_relpath(rel: str, max_len: int = MAX_SEGMENT) -> str:
    """逐段清洗相对路径，保留层级。空段（模板里没填的占位符）自动丢弃。"""
    parts = [p for p in re.split(r"[\\/]+", str(rel or "")) if p not in ("", ".")]
    return os.sep.join(sanitize_name(p, max_len) for p in parts)


def resolve_under(root: str | os.PathLike, rel: str) -> Path:
    """把前端传来的相对路径解析到 ``root`` 之下，越界即拒绝。

    这是 **RPC 边界上的唯一入口**：任何接收路径的接口都必须经过它，
    否则 ``D:/export/../..`` 这类输入会把文件写到工作区外面。
    """
    text = str(rel or "").strip()
    if not text:
        raise WBError("VALIDATION", "路径不能为空")
    candidate = Path(text)
    if candidate.is_absolute() or candidate.drive or candidate.anchor:
        raise WBError("VALIDATION", f"必须是相对路径：{text}")
    parts = [p for p in re.split(r"[\\/]+", text) if p not in ("", ".")]
    if not parts:
        raise WBError("VALIDATION", f"路径无效：{text}")
    if any(p == ".." for p in parts):
        raise WBError("VALIDATION", f"路径不允许包含 ..：{text}")

    base = Path(root)
    target = base.joinpath(*parts)
    # 二次确认：realpath + commonpath，防止 symlink/junction、短名与盘符根边界绕过。
    if not is_within(base, target):
        raise WBError("VALIDATION", f"路径越界：{text}")
    return target


def is_device_or_unc_path(raw: str) -> bool:
    """拦截 Win32 设备命名空间（\\\\?\\ / \\\\.\\ / //?/ / //./ / \\??\\）与 UNC 共享路径。"""
    text = str(raw or "").strip()
    if not text:
        return False
    norm = text.replace("\\", "/")
    return norm.startswith("//") or norm.startswith("/??/")


def is_drive_root(raw: str | os.PathLike) -> bool:
    """判断路径是否指向盘符根目录（如 C:\\ / D:/ / C:）或 POSIX 根目录 /。"""
    text = os.path.expandvars(os.path.expanduser(str(raw or "").strip()))
    if not text or "\x00" in text:
        return False
    if re.fullmatch(r"[A-Za-z]:[/\\]*", text):
        return True
    try:
        abs_path = Path(os.path.abspath(text))
        if abs_path.parent == abs_path:
            return True
        real_path = Path(os.path.realpath(str(abs_path)))
        return real_path.parent == real_path
    except OSError:
        return False


def is_within(root: str | os.PathLike, target: str | os.PathLike) -> bool:
    """判断 target 是否落在 root 之内（含 root 本身）；防跨盘、盘符根前缀错判与符号链接逃逸。"""
    try:
        base_r = os.path.normcase(os.path.realpath(os.path.abspath(root)))
        target_r = os.path.normcase(os.path.realpath(os.path.abspath(target)))
        return os.path.commonpath([base_r, target_r]) == base_r
    except (ValueError, OSError):
        return False


def current_user_sid() -> str:
    """返回当前 Windows 进程令牌用户的 SID 字符串（如 S-1-5-21-...）；非 Windows 或失败返回空串。"""
    global _USER_SID_CACHE
    if os.name != "nt":
        return ""
    if _USER_SID_CACHE is not None:
        return _USER_SID_CACHE
    with _USER_SID_LOCK:
        if _USER_SID_CACHE is not None:
            return _USER_SID_CACHE
        sid = _query_windows_user_sid()
        _USER_SID_CACHE = sid
        return sid


def _query_windows_user_sid() -> str:
    if os.name != "nt":
        return ""
    try:
        from ctypes import wintypes

        advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

        advapi32.OpenProcessToken.argtypes = [
            wintypes.HANDLE,
            wintypes.DWORD,
            ctypes.POINTER(wintypes.HANDLE),
        ]
        advapi32.OpenProcessToken.restype = wintypes.BOOL
        advapi32.GetTokenInformation.argtypes = [
            wintypes.HANDLE,
            ctypes.c_int,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(wintypes.DWORD),
        ]
        advapi32.GetTokenInformation.restype = wintypes.BOOL
        advapi32.ConvertSidToStringSidW.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_void_p),
        ]
        advapi32.ConvertSidToStringSidW.restype = wintypes.BOOL
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        kernel32.LocalFree.argtypes = [ctypes.c_void_p]
        kernel32.LocalFree.restype = ctypes.c_void_p
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL

        token = wintypes.HANDLE()
        if not advapi32.OpenProcessToken(
            kernel32.GetCurrentProcess(), 0x0008, ctypes.byref(token)
        ):
            return ""
        try:
            needed = wintypes.DWORD(0)
            advapi32.GetTokenInformation(token, 1, None, 0, ctypes.byref(needed))
            if needed.value <= 0:
                return ""
            buf = ctypes.create_string_buffer(needed.value)
            if not advapi32.GetTokenInformation(
                token, 1, buf, needed.value, ctypes.byref(needed)
            ):
                return ""
            sid_ptr = ctypes.c_void_p.from_buffer(buf)
            str_ptr = ctypes.c_void_p()
            if not advapi32.ConvertSidToStringSidW(sid_ptr, ctypes.byref(str_ptr)):
                return ""
            try:
                return str(ctypes.wstring_at(str_ptr.value) or "")
            finally:
                kernel32.LocalFree(str_ptr)
        finally:
            kernel32.CloseHandle(token)
    except Exception:  # noqa: BLE001 - best-effort SID lookup
        return ""


def _restrict_windows_acl(target: Path) -> bool:
    """用 Win32 SetNamedSecurityInfoW 把文件 DACL 收到仅当前用户 + SYSTEM（零子进程开销）。"""
    sid = current_user_sid()
    if not sid:
        return False
    try:
        from ctypes import wintypes

        advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [
            ctypes.c_wchar_p,
            wintypes.DWORD,
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.POINTER(wintypes.ULONG),
        ]
        advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW.restype = wintypes.BOOL
        advapi32.GetSecurityDescriptorDacl.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(wintypes.BOOL),
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.POINTER(wintypes.BOOL),
        ]
        advapi32.GetSecurityDescriptorDacl.restype = wintypes.BOOL
        advapi32.SetNamedSecurityInfoW.argtypes = [
            ctypes.c_wchar_p,
            wintypes.DWORD,
            wintypes.DWORD,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
        ]
        advapi32.SetNamedSecurityInfoW.restype = wintypes.DWORD
        kernel32.LocalFree.argtypes = [ctypes.c_void_p]
        kernel32.LocalFree.restype = ctypes.c_void_p

        sddl = f"D:P(A;;FA;;;{sid})(A;;FA;;;SY)"
        sd = ctypes.c_void_p()
        if not advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl, 1, ctypes.byref(sd), None
        ):
            return False
        try:
            dacl_present = wintypes.BOOL()
            dacl_ptr = ctypes.c_void_p()
            dacl_defaulted = wintypes.BOOL()
            if not advapi32.GetSecurityDescriptorDacl(
                sd,
                ctypes.byref(dacl_present),
                ctypes.byref(dacl_ptr),
                ctypes.byref(dacl_defaulted),
            ):
                return False
            if not dacl_present.value or not dacl_ptr.value:
                return False
            # SE_FILE_OBJECT=1, DACL_SECURITY_INFORMATION=4, PROTECTED_DACL_SECURITY_INFORMATION=0x80000000
            rc = int(
                advapi32.SetNamedSecurityInfoW(
                    str(target), 1, 0x00000004 | 0x80000000, None, None, dacl_ptr, None
                )
            )
            return rc == 0
        finally:
            kernel32.LocalFree(sd)
    except Exception:  # noqa: BLE001
        return False


def restrict_file_to_current_user(path: str | os.PathLike) -> None:
    """把敏感文件权限收到仅当前用户（Windows 加 SYSTEM）可读；best-effort，绝不抛异常。"""
    try:
        target = Path(path)
        if not target.exists():
            return
        if os.name != "nt":
            os.chmod(target, 0o600)
            return
        if _restrict_windows_acl(target):
            return
        # Win32 API 不可用时的兜底：icacls 无窗口调用，仅保留当前用户 SID 与 SYSTEM。
        sid = current_user_sid()
        icacls = shutil.which("icacls")
        if not sid or not icacls:
            return
        creationflags = int(getattr(subprocess, "CREATE_NO_WINDOW", 0))
        subprocess.run(
            [
                icacls,
                str(target),
                "/inheritance:r",
                "/grant:r",
                f"*{sid}:(F)",
                "*S-1-5-18:(F)",
            ],
            capture_output=True,
            timeout=5,
            creationflags=creationflags,
            check=False,
        )
    except Exception as exc:  # noqa: BLE001 - 权限收紧是纵深防御，不因沙箱/文件系统差异崩业务
        _logger.debug("restrict_file_to_current_user skipped for %s: %s", path, exc)


def unique_path(path: str | os.PathLike) -> Path:
    """已存在时追加 `` (2)`` `` (3)``……而不是报错。

    导出同名文件是常态（同一个切片重导两次），报错会让人以为功能坏了。
    """
    target = Path(path)
    if not target.exists():
        return target
    stem, suffix = target.stem, target.suffix
    for index in range(2, 1000):
        candidate = target.with_name(f"{stem} ({index}){suffix}")
        if not candidate.exists():
            return candidate
    raise WBError("CONFLICT", f"同名文件过多：{target.name}")


def unique_output_pair(
    out_dir: str | os.PathLike, name: str, suffix: str
) -> tuple[Path, Path, set[Path]]:
    """成对预留 NLE 主工程与伴生 .srt 的唯一路径。

    ``suffix`` 带扩展名（如 ``_fcpxml.fcpxml``）。主工程与字幕必须同时不存在，
    同名冲突按 ``-2`` / ``-3`` 插在扩展名前循环。本函数只选路径，不创建文件；
    ``created`` 由调用方在每次写成功后加入，供失败清理精确回滚。
    """
    out = Path(out_dir)
    base = out / (name + suffix)
    stem = base.stem
    ext = base.suffix
    target = base
    srt_path = out / (stem + ".srt")
    index = 2
    while target.exists() or srt_path.exists():
        target = out / (stem + "-" + str(index) + ext)
        srt_path = out / (target.stem + ".srt")
        index += 1
    return target, srt_path, set()


def reserve_output_pair(
    out_dir: str | os.PathLike, name: str, suffix: str
) -> tuple[Path, Path, set[Path]]:
    """原子预留 NLE 主工程与伴生 .srt 的两个空文件。

    和 unique_output_pair 的命名规则一致，但用 O_CREAT|O_EXCL 真正占位：
    两个进程同时选到同一个名字时只有一个能创建成功，另一个自动换 -2 / -3。
    返回的 created 就是这两个占位文件，调用方写失败时要按它清理。
    """
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    base = out / (name + suffix)
    stem = base.stem
    ext = base.suffix
    for index in range(1, 1000):
        target = base if index == 1 else out / (stem + "-" + str(index) + ext)
        srt_path = out / (target.stem + ".srt")
        if target.exists() or srt_path.exists():
            continue
        target_fd = None
        srt_fd = None
        try:
            target_fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            srt_fd = os.open(srt_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.close(target_fd)
            os.close(srt_fd)
            return target, srt_path, {target, srt_path}
        except FileExistsError:
            for fd, path in ((target_fd, target), (srt_fd, srt_path)):
                if fd is not None:
                    os.close(fd)
                if fd is not None:
                    try:
                        path.unlink()
                    except OSError:
                        pass
            continue
        except BaseException:
            for fd, path in ((target_fd, target), (srt_fd, srt_path)):
                if fd is not None:
                    os.close(fd)
                if fd is not None:
                    try:
                        path.unlink()
                    except OSError:
                        pass
            raise
    raise WBError("CONFLICT", f"同名文件过多：{base.name}")


def atomic_write_text(path: str | os.PathLike, text: str, encoding: str = "utf-8") -> Path:
    """同目录临时文件 + ``os.replace``：中途失败不会把目标截成半截。

    临时文件必须和目标**同目录**——跨盘 replace 会退化成复制再删除，失去原子性。
    """
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=target.name + ".", suffix=".tmp", dir=target.parent)
    try:
        with os.fdopen(fd, "w", encoding=encoding, newline="\n") as fh:
            fh.write(text)
        os.replace(tmp, target)
    except BaseException:
        # 失败时留下 .tmp 会污染导出目录，主动清掉
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return target


def human_bytes(size: int | float | None) -> str:
    """给界面用的体积文本。``None`` 与 0 都显示 ``—``：没探测到就别假装是 0 B。"""
    if not size:
        return "—"
    value = float(size)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if value < 1024 or unit == "TB":
            return f"{value:.0f} {unit}" if unit == "B" else f"{value:.1f} {unit}"
        value /= 1024
    return f"{value:.1f} TB"  # pragma: no cover


def ensure_free_space(path: str | os.PathLike, need_bytes: int) -> dict[str, int]:
    """导出/下载前的磁盘守卫（P1-06）。不足就抛 ``DISK_FULL``。

    返回 ``{free, need}``，调用方可以把这两个数直接显示在提示里——只说"空间不足"
    而不说差多少，用户没法判断该清哪块盘。
    """
    target = Path(path)
    probe = target if target.is_dir() or not target.suffix else target.parent
    while not probe.exists() and probe.parent != probe:  # 目录还没建出来时往上找
        probe = probe.parent
    usage = shutil.disk_usage(str(probe))
    need = max(0, int(need_bytes or 0))
    if usage.free < need:
        raise WBError(
            "DISK_FULL",
            f"磁盘空间不足：需要 {human_bytes(need)}，可用 {human_bytes(usage.free)}",
            detail=str(probe),
        )
    return {"free": int(usage.free), "need": need}


def disk_usage(path: str | os.PathLike) -> dict[str, int] | None:
    """素材盘还剩多少——给状态条那一格用（它今天恒显示「磁盘 —」）。

    与 ensure_free_space 共用同一套「目录还没建出来就往上找已存在祖先」的探测
    逻辑，但语义完全不同：那条是写盘前的守卫，不足就抛 DISK_FULL；这条只读数，
    任何探测失败一律返回 None。

    为什么不抛：状态条是首屏的一部分，盘符拔了、网络盘断线、目录权限被改，
    都不该让整个 app.info 挂掉——那样界面连「哪里出错」都显示不出来。
    None 在界面上画成「磁盘 ?」，用户看得出是「读不到」而不是「没空间」。
    """
    try:
        probe = Path(path)
        while not probe.exists() and probe.parent != probe:
            probe = probe.parent
        usage = shutil.disk_usage(str(probe))
    except (OSError, ValueError):
        # OSError 覆盖 PermissionError / FileNotFoundError / 盘符不存在；
        # ValueError 是 Windows 上非法盘符会抛的那种。
        return None
    return {"free_bytes": int(usage.free), "total_bytes": int(usage.total)}


def has_free_space(path: str | os.PathLike, need_bytes: int) -> bool:
    try:
        ensure_free_space(path, need_bytes)
        return True
    except Exception:  # noqa: BLE001
        return False
