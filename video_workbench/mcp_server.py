"""MCP stdio 服务端：把工作台的 RPC 面翻译成 12 个 MCP 工具。

为什么另起一个文件、而不是给桌面壳加个开关：MCP 客户端（Claude Desktop / Cursor /
Codex）只会用 stdio 拉起子进程、逐行读写 JSON-RPC，它们既不会载入 pywebview，也不会
连 Named Pipe。桌面壳那条链路（desktop.py + --sidecar-pipe）已经按"零端口、只走管道"
定死，所以面向 Agent 生态的入口必须是另一条独立进程：
python -m video_workbench.mcp_server，或打包后的 VideoWorkbenchSidecar.exe --mcp。

三条硬约束，改这个文件前先读：

1. 零第三方依赖、零 TCP 监听。只用标准库，且只碰 stdin/stdout/stderr。
   "顺手起个本地 HTTP 方便调试"会直接破坏 7.1 的第一条不变量。
2. stdout 只准出现合法 JSON-RPC 行。日志一律走 stderr——stdout 里混一行 print
   就会让客户端把整条连接判成协议错误，而且错得很随机（取决于谁先刷缓冲）。
3. 薄映射，不重写业务。每个工具只做三件事：参数改名、调
   service.router.dispatch、把返回包成 MCP 的 content/structuredContent。校验、
   状态机、并发规则全在 app/service.py 里，这里再判一次就有两套真源，改一处漏一处。

懒装配：initialize / tools/list / ping 不建库、不写盘。客户端启动时先握手再列工具，
如果握手就顺手装配服务，那么"只是想看看有哪些工具"的客户端也会在用户机器上落一个
数据库和 logs 目录。真正要干活的第一次调用才
WorkbenchService(config_path=..., picker=None)。

零孤儿进程：下载/转录/总结背后是 ffmpeg / asr_worker / yt-dlp 子进程。客户端断开时
通常只是关掉 stdin，进程收不到任何信号；所以 stdin EOF、KeyboardInterrupt、SIGTERM
三条路都要把本进程创建过的 job 全部 cancel，再 service.close()。漏掉这一步，用户会在
任务管理器里看到一堆僵着的 ffmpeg。
"""

from __future__ import annotations

import json
import signal
import sys
import time
from typing import Any, Callable

from . import __version__
from .config import SUMMARY_LANGUAGES

#: MCP 服务名（客户端会把它显示在工具面板上）。
SERVER_NAME = "videoworkbench-mcp"

#: 支持的协议版本。客户端传入其中之一就原样回声，否则回落到第一个。
PROTOCOL_VERSIONS = ("2024-11-05", "2025-03-26")
DEFAULT_PROTOCOL_VERSION = PROTOCOL_VERSIONS[0]

#: 轮询粒度与 wait_seconds 硬上限（对齐施工单：0.25s / 120s）。
POLL_INTERVAL = 0.25
MAX_WAIT_SECONDS = 120.0

#: 终态。到了这三个状态就不再轮询。
TERMINAL_STATUSES = frozenset({"succeeded", "failed", "canceled"})

_USAGE = "usage: python -m video_workbench.mcp_server [--config PATH]"

#: 业务错误 → 一句可执行的下一步。用户看到的不是"出错了"，而是"接下来做什么"。
NEXT_ACTIONS = {
    "VALIDATION": "Fix the arguments and call the tool again.",
    "NOT_FOUND": "Call list_projects for a valid project_id, or get_job_status for a job_id.",
    "CONFLICT": "Resolve the reported conflict (for example transcribe first), then retry.",
    "UNSUPPORTED": "This backend does not expose that operation; check get_workbench_info.",
    "INTERNAL": "Check the server stderr log, then retry.",
    "LLM_NOT_CONFIGURED": "Configure the model endpoint in the workbench settings, then retry.",
    "CANCELED": "The job was canceled; start it again if it is still needed.",
    "INTERRUPTED": "The job was interrupted; call the same tool again to restart it.",
    "PROCESS_FAILED": "Inspect the job error message and the stderr log, then retry.",
    "IO": "Check the path and the free space, then retry.",
    "NETWORK": "Check the network connection, then retry.",
    "RATE_LIMITED": "Wait a moment, then retry.",
}
DEFAULT_NEXT_ACTION = "Inspect the error and retry only when 'retryable' is true."


class _InvalidParams(Exception):
    """参数不合法 → JSON-RPC -32602。"""


class _MethodNotFound(Exception):
    """未知方法 → JSON-RPC -32601。"""


class _BusinessError(Exception):
    """业务错误：service 返回 ok=False。要包成 isError=true 的工具结果。"""

    def __init__(self, error: dict[str, Any]) -> None:
        super().__init__(str(error.get("message") or "business error"))
        self.error = error if isinstance(error, dict) else {}


class _UsageError(Exception):
    """命令行参数不合法。"""


# ------------------------------------------------------------------ 日志


def log(message: str) -> None:
    """所有日志写 stderr。stdout 是协议通道，一个字节都不许污染。"""
    stream = sys.stderr
    if stream is None:
        return
    try:
        stream.write(message.rstrip() + "\n")
        stream.flush()
    except (OSError, ValueError):
        pass


# ------------------------------------------------------------ schema 工具


def _str(desc: str) -> dict[str, Any]:
    """字符串参数。"""
    return {"type": "string", "description": desc}


def _int(desc: str, minimum: int | None = None, maximum: int | None = None) -> dict[str, Any]:
    """整数参数。给了上下界就写进 schema，客户端能据此提前拦。"""
    out: dict[str, Any] = {"type": "integer", "description": desc}
    if minimum is not None:
        out["minimum"] = minimum
    if maximum is not None:
        out["maximum"] = maximum
    return out


def _num(desc: str, minimum: float | None = None, maximum: float | None = None) -> dict[str, Any]:
    """浮点参数。"""
    out: dict[str, Any] = {"type": "number", "description": desc}
    if minimum is not None:
        out["minimum"] = minimum
    if maximum is not None:
        out["maximum"] = maximum
    return out


def _bool(desc: str, default: bool | None = None) -> dict[str, Any]:
    """布尔参数。"""
    out: dict[str, Any] = {"type": "boolean", "description": desc}
    if default is not None:
        out["default"] = default
    return out


def _enum(desc: str, values: tuple[str, ...], default: str | None = None) -> dict[str, Any]:
    """枚举参数：把合法值写进 enum，避免客户端瞎猜字符串。"""
    out: dict[str, Any] = {"type": "string", "description": desc, "enum": list(values)}
    if default is not None:
        out["default"] = default
    return out


def _arr(desc: str, item_type: str = "string") -> dict[str, Any]:
    """数组参数。"""
    return {"type": "array", "description": desc, "items": {"type": item_type}}


def _obj(props: dict[str, Any], required: tuple[str, ...] = ()) -> dict[str, Any]:
    """object 型 inputSchema。required 单独写，客户端会先做必填校验。"""
    out: dict[str, Any] = {"type": "object", "properties": props}
    if required:
        out["required"] = list(required)
    return out


#: 合法的 schema 类型 → Python 类型。校验只做这一层，业务校验留给 service。
_TYPE_MAP: dict[str, Any] = {
    "string": str,
    "integer": int,
    "number": (int, float),
    "boolean": bool,
    "array": list,
    "object": dict,
}


