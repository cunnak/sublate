"""旧目录一次性只读导入：把 bili-scribe 的历史数据复制进 Workbench 自己的库。

D2.2 Q7=A 的分层复制口径：

- 旧库先复制成私有临时快照，再只读打开复制件，源目录全程零写入（不建 -wal/-shm、不改 mtime）；
- 只复制 12 张 `wb_*` 数据表，跳过 `wb_meta` 与旧工具自有表；
- 目标写入直接走调用方已经打开的连接，在单个事务里完成，不关闭/重开连接；
- 凭据默认不迁移；显式要求时先复制 key.bin，再让 Store 幂等建表，最后复制
  `credential` 行，顺序不能反。
"""

from __future__ import annotations

import os
import shutil
import sqlite3
import tempfile
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

from video_workbench.app.errors import WBError
from video_workbench.config import LegacyImportState, WorkbenchConfig, legacy_home
from video_workbench.infra.db import DB_LOCK

#: 旧目录里的数据库候选，按优先级排列（bili-scribe 官方名优先，早期测试库名兜底）。
DB_CANDIDATES = ("bili-scribe.db", "wb.db")

#: 旧凭据文件名。与 bili-scribe 的 Store 约定一致。
KEY_NAME = "key.bin"

#: SQLite 文件头。校验先看这 16 字节，再走只读 URI 做 integrity_check。
SQLITE_MAGIC = b"SQLite format 3\x00"

#: 目标库的 12 张数据表，顺序即外键安全顺序。`wb_meta` 不在此列。
WB_TABLES = (
    "wb_collection",
    "wb_project",
    "wb_asset",
    "wb_transcript",
    "wb_subtitle",
    "wb_summary",
    "wb_candidate",
    "wb_clip",
    "wb_merge",
    "wb_publish_note",
    "wb_style",
    "wb_job",
)

#: 旧工具自有表；只用于测试/排障时提醒，复制时绝不碰。
LEGACY_ONLY_TABLES = ("task", "publish", "summary_version", "kv")


def _corrupt(source: Path, detail: str) -> WBError:
    """统一的坏库错误：文案面向用户，detail 留给排障与测试。"""
    return WBError("VALIDATION", "旧目录里的数据库无法打开或已损坏", f"{source}: {detail}")


def _state_source_dir(cfg: WorkbenchConfig) -> Path:
    """view 用的源目录：优先用已记录的 source_dir，空则回旧家。"""
    recorded = str(getattr(cfg.legacy_import, "source_dir", "") or "").strip()
    return Path(recorded).expanduser() if recorded else legacy_home()


def _source_dir(path: str | None) -> Path:
    """run 的源目录：显式 path 优先，否则回旧家。"""
    return Path(path).expanduser() if path else legacy_home()


def _db_candidate(source_dir: Path) -> Path | None:
    """按候选顺序找旧库；只认普通文件，目录同名不算。"""
    for name in DB_CANDIDATES:
        candidate = source_dir / name
        if candidate.is_file():
            return candidate
    return None


def locate(path: str | None = None) -> Path:
    """找到要导入的旧库文件；没有就报 NOT_FOUND。"""
    source_dir = _source_dir(path)
    source = _db_candidate(source_dir)
    if source is None:
        raise WBError("NOT_FOUND", "旧目录里没有找到数据库文件", str(source_dir))
    return source


def _make_snapshot_dir() -> Path:
    """建一个当前进程可写的私有临时目录。

    Windows 的默认临时目录 ACL 在受限沙箱里不可写，显式 mode=0o777 才能让
    当前进程写入；POSIX 仍保持 0o700。
    """
    base = Path(tempfile.gettempdir())
    for _ in range(20):
        candidate = base / f"wb-legacy-import-{os.getpid()}-{uuid.uuid4().hex}"
        try:
            candidate.mkdir(mode=0o777 if os.name == "nt" else 0o700)
        except FileExistsError:
            continue
        return candidate
    raise OSError("无法创建旧库快照临时目录")


def _open_source_snapshot(
    source: Path,
) -> tuple[sqlite3.Connection, Path]:
    """把源库及其 -wal/-shm 拷到私有临时目录，再打开复制件。

    SQLite 只要读取 WAL 就会改写源目录的 -shm，因此不能原地打开旧库。
    返回 (connection, tmpdir)，调用方必须在 finally 里 close + rmtree。
    """
    tmpdir = _make_snapshot_dir()
    snapshot = tmpdir / source.name
    try:
        shutil.copy2(source, snapshot)
        for suffix in ("-wal", "-shm"):
            sidecar = source.with_name(source.name + suffix)
            if sidecar.exists():
                shutil.copy2(sidecar, snapshot.with_name(snapshot.name + suffix))
        wal = snapshot.with_name(snapshot.name + "-wal")
        try:
            if wal.exists():
                conn = sqlite3.connect(snapshot.resolve().as_uri() + "?mode=ro", uri=True)
                conn.execute("PRAGMA query_only = ON")
            else:
                conn = sqlite3.connect(
                    snapshot.resolve().as_uri() + "?mode=ro&immutable=1", uri=True
                )
            conn.row_factory = sqlite3.Row
            return conn, tmpdir
        except sqlite3.Error as exc:
            raise _corrupt(source, str(exc)) from exc
    except OSError as exc:
        shutil.rmtree(tmpdir, ignore_errors=True)
        raise _corrupt(source, str(exc)) from exc
    except BaseException:
        shutil.rmtree(tmpdir, ignore_errors=True)
        raise


