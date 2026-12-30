"""R2 回归：进程租约隔离、JobManager/EventBus 并发窗口与 SQLite 原子事务。"""

from __future__ import annotations

import importlib
import sqlite3
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from video_workbench.app.events import EventBus
from video_workbench.app.jobs import JobManager
from video_workbench.infra.db import connect, open_and_migrate
from video_workbench.infra.process_lease import current_pid, is_pid_alive
from video_workbench.infra.repo import Repo

DEAD_PID = 0x7FFFFFF0


@pytest.fixture
def repo(tmp_path: Path):
    conn = open_and_migrate(tmp_path / "wb.db")
    r = Repo(conn)
    try:
        yield r
    finally:
        r.close()


def _mk_repo(path: Path) -> Repo:
    return Repo(connect(path))


def test_process_lease_probe_matches_os_state():
    assert is_pid_alive(current_pid()) is True
    assert is_pid_alive(DEAD_PID) is False
    assert is_pid_alive(0) is False


def test_lease_stale_only_for_missing_or_dead_owner():
    from video_workbench.infra.repo_jobs import _lease_stale

    assert _lease_stale(None) is True
    assert _lease_stale(0) is True
    assert _lease_stale(-1) is True
    assert _lease_stale(DEAD_PID) is True
    assert _lease_stale(current_pid()) is False


def test_pid_alive_reports_dead_for_exited_child():
    child = subprocess.Popen([sys.executable, "-c", "pass"])
    child.wait(timeout=15)
    time.sleep(0.05)
    assert is_pid_alive(child.pid) is False


def test_dual_service_and_mcp_skip_recovery_isolate_live_owner_jobs(cfg_path, tmp_path):
    from video_workbench.app.service import WorkbenchService

    live_proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    services = []
    try:
        svc_a = WorkbenchService(config_path=str(cfg_path), picker=None)
        services.append(svc_a)
        repo_a = svc_a.repo
        tmp_root = Path(svc_a.cfg.cache_root) / "tmp"

        repo_a.job_create("j_live", "transcribe.run", None, {}, owner_pid=live_proc.pid)
        repo_a.job_update("j_live", status="running")
        repo_a.job_create("j_dead", "transcribe.run", None, {}, owner_pid=DEAD_PID)
        repo_a.job_update("j_dead", status="running")
        repo_a.job_create("j_zero", "transcribe.run", None, {}, owner_pid=0)
        repo_a.job_update("j_zero", status="running")
        repo_a.job_create("j_null", "transcribe.run", None, {}, owner_pid=0)
        repo_a.conn.execute("UPDATE wb_job SET owner_pid=NULL WHERE id='j_null'")
        repo_a.job_update("j_null", status="running")
        repo_a.job_create("j_self", "transcribe.run", None, {})
        repo_a.job_update("j_self", status="running")
        live_merge = repo_a.merge_create(items=[], mode="fast", owner_pid=live_proc.pid)
        dead_merge = repo_a.merge_create(items=[], mode="fast", owner_pid=DEAD_PID)

        for name in ("j_live", "j_dead", "j_zero", "j_null", "j_self", "orphan_tmp"):
            d = tmp_root / name
            d.mkdir(parents=True, exist_ok=True)
            (d / "work.ts").write_bytes(b"partial-media")

        svc_b = WorkbenchService(config_path=str(cfg_path), picker=None)
        services.append(svc_b)
        assert repo_a.job_get("j_live")["status"] == "running"
        assert (tmp_root / "j_live" / "work.ts").is_file()
        assert repo_a.merge_get(live_merge["id"])["status"] == "running"
        assert "j_live" in svc_b.repo.active_live_job_ids()
        assert "j_dead" not in svc_b.repo.active_live_job_ids()
        # 本进程活着的 owner 不是 stale：回收只认 None/<=0/已死进程。
        assert repo_a.job_get("j_self")["status"] == "running"
        assert (tmp_root / "j_self" / "work.ts").is_file()

        for jid in ("j_dead", "j_zero", "j_null"):
            row = repo_a.job_get(jid)
            assert row["status"] == "failed" and row["error_code"] == "INTERRUPTED"
            assert not (tmp_root / jid).exists()
        assert repo_a.merge_get(dead_merge["id"])["status"] == "failed"
        assert not (tmp_root / "orphan_tmp").exists()

        # MCP 路径：既不回收库内中断任务，也不清理临时目录。
        repo_a.job_create("j_live2", "transcribe.run", None, {}, owner_pid=live_proc.pid)
        repo_a.job_update("j_live2", status="running")
        repo_a.job_create("j_dead2", "transcribe.run", None, {}, owner_pid=DEAD_PID)
        repo_a.job_update("j_dead2", status="running")
        (tmp_root / "j_live2").mkdir()
        (tmp_root / "j_live2" / "work.ts").write_bytes(b"keep")
        (tmp_root / "j_dead2").mkdir()

        svc_mcp = WorkbenchService(config_path=str(cfg_path), picker=None, skip_recovery=True)
        services.append(svc_mcp)
        assert repo_a.job_get("j_live")["status"] == "running"
        assert repo_a.job_get("j_live2")["status"] == "running"
        assert repo_a.job_get("j_dead2")["status"] == "running"
        assert (tmp_root / "j_live2" / "work.ts").is_file()
        assert (tmp_root / "j_dead2").is_dir()
    finally:
        for svc in reversed(services):
            svc.close()
        live_proc.terminate()
        live_proc.wait(timeout=10)