def check_args(tool_name: str, schema: dict[str, Any], args: dict[str, Any]) -> None:
    """按 schema 做最浅的一层校验。

    只拦"类型都不对"这种必然失败的调用，并把它们报成 -32602——让客户端知道是自己
    传错了，而不是服务端业务失败。未知键直接忽略：MCP 客户端会随协议版本加字段，
    这里硬拦会让升级后的客户端全线报错。
    """
    if not isinstance(args, dict):
        raise _InvalidParams(tool_name + ": 'arguments' must be a JSON object")
    props = schema.get("properties") or {}
    for key in schema.get("required") or []:
        if args.get(key) is None:
            raise _InvalidParams(tool_name + ": missing required argument '" + key + "'")
    for key, value in args.items():
        prop = props.get(key)
        if not isinstance(prop, dict) or value is None:
            continue
        expected = prop.get("type")
        py_type = _TYPE_MAP.get(str(expected))
        if py_type is None:
            continue
        if expected in ("integer", "number") and isinstance(value, bool):
            raise _InvalidParams(tool_name + ": argument '" + key + "' must be " + str(expected))
        if not isinstance(value, py_type):
            raise _InvalidParams(tool_name + ": argument '" + key + "' must be " + str(expected))
        allowed = prop.get("enum")
        if isinstance(allowed, list) and allowed and value not in allowed:
            options = ", ".join(map(str, allowed))
            raise _InvalidParams(tool_name + ": argument '" + key + "' must be one of " + options)


def clamp_wait(value: Any) -> float:
    """把 wait_seconds 钳进 [0, 120]。

    负数按 0（调用方想表达"不等"，不是"报错"）；超上限钳到 120——单个 MCP 请求
    挂太久会被客户端判超时，比返回 timed_out 更糟。
    """
    if value is None:
        return 0.0
    try:
        seconds = float(value)
    except (TypeError, ValueError) as exc:
        raise _InvalidParams("wait_seconds must be a number") from exc
    if seconds != seconds:  # NaN
        return 0.0
    if seconds < 0:
        return 0.0
    return min(seconds, MAX_WAIT_SECONDS)


def percent_of(progress: Any) -> float:
    """把 job 的 0.0..1.0 进度换成 0..100 的百分数（保留一位小数）。

    换算只发生在 notifications/progress 这一处。工具载荷里的 ``progress`` 一律保持
    service 的原样 0.0..1.0，别在两个地方各换一次——那会让同一个数字有两种口径。
    """
    try:
        value = float(progress or 0)
    except (TypeError, ValueError):
        return 0.0
    if value != value:  # NaN
        return 0.0
    return round(max(0.0, min(1.0, value)) * 100.0, 1)


def progress_token(params: dict[str, Any]) -> Any:
    """取 MCP 的进度令牌。没有令牌就不发 notifications/progress。"""
    meta = params.get("_meta")
    if not isinstance(meta, dict):
        return None
    token = meta.get("progressToken")
    if isinstance(token, bool) or not isinstance(token, (str, int)):
        return None
    return token


def error_payload(error: dict[str, Any]) -> dict[str, Any]:
    """把 service 的错误信封翻成工具结果里的错误体。

    code/message/retryable/next_action 四件套是给 Agent 读的：前两个说明发生了什么，
    后两个说明该不该、以及怎么再来一次。
    """
    code = str(error.get("code") or "INTERNAL")
    message = str(error.get("message") or "unknown error")
    detail = str(error.get("detail") or "")
    payload: dict[str, Any] = {
        "code": code,
        "message": message,
        "retryable": bool(error.get("retryable")),
        "next_action": NEXT_ACTIONS.get(code, DEFAULT_NEXT_ACTION),
    }
    if detail:
        payload["detail"] = detail[:800]
    return payload


def job_ids_of(payload: dict[str, Any]) -> list[str]:
    """从工具载荷里抠出 job id，用于轮询与关停时兜底取消。

    三种形状都要认：顶层的 ``job_id``、``job_ids`` 列表，以及 service 原样透传的
    ``job`` 对象里的 ``id``。漏掉最后一种，``export_nle`` 起的任务就不在
    ``_jobs_seen`` 里，EOF 关停时不会被取消，子进程留在后台继续跑。
    """
    found: list[str] = []
    single = payload.get("job_id")
    if isinstance(single, str) and single and single not in found:
        found.append(single)
    nested = payload.get("job")
    if isinstance(nested, dict):
        inner = nested.get("id")
        if isinstance(inner, str) and inner and inner not in found:
            found.append(inner)
    many = payload.get("job_ids")
    if isinstance(many, list):
        for item in many:
            if isinstance(item, str) and item and item not in found:
                found.append(item)
    return found


def job_next_action(job_ids: list[str]) -> str:
    """有 job 就告诉 Agent 去查哪个 id；没有就说清为什么没起任务。"""
    if not job_ids:
        return "No job was created. Check the project state and retry."
    return "Call get_job_status(job_id='" + job_ids[0] + "') to follow the job."


def terminal_next_action(job_id: str, status: str, error_code: Any) -> str:
    """终结任务的下一步：不再叫人来轮询。

    轮询对已终结的任务毫无意义——照抄一句 "Call get_job_status" 会让 Agent 白跑一圈，
    而失败任务真正需要的是读 error_message 后决定重试还是改参数。
    """
    if status == "failed":
        code = str(error_code or "")
        return (
            "Job " + job_id + " failed" + (" (code=" + code + ")" if code else "") + ". "
            "Read error_message, fix the cause, then call the same tool again."
        )
    if status == "canceled":
        return "Job " + job_id + " was canceled. Call the tool again if you still need it."
    return "Job " + job_id + " finished. The result above is final; no further polling is needed."


def failed_job_ids(payload: dict[str, Any]) -> list[str]:
    """从工具载荷里挑出失败的 job id（单任务扁平 / 多任务 jobs 数组两种形状）。"""
    found: list[str] = []
    status = str(payload.get("status") or "")
    single = payload.get("job_id")
    if status == "failed" and isinstance(single, str) and single:
        found.append(single)
    jobs = payload.get("jobs")
    if isinstance(jobs, list):
        for item in jobs:
            if not isinstance(item, dict):
                continue
            job_id = item.get("job_id")
            if str(item.get("status") or "") == "failed" and isinstance(job_id, str) and job_id:
                if job_id not in found:
                    found.append(job_id)
    return found


def cold_start_action(pending: list[dict[str, Any]], project_total: int) -> dict[str, Any]:
    """冷启动引导：缺组件 → 报缺哪一步；没项目 → 让先导入；否则去列项目。

    机器可读（kind/tool/step），Agent 不用解析中文提示就能决定下一步调谁。
    """
    if pending:
        step = pending[0]
        # action 原样透传：onboard 的 action 是一个 dict（{"kind": "note", "label": …}），
        # str() 一遍会让 Agent 收到 "{'kind': 'note'…}" 这种没法解析的字符串。
        return {
            "kind": "onboard",
            "tool": "",
            "step": str(step.get("id") or ""),
            "title": str(step.get("title") or ""),
            "status": str(step.get("status") or ""),
            "hint": str(step.get("hint") or ""),
            "action": step.get("action"),
        }
    if project_total <= 0:
        return {
            "kind": "ingest",
            "tool": "ingest_video",
            "step": "",
            "title": "",
            "status": "todo",
            "hint": "No projects yet. Call ingest_video with file_path or url to add the first one.",
            "action": "",
        }
    return {
        "kind": "list",
        "tool": "list_projects",
        "step": "",
        "title": "",
        "status": "ok",
        "hint": "Everything is ready. Call list_projects to pick a project_id.",
        "action": "",
    }


