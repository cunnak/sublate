"""Batch 4 / #6 (D7): BBDown 一键下载安装、探测优先级与任务队列闭环（100% 离线）。

所有网络出口均替换为内存替身，绝不请求真实 GitHub 或外部代理。
"""

from __future__ import annotations

import io
import json
import os
import stat
import time
import types
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core import bbdown_installer as bi
from video_workbench.core import downloader as dl
from video_workbench.core.downloader import DownloadResult
from video_workbench.workers import download_worker as W


ASSET_SUFFIX = "win-x64"
EXE_NAME = "BBDown.exe"
ZIP_URL = (
    "https://github.com/nilaoda/BBDown/releases/download/1.6.3/BBDown_1.6.3_20250801_win-x64.zip"
)


class _Resp:
    def __init__(self, body: bytes, url: str, *, headers: dict | None = None):
        self._body = body
        self._pos = 0
        self._url = url
        self.headers = headers or {}
        self.length = len(body)

    def read(self, size: int = -1) -> bytes:
        if size is None or size < 0:
            chunk = self._body[self._pos :]
            self._pos = len(self._body)
            return chunk
        chunk = self._body[self._pos : self._pos + size]
        self._pos += len(chunk)
        return chunk

    def geturl(self) -> str:
        return self._url

    def close(self) -> None:
        return None


class _FakeOpener:
    """按 URL 子串匹配响应或异常，并记录每次请求与传入的 opener。"""

    def __init__(self, routes: dict[str, object]):
        self.routes = routes
        self.seen: list[tuple[str, str]] = []

    def open(self, req, timeout: float | None = None):
        _ = timeout
        url = req.full_url if hasattr(req, "full_url") else str(req)
        self.seen.append(("GET", url))
        for key, value in self.routes.items():
            if key in url:
                if isinstance(value, BaseException):
                    raise value
                if isinstance(value, tuple):
                    body, final_url = value
                    return _Resp(body, str(final_url), headers={"Content-Length": str(len(body))})
                if callable(value):
                    return value(req)
                return _Resp(value, url, headers={"Content-Length": str(len(value))})  # type: ignore[arg-type]
        raise urllib.error.URLError("unexpected offline URL: " + url)


def _zip_bytes(entries: dict[str, bytes], *, symlink_name: str | None = None) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
        if symlink_name is not None:
            info = zipfile.ZipInfo(symlink_name)
            info.create_system = 3
            info.external_attr = (stat.S_IFLNK | 0o777) << 16
            zf.writestr(info, b"/bin/sh")
    return buf.getvalue()


def _write_fake(path: Path, content: bytes = b"MZ-fake-bbdown") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    return path


# ---------------------------------------------------------------- 1. 平台映射


@pytest.mark.parametrize(
    ("plat", "mach", "suffix", "exe"),
    [
        ("win32", "AMD64", "win-x64", "BBDown.exe"),
        ("win32", "ARM64", "win-arm64", "BBDown.exe"),
        ("darwin", "x86_64", "osx-x64", "BBDown"),
        ("darwin", "arm64", "osx-arm64", "BBDown"),
        ("linux", "x86_64", "linux-x64", "BBDown"),
        ("linux", "aarch64", "linux-arm64", "BBDown"),
    ],
)
def test_platform_target_maps_six_suffixes(plat, mach, suffix, exe):
    assert bi.platform_target(plat, mach) == (suffix, exe)


@pytest.mark.parametrize(
    ("plat", "mach"), [("win32", "i386"), ("freebsd", "x86_64"), ("linux", "mips")]
)
def test_platform_target_rejects_unsupported(plat, mach):
    with pytest.raises(WBError) as exc_info:
        bi.platform_target(plat, mach)
    assert exc_info.value.code == "UNSUPPORTED"


