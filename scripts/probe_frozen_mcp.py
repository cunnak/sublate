r"""冻结态 MCP 探针：证明打包出来的 sidecar 真能当 MCP 服务器用。

    python scripts/probe_frozen_mcp.py --resources <打包目录>/resources

也被 scripts/accept_desktop_package.py 导入调用（run_frozen_mcp_probe），判据只有这一份。

为什么单独一个文件：探针要拉子进程、逐行读写 JSON-RPC、往隔离库插一行总结、再收尾
查孤儿；塞进 accept_desktop_package.py 会把那份脚本撑胖，两处各写一份则必然漂移。

三条硬约束：

1. 零污染真实用户配置。隔离配置路径故意不建文件 —— config.load() 只有在目标
   workbench.json 不存在、且没有任何旧家可搬时才走「纯净首启」，才会读
   WB_DEFAULT_LANGUAGE 决定 app.language。写了 storage 的隔离配置就不再是首启，
   language 断言会退化成恒真的假绿。代价是 media_root / models_root / ffmpeg_dir
   这三项默认值取 %APPDATA%，所以子进程环境里把 APPDATA / USERPROFILE / HOME 指到
   探针目录（AGENTS.md 第四节那条「别把 APPDATA 一起指到 Temp」针对的是起真 GUI 的
   pythonnet 夹具；MCP 是纯 stdio，不 import pywebview / pythonnet）。
2. 工作目录放仓内 build/，不放 %TEMP%：冻结态 exe 在 %TEMP% 写文件一律 WinError 5。
3. stdout 只准有 JSON-RPC 行。探针逐行 json.loads，第一条非法行直接判红。
"""

from __future__ import annotations

import argparse
import json
import os
import queue
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable

#: 握手用的协议版本（mcp_server.PROTOCOL_VERSIONS 的第一个，客户端传它就原样回声）。
PROTOCOL_VERSION = "2024-11-05"
#: mcp_server.TOOLS 的条数。多一个 publish.* 就等于把发布链路交给了 Agent。
EXPECTED_TOOLS = 12
DEMO_MP4 = "demo_intro.mp4"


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
        self._queue: "queue.Queue[str | None]" = queue.Queue()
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


def _pick(payload: dict[str, Any], key: str) -> str:
    """在 get_workbench_info 载荷里找 key：顶层 → app → onboard → readiness。"""
    for holder in (payload, payload.get("app"), payload.get("onboard"), payload.get("readiness")):
        if isinstance(holder, dict) and str(holder.get(key) or "").strip():
            return str(holder.get(key)).strip()
    return ""


def _settle(session: _Session, payload: dict[str, Any], budget: float = 90.0) -> dict[str, Any]:
    """wait_seconds 到点还没终结就继续轮询，别把超时载荷当成功。"""
    job_id = str(payload.get("job_id") or "")
    if not payload.get("timed_out") or not job_id:
        return payload
    deadline = time.monotonic() + budget
    last = payload
    while time.monotonic() < deadline:
        _, last = session.call_tool("get_job_status", {"job_id": job_id}, timeout=60)
        if str(last.get("status") or "") in ("succeeded", "failed", "canceled"):
            return last
        time.sleep(1.0)
    return last


def _insert_summary_row(db_path: Path, project_id: str) -> str:
    """往隔离 wb.db 插一条最小总结行。

    scope 必须写 video（repo.summary_latest 的默认值）；写 project 会让
    _export_project_notes 报「这个项目还没有可导出的总结」。
    """
    summary_id = "sum_probe_%d" % os.getpid()
    content = {
        "one_line": "frozen mcp probe",
        "summary_md": "## probe",
        "key_points": ["probe point"],
    }
    conn = sqlite3.connect(str(db_path), timeout=30)
    try:
        conn.execute(
            "INSERT INTO wb_summary (id, project_id, collection_id, scope, role, version,"
            " content_md, content_json, model, usage_json, status, created_at)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                summary_id,
                project_id,
                None,
                "video",
                "probe",
                1,
                "# probe",
                json.dumps(content, ensure_ascii=False),
                "probe-model",
                "{}",
                "succeeded",
                time.strftime("%Y-%m-%dT%H:%M:%S"),
            ),
        )
        conn.commit()
    finally:
        conn.close()
    return summary_id


def _child_env(home: Path) -> dict[str, str]:
    """干净环境：删掉 WB_BUNDLED_FFMPEG_DIR（真验冻结态同级 ../ffmpeg/bin 自动探测）。"""
    env = dict(os.environ)
    env.pop("WB_BUNDLED_FFMPEG_DIR", None)
    env.update(
        {
            "PYTHONIOENCODING": "utf-8",
            "WB_DEFAULT_LANGUAGE": "en-US",
            "HOME": str(home),
            "USERPROFILE": str(home),
            "APPDATA": str(home / "AppData" / "Roaming"),
        }
    )
    return env


