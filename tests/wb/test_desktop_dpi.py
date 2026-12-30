"""桌面高 DPI 感知与打包清单测试。"""

from __future__ import annotations

import ctypes
import xml.etree.ElementTree as ET
from pathlib import Path
from types import SimpleNamespace

from video_workbench import desktop

REPO = Path(__file__).resolve().parents[2]


def test_windows_manifest_declares_per_monitor_v2_and_spec_wires_it():
    manifest_path = REPO / "video_workbench" / "resources" / "VideoWorkbench.manifest"
    assert manifest_path.is_file(), f"缺少清单文件：{manifest_path}"

    root = ET.fromstring(manifest_path.read_text(encoding="utf-8"))
    texts_by_tag: dict[str, list[str]] = {}
    for elem in root.iter():
        tag = elem.tag.rsplit("}", 1)[-1]
        if elem.text and elem.text.strip():
            texts_by_tag.setdefault(tag, []).append(elem.text.strip())

    assert any("PerMonitorV2" in v for v in texts_by_tag.get("dpiAwareness", [])), (
        f"清单缺少 PerMonitorV2：{texts_by_tag}"
    )
    assert "true/pm" in texts_by_tag.get("dpiAware", []), (
        f"清单缺少 true/pm：{texts_by_tag}"
    )
    assert "true" in texts_by_tag.get("longPathAware", []), (
        f"清单缺少 longPathAware：{texts_by_tag}"
    )

    spec_text = (REPO / "video_workbench.spec").read_text(encoding="utf-8")
    assert "VideoWorkbench.manifest" in spec_text, "video_workbench.spec 未挂载 manifest"


def test_enable_high_dpi_sets_per_monitor_v2_with_pointer_argtype(monkeypatch):
    calls: list[tuple[str, object]] = []

    class _FakeFn:
        def __init__(self, name: str, result: int) -> None:
            self._name = name
            self._result = result
            self.argtypes = None
            self.restype = None

        def __call__(self, arg):
            calls.append((self._name, getattr(arg, "value", arg), self.argtypes))
            return self._result

    class _FakeDll:
        def __init__(self, fn_name: str, fn: _FakeFn) -> None:
            setattr(self, fn_name, fn)

    v2_fn = _FakeFn("SetProcessDpiAwarenessContext", 1)
    shcore_fn = _FakeFn("SetProcessDpiAwareness", 0)

    def fake_windll(name: str, **_kwargs):
        if name == "user32":
            return _FakeDll("SetProcessDpiAwarenessContext", v2_fn)
        if name == "shcore":
            return _FakeDll("SetProcessDpiAwareness", shcore_fn)
        raise AssertionError(name)

    monkeypatch.setattr(desktop.os, "name", "nt")
    monkeypatch.setattr(ctypes, "WinDLL", fake_windll)

    assert desktop._enable_high_dpi() == "per-monitor-v2"
    assert len(calls) == 1
    name, val, argtypes = calls[0]
    assert name == "SetProcessDpiAwarenessContext"
    assert argtypes == [ctypes.c_void_p], "64 位 Windows 上必须把 argtypes 设为 c_void_p"
    expected_v2 = ctypes.c_void_p(-4).value
    assert val == expected_v2


def test_enable_high_dpi_falls_back_and_handles_non_windows(monkeypatch):
    class _FakeFn:
        def __init__(self, result: int) -> None:
            self._result = result
            self.argtypes = None
            self.restype = None

        def __call__(self, _arg):
            return self._result

    def fake_windll_fallback(name: str, **_kwargs):
        if name == "user32":
            return type("D", (), {"SetProcessDpiAwarenessContext": _FakeFn(0)})()
        if name == "shcore":
            return type("D", (), {"SetProcessDpiAwareness": _FakeFn(0)})()
        raise OSError(name)

    monkeypatch.setattr(desktop.os, "name", "nt")
    monkeypatch.setattr(ctypes, "WinDLL", fake_windll_fallback)
    assert desktop._enable_high_dpi() == "per-monitor"

    def fake_windll_denied(_name: str, **_kwargs):
        raise OSError("access denied")

    monkeypatch.setattr(ctypes, "WinDLL", fake_windll_denied)
    assert desktop._enable_high_dpi() == "unchanged"

    monkeypatch.setattr(desktop.os, "name", "posix")
    assert desktop._enable_high_dpi() == "skipped"


def test_create_window_enables_high_dpi_before_creating_window(monkeypatch):
    order: list[str] = []

    class _EventHook:
        def __iadd__(self, _handler):
            return self

    class _FakeWindow:
        events = type("E", (), {"shown": _EventHook()})()

    def fake_dpi():
        order.append("dpi")
        return "per-monitor-v2"

    def fake_create_window(*_args, **_kwargs):
        order.append("create_window")
        return _FakeWindow()

    monkeypatch.setattr(desktop, "_enable_high_dpi", fake_dpi)
    monkeypatch.setattr(desktop, "_ui_index", lambda: Path(__file__).resolve())
    monkeypatch.setattr(desktop, "webview", SimpleNamespace(create_window=fake_create_window))
    monkeypatch.setattr(desktop, "_bs_desktop", lambda: SimpleNamespace(
            _dark_title_bar=lambda *a: None,
            _enable_context_menu=lambda *a: None,
            _patch_webview_settings_hook=lambda: None,
            skin_window_bg=lambda skin: "#181818",
        ))

    class _Service:
        class events:
            @staticmethod
            def set_sink(_sink) -> None:
                return None

        cfg = type("C", (), {"ui": type("U", (), {"skin": "ark"})()})()

    api = desktop.DesktopApi(_Service())
    desktop.create_window(_Service(), api)

    assert order == ["dpi", "create_window"]


def test_apply_dpi_change_updates_minimum_size_before_resizing():
    events: list[tuple[str, object]] = []

    class _FakeNative:
        @property
        def MinimumSize(self):
            return None

        @MinimumSize.setter
        def MinimumSize(self, value) -> None:
            events.append(("min_size", value))

    def fake_size(w: int, h: int):
        return (w, h)

    def fake_set_window_pos(hwnd, after, x, y, w, h, flags):
        events.append(("set_window_pos", (hwnd, after, x, y, w, h, flags)))

    native = _FakeNative()
    desktop._apply_dpi_change(
        native,
        1234,
        144,
        (-2300, 80, -2300 + 2040, 80 + 1290),
        fake_set_window_pos,
        size_factory=fake_size,
    )
    desktop._apply_dpi_change(
        native,
        1234,
        96,
        (100, 100, 100 + 1360, 100 + 860),
        fake_set_window_pos,
        size_factory=fake_size,
    )

    assert events == [
        ("min_size", (int(desktop.MIN_SIZE[0] * 1.5), int(desktop.MIN_SIZE[1] * 1.5))),
        ("set_window_pos", (1234, 0, -2300, 80, 2040, 1290, 0x0004 | 0x0010)),
        ("min_size", (int(desktop.MIN_SIZE[0]), int(desktop.MIN_SIZE[1]))),
        ("set_window_pos", (1234, 0, 100, 100, 1360, 860, 0x0004 | 0x0010)),
    ]
