"""CUDA 运行库安装器：只下载 wheel、只解压 DLL，不碰 Python、不碰 pip。

设计约束（来自方案书与决策档）：

1. **零 Python、零 pip**。目标机器上可能根本没有可用的 pip（精简发行版、
   公司网络装不上、或用户从没装过 Python 包）。这里只用标准库：
   ``urllib`` 取 Simple 索引、``zipfile`` 拆 wheel、``hashlib`` 做校验。
2. **镜像按顺序回退**。清华 → 阿里云 → 官方。每个包独立解析，第一个能拿到
   该 wheel 的镜像就是它的来源；不把同一个包拆到多个镜像下载。
3. **失败要说人话**。磁盘不足、SHA-256 不匹配、驱动过旧分别给不同文案，
   用户知道下一步该做什么；下载中途取消不留下半截文件。
4. **落盘是原子的**。先解压到 ``cuda/.tmp-*``，再逐个 ``os.replace`` 进
   ``cuda/``。中途断电不会留下写了一半的 DLL 让 ctranslate2 加载到一半崩掉。

公开入口只有两个：``install_cuda_runtime`` 与 ``cuda_install_supported``。
"""

from __future__ import annotations

import ctypes
import hashlib
import os
import re
import shutil
import sys
import tempfile
import urllib.parse
import urllib.request
import zipfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

from ..app.errors import WBError
from ..infra.resources import CUDA_CORE_DLLS, CUDA_WHEELS, cuda_dll_dir

# 镜像顺序：先国内镜像（快、稳），最后官方源。名字只用于进度与报错文案。
_MIRRORS: tuple[tuple[str, str], ...] = (
    ("清华", "https://pypi.tuna.tsinghua.edu.cn/simple"),
    ("阿里云", "https://mirrors.aliyun.com/pypi/simple"),
    ("官方", "https://pypi.org/simple"),
)

# 下载前至少留 2 GiB：两个 wheel 合计约 1.04 GiB，解压后的 DLL 还要占一份，
# 再给临时文件与解压目录留出余量。
_REQUIRED_FREE_BYTES = 2 * 1024**3

_CHUNK_SIZE = 256 * 1024
_INDEX_MAX_BYTES = 8 * 1024 * 1024
_TIMEOUT_SECONDS = 30

# 允许落盘的 DLL 基名：核心三件 + 两个 wheel 登记里的全部 DLL（仍是基名白名单）。
# cublasLt64_12.dll 是 cublas 的运行时依赖，不能按「附属」二字省掉。
_ALLOWED_DLLS = frozenset(
    name.lower()
    for name in (
        *CUDA_CORE_DLLS,
        *(dll for wheel in CUDA_WHEELS for dll in wheel.get("dlls", ())),
    )
)

# 验证阶段 add_dll_directory 的句柄要一直活着，否则目录从搜索路径里掉出去。
_DLL_DIR_HANDLES: list[Any] = []


class _Canceled(Exception):
    """用户点了取消。只在下载循环里抛，不对外暴露。"""


def _open_url(opener: Callable[..., Any] | None, url: str) -> Any:
    """打开 URL。``opener`` 只在测试里注入；生产一律走 urllib。"""
    if opener is not None:
        return opener(url, timeout=_TIMEOUT_SECONDS)
    return urllib.request.urlopen(url, timeout=_TIMEOUT_SECONDS)


def _close_quietly(response: Any) -> None:
    close = getattr(response, "close", None)
    if callable(close):
        try:
            close()
        except OSError:
            pass


def _normalize_project(name: str) -> str:
    """PEP 503 项目名归一化：小写，连续 ``-_.`` 折成一个 ``-``。"""
    return re.sub(r"[-_.]+", "-", name).lower()


def _read_index(opener: Callable[..., Any] | None, url: str) -> str:
    response = _open_url(opener, url)
    try:
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = response.read(_CHUNK_SIZE)
            if not chunk:
                break
            total += len(chunk)
            if total > _INDEX_MAX_BYTES:
                raise WBError(
                    "NETWORK",
                    "镜像返回的索引页异常大（超过 8 MiB），已停止解析。",
                    detail=url,
                )
            chunks.append(chunk)
        return b"".join(chunks).decode("utf-8", "replace")
    finally:
        _close_quietly(response)


def _parse_links(html: str) -> list[tuple[str, str]]:
    """解析 PEP 503 索引页里的 ``<a href=...>filename</a>``。"""
    links: list[tuple[str, str]] = []
    pattern = re.compile(
        r"<a\s[^>]*href\s*=\s*[\"']([^\"']+)[\"'][^>]*>(.*?)</a>",
        re.IGNORECASE | re.DOTALL,
    )
    for match in pattern.finditer(html):
        href = match.group(1).strip()
        text = re.sub(r"<[^>]+>", "", match.group(2)).strip()
        links.append((href, text))
    return links


