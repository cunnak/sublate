"""D5#4 纯净空 HOME 冷启动端到端：单文件 workbench.json + 独立 wb.db/key.bin。

空 HOME/USERPROFILE 夹具中实例化 WorkbenchService()，走完
app.info -> app.bootstrap -> app.onboard -> app.onboard.done -> app.settings.put
初始化闭环后断言：

- ~/.bili-scribe/ 未创建；
- ~/.video-workbench/config.yaml 未创建；
- HOME 下的落盘只有 ~/.video-workbench/{workbench.json, wb.db, key.bin} 这一族
  （允许 SQLite 的 -wal/-shm、open_and_migrate 的 wb.db.bak-* 与 notes-cache/）。

缓存/日志按产品默认落 %APPDATA%/VideoWorkbench；夹具把 APPDATA/LOCALAPPDATA 一起
指到临时根，保证整个验证过程不碰用户真目录。
"""

from __future__ import annotations

import hashlib
import re
from pathlib import Path

import pytest

from video_workbench.config import WorkbenchConfig

REAL_HOME = Path.home()

#: HOME 下允许出现的落盘（相对 fake home 的 POSIX 路径）。
_ALLOWED_PATTERNS = (
    re.compile(r"\.video-workbench/workbench\.json"),
    re.compile(r"\.video-workbench/wb\.db(?:-(?:wal|shm)|(\.bak-[0-9]{8}-[0-9]{6}))?"),
    re.compile(r"\.video-workbench/key\.bin"),
    re.compile(r"\.video-workbench/notes-cache/.+"),
)


def _sha(path: Path) -> str:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return "MISSING"


def _real_home_fingerprint() -> dict[str, str]:
    out: dict[str, str] = {}
    for folder in (".bili-scribe", ".video-workbench"):
        root = REAL_HOME / folder
        out[f"{folder}:exists"] = str(root.exists())
        for name in ("config.yaml", "workbench.json", "wb.db", "key.bin"):
            out[f"{folder}/{name}"] = _sha(root / name)
    return out


def _allowed_home_relative(rel: str) -> bool:
    return any(pattern.fullmatch(rel) for pattern in _ALLOWED_PATTERNS)


@pytest.fixture
def cold_root(tmp_path: Path, monkeypatch):
    """完全空的 HOME/USERPROFILE/APPDATA/LOCALAPPDATA，全部落在 tmp_path 内。"""
    root = tmp_path / "cold"
    root.mkdir()
    home = root / "home"
    home.mkdir()
    appdata = root / "appdata"
    appdata.mkdir()
    localappdata = root / "localappdata"
    localappdata.mkdir()

    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("APPDATA", str(appdata))
    monkeypatch.setenv("LOCALAPPDATA", str(localappdata))
    for name in (
        "WB_LLM_API_KEY",
        "VIDEO_WORKBENCH_CONFIG",
        "APPDATA_WB",
        "VIDEO_WORKBENCH_API_KEY",
        "BILI_SCRIBE_API_KEY",
    ):
        monkeypatch.delenv(name, raising=False)

    real_before = _real_home_fingerprint()
    yield {
        "root": root,
        "home": home,
        "appdata": appdata,
        "localappdata": localappdata,
    }
    assert _real_home_fingerprint() == real_before, "冷启动测试动到了真实用户目录"


def test_clean_cold_start_completes_initialisation_in_single_file_layout(cold_root) -> None:
    """空机器走完初始化闭环后，旧家与 config.yaml 都不存在，三件套独立落盘。"""
    home = cold_root["home"]
    root = cold_root["root"]
    wb_home = home / ".video-workbench"

    from video_workbench.app.service import WorkbenchService

    svc = WorkbenchService()
    try:
        info = svc.dispatch("app.info", {}, "cold-info")
        assert info["ok"] is True
        info_data = info["data"]
        assert info_data["config_path"] == str(wb_home / "workbench.json")
        assert info_data["db_path"] == str(wb_home / "wb.db")
        assert info_data["legacy_import"]["source_dir"] == str(home / ".bili-scribe")
        assert info_data["legacy_import"]["available"] is False
        assert info_data["legacy_import"]["completed"] is False

        boot = svc.dispatch("app.bootstrap", {}, "cold-boot")
        assert boot["ok"] is True
        assert {"info", "settings", "library", "styles", "jobs"} <= set(boot["data"])

        onboard = svc.app_onboard()
        assert onboard["first_run"] is True

        done = svc.dispatch("app.onboard.done", {}, "cold-onboard")
        assert done["ok"] is True
        assert done["data"] == {"onboarded": True, "skipped": False}

        saved = svc.dispatch(
            "app.settings.put",
            {
                "values": {
                    "desktop": {"skin": "system"},
                    "ui": {"skin": "exhibition"},
                    "app": {"language": "en-US"},
                }
            },
            "cold-settings",
        )
        assert saved["ok"] is True
        assert saved["data"]["saved"]["schema_version"] == 1
        assert saved["data"]["saved"]["path"] == str(wb_home / "workbench.json")
    finally:
        svc.close()

    # 重启读回：设置真的落盘了，而不是只在内存里。
    cfg = WorkbenchConfig.load()
    assert cfg.desktop.skin == "system"
    assert cfg.ui.skin == "exhibition"
    assert cfg.app.language == "en-US"
    assert Path(cfg.db_path) == wb_home / "wb.db"
    assert Path(cfg.key_path) == wb_home / "key.bin"
    assert cfg.notes_dir == str(wb_home / "notes-cache")

    # 旧家与旧配置名：一个都不许出现。
    assert not (home / ".bili-scribe").exists()
    assert not (wb_home / "config.yaml").exists()
    assert not [p for p in root.rglob("config.y*ml") if p.is_file()]
    assert not [p for p in root.rglob("*bili-scribe.db*") if p.is_file()]

    # 三件套必须真的存在（key.bin 由首次 onboard 体检的凭据探测创建）。
    assert (wb_home / "workbench.json").is_file()
    assert (wb_home / "wb.db").is_file()
    assert (wb_home / "key.bin").is_file()

    # HOME 下所有落盘必须属于三件套家族。
    files = {p.relative_to(home).as_posix() for p in home.rglob("*") if p.is_file()}
    assert files, "冷启动闭环后 HOME 下没有任何落盘，夹具或产品行为不对"
    offenders = sorted(rel for rel in files if not _allowed_home_relative(rel))
    assert offenders == [], f"HOME 下出现三件套之外的落盘：{offenders}"
    assert sorted(p.name for p in home.iterdir()) == [".video-workbench"]
    subdirs = {p.name for p in wb_home.iterdir() if p.is_dir()}
    assert subdirs <= {"notes-cache"}

    # 临时根里的其它写盘只允许是 %APPDATA%/VideoWorkbench 的缓存/日志。
    outside = [
        p.relative_to(root).as_posix()
        for p in root.rglob("*")
        if p.is_file() and not p.is_relative_to(home)
    ]
    bad_outside = [
        rel
        for rel in outside
        if not (rel.startswith("appdata/VideoWorkbench/") or rel.startswith("localappdata/"))
    ]
    assert bad_outside == [], f"临时根里出现缓存/日志之外的落盘：{bad_outside}"
