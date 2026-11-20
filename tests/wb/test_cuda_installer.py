"""cuda_installer 的离线判据。

全部用例只碰本地临时目录：Simple 索引与 wheel 都由内存里的假 opener 提供，
不访问网络，也不依赖真实显卡。核心是四条：镜像回退顺序、SHA-256 校验、
解包白名单（含路径穿越）、以及“临时目录 → 原子替换”。
"""

from __future__ import annotations

import hashlib
import io
import sys
import zipfile
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import pytest

PROJ = Path(__file__).resolve().parents[2]
if str(PROJ) not in sys.path:
    sys.path.insert(0, str(PROJ))

from video_workbench.core import cuda_installer

CUBLAS = "nvidia_cublas_cu12-12.4.5.8-py3-none-win_amd64.whl"
CUDNN = "nvidia_cudnn_cu12-9.10.2.21-py3-none-win_amd64.whl"

CUBLAS_DLLS = ("cublas64_12.dll", "cublasLt64_12.dll", "nvblas64_12.dll")
CUDNN_DLLS = (
    "cudnn64_9.dll",
    "cudnn_adv64_9.dll",
    "cudnn_cnn64_9.dll",
    "cudnn_engines_precompiled64_9.dll",
    "cudnn_engines_runtime_compiled64_9.dll",
    "cudnn_graph64_9.dll",
    "cudnn_heuristic64_9.dll",
    "cudnn_ops64_9.dll",
)


def _payload(name: str) -> bytes:
    return ("MZ" + name).encode("utf-8")


def _entries(
    dlls: tuple[str, ...], prefix: str = "nvidia/pkg/bin/"
) -> list[tuple[str, bytes]]:
    return [(prefix + dll, _payload(dll)) for dll in dlls]