def project_next_action(project_id: str, has_transcript: bool, has_summary: bool) -> str:
    """按项目当前状态给出唯一合理的下一步。"""
    if not has_transcript:
        return "Call transcribe_video(project_id='" + project_id + "') to transcribe it."
    if not has_summary:
        return "Call summarize_video(project_id='" + project_id + "') to generate the summary."
    return "Call extract_clips(project_id='" + project_id + "', mode='analyze') to find clips."


def subtitle_overview(server: "_McpServer", project_id: str, preview: bool) -> dict[str, Any]:
    """字幕概要：只给计数与统计，绝不把整份 segments 灌进上下文。

    一条 40 分钟的视频有几千段字幕，整段回灌会直接吃掉 Agent 的上下文预算，
    而 Agent 真正需要的只是"有没有字幕、多少段、什么语言"。
    """
    try:
        data = server.rpc("subtitle.get", {"project_id": project_id})
    except _BusinessError as exc:
        return {"available": False, "error": error_payload(exc.error)}
    segments = data.get("segments") or []
    overview: dict[str, Any] = {
        "available": bool(data.get("has_transcript")),
        "language": str(data.get("language") or ""),
        "model": str(data.get("model") or ""),
        "segment_count": len(segments),
        "duration_ms": data.get("duration_ms") or 0,
        "stats": data.get("stats") or {},
        "pending_optimize": bool(data.get("pending_optimize")),
        "pending_split": bool(data.get("pending_split")),
    }
    if preview:
        overview["preview"] = segments[:5]
    return overview


def summary_overview(server: "_McpServer", project_id: str) -> dict[str, Any]:
    """总结概要：版本数与用量，不给正文。正文要用时让用户走桌面端或导出。"""
    try:
        data = server.rpc("summary.get", {"id": project_id})
    except _BusinessError as exc:
        return {"available": False, "error": error_payload(exc.error)}
    return {
        "available": bool(data.get("found")),
        "current_id": str(data.get("current_id") or ""),
        "version_count": len(data.get("versions") or []),
        "totals": data.get("totals") or {},
    }


# ------------------------------------------------------------------ 工具


def tool_get_workbench_info(server: "_McpServer", args: dict[str, Any]) -> dict[str, Any]:
    """环境体检 + 冷启动引导。Agent 的第一个调用。"""
    info = server.rpc("app.info", {})
    # runtime="electron"：MCP 这个入口没有 webview2 这一层，不传的话 onboard 会把
    # webview2 报成 missing，永远卡在 ready=False 上。
    onboard = server.rpc("app.onboard", {"runtime": "electron"})
    nle = server.rpc("nle.info", {})
    library = server.try_rpc("library.list", {"limit": 1, "offset": 0}, {})
    steps = onboard.get("steps") or []
    # blocking 是 onboard 自己的权威口径（缺 ffmpeg / 缺模型这类真的挡路），
    # 别在这里重新按 status 猜一遍：bili 没登录、cuda 没就绪、llm 没配都不挡路，
    # 按 "missing"/"todo" 过滤会把它们全算成阻塞项，让 ready 永久为 False。
    blocking_ids = [str(item) for item in (onboard.get("blocking") or [])]
    blocking_steps = [s for s in steps if str(s.get("id") or "") in blocking_ids]
    blocking_ids = [str(s.get("id") or "") for s in blocking_steps]
    optional_steps = [
        {
            "id": str(s.get("id") or ""),
            "status": str(s.get("status") or ""),
            "title": str(s.get("title") or ""),
            "hint": str(s.get("hint") or ""),
        }
        for s in steps
        if str(s.get("id") or "") not in blocking_ids
        and str(s.get("status") or "") in ("missing", "todo")
    ]
    project_total = int(library.get("total") or 0)
    readiness = {
        "ready": not blocking_steps,
        "blocking_steps": blocking_ids,
        "optional_steps": optional_steps,
        "setup_done": int(onboard.get("ok_count") or 0),
        "setup_total": int(onboard.get("total") or len(steps)),
        "first_run": bool(onboard.get("first_run")),
        "project_total": project_total,
        "default_channel": str(nle.get("default_channel") or ""),
        "deps": info.get("deps") or {},
    }
    next_action = cold_start_action(blocking_steps, project_total)
    llm_todo = any(str(s.get("id") or "") == "llm" for s in optional_steps)
    if llm_todo and next_action["kind"] != "onboard":
        # 模型没配不影响导入/浏览，但总结跑不了；写在 note 里，别拿它挡 ready。
        next_action["note"] = (
            "No LLM endpoint is configured yet: ingest and browse work, "
            "but summarize_video will fail until you set one up."
        )
    return {
        "server": {"name": SERVER_NAME, "version": __version__},
        "app": info,
        "onboard": onboard,
        "nle": nle,
        "readiness": readiness,
        "next_action": next_action,
    }


def tool_list_projects(server: "_McpServer", args: dict[str, Any]) -> dict[str, Any]:
    """项目列表。字段名与 library.list 对齐，只把 archived 翻成 include_archived。"""
    params: dict[str, Any] = {}
    for key in ("query", "limit", "offset", "stage", "sort", "collection", "group"):
        value = args.get(key)
        if value is not None:
            params[key] = value
    if args.get("archived") is not None:
        params["include_archived"] = bool(args["archived"])
    data = server.rpc("library.list", params)
    return {
        "total": data.get("total", 0),
        "limit": data.get("limit", 0),
        "offset": data.get("offset", 0),
        "archived_total": data.get("archived_total", 0),
        "stage_labels": data.get("stage_labels") or {},
        "facets": data.get("facets") or {},
        "items": data.get("items") or [],
    }


def tool_get_project(server: "_McpServer", args: dict[str, Any]) -> dict[str, Any]:
    """单项目详情：项目元数据 + 字幕/总结概要 + 下一步。"""
    project_id = str(args["project_id"])
    data = server.rpc("library.get", {"id": project_id})
    project = data.get("project") or {}
    subtitle = subtitle_overview(server, project_id, bool(args.get("include_transcript_preview")))
    summary = summary_overview(server, project_id)
    return {
        "project_id": project_id,
        "project": project,
        "subtitle": subtitle,
        "summary": summary,
        "next_action": project_next_action(
            project_id,
            bool(subtitle.get("available")),
            bool(summary.get("available")),
        ),
    }