def test_managed_bbdown_dir_and_meta_defaults(tmp_path):
    mdir = bi.managed_bbdown_dir(tmp_path)
    assert mdir == tmp_path / "tools" / "bbdown"
    assert bi.read_managed_meta(mdir) == {}
    assert bi.managed_info(tmp_path)["installed"] is False


# ---------------------------------------------------------------- 2. Release 双路径与域名白名单


def _api_payload(url: str = ZIP_URL, tag: str = "1.6.3") -> bytes:
    return json.dumps(
        {
            "tag_name": tag,
            "assets": [
                {
                    "name": f"BBDown_{tag}_20250801_osx-arm64.zip",
                    "browser_download_url": "https://github.com/nilaoda/BBDown/releases/download/"
                    + tag
                    + f"/BBDown_{tag}_20250801_osx-arm64.zip",
                },
                {
                    "name": f"BBDown_{tag}_20250801_win-x64.zip",
                    "browser_download_url": url,
                },
            ],
        }
    ).encode("utf-8")


def test_resolve_release_api_happy_path():
    op = _FakeOpener({"api.github.com": _api_payload()})
    rel = bi.resolve_release(opener=op, asset_suffix=ASSET_SUFFIX)
    assert rel["version"] == "1.6.3"
    assert rel["asset_name"] == "BBDown_1.6.3_20250801_win-x64.zip"
    assert rel["url"] == ZIP_URL
    assert len(op.seen) == 1 and "api.github.com" in op.seen[0][1]


@pytest.mark.parametrize("http_code", [403, 429])
def test_resolve_release_falls_back_to_html_on_403_429(http_code):
    latest_url = "https://github.com/nilaoda/BBDown/releases/tag/1.6.4"
    expanded_html = (
        '<a href="/nilaoda/BBDown/releases/download/1.6.4/BBDown_1.6.4_20250901_osx-arm64.zip">mac</a>'
        '<a href="/nilaoda/BBDown/releases/download/1.6.4/BBDown_1.6.4_20250901_win-x64.zip">win</a>'
    ).encode("utf-8")
    api_exc = urllib.error.HTTPError(bi.GITHUB_API_LATEST, http_code, "rate limited", {}, None)
    op = _FakeOpener(
        {
            "api.github.com": api_exc,
            "github.com/nilaoda/BBDown/releases/latest": (b"<html></html>", latest_url),
            "expanded_assets/1.6.4": expanded_html,
        }
    )
    rel = bi.resolve_release(opener=op, asset_suffix=ASSET_SUFFIX)
    assert rel["tag"] == "1.6.4" and rel["version"] == "1.6.4"
    assert rel["asset_name"] == "BBDown_1.6.4_20250901_win-x64.zip"
    assert (
        rel["url"]
        == "https://github.com/nilaoda/BBDown/releases/download/1.6.4/BBDown_1.6.4_20250901_win-x64.zip"
    )
    assert any("expanded_assets/1.6.4" in url for _, url in op.seen)


@pytest.mark.parametrize(
    "bad_url",
    [
        "https://evil.example.com/BBDown_1.6.3_win-x64.zip",
        "https://github.com.evil.example.com/nilaoda/BBDown/releases/download/1.6.3/x.zip",
        "http://github.com/nilaoda/BBDown/releases/download/1.6.3/x.zip",
    ],
)
def test_non_official_asset_url_rejected_as_validation(bad_url):
    with pytest.raises(WBError) as exc_info:
        bi.validate_asset_url(bad_url)
    assert exc_info.value.code == "VALIDATION"
    op = _FakeOpener({"api.github.com": _api_payload(bad_url)})
    with pytest.raises(WBError) as exc_info2:
        bi.resolve_release(opener=op, asset_suffix=ASSET_SUFFIX)
    assert exc_info2.value.code == "VALIDATION"
    assert len(op.seen) == 1


# ---------------------------------------------------------------- 3. 代理与网络失败文案


