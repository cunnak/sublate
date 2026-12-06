"""专用零 GPL Sidecar 的打包入口（S3）。

## 为什么不能直接用 `desktop.py` 当 PyInstaller 入口

`video_workbench/desktop.py` 第 35 行顶层 `import webview`，第 40 行
`from bili_scribe.desktop import ...`。S3 的专用 Sidecar 要**把 webview / pythonnet /
clr_loader / WebView2Loader 全部排除**（它们属于 pywebview + .NET 桥那一侧，而
Electron 壳自己带 Chromium，再背一份 WebView2 没有意义）。入口一旦顶层 import
webview，`excludes=["webview"]` 就只剩一句空话：打包当场报
`ModuleNotFoundError: No module named 'webview'`。

所以这个文件是**同一个派发语义的零窗口副本**：

| 子入口 | 干什么 | 谁在调它 |
|---|---|---|
| `--asr-worker <spec>` | ASR 子进程 | `core/transcriber.py` 的 `_worker_command()`（冻结态拼 `[sys.executable, "--asr-worker", spec]`） |
| `--ytdlp <args…>` | 内置 yt-dlp 子进程 | `core/downloader.py` 的 `find_ytdlp()`（冻结态返回 `"<exe> --ytdlp"`） |
| `--sidecar-pipe <PIPE> [--config PATH]` | Named Pipe JSON-RPC 服务端 | Electron 主进程 `desktop/electron/main.ts` |
| `--mcp [--config PATH]` | MCP stdio JSON-RPC 服务端（双向 fd 0/1/2） | 任意 MCP 客户端 / `videoworkbench-mcp.cmd` |
| `--check [--config PATH]` | 无窗口健康检查，输出含 `"ok": true` 的 JSON | `scripts/build_desktop_release.py` / CI |
| `--roles [--config PATH]` | 离线打印角色名单与真源，落 `wb-roles.json` | 同上 |

## 三条必须守住的口径

1. **`_bind_stdio()` 只给单向管道型子入口**（`--asr-worker` / `--ytdlp`），
   **`_bind_mcp_stdio()` 给 `--mcp`**。前两者的 stdout
   是父进程逐行读的协议通道；一旦被 `_ensure_streams()` 接进 `video-workbench.log`，
   父进程的管道永远收不到进度行，现场表现是「下载结束但没找到产物」。
2. **`_ensure_streams()` 只兜底其余入口**，且**不碰 `--sidecar-pipe`**：那条链路的
   输出语义属于 Named Pipe，抢占 stdout 只会在排障时制造第二个真相。
3. **零 `webview`、零 `bili_scribe.desktop` 导入**，连间接的都算。判据是
   `tests/wb/test_sidecar_entry.py` 里那条 `sys.modules["webview"] = None` 的隔离用例。

`_hide_console_children()` / `_bind_stdio()` / `_ensure_streams()` / `_emit_json()`
与 `desktop.py` 的同名函数是**有意重复**：它们是「入口壳」的一部分，而两个入口的
依赖面被刻意切开了（一个有 webview，一个没有）。为了复用去 import `desktop` 等于
把 webview 又拖回来，那正是本文件要避免的事。

## 只支持两种调用形态：`python -m` 与冻结态

    python -m video_workbench.sidecar_entry --check      # ✅ 开发态
    VideoWorkbenchSidecar.exe --check                     # ✅ 冻结态
    python video_workbench/sidecar_entry.py --check       # ❌ 不支持，也不打算支持

第三种会在 `from video_workbench import APP_NAME` 上抛 `ImportError`——因为当脚本直跑时
仓库根不在 `sys.path` 上。**这是刻意的，不要补 `sys.path` 引导。**

理由不是「懒得补」，而是三条契约：

1. 真实入口只有 `--sidecar-pipe`（Electron 子进程）、`--ytdlp`、`--asr-worker`，
   它们全部是冻结态或 `python -m` 形态；脚本直跑这条路**没有任何调用方**。
2. `asr_worker.py` 里那段 `if __package__ in (None, "")` 引导是因为它**真有**被当脚本
   跑过的历史路径。`sidecar_entry` 没有那段历史，补上等于给一个不存在的调用方式加兼容层。
3. 更重要的：补了之后「`python video_workbench/sidecar_entry.py` 能用」会变成一个事实，
   下一个人就会以为这是受支持入口并依赖它——可它在 PyInstaller 外的 `sys.path` 与冻结态
   不一致，行为本来就不等价。**留一个明确的报错，比留一个半可用入口好。**
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import traceback
from pathlib import Path
from typing import Any

from video_workbench import APP_NAME, __version__

#: 子进程入口的标志位：Windows 上「没有控制台」的父进程起「控制台子系统」的子进程
#: （ffmpeg.exe 就是），系统会给它新开一个黑窗口。CREATE_NO_WINDOW 让子进程照常跑、
#: 不建窗口。数值与 `desktop.py` 同一个来源（winbase.h 的 CREATE_NO_WINDOW）。
_CREATE_NO_WINDOW = 0x08000000


# ============================================================ 打包态判定


def _frozen() -> bool:
    """是不是在打包好的 exe 里跑（PyInstaller 会设 `sys.frozen`）。"""
    return bool(getattr(sys, "frozen", False))


# ============================================================ 子进程窗口


def _hide_console_children() -> None:
    """打包态统一给子进程加 CREATE_NO_WINDOW（源码态不动，方便调试看输出）。"""
    if os.name != "nt" or not _frozen():
        return
    import subprocess

    if getattr(subprocess.Popen, "_wb_no_window", False):
        return
    original = subprocess.Popen.__init__

    def patched(self, *args, **kwargs):  # noqa: ANN001
        flags = int(kwargs.get("creationflags") or 0)
        kwargs["creationflags"] = flags | _CREATE_NO_WINDOW
        return original(self, *args, **kwargs)

    subprocess.Popen.__init__ = patched  # type: ignore[method-assign]
    subprocess.Popen._wb_no_window = True  # type: ignore[attr-defined]


# ============================================================ 流


def _bind_stdio() -> None:
    """把 stdout/stderr 接回真正的句柄 1/2，不接日志文件。

    子进程入口（`--ytdlp` / `--asr-worker`）的输出是给父进程读的管道。窗口程序在
    PyInstaller 下 `sys.stdout` 可能是 None；若走 `_ensure_streams()` 会把输出重定向进
    `video-workbench.log`，父进程的管道就永远收不到进度行。
    """
    import io

    for name, fd in (("stdout", 1), ("stderr", 2)):
        try:
            stream = io.TextIOWrapper(
                io.FileIO(fd, "w", closefd=False),
                encoding="utf-8",
                errors="replace",
                line_buffering=True,
            )
        except OSError:
            stream = open(os.devnull, "w", encoding="utf-8")
        setattr(sys, name, stream)


def _bind_mcp_stdio() -> None:
    """把 fd 0/1/2 三条腿都接到真句柄上，给 `--mcp` 用。

    与 `_bind_stdio()` 的差别只有一处，但那一处是决定性的：**stdin 也要绑**。
    MCP 的 `stdio` 传输是双向的，服务端要从 fd 0 读 JSON-RPC 行；`_bind_stdio()` 只管
    写出去的那两个 fd，它治的是「父进程收不到进度行」，不管「服务端读不到请求」。

    三个具体理由：

    1. **冻结态 `console=False` 下 `sys.stdin` 是 `None`**。`sys.stdin.readline()` 当场
       `AttributeError`，而 MCP 客户端只会看到「连上了但不回话」，排查方向全错。
    2. **`closefd=False` 不能省**：`TextIOWrapper` 默认会在被 GC 时关掉底层 fd。服务端
       退出那一刻关掉 fd 0，在某些启动器下会让父进程的写端收到一个假的 `EPIPE`。
    3. **stdout 必须只跑 JSON 行**。所以这里给 fd 1 的编码/错误策略与 fd 2 一致，但
       绝不把任何日志接进 stdout——`logging` 的 StreamHandler 默认就指 stdout，
       `mcp_server` 侧必须显式给 `sys.stderr`，这条绑定只保证「有地方可写」。

    `errors="replace"` 而不是 `"strict"`：非 UTF-8 字节宁可变成替换符让这一行 JSON
    解析失败（客户端会报 -32700），也不要在读线程里抛 `UnicodeDecodeError` 把整个
    服务端带走。
    """
    import io

    for name, fd, mode in (("stdin", 0, "r"), ("stdout", 1, "w"), ("stderr", 2, "w")):
        try:
            stream = io.TextIOWrapper(
                io.FileIO(fd, mode, closefd=False),
                encoding="utf-8",
                errors="replace",
                line_buffering=True,
            )
        except OSError:
            # fd 不可用（被父进程关掉）：stdin 给一个立刻 EOF 的空流，
            # 让 `mcp_server` 走「stdin EOF → 优雅退出」那条正常回收路径，
            # 而不是在 `sys.stdin is None` 上抛异常。
            stream = open(os.devnull, mode, encoding="utf-8")
        setattr(sys, name, stream)


def _ensure_streams() -> None:
    """打包态把 stdout/stderr 接到日志文件（**只给非管道入口兜底**）。

    窗口程序（`console=False`）没有控制台，PyInstaller 给的可能是 `None`，也可能是
    一个「收下但不显示」的流。后者更坏：判 `is None` 会放行，日志文件永远不生成，
    而恰恰是打包态最需要它。所以判据是**打包态就接管**。

    调用点受控：`main()` 只在 `--check` / `--roles` / 无参这几种非管道入口调它。
    """
    if not _frozen() and sys.stdout is not None and sys.stderr is not None:
        return
    try:
        base = Path(sys.executable).resolve().parent if _frozen() else Path.cwd()
        log = open(base / "video-workbench.log", "a", encoding="utf-8", buffering=1)
    except OSError:
        import tempfile

        log = open(
            Path(tempfile.gettempdir()) / "video-workbench.log", "a", encoding="utf-8", buffering=1
        )
    if sys.stdout is None or _frozen():
        sys.stdout = log
    if sys.stderr is None or _frozen():
        sys.stderr = log
    print(f"\n=== {APP_NAME} Sidecar 启动 {time.strftime('%Y-%m-%d %H:%M:%S')} ===", flush=True)


# ============================================================ 结果出口


def _emit_json(payload: dict[str, Any], *, name: str = "wb-check.json") -> str:
    """把 `--check` / `--roles` 的结果交出去，返回落盘路径（只打印了就是空串）。

    打包成 windowed exe 之后 **没有 stdout**：`print` 静默丢失，`--check` 就只剩
    退出码，脚本没法核「几条 RPC、依赖齐不齐」。所以打包态**一律同时落文件**
    （exe 旁边 `wb-check.json` / `wb-roles.json`），让自检在两种形态下都可用。
    """
    line = json.dumps(payload, ensure_ascii=False)
    target = Path(sys.executable).resolve().parent / name
    wrote = ""
    if _frozen():
        try:
            target.write_text(line + "\n", encoding="utf-8")
            wrote = str(target)
        except OSError:
            wrote = ""
    out = sys.stdout
    if out is not None:
        try:
            print(line)
            return wrote
        except (OSError, ValueError):  # 控制台被关掉 / 被重定向到坏句柄
            pass
    if wrote:
        return wrote
    try:
        target.write_text(line + "\n", encoding="utf-8")
    except OSError:
        return ""
    return str(target)


# ============================================================ 体检 / 角色


def _check(config_path: str | None = None) -> int:
    """`--check`：不开窗口，只验证「服务能不能装配起来、命令表有几条」。

    `config_path` 必须一路传进来：验收要能用临时配置跑（不碰用户真实库）。
    """
    from video_workbench.app.service import WorkbenchService

    try:
        service = WorkbenchService(config_path=config_path)
        info = service.app_info()
        # 干净机器上第一屏会看到什么（onboard 五件事）。纯只读，不下载不联网。
        try:
            onboard = service.app_onboard()
        except Exception as exc:  # noqa: BLE001 - 体检挂了不该让自检整体失败
            onboard = {"error": str(exc)}
        payload = {
            "ok": True,
            "entry": "sidecar",
            "version": __version__,
            "info": info,
            "rpc": service.router.names(),
            "jobs": [j.get("id") for j in service.jobs.list(limit=5)],
            "onboard": {
                "total": onboard.get("total"),
                "ok_count": onboard.get("ok_count"),
                "ready": onboard.get("ready"),
                "steps": [s.get("id") for s in (onboard.get("steps") or [])],
            },
        }
        service.close()
    except Exception as exc:  # noqa: BLE001
        _emit_json(
            {"ok": False, "entry": "sidecar", "error": str(exc), "trace": traceback.format_exc()}
        )
        return 1
    _emit_json(payload)
    return 0


def _roles(config_path: str | None = None) -> int:
    """`--roles`：离线打印角色名单与各自真源，不开窗口、不联网、不写配置。

    包内那 6 篇 txt 真源是**运行期**从 `_internal/.../prompts` 读的，构建脚本只能
    证明「字节进包了」，证明不了「冻结态真读到了、绑对了角色」。窗口子系统没有
    stdout，所以结果落到 exe 旁边的 `wb-roles.json`，脚本只读这一个文件。

    `prompt_sha8` 就是包内那一份的哈希：与仓库侧的 sha 对得上，才说明
    「冻结包跑的提示词 == 仓库里的那一版」。

    这里**不装配 `WorkbenchService`**（装配会建库、建 `logs/`、连带写 sidecar）：
    这条命令只想读一份角色名单。载荷走 `roles_payload` —— 与设置页 `summary.roles`
    同一个 owner，不是第二份真源。
    """
    from video_workbench.app.service import roles_payload
    from video_workbench.config import WorkbenchConfig

    try:
        data = roles_payload(WorkbenchConfig.load(config_path))
    except Exception as exc:  # noqa: BLE001 - 自检失败也要给出可 grep 的形状
        _emit_json({"ok": False, "what": "roles", "error": str(exc)}, name="wb-roles.json")
        return 1
    rows = list(data.get("roles") or [])
    payload = {
        "ok": True,
        "entry": "sidecar",
        "what": "roles",
        "count": len(rows),
        "default": data.get("default"),
        "retired": list(data.get("retired") or []),
        "roles": [
            {
                "key": r.get("key"),
                "name": r.get("name"),
                "passes": r.get("passes"),
                "prompt_source": r.get("prompt_source"),
                "prompt_bytes": r.get("prompt_bytes"),
                "prompt_sha8": r.get("prompt_sha8"),
            }
            for r in rows
        ],
    }
    _emit_json(payload, name="wb-roles.json")
    return 0


# ============================================================ 管道型子入口


def _run_asr_worker(argv: list[str]) -> int:
    """`--asr-worker <spec>`：ASR 子进程的入口。

    不开窗、不建服务、不读配置——worker 只认 spec 文件。走这里而不是另做一个 exe，
    是为了只打一个产物、只维护一套依赖。
    """
    if not argv:
        print("--asr-worker 需要 spec 文件路径", file=sys.stderr or sys.stdout)
        return 2
    from video_workbench.workers import asr_worker

    return asr_worker.main(argv)


def _run_ytdlp(argv: list[str]) -> int:
    """`--ytdlp <args…>`：内置 yt-dlp 子进程的入口。

    打包后没有独立的 python.exe：`sys.executable -m yt_dlp` 会把主程序自己再拉起来
    一遍（窗口一闪、yt-dlp 压根没跑），所以下载子进程走这里。
    """
    try:
        from yt_dlp import main as ytdlp_main
    except Exception as exc:  # noqa: BLE001 - 缺依赖要当场说清楚
        print(f"yt-dlp 不可用：{exc}", file=sys.stderr or sys.stdout)
        return 2
    return int(ytdlp_main(argv) or 0)


def _run_mcp(argv: list[str]) -> int:
    """`--mcp [--config PATH]`：MCP stdio 服务端入口。

    **延迟 import** 有两个理由，缺一不可：

    1. 零依赖约束：`mcp_server` 是纯 stdlib 实现，但它会 import 服务层，
       而 `--ytdlp` / `--asr-worker` 这两条热路径不该为它付任何启动成本。
    2. 本文件是「零 webview / 零 bili_scribe.desktop」的入口壳，import 面越小越好；
       `tests/wb/test_sidecar_entry.py` 的 AST 锁会把任何新增的顶层 import 摊开看。

    `argv` 是**原样透传**（含 `--config`）：`argparse` 不在这里解析，因为 MCP 的
    参数集合归 `mcp_server.main` 自己拥有——两边各解析一次，迟早出现「一边认、一边不认」。
    """
    from video_workbench import mcp_server

    return int(mcp_server.main(argv) or 0)


# ============================================================ 派发


def main(argv: list[str] | None = None) -> int:
    """按 `argv[0]` 分派到 5 个子入口之一。

    顺序有意：**管道型子入口的判定必须早于 `argparse` 与 `_ensure_streams()`**，
    否则 `--ytdlp --version` 这种「把别人的参数原样往下传」的调用会被 argparse 拦下。
    """
    raw = list(sys.argv[1:] if argv is None else argv)

    # 一进来就收拾子进程的窗口：所有入口（含 GUI 侧）都要。
    _hide_console_children()

    if raw and raw[0] == "--asr-worker":
        _bind_stdio()
        return _run_asr_worker(raw[1:])
    if raw and raw[0] == "--ytdlp":
        _bind_stdio()
        return _run_ytdlp(raw[1:])
    # `--mcp` 与上面两条同族：**双向** stdio 协议入口，必须早于 `_ensure_streams()`
    # （它会把 stdout 接进日志文件，JSON-RPC 应答就再也出不去）与 `argparse`
    # （它不认识 `--mcp`，会直接 `SystemExit(2)`）。
    if raw and raw[0] == "--mcp":
        _bind_mcp_stdio()
        return _run_mcp(raw[1:])

    # 剩下三种都不吃管道：`--check` / `--roles` 要 stdout，`--sidecar-pipe` 的输出
    # 语义属于 Named Pipe，一律不接管（接管只会制造第二个真相）。
    if not (raw and raw[0] == "--sidecar-pipe"):
        _ensure_streams()

    parser = argparse.ArgumentParser(
        prog="VideoWorkbenchSidecar",
        description=f"{APP_NAME} 专用 Sidecar（零 webview / 零 bili_scribe.desktop）",
    )
    parser.add_argument(
        "--config",
        default=None,
        help="配置文件路径（默认 ~/.video-workbench/workbench.json）",
    )
    parser.add_argument("--check", action="store_true", help="只做装配自检，不开窗口")
    parser.add_argument(
        "--roles",
        action="store_true",
        help="离线打印角色名单与真源（写 exe 旁的 wb-roles.json）",
    )
    parser.add_argument(
        "--sidecar-pipe",
        default=None,
        metavar="PIPE",
        help="以 Named Pipe sidecar 模式运行（PIPE 为 wb-rpc-<pid>-<hex8>，不开窗口）",
    )
    args = parser.parse_args(raw)

    if args.check:
        return _check(args.config)

    if args.roles:
        return _roles(args.config)

    if args.sidecar_pipe:
        from video_workbench.app.sidecar import serve_pipe

        return serve_pipe(args.sidecar_pipe, args.config)

    parser.print_help(file=sys.stderr or sys.stdout)
    return 2


if __name__ == "__main__":  # pragma: no cover
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    raise SystemExit(main())
