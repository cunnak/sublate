"""Wave 2 后端热路径与数据库性能测试（W2-A）。

覆盖四条核心契约：
1. ``waveform`` 默认生产路径按 64KB 流式分块读取并归约峰值：奇数字节切分、短片段
   (<1200 采样)、多块大流 O(1) 内存上限、非零退出码 stderr 提取、超时强杀，以及
   ``_spawn`` 被 monkeypatch 时自动回落旧路径；
2. ``db.migrate()`` 在新库与已有 v9 库（含 ``DROP INDEX`` 后重跑）幂等补齐三条复合索引，
   且 ``SCHEMA_VERSION`` 保持 9；
3. ``repo._loads`` 对空值/``"[]"``/``"{}"`` 跳过 ``json.loads`` 且不共享可变单例；
4. ``JobManager`` 基于 ``Condition`` 的信号量在槽位释放、``cancel()``、``shutdown()`` 时
   < 50ms 立即唤醒（消除旧的 200ms 轮询延迟）。
"""

from __future__ import annotations

import array
import io
import math
import sqlite3
import sys
import threading
import time
import tracemalloc
from pathlib import Path
from typing import Iterator

import pytest

from video_workbench.app.events import EventBus
from video_workbench.app.jobs import JobManager
from video_workbench.core import waveform
from video_workbench.infra import db as wbdb
from video_workbench.infra import repo as repo_mod
from video_workbench.infra.repo import Repo

EXPECTED_W2_INDEXES = {
    "idx_wb_subtitle_project_kind_lang",
    "idx_wb_summary_project_scope",
    "idx_wb_publish_note_project",
}


class _ChunkedPipe:
    """按预设字节序列逐次吐出分块的伪管道，支持关闭与阻塞模拟。"""

    def __init__(self, chunks: Iterator[bytes], *, on_read=None) -> None:
        self._chunks = iter(chunks)
        self._buf = bytearray()
        self._eof = False
        self._closed = False
        self._on_read = on_read

    def read(self, size: int = -1) -> bytes:
        if self._closed:
            return b""
        if self._on_read is not None:
            self._on_read()
        if self._closed:
            return b""
        while (size is None or size < 0 or len(self._buf) < size) and not self._eof:
            try:
                self._buf.extend(next(self._chunks))
            except StopIteration:
                self._eof = True
        if not self._buf:
            return b""
        if size is None or size < 0:
            out = bytes(self._buf)
            self._buf.clear()
            return out
        out = bytes(self._buf[:size])
        del self._buf[:size]
        return out

    def close(self) -> None:
        self._closed = True


class _ExactSplitPipe:
    """每次 read() 严格返回一段预设分块（无视请求长度），用于复现奇数字节截断。"""

    def __init__(self, pieces: list[bytes]) -> None:
        self._pieces = list(pieces)
        self._idx = 0

    def read(self, _size: int = -1) -> bytes:
        if self._idx >= len(self._pieces):
            return b""
        piece = self._pieces[self._idx]
        self._idx += 1
        return piece

    def close(self) -> None:
        self._idx = len(self._pieces)


class _FakeStreamPopen:
    def __init__(
        self,
        stdout_pipe,
        stderr_bytes: bytes = b"",
        *,
        returncode: int = 0,
        hang_event: threading.Event | None = None,
    ) -> None:
        self.stdout = stdout_pipe
        self.stderr = io.BytesIO(stderr_bytes)
        self.returncode: int | None = None if hang_event is not None else returncode
        self._final_rc = returncode
        self._hang = hang_event
        self.killed = False

    def poll(self) -> int | None:
        return self.returncode

    def kill(self) -> None:
        self.killed = True
        self.returncode = -9
        if self._hang is not None:
            self._hang.set()
        self.stdout.close()

    def wait(self, timeout: float | None = None) -> int:
        if self._hang is not None and not self._hang.wait(timeout=timeout):
            raise waveform.subprocess.TimeoutExpired(cmd="ffmpeg", timeout=timeout or 0.0)
        if self.returncode is None:
            self.returncode = self._final_rc
        return self.returncode


# ------------------------------------------------------------------ 1. Waveform 流式归约


