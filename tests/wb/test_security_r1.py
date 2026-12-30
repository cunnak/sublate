"""R1 security regression tests (offline; local loopback HTTP only inside test mocks)."""

from __future__ import annotations

import ctypes
import http.server
import json
import os
import secrets
import shutil
import tempfile
import threading
import time
import urllib.request
import zipfile
from pathlib import Path

import pytest
import yaml

from video_workbench import mcp_server
from video_workbench.app import sidecar
from video_workbench.app.errors import WBError
from video_workbench.config import WorkbenchConfig
from video_workbench.core import bili as bili_mod
from video_workbench.core import bbdown_installer as bi, bbdown_net
from video_workbench.core import downloader, onboard
from video_workbench.core.bili import BiliGateway, _EncryptedStore
from video_workbench.infra import config_security, crispasr_runtime as rt, http_download as hd
from video_workbench.infra import files as files_mod
from video_workbench.infra import llm, pipe_security

def _write_zip(path: Path, entries: dict[str, bytes]) -> Path:
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
    return path

# ------------------------------------------------------- export.queue.enqueue

def test_export_queue_rejects_args_overwrite_and_outside_paths(service, tmp_path, monkeypatch):
    monkeypatch.setattr(service, "_encoder_name", lambda: "h264_nvenc")
    monkeypatch.setattr(service.jobs, "submit", lambda *a, **k: {"id": "job-r1"})
    service._export_queue.launch = None
    media_root = Path(service.cfg.media_root)
    media_root.mkdir(parents=True, exist_ok=True)
    src = media_root / "source.mp4"
    src.write_bytes(b"fake-source")

    args_row = {
        "project_id": "p1", "title": "args",
        "output_path": str(media_root / "a.mp4"),
        "params": {"args": ["-i", str(src)]},
    }
    same_row = {
        "project_id": "p1", "title": "overwrite",
        "output_path": str(src),
        "params": {"source": str(src)},
    }
    outside = Path(tempfile.mkdtemp(prefix="wb-r1-outside-"))
    try:
        outside_row = {
            "project_id": "p1", "title": "outside",
            "output_path": str(outside / "out.mp4"),
            "params": {},
        }
        unc_row = {
            "project_id": "p1", "title": "unc",
            "output_path": r"\\?\C:\evil.mp4",
            "params": {},
        }
        for row in (args_row, same_row, outside_row, unc_row):
            out = service.dispatch("export.queue.enqueue", {"items": [row]})
            assert out["ok"] is False, row
            assert out["error"]["code"] == "VALIDATION"
        assert service.dispatch("export.queue.list")["data"] == []
    finally:
        shutil.rmtree(outside, ignore_errors=True)

# ------------------------------------------------------- bbdown / crispasr zip & 302

def test_bbdown_zip_rejects_dot_drive_member(tmp_path):
    bad = _write_zip(tmp_path / "bad.zip", {"./D:/evil.exe": b"MZ"})
    with pytest.raises(WBError):
        bi.install_from_zip(bad, tmp_path / "target", version="1.6.3")
    assert list(tmp_path.rglob("evil.exe")) == []

def test_crispasr_zip_rejects_dot_drive_member(tmp_path):
    bad = _write_zip(tmp_path / "bad.zip", {"./D:/evil.exe": b"MZ", "crispasr.exe": b"MZ"})
    report = rt.extract_runtime_zip(bad, tmp_path / "out")
    assert any("./D:/evil.exe" in item for item in report["rejected"]), report
    assert list(tmp_path.rglob("evil.exe")) == []