def _run_leg(
    label: str,
    argv: list[str],
    leg_dir: Path,
    *,
    full: bool,
    demo: Path | None,
    check: Callable[[str, bool, str], None],
    listening_ports: Callable[[set[int]], list[tuple[int, str]]],
    process_tree: Callable[[int], set[int]],
    pid_alive: Callable[[int], bool],
) -> dict[str, Any]:
    leg: dict[str, Any] = {
        "label": label,
        "ok": False,
        "tools": 0,
        "publish_tools": 0,
        "ffmpeg_source": "",
        "language": "",
        "project_id": "",
        "candidate_id": "",
        "fcpxml_bytes": 0,
        "note_md_bytes": 0,
        "tcp_listeners": [],
        "exit_code": None,
        "orphans": [],
        "error": "",
    }
    leg_dir.mkdir(parents=True, exist_ok=True)
    (leg_dir / "AppData" / "Roaming").mkdir(parents=True, exist_ok=True)
    cfg = leg_dir / "workbench.json"  # 故意不建：只有不存在才算纯净首启
    try:
        session = _Session(argv + ["--config", str(cfg)], _child_env(leg_dir), leg_dir)
    except ProbeError as exc:
        # 起不来就当场判红并返回：不能让异常冒到调用方把整份验收脚本带崩。
        leg["error"] = str(exc)
        check(f"{label} 能拉起 MCP 进程", False, str(exc))
        return leg
    tree: set[int] = set()
    try:
        tree = process_tree(session.proc.pid)
        init = session.request(
            "initialize",
            {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "probe-frozen-mcp", "version": "1"},
            },
            timeout=180,
        )
        proto = str((init or {}).get("protocolVersion") or "")
        check(f"{label} initialize 协议版本回声", proto == PROTOCOL_VERSION, f"got={proto}")
        session.notify("notifications/initialized")
        pong = session.request("ping", {}, timeout=60)
        check(f"{label} ping 正常返回", isinstance(pong, dict), repr(pong)[:120])
        names = [
            str(item.get("name") or "")
            for item in ((session.request("tools/list", {}, timeout=60) or {}).get("tools") or [])
            if isinstance(item, dict)
        ]
        publish = [name for name in names if "publish" in name.lower()]
        leg["tools"] = len(names)
        leg["publish_tools"] = len(publish)
        check(f"{label} tools/list 恰好 {EXPECTED_TOOLS} 个工具", len(names) == EXPECTED_TOOLS, str(names))
        check(f"{label} tools/list 零 publish.* 工具", not publish, json.dumps(publish, ensure_ascii=False))
        is_error, info = session.call_tool("get_workbench_info", {}, timeout=180)
        leg["ffmpeg_source"] = _pick(info, "ffmpeg_source")
        leg["language"] = _pick(info, "language")
        check(
            f"{label} get_workbench_info 非 isError",
            not is_error,
            json.dumps(info, ensure_ascii=False)[:200],
        )
        check(
            f"{label} get_workbench_info ffmpeg_source==bundled",
            leg["ffmpeg_source"] == "bundled",
            f"ffmpeg_source={leg['ffmpeg_source']}",
        )
        check(
            f"{label} get_workbench_info language==en-US",
            leg["language"] == "en-US",
            f"language={leg['language']}",
        )
        if full:
            _workbench_flow(session, label, leg, cfg, demo, check)
        listeners = listening_ports(process_tree(session.proc.pid))
        leg["tcp_listeners"] = [[int(port), str(pid)] for port, pid in listeners]
        check(f"{label} 运行期零 TCP 监听端口", not listeners, json.dumps(leg["tcp_listeners"]))
    except ProbeError as exc:
        leg["error"] = str(exc)
        tail = "".join(session.stderr_tail[-4:])
        check(f"{label} 全程无协议污染/超时", False, str(exc) + " | stderr: " + tail)
    finally:
        rc = session.finish()
        leg["exit_code"] = rc
        check(f"{label} stdin EOF 后退出码 0", rc == 0, f"rc={rc}")
        time.sleep(0.5)
        orphans = sorted(pid for pid in (tree or process_tree(session.proc.pid)) if pid_alive(pid))
        leg["orphans"] = orphans
        check(f"{label} 退出后零孤儿进程", not orphans, json.dumps(orphans))
    leg["ok"] = (
        not leg["error"]
        and leg["exit_code"] == 0
        and not leg["orphans"]
        and not leg["tcp_listeners"]
        and leg["tools"] == EXPECTED_TOOLS
        and leg["publish_tools"] == 0
    )
    return leg


