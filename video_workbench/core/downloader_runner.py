"""Cancellable streaming subprocess runner for downloads."""

from __future__ import annotations

import collections
import os
import queue
import subprocess
import threading
from typing import Any, Callable


def default_runner(
    cmd: list[str],
    cwd: str | None,
    on_line: Callable[[str], None],
    cancel: Callable[[], bool],
    on_proc: Callable[[Any], None] | None = None,
    *,
    kill_tree_fn: Callable[[int], None],
) -> tuple[int, str]:
    """起子进程、逐行回调、可取消。返回 ``(returncode, 全部输出)``。"""
    popen_kwargs: dict[str, Any] = {}
    if os.name == "nt":
        popen_kwargs["creationflags"] = (
            0x00000200 | getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        )
    else:
        popen_kwargs["start_new_session"] = True
    proc = subprocess.Popen(  # noqa: S603 —— 参数是列表，不经 shell
        cmd,
        cwd=cwd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
        **popen_kwargs,
    )
    if on_proc is not None:
        try:
            on_proc(proc)
        except Exception:  # noqa: BLE001 - 登记失败不影响下载
            pass
    lines: collections.deque[str] = collections.deque(maxlen=200)
    canceled = False
    inbox: queue.Queue[str | None] = queue.Queue()

    def _pump() -> None:
        try:
            stream = proc.stdout
            if stream is not None:
                for raw in stream:
                    inbox.put(raw.rstrip("\n"))
        except (OSError, ValueError):
            pass
        finally:
            inbox.put(None)

    reader = threading.Thread(target=_pump, name="wb-download-stdout", daemon=True)
    reader.start()
    try:
        while True:
            try:
                line = inbox.get(timeout=0.2)
            except queue.Empty:
                if cancel():
                    canceled = True
                    kill_tree_fn(proc.pid)
                    break
                poll = getattr(proc, "poll", None)
                if callable(poll) and poll() is not None:
                    reader.join(timeout=0.3)
                    try:
                        line = inbox.get_nowait()
                    except queue.Empty:
                        break
                    if line is None:
                        break
                else:
                    continue
            if line is None:
                break
            lines.append(line)
            on_line(line)
            if cancel() and not canceled:
                canceled = True
                kill_tree_fn(proc.pid)
                break
    finally:
        try:
            proc.wait(timeout=5 if canceled else 15)
        except subprocess.TimeoutExpired:
            kill_tree_fn(proc.pid)
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass
        reader.join(timeout=0.3 if canceled else 2.0)
        close = getattr(proc.stdout, "close", None)
        if callable(close):
            try:
                close()
            except OSError:
                pass
    if canceled:
        return -2, "\n".join(lines)
    try:
        code = proc.wait(timeout=15)
    except subprocess.TimeoutExpired:
        kill_tree_fn(proc.pid)
        code = -1
    return code, "\n".join(lines)