def test_proxy_handler_local_opener_does_not_pollute_env(monkeypatch):
    monkeypatch.setenv("HTTP_PROXY", "http://env-sentinel:1111")
    monkeypatch.setenv("HTTPS_PROXY", "http://env-sentinel:2222")
    proxy = "http://127.0.0.1:8080"
    op = bi.build_opener(proxy)
    ph = [h for h in op.handlers if isinstance(h, urllib.request.ProxyHandler)]
    assert ph and ph[0].proxies == {"http": proxy, "https": proxy}
    assert os.environ["HTTP_PROXY"] == "http://env-sentinel:1111"
    assert os.environ["HTTPS_PROXY"] == "http://env-sentinel:2222"
    empty_op = bi.build_opener("")
    assert any(isinstance(h, urllib.request.ProxyHandler) for h in empty_op.handlers)


def test_proxy_passed_into_local_proxy_handler_and_forwarded(monkeypatch, tmp_path):
    proxy = "http://proxy.internal:8080"
    op = bi.build_opener(proxy)
    ph = [h for h in op.handlers if isinstance(h, urllib.request.ProxyHandler)]
    assert ph and ph[0].proxies["https"] == proxy

    seen: dict[str, object] = {}
    monkeypatch.setattr(
        bi,
        "resolve_release",
        lambda **kw: {
            "tag": "1.6.3",
            "version": "1.6.3",
            "asset_name": "a.zip",
            "url": ZIP_URL,
            "source_url": ZIP_URL,
        },
    )

    def fake_dl(url, dest_part, *, proxy: str = "", opener=None, progress=None, cancel=None):
        seen["proxy"] = proxy
        seen["opener"] = opener
        Path(dest_part).write_bytes(_zip_bytes({EXE_NAME: b"MZ-proxy-check"}))
        return Path(dest_part)

    monkeypatch.setattr(bi, "download_zip", fake_dl)
    monkeypatch.setattr(
        bi, "platform_target", lambda platform_name=None, machine=None: ("win-x64", EXE_NAME)
    )
    out = bi.install_bbdown(tmp_path, proxy=proxy)
    assert out["version"] == "1.6.3"
    assert seen["proxy"] == proxy


def test_network_failure_raises_network_with_proxy_and_manual_guidance():
    failing = _FakeOpener(
        {
            "api.github.com": urllib.error.URLError("name resolution failed"),
            "github.com": urllib.error.URLError("name resolution failed"),
        }
    )
    with pytest.raises(WBError) as exc_info:
        bi.resolve_release(proxy="http://127.0.0.1:1", opener=failing)
    assert exc_info.value.code == "NETWORK"
    msg = exc_info.value.message
    assert "网络" in msg and "代理地址" in msg and "工具路径" in msg
    assert "选择本地 BBDown 可执行文件" not in msg
    assert (
        bi.network_hint_message()
        == "下载 BBDown 网络连接失败：请检查网络或在「代理地址」配置代理后重试，也可展开「工具路径」手动选择本地 BBDown。"
    )


def test_download_zip_streams_progress_and_cleans_on_cancel(tmp_path):
    body = b"z" * (200 * 1024)
    op = _FakeOpener({"github.com": body})
    ratios: list[float] = []
    part = tmp_path / "pkg.zip.part"
    out = bi.download_zip(ZIP_URL, part, opener=op, progress=ratios.append)
    assert out == part and part.read_bytes() == body
    assert ratios and ratios[-1] == 1.0

    ticks = {"n": 0}

    def cancel() -> bool:
        ticks["n"] += 1
        return ticks["n"] > 1

    cancel_part = tmp_path / "cancel.zip.part"
    with pytest.raises(WBError) as exc_info:
        bi.download_zip(ZIP_URL, cancel_part, opener=op, cancel=cancel)
    assert exc_info.value.code == "CANCELED"
    assert not cancel_part.exists()


# ---------------------------------------------------------------- 4. 安全解压、布局与原子回滚