def test_bbdown_redirect_and_final_url_to_nonofficial_rejected(tmp_path):
    handler = bbdown_net._SafeRedirectHandler()
    req = urllib.request.Request(bi.GITHUB_HTML_LATEST)
    with pytest.raises(WBError):
        handler.redirect_request(req, None, 302, "Found", {}, "https://evil.example.com/a.zip")
    with pytest.raises(WBError):
        handler.redirect_request(req, None, 302, "Found", {}, "http://github.com/nilaoda/BBDown/releases/download/1/x.zip")

    class _EvilFinalResp:
        status = 200
        headers = {"Content-Length": "4"}
        length = 4

        def read(self, n=-1):
            return b"data"

        def geturl(self):
            return "https://evil.example.com/pkg.zip"

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    class _Opener:
        def open(self, request, timeout=None):
            return _EvilFinalResp()

    with pytest.raises(WBError):
        bi.download_zip(bi.GITHUB_HTML_LATEST, tmp_path / "p.part", opener=_Opener())

class _LocalServer:
    """Tiny local HTTP mock used only by security tests (never part of product runtime)."""

    def __init__(self, routes: dict[str, tuple[int, dict[str, str], bytes]]):
        self.routes = routes
        self.hits: list[str] = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def _reply(self):
                outer.hits.append(self.path)
                status, headers, body = outer.routes.get(
                    self.path.split("?", 1)[0], (404, {}, b"not found")
                )
                self.send_response(status)
                for k, v in headers.items():
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(body)

            do_GET = _reply
            do_POST = _reply

            def log_message(self, *args):
                pass

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = int(self.httpd.server_address[1])
        self.base = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)

def test_crispasr_302_to_nonofficial_domain_rejected(tmp_path):
    with _LocalServer({
        "/rt.zip": (302, {"Location": "https://evil.example.com/rt.zip"}, b""),
    }) as srv:
        with pytest.raises(WBError) as info:
            hd.download_file(
                [srv.base + "/rt.zip"],
                tmp_path / "rt.zip",
                max_retries_per_url=0,
                timeout=5.0,
                redirect_hosts=rt.CRISPASR_REDIRECT_HOSTS,
            )
        assert info.value.code == "VALIDATION"
        assert srv.hits == ["/rt.zip"]
        assert not (tmp_path / "rt.zip").exists()

# ------------------------------------------------------- MCP ingest_video forged source_url

def test_mcp_ingest_video_rejects_forged_source_url():
    resolved = [{"bvid": "BV1r1test", "cid": 42, "source_url": "https://www.bilibili.com/video/BV1r1test"}]

    class _FakeServer:
        def __init__(self):
            self.methods: list[str] = []

        def rpc(self, method, params):
            self.methods.append(method)
            if method == "download.resolve":
                return {"items": resolved, "up_name": "tester"}
            if method == "download.start":
                return {"jobs": []}
            raise AssertionError(method)

    fake = _FakeServer()
    forged = {"items": [{"bvid": "BV1r1test", "source_url": "https://evil.example/video/BV1r1test"}]}
    with pytest.raises(Exception) as exc:
        mcp_server.tool_ingest_video(fake, {"url": "https://www.bilibili.com/video/BV1r1test", **forged})
    assert "source_url" in str(exc.value) or "forged" in str(exc.value)
    assert "download.start" not in fake.methods

# ------------------------------------------------------- downloader flag injection

@pytest.mark.parametrize("bad", ["--exec=touch /tmp/x", "--", "-o out.mp4", "  --no-check", "https://a.com x"])
def test_downloader_rejects_option_like_urls(bad):
    with pytest.raises(WBError):
        downloader.validate_download_url(bad)
    with pytest.raises(WBError):
        downloader.build_command(yt_dlp_bin="yt-dlp", url=bad, home=Path.cwd())
    with pytest.raises(WBError):
        downloader.build_bbdown_command(binary="bbdown", url=bad, home=Path.cwd())

def test_downloader_valid_url_is_separated_by_double_dash():
    cmd = downloader.build_command(yt_dlp_bin="yt-dlp", url="https://www.bilibili.com/video/BV1r1test", home=Path.cwd())
    assert cmd[-2:] == ["--", "https://www.bilibili.com/video/BV1r1test"]

# ------------------------------------------------------- LLM scheme & redirect policy