def _resolve_wheel(
    wheel: dict[str, Any],
    opener: Callable[..., Any] | None,
) -> tuple[str, str]:
    """按镜像顺序找一个 wheel 的下载地址。返回 ``(url, 镜像名)``。"""
    project = _normalize_project(str(wheel["package"]))
    filename = str(wheel["filename"])
    failures: list[str] = []
    for label, base in _MIRRORS:
        index_url = f"{base}/{project}/"
        try:
            html = _read_index(opener, index_url)
        except Exception as exc:  # noqa: BLE001 - 镜像失败要继续换下一个
            failures.append(f"{label}: {exc}")
            continue
        for href, text in _parse_links(html):
            path = urllib.parse.urlparse(href).path
            if text == filename or path.endswith("/" + filename):
                return urllib.parse.urljoin(index_url, href), label
        failures.append(f"{label}: 索引里没有 {filename}")
    detail = "；".join(failures) if failures else "没有可用的镜像"
    raise WBError(
        "NETWORK",
        f"所有镜像都找不到安装包 {filename}。请检查网络后重试。",
        detail=detail,
    )


def _free_bytes(path: Path) -> int:
    """可用空间字节数。抽成函数，测试可以替换掉真实磁盘读数。"""
    return int(shutil.disk_usage(str(path)).free)


def _format_gib(value: int) -> str:
    return f"{value / (1024**3):.1f} GiB"


def _content_length(response: Any) -> int:
    headers = getattr(response, "headers", None)
    raw: Any = None
    if headers is not None:
        try:
            raw = headers.get("Content-Length")
        except AttributeError:
            raw = None
    if raw is None:
        info = getattr(response, "info", None)
        if callable(info):
            try:
                raw = info().get("Content-Length")
            except (AttributeError, OSError):
                raw = None
    try:
        return int(raw) if raw is not None else 0
    except (TypeError, ValueError):
        return 0


def _download(
    url: str,
    dest: Path,
    *,
    opener: Callable[..., Any] | None,
    expected_size: int,
    on_progress: Callable[[int, int], None] | None,
    should_cancel: Callable[[], bool] | None,
    base_done: int,
    grand_total: int,
) -> int:
    """流式下载到 ``dest``，返回本次下载字节数。"""
    response = _open_url(opener, url)
    try:
        length = _content_length(response) or expected_size
        done = 0
        with open(dest, "wb") as handle:
            while True:
                if should_cancel is not None and should_cancel():
                    raise _Canceled()
                chunk = response.read(_CHUNK_SIZE)
                if not chunk:
                    break
                handle.write(chunk)
                done += len(chunk)
                if on_progress is not None:
                    on_progress(base_done + done, max(grand_total, base_done + length))
        if on_progress is not None:
            on_progress(base_done + done, max(grand_total, base_done + length))
        return done
    finally:
        _close_quietly(response)


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while True:
            chunk = handle.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def _extract_dlls(wheel_path: Path, staging: Path) -> list[str]:
    """只把 wheel 里 ``bin/<允许的>.dll`` 解到 staging，返回落盘文件名。"""
    extracted: list[str] = []
    with zipfile.ZipFile(wheel_path) as archive:
        for info in archive.infolist():
            if info.is_dir():
                continue
            name = info.filename.replace("\\", "/")
            # 绝对路径 / 盘符 / 任何一段 ..
            if name.startswith("/") or re.match(r"^[A-Za-z]:", name):
                continue
            parts = [part for part in name.split("/") if part not in ("", ".")]
            if any(part == ".." for part in parts):
                continue
            if len(parts) < 2 or parts[-2] != "bin":
                continue
            base = parts[-1]
            if base.lower() not in _ALLOWED_DLLS:
                continue
            target = staging / base
            with archive.open(info) as source, open(target, "wb") as sink:
                shutil.copyfileobj(source, sink)
            if base not in extracted:
                extracted.append(base)
    return extracted


def _atomic_replace_into(staging: Path, cuda_dir: Path) -> list[str]:
    """把 staging 里的 DLL 逐个原子挪进 ``cuda_dir``，再删 staging。"""
    installed: list[str] = []
    for source in sorted(staging.glob("*.dll"), key=lambda p: p.name.lower()):
        target = cuda_dir / source.name
        os.replace(str(source), str(target))
        installed.append(source.name)
    return installed


def _load_core_dlls(directory: Path) -> None:
    """真正尝试加载核心 DLL。加载失败说明驱动/运行库不配套。"""
    if not hasattr(ctypes, "WinDLL"):
        raise OSError("当前 Python 不是 Windows 版本")
    add_dir = getattr(os, "add_dll_directory", None)
    if callable(add_dir):
        try:
            _DLL_DIR_HANDLES.append(add_dir(str(directory)))
        except OSError:
            pass
    for name in CUDA_CORE_DLLS:
        path = directory / name
        if path.is_file():
            ctypes.WinDLL(str(path))


def _verify_runtime(directory: Path) -> str:
    """返回空串表示通过，否则返回给用户看的错误文案。"""
    try:
        _load_core_dlls(directory)
    except OSError as exc:
        return (
            "显卡驱动过旧或与 CUDA 运行库不兼容：加载核心 DLL 失败"
            f"（{exc}）。请升级显卡驱动后重试。"
        )
    return ""


