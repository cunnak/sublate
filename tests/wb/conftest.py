"""P0 测试夹具。

两条铁律，写在这里免得后面忘了：

1. **不碰用户的真目录**。每个测试用 ``tmp_path`` 造一份配置，把 storage 全部
   指到临时目录里。跑测试绝不能在 ``%APPDATA%`` 下留垃圾——那是最难擦的那种。
2. **不依赖网络/ffmpeg/模型**。P0 的验收面是"界面能起、配置能存、任务状态机
   能转"，这些都该在没有 GPU、没有 ffmpeg 的机器上跑绿。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import stat
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


@pytest.fixture
def cfg_path(tmp_path: Path) -> Path:
    """写一份最小可用的 workbench.json，路径全部落在 tmp_path 内。"""
    data = {
        "schema_version": 1,
        "ui": {"skin": "ark"},
        "storage": {
            "db_path": str(tmp_path / "data" / "wb.db"),
            "key_path": str(tmp_path / "data" / "key.bin"),
            "media_root": str(tmp_path / "media"),
            "cache_root": str(tmp_path / "cache"),
            "models_root": str(tmp_path / "models"),
            "ffmpeg_dir": str(tmp_path / "tools"),
        },
    }
    path = tmp_path / "workbench.json"
    path.write_text(
        json.dumps(data, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    for sub in ("data", "media", "cache", "models", "tools"):
        (tmp_path / sub).mkdir(parents=True, exist_ok=True)
    return path


@pytest.fixture
def service(cfg_path: Path):
    """起一个真后端（无窗口），用例结束关掉事件线程与数据库连接。"""
    from video_workbench.app.service import WorkbenchService

    svc = WorkbenchService(config_path=str(cfg_path), picker=None)
    try:
        yield svc
    finally:
        svc.close()


@pytest.fixture(autouse=True)
def _isolate_env(monkeypatch):
    """清掉可能污染配置的环境变量，避免本机 shell 里的值影响断言。"""
    for name in (
        "WB_LLM_API_KEY",
        "VIDEO_WORKBENCH_CONFIG",
        "APPDATA_WB",
        "VIDEO_WORKBENCH_API_KEY",
        "BILI_SCRIBE_API_KEY",
    ):
        monkeypatch.delenv(name, raising=False)
    yield


def has_pywebview() -> bool:
    try:
        import webview  # noqa: F401
    except Exception:
        return False
    return True


requires_webview = pytest.mark.skipif(not has_pywebview(), reason="本机没装 pywebview（桌面外壳）")
windows_only = pytest.mark.skipif(os.name != "nt", reason="路径行为只在 Windows 上成立")

_PLAYWRIGHT_FIXTURES = frozenset({"playwright"})
_PLAYWRIGHT_IMPORT_RE = re.compile(r"^\s*(?:from\s+playwright|import\s+playwright)\b", re.MULTILINE)
_FFMPEG_HEAVY_MODULES = frozenset(
    {
        "test_media_guardrails.py",
        "test_phase2_s1_gate_proxy_bitrate_fallback.py",
        "test_phase2_s1_render_fallback.py",
        "test_proxy_and_hwenc.py",
        "test_reframe.py",
        "test_waveform.py",
        "test_waveform_b3.py",
    }
)


def _file_imports_playwright(path: Path, cache: dict[Path, bool]) -> bool:
    hit = cache.get(path)
    if hit is None:
        try:
            text = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            hit = False
        else:
            hit = bool(_PLAYWRIGHT_IMPORT_RE.search(text))
        cache[path] = hit
    return hit


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    """Auto-tag UI/E2E/live-process/Playwright/FFmpeg tests for fast local filtering."""
    pw_cache: dict[Path, bool] = {}
    for item in items:
        path = Path(item.path)
        name = path.name
        fixtures = set(getattr(item, "fixturenames", ()))
        is_pw = (
            name.endswith("_ui.py")
            or bool(fixtures & _PLAYWRIGHT_FIXTURES)
            or _file_imports_playwright(path, pw_cache)
        )
        if is_pw:
            item.add_marker(pytest.mark.playwright)
            item.add_marker(pytest.mark.slow)
        elif name.endswith(("_e2e.py", "_live_process.py")):
            item.add_marker(pytest.mark.slow)
        if name in _FFMPEG_HEAVY_MODULES:
            item.add_marker(pytest.mark.ffmpeg)
            item.add_marker(pytest.mark.slow)


def _force_remove_readonly(func, path, _exc):
    """Windows 下清理 `.git/objects` 等只读文件时先去掉只读位再重试。"""
    try:
        os.chmod(path, stat.S_IWRITE | stat.S_IREAD)
        func(path)
    except OSError:
        pass


def _is_safe_basetemp(base: Path) -> bool:
    """只允许删 pytest 自己建出的临时根；绝不删仓根、盘根、祖先目录或 `.dsh`。"""
    try:
        resolved = base.resolve()
        repo_root = ROOT.resolve()
    except OSError:
        return False
    if resolved == Path(resolved.anchor):
        return False
    if resolved == repo_root or resolved in repo_root.parents:
        return False
    if any(part.lower() == ".dsh" for part in resolved.parts):
        return False
    return base.exists() and not base.is_symlink()


@pytest.hookimpl(trylast=True)
def pytest_sessionfinish(session: pytest.Session, exitstatus: int) -> None:
    """全绿退出时回收本轮 `basetemp`（含显式 `--basetemp`）；失败或设 `WB_KEEP_BASETEMP=1` 时保留排查。"""
    if exitstatus != 0 or os.environ.get("WB_KEEP_BASETEMP") == "1":
        return
    tpf = getattr(session.config, "_tmp_path_factory", None)
    base = getattr(tpf, "_basetemp", None)
    if base is None:
        return
    base_path = Path(base)
    if not _is_safe_basetemp(base_path):
        return
    if sys.version_info >= (3, 12):
        shutil.rmtree(base_path, onexc=lambda f, p, e: _force_remove_readonly(f, p, e))
    else:
        shutil.rmtree(base_path, onerror=_force_remove_readonly)