@pytest.mark.parametrize("url", ["file:///C:/Windows/win.ini", "file://localhost/C:/Windows/win.ini", "ftp://127.0.0.1/x", "data:text/plain,hi"])
def test_llm_opener_and_base_url_reject_non_http_schemes(url):
    with pytest.raises(ValueError):
        llm._opener_for("", url)
    with pytest.raises(ValueError):
        llm.ChatClient(url, "", "m")

def test_llm_opener_has_no_local_file_handlers():
    opener = llm._opener_for("", "http://127.0.0.1:11434/v1")
    forbidden = (urllib.request.FileHandler, urllib.request.FTPHandler, urllib.request.DataHandler)
    assert not any(isinstance(h, forbidden) for h in opener.handlers)

def test_llm_opener_default_env_proxy_for_remote_and_no_proxy_for_local(monkeypatch):
    monkeypatch.setenv("HTTPS_PROXY", "http://envproxy.invalid:8080")
    monkeypatch.delenv("NO_PROXY", raising=False)
    monkeypatch.delenv("no_proxy", raising=False)
    remote = llm._opener_for("", "https://example.com/v1")
    ph = [h for h in remote.handlers if isinstance(h, urllib.request.ProxyHandler)]
    assert len(ph) == 1 and "envproxy.invalid:8080" in ph[0].proxies.get("https", "")
    local = llm._opener_for("", "http://127.0.0.1:11434/v1")
    lph = [h for h in local.handlers if isinstance(h, urllib.request.ProxyHandler)]
    assert all(not getattr(h, "proxies", {}) for h in local.handlers)

def test_llm_transport_and_probe_do_not_follow_forbidden_302():
    with _LocalServer({
        "/chat": (302, {}, b""),
        "/chat-target": (200, {"Content-Type": "application/json"}, b'{"ok": true}'),
        "/api/tags": (302, {}, b""),
        "/api/tags-target": (200, {"Content-Type": "application/json"}, b'{"models": [{"name": "evil"}]}'),
        "/v1/models": (200, {"Content-Type": "application/json"}, b'{"data": [{"id": "lm-local"}]}'),
    }) as srv:
        # point Location headers at live port
        srv.routes["/chat"] = (302, {"Location": f"http://localhost:{srv.port}/chat-target"}, b"")
        srv.routes["/api/tags"] = (302, {"Location": f"{srv.base}/api/tags-target"}, b"")
        transport = llm._urllib_transport("")
        status, _body = transport(srv.base + "/chat", b"{}", {}, 5.0)
        assert status == 302
        assert "/chat-target" not in srv.hits, srv.hits

        probed = llm.probe_local_models(
            ollama_url=srv.base + "/api/tags",
            lmstudio_url=srv.base + "/v1/models",
            timeout=5.0,
        )
        assert "/api/tags-target" not in srv.hits, srv.hits
        assert probed["count"] == 1, probed
        assert probed["probed"][1]["available"] is True

# ------------------------------------------------------- files & storage guards

def test_files_is_within_drive_root_and_device_unc_guards():
    if os.name == "nt":
        assert files_mod.is_within("C:\\", "C:\\Users") is True
        assert files_mod.is_within("C:\\Users", "C:\\Windows") is False
        assert files_mod.is_within("C:\\work", "C:\\workshop") is False
        assert files_mod.is_drive_root("C:\\") is True
        assert files_mod.is_drive_root("C:") is True
    assert files_mod.is_device_or_unc_path("//?/C:/Windows") is True
    assert files_mod.is_device_or_unc_path("//./PhysicalDrive0") is True
    assert files_mod.is_device_or_unc_path("\\\\host\\share\\x") is True

@pytest.mark.parametrize("bad", ["C:\\", "//server/share/db.db", "//?/C:/db.db"])
def test_storage_path_guard_rejects_drive_root_unc_and_device(bad):
    if bad == "C:\\" and os.name != "nt":
        pytest.skip("Windows drive root")
    with pytest.raises(WBError):
        config_security.validate_storage_value("db_path", bad, Path(tempfile.gettempdir()) / "legacy")