def tool_ingest_video(server: "_McpServer", args: dict[str, Any]) -> dict[str, Any]:
    """把视频弄进工作台：本地文件走 import.local，链接走 resolve + download.start。"""
    file_path = str(args.get("file_path") or "").strip()
    url = str(args.get("url") or "").strip()
    if bool(file_path) == bool(url):
        raise _InvalidParams("ingest_video needs exactly one of 'file_path' or 'url'")
    if file_path:
        params: dict[str, Any] = {"paths": [file_path]}
        if args.get("recursive") is not None:
            params["recursive"] = bool(args["recursive"])
        data = server.rpc("import.local", params)
        imported = data.get("imported") or []
        project_ids = [str(it.get("project_id")) for it in imported if it.get("project_id")]
        return {
            "mode": "local",
            "project_id": project_ids[0] if project_ids else "",
            "project_ids": project_ids,
            "count": data.get("count", len(project_ids)),
            "imported": imported,
            "skipped": data.get("skipped") or [],
            "next_action": (
                "Call transcribe_video(project_id='" + project_ids[0] + "') to transcribe it."
                if project_ids
                else "Nothing was imported. Check the file path and call ingest_video again."
            ),
        }
    resolved = server.rpc("download.resolve", {"url": url})
    params = {"url": url}
    for key in ("quality", "backend"):
        value = args.get(key)
        if value:
            params[key] = value
    # 把 resolve 的结果原样递下去（items / up_name / collection_title）。
    # 少传这三样，download.start 发现 rows 为空会自己再 resolve 一次：同一个链接
    # 打两遍网络，选集和 UP 名还可能跟调用方刚看到的那份不一致。
    if args.get("items") is not None:
        params["items"] = args["items"]
    else:
        params["items"] = [dict(item) for item in (resolved.get("items") or [])]
    params["up_name"] = str(resolved.get("up_name") or "")
    params["collection_title"] = str(resolved.get("collection_title") or "")
    started = server.rpc("download.start", params)
    job = started.get("job") or {}
    job_id = str(job.get("id") or "")
    return {
        "mode": "download",
        "job_id": job_id,
        "job": job,
        "count": started.get("count", 0),
        "title": str(started.get("title") or resolved.get("title") or ""),
        "resolution": {
            "kind": str(resolved.get("kind") or ""),
            "title": str(resolved.get("title") or ""),
            "count": resolved.get("count", 0),
            "platform": str(resolved.get("platform") or ""),
        },
        "next_action": job_next_action([job_id] if job_id else []),
    }


def tool_transcribe_video(server: "_McpServer", args: dict[str, Any]) -> dict[str, Any]:
    """起转录任务。transcribe.start 吃的是 project_ids 列表，这里收单个 id。"""
    params: dict[str, Any] = {"project_ids": [str(args["project_id"])]}
    for key in ("model", "language", "device"):
        value = args.get(key)
        if value:
            params[key] = value
    data = server.rpc("transcribe.start", params)
    jobs = data.get("jobs") or []
    job_ids = [str(j.get("id")) for j in jobs if j.get("id")]
    return {
        "job_id": job_ids[0] if job_ids else "",
        "job_ids": job_ids,
        "jobs": jobs,
        "count": data.get("count", len(job_ids)),
        "skipped": data.get("skipped") or [],
        "next_action": job_next_action(job_ids),
    }


def tool_summarize_video(server: "_McpServer", args: dict[str, Any]) -> dict[str, Any]:
    """起总结任务。

    extra_prompt 与 summary_language 都真实转发：前者是 config.llm.extra_prompt 那个
    布尔开关，False 是**明确的选择**，不能因为"假值"就当没传；后者非空时必须落在
    SUMMARY_LANGUAGES 里，非法值由 summary.start 抛 VALIDATION（不在这里另判一遍，
    免得两处白名单各自漂移）。
    """
    params: dict[str, Any] = {"project_id": str(args["project_id"])}
    for key in ("role", "model", "use_danmaku"):
        value = args.get(key)
        if value is not None:
            params[key] = value
    # 这两个不能走上面那个 `is not None` 循环的反面：extra_prompt=False 必须原样送进去。
    if args.get("extra_prompt") is not None:
        params["extra_prompt"] = bool(args["extra_prompt"])
    language = str(args.get("summary_language") or "").strip()
    if language:
        params["summary_language"] = language
    data = server.rpc("summary.start", params)
    job = data.get("job") or {}
    job_id = str(job.get("id") or "")
    payload: dict[str, Any] = {
        "job_id": job_id,
        "job": job,
        "role": str(data.get("role") or ""),
        "model": str(data.get("model") or ""),
        "provider": str(data.get("provider") or ""),
        "segments": data.get("segments", 0),
        "next_action": job_next_action([job_id] if job_id else []),
    }
    return payload


def tool_extract_clips(server: "_McpServer", args: dict[str, Any]) -> dict[str, Any]:
    """切片：analyze 起 AI 挑片任务，create 手工建一个候选。"""
    mode = str(args.get("mode") or "analyze").strip().lower()
    project_id = str(args["project_id"])
    if mode == "analyze":
        params: dict[str, Any] = {"project_id": project_id}
        if args.get("kinds") is not None:
            params["kinds"] = args["kinds"]
        if args.get("count") is not None:
            params["count"] = args["count"]
        if args.get("refine") is not None:
            params["refine"] = args["refine"]
        if args.get("require_summary") is not None:
            params["require_summary"] = bool(args["require_summary"])
        data = server.rpc("clip.analyze", params)
        job = data.get("job") or {}
        job_id = str(job.get("id") or "")
        return {
            "mode": "analyze",
            "job_id": job_id,
            "job": job,
            "next_action": job_next_action([job_id] if job_id else []),
        }
    if mode != "create":
        raise _InvalidParams("extract_clips: mode must be 'analyze' or 'create'")
    params = {"project_id": project_id}
    for key in ("kind", "start_ms", "end_ms", "title", "align"):
        value = args.get(key)
        if value is not None:
            params[key] = value
    data = server.rpc("clip.create", params)
    candidate = data.get("candidate") or {}
    return {
        "mode": "create",
        "candidate_id": str(candidate.get("id") or ""),
        "candidate": candidate,
        "next_action": "Call export_nle with this candidate_id to deliver the clip.",
    }


def tool_export_subtitle(server: "_McpServer", args: dict[str, Any]) -> dict[str, Any]:
    """导出字幕文件（srt/ass/vtt，可选软/硬字幕）。"""
    params: dict[str, Any] = {"project_id": str(args["project_id"])}
    for key in ("formats", "mode", "height", "style_id", "language", "out_dir"):
        value = args.get(key)
        if value is not None:
            params[key] = value
    if args.get("strip_punctuation") is not None:
        params["strip_punctuation"] = bool(args["strip_punctuation"])
    data = server.rpc("subtitle.export", params)
    payload: dict[str, Any] = {"project_id": params["project_id"]}
    payload.update(data)
    # subtitle.export 只在 mode=none 时同步；soft/hard 要调 ffmpeg 烧字幕，走的是
    # 异步任务。job_id 必须提到顶层：调用方（和 job_ids_of 的关停兜底）只认顶层，
    # 埋在 data 里就等于没人知道还有个任务在跑。
    job_id = str(data.get("job_id") or (data.get("job") or {}).get("id") or "")
    payload["job_id"] = job_id
    if job_id:
        payload["next_action"] = job_next_action([job_id])
    else:
        payload["next_action"] = (
            "Files are written. Call export_nle with a candidate_id to deliver a clip."
        )
    return payload


def tool_export_nle(server: "_McpServer", args: dict[str, Any]) -> dict[str, Any]:
    """交付剪辑工程。channel 缺省取 nle.info.default_channel，不在客户端写死。"""
    project_id = str(args["project_id"])
    channel = str(args.get("channel") or "").strip()
    if not channel:
        info = server.rpc("nle.info", {})
        channel = str(info.get("default_channel") or "")
    params: dict[str, Any] = {"project_id": project_id, "channel": channel}
    single = args.get("candidate_id") or args.get("clip_id")
    if single:
        params["candidate_id"] = str(single)
    many = args.get("candidate_ids") or args.get("clip_ids")
    if many:
        params["candidate_ids"] = [str(item) for item in many]
    if args.get("order_mode"):
        params["order_mode"] = str(args["order_mode"])
    if args.get("place_in_app") is not None:
        params["place_in_app"] = bool(args["place_in_app"])
    data = server.rpc("clip.deliver", params)
    payload: dict[str, Any] = {"project_id": project_id, "channel": channel}
    payload.update(data)
    # clip.deliver 每次都起异步任务（service.clip_deliver 直接 return jobs.submit(...)）。
    # job_id 提到顶层：job_ids_of 认它、EOF 关停时能取消，调用方也不用去挖 data["job"]。
    job_id = str((data.get("job") or {}).get("id") or data.get("job_id") or "")
    payload["job_id"] = job_id
    payload["next_action"] = job_next_action([job_id] if job_id else [])
    ignored = [key for key in ("out_dir", "with_subtitle") if args.get(key) is not None]
    if ignored:
        payload["not_forwarded"] = ignored
    return payload