def test_streaming_waveform_handles_odd_byte_chunk_splits(monkeypatch: pytest.MonkeyPatch) -> None:
    values = [0, -32768, 32767, -12345, 22222, -1, 1, 16384] * 180
    raw = array.array("h", values).tobytes()
    pieces: list[bytes] = []
    cursor = 0
    for step in (1, 3, 5, 7, 13, 1, 257, 511, 3, 1):
        pieces.append(raw[cursor : cursor + step])
        cursor += step
    pieces.append(raw[cursor:])

    monkeypatch.setattr(
        waveform.subprocess,
        "Popen",
        lambda *_a, **_kw: _FakeStreamPopen(_ExactSplitPipe(pieces)),
    )
    assert waveform._spawn is waveform._DEFAULT_SPAWN
    peaks = waveform.read_peaks("in.wav", ffmpeg_bin="ffmpeg-fake", buckets=64)
    assert peaks == waveform.bucketize(array.array("h", values), buckets=64)


@pytest.mark.parametrize("sample_count", [0, 1, 2, 37, 599, 1199])
def test_streaming_waveform_short_clips_under_1200_samples(
    monkeypatch: pytest.MonkeyPatch, sample_count: int
) -> None:
    values = [(-32768 if i % 5 == 0 else (i * 997) % 32767) for i in range(sample_count)]
    raw = array.array("h", values).tobytes()
    monkeypatch.setattr(
        waveform.subprocess,
        "Popen",
        lambda *_a, **_kw: _FakeStreamPopen(_ExactSplitPipe([raw[:3], raw[3:]])),
    )
    peaks = waveform.read_peaks("short.wav", ffmpeg_bin="ffmpeg-fake", buckets=waveform.BUCKETS)
    assert len(peaks) == waveform.BUCKETS
    assert peaks == waveform.bucketize(array.array("h", values), buckets=waveform.BUCKETS)