@pytest.mark.parametrize(
    "entries,symlink",
    [
        ({"../evil.exe": b"pwn"}, None),
        ({"nested/../../evil.exe": b"pwn"}, None),
        ({"C:/evil_abs.exe": b"pwn"}, None),
        ({"/evil_abs.exe": b"pwn"}, None),
        ({"BBDown.exe": b"MZ-ok"}, "BBDown-link"),
    ],
)
def test_zip_slip_absolute_and_symlink_rejected(tmp_path, entries, symlink):
    zpath = tmp_path / "bad.zip"
    zpath.write_bytes(_zip_bytes(entries, symlink_name=symlink))
    target = tmp_path / "tools" / "bbdown"
    with pytest.raises(WBError) as exc_info:
        bi.install_from_zip(zpath, target, version="1.6.3", exe_name=EXE_NAME)
    assert exc_info.value.code == "VALIDATION"
    assert not (tmp_path / "evil.exe").exists()
    assert not target.exists()


@pytest.mark.parametrize("single_dir", [False, True])
def test_install_flat_and_single_subdir_zip(tmp_path, single_dir):
    prefix = "BBDown-win-x64/" if single_dir else ""
    entries = {prefix + EXE_NAME: b"MZ-NEW-BINARY", prefix + "LICENSE.txt": b"MIT"}
    zpath = tmp_path / "good.zip"
    zpath.write_bytes(_zip_bytes(entries))
    target = tmp_path / "tools" / "bbdown"
    info = bi.install_from_zip(
        zpath,
        target,
        version="1.6.3",
        asset_name="BBDown_1.6.3_20250801_win-x64.zip",
        source_url=ZIP_URL,
        exe_name=EXE_NAME,
    )
    exe_path = Path(info["path"])
    assert exe_path == target / EXE_NAME and exe_path.read_bytes() == b"MZ-NEW-BINARY"
    assert (target / "LICENSE.txt").is_file()
    if os.name != "nt":
        assert exe_path.stat().st_mode & stat.S_IXUSR
    meta = bi.read_managed_meta(target)
    for key in ("version", "asset_name", "installed_at", "source_url", "exe_name"):
        assert key in meta
    assert meta["version"] == "1.6.3" and meta["source_url"] == ZIP_URL
    # 临时目录全部清理干净，不留 .staging/.extract/.previous 残骸。
    leftovers = [p.name for p in target.parent.iterdir() if p.name != "bbdown"]
    assert leftovers == []


def test_failed_update_keeps_old_binary_on_missing_exe_and_swap_error(tmp_path, monkeypatch):
    target = tmp_path / "tools" / "bbdown"
    _write_fake(target / EXE_NAME, b"OLD-GOOD-BINARY")
    (target / bi.META_FILENAME).write_text(json.dumps({"version": "1.6.2"}), encoding="utf-8")

    # A. 新包里没有可执行文件：暂存阶段即拒绝，旧目录分毫不动。
    bad_zip = tmp_path / "no-exe.zip"
    bad_zip.write_bytes(_zip_bytes({"README.md": b"no exe here"}))
    with pytest.raises(WBError):
        bi.install_from_zip(bad_zip, target, version="1.6.3", exe_name=EXE_NAME)
    assert (target / EXE_NAME).read_bytes() == b"OLD-GOOD-BINARY"
    assert json.loads((target / bi.META_FILENAME).read_text(encoding="utf-8"))["version"] == "1.6.2"

    # B. 模拟把 staging 原子换入 target 时 rename 失败：必须回滚旧目录。
    new_zip = tmp_path / "swap-fail.zip"
    new_zip.write_bytes(_zip_bytes({EXE_NAME: b"MZ-BROKEN-SWAP-BINARY"}))
    real_replace = os.replace

    def flaky_replace(src, dst):
        s, d = str(src), str(dst)
        if ".staging-bbdown-" in s and Path(d) == target:
            raise OSError("simulated atomic swap failure")
        return real_replace(src, dst)

    monkeypatch.setattr(bi.os, "replace", flaky_replace)
    with pytest.raises(WBError) as exc_info:
        bi.install_from_zip(new_zip, target, version="1.6.3", exe_name=EXE_NAME)
    assert exc_info.value.code == "IO"
    assert (target / EXE_NAME).read_bytes() == b"OLD-GOOD-BINARY"
    assert json.loads((target / bi.META_FILENAME).read_text(encoding="utf-8"))["version"] == "1.6.2"


