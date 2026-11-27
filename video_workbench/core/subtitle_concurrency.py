"""字幕 AI 优化与 AI 翻译共用的批处理并发调度器。

提供受控并发、全局 429 限流冷却与自适应降速（每次限流冷却 3s→6s→12s 并把有效并发
减半至最低 1，任务内不回升）、以及取消后立即停派并丢弃在飞结果的能力。
"""

from __future__ import annotations

from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
import threading
import time
from typing import Any, Callable

DEFAULT_CONCURRENCY = 3
MIN_CONCURRENCY = 1
MAX_CONCURRENCY = 32
RATE_LIMIT_COOLDOWNS = (3.0, 6.0, 12.0)
RATE_LIMIT_MAX_RETRIES = 2


class RateLimitSignal(Exception):
    """表示批次触发 429 限流，交由调度器做全局冷却并降并发后重试。"""

    def __init__(self, error: Any) -> None:
        super().__init__(str(error))
        self.error = error


def _is_canceled_result(result: Any) -> bool:
    """约定：若调用方返回 ``(..., was_canceled)`` 形式的元组且末位为 True，则视为已取消。"""
    return (
        isinstance(result, tuple)
        and len(result) in (2, 3)
        and isinstance(result[-1], bool)
        and result[-1]
    )


def _sleep_cancelable(
    wait_s: float,
    *,
    cancel: Callable[[], bool] | None,
    sleep: Callable[[float], None],
    monotonic: Callable[[], float],
) -> bool:
    """等待冷却时间；真实 time.sleep 下按 0.1s 切片以响应取消。返回是否触发取消。"""
    if wait_s <= 0:
        return bool(cancel is not None and cancel())
    if sleep is time.sleep and cancel is not None:
        deadline = monotonic() + wait_s
        while True:
            if cancel():
                return True
            remaining = deadline - monotonic()
            if remaining <= 0:
                return False
            sleep(min(0.1, remaining))
    sleep(wait_s)
    return bool(cancel is not None and cancel())


