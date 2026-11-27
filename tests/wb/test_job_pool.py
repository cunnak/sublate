"""W1-C：JobManager 的重型任务并发池。

重型池是跨任务类型的第二层闸门：各类型自己的 limit 只管本类型，
池再把 merge / 转录 / 导出这些一起吃 CPU、内存的活压到同一条线上。
这一组用真线程和 Event 卡住任务体，不靠 mock，避免"信号量写了但没生效"的假绿。
"""

from __future__ import annotations

import threading
import time

import pytest

from video_workbench.app.events import EventBus
from video_workbench.app.jobs import JobManager
from video_workbench.infra.db import open_and_migrate
from video_workbench.infra.repo import Repo

TERMINAL = {"succeeded", "failed", "canceled"}


def _wait_for(predicate, timeout: float = 5.0, message: str = "") -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.02)
    raise AssertionError(message or "等待超时")


def _wait_status(
    manager: JobManager, job_id: str, statuses: set[str], timeout: float = 5.0
) -> None:
    _wait_for(
        lambda: manager.get(job_id)["status"] in statuses,
        timeout=timeout,
        message=f"任务 {job_id} 未进入 {statuses}，当前 {manager.get(job_id)['status']}",
    )


@pytest.fixture()
def manager_factory(tmp_path):
    """按用例需要建 JobManager，并保证每条线程在收尾前都停掉。"""
    opened: list[tuple[JobManager, object]] = []

    def make(**kwargs):
        index = len(opened) + 1
        conn = open_and_migrate(tmp_path / f"wb{index}.db")
        repo = Repo(conn)
        manager = JobManager(
            repo,
            EventBus(),
            tmp_root=tmp_path / f"tmp{index}",
            **kwargs,
        )
        opened.append((manager, conn))
        return manager

    yield make

    for manager, conn in reversed(opened):
        manager.shutdown()
        conn.close()


def test_heavy_pool_serializes_same_type_beyond_its_limit(manager_factory):
    """类型 limit=4，但池只有 1 路：同时跑的任务体不能超过 1 个。"""
    manager = manager_factory(default_limit=1, pool_limits={"heavy": 1})
    gate = threading.Event()
    first_started = threading.Event()
    lock = threading.Lock()
    state = {"running": 0, "max_running": 0, "started": 0}

    def handler(ctx, payload):
        with lock:
            state["running"] += 1
            state["started"] += 1
            state["max_running"] = max(state["max_running"], state["running"])
        first_started.set()
        gate.wait(timeout=10)
        with lock:
            state["running"] -= 1
        return {"ok": True}

    manager.register("probe.same", handler, limit=4, pool="heavy")
    first = manager.submit("probe.same")
    assert first_started.wait(timeout=5), "第一个任务没有起来"

    second = manager.submit("probe.same")
    time.sleep(0.4)
    assert state["started"] == 1, "第二个任务在第一个还占着池时就进了任务体"
    assert state["max_running"] == 1, f"同一池同时跑了 {state['max_running']} 个任务体"

    gate.set()
    _wait_status(manager, first["id"], TERMINAL)
    _wait_status(manager, second["id"], TERMINAL)
    assert state["max_running"] == 1
    assert state["started"] == 2, "池释放后第二个任务没有接着跑"


def test_different_types_share_the_same_heavy_pool(manager_factory):
    """merge.run 和 transcribe 是两种类型，但同属 heavy，不能互相插队。"""
    manager = manager_factory(default_limit=1, pool_limits={"heavy": 1})
    gate = threading.Event()
    first_started = threading.Event()
    second_started = threading.Event()

    def blocker(ctx, payload):
        first_started.set()
        gate.wait(timeout=10)
        return {"ok": True}

    def follower(ctx, payload):
        second_started.set()
        return {"ok": True}

    manager.register("merge.run", blocker, limit=1, pool="heavy")
    manager.register("transcribe", follower, limit=1, pool="heavy")

    first = manager.submit("merge.run")
    assert first_started.wait(timeout=5), "merge.run 没有起来"
    second = manager.submit("transcribe")
    assert not second_started.wait(timeout=0.6), "transcribe 绕过了 heavy 池"

    gate.set()
    assert second_started.wait(timeout=5), "池释放后 transcribe 没有起来"
    _wait_status(manager, first["id"], TERMINAL)
    _wait_status(manager, second["id"], TERMINAL)


