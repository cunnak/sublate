"""ffmpeg progress adapter used by service jobs."""
from __future__ import annotations

import threading
import time
from typing import Any, Callable


def _make_ffmpeg_progress(
    ctx: Any,
    *,
    total_ms: int,
    start: float,
    end: float,
    stage: str | None = None,
) -> Callable[[int], None] | None:
    """把 ffmpeg ``out_time_us`` 映射成 ``[start, end]`` 任务进度，带 1% / 1s 节流。"""
    if total_ms <= 0 or end <= start:
        return None
    lock = threading.Lock()
    state = {"ratio": float(start), "at": 0.0}

    def report(out_time_us: int) -> None:
        done_ms = max(0, int(out_time_us)) / 1000.0
        frac = min(1.0, max(0.0, done_ms / float(total_ms)))
        ratio = round(start + (end - start) * frac, 4)
        now = time.monotonic()
        with lock:
            reset = out_time_us <= 0 and state["ratio"] > start
            if not reset and abs(ratio - state["ratio"]) < 0.01 and (now - state["at"]) < 1.0:
                return
            state["ratio"] = ratio
            state["at"] = now
        ctx.progress(ratio, stage)

    return report