def _workbench_flow(
    session: _Session,
    label: str,
    leg: dict[str, Any],
    cfg: Path,
    demo: Path | None,
    check: Callable[[str, bool, str], None],
) -> None:
    """腿 1 的业务闭环：入库 → 在册 → 冷启动引导 → 切片交付 → 笔记导出。"""
    if demo is None:
        check(f"{label} demo_intro.mp4 可用", False, "随包 sidecar 与仓库源都没有这份素材")
        return
    is_error, ingested = session.call_tool("ingest_video", {"file_path": str(demo)}, timeout=300)
    project_id = str(ingested.get("project_id") or "")
    leg["project_id"] = project_id
    check(
        f"{label} ingest_video 返回非空 project_id",
        (not is_error) and bool(project_id),
        json.dumps(ingested, ensure_ascii=False)[:200],
    )
    if not project_id:
        return
    is_error, detail = session.call_tool("get_project", {"project_id": project_id}, timeout=120)
    project = detail.get("project") if isinstance(detail.get("project"), dict) else {}
    check(
        f"{label} get_project 项目在册",
        (not is_error) and str(project.get("id") or project_id) == project_id,
        json.dumps(detail, ensure_ascii=False)[:200],
    )
    is_error, listing = session.call_tool("list_projects", {"limit": 50}, timeout=120)
    ids = {
        str(item.get("id") or item.get("project_id") or "")
        for item in (listing.get("items") or [])
        if isinstance(item, dict)
    }
    check(
        f"{label} list_projects 含刚入库的 demo 项目",
        (not is_error) and project_id in ids,
        f"total={listing.get('total')} ids={sorted(ids)[:5]}",
    )
    is_error, summary = session.call_tool("summarize_video", {"project_id": project_id}, timeout=120)
    next_action = str(summary.get("next_action") or "")
    check(
        f"{label} summarize_video（未配 LLM）返回非空 next_action",
        bool(next_action),
        f"isError={is_error} next_action={next_action[:120]}",
    )
    is_error, created = session.call_tool(
        "extract_clips",
        {
            "project_id": project_id,
            "mode": "create",
            "kind": "highlight",
            "start_ms": 0,
            "end_ms": 2000,
            "title": "probe",
        },
        timeout=120,
    )
    candidate_id = str(created.get("candidate_id") or "")
    leg["candidate_id"] = candidate_id
    check(
        f"{label} extract_clips mode=create 返回 candidate_id",
        (not is_error) and bool(candidate_id),
        json.dumps(created, ensure_ascii=False)[:200],
    )
    if candidate_id:
        is_error, delivered = session.call_tool(
            "export_nle",
            {
                "project_id": project_id,
                "channel": "fcpxml",
                "candidate_id": candidate_id,
                "wait_seconds": 30,
            },
            timeout=180,
        )
        delivered = _settle(session, delivered)
        result = delivered.get("result") if isinstance(delivered.get("result"), dict) else delivered
        path = str(result.get("path") or "")
        size = Path(path).stat().st_size if path and Path(path).is_file() else 0
        leg["fcpxml_bytes"] = size
        check(
            f"{label} export_nle fcpxml 导出成功且文件非空",
            (not is_error) and path.lower().endswith(".fcpxml") and size > 0,
            f"path={path} bytes={size}",
        )
    db_path = cfg.parent / "wb.db"
    try:
        _insert_summary_row(db_path, project_id)
        check(f"{label} 隔离 wb.db 写入测试总结行", True, str(db_path))
    except (sqlite3.Error, OSError) as exc:
        check(f"{label} 隔离 wb.db 写入测试总结行", False, repr(exc))
    is_error, note = session.call_tool(
        "export_markdown_note",
        {"project_id": project_id, "include_frames": False, "format": "folder"},
        timeout=180,
    )
    md_path = str(note.get("markdown_path") or "")
    md_bytes = Path(md_path).stat().st_size if md_path and Path(md_path).is_file() else 0
    leg["note_md_bytes"] = md_bytes
    check(
        f"{label} export_markdown_note 导出 .md 非空",
        (not is_error) and md_path.lower().endswith(".md") and md_bytes > 0,
        f"path={md_path} bytes={md_bytes}",
    )