def test_cancel_waiting_for_pool_exits_without_running(manager_factory):
    """排在池队列里的任务被取消，要立刻走人，不能等前面的任务跑完再执行。"""
    manager = manager_factory(default_limit=1, pool_limits={"heavy": 1})
    gate = threading.Event()
    first_started = threading.Event()
    second_ran = threading.Event()

    def blocker(ctx, payload):
        first_started.set()
        gate.wait(timeout=10)
        return {"ok": True}

    def second(ctx, payload):
        second_ran.set()
        return {"ok": True}

    manager.register("clip.focus", blocker, limit=1, pool="heavy")
    manager.register("video.export", second, limit=1, pool="heavy")

    first = manager.submit("clip.focus")
    assert first_started.wait(timeout=5), "占池任务没有起来"
    waiting = manager.submit("video.export")
    time.sleep(0.4)  # 让它走到 pool_sem 的等待循环里

    started_at = time.monotonic()
    manager.cancel(waiting["id"])
    _wait_status(manager, waiting["id"], {"canceled"}, timeout=3.0)
    elapsed = time.monotonic() - started_at

    assert elapsed < 2.0, f"取消等待中的任务花了 {elapsed:.1f} 秒"
    assert not second_ran.is_set(), "已取消的等待任务仍然执行了命令"

    gate.set()
    _wait_status(manager, first["id"], TERMINAL)


def test_unknown_pool_name_is_treated_as_no_pool(manager_factory):
    """写错池名不能把任务卡死，按无池处理继续跑。"""
    manager = manager_factory(default_limit=1, pool_limits={"heavy": 1})
    manager.register("unknown.pool", lambda ctx, payload: {"ok": True}, limit=1, pool="typo")

    job = manager.submit("unknown.pool")
    _wait_status(manager, job["id"], {"succeeded"}, timeout=3.0)


def test_pool_is_released_after_handler_exception(manager_factory):
    """任务体抛异常也必须还池，下一个重型任务不能饿死。"""
    manager = manager_factory(default_limit=1, pool_limits={"heavy": 1})
    after_ran = threading.Event()

    def boom(ctx, payload):
        raise RuntimeError("boom")

    def after(ctx, payload):
        after_ran.set()
        return {"ok": True}

    manager.register("clip.export", boom, limit=1, pool="heavy")
    manager.register("merge.run", after, limit=1, pool="heavy")

    failed = manager.submit("clip.export")
    _wait_status(manager, failed["id"], {"failed"}, timeout=3.0)

    follow = manager.submit("merge.run")
    _wait_status(manager, follow["id"], {"succeeded"}, timeout=3.0)
    assert after_ran.is_set(), "异常任务没有把池还回来"


def _occupy_heavy(manager: JobManager):
    """起一个占住 heavy 池的任务，返回（放行闸、已启动信号、任务句柄）。"""
    gate = threading.Event()
    started = threading.Event()

    def blocker(ctx, payload):
        started.set()
        gate.wait(timeout=10)
        return {"ok": True}

    manager.register("merge.run", blocker, limit=1, pool="heavy")
    job = manager.submit("merge.run")
    assert started.wait(timeout=5), "占池任务没有起来"
    return gate, started, job