def run_batches_concurrently(
    groups: list[Any],
    run_group_fn: Callable[[Any], Any],
    *,
    concurrency: int = 1,
    cancel: Callable[[], bool] | None = None,
    on_progress: Callable[[int, int], None] | None = None,
    on_log: Callable[[str], None] | None = None,
    on_rate_limit_exhausted: Callable[[Any, Any], Any] | None = None,
    on_canceled: Callable[[Any], Any] | None = None,
    sleep: Callable[[float], None] = time.sleep,
    monotonic: Callable[[], float] = time.monotonic,
    cooldowns: tuple[float, ...] = RATE_LIMIT_COOLDOWNS,
    max_rate_limit_retries: int = RATE_LIMIT_MAX_RETRIES,
) -> tuple[list[Any], bool]:
    """按受控并发执行批次并返回 ``(按原始顺序排列的结果列表, 是否已取消)``。"""
    if not groups:
        return [], False

    limit = max(MIN_CONCURRENCY, min(MAX_CONCURRENCY, int(concurrency or 1)))
    total = len(groups)
    results: list[Any] = [None] * total

    if limit <= 1 or total <= 1:
        rl_hits = 0
        done = 0
        canceled_flag = False
        for idx, group in enumerate(groups):
            attempts = 0
            while True:
                if cancel is not None and cancel():
                    canceled_flag = True
                    if on_canceled is not None:
                        results[idx] = on_canceled(group)
                    break
                try:
                    res = run_group_fn(group)
                except RateLimitSignal as sig:
                    if cancel is not None and cancel():
                        canceled_flag = True
                        if on_canceled is not None:
                            results[idx] = on_canceled(group)
                        break
                    if attempts >= max_rate_limit_retries:
                        if on_rate_limit_exhausted is None:
                            raise sig.error
                        results[idx] = on_rate_limit_exhausted(group, sig.error)
                        done += 1
                        if on_progress is not None:
                            on_progress(done, total)
                        break
                    attempts += 1
                    rl_hits += 1
                    wait_s = cooldowns[min(rl_hits - 1, len(cooldowns) - 1)] if cooldowns else 0.0
                    if on_log is not None:
                        on_log(f"触发接口限流（429），已冷却 {wait_s:g}s 后重试")
                    if _sleep_cancelable(wait_s, cancel=cancel, sleep=sleep, monotonic=monotonic):
                        canceled_flag = True
                        if on_canceled is not None:
                            results[idx] = on_canceled(group)
                        break
                    continue

                if _is_canceled_result(res):
                    canceled_flag = True
                    results[idx] = res
                    break
                if cancel is not None and cancel():
                    canceled_flag = True
                    if on_canceled is not None:
                        results[idx] = on_canceled(group)
                    break
                results[idx] = res
                done += 1
                if on_progress is not None:
                    on_progress(done, total)
                break
            if canceled_flag:
                break

        if canceled_flag and on_canceled is not None:
            for i in range(total):
                if results[i] is None:
                    results[i] = on_canceled(groups[i])
        return results, canceled_flag

    cond = threading.Condition()
    progress_lock = threading.Lock()
    active_limit = limit
    in_flight = 0
    cooldown_until = 0.0
    rl_hits = 0
    done = 0
    canceled_flag = False

    def _emit_progress() -> None:
        nonlocal done
        with progress_lock:
            done += 1
            cur = done
            if on_progress is not None:
                on_progress(cur, total)

    def _worker(idx: int, group: Any) -> None:
        nonlocal active_limit, in_flight, cooldown_until, rl_hits, canceled_flag
        attempts = 0
        while True:
            sleep_dt = 0.0
            with cond:
                if canceled_flag or (cancel is not None and cancel()):
                    canceled_flag = True
                    cond.notify_all()
                    return
                now = monotonic()
                if now < cooldown_until:
                    rem = cooldown_until - now
                    sleep_dt = min(0.1, rem) if sleep is time.sleep else rem
                elif in_flight < active_limit:
                    in_flight += 1
                    entered = True
                else:
                    entered = False
                    cond.wait(timeout=0.1 if cancel is not None else None)
                    continue
            if sleep_dt > 0:
                t0 = monotonic()
                sleep(sleep_dt)
                t1 = monotonic()
                # 自定义无阻塞 mock sleep（如 list.append）配合真实 monotonic 时避免死等
                if sleep is not time.sleep and (t1 - t0) < sleep_dt * 0.5:
                    with cond:
                        cooldown_until = min(cooldown_until, t1)
                        cond.notify_all()
                continue
            if not entered:
                continue

            try:
                res = run_group_fn(group)
            except RateLimitSignal as sig:
                log_msg = ""
                exhausted = False
                with cond:
                    in_flight -= 1
                    if canceled_flag or (cancel is not None and cancel()):
                        canceled_flag = True
                        cond.notify_all()
                        return
                    if attempts >= max_rate_limit_retries:
                        exhausted = True
                    else:
                        attempts += 1
                        rl_hits += 1
                        wait_s = (
                            cooldowns[min(rl_hits - 1, len(cooldowns) - 1)] if cooldowns else 0.0
                        )
                        cooldown_until = max(cooldown_until, monotonic() + wait_s)
                        new_limit = max(1, active_limit // 2)
                        if new_limit < active_limit:
                            active_limit = new_limit
                            log_msg = (
                                f"触发接口限流（429），已冷却 {wait_s:g}s "
                                f"并自动降为 {new_limit} 并发继续"
                            )
                        else:
                            log_msg = (
                                f"触发接口限流（429），已冷却 {wait_s:g}s "
                                f"后继续（当前 {active_limit} 并发）"
                            )
                    cond.notify_all()
                if log_msg and on_log is not None:
                    on_log(log_msg)
                if exhausted:
                    if on_rate_limit_exhausted is None:
                        raise sig.error
                    err_res = on_rate_limit_exhausted(group, sig.error)
                    with cond:
                        if canceled_flag or (cancel is not None and cancel()):
                            canceled_flag = True
                            cond.notify_all()
                            return
                        results[idx] = err_res
                        cond.notify_all()
                    _emit_progress()
                    return
                continue
            except BaseException:
                with cond:
                    in_flight -= 1
                    cond.notify_all()
                raise
            else:
                res_canceled = _is_canceled_result(res)
                with cond:
                    in_flight -= 1
                    if res_canceled or canceled_flag or (cancel is not None and cancel()):
                        canceled_flag = True
                        if res_canceled:
                            results[idx] = res
                        cond.notify_all()
                        return
                    results[idx] = res
                    cond.notify_all()
                _emit_progress()
                return

    executor = ThreadPoolExecutor(max_workers=limit)
    futures = [executor.submit(_worker, idx, group) for idx, group in enumerate(groups)]
    aborted = False
    try:
        pending = set(futures)
        while pending:
            if cancel is not None and cancel():
                with cond:
                    canceled_flag = True
                    cond.notify_all()
                break
            with cond:
                if canceled_flag:
                    break
            done_futs, pending = wait(pending, timeout=0.05, return_when=FIRST_COMPLETED)
            for fut in done_futs:
                fut.result()
        with cond:
            if canceled_flag or (cancel is not None and cancel()):
                canceled_flag = True
                cond.notify_all()
    except BaseException:
        aborted = True
        with cond:
            canceled_flag = True
            cond.notify_all()
        raise
    finally:
        if canceled_flag or aborted:
            executor.shutdown(wait=False, cancel_futures=True)
        else:
            executor.shutdown(wait=True)

    with cond:
        final_canceled = canceled_flag
        if final_canceled and on_canceled is not None:
            for i in range(total):
                if results[i] is None:
                    results[i] = on_canceled(groups[i])
        final_results = list(results)
    return final_results, final_canceled