def _wheel(entries: list[tuple[str, bytes]]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in entries:
            archive.writestr(name, data)
    return buffer.getvalue()


def _wheels() -> dict[str, bytes]:
    return {CUBLAS: _wheel(_entries(CUBLAS_DLLS)), CUDNN: _wheel(_entries(CUDNN_DLLS))}


class _Response:
    def __init__(self, payload: bytes) -> None:
        self._left = payload
        self.headers = {"Content-Length": str(len(payload))}

    def read(self, size: int = -1) -> bytes:
        if size is None or size < 0:
            chunk, self._left = self._left, b""
            return chunk
        chunk, self._left = self._left[:size], self._left[size:]
        return chunk

    def close(self) -> None:
        pass


class _Opener:
    """按主机名把请求路由到“镜像”；索引返回绝对 https 链接，wheel 返回字节。"""

    def __init__(self, wheels: dict[str, bytes], failing: tuple[str, ...] = ()) -> None:
        self.wheels = dict(wheels)
        self.failing = set(failing)
        self.calls: list[str] = []

    def __call__(self, url: str, timeout: float | None = None) -> Any:
        self.calls.append(url)
        host = urlsplit(url).netloc
        label = ""
        base = ""
        for name, mirror in cuda_installer._MIRRORS:
            if urlsplit(mirror).netloc == host:
                label, base = name, mirror
                break
        if not label:
            raise AssertionError("未知镜像: " + url)
        if label in self.failing:
            raise OSError(label + " 不可达")
        tail = url.rsplit("/", 1)[-1]
        if tail in self.wheels:
            return _Response(self.wheels[tail])
        project = url.rstrip("/").rsplit("/", 1)[-1].replace("-", "_")
        root = base.split("/simple")[0]
        for filename in self.wheels:
            if filename.startswith(project + "-"):
                href = root + "/packages/" + filename
                return _Response(
                    ('<a href="' + href + '">' + filename + "</a>").encode("utf-8")
                )
        raise OSError("404 " + url)


def _patch_wheels(monkeypatch: pytest.MonkeyPatch, wheels: dict[str, bytes]) -> None:
    patched = []
    for spec in cuda_installer.CUDA_WHEELS:
        data = wheels[spec["filename"]]
        item = dict(spec)
        item["size"] = len(data)
        item["sha256"] = hashlib.sha256(data).hexdigest()
        patched.append(item)
    monkeypatch.setattr(cuda_installer, "CUDA_WHEELS", tuple(patched))


def _prepare(
    monkeypatch: pytest.MonkeyPatch,
    wheels: dict[str, bytes],
    *,
    free: int = 8 * 1024**3,
    verify_ok: bool = True,
) -> None:
    _patch_wheels(monkeypatch, wheels)
    monkeypatch.setattr(cuda_installer, "_free_bytes", lambda path: free)
    if verify_ok:
        monkeypatch.setattr(cuda_installer, "_verify_runtime", lambda directory: "")


def _dll_names(directory: Path) -> list[str]:
    return sorted(path.name for path in directory.glob("*.dll"))


def test_mirror_order_falls_back_from_tsinghua_to_aliyun(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    wheels = _wheels()
    _prepare(monkeypatch, wheels)
    opener = _Opener(wheels, failing=("清华",))

    result = cuda_installer.install_cuda_runtime(
        models_root=str(tmp_path), opener=opener
    )

    assert result["ok"] is True, result["reason"]
    assert result["mirrors"] == {CUBLAS: "阿里云", CUDNN: "阿里云"}
    # 每个包都先问清华（失败）再问阿里云（命中）。
    first_two = [urlsplit(url).netloc for url in opener.calls[:2]]
    assert first_two == [
        urlsplit(dict(cuda_installer._MIRRORS)["清华"]).netloc,
        urlsplit(dict(cuda_installer._MIRRORS)["阿里云"]).netloc,
    ]


def test_sha256_mismatch_aborts_and_cleans_downloads(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    wheels = _wheels()
    _prepare(monkeypatch, wheels)
    patched = list(cuda_installer.CUDA_WHEELS)
    broken = dict(patched[0])
    broken["sha256"] = "0" * 64
    patched[0] = broken
    monkeypatch.setattr(cuda_installer, "CUDA_WHEELS", tuple(patched))

    result = cuda_installer.install_cuda_runtime(
        models_root=str(tmp_path), opener=_Opener(wheels)
    )

    assert result["ok"] is False
    assert result["installed"] == []
    assert "校验失败" in result["reason"]
    assert "SHA-256" in result["reason"]
    assert _dll_names(tmp_path / "cuda") == []
    # 下载目录已清理，不在模型根下留半截文件。
    assert [p.name for p in tmp_path.iterdir() if p.name.startswith(".cuda-dl-")] == []


def test_path_traversal_and_non_whitelisted_entries_are_dropped(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    wheels = _wheels()
    wheels[CUBLAS] = _wheel(
        _entries(CUBLAS_DLLS)
        + [
            ("bin/../../cublas64_12.dll", b"EVIL-TRAVERSAL"),
            ("/bin/cublasLt64_12.dll", b"EVIL-ABSOLUTE"),
            ("lib/nvblas64_12.dll", b"EVIL-LIB"),
            ("bin/evil.dll", b"EVIL-NAME"),
        ]
    )
    wheels[CUDNN] = _wheel(
        _entries(CUDNN_DLLS)
        + [
            ("C:/bin/cudnn64_9.dll", b"EVIL-DRIVE"),
            ("bin/../../cudnn_ops64_9.dll", b"EVIL-TRAVERSAL2"),
            ("bin/random.dll", b"EVIL-RANDOM"),
        ]
    )
    _prepare(monkeypatch, wheels)

    result = cuda_installer.install_cuda_runtime(
        models_root=str(tmp_path), opener=_Opener(wheels)
    )

    assert result["ok"] is True, result["reason"]
    cuda_dir = tmp_path / "cuda"
    assert _dll_names(cuda_dir) == sorted(CUBLAS_DLLS + CUDNN_DLLS)
    for name in CUBLAS_DLLS + CUDNN_DLLS:
        assert (cuda_dir / name).read_bytes() == _payload(name)
    for path in tmp_path.rglob("*"):
        if path.is_file():
            assert b"EVIL" not in path.read_bytes(), path


def test_atomic_replace_keeps_unrelated_files_and_leaves_no_temp_dir(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    wheels = _wheels()
    _prepare(monkeypatch, wheels)
    cuda_dir = tmp_path / "cuda"
    cuda_dir.mkdir()
    (cuda_dir / "cudnn64_9.dll").write_bytes(b"OLD")
    (cuda_dir / "keep.txt").write_text("keep", encoding="utf-8")

    result = cuda_installer.install_cuda_runtime(
        models_root=str(tmp_path), opener=_Opener(wheels)
    )

    assert result["ok"] is True, result["reason"]
    assert (cuda_dir / "cudnn64_9.dll").read_bytes() == _payload("cudnn64_9.dll")
    assert (cuda_dir / "keep.txt").read_text(encoding="utf-8") == "keep"
    assert [p.name for p in tmp_path.rglob(".tmp-*")] == []


def test_cancel_stops_before_any_dll_is_installed(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    wheels = _wheels()
    _prepare(monkeypatch, wheels)

    result = cuda_installer.install_cuda_runtime(
        models_root=str(tmp_path), opener=_Opener(wheels), should_cancel=lambda: True
    )

    assert result["ok"] is False
    assert result["canceled"] is True
    assert result["installed"] == []
    assert _dll_names(tmp_path / "cuda") == []
    assert [p.name for p in tmp_path.iterdir() if p.name.startswith(".cuda-dl-")] == []


def test_progress_reports_monotonic_bytes(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    wheels = _wheels()
    _prepare(monkeypatch, wheels)
    seen: list[tuple[int, int]] = []

    result = cuda_installer.install_cuda_runtime(
        models_root=str(tmp_path),
        opener=_Opener(wheels),
        on_progress=lambda d, t: seen.append((d, t)),
    )

    assert result["ok"] is True, result["reason"]
    assert seen, "没有进度回调"
    assert seen[-1][0] == sum(len(data) for data in wheels.values())
    assert all(total >= done for done, total in seen)
    assert [done for done, _ in seen] == sorted(done for done, _ in seen)
    assert result["bytes"] == sum(len(data) for data in wheels.values())


def test_disk_check_rejects_before_network(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    wheels = _wheels()
    _prepare(monkeypatch, wheels, free=1 * 1024**3)
    opener = _Opener(wheels)

    result = cuda_installer.install_cuda_runtime(
        models_root=str(tmp_path), opener=opener
    )

    assert result["ok"] is False
    assert "2.0 GiB" in result["reason"]
    assert "空间" in result["reason"]
    assert opener.calls == []


def test_unsupported_platform_is_reported(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    wheels = _wheels()
    _prepare(monkeypatch, wheels)
    monkeypatch.setattr(cuda_installer, "cuda_install_supported", lambda: False)

    result = cuda_installer.install_cuda_runtime(
        models_root=str(tmp_path), opener=_Opener(wheels)
    )

    assert result["ok"] is False
    assert result["supported"] is False
    assert "Windows" in result["reason"]


def test_missing_core_dll_aborts_before_replace(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    wheels = _wheels()
    wheels[CUDNN] = _wheel(
        _entries(tuple(d for d in CUDNN_DLLS if d != "cudnn_ops64_9.dll"))
    )
    _prepare(monkeypatch, wheels)

    result = cuda_installer.install_cuda_runtime(
        models_root=str(tmp_path), opener=_Opener(wheels)
    )

    assert result["ok"] is False
    assert "缺少核心 CUDA DLL" in result["reason"]
    assert _dll_names(tmp_path / "cuda") == []


def test_driver_too_old_message(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    wheels = _wheels()
    _prepare(monkeypatch, wheels, verify_ok=False)

    def _boom(directory: Path) -> None:
        raise OSError("不是有效的 Win32 应用程序")

    monkeypatch.setattr(cuda_installer, "_load_core_dlls", _boom)

    result = cuda_installer.install_cuda_runtime(
        models_root=str(tmp_path), opener=_Opener(wheels)
    )

    assert result["ok"] is False
    assert "显卡驱动过旧" in result["reason"]
    assert "请升级显卡驱动" in result["reason"]
    # 文件已经落盘，失败只说明驱动侧不配套，方便用户升级驱动后直接复用。
    assert _dll_names(tmp_path / "cuda") == sorted(CUBLAS_DLLS + CUDNN_DLLS)