def tool_export_markdown_note(server: "_McpServer", args: dict[str, Any]) -> dict[str, Any]:
    """导出 Markdown 笔记（folder 或 zip），单集与合集二选一。"""
    params: dict[str, Any] = {}
    for key in ("project_id", "collection_id", "summary_id", "out_dir"):
        value = args.get(key)
        if value:
            params[key] = str(value)
    if not params.get("project_id") and not params.get("collection_id"):
        raise _InvalidParams("export_markdown_note needs project_id or collection_id")
    if args.get("max_frames") is not None:
        params["max_frames"] = args["max_frames"]
    if args.get("include_frames") is not None:
        params["include_frames"] = bool(args["include_frames"])
    if args.get("format"):
        params["format"] = str(args["format"])
    return server.rpc("summary.export", params)


def tool_get_job_status(server: "_McpServer", args: dict[str, Any]) -> dict[str, Any]:
    """查一个任务的状态。只读，可以随便轮。"""
    job_id = str(args["job_id"])
    job = server.rpc("job.get", {"id": job_id})
    status = str(job.get("status") or "")
    return {
        "job_id": str(job.get("id") or job_id),
        "status": status,
        "progress": job.get("progress") or 0,
        "stage": str(job.get("stage") or ""),
        "type": str(job.get("type") or ""),
        "project_id": str(job.get("project_id") or ""),
        "target_title": str(job.get("target_title") or ""),
        "result": job.get("result"),
        "error_code": str(job.get("error_code") or ""),
        "error_message": str(job.get("error_message") or ""),
        "cancel_requested": bool(job.get("cancel_requested")),
        "created_at": job.get("created_at"),
        "started_at": job.get("started_at"),
        "finished_at": job.get("finished_at"),
        "next_action": (
            "The job is finished. Read 'result' or 'error_message'; no further polling is needed."
            if status in TERMINAL_STATUSES
            else "The job is still running. Call get_job_status again later."
        ),
    }


def tool_cancel_job(server: "_McpServer", args: dict[str, Any]) -> dict[str, Any]:
    """取消任务。终态任务是幂等 no-op，不会误删历史。"""
    job_id = str(args["job_id"])
    job = server.rpc("job.cancel", {"id": job_id})
    status = str(job.get("status") or "")
    canceled = status == "canceled"
    return {
        "job_id": job_id,
        "status": status,
        "canceled": canceled,
        "next_action": (
            "The job is canceled; the project and its source files are untouched."
            if canceled
            else "The job had already finished; nothing was canceled."
        ),
    }