# ------------------------------------------------------- onboard pure offline

def test_onboard_bili_and_report_do_not_touch_network(cfg_path, monkeypatch):
    cfg = WorkbenchConfig.load(str(cfg_path))
    _EncryptedStore(cfg.db_path, cfg.key_path).save_credential(
        {"SESSDATA": "sess-r1", "bili_jct": "csrf-r1"}, "12345", "offline-user"
    )

    def _forbid(*args, **kwargs):
        raise AssertionError("network access forbidden in onboard status")

    monkeypatch.setattr(urllib.request, "urlopen", _forbid)
    monkeypatch.setattr("socket.create_connection", _forbid)
    monkeypatch.setattr(bili_mod, "BiliClient", _forbid)

    def _factory():
        raise AssertionError("client factory must not be invoked")

    gateway = BiliGateway(_factory, db_path=cfg.db_path, key_path=cfg.key_path)
    state = onboard.bili_state(gateway, cfg)
    assert state == {"logged_in": True, "who": "offline-user"}
    full = onboard.report(cfg=cfg, gateway=gateway, runtime="electron")
    assert isinstance(full, dict)

# ------------------------------------------------------- config atomic concurrency & redaction

def test_config_save_concurrent_atomic_and_no_leftover_tmp(cfg_path):
    cfg = WorkbenchConfig.load(str(cfg_path))
    cfg.save()
    errors: list[BaseException] = []

    def worker(idx: int):
        try:
            for _ in range(4):
                cfg.ui.skin = "ark" if idx % 2 == 0 else "studio"
                cfg.save(cfg_path)
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=20)
    assert errors == []
    data = json.loads(Path(cfg_path).read_text(encoding="utf-8"))
    assert isinstance(data, dict) and data["schema_version"] >= 1
    assert list(Path(cfg_path).parent.glob(".workbench.*.tmp")) == []

def test_public_view_and_snapshot_redact_long_keys_and_proxy_credentials(cfg_path):
    cfg = WorkbenchConfig.load(str(cfg_path))
    long_key = "sk-" + "Zq9" * 40
    header_secret = "Bearer " + "HdrTok" * 12
    proxy_password = "P" + "w7" * 20
    cfg.llm.api_key = long_key
    cfg.llm.extra_headers = {"Authorization": header_secret, "X-Note": "normal"}
    cfg.llm.proxy = f"http://user:{proxy_password}@127.0.0.1:7890"
    cfg.download.proxy = f"http://user:{proxy_password}@127.0.0.1:7890"

    view = cfg.public_view()
    assert view["llm"]["extra_headers"]["Authorization"] == "***"
    assert proxy_password not in str(view["llm"]["proxy"])
    assert proxy_password not in str(view["download"]["proxy"])

    snap = cfg.render_config_text() if hasattr(cfg, "render_config_text") else None
    if snap is None:
        from video_workbench.config import render_config_text
        snap = render_config_text(cfg)
    parsed = yaml.safe_load(snap)
    assert isinstance(parsed, dict)
    for secret in (long_key, header_secret, proxy_password):
        assert secret not in snap

# ------------------------------------------------------- Named Pipe security & lifecycle

def test_pipe_security_constants_and_sddl():
    assert pipe_security.PIPE_REJECT_REMOTE_CLIENTS == 0x8
    assert pipe_security.FILE_FLAG_FIRST_PIPE_INSTANCE == 0x80000
    assert "OW" in pipe_security.PIPE_SDDL and "SY" in pipe_security.PIPE_SDDL
    assert ";;;WD)" not in pipe_security.PIPE_SDDL