# ---------------------------------------------------------------- 5. find_bbdown 四级优先级


def _isolate_path_and_cwd(monkeypatch, tmp_path, path_exe: Path | None = None):
    monkeypatch.setattr(dl.shutil, "which", lambda _n: str(path_exe) if path_exe else None)
    cwd_dir = tmp_path / "cwd-dir"
    cwd_dir.mkdir(exist_ok=True)
    monkeypatch.setattr(Path, "cwd", staticmethod(lambda: cwd_dir))
    # 让项目 tools/ 指向 tmp 下的虚拟项目根 tools/。
    fake_pkg_file = tmp_path / "proj" / "a" / "b" / "downloader.py"
    monkeypatch.setattr(dl, "__file__", str(fake_pkg_file))
    return tmp_path / "proj" / "tools" / EXE_NAME, cwd_dir / EXE_NAME


def test_find_bbdown_four_level_priority(monkeypatch, tmp_path):
    cfg_exe = _write_fake(tmp_path / "custom" / "my-bbdown.exe")
    managed_root_data = tmp_path / "data-home"
    m_exe = _write_fake(bi.managed_bbdown_dir(managed_root_data) / EXE_NAME)
    path_exe = _write_fake(tmp_path / "path-bin" / EXE_NAME)
    tools_exe, cwd_exe = _isolate_path_and_cwd(monkeypatch, tmp_path, path_exe)

    assert dl.find_bbdown(str(cfg_exe), managed_dir=managed_root_data) == str(cfg_exe)
    info = dl.bbdown_info(str(cfg_exe), managed_dir=managed_root_data)
    assert set(info) == {"found", "path", "name", "configured", "hint"}
    assert info["found"] is True and info["path"] == str(cfg_exe) and info["hint"] == ""

    assert dl.find_bbdown("", managed_dir=managed_root_data) == str(m_exe)
    m_exe.unlink()
    assert dl.find_bbdown(None, managed_dir=managed_root_data) == str(path_exe)

    path_exe.unlink()
    _write_fake(tools_exe)
    _write_fake(cwd_exe)
    assert dl.find_bbdown(None, managed_dir=managed_root_data) == str(tools_exe)
    tools_exe.unlink()
    assert dl.find_bbdown(None, managed_dir=managed_root_data) == str(cwd_exe)
    cwd_exe.unlink()

    assert dl.find_bbdown(None, managed_dir=managed_root_data) == ""
    missing_info = dl.bbdown_info("", managed_dir=managed_root_data)
    assert missing_info["found"] is False and set(missing_info) == {
        "found",
        "path",
        "name",
        "configured",
        "hint",
    }
    assert "设置" in missing_info["hint"] and "BBDown" in missing_info["hint"]
    with pytest.raises(WBError) as exc_info:
        dl._resolve_bbdown(None)
    assert exc_info.value.code == "DEPENDENCY_MISSING" and "手动" in exc_info.value.message


# ---------------------------------------------------------------- 6. Service RPC 队列闭环 + worker 动态配置


def _wait_job(service, job_id: str, timeout: float = 10.0) -> dict:
    deadline = time.monotonic() + timeout
    last = {}
    while time.monotonic() < deadline:
        last = service.jobs.get(job_id)
        if str(last.get("status")) in {"succeeded", "failed", "canceled"}:
            return last
        time.sleep(0.05)
    raise AssertionError(f"job {job_id} 超时未结束，最后状态：{last.get('status')}")


