"""旧「配置搬家提示」RPC 的向后兼容 no-op 契约 + app.info.legacy_import 三态收敛。

D2.1 起 ui.migration_notice 已随旧双文件配置层退场（决策档案 D2 明确移除）。
但旧前端仍会调用 app.migration_notice / app.migration_notice.dismiss：两者必须恒返回
空态，且绝不写配置文件。谁把旧提示做回来，这里的形状断言与文件指纹就会红。

app.info.legacy_import 保留 4 键状态视图（available / source_dir / has_credential /
completed），三态口径：
- 空库 + 旧库存在 + 未导入 => available=True；
- 新库已有项目 => available=False（不重复导入）；
- legacy_import.completed=true => completed=True 且 available=False（不再提示）。
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
from pathlib import Path

import pytest

from video_workbench.app.service import WorkbenchService

LEGACY_KEYS = {"available", "source_dir", "has_credential", "completed"}


def _sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


@pytest.fixture
def empty_legacy_home(tmp_path: Path, monkeypatch) -> Path:
    """空 HOME 里造一个只有合法 SQLite 旧库的 ~/.bili-scribe/。"""
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    for name in ("VIDEO_WORKBENCH_API_KEY", "BILI_SCRIBE_API_KEY"):
        monkeypatch.delenv(name, raising=False)
    legacy = home / ".bili-scribe"
    legacy.mkdir()
    db = legacy / "bili-scribe.db"
    conn = sqlite3.connect(db)
    try:
        conn.execute("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        conn.commit()
    finally:
        conn.close()
    return legacy


def _new_service(cfg_path: Path) -> WorkbenchService:
    return WorkbenchService(config_path=str(cfg_path), picker=None)


# ---------------------------------------------------------------- 1. no-op RPC


def test_migration_notice_rpcs_are_stable_noops_and_never_write_config(
    service, cfg_path: Path
) -> None:
    """两个 RPC 都恒返回 {notice: None, dismissed: ...}，且配置文件零变化。"""
    before_bytes = cfg_path.read_bytes()
    before_sha = _sha(cfg_path)
    before_names = sorted(p.name for p in cfg_path.parent.iterdir())

    read = service.dispatch("app.migration_notice", {}, "notice-read")
    dismiss = service.dispatch("app.migration_notice.dismiss", {}, "notice-dismiss")

    assert read["ok"] is True
    assert read["request_id"] == "notice-read"
    assert read["data"] == {"notice": None, "dismissed": False}
    assert dismiss["ok"] is True
    assert dismiss["request_id"] == "notice-dismiss"
    assert dismiss["data"] == {"notice": None, "dismissed": True}

    # 再调一次仍是同一形状（恒等，不是一次性标记）。
    assert service.dispatch("app.migration_notice", {}, "notice-read-2")["data"] == {
        "notice": None,
        "dismissed": False,
    }

    assert cfg_path.read_bytes() == before_bytes
    assert _sha(cfg_path) == before_sha
    assert sorted(p.name for p in cfg_path.parent.iterdir()) == before_names
    payload = json.loads(before_bytes.decode("utf-8"))
    assert "migration_notice" not in payload
    assert "migration_notice" not in (payload.get("ui") or {})


# ---------------------------------------------------------------- 2. legacy_import 三态


def test_app_info_legacy_import_on_an_empty_library_is_available(
    empty_legacy_home: Path, service
) -> None:
    """空库 + 旧库存在 + 未导入：available=true，且 source_dir 指向旧家。"""
    info = service.app_info()["legacy_import"]

    assert set(info) == LEGACY_KEYS
    assert info == {
        "available": True,
        "source_dir": str(empty_legacy_home),
        "has_credential": False,
        "completed": False,
    }


def test_app_info_legacy_import_on_a_non_empty_library_is_not_available(
    empty_legacy_home: Path, service
) -> None:
    """新库已有项目：available=false（不重复导入），completed 仍为 false。"""
    service.repo.conn.execute(
        "INSERT INTO wb_project (id, title, source_kind, root_dir, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (
            "pj_existing",
            "已有项目",
            "download",
            "root",
            "2026-01-01T00:00:00",
            "2026-01-01T00:00:00",
        ),
    )
    service.repo.conn.commit()

    info = service.app_info()["legacy_import"]

    assert set(info) == LEGACY_KEYS
    assert info["available"] is False
    assert info["completed"] is False
    assert info["source_dir"] == str(empty_legacy_home)


def test_app_info_legacy_import_completed_state_converges(
    empty_legacy_home: Path, service, cfg_path: Path
) -> None:
    """已导入态：completed=true、available=false；写盘后重启仍收敛。"""
    service.cfg.legacy_import.completed = True
    service.cfg.legacy_import.imported_at = "2026-02-03T04:05:06"
    service.cfg.legacy_import.source_dir = str(empty_legacy_home)
    service.cfg.save()

    info = service.app_info()["legacy_import"]
    assert set(info) == LEGACY_KEYS
    assert info["completed"] is True
    assert info["available"] is False
    assert info["source_dir"] == str(empty_legacy_home)

    # 重启（重新 load 配置）不改变这个收敛结论。
    reloaded = WorkbenchService(config_path=str(cfg_path), picker=None)
    try:
        again = reloaded.app_info()["legacy_import"]
    finally:
        reloaded.close()
    assert again["completed"] is True
    assert again["available"] is False
    assert again["source_dir"] == str(empty_legacy_home)