def run_frozen_mcp_probe(
    resources_dir: Path,
    *,
    repo_root: Path,
    check: Callable[[str, bool, str], None],
    listening_ports: Callable[[set[int]], list[tuple[int, str]]],
    process_tree: Callable[[int], set[int]],
    pid_alive: Callable[[int], bool],
) -> dict[str, Any]:
    """跑两条腿（sidecar 直拉 / cmd 壳），把读数汇总成 dict 交给 artifacts["frozen_mcp"]。"""
    resources_dir = Path(resources_dir)
    repo_root = Path(repo_root)
    work = repo_root / "build" / "accept" / "phase3_s4" / ("mcp-probe-%d" % os.getpid())
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True, exist_ok=True)
    sidecar = resources_dir / "sidecar" / "VideoWorkbenchSidecar.exe"
    shim = resources_dir / "videoworkbench-mcp.cmd"
    demo = None
    for candidate in (
        resources_dir
        / "sidecar"
        / "_internal"
        / "video_workbench"
        / "resources"
        / "demo"
        / DEMO_MP4,
        repo_root / "video_workbench" / "resources" / "demo" / DEMO_MP4,
    ):
        if candidate.is_file():
            demo = candidate
            break
    summary: dict[str, Any] = {
        "work_dir": str(work),
        "demo": str(demo or ""),
        "legs": {},
        "ok": False,
    }
    try:
        check("冻结态 resources/sidecar/VideoWorkbenchSidecar.exe 存在", sidecar.is_file(), str(sidecar))
        check("冻结态 resources/videoworkbench-mcp.cmd 存在", shim.is_file(), str(shim))
        if sidecar.is_file():
            summary["legs"]["sidecar"] = _run_leg(
                "腿1 sidecar",
                [str(sidecar), "--mcp"],
                work / "leg1",
                full=True,
                demo=demo,
                check=check,
                listening_ports=listening_ports,
                process_tree=process_tree,
                pid_alive=pid_alive,
            )
        if shim.is_file() and sidecar.is_file():
            summary["legs"]["cmd"] = _run_leg(
                "腿2 cmd 壳",
                ["cmd.exe", "/c", str(shim)],
                work / "leg2",
                full=False,
                demo=demo,
                check=check,
                listening_ports=listening_ports,
                process_tree=process_tree,
                pid_alive=pid_alive,
            )
    finally:
        shutil.rmtree(work, ignore_errors=True)
    summary["ok"] = bool(summary["legs"]) and all(
        leg.get("ok") for leg in summary["legs"].values()
    )
    return summary


# ------------------------------------------------------- 独立 CLI 的自带实现


def _listening_ports(pids: set[int]) -> list[tuple[int, str]]:
    """{pid} 里有哪些 TCP LISTENING 端口；只吃 netstat，不引第三方。"""
    try:
        proc = subprocess.run(
            ["netstat", "-ano"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    rows: list[tuple[int, str]] = []
    for line in (proc.stdout or "").splitlines():
        parts = line.split()
        if len(parts) < 5 or parts[0].upper() != "TCP" or parts[3].upper() != "LISTENING":
            continue
        try:
            port = int(parts[1].rsplit(":", 1)[1])
            pid = int(parts[4])
        except (ValueError, IndexError):
            continue
        if pid in pids:
            rows.append((port, str(pid)))
    return rows


def _process_tree(root_pid: int) -> set[int]:
    """整棵进程树；psutil 不在就退化成根进程（孤儿判据仍按 pid_alive 过滤）。"""
    pids = {root_pid}
    try:
        import psutil  # type: ignore

        pids.update(child.pid for child in psutil.Process(root_pid).children(recursive=True))
    except Exception:  # noqa: BLE001 - 没装 psutil / 进程已退都按退化处理
        pass
    return pids


def _pid_alive(pid: int) -> bool:
    try:
        import psutil  # type: ignore

        return bool(psutil.pid_exists(int(pid)))
    except Exception:  # noqa: BLE001
        proc = subprocess.run(
            ["tasklist", "/FI", "PID eq %d" % int(pid), "/NH"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
        )
        return str(int(pid)) in (proc.stdout or "")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="冻结态 MCP 探针（sidecar 直拉 + cmd 壳两条腿）")
    parser.add_argument("--resources", required=True, help="打包目录下的 resources/")
    parser.add_argument("--repo-root", default=str(Path(__file__).resolve().parents[1]))
    parser.add_argument("--json-out", default="", help="可选：把判据与读数落成 JSON")
    args = parser.parse_args(argv)
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001 - 老终端没有 reconfigure 就算了
            pass
    rows: list[dict[str, Any]] = []

    def check(name: str, ok: bool, note: str = "") -> None:
        rows.append({"name": name, "ok": bool(ok), "note": note})
        print(("PASS " if ok else "FAIL ") + name + ("  " + note if note else ""), flush=True)

    summary = run_frozen_mcp_probe(
        Path(args.resources),
        repo_root=Path(args.repo_root),
        check=check,
        listening_ports=_listening_ports,
        process_tree=_process_tree,
        pid_alive=_pid_alive,
    )
    if args.json_out:
        Path(args.json_out).write_text(
            json.dumps({"checks": rows, "frozen_mcp": summary}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
    ok = bool(rows) and all(item["ok"] for item in rows)
    print("VERDICT " + ("PASS" if ok else "FAIL"), flush=True)
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