def test_streaming_waveform_large_multichunk_bounded_memory(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """多块长流跨越多轮减半归约，峰值内存严格 < 2MB 且输出合法 0..255 包络。"""
    block = array.array(
        "h",
        (-32768 if k == 500 else int(28000 * math.sin(k * 0.02)) for k in range(32768)),
    )
    chunk_bytes = block.tobytes()
    expected_sine_peak = int(28000 * 255 // 32768)

    def _gen() -> Iterator[bytes]:
        # 160 * 64KB = 10MB（5,242,880 采样），足以触发 raw->block 切换及多轮减半
        for idx in range(160):
            if idx % 40 == 0:
                yield chunk_bytes[:33333]
                yield chunk_bytes[33333:]
            else:
                yield chunk_bytes

    monkeypatch.setattr(
        waveform.subprocess,
        "Popen",
        lambda *_a, **_kw: _FakeStreamPopen(_ChunkedPipe(_gen())),
    )
    tracemalloc.start()
    try:
        peaks = waveform.read_peaks("long.mp4", ffmpeg_bin="ffmpeg-fake", buckets=waveform.BUCKETS)
        _current, peak_bytes = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    assert len(peaks) == waveform.BUCKETS
    assert peak_bytes < 2 * 1024 * 1024, f"流式归约峰值内存超限：{peak_bytes} bytes"
    assert max(peaks) == 255
    assert min(peaks) >= expected_sine_peak - 2


def test_streaming_waveform_nonzero_exit_reports_stderr_tail(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    noisy_stderr = (
        "warning: packet corrupt\n" * 400 + "Invalid data found when processing input\n"
    ).encode("utf-8")
    monkeypatch.setattr(
        waveform.subprocess,
        "Popen",
        lambda *_a, **_kw: _FakeStreamPopen(_ExactSplitPipe([]), noisy_stderr, returncode=1),
    )
    with pytest.raises(RuntimeError, match="Invalid data found when processing input"):
        waveform.read_peaks("broken.mp4", ffmpeg_bin="ffmpeg-fake", buckets=32)


def test_streaming_waveform_timeout_kills_process(monkeypatch: pytest.MonkeyPatch) -> None:
    hang = threading.Event()
    pipe = _ChunkedPipe(iter(()), on_read=lambda: hang.wait(timeout=5.0))
    proc = _FakeStreamPopen(pipe, hang_event=hang)
    with monkeypatch.context() as m:
        m.setattr(waveform.subprocess, "Popen", lambda *_a, **_kw: proc)
        t0 = time.monotonic()
        with pytest.raises(RuntimeError, match="生成波形超时"):
            waveform.read_peaks("hang.mp4", ffmpeg_bin="ffmpeg-fake", buckets=16, timeout=0.06)
        assert proc.killed is True
        assert time.monotonic() - t0 < 1.0

    # 真实子进程管道阻塞同样能在超时点被强杀解阻塞
    t1 = time.monotonic()
    with pytest.raises(RuntimeError, match="生成波形超时"):
        waveform._stream_peaks(
            [sys.executable, "-c", "import time; time.sleep(10)"],
            buckets=8,
            timeout=0.08,
        )
    assert time.monotonic() - t1 < 1.5


def test_read_peaks_falls_back_when_spawn_is_monkeypatched(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    called: list[tuple[list[str], float]] = []
    payload = array.array("h", [0, 16384, -32768, 8192]).tobytes()

    def _custom_spawn(args: list[str], timeout: float) -> tuple[int, bytes, bytes]:
        called.append((list(args), timeout))
        return 0, payload, b""

    def _forbidden_popen(*_a, **_kw):
        raise AssertionError("_spawn 被 monkeypatch 时不应直调 subprocess.Popen")

    monkeypatch.setattr(waveform, "_spawn", _custom_spawn)
    monkeypatch.setattr(waveform.subprocess, "Popen", _forbidden_popen)

    peaks = waveform.read_peaks("legacy.wav", ffmpeg_bin="ffmpeg-fake", buckets=4, timeout=12.5)
    assert len(called) == 1 and called[0][1] == 12.5
    assert peaks == waveform.bucketize(array.array("h", [0, 16384, -32768, 8192]), buckets=4)


# ------------------------------------------------------------------ 2. DB 索引与 Repo 热路径


def _index_names(conn: sqlite3.Connection) -> set[str]:
    rows = conn.execute("SELECT name FROM sqlite_master WHERE type='index'").fetchall()
    return {str(row[0]) for row in rows if row[0]}


def test_migrate_creates_and_recreates_wave2_composite_indexes_at_v9(tmp_path: Path) -> None:
    assert wbdb.SCHEMA_VERSION == 9
    for idx in EXPECTED_W2_INDEXES:
        assert idx in wbdb._SCHEMA_DDL

    db_file = tmp_path / "wb.sqlite"
    conn = wbdb.open_and_migrate(db_file)
    try:
        assert wbdb.schema_version(conn) == 9
        assert EXPECTED_W2_INDEXES <= _index_names(conn)

        # 验证 SQLite 查询计划命中新复合索引
        def _plan(sql: str, params: tuple[str, ...]) -> str:
            return " ".join(str(r[-1]) for r in conn.execute(f"EXPLAIN QUERY PLAN {sql}", params))

        assert "idx_wb_subtitle_project_kind_lang" in _plan(
            "SELECT * FROM wb_subtitle WHERE project_id=? AND kind=? AND language=?"
            " ORDER BY updated_at DESC LIMIT 1",
            ("pj_1", "translation", "en"),
        )
        assert "idx_wb_summary_project_scope" in _plan(
            "SELECT * FROM wb_summary WHERE project_id=? AND scope=? ORDER BY version DESC LIMIT 1",
            ("pj_1", "video"),
        )
        assert "idx_wb_publish_note_project" in _plan(
            "SELECT * FROM wb_publish_note WHERE project_id=? ORDER BY created_at DESC LIMIT 1",
            ("pj_1",),
        )

        # 模拟既有 v9 老库缺少这三条索引（DROP INDEX 后再次 migrate 必须幂等补回）
        for idx in EXPECTED_W2_INDEXES:
            conn.execute(f"DROP INDEX {idx}")
        assert not (EXPECTED_W2_INDEXES & _index_names(conn))

        result = wbdb.migrate(conn, db_file)
        assert result["from"] == 9 and result["to"] == 9
        assert wbdb.schema_version(conn) == 9
        assert EXPECTED_W2_INDEXES <= _index_names(conn)
    finally:
        conn.close()


def test_repo_loads_fast_path_skips_json_loads_and_preserves_contracts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def _boom(*_a, **_kw):
        raise AssertionError("空串 / null / [] / {} 快速路径不应进入 json.loads")

    with monkeypatch.context() as m:
        m.setattr(repo_mod.json, "loads", _boom)
        assert repo_mod._loads(None) is None
        assert repo_mod._loads("") is None
        assert repo_mod._loads("   ") is None
        assert repo_mod._loads("null") is None
        empty_list_a = repo_mod._loads("[]")
        empty_list_b = repo_mod._loads(" [] ")
        assert empty_list_a == [] and empty_list_b == [] and empty_list_a is not empty_list_b
        empty_dict_a = repo_mod._loads("{}")
        empty_dict_b = repo_mod._loads(" {} ")
        assert empty_dict_a == {} and empty_dict_b == {} and empty_dict_a is not empty_dict_b

    conn = wbdb.open_and_migrate(tmp_path / "repo_fast.sqlite")
    repo = Repo(conn)
    try:
        proj = repo.project_create(title="热路径项目", root_dir=str(tmp_path / "p1"))
        note1 = repo.publish_note_upsert(
            proj["id"], bvid="BV1xx411c7mD", title="初稿", content="正文一"
        )
        note2 = repo.publish_note_upsert(
            proj["id"], bvid="BV1xx411c7mD", title="二稿", content="正文二"
        )
        assert note1["id"] == note2["id"] and note2["content"] == "正文二"

        cand = repo.candidate_insert(proj["id"], kind="highlight", start_ms=1000, end_ms=5000)
        updated = repo.candidate_update(cand["id"], title="改标题")
        assert updated["title"] == "改标题"
        shifted = repo.candidate_update(cand["id"], end_ms=8000)
        assert shifted["ranges"] == [{"start_ms": 1000, "end_ms": 8000}]
    finally:
        repo.close()


# ------------------------------------------------------------------ 3. JobManager Condition 唤醒


def _wait_job_status(manager: JobManager, job_id: str, target: str, timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if manager.get(job_id)["status"] == target:
            return
        time.sleep(0.002)
    raise AssertionError(f"任务 {job_id} 未在 {timeout}s 内进入 {target}")


def test_job_manager_queued_cancel_and_slot_release_wake_under_50ms(tmp_path: Path) -> None:
    conn = wbdb.open_and_migrate(tmp_path / "jobs.sqlite")
    repo = Repo(conn)
    manager = JobManager(
        repo, EventBus(), default_limit=1, pool_limits={"heavy": 1}, tmp_root=tmp_path / "tmp"
    )
    try:
        assert isinstance(manager._sem("type.only"), threading.BoundedSemaphore)
        assert isinstance(manager._pool_sem("heavy"), threading.BoundedSemaphore)
        hold_type, started_type, canceled_ran = (threading.Event() for _ in range(3))

        def _type_job(_ctx, payload):
            mode = payload["mode"]
            if mode == "hold":
                started_type.set()
                hold_type.wait(timeout=5.0)
            elif mode == "never":
                canceled_ran.set()
            elif mode == "follow":
                woke_at.append(time.perf_counter())
                woke_event.set()
            return {"ok": True}

        woke_at: list[float] = []
        woke_event = threading.Event()

        manager.register("type.serial", _type_job, limit=1)
        first = manager.submit("type.serial", payload={"mode": "hold"})
        assert started_type.wait(timeout=2.0)

        queued_type = manager.submit("type.serial", payload={"mode": "never"})
        time.sleep(0.02)
        t_cancel = time.perf_counter()
        manager.cancel(queued_type["id"])
        _wait_job_status(manager, queued_type["id"], "canceled")
        assert (time.perf_counter() - t_cancel) * 1000.0 < 50.0
        assert not canceled_ran.is_set()

        follower_job = manager.submit("type.serial", payload={"mode": "follow"})
        time.sleep(0.02)
        t_release = time.perf_counter()
        hold_type.set()
        assert woke_event.wait(timeout=2.0)
        assert (woke_at[0] - t_release) * 1000.0 < 50.0
        _wait_job_status(manager, first["id"], "succeeded")
        _wait_job_status(manager, follower_job["id"], "succeeded")

        hold_pool, pool_started = threading.Event(), threading.Event()

        def _hold_pool(_ctx, _payload):
            pool_started.set()
            hold_pool.wait(timeout=5.0)
            return {"ok": True}

        manager.register("pool.blocker", _hold_pool, limit=1, pool="heavy")
        manager.register("pool.waiter", _type_job, limit=1, pool="heavy")
        blocker_job = manager.submit("pool.blocker")
        assert pool_started.wait(timeout=2.0)

        queued_pool = manager.submit("pool.waiter", payload={"mode": "never"})
        time.sleep(0.02)
        t_pool_cancel = time.perf_counter()
        manager.cancel(queued_pool["id"])
        _wait_job_status(manager, queued_pool["id"], "canceled")
        assert (time.perf_counter() - t_pool_cancel) * 1000.0 < 50.0
        assert not canceled_ran.is_set()
        assert manager._sem("pool.waiter")._value == 1

        hold_pool.set()
        _wait_job_status(manager, blocker_job["id"], "succeeded")
    finally:
        manager.shutdown()
        repo.close()