def test_service_rpc_installs_offline_via_queue_and_updates_backends(service, monkeypatch):
    zip_blob = _zip_bytes({EXE_NAME: b"MZ-INSTALLED-VIA-SERVICE"})
    seen_proxy: list[str] = []

    service.cfg.download.proxy = "http://127.0.0.1:8080"

    def fake_resolve(*, proxy: str = "", opener=None, release_fetcher=None, asset_suffix=None):
        seen_proxy.append(proxy)
        return {
            "tag": "1.6.3",
            "version": "1.6.3",
            "asset_name": "BBDown_1.6.3_20250801_win-x64.zip",
            "url": ZIP_URL,
            "source_url": ZIP_URL,
        }

    def fake_zip_dl(url, dest_part, *, proxy: str = "", opener=None, progress=None, cancel=None):
        assert url == ZIP_URL
        assert proxy == "http://127.0.0.1:8080"
        Path(dest_part).write_bytes(zip_blob)
        if progress:
            progress(1.0)
        return Path(dest_part)

    monkeypatch.setattr(bi, "resolve_release", fake_resolve)
    monkeypatch.setattr(bi, "download_zip", fake_zip_dl)
    monkeypatch.setattr(
        bi, "platform_target", lambda platform_name=None, machine=None: ("win-x64", EXE_NAME)
    )

    before = service.dispatch("download.backends", {})
    assert before["ok"] is True and "bbdown_managed" in before["data"]

    resp = service.dispatch("download.bbdown.install", {"force": False})
    assert resp["ok"] is True, resp
    data = resp["data"]
    job_id = data.get("job_id") or data["job"]["id"]
    final = _wait_job(service, job_id)
    assert final["status"] == "succeeded", (
        final.get("error_message"),
        final.get("error"),
        final.get("result"),
    )
    assert seen_proxy == ["http://127.0.0.1:8080"]

    after = service.dispatch("download.backends", {})
    assert after["ok"] is True
    payload = after["data"]
    assert payload["bbdown"]["found"] is True
    assert Path(payload["bbdown"]["path"]).read_bytes() == b"MZ-INSTALLED-VIA-SERVICE"
    assert payload["bbdown_managed"]["installed"] is True
    assert payload["bbdown_managed"]["version"] == "1.6.3"
    assert payload["bbdown_managed"]["exe_name"] == EXE_NAME


class _WorkerFakeCtx:
    def progress(self, *args, **kwargs):
        pass

    def log(self, *args, **kwargs):
        pass

    def should_cancel(self):
        return False

    def check_cancel(self):
        pass


def _minimal_worker_payload(bvid: str) -> dict:
    return {
        "item": {
            "bvid": bvid,
            "cid": 1001,
            "page": 1,
            "title": "动态 BBDown 配置测试",
            "part_title": "",
            "aid": 42,
            "platform": "bilibili",
        },
        "up_name": "测试UP",
        "collection_title": "合集",
        "quality": "1080P",
        "backend": "bbdown",
    }


def test_worker_reads_live_bbdown_path_and_args_without_restart(service, tmp_path):
    custom_exe = _write_fake(tmp_path / "user-picked" / "BBDown-custom.exe")
    live_cfg = types.SimpleNamespace(
        yt_dlp_path="",
        youtube_cookies_file="",
        proxy="",
        bbdown_path="",
        bbdown_args="--start-at 0:10",
    )
    captured: list[dict] = []

    def fake_downloader(**kwargs):
        captured.append(kwargs)
        home = Path(kwargs["home"])
        target = home / "source.mp4"
        target.write_bytes(b"x" * (W.MIN_REUSE_BYTES + 16))
        return DownloadResult(path=target, height=1080, format_id="1", quality_requested="1080P")

    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media-dyn",
        downloader=fake_downloader,
        bbdown_path=str(custom_exe),
        bbdown_args="--stale-snapshot",
        download_settings=lambda: live_cfg,
        managed_dir=tmp_path,
    )
    handler(_WorkerFakeCtx(), _minimal_worker_payload("BV1xx411c7mA"))
    assert captured[-1]["bbdown_bin"] == "" and captured[-1]["bbdown_args"] == "--start-at 0:10"

    # 运行中改配置（包括改到手动路径），下一次任务立即拿到新值，不重启进程。
    live_cfg.bbdown_path = str(custom_exe)
    live_cfg.bbdown_args = "--select-page 1"
    handler(_WorkerFakeCtx(), _minimal_worker_payload("BV1xx411c7mB"))
    assert captured[-1]["bbdown_bin"] == str(custom_exe)
    assert captured[-1]["bbdown_args"] == "--select-page 1"