#: 12 个工具。顺序即 tools/list 的顺序，也是文档里的顺序。
#: 红线：这里不许出现任何 publish.* / comment / withdraw / bili_post 相关工具——
#: 发布链路属于桌面端人工确认的动作，不交给 Agent。
TOOLS: dict[str, dict[str, Any]] = {
    "get_workbench_info": {
        "description": (
            "Return the workbench environment snapshot: app info, onboarding readiness and "
            "NLE delivery channels. Call this first - it reports which setup steps are still "
            "missing before any other tool can succeed."
        ),
        "inputSchema": _obj({}),
        "handler": tool_get_workbench_info,
    },
    "list_projects": {
        "description": (
            "List workbench projects with paging, filtering and stage facets. Items carry "
            "project metadata only, never transcript text."
        ),
        "inputSchema": _obj(
            {
                "query": _str("Free-text filter over project titles."),
                "limit": _int("Page size, 1-200.", 1, 200),
                "offset": _int("Page offset, 0-based.", 0),
                "stage": _str("Filter by pipeline stage key."),
                "sort": _str("Sort key, for example 'created_desc'."),
                "archived": _bool("Include archived projects.", False),
                "collection": _str("Filter by collection id."),
                "group": _str("Filter by group id."),
            }
        ),
        "handler": tool_list_projects,
    },
    "get_project": {
        "description": (
            "Read one project with a compact overview: assets, transcript statistics and "
            "summary state. Transcript segments are never dumped in full; pass "
            "include_transcript_preview to get the first few lines."
        ),
        "inputSchema": _obj(
            {
                "project_id": _str("Project id from list_projects."),
                "include_transcript_preview": _bool(
                    "Include the first 5 transcript segments.", False
                ),
            },
            ("project_id",),
        ),
        "handler": tool_get_project,
    },
    "ingest_video": {
        "description": (
            "Bring a video into the workbench. Give file_path to import a local file "
            "(returns project_id immediately); give url to resolve and download a "
            "Bilibili/YouTube link (returns a job_id). Exactly one of the two is required."
        ),
        "inputSchema": _obj(
            {
                "file_path": _str("Absolute path of a local video file or folder."),
                "url": _str("Bilibili or YouTube URL, including b23.tv short links."),
                "quality": _str("Preferred download quality, for example '1080P'."),
                "items": _arr("Explicit item list from a previous download.resolve.", "object"),
                "backend": _enum("Downloader backend.", ("ytdlp", "bbdown")),
                "recursive": _bool("Scan folders recursively for the local import.", True),
                "wait_seconds": _num(
                    "Poll the created job inline for up to this many seconds (0-120).",
                    0,
                    MAX_WAIT_SECONDS,
                ),
            }
        ),
        "handler": tool_ingest_video,
    },
    "transcribe_video": {
        "description": (
            "Start speech-to-text for one project. Returns job ids; pass wait_seconds to "
            "poll inline or use get_job_status later."
        ),
        "inputSchema": _obj(
            {
                "project_id": _str("Project id to transcribe."),
                "model": _str("ASR model name; empty means the configured default."),
                "language": _str("Language hint such as 'zh' or 'en'."),
                "device": _enum("Compute device.", ("", "cpu", "cuda")),
                "wait_seconds": _num(
                    "Poll the created job inline for up to this many seconds (0-120).",
                    0,
                    MAX_WAIT_SECONDS,
                ),
            },
            ("project_id",),
        ),
        "handler": tool_transcribe_video,
    },
    "summarize_video": {
        "description": (
            "Start the LLM summary for one transcribed project. Returns a job id. "
            "extra_prompt overrides config.llm.extra_prompt for this request; "
            "summary_language picks the output language (follow_ui / source / zh-CN / "
            "en-US) and is remembered on the summary so later exports follow it."
        ),
        "inputSchema": _obj(
            {
                "project_id": _str("Project id to summarize."),
                "role": _str("Summary role key; empty means the configured default."),
                "model": _str("Model override; empty means the configured default."),
                "use_danmaku": _bool("Feed danmaku into the prompt."),
                # 这是 config.llm.extra_prompt 那个开关（大概率管用模板），不是自由文本。
                "extra_prompt": _bool("Toggle the 大概率管用 extra-prompt template."),
                # 空串也放进 enum：它等价于"没传"，客户端显式传空不该被判非法。
                "summary_language": _enum(
                    "Output language for this summary.", ("", *SUMMARY_LANGUAGES)
                ),
                "wait_seconds": _num(
                    "Poll the created job inline for up to this many seconds (0-120).",
                    0,
                    MAX_WAIT_SECONDS,
                ),
            },
            ("project_id",),
        ),
        "handler": tool_summarize_video,
    },
    "extract_clips": {
        "description": (
            "Analyze a transcribed project for clip candidates (mode=analyze, returns a "
            "job id), or create one candidate from an explicit time range (mode=create, "
            "returns the candidate)."
        ),
        "inputSchema": _obj(
            {
                "project_id": _str("Project id."),
                "mode": _enum("analyze or create.", ("analyze", "create"), "analyze"),
                "kinds": _arr("Candidate kinds to look for, mode=analyze only."),
                "count": _int("How many candidates to propose, 1-24.", 1, 24),
                "refine": _bool("Ask the model to refine the candidates."),
                "require_summary": _bool("Require an existing summary first."),
                "kind": _str("Candidate kind for mode=create."),
                "start_ms": _int("Clip start in milliseconds, mode=create only.", 0),
                "end_ms": _int("Clip end in milliseconds, mode=create only.", 0),
                "title": _str("Clip title, mode=create only."),
                "align": _enum("Snap boundaries to frames.", ("", "frame")),
                "wait_seconds": _num(
                    "Poll the created job inline for up to this many seconds (0-120).",
                    0,
                    MAX_WAIT_SECONDS,
                ),
            },
            ("project_id",),
        ),
        "handler": tool_extract_clips,
    },
    "export_subtitle": {
        "description": (
            "Export project subtitles to srt/ass/vtt, optionally muxed as soft or hard subtitles."
        ),
        "inputSchema": _obj(
            {
                "project_id": _str("Project id."),
                "formats": _arr("Output formats, for example ['srt','ass','vtt']."),
                "mode": _enum("Subtitle mode.", ("none", "soft", "hard"), "none"),
                "height": _int("Hard-subtitle burn height in pixels; 0 means auto.", 0),
                "style_id": _str("Subtitle style id."),
                "language": _str("Language track to export."),
                "out_dir": _str("Output directory; empty means the default location."),
                "strip_punctuation": _bool("Strip punctuation from subtitle text.", False),
                "wait_seconds": _num(
                    "Poll the created job inline for up to this many seconds (0-120).",
                    0,
                    MAX_WAIT_SECONDS,
                ),
            },
            ("project_id",),
        ),
        "handler": tool_export_subtitle,
    },
    "export_nle": {
        "description": (
            "Deliver the selected clips as an editing project: fcpxml, otio, premiere_xml, "
            "bundle or a jianying draft. Defaults to the channel reported by "
            "get_workbench_info."
        ),
        "inputSchema": _obj(
            {
                "project_id": _str("Project id."),
                "channel": _enum(
                    "Delivery channel.",
                    ("fcpxml", "otio", "premiere_xml", "bundle", "jianying"),
                ),
                "candidate_id": _str("Single clip candidate id."),
                "clip_id": _str("Alias of candidate_id."),
                "candidate_ids": _arr("Multiple clip candidate ids, in timeline order."),
                "clip_ids": _arr("Alias of candidate_ids."),
                "order_mode": _enum("Ordering of the delivered clips.", ("timeline", "selection")),
                "place_in_app": _bool("Also place the project inside the target NLE.", False),
                "out_dir": _str("Reserved: accepted and reported, not forwarded yet."),
                "with_subtitle": _bool("Reserved: accepted and reported, not forwarded yet."),
                "wait_seconds": _num(
                    "Poll the created job inline for up to this many seconds (0-120).",
                    0,
                    MAX_WAIT_SECONDS,
                ),
            },
            ("project_id",),
        ),
        "handler": tool_export_nle,
    },
    "export_markdown_note": {
        "description": (
            "Export the summary as a Markdown note folder or zip, optionally with frame "
            "images. Give project_id for a single project or collection_id for a whole "
            "collection."
        ),
        "inputSchema": _obj(
            {
                "project_id": _str("Project id for a single-project note."),
                "collection_id": _str("Collection id for a multi-project note."),
                "summary_id": _str("Specific summary version id."),
                "include_frames": _bool("Embed frame images into the note.", True),
                "max_frames": _int("Maximum number of frames to embed.", 1),
                "format": _enum("Output form.", ("folder", "zip"), "folder"),
                "out_dir": _str("Output directory; empty means the default location."),
            }
        ),
        "handler": tool_export_markdown_note,
    },
    "get_job_status": {
        "description": (
            "Read one job: status, progress, stage, result and error. Poll this instead of "
            "blocking inside another tool call."
        ),
        "inputSchema": _obj({"job_id": _str("Job id returned by another tool.")}, ("job_id",)),
        "handler": tool_get_job_status,
    },
    "cancel_job": {
        "description": (
            "Request cancellation of a running or queued job. Cancelling an already "
            "finished job is a no-op and never deletes history."
        ),
        "inputSchema": _obj({"job_id": _str("Job id to cancel.")}, ("job_id",)),
        "handler": tool_cancel_job,
    },
}


# ------------------------------------------------------------------ 服务端


