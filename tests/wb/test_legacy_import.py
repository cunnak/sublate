"""D2.2 Q7=A 的旧目录导入判据：12 表分层复制、凭据顺序与 4/3 键契约。"""

from __future__ import annotations

import hashlib
import json
import sqlite3
from pathlib import Path

import pytest
from cryptography.fernet import Fernet

from bili_scribe.infra.store import Store
from video_workbench.app.errors import WBError
from video_workbench.config import WorkbenchConfig
from video_workbench.core import legacy_import
from video_workbench.infra.db import open_and_migrate, schema_version

#: app.info.legacy_import 的槽位：恰好 4 个键。
INFO_KEYS = {"available", "source_dir", "has_credential", "completed"}

#: app.legacy_import.run 的返回槽位：恰好 3 个键。
RESULT_KEYS = {"imported_tables", "credential_imported", "source_dir"}

#: 旧库里的 12 张 wb_* 表；顺序与 legacy_import.WB_TABLES 一致。
WB_TABLES = legacy_import.WB_TABLES

COOKIE_VALUE = "legacy-cookie-value"


@pytest.fixture(autouse=True)
def fake_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """把 HOME / USERPROFILE 指到临时目录，不让 view() 读真用户家。"""
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    for name in (
        "WB_LLM_API_KEY",
        "VIDEO_WORKBENCH_CONFIG",
        "VIDEO_WORKBENCH_API_KEY",
        "BILI_SCRIBE_API_KEY",
    ):
        monkeypatch.delenv(name, raising=False)
    return home


def _make_cfg(tmp_path: Path) -> WorkbenchConfig:
    cfg = WorkbenchConfig.load(str(tmp_path / "config" / "workbench.json"))
    cfg.storage.db_path = str(tmp_path / "data" / "wb.db")
    cfg.storage.key_path = str(tmp_path / "data" / "key.bin")
    return cfg


@pytest.fixture
def target(tmp_path: Path):
    """独立的真实目标库连接；测试自己负责它在 run 期间一直打开。"""
    cfg = _make_cfg(tmp_path)
    conn = open_and_migrate(cfg.db_path)
    try:
        yield cfg, conn
    finally:
        conn.close()