def _check_source(source: Path, conn: sqlite3.Connection) -> None:
    """在快照复制件上校验文件头与 integrity_check；source 必须来自 _open_source_snapshot。"""
    try:
        with source.open("rb") as handle:
            header = handle.read(len(SQLITE_MAGIC))
    except OSError as exc:
        raise _corrupt(source, str(exc)) from exc
    if header != SQLITE_MAGIC:
        raise _corrupt(source, "文件头不是 SQLite format 3")
    try:
        row = conn.execute("PRAGMA integrity_check").fetchone()
    except sqlite3.Error as exc:
        raise _corrupt(source, str(exc)) from exc
    verdict = str(row[0]) if row else ""
    if verdict.lower() != "ok":
        raise _corrupt(source, f"integrity_check={verdict}")


def validate(path: str | None = None) -> Path:
    """公开的复制前体检：返回源库路径，坏库抛 VALIDATION。"""
    source = locate(path)
    conn, tmpdir = _open_source_snapshot(source)
    try:
        _check_source(tmpdir / source.name, conn)
    finally:
        conn.close()
        shutil.rmtree(tmpdir, ignore_errors=True)
    return source


def _target_project_count(conn: sqlite3.Connection) -> int:
    try:
        row = conn.execute("SELECT COUNT(*) FROM wb_project").fetchone()
    except sqlite3.Error:
        return 0
    return int(row[0]) if row else 0


def _credential_count(conn: sqlite3.Connection) -> int:
    """只读查旧库 credential 行数；无表/坏库一律安全返回 0。"""
    try:
        row = conn.execute("SELECT COUNT(*) FROM credential").fetchone()
    except sqlite3.Error:
        return 0
    return int(row[0]) if row else 0


def view(cfg: WorkbenchConfig, conn: sqlite3.Connection) -> dict[str, Any]:
    """app.info 用的状态视图：恰好 4 个键。"""
    source_dir = _state_source_dir(cfg)
    source = _db_candidate(source_dir)
    completed = bool(cfg.legacy_import.completed)
    target = Path(cfg.db_path).expanduser()

    with DB_LOCK:
        target_projects = _target_project_count(conn)
    available = bool(
        not completed
        and source is not None
        and target_projects == 0
        and source.resolve() != target.resolve()
    )

    has_credential = False
    if source is not None and (source_dir / KEY_NAME).is_file():
        try:
            source_conn, tmpdir = _open_source_snapshot(source)
            try:
                has_credential = _credential_count(source_conn) > 0
            finally:
                source_conn.close()
                shutil.rmtree(tmpdir, ignore_errors=True)
        except (WBError, OSError, sqlite3.Error):
            has_credential = False

    return {
        "available": available,
        "source_dir": str(source_dir),
        "has_credential": has_credential,
        "completed": completed,
    }


def _table_columns(conn: sqlite3.Connection, table: str) -> list[str]:
    try:
        rows = conn.execute(f'PRAGMA table_info("{table}")').fetchall()
    except sqlite3.Error:
        return []
    return [str(row[1]) for row in rows]


def _copy_table(
    source_conn: sqlite3.Connection,
    target_conn: sqlite3.Connection,
    table: str,
    *,
    replace: bool = False,
) -> int:
    """按目标/源列交集 INSERT OR IGNORE（或 OR REPLACE），返回实际写入行数。"""
    source_cols = _table_columns(source_conn, table)
    if not source_cols:
        return 0
    target_cols = _table_columns(target_conn, table)
    if not target_cols:
        return 0
    cols = [name for name in target_cols if name in set(source_cols)]
    if not cols:
        return 0
    col_sql = ", ".join(f'"{name}"' for name in cols)
    placeholders = ", ".join("?" for _ in cols)
    rows = source_conn.execute(f'SELECT {col_sql} FROM "{table}"').fetchall()
    if not rows:
        return 0
    before = target_conn.total_changes
    verb = "INSERT OR REPLACE" if replace else "INSERT OR IGNORE"
    target_conn.executemany(
        f'{verb} INTO "{table}" ({col_sql}) VALUES ({placeholders})',
        [tuple(row) for row in rows],
    )
    return target_conn.total_changes - before


