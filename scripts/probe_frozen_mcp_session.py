"""冻结态 MCP 探针的子进程 JSON-RPC 会话封装（供 scripts/probe_frozen_mcp.py 复用）。"""

from __future__ import annotations

import json
import queue
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Callable


class ProbeError(RuntimeError):
    """探针自己跑不下去（协议污染 / 超时 / 进程起不来）。判红，不吞。"""


class _Session:
    """一行一条 JSON-RPC 的子进程会话；后台线程读 stdout/stderr，主线程带超时取行。"""

    def __init__(self, argv: list[str], env: dict[str, str], cwd: Path) -> None:
        try:
            self.proc = subprocess.Popen(
                argv,
                cwd=str(cwd),
                env=env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except OSError as exc:
            raise ProbeError(f"拉不起来 {argv[0]}：{exc}") from exc
        self._queue: queue.Queue[str | None] = queue.Queue()
        self.stderr_tail: list[str] = []
        self._next_id = 0
        self._pump(self.proc.stdout, self._queue.put)
        self._pump(self.proc.stderr, self.stderr_tail.append)

    def _pump(self, stream: Any, sink: Callable[[Any], None]) -> None:
        def worker() -> None:
            try:
                for line in stream:
                    sink(line)
            except (OSError, ValueError):
                pass
            finally:
                if stream is self.proc.stdout:
                    self._queue.put(None)

        threading.Thread(target=worker, daemon=True).start()

    def _send(self, message: dict[str, Any]) -> None:
        try:
            assert self.proc.stdin is not None
            self.proc.stdin.write(json.dumps(message, ensure_ascii=False) + "\n")
            self.proc.stdin.flush()
        except (OSError, ValueError, AssertionError) as exc:
            raise ProbeError(f"写 stdin 失败：{exc}") from exc

    def notify(self, method: str, params: dict[str, Any] | None = None) -> None:
        self._send({"jsonrpc": "2.0", "method": method, "params": params or {}})

    def request(self, method: str, params: dict[str, Any] | None = None, timeout: float = 120.0) -> Any:
        self._next_id += 1
        msg_id = self._next_id
        self._send({"jsonrpc": "2.0", "id": msg_id, "method": method, "params": params or {}})
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ProbeError(f"{method}: 等响应超时 {timeout}s")
            try:
                line = self._queue.get(timeout=min(remaining, 2.0))
            except queue.Empty:
                if self.proc.poll() is not None:
                    raise ProbeError(f"{method}: 进程已退出 rc={self.proc.returncode}")
                continue
            if line is None:
                raise ProbeError(f"{method}: stdout EOF（rc={self.proc.poll()}）")
            text = line.strip()
            if not text:
                continue
            try:
                message = json.loads(text)
            except ValueError as exc:
                raise ProbeError(f"{method}: stdout 出现非 JSON 行（协议污染）：{text[:160]!r}") from exc
            if not isinstance(message, dict) or message.get("id") != msg_id:
                continue  # 通知或别的响应，跳过
            if "error" in message:
                raise ProbeError(f"{method}: JSON-RPC error {message['error']}")
            return message.get("result")

    def call_tool(self, name: str, args: dict[str, Any], timeout: float = 180.0) -> tuple[bool, dict]:
        result = self.request("tools/call", {"name": name, "arguments": args}, timeout=timeout)
        if not isinstance(result, dict):
            raise ProbeError(f"tools/call {name}: 结果不是对象")
        payload: dict[str, Any] = {}
        content = result.get("content") or []
        if content and isinstance(content[0], dict):
            text = str(content[0].get("text") or "")
            try:
                loaded = json.loads(text) if text else {}
            except ValueError:
                loaded = {"_raw_text": text[:200]}
            if isinstance(loaded, dict):
                payload = loaded
        if not payload and isinstance(result.get("structuredContent"), dict):
            payload = result["structuredContent"]
        return bool(result.get("isError")), payload

    def finish(self, wait_seconds: float = 15.0) -> int:
        """关 stdin（EOF）后等退出；超时杀掉并返回 -1，调用方据此判红。"""
        try:
            if self.proc.stdin is not None:
                self.proc.stdin.close()
        except OSError:
            pass
        try:
            return int(self.proc.wait(timeout=wait_seconds))
        except subprocess.TimeoutExpired:
            self.proc.kill()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                pass
            return -1
        finally:
            for stream in (self.proc.stdout, self.proc.stderr):
                try:
                    if stream is not None:
                        stream.close()
                except OSError:
                    pass