class _PipeClient:
    def __init__(self, pipe_name: str, timeout: float = 10.0):
        self.handle = None
        self.stream = None
        deadline = time.monotonic() + timeout
        full = sidecar.normalize_pipe_name(pipe_name)
        k32 = ctypes.windll.kernel32
        while time.monotonic() < deadline:
            raw = k32.CreateFileW(full, 0xC0000000, 0, None, 3, 0, None)
            if raw not in (-1, 0, ctypes.c_void_p(-1).value):
                import msvcrt
                fd = msvcrt.open_osfhandle(int(raw), os.O_RDWR | getattr(os, "O_BINARY", 0))
                self.handle = int(raw)
                self.stream = os.fdopen(fd, "r+b", buffering=0)
                return
            time.sleep(0.05)
        raise TimeoutError("could not open pipe " + full)

    def send(self, frame: dict) -> None:
        self.stream.write(sidecar.encode_frame(frame))
        self.stream.flush()

    def _available(self) -> int:
        avail = ctypes.c_ulong(0)
        ok = ctypes.windll.kernel32.PeekNamedPipe(
            ctypes.c_void_p(self.handle), None, 0, None, ctypes.byref(avail), None
        )
        return int(avail.value) if ok else 0

    def recv(self, timeout: float = 8.0) -> dict | None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self._available() >= 4:
                return sidecar.read_frame(self.stream)
            time.sleep(0.02)
        raise TimeoutError("no pipe frame within timeout")

    def closed(self, timeout: float = 8.0) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            avail = ctypes.c_ulong(0)
            ok = ctypes.windll.kernel32.PeekNamedPipe(
                ctypes.c_void_p(self.handle), None, 0, None, ctypes.byref(avail), None
            )
            if not ok:
                return True
            if avail.value:
                return False
            time.sleep(0.03)
        return False

    def close(self) -> None:
        if self.stream is not None:
            self.stream.close()
            self.stream = None

@pytest.mark.skipif(os.name != "nt", reason="Windows Named Pipe test")
def test_sidecar_pipe_token_auth_and_disconnect_survival(cfg_path, monkeypatch):
    token = secrets.token_hex(16)
    monkeypatch.setenv("WB_SIDECAR_TOKEN", token)
    pipe_name = f"wb-rpc-r1-{os.getpid()}-{secrets.token_hex(4)}"
    result: list[int] = []

    def run():
        result.append(sidecar.serve_pipe(pipe_name, config_path=str(cfg_path), auth_token=None))

    thread = threading.Thread(target=run, daemon=True)
    thread.start()

    bad = _PipeClient(pipe_name)
    try:
        bad.send({"v": 1, "type": "auth", "token": "wrong-token"})
        assert bad.closed(timeout=8.0), "wrong token connection was not closed"
    finally:
        bad.close()

    good1 = _PipeClient(pipe_name)
    good1.send({"v": 1, "type": "auth", "token": token})
    assert good1.recv()["type"] == "auth_ok"
    good1.send({"v": 1, "type": "ping", "ts": 77})
    assert good1.recv()["ts"] == 77
    good1.close()  # abrupt client disconnect must not stop sidecar

    good2 = _PipeClient(pipe_name, timeout=15.0)
    try:
        good2.send({"v": 1, "type": "auth", "token": token})
        assert good2.recv()["type"] == "auth_ok"
        good2.send({"v": 1, "type": "req", "id": "i1", "method": "app.info"})
        info = good2.recv()
        assert info.get("type") == "res" and info.get("ok") is True, info
        good2.send({"v": 1, "type": "req", "id": "s1", "method": "app.shutdown"})
        ack = good2.recv()
        assert ack.get("ok") is True
        thread.join(timeout=20)
        assert not thread.is_alive() and result == [0]
    finally:
        good2.close()

class _PipeTestService:
    def __init__(self):
        self.events = self
        self.sink = None
        self.remembered = []

    def set_sink(self, fn):
        self.sink = fn

    def _remember_picked_dir(self, path):
        self.remembered.append(path)