def _copy_tables(
    source_conn: sqlite3.Connection, target_conn: sqlite3.Connection
) -> dict[str, int]:
    """12 张表放在同一个事务里复制；任何失败整批回滚。"""
    if target_conn.in_transaction:
        target_conn.commit()
    target_conn.execute("PRAGMA foreign_keys = OFF")
    imported: dict[str, int] = {}
    try:
        target_conn.execute("BEGIN")
        for table in WB_TABLES:
            imported[table] = _copy_table(source_conn, target_conn, table)
        target_conn.execute("COMMIT")
    except Exception:
        try:
            target_conn.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        raise
    finally:
        target_conn.execute("PRAGMA foreign_keys = ON")
    return imported


def _atomic_copy_file(source: Path, target: Path) -> None:
    """复制到同目录 .tmp 再原子替换；失败时清掉临时文件。"""
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(target.name + ".tmp")
    try:
        shutil.copy2(source, tmp)
        os.replace(tmp, target)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def _copy_credential_key(source_dir: Path, cfg: WorkbenchConfig) -> None:
    """先复制 key，再让 Store 建表。顺序反了 Store 会先生成随机 key。"""
    _atomic_copy_file(source_dir / KEY_NAME, Path(cfg.key_path).expanduser())
    try:
        os.chmod(Path(cfg.key_path).expanduser(), 0o600)
    except OSError:
        pass


def _init_store(cfg: WorkbenchConfig) -> None:
    # 延迟 import：legacy_import 的正常路径不依赖 bili_scribe 包可用。
    from bili_scribe.infra.store import Store

    Store(str(Path(cfg.db_path).expanduser()), str(Path(cfg.key_path).expanduser()))


def _copy_credential_rows(source_conn: sqlite3.Connection, target_conn: sqlite3.Connection) -> int:
    return _copy_table(source_conn, target_conn, "credential", replace=True)


def _now_local_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def run(
    cfg: WorkbenchConfig,
    conn: sqlite3.Connection,
    *,
    include_credential: bool = False,
    source_dir: str | None = None,
) -> dict[str, Any]:
    """把旧目录里的 12 张 wb_* 表复制进当前目标库连接。"""
    source_root = _source_dir(source_dir)
    source = _db_candidate(source_root)
    if source is None:
        raise WBError("NOT_FOUND", "旧目录里没有找到数据库文件", str(source_root))

    source_conn, tmpdir = _open_source_snapshot(source)
    snapshot = tmpdir / source.name
    try:
        # 1+2：先校验快照；坏库在碰目标任何一行之前就结束。
        _check_source(snapshot, source_conn)

        # 3：完成过、目标已有项目、或源就是目标，都拒绝。
        target = Path(cfg.db_path).expanduser()
        if bool(cfg.legacy_import.completed):
            raise WBError("CONFLICT", "旧目录已经导入过，不能重复导入", str(source_root))
        with DB_LOCK:
            if _target_project_count(conn) > 0:
                raise WBError("CONFLICT", "目标数据库已有项目，不能覆盖导入", str(source_root))
        if source.resolve() == target.resolve():
            raise WBError("CONFLICT", "旧目录数据库就是当前数据库，无需导入", str(source_root))

        credential_ready = False
        if include_credential and (source_root / KEY_NAME).is_file():
            credential_ready = _credential_count(source_conn) > 0

        # 凭据迁移的准备工作必须在目标写事务之外完成：Store 自己会开连接并提交。
        if credential_ready:
            _copy_credential_key(source_root, cfg)
            _init_store(cfg)

        imported_tables = _copy_tables(source_conn, conn)

        credential_imported = False
        if credential_ready:
            # Store 已经建好 credential 表；和 12 张表分开事务，避免 DDL 与 WAL 锁交叠。
            if conn.in_transaction:
                conn.commit()
            conn.execute("PRAGMA foreign_keys = OFF")
            try:
                conn.execute("BEGIN")
                _copy_credential_rows(source_conn, conn)
                conn.execute("COMMIT")
            except Exception:
                try:
                    conn.execute("ROLLBACK")
                except sqlite3.Error:
                    pass
                raise
            finally:
                conn.execute("PRAGMA foreign_keys = ON")
            credential_imported = True

        imported_at = _now_local_iso()
        cfg.legacy_import = LegacyImportState(
            completed=True,
            imported_at=imported_at,
            source_dir=str(source_root),
        )
        cfg.save()
        return {
            "imported_tables": imported_tables,
            "credential_imported": credential_imported,
            "source_dir": str(source_root),
        }
    finally:
        source_conn.close()
        shutil.rmtree(tmpdir, ignore_errors=True)
