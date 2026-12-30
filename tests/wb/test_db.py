"""数据库与仓储的验收（P0-03）。

重点不是"表建出来了"，而是三件会在真实使用中咬人的事：

* 迁移是**幂等**的——每次启动都会跑一遍，第二遍不能把内置样式插成两份。
* 上次进程被杀时留下的 ``running`` 任务必须被改成失败，否则界面上永远转圈。
* 查询能按 bvid 找回同一条目录，这是"素材库不重复下载"的地基。
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

from video_workbench.infra import db as wbdb
from video_workbench.infra.repo import Repo


def _tables(conn: sqlite3.Connection) -> set[str]:
    rows = conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    return {row[0] for row in rows}


def test_migrate_creates_schema_and_styles(tmp_path: Path):
    conn = wbdb.open_and_migrate(tmp_path / "wb.sqlite")
    try:
        names = _tables(conn)
        assert {"wb_project", "wb_job", "wb_style"} <= names
        assert wbdb.schema_version(conn) == wbdb.SCHEMA_VERSION

        repo = Repo(conn)
        styles = repo.style_list()
        # default（描边）+ rounded-default（圆角条）+ 4 套横竖成对切片预设（共 10 套）。
        # 列表按 builtin DESC, name 排，所以别断言顺序。
        expected = {
            "default",
            "rounded-default",
            "clip-clean-16x9",
            "clip-clean-9x16",
            "clip-punch-16x9",
            "clip-punch-9x16",
            "clip-card-16x9",
            "clip-card-9x16",
            "clip-minimal-16x9",
            "clip-minimal-9x16",
        }
        assert {row["id"] for row in styles} == expected
        assert all(row["builtin"] for row in styles)
        # 内置样式已经迁到嵌套结构（primary/secondary）；还停在平铺字段说明
        # 「样式页看到 48、导出得到 54」那个坑又回来了
        assert styles[0]["config"]["primary"]["size"] >= 12
    finally:
        conn.close()


def test_migrate_is_idempotent(tmp_path: Path):
    path = tmp_path / "wb.sqlite"
    conn = wbdb.open_and_migrate(path)
    first = len(Repo(conn).style_list())
    wbdb.migrate(conn, path)
    wbdb.migrate(conn, path)
    assert len(Repo(conn).style_list()) == first
    conn.close()


def test_project_roundtrip_and_bvid_lookup(tmp_path: Path):
    conn = wbdb.open_and_migrate(tmp_path / "wb.sqlite")
    repo = Repo(conn)
    try:
        made = repo.project_create(
            title="某期视频", bvid="BV1xx411c7mD", root_dir=str(tmp_path / "p1")
        )
        assert made["id"].startswith("pj")
        assert made["stage"] == "new" and made["status"] == "idle"

        got = repo.project_get(made["id"])
        assert got and got["title"] == "某期视频"

        found = repo.project_find_by_bvid("BV1xx411c7mD")
        assert found and found["id"] == made["id"]

        # 第二个项目不干扰计数
        repo.project_create(title="另一个", bvid="BV1yy411c7mE", root_dir=str(tmp_path / "p2"))
        assert repo.project_count() == 2
        assert repo.project_count("某期") == 1
        assert len(repo.project_list(limit=1)) == 1
        assert len(repo.project_list(limit=10, offset=1)) == 1

        repo.project_update(made["id"], stage="transcribed", status="done")
        assert repo.project_get(made["id"])["stage"] == "transcribed"
    finally:
        conn.close()


def test_interrupted_jobs_become_failed(tmp_path: Path):
    """进程被强杀后重启：上次的 running 任务不能永远停在 running。"""
    conn = wbdb.open_and_migrate(tmp_path / "wb.sqlite")
    repo = Repo(conn)
    try:
        # 租约语义：只有 owner 已死的任务才由新进程回收（本进程活着的任务不算）。
        job = repo.job_create("job_x1", "dev.demo", None, {"seconds": 1}, owner_pid=0x7FFFFFF0)
        assert job["status"] == "queued"
        repo.job_update("job_x1", status="running")

        changed = repo.job_mark_interrupted()
        assert changed == 1

        after = repo.job_get("job_x1")
        assert after["status"] == "failed"
        assert (after.get("error_code") or "") != ""
        assert [row["id"] for row in repo.job_list(statuses=["failed"])] == ["job_x1"]
    finally:
        conn.close()


def test_the_connection_waits_long_enough_for_another_writer(tmp_path: Path):
    """``busy_timeout`` 是"多人共用一份库"的第一条依赖，必须在**真实 connect()** 上量。

    为什么盯它：桌面上至少有三个写者（主窗口、后台任务线程、打包出来的 sidecar），
    各开各的连接。等待窗口一旦被调回 0/几百毫秒，一次正常提交撞上另一个写者就直接把
    ``database is locked`` 抛到用户面前，而他什么都没做错。

    这条锁的是**策略**（窗口不小于 5 秒），不是某一行 PRAGMA 的存在：
    ``sqlite3.connect(timeout=5.0)`` 自己也会把 busy_timeout 设成 5000，
    所以把 ``PRAGMA busy_timeout`` 那行删掉这里仍然绿。真正的行为牙在
    ``_DB_TIMEOUT_S`` 上——把它调小，这条与下面那条一起红。
    """
    conn = wbdb.connect(tmp_path / "wb.sqlite")
    try:
        busy = conn.execute("PRAGMA busy_timeout").fetchone()[0]
    finally:
        conn.close()
    assert busy >= 5000, f"busy_timeout 只有 {busy}ms：并发写者一撞就抛 database is locked"
    assert busy == int(wbdb._DB_TIMEOUT_S * 1000), (
        f"busy_timeout={busy} 与 _DB_TIMEOUT_S={wbdb._DB_TIMEOUT_S} 不同源："
        "Python 层与 sqlite 内部会各用一套超时，日志里两种超时混着出现"
    )


def test_the_connection_keeps_wal_on(tmp_path: Path):
    """``journal_mode=wal`` 是第二条依赖，而且这一条**有真牙**。

    少了 WAL，写事务期间读会被挡在门外：进度条卡住不动、列表刷新不了，
    而单测串行跑的时候一点都看不出来。

    为什么这条能红而上面那条不能：SQLite 的默认 journal 模式是 ``delete``，
    不是 wal。所以这里先量一次**同一路径上裸 connect 的默认值**当对照物，
    再量产品连接——两半一起断，才能证明"是 ``connect()`` 把它变成 wal 的"，
    而不是"这台机器上 sqlite 本来就是 wal"。
    """
    db_path = tmp_path / "wb.sqlite"
    bare = sqlite3.connect(str(db_path))
    try:
        default_mode = str(bare.execute("PRAGMA journal_mode").fetchone()[0]).lower()
    finally:
        bare.close()
    assert default_mode != "wal", (
        f"裸 connect 已经是 {default_mode}：这条判据在这台机器上失去区分力，换个写法"
    )

    conn = wbdb.connect(db_path)
    try:
        journal = str(conn.execute("PRAGMA journal_mode").fetchone()[0]).lower()
    finally:
        conn.close()
    assert journal == "wal", f"journal_mode 是 {journal}：写事务期间读会被挡住"


def test_job_payload_survives_roundtrip(tmp_path: Path):
    conn = wbdb.open_and_migrate(tmp_path / "wb.sqlite")
    repo = Repo(conn)
    try:
        project = repo.project_create(title="带任务的素材", root_dir=str(tmp_path / "p1"))
        repo.job_create(
            "job_y1", "dev.demo", project["id"], {"seconds": 2, "nested": {"k": [1, 2]}}
        )
        row = repo.job_get("job_y1")
        assert row["payload"] == {"seconds": 2, "nested": {"k": [1, 2]}}
        assert row["project_id"] == project["id"]
        assert row["result"] is None
    finally:
        conn.close()