def _base_result(cuda_dir: Path) -> dict[str, Any]:
    return {
        "ok": False,
        "supported": True,
        "canceled": False,
        "installed": [],
        "dir": str(cuda_dir),
        "mirrors": {},
        "bytes": 0,
        "reason": "",
    }


def cuda_install_supported() -> bool:
    """当前环境能否自动安装 CUDA 运行库（仅 Windows x64 wheel）。"""
    return os.name == "nt" and sys.maxsize > 2**32


def install_cuda_runtime(
    models_root: str = "",
    on_progress: Callable[[int, int], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
    opener: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    """下载并安装 CUDA 运行库到 ``<models_root>/cuda``。

    返回字典字段：``ok`` / ``supported`` / ``canceled`` / ``installed`` /
    ``dir`` / ``mirrors`` / ``bytes`` / ``reason``。失败时不抛异常给界面，
    而是把人类可读原因放进 ``reason``；用户取消时 ``canceled=True``。
    """
    cuda_dir = cuda_dll_dir(models_root or None)
    result = _base_result(cuda_dir)
    if not cuda_install_supported():
        result["supported"] = False
        result["reason"] = "自动安装 CUDA 运行库仅支持 Windows 64 位系统。"
        return result

    root = cuda_dir.parent
    try:
        root.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        result["reason"] = f"无法创建模型目录 {root}：{exc}"
        return result

    free = _free_bytes(root)
    if free < _REQUIRED_FREE_BYTES:
        result["reason"] = (
            "下载 CUDA 运行库需要至少 2.0 GiB 可用空间，"
            f"当前 {root} 所在磁盘只剩 {_format_gib(free)}。请清理磁盘后重试。"
        )
        return result

    try:
        cuda_dir.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        result["reason"] = f"无法创建 CUDA 目录 {cuda_dir}：{exc}"
        return result

    wheels = tuple(CUDA_WHEELS)
    grand_total = sum(int(wheel.get("size") or 0) for wheel in wheels)
    downloads = Path(tempfile.mkdtemp(prefix=".cuda-dl-", dir=str(root)))
    staging: Path | None = None
    downloaded = 0
    mirrors: dict[str, str] = {}
    try:
        for wheel in wheels:
            filename = str(wheel["filename"])
            url, mirror_label = _resolve_wheel(wheel, opener)
            mirrors[filename] = mirror_label
            dest = downloads / filename
            expected = int(wheel.get("size") or 0)
            downloaded += _download(
                url,
                dest,
                opener=opener,
                expected_size=expected,
                on_progress=on_progress,
                should_cancel=should_cancel,
                base_done=downloaded,
                grand_total=grand_total,
            )
            actual = _sha256_file(dest)
            if actual.lower() != str(wheel["sha256"]).lower():
                result["mirrors"] = mirrors
                result["bytes"] = downloaded
                result["reason"] = (
                    f"安装包校验失败：{filename} 的 SHA-256 与登记值不一致，"
                    "已删除下载文件。请重试或更换网络。"
                )
                return result

        staging = Path(tempfile.mkdtemp(prefix=".tmp-", dir=str(cuda_dir)))
        extracted: list[str] = []
        for wheel in wheels:
            extracted.extend(_extract_dlls(downloads / str(wheel["filename"]), staging))
        if not extracted:
            result["mirrors"] = mirrors
            result["bytes"] = downloaded
            result["reason"] = "安装包里没有找到需要的 CUDA DLL，请确认 wheel 版本。"
            return result
        extracted_lower = {name.lower() for name in extracted}
        missing_core = [
            name for name in CUDA_CORE_DLLS if name.lower() not in extracted_lower
        ]
        if missing_core:
            result["mirrors"] = mirrors
            result["bytes"] = downloaded
            result["reason"] = (
                "安装包缺少核心 CUDA DLL："
                + "、".join(missing_core)
                + "。请确认 wheel 版本。"
            )
            return result

        installed = _atomic_replace_into(staging, cuda_dir)
        shutil.rmtree(staging, ignore_errors=True)
        staging = None
        result["installed"] = sorted(set(installed), key=str.lower)
        result["mirrors"] = mirrors
        result["bytes"] = downloaded

        verify_error = _verify_runtime(cuda_dir)
        if verify_error:
            result["reason"] = verify_error
            return result

        result["ok"] = True
        return result
    except _Canceled:
        result["mirrors"] = mirrors
        result["bytes"] = downloaded
        result["canceled"] = True
        result["reason"] = "已取消 CUDA 运行库安装。"
        return result
    except WBError as exc:
        result["mirrors"] = mirrors
        result["bytes"] = downloaded
        result["reason"] = exc.message
        return result
    except OSError as exc:
        result["mirrors"] = mirrors
        result["bytes"] = downloaded
        result["reason"] = f"安装 CUDA 运行库失败：{exc}"
        return result
    finally:
        shutil.rmtree(downloads, ignore_errors=True)
        if staging is not None:
            shutil.rmtree(staging, ignore_errors=True)