def test_submit_pool_override_joins_the_named_pool(manager_factory):
    """本地 GPU 任务注册时不在池里，submit(pool="heavy") 要能临时加入重型池排队。"""
    manager = manager_factory(default_limit=1, pool_limits={"heavy": 1})
    gate, _started, blocker_job = _occupy_heavy(manager)
    ran = threading.Event()

    def local(ctx, payload):
        ran.set()
        return {"ok": True}

    manager.register("local.gpu", local, limit=4)
    job = manager.submit("local.gpu", pool="heavy")
    assert not ran.wait(timeout=0.6), "显式指定 heavy 的本地任务没有排队"

    gate.set()
    assert ran.wait(timeout=5), "池释放后本地任务没有起来"
    _wait_status(manager, blocker_job["id"], TERMINAL)
    _wait_status(manager, job["id"], TERMINAL)


def test_submit_without_override_keeps_a_pool_less_type_out_of_the_pool(manager_factory):
    """不传 pool 的提交不能被池误拦：无池类型照旧直接跑。"""
    manager = manager_factory(default_limit=1, pool_limits={"heavy": 1})
    gate, _started, blocker_job = _occupy_heavy(manager)
    ran = threading.Event()

    def local(ctx, payload):
        ran.set()
        return {"ok": True}

    manager.register("local.gpu", local, limit=4)
    job = manager.submit("local.gpu")
    assert ran.wait(timeout=3), "没指定池的任务被 heavy 池误拦"
    _wait_status(manager, job["id"], {"succeeded"}, timeout=3.0)

    gate.set()
    _wait_status(manager, blocker_job["id"], TERMINAL)


def test_empty_pool_override_runs_outside_the_registered_pool(manager_factory):
    """pool="" 是"这次明确不排队"，要能压过注册时的 heavy。"""
    manager = manager_factory(default_limit=1, pool_limits={"heavy": 1})
    gate, _started, blocker_job = _occupy_heavy(manager)
    ran = threading.Event()

    def direct(ctx, payload):
        ran.set()
        return {"ok": True}

    manager.register("merge.run.fast", direct, limit=1, pool="heavy")
    job = manager.submit("merge.run.fast", pool="")
    assert ran.wait(timeout=3), "pool 传空串没有摆脱注册时的 heavy 池"
    _wait_status(manager, job["id"], {"succeeded"}, timeout=3.0)

    gate.set()
    _wait_status(manager, blocker_job["id"], TERMINAL)


def test_unknown_pool_override_is_treated_as_no_pool(manager_factory):
    """覆盖写错池名不能把任务卡死：未知池名退化成无池。"""
    manager = manager_factory(default_limit=1, pool_limits={"heavy": 1})
    gate, _started, blocker_job = _occupy_heavy(manager)
    ran = threading.Event()

    def direct(ctx, payload):
        ran.set()
        return {"ok": True}

    manager.register("merge.run.fast", direct, limit=1, pool="heavy")
    job = manager.submit("merge.run.fast", pool="typo")
    assert ran.wait(timeout=3), "未知池名没有退化成无池"
    _wait_status(manager, job["id"], {"succeeded"}, timeout=3.0)

    gate.set()
    _wait_status(manager, blocker_job["id"], TERMINAL)


def test_pool_override_applies_to_one_submit_only(manager_factory):
    """覆盖只对本次提交生效，不能污染同类任务的后续提交。"""
    manager = manager_factory(default_limit=1, pool_limits={"heavy": 1})
    gate, _started, blocker_job = _occupy_heavy(manager)
    ran = threading.Event()

    def local(ctx, payload):
        ran.set()
        return {"ok": True}

    manager.register("local.gpu", local, limit=4)
    overridden = manager.submit("local.gpu", pool="heavy")
    time.sleep(0.3)
    assert not ran.is_set(), "带覆盖的本地任务没有进 heavy 队列"

    plain = manager.submit("local.gpu")
    assert ran.wait(timeout=3), "后续不带覆盖的提交被上一次的池覆盖带走了"
    _wait_status(manager, plain["id"], {"succeeded"}, timeout=3.0)

    gate.set()
    _wait_status(manager, blocker_job["id"], TERMINAL)
    _wait_status(manager, overridden["id"], TERMINAL)
