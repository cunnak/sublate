"""Streaming ASR worker process runner."""
from __future__ import annotations

import collections
import json
import os
import queue
import subprocess
import threading
from pathlib import Path
from typing import Any, Callable

from ..infra.resources import low_priority_flags, native_thread_env


def make_worker_runner(
    python: str | None,
    worker_command: Callable[[Path, str | None], list[str]],
    kill_tree_fn: Callable[[int], None],
) -> Callable[..., int]:
    """起 ``python -m video_workbench.workers.asr_worker <spec>``，逐行读事件。"""

    def run(
        spec: dict[str, Any],
        on_event: Callable[[dict[str, Any]], None],
        cancel: Callable[[], bool],
        on_proc: Callable[[Any], None] | None = None,
    ) -> int:
        spec_path = Path(spec["_spec_path"])
        spec_path.write_text(
            json.dumps(
                {k: v for k, v in spec.items() if not k.startswith("_")},
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )
        cmd = worker_command(spec_path, python)
        env = dict(os.environ)
        env["PYTHONIOENCODING"] = "utf-8"
        env.setdefault("PYTHONUNBUFFERED", "1")
        # **不再往 PATH 里塞 CUDA DLL 目录。** 那一行只服务 CTranslate2——它在
        # `ctranslate2.dll` 内部按名字加载 `cublas64_12.dll`，而 Windows 的
        # `AddDllDirectory` 注册目录不参与那条搜索链，只有 PATH 参与。CrispASR 的
        # `ggml-vulkan.dll` 就在变体目录里、由二进制自己按相对路径加载，不需要 PATH。
        # 线程数上限也要传给子进程：OMP/MKL/OpenBLAS 等各自建线程池，
        # 不限制的话一个转录能把整机 CPU 吃满（与 asr_worker 里的同一份口径）。
        for _key, _value in native_thread_env().items():
            env.setdefault(_key, _value)
        proc = subprocess.Popen(  # noqa: S603 —— 参数是列表，不经 shell
            cmd,
            cwd=str(Path(spec["_cwd"])),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            env=env,
            # CREATE_NEW_PROCESS_GROUP（可 Ctrl-Break 取消）+ CREATE_NO_WINDOW
            # （打包态 windowed 程序没有控制台，不加会每转录一次闪一个黑框）
            # 再叠 low_priority_flags()：转录是长任务，压到 BELOW_NORMAL，
            # 让用户前台操作不被抢 CPU（Windows 上还含 CREATE_NO_WINDOW，重复无害）。
            creationflags=((0x00000200 | 0x08000000) | int(low_priority_flags()))
            if os.name == "nt"
            else 0,
        )
        if on_proc is not None:
            try:
                on_proc(proc)
            except Exception:  # noqa: BLE001 - 登记失败不影响转录
                pass
        canceled = False
        # 读线程 + 队列：解码一段长音频时子进程几分钟不吐一行，
        # 若只在"收到一行之后"看取消标志，用户点了取消要等到段落结束才生效。
        # 这里让主线程每 0.3s 醒一次，取消能在半秒内落成 taskkill。
        lines: "queue.Queue[str | None]" = queue.Queue()
        stderr_tail: collections.deque[str] = collections.deque(maxlen=4000)

        def _pump_err() -> None:
            stream = proc.stderr
            if stream is None:
                return
            try:
                for raw in stream:
                    for ch in raw:
                        stderr_tail.append(ch)
            except (OSError, ValueError):
                pass

        def _pump() -> None:
            try:
                for raw in proc.stdout:  # type: ignore[union-attr]
                    lines.put(raw)
            except (OSError, ValueError):
                pass
            finally:
                lines.put(None)

        reader = threading.Thread(target=_pump, name="asr-stdout", daemon=True)
        reader.start()
        err_reader = threading.Thread(target=_pump_err, name="asr-stderr", daemon=True)
        err_reader.start()
        try:
            while True:
                if cancel() and not canceled:
                    canceled = True
                    kill_tree_fn(proc.pid)
                    break
                try:
                    line = lines.get(timeout=0.3)
                except queue.Empty:
                    continue
                if line is None:
                    break
                line = line.strip()
                if not line.startswith("{"):
                    continue
                try:
                    on_event(json.loads(line))
                except ValueError:
                    continue
        finally:
            try:
                code = proc.wait(timeout=20)
            except subprocess.TimeoutExpired:
                kill_tree_fn(proc.pid)
                code = -1
            if canceled:
                code = -2
            err_reader.join(timeout=1.0)
            if code != 0 and not canceled:
                tail = "".join(stderr_tail)[-1500:]
                if tail.strip():
                    on_event({"event": "log", "message": tail.strip()[-600:]})
            for stream in (proc.stdout, proc.stderr):
                close = getattr(stream, "close", None)
                if callable(close):
                    try:
                        close()
                    except (OSError, ValueError):
                        pass
        return code

    setattr(run, "_wb_on_proc", True)
    return run