# -------------------------------------------------- 审查回归：SOCKS 明确归因与重复提交去重


@pytest.mark.parametrize(
    "proxy_url",
    ["socks5://127.0.0.1:8080", "socks5h://127.0.0.1:8080", "socks4://127.0.0.1:8080"],
)
def test_socks_proxy_rejected_with_clear_http_guidance(proxy_url, tmp_path):
    for call in (
        lambda: bi.build_opener(proxy_url),
        lambda: bi.resolve_release(proxy=proxy_url, opener=_FakeOpener({})),
        lambda: bi.download_zip(
            ZIP_URL, tmp_path / "s.zip.part", proxy=proxy_url, opener=_FakeOpener({})
        ),
    ):
        with pytest.raises(WBError) as exc_info:
            call()
        assert exc_info.value.code == "NETWORK"
        msg = exc_info.value.message
        assert isinstance(msg, str)
        assert "http://" in msg and "https://" in msg and "工具路径" in msg
        assert "选择本地 BBDown 可执行文件" not in msg and "设置 → 下载与网络" not in msg
    assert not (tmp_path / "s.zip.part").exists()
    assert bi.build_opener("http://127.0.0.1:8080") is not None


def test_download_bbdown_install_dedup_active_jobs_in_real_queue(service, monkeypatch):
    import threading

    gate = threading.Event()
    started = threading.Event()
    calls: list[int] = []

    def slow_install(data_dir, *, proxy: str = "", force: bool = False, progress=None, cancel=None):
        calls.append(1)
        started.set()
        gate.wait(timeout=5.0)
        return {"version": "1.6.3", "path": str(Path(data_dir) / "tools" / "bbdown" / EXE_NAME)}

    monkeypatch.setattr(bi, "install_bbdown", slow_install)
    try:
        r1 = service.dispatch("download.bbdown.install", {"force": False})
        assert r1["ok"] is True, r1
        jid1 = r1["data"]["job_id"]
        assert started.wait(timeout=3.0), "首个安装 job 未按时进入运行态"
        # 运行中（running）连点第二次：复用同一 job_id，不重复入队。
        r2 = service.dispatch("download.bbdown.install", {"force": False})
        assert r2["ok"] is True and r2["data"]["job_id"] == jid1
        assert r2["data"]["job"]["id"] == jid1
    finally:
        gate.set()
    final = _wait_job(service, jid1)
    assert final["status"] == "succeeded", final
    assert len(calls) == 1

    # queued 状态同样命中复用分支（直接验证纯函数分支，不占用真实队列）。
    active_row = {"id": "job_queued_demo", "type": "bbdown.install", "status": "queued"}
    monkeypatch.setattr(service.jobs, "list", lambda limit=100: [active_row])
    submit_spy: list[tuple] = []

    def fake_submit(*args, **kwargs):
        submit_spy.append((args, kwargs))
        return {"id": "should-not-be-created"}

    monkeypatch.setattr(service.jobs, "submit", fake_submit)
    out_q = service.download_bbdown_install()
    assert out_q == {"job": active_row, "job_id": "job_queued_demo"}
    assert submit_spy == []