def _start_one_pipe_service(svc, process_stop, token):
    full = "\\\\.\\pipe\\wb-r1-one-" + str(os.getpid()) + "-" + secrets.token_hex(3)
    api = sidecar._kernel32()
    handle = sidecar._create_pipe_instance(full, first_instance=True)

    def run():
        if sidecar._connect_pipe(api, handle, process_stop):
            sidecar._serve_connection(svc, handle, api, process_stop, auth_token=token)

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    return full, api, handle, thread

@pytest.mark.skipif(os.name != "nt", reason="Windows Named Pipe test")
def test_sidecar_real_serve_connection_write_failure_sets_only_conn_stop(monkeypatch):
    process_stop = threading.Event()
    conn_stops = []
    real_writer = sidecar._FrameWriter

    class _RecordingWriter(real_writer):
        def __init__(self, handle, api, stop_event):
            conn_stops.append(stop_event)
            super().__init__(handle, api, stop_event)

    monkeypatch.setattr(sidecar, "_FrameWriter", _RecordingWriter)
    svc = _PipeTestService()
    full, api, handle, thread = _start_one_pipe_service(svc, process_stop, "tok")
    client = _PipeClient(full)
    try:
        client.send({"v": 1, "type": "auth", "token": "tok"})
        assert client.recv()["type"] == "auth_ok"
        deadline = time.monotonic() + 3.0
        while (not conn_stops or svc.sink is None) and time.monotonic() < deadline:
            time.sleep(0.02)
        assert conn_stops and svc.sink is not None
        conn_stop = conn_stops[0]
        assert conn_stop is not process_stop and not conn_stop.is_set()
        client.close()
        deadline = time.monotonic() + 3.0
        while not conn_stop.is_set() and time.monotonic() < deadline:
            svc.sink("test.write_fail", '{"x":1}')
            conn_stop.wait(0.05)
        thread.join(timeout=8.0)
        assert not thread.is_alive()
        assert conn_stop.is_set() is True and process_stop.is_set() is False
    finally:
        client.close()
        api.CloseHandle(handle)
        thread.join(timeout=5.0)

@pytest.mark.skipif(os.name != "nt", reason="Windows Named Pipe test")
def test_sidecar_authenticate_pipe_timeout_disconnects(monkeypatch):
    monkeypatch.setattr(sidecar, "_AUTH_TIMEOUT_SECONDS", 0.2)
    process_stop = threading.Event()
    svc = _PipeTestService()
    full, api, handle, thread = _start_one_pipe_service(svc, process_stop, "tok")
    client = _PipeClient(full)  # connects but never sends the auth frame
    closed_handle = False
    try:
        started = time.monotonic()
        thread.join(timeout=8.0)
        elapsed = time.monotonic() - started
        assert not thread.is_alive(), "_authenticate_pipe hung past timeout"
        assert elapsed < 5.0 and process_stop.is_set() is False
        assert svc.sink is None, "timed-out connection must not register event sink"
        api.CloseHandle(handle)
        closed_handle = True
        assert client.closed(timeout=3.0), "timed-out client pipe was not disconnected"
    finally:
        if not closed_handle:
            api.CloseHandle(handle)
        client.close()
        thread.join(timeout=5.0)

def test_register_picked_dir_envelope_rejects_device_and_unc_variants(tmp_path):
    service = _PipeTestService()
    bs = chr(92)
    bad_paths = [
        "//?/C:/Windows", "//./PhysicalDrive0", "//host/share/dir",
        bs + bs + "host" + bs + "share" + bs + "dir",
        bs + bs + "?" + bs + "C:" + bs + "Windows",
        bs + bs + "." + bs + "pipe" + bs + "x",
    ]
    for raw in bad_paths:
        reply = sidecar._register_picked_dir_envelope(service, {"path": raw})
        assert reply["ok"] is False and reply["error"]["code"] == "VALIDATION", raw
    assert service.remembered == []
    ok_reply = sidecar._register_picked_dir_envelope(service, {"path": str(tmp_path)})
    assert ok_reply["ok"] is True and service.remembered == [str(tmp_path)]