def _insert_legacy_rows(path: Path, *, credential: bool, preserve_wal: bool = False) -> None:
    """造一份带完整 12 表与旧工具表的旧库；真实 SQLite，不用假字节。"""
    schema_conn = open_and_migrate(path)
    schema_conn.close()
    key = path.with_name("key.bin")
    if not key.exists():
        key.write_bytes(Fernet.generate_key())

    conn = sqlite3.connect(path)
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS credential (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                payload BLOB NOT NULL,
                encrypted INTEGER NOT NULL DEFAULT 1,
                mid TEXT,
                uname TEXT,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS task (
                id TEXT PRIMARY KEY, raw_input TEXT, status TEXT,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS publish (
                id INTEGER PRIMARY KEY AUTOINCREMENT, bvid TEXT NOT NULL,
                status TEXT NOT NULL, created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS summary_version (
                id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
                version_no INTEGER NOT NULL, source TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            """
        )
        if credential:
            payload = Fernet(key.read_bytes().strip()).encrypt(
                json.dumps(
                    {"SESSDATA": COOKIE_VALUE, "bili_jct": "legacy-csrf"},
                    ensure_ascii=False,
                ).encode("utf-8")
            )
            conn.execute(
                "INSERT INTO credential (id, payload, encrypted, mid, uname, updated_at) "
                "VALUES (1, ?, 1, '4242', '旧用户', '2024-01-02T00:00:00')",
                (payload,),
            )
        conn.execute(
            "INSERT INTO wb_collection (id, title, kind, root_dir, created_at) "
            "VALUES ('col_legacy', '旧合集', 'custom', 'legacy-root', '2024-01-01T00:00:00')"
        )
        conn.execute(
            "INSERT INTO wb_project "
            "(id, title, source_kind, collection_id, root_dir, created_at, updated_at) "
            "VALUES ('pj_legacy', '旧项目标题', 'download', 'col_legacy', "
            "'legacy-root/pj', '2024-01-02T00:00:00', '2024-01-03T00:00:00')"
        )
        conn.execute(
            "INSERT INTO wb_asset (id, project_id, kind, path, status, created_at) "
            "VALUES ('as_legacy', 'pj_legacy', 'video', 'legacy-root/pj/video.mp4', "
            "'ready', '2024-01-02T00:00:00')"
        )
        conn.execute(
            "INSERT INTO wb_transcript "
            "(id, project_id, segments_json, status, created_at) "
            "VALUES ('tr_legacy', 'pj_legacy', '[]', 'ready', '2024-01-02T00:00:00')"
        )
        conn.execute(
            "INSERT INTO wb_subtitle "
            "(id, project_id, kind, format, status, updated_at) "
            "VALUES ('sb_legacy', 'pj_legacy', 'source', 'srt', 'ready', "
            "'2024-01-02T00:00:00')"
        )
        conn.execute(
            "INSERT INTO wb_summary "
            "(id, project_id, scope, role, version, content_md, status, created_at) "
            "VALUES ('sm_legacy', 'pj_legacy', 'project', 'wengao', 1, "
            "'这是旧总结正文', 'ready', '2024-01-02T00:00:00')"
        )
        conn.execute(
            "INSERT INTO wb_candidate "
            "(id, project_id, kind, start_ms, end_ms, source, created_at) "
            "VALUES ('cd_legacy', 'pj_legacy', 'highlight', 1000, 5000, 'rule', "
            "'2024-01-02T00:00:00')"
        )
        conn.execute(
            "INSERT INTO wb_clip "
            "(id, project_id, start_ms, end_ms, aspect, subtitle_mode, status, created_at) "
            "VALUES ('cl_legacy', 'pj_legacy', 1000, 5000, '16x9', 'none', 'draft', "
            "'2024-01-02T00:00:00')"
        )
        conn.execute(
            "INSERT INTO wb_merge (id, items_json, mode, status, created_at) "
            "VALUES ('mg_legacy', '[]', 'quick', 'succeeded', '2024-01-02T00:00:00')"
        )
        conn.execute(
            "INSERT INTO wb_publish_note "
            "(id, project_id, bvid, title, content, status, created_at) "
            "VALUES ('pn_legacy', 'pj_legacy', 'BV1legacy001', '旧笔记', '旧正文', "
            "'draft', '2024-01-02T00:00:00')"
        )
        conn.execute(
            "INSERT INTO wb_style (id, name, mode, config_json, builtin, created_at) "
            "VALUES ('st_legacy', '旧样式', 'ass', '{}', 0, '2024-01-02T00:00:00')"
        )
        conn.execute(
            "INSERT INTO wb_job (id, project_id, type, status, created_at) "
            "VALUES ('jb_legacy', 'pj_legacy', 'summary.run', 'succeeded', "
            "'2024-01-02T00:00:00')"
        )
        conn.execute(
            "INSERT INTO task (id, raw_input, status, created_at, updated_at) "
            "VALUES ('task_legacy', '旧任务', 'done', '2024-01-02T00:00:00', "
            "'2024-01-02T00:00:00')"
        )
        conn.execute(
            "INSERT INTO publish (bvid, status, created_at) "
            "VALUES ('BV1legacy001', 'done', '2024-01-02T00:00:00')"
        )
        conn.execute(
            "INSERT INTO summary_version (task_id, version_no, source, created_at) "
            "VALUES ('task_legacy', 1, 'initial', '2024-01-02T00:00:00')"
        )
        conn.execute("INSERT INTO kv (key, value) VALUES ('legacy_marker', 'yes')")
        conn.commit()
    finally:
        conn.close()

    if not preserve_wal:
        # 普通夹具收尾把 WAL 合回主库并切回 DELETE，确保 run 前没有 -wal/-shm 噪声。
        clean = sqlite3.connect(path)
        try:
            clean.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            clean.execute("PRAGMA journal_mode=DELETE")
        finally:
            clean.close()


def _make_legacy(root: Path, *, credential: bool = True, with_key: bool = True) -> Path:
    root.mkdir(parents=True)
    db = root / "bili-scribe.db"
    _insert_legacy_rows(db, credential=credential)
    if not with_key:
        (root / "key.bin").unlink(missing_ok=True)
    return root


def _make_corrupt_legacy(root: Path) -> Path:
    """损坏旧库 + key.bin：专门验证 view 不把 WBError 漏出去。"""
    root.mkdir(parents=True)
    (root / "bili-scribe.db").write_bytes(b"not sqlite")
    (root / "key.bin").write_bytes(b"fake-key")
    return root


def _make_wal_legacy(root: Path) -> tuple[Path, sqlite3.Connection]:
    """真实 WAL 夹具：不 checkpoint/切 DELETE，保持连接留下 -wal/-shm。"""
    root.mkdir(parents=True)
    db = root / "bili-scribe.db"
    _insert_legacy_rows(db, credential=True, preserve_wal=True)
    probe = sqlite3.connect(db)
    probe.execute("PRAGMA journal_mode=WAL")
    probe.execute("INSERT INTO kv (key, value) VALUES ('wal_marker', 'yes')")
    probe.commit()
    return root, probe


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _tree_snapshot(root: Path) -> dict[str, tuple[int, str, int]]:
    snapshot: dict[str, tuple[int, str, int]] = {}
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        stat = path.stat()
        snapshot[path.relative_to(root).as_posix()] = (
            stat.st_size,
            _sha256(path),
            stat.st_mtime_ns,
        )
    return snapshot


def _count(conn: sqlite3.Connection, table: str) -> int:
    try:
        row = conn.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()
    except sqlite3.OperationalError:
        return 0
    return int(row[0]) if row else 0


# ---------------------------------------------------------------- 1. 12 表分层复制


def test_run_copies_only_the_twelve_wb_tables_and_keeps_ids(target) -> None:
    cfg, conn = target
    legacy = _make_legacy(Path(cfg.db_path).parent.parent / "legacy")
    before_version = schema_version(conn)
    before_tree = _tree_snapshot(legacy)

    result = legacy_import.run(cfg, conn, source_dir=str(legacy))

    assert set(result) == RESULT_KEYS
    assert set(result["imported_tables"]) == set(WB_TABLES)
    assert result["credential_imported"] is False
    assert result["source_dir"] == str(legacy)
    expected = {table: 1 for table in WB_TABLES}
    assert result["imported_tables"] == expected

    project = conn.execute(
        "SELECT title, collection_id, root_dir FROM wb_project WHERE id = 'pj_legacy'"
    ).fetchone()
    assert project is not None
    assert tuple(project) == ("旧项目标题", "col_legacy", "legacy-root/pj")
    summary = conn.execute(
        "SELECT content_md, version FROM wb_summary WHERE id = 'sm_legacy'"
    ).fetchone()
    assert summary is not None and tuple(summary) == ("这是旧总结正文", 1)
    clip = conn.execute("SELECT project_id FROM wb_clip WHERE id = 'cl_legacy'").fetchone()
    assert clip is not None and clip[0] == "pj_legacy"

    # 旧工具表绝不搬进 Workbench 的目标库；wb_meta 保留目标自己的版本。
    for old_table in legacy_import.LEGACY_ONLY_TABLES:
        assert _count(conn, old_table) == 0, old_table
    assert schema_version(conn) == before_version
    assert cfg.legacy_import.completed is True
    assert cfg.legacy_import.source_dir == str(legacy)
    assert _tree_snapshot(legacy) == before_tree


# ---------------------------------------------------------------- 2. include_credential=False


def test_default_does_not_copy_credential_or_key(target) -> None:
    cfg, conn = target
    legacy = _make_legacy(Path(cfg.db_path).parent.parent / "legacy", credential=True)

    result = legacy_import.run(cfg, conn, source_dir=str(legacy))

    assert result["credential_imported"] is False
    assert _count(conn, "credential") == 0
    assert not Path(cfg.key_path).exists()


# ---------------------------------------------------------------- 3. include_credential=True


def test_include_credential_copies_key_then_store_can_decrypt(target) -> None:
    cfg, conn = target
    legacy = _make_legacy(Path(cfg.db_path).parent.parent / "legacy", credential=True)

    result = legacy_import.run(cfg, conn, source_dir=str(legacy), include_credential=True)

    assert result["credential_imported"] is True
    assert Path(cfg.key_path).read_bytes() == (legacy / "key.bin").read_bytes()
    assert _count(conn, "credential") == 1
    credential = Store(cfg.db_path, cfg.key_path).get_credential()
    assert credential is not None
    assert credential["cookies"]["SESSDATA"] == COOKIE_VALUE
    assert credential["mid"] == "4242"
    assert credential["uname"] == "旧用户"


# ---------------------------------------------------------------- 4. 三错误码 + 连接可用


def test_missing_source_is_not_found_and_target_is_still_usable(target) -> None:
    cfg, conn = target
    empty = Path(cfg.db_path).parent.parent / "empty"
    empty.mkdir(parents=True)

    with pytest.raises(WBError) as caught:
        legacy_import.run(cfg, conn, source_dir=str(empty))

    assert caught.value.code == "NOT_FOUND"
    assert conn.execute("SELECT 1").fetchone()[0] == 1
    assert cfg.legacy_import.completed is False


def test_corrupted_source_is_validation_and_connection_survives(target) -> None:
    cfg, conn = target
    legacy = Path(cfg.db_path).parent.parent / "bad"
    legacy.mkdir(parents=True)
    (legacy / "bili-scribe.db").write_bytes(b"not sqlite")

    with pytest.raises(WBError) as caught:
        legacy_import.run(cfg, conn, source_dir=str(legacy))

    assert caught.value.code == "VALIDATION"
    assert conn.execute("SELECT 1").fetchone()[0] == 1
    assert cfg.legacy_import.completed is False


def test_target_with_a_project_is_conflict_and_view_is_unavailable(target) -> None:
    cfg, conn = target
    legacy = _make_legacy(Path(cfg.db_path).parent.parent / "legacy")
    conn.execute(
        "INSERT INTO wb_project "
        "(id, title, source_kind, root_dir, created_at, updated_at) "
        "VALUES ('pj_existing', '已有项目', 'local', 'root', '2024-01-01', '2024-01-01')"
    )
    conn.commit()

    assert legacy_import.view(cfg, conn)["available"] is False
    with pytest.raises(WBError) as caught:
        legacy_import.run(cfg, conn, source_dir=str(legacy))
    assert caught.value.code == "CONFLICT"
    assert conn.execute("SELECT COUNT(*) FROM wb_project").fetchone()[0] == 1


def test_completed_state_is_conflict(target) -> None:
    cfg, conn = target
    legacy = _make_legacy(Path(cfg.db_path).parent.parent / "legacy")
    cfg.legacy_import.completed = True

    assert legacy_import.view(cfg, conn)["available"] is False
    with pytest.raises(WBError) as caught:
        legacy_import.run(cfg, conn, source_dir=str(legacy))
    assert caught.value.code == "CONFLICT"


def test_source_equals_target_is_conflict(tmp_path: Path) -> None:
    cfg = _make_cfg(tmp_path)
    legacy = _make_legacy(tmp_path / "legacy")
    cfg.storage.db_path = str(legacy / "bili-scribe.db")
    conn = open_and_migrate(cfg.db_path)
    try:
        assert legacy_import.view(cfg, conn)["available"] is False
        with pytest.raises(WBError) as caught:
            legacy_import.run(cfg, conn, source_dir=str(legacy))
        assert caught.value.code == "CONFLICT"
        assert conn.execute("SELECT 1").fetchone()[0] == 1
    finally:
        conn.close()


# ---------------------------------------------------------------- 5. 旧目录零变更


def test_run_leaves_the_whole_legacy_tree_byte_identical(target) -> None:
    cfg, conn = target
    legacy = _make_legacy(Path(cfg.db_path).parent.parent / "legacy")
    before = _tree_snapshot(legacy)
    before_dir_mtime = legacy.stat().st_mtime_ns

    legacy_import.run(cfg, conn, source_dir=str(legacy), include_credential=True)

    after = _tree_snapshot(legacy)
    assert after == before
    assert legacy.stat().st_mtime_ns == before_dir_mtime
    assert not any(name.endswith(("-wal", "-shm")) for name in after)


def test_wal_source_is_snapshotted_for_view_app_info_and_run(service) -> None:
    """真实 WAL 旧库：view/app.info/run 都不得在原目录留下任何写入。"""
    legacy, probe = _make_wal_legacy(Path.home() / ".bili-scribe")
    try:
        assert (legacy / "bili-scribe.db-wal").exists()
        assert (legacy / "bili-scribe.db-shm").exists()
        before = _tree_snapshot(legacy)
        before_dir_mtime = legacy.stat().st_mtime_ns

        state = legacy_import.view(service.cfg, service.repo.conn)
        assert state["has_credential"] is True
        info = service.dispatch("app.info")
        assert info["ok"] is True, info
        assert info["data"]["legacy_import"]["has_credential"] is True
        assert _tree_snapshot(legacy) == before

        response = service.dispatch("app.legacy_import.run", {"include_credential": True})
        assert response["ok"] is True, response
        assert response["data"]["credential_imported"] is True
        assert _tree_snapshot(legacy) == before
        assert legacy.stat().st_mtime_ns == before_dir_mtime
    finally:
        probe.close()


# ---------------------------------------------------------------- 6. view 4 键


def test_view_has_exactly_four_keys_and_probes_credential(target) -> None:
    cfg, conn = target
    legacy = _make_legacy(Path.home() / ".bili-scribe", credential=True)

    state = legacy_import.view(cfg, conn)

    assert set(state) == INFO_KEYS
    assert state["available"] is True
    assert state["completed"] is False
    assert state["source_dir"] == str(legacy)
    assert state["has_credential"] is True


def test_view_without_credential_or_key_returns_safe_false(target) -> None:
    cfg, conn = target
    _make_legacy(Path.home() / ".bili-scribe", credential=False, with_key=False)

    state = legacy_import.view(cfg, conn)

    assert set(state) == INFO_KEYS
    assert state["has_credential"] is False


def test_view_and_app_info_survive_corrupt_legacy_with_key(service) -> None:
    """损坏旧库 + key.bin 时，view 不能把内部 WBError 漏成 app.info 崩溃。"""
    _make_corrupt_legacy(Path.home() / ".bili-scribe")

    state = legacy_import.view(service.cfg, service.repo.conn)
    assert set(state) == INFO_KEYS
    assert state["has_credential"] is False

    info = service.dispatch("app.info")
    assert info["ok"] is True, info
    assert info["data"]["legacy_import"]["has_credential"] is False


def test_include_credential_replaces_preexisting_target_credential(target) -> None:
    """目标已有 credential(id=1) 时，旧库凭据必须覆盖旧密文而不是被 IGNORE。"""
    cfg, conn = target
    legacy = _make_legacy(Path(cfg.db_path).parent.parent / "legacy", credential=True)
    Store(cfg.db_path, cfg.key_path).save_credential(
        {"SESSDATA": "stale-target-cookie"}, mid="stale", uname="旧目标"
    )

    result = legacy_import.run(cfg, conn, source_dir=str(legacy), include_credential=True)

    assert result["credential_imported"] is True
    credential = Store(cfg.db_path, cfg.key_path).get_credential()
    assert credential is not None
    assert credential["cookies"]["SESSDATA"] == COOKIE_VALUE
    assert credential["mid"] == "4242"
    assert credential["uname"] == "旧用户"


# ---------------------------------------------------------------- 7. RPC 端到端


def test_rpc_end_to_end_returns_three_keys_and_rebuilds_login_chain(service) -> None:
    home = Path.home()
    legacy = _make_legacy(home / ".bili-scribe", credential=True)
    original_conn = service.repo.conn
    old_gateway = service._gateway
    old_resolver = service._resolver

    response = service.dispatch("app.legacy_import.run", {"include_credential": True})

    assert response["ok"] is True, response
    data = response["data"]
    assert set(data) == RESULT_KEYS
    assert set(data["imported_tables"]) == set(WB_TABLES)
    assert data["credential_imported"] is True
    assert data["source_dir"] == str(legacy)

    # 不关连接、不换连接：handler 前后必须是同一个对象。
    assert service.repo.conn is original_conn
    assert service.conn is original_conn
    assert service.repo.closed is False
    assert service._gateway is not old_gateway
    assert service._resolver is not old_resolver
    assert service._resolver.gw is service._gateway

    info = service.dispatch("app.info")
    assert info["ok"] is True, info
    state = info["data"]["legacy_import"]
    assert set(state) == INFO_KEYS
    assert state["completed"] is True
    assert state["available"] is False
    assert state["has_credential"] is True
    assert state["source_dir"] == str(legacy)
    jobs = service.repo.job_list(limit=10)
    assert [job["id"] for job in jobs] == ["jb_legacy"]


def test_invalid_include_credential_param_is_validation_not_raw_pydantic(service) -> None:
    """路由器要用 LegacyImportRunParams 校验，非法入参必须是 WBError(VALIDATION)。"""
    response = service.dispatch("app.legacy_import.run", {"include_credential": "not-a-bool"})

    assert response["ok"] is False, response
    assert response["error"]["code"] == "VALIDATION"
    assert "参数不合法" in response["error"]["message"]


def test_service_recovers_after_a_corrupted_source_without_touching_the_connection(service) -> None:
    legacy = Path.home() / ".bili-scribe"
    legacy.mkdir()
    (legacy / "bili-scribe.db").write_bytes(b"not sqlite")
    original_conn = service.repo.conn

    response = service.dispatch("app.legacy_import.run", {})

    assert response["ok"] is False, response
    assert response["error"]["code"] == "VALIDATION"
    assert service.repo.conn is original_conn
    assert service.repo.closed is False
    assert service.repo.job_list(limit=1) == []
    info = service.dispatch("app.info")
    assert info["ok"] is True
    assert info["data"]["legacy_import"]["completed"] is False


# ---------------------------------------------------------------- 8. 空 HOME 不建旧家


def test_view_on_an_empty_home_does_not_create_the_legacy_directory(target) -> None:
    cfg, conn = target
    home = Path.home()
    assert not (home / ".bili-scribe").exists()

    state = legacy_import.view(cfg, conn)

    assert set(state) == INFO_KEYS
    assert state["available"] is False
    assert not (home / ".bili-scribe").exists()
    assert not (home / ".bili-scribe" / "config.yaml").exists()