class _McpServer:
    """一行一条 JSON-RPC 的 stdio 服务端。

    实例状态只有三样：懒装配出来的 service、本进程创建过的 job id 集合、输出流。
    没有后台线程——MCP 的请求是串行的，多一个线程只会让关停时的顺序更难保证。
    """

    def __init__(self, config_path: str | None = None, out: Any = None) -> None:
        self._config_path = config_path
        self._service: Any = None
        self._out = out if out is not None else sys.stdout
        self._jobs_seen: set[str] = set()
        self._closed = False

    # -------------------------------------------------------- 装配与 RPC

    def service(self) -> Any:
        """首次真业务调用才装配。握手阶段一行都不许落盘。"""
        if self._service is None:
            from .app.service import WorkbenchService

            self._service = WorkbenchService(config_path=self._config_path, picker=None)
        return self._service

    def rpc(self, method: str, params: dict[str, Any] | None = None) -> Any:
        """调一次 service 的 RPC，失败抛 _BusinessError。"""
        payload = self.service().dispatch(method, params or {})
        if not payload.get("ok"):
            raise _BusinessError(payload.get("error") or {})
        return payload.get("data")

    def try_rpc(self, method: str, params: dict[str, Any], default: Any) -> Any:
        """可失败的 RPC：拿不到就当没有，绝不因为附属信息挂掉主工具。"""
        try:
            return self.rpc(method, params)
        except _BusinessError:
            return default

    # ------------------------------------------------------------ 输出

    def write_message(self, message: dict[str, Any]) -> None:
        """写一行 JSON-RPC。stdout 是协议通道，写完立刻 flush。"""
        if self._closed:
            return
        try:
            self._out.write(json.dumps(message, ensure_ascii=False, default=str) + "\n")
            self._out.flush()
        except (OSError, ValueError) as exc:
            self._closed = True
            log("mcp_server: stdout closed (" + str(exc) + "); stopping")

    def write_error(self, msg_id: Any, code: int, message: str) -> None:
        """协议层错误。code 用 JSON-RPC 标准码。"""
        self.write_message(
            {"jsonrpc": "2.0", "id": msg_id, "error": {"code": code, "message": message}}
        )

    # ---------------------------------------------------------- 主循环

    def handle_line(self, raw: str) -> None:
        """处理一行输入。任何异常都不许冒出去——冒出去就整条连接断了。"""
        line = raw.strip()
        if not line:
            return
        try:
            message = json.loads(line)
        except ValueError as exc:
            self.write_error(None, -32700, "Parse error: " + str(exc))
            return
        if not isinstance(message, dict):
            self.write_error(None, -32600, "Invalid Request: expected a JSON object")
            return
        has_id = "id" in message
        msg_id = message.get("id")
        method = message.get("method")
        if not isinstance(method, str) or not method:
            if has_id:
                self.write_error(msg_id, -32600, "Invalid Request: 'method' must be a string")
            return
        params = message.get("params")
        if params is None:
            params = {}
        if not isinstance(params, dict):
            if has_id:
                self.write_error(msg_id, -32602, "Invalid params: 'params' must be an object")
            return
        if not has_id:
            # 通知一律静默：写一条无 id 的响应同样是协议错误。
            return
        try:
            result = self.invoke(method, params)
        except _InvalidParams as exc:
            self.write_error(msg_id, -32602, "Invalid params: " + str(exc))
            return
        except _MethodNotFound as exc:
            self.write_error(msg_id, -32601, str(exc))
            return
        except Exception as exc:
            log("mcp_server: " + method + " failed: " + repr(exc))
            self.write_error(msg_id, -32603, "Internal error: " + str(exc))
            return
        self.write_message({"jsonrpc": "2.0", "id": msg_id, "result": result})

    def invoke(self, method: str, params: dict[str, Any]) -> Any:
        """方法分发。只认 MCP 定义的五个方法与 ping。"""
        if method == "initialize":
            return self.initialize(params)
        if method == "ping":
            return {}
        if method == "tools/list":
            return {"tools": self.tool_specs()}
        if method == "tools/call":
            return self.call_tool(params)
        raise _MethodNotFound("Unknown method: " + method)

    def initialize(self, params: dict[str, Any]) -> dict[str, Any]:
        """握手。回客户端要的版本（支持的范围内），否则回我们最老的那个。"""
        requested = params.get("protocolVersion")
        version = (
            requested
            if isinstance(requested, str) and requested in PROTOCOL_VERSIONS
            else DEFAULT_PROTOCOL_VERSION
        )
        return {
            "protocolVersion": version,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": SERVER_NAME, "version": __version__},
        }

    def tool_specs(self) -> list[dict[str, Any]]:
        """tools/list 的载荷。只吐 name/description/inputSchema，handler 不外泄。"""
        return [
            {
                "name": name,
                "description": str(spec["description"]),
                "inputSchema": spec["inputSchema"],
            }
            for name, spec in TOOLS.items()
        ]

    def call_tool(self, params: dict[str, Any]) -> dict[str, Any]:
        """tools/call：校验 → 跑 handler → 包成 content/structuredContent/isError。"""
        name = params.get("name")
        if not isinstance(name, str) or not name:
            raise _InvalidParams("tools/call requires a string 'name'")
        spec = TOOLS.get(name)
        if spec is None:
            raise _InvalidParams("unknown tool: " + str(name))
        args = params.get("arguments")
        if args is None:
            args = {}
        check_args(name, spec["inputSchema"], args)
        token = progress_token(params)
        wait = clamp_wait(args.get("wait_seconds")) if "wait_seconds" in args else 0.0
        handler: Callable[["_McpServer", dict[str, Any]], dict[str, Any]] = spec["handler"]
        try:
            payload = handler(self, args)
            is_error = False
        except _InvalidParams:
            # 参数错是协议层的错，必须冒到 handle_line 变成 -32602；在这里吞成
            # isError=true 会让客户端把"我传错了"读成"服务端坏了"，白排查一轮。
            raise
        except _BusinessError as exc:
            payload = error_payload(exc.error)
            is_error = True
        except Exception as exc:
            log("mcp_server: tool " + name + " raised: " + repr(exc))
            payload = error_payload({"code": "INTERNAL", "message": str(exc), "retryable": False})
            is_error = True
        job_ids = [] if is_error else job_ids_of(payload)
        self._jobs_seen.update(job_ids)
        if not is_error and wait > 0 and job_ids:
            waited = self.wait_jobs(job_ids, wait, token)
            if waited is not None:
                payload = waited
                # 等到的任务失败时，工具结果必须跟着翻成 isError：否则客户端看到
                # 一次"成功"的调用，失败只藏在 result 里，error_code/error_message
                # 就成了没人读的字段。
                if failed_job_ids(payload):
                    is_error = True
        text = json.dumps(payload, ensure_ascii=False, default=str)
        return {
            "content": [{"type": "text", "text": text}],
            "structuredContent": payload,
            "isError": is_error,
        }

    # ------------------------------------------------------------ 轮询

    def wait_jobs(self, job_ids: list[str], seconds: float, token: Any) -> dict[str, Any] | None:
        """轮询到全部终结或超时。超时不取消任务，只把控制权还给调用方。

        全部终结时返回**终结载荷**而不是 None：调用方等的就是结果，交回 None 会让
        工具结果停在最初那份 ``queued`` 占位上——result 是空的、next_action 还在叫
        人继续轮询、失败任务还挂着 isError=False。
        """
        deadline = time.monotonic() + seconds
        seen_progress: dict[str, Any] = {}
        while True:
            snapshot: list[dict[str, Any]] = []
            latest: dict[str, dict[str, Any]] = {}
            running = 0
            for job_id in job_ids:
                try:
                    job = self.rpc("job.get", {"id": job_id})
                except _BusinessError:
                    job = {}
                latest[job_id] = job
                status = str(job.get("status") or "")
                progress = job.get("progress") or 0
                snapshot.append(
                    {
                        "job_id": job_id,
                        "status": status,
                        "progress": progress,
                        "stage": str(job.get("stage") or ""),
                    }
                )
                if status not in TERMINAL_STATUSES:
                    running += 1
                self.emit_progress(token, job_id, status, progress, seen_progress)
            if running == 0:
                return self.terminal_payload(snapshot, latest)
            if time.monotonic() >= deadline:
                return self.timeout_payload(snapshot)
            time.sleep(POLL_INTERVAL)

    def emit_progress(
        self, token: Any, job_id: str, status: str, progress: Any, seen: dict[str, Any]
    ) -> None:
        """进度变化才发通知。没有令牌就不发——发了客户端也不认。

        job 的 progress 是 **0.0..1.0** 的浮点（``app/jobs.py`` 成功时写 1.0），
        而 MCP 的 notifications/progress 按 0..100 理解（配合 ``total: 100``）。
        这里做唯一一次换算：不换算的话 50% 会被发成 0.5/100，客户端画出来是空的。
        """
        if token is None:
            return
        if seen.get(job_id) == progress:
            return
        seen[job_id] = progress
        self.write_message(
            {
                "jsonrpc": "2.0",
                "method": "notifications/progress",
                "params": {
                    "progressToken": token,
                    "progress": percent_of(progress),
                    "total": 100,
                    "message": job_id + " " + (status or "running"),
                },
            }
        )

    def terminal_payload(
        self, snapshot: list[dict[str, Any]], latest: dict[str, dict[str, Any]]
    ) -> dict[str, Any]:
        """全部终结时的载荷：把真结果交回去，而不是留调用方在占位上。

        snapshot 只带四个展示字段（job_id/status/progress/stage），真正的
        result / error_code / error_message 在 latest 里那份 job.get 原始记录上。
        少拼这一步，调用方等了 wait_seconds 拿到的仍是最初那份 queued 占位：
        result 是空的、失败任务还挂着 isError=False。
        """
        first = snapshot[0]
        status = str(first["status"] or "")
        error_code = (latest.get(first["job_id"]) or {}).get("error_code")
        next_action = terminal_next_action(first["job_id"], status, error_code)
        if len(snapshot) == 1:
            raw = latest.get(first["job_id"]) or {}
            return {
                "status": status,
                "job_id": first["job_id"],
                "progress": first["progress"],
                "stage": first["stage"],
                "result": raw.get("result"),
                "error_code": raw.get("error_code"),
                "error_message": raw.get("error_message"),
                "timed_out": False,
                "next_action": next_action,
            }
        jobs: list[dict[str, Any]] = []
        for item in snapshot:
            raw = latest.get(item["job_id"]) or {}
            jobs.append(
                {
                    "job_id": item["job_id"],
                    "status": item["status"],
                    "progress": item["progress"],
                    "stage": item["stage"],
                    "result": raw.get("result"),
                    "error_code": raw.get("error_code"),
                    "error_message": raw.get("error_message"),
                }
            )
        # 多任务时顶层 status 已经是"有失败就 failed"，next_action 必须跟着指到那个
        # 失败的 job 上。照抄 first（往往是最先提交的那个，常常是成功的那条）会说
        # "Job ... finished"，与同一份载荷里的 status=failed 互相打架，Agent 会当成
        # 一次成功收尾，把 error_message 漏掉。
        failed_first = next((j for j in jobs if j["status"] == "failed"), None)
        if failed_first is not None:
            next_action = terminal_next_action(
                failed_first["job_id"], "failed", failed_first.get("error_code")
            )
        return {
            "status": "failed" if failed_first is not None else status,
            "job_id": first["job_id"],
            "job_ids": [item["job_id"] for item in snapshot],
            "jobs": jobs,
            "timed_out": False,
            "next_action": next_action,
        }

    def timeout_payload(self, snapshot: list[dict[str, Any]]) -> dict[str, Any]:
        """超时载荷。单任务用扁平形状（最常用），多任务额外给 jobs 数组。"""
        first = next(
            (item for item in snapshot if item["status"] not in TERMINAL_STATUSES), snapshot[0]
        )
        next_action = "Call get_job_status(job_id='" + first["job_id"] + "') to continue polling."
        if len(snapshot) == 1:
            return {
                "status": first["status"] or "running",
                "job_id": first["job_id"],
                "progress": first["progress"],
                "stage": first["stage"],
                "timed_out": True,
                "next_action": next_action,
            }
        return {
            "status": "running",
            "job_id": first["job_id"],
            "job_ids": [item["job_id"] for item in snapshot],
            "jobs": snapshot,
            "timed_out": True,
            "next_action": next_action,
        }

    # ------------------------------------------------------------ 关停

    def shutdown(self) -> None:
        """取消本进程创建过的所有 job，再关 service。顺序不能反。

        取消在前：service.close() 会先关 job manager，之后再 cancel 就找不到记录了，
        子进程也就留在那儿。job.cancel 对终态是幂等 no-op，所以整批扫一遍最省事。
        """
        if self._closed and self._service is None:
            return
        self._closed = True
        service = self._service
        self._service = None
        if service is None:
            return
        for job_id in sorted(self._jobs_seen):
            try:
                service.dispatch("job.cancel", {"id": job_id})
            except Exception as exc:
                log("mcp_server: cancel " + job_id + " failed: " + repr(exc))
        self._jobs_seen.clear()
        try:
            service.close()
        except Exception as exc:
            log("mcp_server: close failed: " + repr(exc))