def test_mcp_server_lazy_service_passes_skip_recovery(monkeypatch):
    from video_workbench import mcp_server
    from video_workbench.app import service as service_mod

    captured = {}

    class _FakeService:
        def __init__(self, **kwargs):
            captured.update(kwargs)

    monkeypatch.setattr(service_mod, "WorkbenchService", _FakeService)
    server = object.__new__(mcp_server._McpServer)
    server._service = None
    server._config_path = "C:/fixture/workbench.json"
    created = server.service()
    assert isinstance(created, _FakeService)
    assert server._service is created
    assert captured["skip_recovery"] is True


def test_submit_canceled_in_window_never_runs_handler(repo, monkeypatch):
    events = EventBus()
    mgr = JobManager(repo, events, default_limit=1, mark_interrupted=False)
    ran = []
    mgr.register("unit.test", lambda ctx, payload: ran.append(1) or {"ok": True})
    orig_create = repo.job_create

    def create_then_cancel(*args, **kwargs):
        row = orig_create(*args, **kwargs)
        mgr.cancel("job_window")
        return row

    monkeypatch.setattr(repo, "job_create", create_then_cancel)
    try:
        out = mgr.submit("unit.test", None, {}, job_id="job_window")
        assert out["id"] == "job_window"
        row = repo.job_get("job_window")
        assert row["status"] == "canceled"
        assert ran == []
        assert "job_window" not in mgr._threads
        assert not [t for t in threading.enumerate() if t.name.startswith("wb-job-unit.test")]
    finally:
        mgr.shutdown()


def test_late_register_process_is_killed_and_not_tracked(repo, monkeypatch):
    mgr = JobManager(repo, EventBus(), mark_interrupted=False)
    repo.job_create("job_late", "unit.test")
    event = threading.Event()
    event.set()
    mgr._cancel["job_late"] = event

    killed = []
    import video_workbench.core.downloader as dl

    monkeypatch.setattr(dl, "kill_tree", lambda pid: killed.append(pid))
    fake_proc = type("P", (), {"pid": 424242})()
    mgr._register_process("job_late", fake_proc)
    assert killed == [424242]
    assert "job_late" not in mgr._procs

    event2 = threading.Event()
    mgr._cancel["job_closed"] = event2
    mgr._closed = True
    mgr._register_process("job_closed", fake_proc)
    assert killed == [424242, 424242]
    assert "job_closed" not in mgr._procs


def test_cancel_pending_and_job_finish_cannot_be_overwritten(repo):
    received = []
    bus = EventBus(throttle_seconds=30, tick_seconds=5, batch_seconds=60)
    bus.set_sink(lambda name, body: received.append((name, body)))
    mgr = JobManager(repo, bus, mark_interrupted=False)
    repo.job_create("job_ev", "unit.test")
    repo.job_update("job_ev", status="running")
    try:
        bus.emit("job.updated", {"id": "job_ev", "status": "running", "progress": 0.1}, key="job_ev")
        mgr._report("job_ev", 0.8, "asr", job_type="unit.test")
        assert "job.updated:job_ev" in bus._pending
        mgr._finish("job_ev", "succeeded", None, result={"ok": True})
        assert "job.updated:job_ev" not in bus._pending
        assert "job.updated:job_ev" not in bus._last
        assert "job.updated:job_ev" in bus._terminal
        # 终态后迟到的 emit 必须被墓碑拦截，不得重新入队或补发。
        bus.emit("job.updated", {"id": "job_ev", "status": "running", "progress": 0.99}, key="job_ev")
        assert "job.updated:job_ev" not in bus._pending
        bus._flush_due()
        bus.close()
        names = [name for name, _ in received]
        assert names == ["job.updated", "job.finished"], f"滞后 job.updated 覆盖了终态：{received}"
    finally:
        bus.close()


def test_eventbus_last_cache_has_capacity_cap():
    delivered = []
    bus = EventBus(throttle_seconds=0)
    bus.set_sink(lambda name, body: delivered.append(name))
    for i in range(2050):
        bus.emit("custom.evt", {"i": i}, key=str(i))
    assert len(delivered) == 2050
    assert 0 < len(bus._last) <= 2048


def test_transcript_and_subtitle_rollback_on_insert_failure(repo, tmp_path):
    project = repo.project_create(title="p1", root_dir=str(tmp_path))
    pid = project["id"]
    repo.transcript_upsert(
        pid, asset_id=None, language="zh", model="m",
        segments=[{"start_ms": 0, "end_ms": 100, "text": "旧字幕"}],
        srt_path="", status="ready",
    )
    before = repo.transcript_get(pid)
    repo.conn.execute(
        "CREATE TRIGGER fail_tr_insert BEFORE INSERT ON wb_transcript"
        " BEGIN SELECT RAISE(ABORT, 'injected transcript failure'); END"
    )
    try:
        with pytest.raises(sqlite3.IntegrityError):
            repo.transcript_upsert(
                pid, asset_id=None, language="zh", model="m",
                segments=[{"start_ms": 0, "end_ms": 200, "text": "新字幕"}],
                srt_path="", status="ready",
            )
    finally:
        repo.conn.execute("DROP TRIGGER fail_tr_insert")
    after = repo.transcript_get(pid)
    assert after["segments"] == before["segments"]
    assert after["id"] == before["id"]

    repo.subtitle_upsert(
        pid, kind="original", language="zh", segments=[{"start_ms": 0, "end_ms": 100, "text": "旧"}]
    )
    sub_before = repo.subtitle_get(pid, kind="original", language="zh")
    repo.conn.execute(
        "CREATE TRIGGER fail_sub_insert BEFORE INSERT ON wb_subtitle"
        " BEGIN SELECT RAISE(ABORT, 'injected subtitle failure'); END"
    )
    try:
        with pytest.raises(sqlite3.IntegrityError):
            repo.subtitle_upsert(
                pid, kind="original", language="zh", segments=[{"start_ms": 0, "end_ms": 200, "text": "新"}]
            )
    finally:
        repo.conn.execute("DROP TRIGGER fail_sub_insert")
    sub_after = repo.subtitle_get(pid, kind="original", language="zh")
    assert sub_after["segments"] == sub_before["segments"]


def test_concurrent_summary_inserts_produce_strictly_increasing_versions(tmp_path):
    db_path = tmp_path / "concurrent.db"
    conn = open_and_migrate(db_path)
    main_repo = Repo(conn)
    project = main_repo.project_create(title="p", root_dir=str(tmp_path))
    pid = project["id"]
    per_thread = 6
    threads = 8
    errors = []

    def worker(tid: int):
        local_conn = connect(db_path)
        r = Repo(local_conn)
        try:
            out = []
            for i in range(per_thread):
                try:
                    row = r.summary_insert(
                        project_id=pid, role="standard",
                        content={"text": f"{tid}-{i}"}, content_md=f"{tid}-{i}"
                    )
                    out.append(int(row["version"]))
                except Exception as exc:  # noqa: BLE001
                    errors.append(exc)
            return out
        finally:
            r.close()

    with ThreadPoolExecutor(max_workers=threads) as pool:
        batches = list(pool.map(worker, range(threads)))
    assert errors == []
    versions = [v for batch in batches for v in batch]
    total = per_thread * threads
    assert sorted(versions) == list(range(1, total + 1))
    assert main_repo.summary_current(pid, "video")["version"] == total
    main_repo.close()


def test_desktop_imports_cleanly_when_webview_is_none(monkeypatch):
    from video_workbench import desktop

    monkeypatch.setitem(sys.modules, "webview", None)
    try:
        reloaded = importlib.reload(desktop)
        assert reloaded.webview is None
        with pytest.raises(ModuleNotFoundError, match="pywebview is required"):
            reloaded._require_webview()
    finally:
        monkeypatch.undo()
        importlib.reload(desktop)