# ---------------------------------------------------------------- 进程入口


def prepare_stdio() -> None:
    """把 stdin/stdout/stderr 钉成 UTF-8。

    Windows 控制台默认是 GBK，中文标题写出去会变成 UnicodeEncodeError 或乱码；
    协议行一旦编码坏掉，客户端读到的就是坏 JSON。打包版由 sidecar 自己 bind，
    这里再 reconfigure 一次是幂等的。
    """
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8", errors="replace", newline="\n")
        except (ValueError, OSError):
            continue


def parse_args(argv: list[str]) -> tuple[str | None, bool]:
    """只认 --config PATH / --config=PATH / -h。

    不用 argparse：它出错时会往 stdout/stderr 打自己的用法，而 stdout 是协议通道。
    """
    config_path: str | None = None
    index = 0
    while index < len(argv):
        item = argv[index]
        if item in ("-h", "--help"):
            return None, True
        if item == "--config":
            index += 1
            if index >= len(argv):
                raise _UsageError("--config needs a path")
            config_path = argv[index]
        elif item.startswith("--config="):
            config_path = item.split("=", 1)[1]
        else:
            raise _UsageError("unknown argument: " + item)
        index += 1
    return config_path, False


def _raise_interrupt(signum: int, frame: Any) -> None:
    """把 SIGTERM/SIGBREAK 变成 KeyboardInterrupt，好走同一条关停路径。"""
    raise KeyboardInterrupt("signal " + str(signum))


def install_signal_handlers() -> list[tuple[int, Any]]:
    """装上信号处理器并返回旧值，供 finally 还原。"""
    saved: list[tuple[int, Any]] = []
    for name in ("SIGTERM", "SIGBREAK"):
        signum = getattr(signal, name, None)
        if signum is None:
            continue
        try:
            saved.append((signum, signal.getsignal(signum)))
            signal.signal(signum, _raise_interrupt)
        except (ValueError, OSError, RuntimeError):
            continue
    return saved


def restore_signal_handlers(saved: list[tuple[int, Any]]) -> None:
    """还原信号处理器，免得污染同一进程里的其它调用方。"""
    for signum, handler in saved:
        try:
            signal.signal(signum, handler)
        except (ValueError, OSError, RuntimeError):
            continue


def serve(config_path: str | None = None, stdin: Any = None, stdout: Any = None) -> int:
    """跑主循环，直到 stdin EOF 或被打断。"""
    server = _McpServer(config_path=config_path, out=stdout)
    stream = stdin if stdin is not None else sys.stdin
    if stream is None:
        # 冻结态 console=False 时连 fd 0 都可能没有，sys.stdin 就是 None。
        # 迭代 None 只会抛 TypeError，把「没有输入」报成一次崩溃；这里按正常退出处理。
        log("mcp_server: no stdin, nothing to serve")
        server.shutdown()
        return 0
    saved = install_signal_handlers()
    try:
        for line in stream:
            server.handle_line(line)
    except KeyboardInterrupt:
        log("mcp_server: interrupted, shutting down")
    finally:
        restore_signal_handlers(saved)
        server.shutdown()
    return 0


def main(argv: list[str] | None = None) -> int:
    """CLI 入口。sidecar_entry._run_mcp 直接调它，签名不许改。"""
    raw = list(sys.argv[1:] if argv is None else argv)
    try:
        config_path, wants_help = parse_args(raw)
    except _UsageError as exc:
        log("mcp_server: " + str(exc))
        log(_USAGE)
        return 2
    if wants_help:
        log(_USAGE)
        return 0
    prepare_stdio()
    return serve(config_path)


if __name__ == "__main__":
    raise SystemExit(main())
