"""MCP stdio 服务端（`video_workbench/mcp_server.py`）的九组判据。

## 为什么这一层必须自己有一份判据

MCP 服务端是本仓库**唯一**给外部 Agent 用的入口：它从 stdin 逐行读 JSON-RPC，把应答
逐行写回 stdout。这条通道坏掉的现场不是"少了一个功能"，而是"连上了但不回话" ——
排查方向会全部跑偏（去查 Agent 的配置、查网络、查权限），而真正的原因可能只是
一行日志被写进了 stdout，或者一个错误码报错了种类。

所以判据分三层，各管一件事：

1. **帧层**：四个 JSON-RPC 错误码各钉一条（-32700 / -32600 / -32601 / -32602），
   外加"通知不该有回音"。这四个码是客户端**唯一**能自己纠正的错误：码错了它就会
   重试一个永远不会成功的调用，或者把"我传错了"读成"服务端坏了"。
2. **红线层**：`tools/list` 用**列表相等**（不是集合相等）钉住 12 个工具名与
   它们的顺序，并断言没有任何工具名带 publish / comment / withdraw / bili_post。
   这条是产品红线（工作台只读产出，不发不评不撤），不是"顺手加一条"。
3. **行为层**：懒装配（握手不落盘）、全链路工具、有限等待、优雅退出、真子进程冒烟。

## 反自证的三条口径

- 断的是**观察到的行为**，不是"我以为的行为"。三条已经踩过的真读数：
  未知工具走 `-32602`（不是 `isError=true`）；业务错（NOT_FOUND / CONFLICT）
  才是 `isError=true` + `error_payload`；没有 `id` 的通知**什么都不回**。
- 每一条"不该发生"的断言旁边都配一条正向对照。例：懒装配那条断"握手后目录里只有
  配置文件"，紧接着断"真调一次业务工具后 `wb.db` 出现" —— 否则路径写错会让
  `not exists` 恒真，那条判据就永远是绿的。
- 等待与退出的判据不许把被测机制本身换成替身。超时那条真的调 `wait_jobs`，
  退出那条真的读 DB 里的 `cancel_requested` 列 —— 读的是磁盘上的后果，不是
  "我调用了某个函数"。
"""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from video_workbench import mcp_server as mcp  # noqa: E402
from video_workbench.core.subtitles import normalize  # noqa: E402
from video_workbench.infra import db as wbdb  # noqa: E402

DEMO = ROOT / "video_workbench" / "resources" / "demo" / "demo_intro.mp4"

#: 12 个工具，**顺序也是判据**。列表相等而不是集合相等：集合相等对"顺手重排"
#: 与"偷偷换掉一个再塞回来"都是瞎的，而客户端按顺序渲染工具面板。
EXPECTED_TOOLS = (
    "get_workbench_info",
    "list_projects",
    "get_project",
    "ingest_video",
    "transcribe_video",
    "summarize_video",
    "extract_clips",
    "export_subtitle",
    "export_nle",
    "export_markdown_note",
    "get_job_status",
    "cancel_job",
)

#: 产品红线：只读产出，不发不评不撤。任何工具名沾上这些词就是红线被破。
FORBIDDEN_NAME_PARTS = ("publish", "comment", "withdraw", "bili_post")


# ============================================================ 夹具


class Wire:
    """一个服务端实例 + 它写出去的那条 stdout 缓冲。

    故意不 mock `handle_line`：帧层判据要走的正是这条真实入口，把 JSON 写进
    缓冲、再从缓冲里读回解析后的对象 —— 中间没有任何一层替身。
    """

    def __init__(self, config_path: str) -> None:
        self.out = io.StringIO()
        self.server = mcp._McpServer(config_path=config_path, out=self.out)
        self._next_id = 0

    # ---- 帧层

    def send(self, message: dict) -> None:
        self.server.handle_line(json.dumps(message, ensure_ascii=False))

    def send_raw(self, raw: str) -> None:
        self.server.handle_line(raw)

    def lines(self) -> list[dict]:
        text = self.out.getvalue()
        return [json.loads(line) for line in text.splitlines() if line.strip()]

    def last_response(self) -> dict:
        for message in reversed(self.lines()):
            if "id" in message:
                return message
        raise AssertionError("服务端一行应答都没写：stdout 是协议通道，空输出就是坏")

    def request(self, method: str, params: dict | None = None) -> dict:
        self._next_id += 1
        self.send({"jsonrpc": "2.0", "id": self._next_id, "method": method, "params": params or {}})
        response = self.last_response()
        assert response["id"] == self._next_id, f"应答 id 串了：{response}"
        return response

    def handshake(self) -> dict:
        """走完 initialize → notifications/initialized → tools/list 三步。"""
        opened = self.request(
            "initialize",
            {
                "protocolVersion": mcp.DEFAULT_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "pytest", "version": "1"},
            },
        )
        self.send({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}})
        self.request("tools/list")
        return opened

    # ---- 工具层

    def call(self, name: str, arguments: dict | None = None, meta: dict | None = None) -> dict:
        params: dict = {"name": name, "arguments": arguments or {}}
        if meta is not None:
            params["_meta"] = meta
        response = self.request("tools/call", params)
        assert "result" in response, f"tools/call 没给 result：{response.get('error')}"
        return response["result"]

    def payload(self, name: str, arguments: dict | None = None) -> dict:
        result = self.call(name, arguments)
        assert result["isError"] is False, result["structuredContent"]
        return result["structuredContent"]

    def close(self) -> None:
        self.server.shutdown()


@pytest.fixture
def wire(cfg_path: Path):
    """真后端、真 stdout 缓冲、配置全落在 tmp_path 里。"""
    instance = Wire(str(cfg_path))
    try:
        yield instance
    finally:
        instance.close()


def _bare_config(tmp_path: Path) -> tuple[Path, Path]:
    """造一份**什么都没有**的配置：目录里只有 workbench.json。

    `cfg_path` 夹具会预先建好 data/media/cache/models/tools 五个目录，那对
    "握手阶段不许落盘"这条判据是致命的：目录已经在，断言就分不清是谁建的。
    """
    base = tmp_path / "bare"
    base.mkdir()
    config = {
        "schema_version": 1,
        "ui": {"skin": "ark"},
        "storage": {
            "db_path": str(base / "data" / "wb.db"),
            "key_path": str(base / "data" / "key.bin"),
            "media_root": str(base / "media"),
            "cache_root": str(base / "cache"),
            "models_root": str(base / "models"),
            "ffmpeg_dir": str(base / "tools"),
        },
    }
    path = base / "workbench.json"
    path.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return path, base


def _db_path_of(config_path: Path) -> Path:
    data = json.loads(config_path.read_text(encoding="utf-8"))
    return Path(data["storage"]["db_path"])


def _job_row(db_path: Path, job_id: str) -> tuple[str, int]:
    """直接从库里读任务那一行：磁盘上的后果比"我调了 cancel"硬。"""
    conn = wbdb.connect(db_path)
    try:
        row = conn.execute(
            "SELECT status, cancel_requested FROM wb_job WHERE id = ?", (job_id,)
        ).fetchone()
    finally:
        conn.close()
    assert row is not None, f"库里查不到任务 {job_id}"
    return str(row[0]), int(row[1])


def _wait_until_terminal(wire: Wire, job_id: str, timeout: float = 60.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        payload = wire.payload("get_job_status", {"job_id": job_id})
        if payload["status"] in mcp.TERMINAL_STATUSES:
            return payload
        time.sleep(0.1)
    raise AssertionError(f"任务 {job_id} 在 {timeout} 秒内没结束")


def _seed_transcript(wire: Wire, project_id: str) -> None:
    """把字幕写进库与磁盘：导出类工具读的是这两处，缺一处就会报 CONFLICT。"""
    service = wire.server.service()
    root = Path(service.repo.project_get(project_id)["root_dir"])
    segments = normalize(
        [
            {"start_ms": index * 2000, "end_ms": index * 2000 + 1800, "text": text}
            for index, text in enumerate(["今天讲三件事", "第一件事是定价", "第二件事是渠道"])
        ]
    )
    service.repo.transcript_upsert(
        project_id,
        segments=segments,
        language="zh",
        model="tiny",
        srt_path=str(root / "transcript.srt"),
    )


def _seed_summary(wire: Wire, project_id: str) -> None:
    service = wire.server.service()
    service.repo.summary_insert(
        project_id,
        content={
            "one_line": "一句话总结",
            "summary_md": "正文",
            "key_points": ["要点一"],
            "timeline": [{"t": "00:05", "text": "开场"}],
            "caution": "",
            "comment_short": "",
        },
        content_md="正文",
        role="wengao",
        model="stub",
    )


# ============================================================ ① 协议帧


def test_initialize_answers_with_a_protocol_version_and_a_tools_capability(wire: Wire):
    """握手要给出协议版本与服务端身份 —— 客户端靠这两个字段决定后面怎么说话。"""
    opened = wire.request(
        "initialize",
        {
            "protocolVersion": mcp.DEFAULT_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "pytest", "version": "1"},
        },
    )
    result = opened["result"]
    assert result["protocolVersion"] in mcp.PROTOCOL_VERSIONS
    assert result["serverInfo"]["name"] == mcp.SERVER_NAME
    assert result["serverInfo"]["version"], "版本号不许是空串"
    assert result["capabilities"]["tools"] == {"listChanged": False}


def test_the_initialized_notification_gets_no_reply_at_all(wire: Wire):
    """通知没有 id，回了就是往协议通道里塞垃圾：客户端会把它当无法关联的应答。"""
    wire.send({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}})
    assert wire.lines() == [], "通知换来了应答：这条通道会开始漂垃圾"


def test_ping_answers_with_an_empty_result(wire: Wire):
    """ping 是保活探针，载荷必须是空对象 —— 有内容会让客户端以为协议扩展了。"""
    assert wire.request("ping")["result"] == {}


def test_tools_list_answers_with_the_twelve_specs(wire: Wire):
    result = wire.request("tools/list")["result"]
    specs = result["tools"]
    assert [spec["name"] for spec in specs] == list(EXPECTED_TOOLS)
    for spec in specs:
        assert spec["description"].strip(), f"{spec['name']} 没有描述，Agent 认不出它"
        assert spec["inputSchema"]["type"] == "object"


def test_broken_json_is_a_parse_error(wire: Wire):
    """-32700：连 JSON 都不是。这一条必须与"格式对但语义错"分开报。"""
    wire.send_raw("{not json")
    message = wire.last_response()
    assert message["error"]["code"] == -32700
    assert message["error"]["message"].startswith("Parse error")


def test_a_json_array_is_an_invalid_request(wire: Wire):
    """-32600：JSON 合法但不是对象。MCP 的每一帧都是一个对象，数组没有 id 可回。"""
    wire.send_raw("[1, 2, 3]")
    message = wire.last_response()
    assert message["error"]["code"] == -32600
    assert "expected a JSON object" in message["error"]["message"]


def test_a_non_string_method_is_an_invalid_request(wire: Wire):
    """-32600：method 必须是字符串。用 -32601 报它会让客户端以为"这个方法未来会有"。"""
    wire.send({"jsonrpc": "2.0", "id": 7, "method": 42, "params": {}})
    message = wire.last_response()
    assert message["error"]["code"] == -32600
    assert "method" in message["error"]["message"]


def test_an_unknown_method_is_a_method_not_found(wire: Wire):
    """-32601：方法名不认识。这与"工具名不认识"是两件事，见下一条。"""
    message = wire.request("tools/nope")
    assert message["error"]["code"] == -32601
    assert "tools/nope" in message["error"]["message"]


def test_an_unknown_tool_is_invalid_params_not_a_tool_error(wire: Wire):
    """未知工具报 -32602（参数错），**不是** isError=true。

    这是本文件最容易写错的一条：`isError=true` 的语义是"工具跑了但业务失败"，
    客户端会去读 error_payload 里的 code 并重试；而工具名拼错永远重试不成功。
    """
    message = wire.request("tools/call", {"name": "no_such_tool", "arguments": {}})
    assert message["error"]["code"] == -32602
    assert "unknown tool" in message["error"]["message"]
    assert "result" not in message, "协议错不许同时带 result"


def test_a_missing_required_argument_is_invalid_params(wire: Wire):
    """必填参数缺失是调用方传错，归 -32602。"""
    message = wire.request("tools/call", {"name": "get_project", "arguments": {}})
    assert message["error"]["code"] == -32602
    assert "project_id" in message["error"]["message"]


def test_a_wrong_argument_type_is_invalid_params(wire: Wire):
    """类型错同理。布尔冒充数字要单独拦：Python 里 `True` 就是 `1`。"""
    message = wire.request("tools/call", {"name": "list_projects", "arguments": {"limit": "五十"}})
    assert message["error"]["code"] == -32602
    assert "limit" in message["error"]["message"]


def test_an_out_of_enum_value_is_invalid_params(wire: Wire):
    """枚举越界。`mode` 只认 analyze / create，传别的必须当场拦下。"""
    message = wire.request(
        "tools/call",
        {"name": "extract_clips", "arguments": {"project_id": "pj_x", "mode": "guess"}},
    )
    assert message["error"]["code"] == -32602
    assert "analyze" in message["error"]["message"]


def test_a_business_failure_comes_back_as_is_error_with_a_readable_code(wire: Wire):
    """业务错走 isError=true + error_payload：工具真的跑了，是业务说"没有"。"""
    result = wire.call("cancel_job", {"job_id": "job_does_not_exist"})
    assert result["isError"] is True
    payload = result["structuredContent"]
    assert payload["code"] == "NOT_FOUND"
    assert payload["next_action"], "错误体必须告诉 Agent 下一步做什么"
    assert payload["retryable"] is False
    assert json.loads(result["content"][0]["text"]) == payload


def test_a_handler_crash_becomes_a_tool_error_not_a_dead_connection(wire: Wire, monkeypatch):
    """handler 自己炸了归 `isError=true` + INTERNAL，连接必须还活着。

    这里有个容易搞反的口径：`call_tool` 把 handler 的异常**吞成工具错误**（工具
    确实跑了，是它内部坏了，客户端该读 error_payload 的 code），而不是抛成 -32603。
    -32603 留给"连工具都还没跑起来就炸了"，见下一条。把两者报成同一个东西，排障方向就反了。
    """

    def boom(server, args):
        raise RuntimeError("handler exploded")

    monkeypatch.setitem(mcp.TOOLS["get_job_status"], "handler", boom)
    result = wire.call("get_job_status", {"job_id": "x"})
    assert result["isError"] is True
    payload = result["structuredContent"]
    assert payload["code"] == "INTERNAL"
    assert "handler exploded" in payload["message"]
    assert wire.request("ping")["result"] == {}, "一次 handler 崩溃把连接带走了"


def test_a_broken_registry_entry_is_an_internal_error(wire: Wire, monkeypatch):
    """-32603：连 schema 都没取到就炸了（注册表条目缺 inputSchema）。

    这是"服务端自己坏了"，客户端除了报给用户什么都做不了 —— 所以它必须是协议错，
    而不是 isError=true 那种"业务说了不行"。
    """
    monkeypatch.setitem(
        mcp.TOOLS,
        "get_job_status",
        {"description": "缺 inputSchema 的坏条目", "handler": mcp.tool_get_job_status},
    )
    message = wire.request("tools/call", {"name": "get_job_status", "arguments": {"job_id": "x"}})
    assert message["error"]["code"] == -32603
    assert "inputSchema" in message["error"]["message"]
    assert wire.request("ping")["result"] == {}, "一次内部错误把连接带走了"


# ============================================================ ② 安全红线


def test_tools_list_is_exactly_the_twelve_names_in_this_order(wire: Wire):
    """列表相等。集合相等对"换掉一个再塞回来"和"顺手重排"都是瞎的。"""
    specs = wire.request("tools/list")["result"]["tools"]
    assert [spec["name"] for spec in specs] == list(EXPECTED_TOOLS)
    assert list(mcp.TOOLS) == list(EXPECTED_TOOLS), "注册表本身也必须同序"


def test_no_tool_offers_to_publish_comment_withdraw_or_post(wire: Wire):
    """红线：工作台只读产出，不发不评不撤。

    扫三处：工具名、参数名、描述。描述也扫是因为 MCP 客户端会把描述整段喂给模型，
    一个叫"export"但描述里写着"然后替你发出去"的工具，等于红线从后门破了。
    """
    specs = wire.request("tools/list")["result"]["tools"]
    offenders: list[str] = []
    for spec in specs:
        haystack = [spec["name"], spec["description"]]
        haystack.extend((spec["inputSchema"].get("properties") or {}).keys())
        for text in haystack:
            lowered = str(text).lower()
            for part in FORBIDDEN_NAME_PARTS:
                if part in lowered:
                    offenders.append(f"{spec['name']}: {text}")
    assert offenders == [], f"红线被破：{offenders}"


# ============================================================ ③ 懒装配


def test_the_handshake_alone_writes_nothing_to_disk(tmp_path: Path):
    """握手三步一行都不许落盘：客户端可能只是来探活的。

    建库会顺带建 `logs/` 与 WAL 边车文件，一个"看一眼有哪些工具"的探测
    就能在用户目录里留下一整套空数据库。
    """
    config_path, base = _bare_config(tmp_path)
    instance = Wire(str(config_path))
    try:
        instance.handshake()
        instance.request("ping")
        assert sorted(item.name for item in base.iterdir()) == ["workbench.json"]
        assert not (base / "data" / "wb.db").exists()
        assert not (base / "logs").exists()

        # 正向对照：真调一次业务工具，那两样必须出现 —— 否则上面四个 not exists
        # 可能只是因为路径写错，而那种恒真断言永远绿。
        instance.payload("list_projects")
        assert (base / "data" / "wb.db").is_file()
        assert (base / "logs").is_dir()
    finally:
        instance.close()


# ============================================================ ④ 全链路工具


@pytest.fixture
def wired(wire: Wire):
    """握手 + 导入一段真视频，返回 (wire, project_id)。"""
    wire.handshake()
    imported = wire.payload("ingest_video", {"file_path": str(DEMO)})
    assert imported["project_ids"], f"导入没产出项目：{imported}"
    return wire, imported["project_id"]


def test_get_workbench_info_reports_readiness_and_a_machine_readable_next_step(wired):
    wire, _ = wired
    payload = wire.payload("get_workbench_info")
    assert payload["server"]["name"] == mcp.SERVER_NAME
    readiness = payload["readiness"]
    assert set(readiness) >= {
        "ready",
        "blocking_steps",
        "setup_done",
        "setup_total",
        "first_run",
        "project_total",
        "default_channel",
        "deps",
    }
    assert readiness["project_total"] == 1, "刚导入一个项目，计数必须跟着动"
    assert readiness["default_channel"], "交付通道不能为空：export_nle 的默认值取它"
    step = payload["next_action"]
    assert step["kind"] == "onboard", f"缺组件时先引导安装，实际 {step}"
    assert step["step"], "引导步必须给出机器可读的 id，Agent 不该解析中文提示"
    assert step["hint"], "没有 hint 的引导等于没引导"


def test_the_cold_start_action_covers_all_three_states():
    """冷启动引导的三条分支都走真实函数，不靠夹具凑。"""
    assert mcp.cold_start_action([], 0)["kind"] == "ingest"
    assert mcp.cold_start_action([], 3)["kind"] == "list"
    onboard = mcp.cold_start_action(
        [{"id": "model", "title": "语音模型", "status": "todo", "hint": "h", "action": "a"}], 3
    )
    assert onboard == {
        "kind": "onboard",
        "tool": "",
        "step": "model",
        "title": "语音模型",
        "status": "todo",
        "hint": "h",
        "action": "a",
    }


def test_list_projects_shows_the_ingested_project(wire: Wire):
    wire.handshake()
    empty = wire.payload("list_projects")
    assert empty["total"] == 0 and empty["items"] == []
    assert set(empty) >= {"total", "limit", "offset", "archived_total", "facets", "items"}

    wire.payload("ingest_video", {"file_path": str(DEMO)})
    listed = wire.payload("list_projects")
    assert listed["total"] == 1
    assert len(listed["items"]) == 1
    assert listed["items"][0].get("id") or listed["items"][0].get("project_id")


def test_get_project_reports_transcript_and_summary_state(wired):
    wire, project_id = wired
    payload = wire.payload("get_project", {"project_id": project_id})
    assert payload["project_id"] == project_id
    assert payload["subtitle"]["available"] is False
    assert payload["subtitle"]["segment_count"] == 0
    assert payload["subtitle"]["duration_ms"] > 0, "导入时该量出时长"
    assert payload["summary"]["available"] is False
    assert "transcribe_video" in payload["next_action"]

    _seed_transcript(wire, project_id)
    after = wire.payload("get_project", {"project_id": project_id})
    assert after["subtitle"]["available"] is True
    assert after["subtitle"]["segment_count"] == 3
    assert after["subtitle"]["stats"]["chars"] > 0
    assert "summarize_video" in after["next_action"], "有字幕了就该推下一步去总结"


def test_ingest_video_imports_a_local_file_and_names_the_next_tool(wire: Wire):
    wire.handshake()
    payload = wire.payload("ingest_video", {"file_path": str(DEMO)})
    assert payload["mode"] == "local"
    assert payload["count"] == 1
    assert payload["project_id"] in payload["project_ids"]
    assert payload["imported"][0]["project_id"] == payload["project_id"]
    assert "transcribe_video" in payload["next_action"]


def test_ingest_video_with_both_sources_is_a_protocol_error(wire: Wire):
    """本地文件与链接二选一。两个都给属于参数错，走 -32602 —— 不许"挑一个用"，
    那会让调用方以为链接那条生效了。"""
    wire.handshake()
    message = wire.request(
        "tools/call",
        {"name": "ingest_video", "arguments": {"file_path": str(DEMO), "url": "https://e.com"}},
    )
    assert message["error"]["code"] == -32602
    assert "exactly one" in message["error"]["message"]


def test_extract_clips_create_makes_a_manual_candidate(wired):
    wire, project_id = wired
    _seed_transcript(wire, project_id)
    payload = wire.payload(
        "extract_clips",
        {
            "project_id": project_id,
            "mode": "create",
            "start_ms": 1000,
            "end_ms": 4000,
            "title": "手动片段",
        },
    )
    assert payload["mode"] == "create"
    candidate = payload["candidate"]
    assert candidate["start_ms"] == 1000 and candidate["end_ms"] == 4000
    assert candidate["source"] == "manual"
    assert payload["candidate_id"] == candidate["id"]
    assert "export_nle" in payload["next_action"]


def test_extract_clips_analyze_returns_a_job_that_finishes(wired):
    wire, project_id = wired
    _seed_transcript(wire, project_id)
    payload = wire.payload("extract_clips", {"project_id": project_id, "mode": "analyze"})
    assert payload["job_id"], "analyze 是异步任务，必须给 job id"
    final = _wait_until_terminal(wire, payload["job_id"])
    assert final["status"] == "succeeded", final["error_message"]


def test_export_subtitle_writes_an_srt_for_a_seeded_transcript(wired):
    wire, project_id = wired
    before = wire.call("export_subtitle", {"project_id": project_id})
    assert before["isError"] is True
    assert before["structuredContent"]["code"] == "CONFLICT", "没有字幕时该说「先去转录」"

    _seed_transcript(wire, project_id)
    payload = wire.payload("export_subtitle", {"project_id": project_id})
    formats = [item["format"] for item in payload["files"]]
    assert "srt" in formats
    written = Path(payload["files"][0]["path"])
    assert written.is_file() and written.stat().st_size > 0


def test_export_nle_fcpxml_delivers_a_project_file(wired):
    wire, project_id = wired
    _seed_transcript(wire, project_id)
    candidate = wire.payload(
        "extract_clips",
        {"project_id": project_id, "mode": "create", "start_ms": 0, "end_ms": 3000},
    )["candidate_id"]
    payload = wire.payload(
        "export_nle",
        {"project_id": project_id, "channel": "fcpxml", "candidate_id": candidate},
    )
    job_id = payload["job"]["id"]
    final = _wait_until_terminal(wire, job_id)
    assert final["status"] == "succeeded", final["error_message"]
    result = final["result"]
    assert result["channel"] == "fcpxml"
    assert result["clip_count"] == 1
    delivered = Path(result["path"])
    assert delivered.is_file() and delivered.suffix == ".fcpxml"


def test_export_markdown_note_writes_a_note_folder(wired):
    wire, project_id = wired
    _seed_transcript(wire, project_id)
    missing = wire.call("export_markdown_note", {"project_id": project_id})
    assert missing["isError"] is True
    assert missing["structuredContent"]["code"] == "NOT_FOUND"

    _seed_summary(wire, project_id)
    payload = wire.payload(
        "export_markdown_note", {"project_id": project_id, "include_frames": False}
    )
    assert payload["target"] == "project"
    assert payload["format"] == "folder"
    markdown = Path(payload["markdown_path"])
    assert markdown.is_file() and markdown.stat().st_size > 0
    assert payload["bytes"] > 0


def test_export_markdown_note_needs_one_target(wire: Wire):
    """项目与合集二选一：两个都不给属于参数错。"""
    wire.handshake()
    message = wire.request("tools/call", {"name": "export_markdown_note", "arguments": {}})
    assert message["error"]["code"] == -32602
    assert "project_id" in message["error"]["message"]


def test_get_job_status_and_cancel_job_round_trip(wire: Wire):
    wire.handshake()
    job = wire.server.rpc("job.demo.submit", {"seconds": 0.3})
    job_id = job["id"]

    status = wire.payload("get_job_status", {"job_id": job_id})
    assert status["job_id"] == job_id
    assert set(status) >= {
        "status",
        "progress",
        "stage",
        "result",
        "error_code",
        "error_message",
        "cancel_requested",
        "next_action",
    }

    final = _wait_until_terminal(wire, job_id)
    assert final["status"] == "succeeded"
    late = wire.payload("cancel_job", {"job_id": job_id})
    assert late["canceled"] is False, "终态任务取消是幂等 no-op，不许声称撤销了"
    assert late["status"] == "succeeded"


# ============================================================ ⑤ 有限等待


def test_clamp_wait_keeps_zero_clamps_negative_nan_and_the_cap():
    """四类边界都要落到具体数值上：负数与 NaN 按 0（调用方想表达"不等"），超限钳到 120。"""
    assert mcp.clamp_wait(None) == 0.0
    assert mcp.clamp_wait(0) == 0.0
    assert mcp.clamp_wait(-1) == 0.0
    assert mcp.clamp_wait(float("nan")) == 0.0
    assert mcp.clamp_wait(3) == 3.0
    assert mcp.clamp_wait(999) == mcp.MAX_WAIT_SECONDS == 120.0
    assert mcp.clamp_wait(120) == 120.0
    assert mcp.clamp_wait(120.5) == 120.0


def test_clamp_wait_rejects_a_non_number():
    with pytest.raises(mcp._InvalidParams):
        mcp.clamp_wait("abc")


def test_wait_seconds_zero_returns_the_job_id_without_polling(wired):
    """0 的意思是"别等"，应答必须立刻带 job id，且不许有 timed_out。"""
    wire, project_id = wired
    _seed_transcript(wire, project_id)
    started = time.monotonic()
    payload = wire.payload(
        "extract_clips", {"project_id": project_id, "mode": "analyze", "wait_seconds": 0}
    )
    elapsed = time.monotonic() - started
    assert payload["job_id"]
    assert "timed_out" not in payload
    assert elapsed < 5.0, f"wait_seconds=0 却等了 {elapsed:.2f}s"


def test_a_short_wait_times_out_without_canceling_the_job(wire: Wire):
    """超时只把控制权还回去，**不许**取消任务。

    现场差别很大：取消等于用户的一个"等太久"变成了"任务没了"，而正确行为是
    timed_out=True + status=running，让调用方拿 job_id 继续轮询。
    """
    wire.handshake()
    job = wire.server.rpc("job.demo.submit", {"seconds": 3.0})
    job_id = job["id"]

    payload = wire.server.wait_jobs([job_id], 0.3, None)
    assert payload is not None, "3 秒的任务在 0.3 秒内不可能结束"
    assert payload["timed_out"] is True
    assert payload["status"] in ("queued", "running")
    assert payload["job_id"] == job_id
    assert job_id in payload["next_action"]

    still = wire.payload("get_job_status", {"job_id": job_id})
    assert still["cancel_requested"] is False, "超时把任务取消了"
    assert still["status"] in ("queued", "running")

    wire.payload("cancel_job", {"job_id": job_id})


def test_the_schema_cap_and_the_clamp_agree(wire: Wire):
    """schema 的上界与 clamp 的上界必须是同一个数，否则客户端校验过的值会被再钳一次。"""
    schema = mcp.TOOLS["transcribe_video"]["inputSchema"]["properties"]["wait_seconds"]
    assert schema["maximum"] == mcp.MAX_WAIT_SECONDS


def test_a_wait_with_a_progress_token_emits_notifications(wire: Wire):
    """带 progressToken 的等待要发 notifications/progress —— 这是客户端唯一的长任务进度来源。"""
    wire.handshake()
    job = wire.server.rpc("job.demo.submit", {"seconds": 2.0})
    job_id = job["id"]

    payload = wire.server.wait_jobs([job_id], 0.3, "tok-1")
    assert payload is not None and payload["timed_out"] is True

    progress = [m for m in wire.lines() if m.get("method") == "notifications/progress"]
    assert progress, "带令牌却没有一条进度通知"
    for message in progress:
        assert message["jsonrpc"] == "2.0"
        assert "id" not in message, "通知不许带 id"
        params = message["params"]
        assert params["progressToken"] == "tok-1"
        assert params["total"] == 100
        assert params["message"].startswith(job_id)
    progresses = [m["params"]["progress"] for m in progress]
    assert progresses == sorted(progresses), "进度必须单调不减"

    wire.payload("cancel_job", {"job_id": job_id})


def test_a_wait_without_a_token_emits_nothing(wire: Wire):
    """没有令牌就一条都不发：客户端认不出的通知只是噪声。"""
    wire.handshake()
    job = wire.server.rpc("job.demo.submit", {"seconds": 2.0})
    job_id = job["id"]
    before = len(wire.lines())
    wire.server.wait_jobs([job_id], 0.3, None)
    after = wire.lines()[before:]
    assert [m for m in after if m.get("method") == "notifications/progress"] == []
    wire.payload("cancel_job", {"job_id": job_id})


# ============================================================ ⑥ 优雅退出


def test_shutdown_cancels_the_recorded_jobs_and_then_closes_the_service(
    wire: Wire, cfg_path: Path, monkeypatch
):
    """退出顺序：先逐个 `job.cancel`，再 `service.close()`。反了就是孤儿进程。

    `_jobs_seen` 平时由 `call_tool` 从工具载荷里填；这里没有对应的 MCP 工具能提交
    一个"跑 5 秒"的任务，所以直接把一个**真在跑**的 job id 放进去 —— 被测的是关停
    的取消+关停顺序，不是那个集合怎么被填的。
    """
    wire.handshake()
    job = wire.server.rpc("job.demo.submit", {"seconds": 5.0})
    job_id = job["id"]
    service = wire.server.service()
    wire.server._jobs_seen.add(job_id)

    calls: list[tuple[str, dict]] = []
    real_dispatch = service.dispatch

    def recording_dispatch(method: str, params: dict | None = None) -> dict:
        calls.append((method, dict(params or {})))
        return real_dispatch(method, params)

    monkeypatch.setattr(service, "dispatch", recording_dispatch)

    wire.server.shutdown()

    cancels = [params.get("id") for method, params in calls if method == "job.cancel"]
    assert cancels == [job_id], f"关停没有取消自己建过的任务：{calls}"
    assert wire.server._service is None, "service 没被摘掉：后续调用会撞一个正在死的后端"
    assert wire.server._closed is True

    status, cancel_requested = _job_row(_db_path_of(cfg_path), job_id)
    assert cancel_requested == 1, "库里的 cancel_requested 没置位：取消根本没送到 job manager"
    assert status == "canceled", f"任务停在 {status}：子进程会留在那儿"

    late = service.dispatch("job.get", {"id": job_id})
    assert late["ok"] is False and late["error"]["code"] == "CONFLICT", "service.close() 没跑完"


def test_serve_stops_on_stdin_eof_and_shuts_the_server_down(cfg_path: Path, monkeypatch):
    """stdin 读到 EOF 就走同一条关停路径，返回值必须是 0（客户端按 0 判"正常结束"）。"""
    instances: list = []
    real = mcp._McpServer

    class Recorder(real):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            instances.append(self)

    monkeypatch.setattr(mcp, "_McpServer", Recorder)

    script = (
        "\n".join(
            [
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "initialize",
                        "params": {"protocolVersion": mcp.DEFAULT_PROTOCOL_VERSION},
                    }
                ),
                json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
                json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": 3,
                        "method": "tools/call",
                        "params": {"name": "get_workbench_info", "arguments": {}},
                    }
                ),
            ]
        )
        + "\n"
    )
    out = io.StringIO()
    code = mcp.serve(config_path=str(cfg_path), stdin=io.StringIO(script), stdout=out)

    assert code == 0
    assert len(instances) == 1
    instance = instances[0]
    assert instance._closed is True, "EOF 之后服务端还开着"
    assert instance._service is None, "service 没被摘掉"
    assert instance._jobs_seen == set()
    assert [json.loads(line)["id"] for line in out.getvalue().splitlines()] == [1, 2, 3]


def _project_with_summary(cfg_path: Path) -> str:
    """造一个"字幕+总结都齐"的项目，好让 `clip.analyze` 真的能起任务。

    为什么要这么绕：`clip.analyze` 在缺总结时会直接报 CONFLICT，一个任务都不建，
    而那条判据要测的正是"任务建了以后 EOF 会不会把它留下"。没有真任务的 EOF 测试
    是恒真的（断言 `orphans == []` 在空表上永远成立）。
    """
    from video_workbench.app.service import WorkbenchService

    service = WorkbenchService(config_path=str(cfg_path), picker=None)
    try:
        imported = service.dispatch("import.local", {"paths": [str(DEMO)]})
        project_id = imported["data"]["imported"][0]["project_id"]
        root = Path(service.repo.project_get(project_id)["root_dir"])
        segments = normalize(
            [
                {"start_ms": index * 2000, "end_ms": index * 2000 + 1800, "text": text}
                for index, text in enumerate(["今天讲三件事", "第一件事是定价", "第二件事是渠道"])
            ]
        )
        service.repo.transcript_upsert(
            project_id,
            segments=segments,
            language="zh",
            model="tiny",
            srt_path=str(root / "transcript.srt"),
        )
        service.repo.summary_insert(
            project_id,
            content={
                "one_line": "一句话总结",
                "summary_md": "正文",
                "key_points": ["要点一"],
                "timeline": [{"t": "00:05", "text": "开场"}],
                "caution": "",
                "comment_short": "",
            },
            content_md="正文",
            role="wengao",
            model="stub",
        )
    finally:
        service.close()
    return project_id


def test_eof_never_leaves_a_queued_job_behind(cfg_path: Path):
    """EOF 那一刻在途的任务必须被取消，不许留在库里当"下次启动再说"。

    这是孤儿进程的入口：任务表里一条 queued/running 记录会随着进程消失而永远
    没有 owner，而用户看到的是"进度条卡在 37%"。
    """
    project_id = _project_with_summary(cfg_path)
    script = (
        "\n".join(
            [
                json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}),
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "tools/call",
                        "params": {
                            "name": "extract_clips",
                            "arguments": {"project_id": project_id, "mode": "analyze"},
                        },
                    }
                ),
            ]
        )
        + "\n"
    )
    out = io.StringIO()
    assert mcp.serve(config_path=str(cfg_path), stdin=io.StringIO(script), stdout=out) == 0
    written = out.getvalue().splitlines()
    assert written, "服务端一行都没写"
    response = json.loads(written[-1])
    assert "result" in response, f"切片任务没起来：{response}"
    started = response["result"]["structuredContent"]
    assert started.get("job_id"), f"任务根本没起来，这条判据会变成恒真：{started}"

    conn = wbdb.connect(_db_path_of(cfg_path))
    try:
        rows = conn.execute("SELECT id, status, cancel_requested FROM wb_job").fetchall()
    finally:
        conn.close()
    assert rows, "一个任务都没建出来：这条判据会变成恒真"
    orphans = [row for row in rows if row[1] in ("queued", "running")]
    assert orphans == [], f"EOF 后留下在途任务：{orphans}"
    canceled = [row for row in rows if row[1] == "canceled"]
    assert canceled, f"任务既没跑完也没被取消：{rows}"


# ============================================================ ⑦ 审查回归判据


def test_wait_jobs_returns_terminal_result_and_marks_failed_as_error(wire: Wire, monkeypatch):
    """wait_seconds 等到终态必须带回真实 result/error，且失败任务翻成 isError=True。"""
    wire.handshake()

    def fake_rpc_ok(method: str, params: dict | None = None):
        if method == "clip.analyze":
            return {"job": {"id": "job_fast_ok", "status": "queued"}}
        if method == "job.get":
            return {
                "id": "job_fast_ok",
                "status": "succeeded",
                "progress": 1.0,
                "stage": "done",
                "result": {"candidates": 3},
            }
        raise AssertionError(f"unexpected rpc: {method}")

    monkeypatch.setattr(wire.server, "rpc", fake_rpc_ok)
    ok_res = wire.call(
        "extract_clips", {"project_id": "pj_1", "mode": "analyze", "wait_seconds": 5}
    )
    assert ok_res["isError"] is False
    ok_body = ok_res["structuredContent"]
    assert ok_body["timed_out"] is False
    assert ok_body["status"] == "succeeded"
    assert ok_body["result"] == {"candidates": 3}
    assert "get_job_status" not in ok_body["next_action"]

    def fake_rpc_fail(method: str, params: dict | None = None):
        if method == "clip.analyze":
            return {"job": {"id": "job_fast_fail", "status": "queued"}}
        if method == "job.get":
            return {
                "id": "job_fast_fail",
                "status": "failed",
                "progress": 0.4,
                "stage": "error",
                "error_code": "PROCESS_FAILED",
                "error_message": "boom",
            }
        raise AssertionError(f"unexpected rpc: {method}")

    monkeypatch.setattr(wire.server, "rpc", fake_rpc_fail)
    fail_res = wire.call(
        "extract_clips", {"project_id": "pj_1", "mode": "analyze", "wait_seconds": 5}
    )
    assert fail_res["isError"] is True
    fail_body = fail_res["structuredContent"]
    assert fail_body["timed_out"] is False
    assert fail_body["status"] == "failed"
    assert fail_body["error_code"] == "PROCESS_FAILED"
    assert fail_body["error_message"] == "boom"
    assert "job_fast_fail" in fail_body["next_action"]

    def fake_rpc_multi(method: str, params: dict | None = None):
        if method == "transcribe.start":
            return {
                "jobs": [{"id": "job_ok"}, {"id": "job_bad"}],
                "count": 2,
                "skipped": [],
            }
        if method == "job.get":
            jid = (params or {}).get("id")
            if jid == "job_ok":
                return {"id": "job_ok", "status": "succeeded", "progress": 1.0, "result": {"ok": 1}}
            return {
                "id": "job_bad",
                "status": "failed",
                "progress": 0.2,
                "error_code": "IO",
                "error_message": "disk full",
            }
        raise AssertionError(f"unexpected rpc: {method}")

    monkeypatch.setattr(wire.server, "rpc", fake_rpc_multi)
    multi_res = wire.call("transcribe_video", {"project_id": "pj_1", "wait_seconds": 5})
    assert multi_res["isError"] is True
    multi_body = multi_res["structuredContent"]
    assert multi_body["status"] == "failed"
    assert multi_body["job_ids"] == ["job_ok", "job_bad"]
    assert "job_bad" in multi_body["next_action"]
    assert "failed" in multi_body["next_action"]


def test_export_nle_and_export_subtitle_track_async_jobs_for_wait_and_shutdown(wired, monkeypatch):
    """export_nle 与 export_subtitle(soft/hard) 起异步任务时必须登记 _jobs_seen 并支持 wait_seconds。"""
    wire, project_id = wired
    _seed_transcript(wire, project_id)

    # export_subtitle(mode="none") 保持同步且不登记空 job_id
    sync_sub = wire.payload("export_subtitle", {"project_id": project_id, "mode": "none"})
    assert sync_sub["job_id"] == ""
    assert "" not in wire.server._jobs_seen

    # export_nle 始终异步：wait_seconds 可直接等到终态，且登记 _jobs_seen
    candidate = wire.payload(
        "extract_clips",
        {"project_id": project_id, "mode": "create", "start_ms": 0, "end_ms": 3000},
    )["candidate_id"]
    nle_done = wire.payload(
        "export_nle",
        {
            "project_id": project_id,
            "channel": "fcpxml",
            "candidate_id": candidate,
            "wait_seconds": 30,
        },
    )
    assert nle_done["timed_out"] is False
    assert nle_done["status"] == "succeeded"
    assert nle_done["job_id"] in wire.server._jobs_seen
    assert nle_done["result"]["channel"] == "fcpxml"

    # export_subtitle(mode="soft") 返回异步 job_id：必须进入 _jobs_seen 且 shutdown 时取消
    canceled: list[str] = []
    real_service = wire.server.service()
    real_dispatch = real_service.dispatch

    def stub_dispatch(method: str, params: dict | None = None):
        if method == "subtitle.export":
            return {"ok": True, "data": {"job_id": "job_sub_soft", "mode": "soft"}}
        if method == "job.cancel" and (params or {}).get("id") == "job_sub_soft":
            canceled.append("job_sub_soft")
            return {"ok": True, "data": {"id": "job_sub_soft", "status": "canceled"}}
        return real_dispatch(method, params)

    monkeypatch.setattr(real_service, "dispatch", stub_dispatch)
    soft_sub = wire.payload("export_subtitle", {"project_id": project_id, "mode": "soft"})
    assert soft_sub["job_id"] == "job_sub_soft"
    assert "job_sub_soft" in wire.server._jobs_seen
    assert "get_job_status" in soft_sub["next_action"]

    wire.server.shutdown()
    assert "job_sub_soft" in canceled


def test_percent_of_and_emit_progress_scale_to_0_100(wire: Wire, monkeypatch):
    """工具载荷保持 0.0..1.0，notifications/progress 换算为 0..100（total=100）。"""
    assert mcp.percent_of(0.0) == 0.0
    assert mcp.percent_of(0.5) == 50.0
    assert mcp.percent_of(1.0) == 100.0
    assert mcp.percent_of(float("nan")) == 0.0
    assert mcp.percent_of(1.5) == 100.0
    assert mcp.percent_of(-0.2) == 0.0

    wire.handshake()
    monkeypatch.setattr(
        wire.server,
        "rpc",
        lambda method, params=None: {
            "id": "job_half",
            "status": "running",
            "progress": 0.5,
            "stage": "asr",
        },
    )
    timed = wire.server.wait_jobs(["job_half"], 0.05, "tok-half")
    assert timed is not None
    assert timed["timed_out"] is True
    assert timed["progress"] == 0.5

    notes = [m for m in wire.lines() if m.get("method") == "notifications/progress"]
    assert len(notes) == 1
    assert notes[0]["params"]["progressToken"] == "tok-half"
    assert notes[0]["params"]["progress"] == 50.0
    assert notes[0]["params"]["total"] == 100


def test_get_workbench_info_uses_electron_runtime_and_onboard_blocking(wire: Wire, monkeypatch):
    """get_workbench_info 必传 runtime='electron' 且仅按 onboard.blocking 判 ready。"""
    wire.handshake()
    seen_onboard_params: list[dict] = []

    def fake_rpc(method: str, params: dict | None = None):
        if method == "app.info":
            return {"version": "0.1.0", "deps": {"ffmpeg": True}}
        if method == "app.onboard":
            seen_onboard_params.append(dict(params or {}))
            return {
                "first_run": False,
                "ok_count": 2,
                "total": 5,
                "blocking": [],
                "steps": [
                    {"id": "ffmpeg", "status": "ok", "title": "FFmpeg", "hint": ""},
                    {"id": "model", "status": "ok", "title": "ASR", "hint": ""},
                    {"id": "bili", "status": "todo", "title": "B站", "hint": "可选"},
                    {"id": "llm", "status": "todo", "title": "LLM", "hint": "可选"},
                    {"id": "cuda", "status": "missing", "title": "CUDA", "hint": "可选"},
                ],
            }
        if method == "nle.info":
            return {"default_channel": "fcpxml", "channels": []}
        if method == "library.list":
            return {"total": 0, "items": []}
        raise AssertionError(f"unexpected rpc: {method}")

    monkeypatch.setattr(wire.server, "rpc", fake_rpc)
    info = wire.payload("get_workbench_info")
    assert seen_onboard_params == [{"runtime": "electron"}]
    assert info["readiness"]["ready"] is True
    assert info["readiness"]["blocking_steps"] == []
    assert {s["id"] for s in info["readiness"]["optional_steps"]} == {"bili", "llm", "cuda"}
    assert info["next_action"]["kind"] == "ingest"
    assert "summarize_video" in info["next_action"].get("note", "")


def test_ingest_video_url_resolves_once_and_forwards_metadata(wire: Wire, monkeypatch):
    """ingest_video(url=...) 只调一次 download.resolve，并把 items/up_name/collection_title 透传下去。"""
    wire.handshake()
    calls: list[tuple[str, dict]] = []

    def fake_rpc(method: str, params: dict | None = None):
        calls.append((method, dict(params or {})))
        if method == "download.resolve":
            return {
                "kind": "video",
                "title": "测试合集",
                "count": 1,
                "platform": "bilibili",
                "up_name": "测试UP",
                "collection_title": "合集A",
                "items": [{"index": 1, "title": "P1", "url": "https://www.bilibili.com/video/BV1"}],
            }
        if method == "download.start":
            return {"job": {"id": "job_dl_1", "status": "queued"}, "count": 1, "title": "测试合集"}
        raise AssertionError(f"unexpected rpc: {method}")

    monkeypatch.setattr(wire.server, "rpc", fake_rpc)
    body = wire.payload("ingest_video", {"url": "https://www.bilibili.com/video/BV1"})
    assert body["job_id"] == "job_dl_1"
    resolve_calls = [p for m, p in calls if m == "download.resolve"]
    start_calls = [p for m, p in calls if m == "download.start"]
    assert len(resolve_calls) == 1
    assert len(start_calls) == 1
    assert start_calls[0]["up_name"] == "测试UP"
    assert start_calls[0]["collection_title"] == "合集A"
    assert len(start_calls[0]["items"]) == 1


def test_summarize_video_extra_prompt_bool_and_serve_stdin_none(
    wire: Wire, cfg_path: Path, monkeypatch
):
    """extra_prompt 是布尔开关（保留 False）；stdin=None 时 serve 优雅退出 0。"""
    wire.handshake()
    tools = {t["name"]: t for t in wire.request("tools/list")["result"]["tools"]}
    assert (
        tools["summarize_video"]["inputSchema"]["properties"]["extra_prompt"]["type"] == "boolean"
    )

    bad = wire.request(
        "tools/call",
        {"name": "summarize_video", "arguments": {"project_id": "pj_1", "extra_prompt": "text"}},
    )
    assert bad["error"]["code"] == -32602

    seen: list[tuple[str, dict]] = []

    def fake_rpc(method: str, params: dict | None = None):
        seen.append((method, dict(params or {})))
        return {
            "job": {"id": "job_sum_1", "status": "queued"},
            "role": "wengao",
            "model": "stub",
            "provider": "openai",
            "segments": 3,
        }

    monkeypatch.setattr(wire.server, "rpc", fake_rpc)
    # 真转发：extra_prompt=False 与 summary_language="en-US" 必须原样出现在 summary.start
    # 的入参里。reserved 那层回声已经撤掉，谁把它加回来这条会红（因为不再有那个键）。
    body = wire.payload(
        "summarize_video",
        {"project_id": "pj_1", "extra_prompt": False, "summary_language": "en-US"},
    )
    assert "reserved" not in body
    start = [p for m, p in seen if m == "summary.start"]
    assert len(start) == 1
    assert start[0]["extra_prompt"] is False
    assert start[0]["summary_language"] == "en-US"

    # 没传就不带键：summary.start 那边看到的是"没传"，不是 None 被折成 False。
    seen.clear()
    wire.payload("summarize_video", {"project_id": "pj_1"})
    bare = [p for m, p in seen if m == "summary.start"][0]
    assert "extra_prompt" not in bare
    assert "summary_language" not in bare

    monkeypatch.setattr(sys, "stdin", None)
    assert mcp.serve(config_path=str(cfg_path), stdin=None, stdout=io.StringIO()) == 0


# ============================================================ ⑨ 真子进程冒烟


SMOKE_SCRIPT = (
    "\n".join(
        [
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2024-11-05",
                        "capabilities": {},
                        "clientInfo": {"name": "smoke", "version": "1"},
                    },
                }
            ),
            json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {"name": "get_workbench_info", "arguments": {}},
                }
            ),
        ]
    )
    + "\n"
)


@pytest.mark.parametrize(
    "tail",
    [
        ("-m", "video_workbench.mcp_server"),
        ("-m", "video_workbench.sidecar_entry", "--mcp"),
    ],
    ids=["mcp_server", "sidecar_entry"],
)
def test_the_real_process_writes_only_json_lines_and_exits_zero(cfg_path: Path, tail):
    """真起一个子进程。进程内的判据证明不了三件事，只有这一条能：

    1. **stdout 上一行都不是日志**。`logging` 的 StreamHandler 默认就指 stdout，
       一次 `basicConfig()` 就能把整条通道变成日志流 —— 而进程内的缓冲里看不见。
    2. **编码**。GBK 控制台下中文标题会变成 `UnicodeEncodeError` 或乱码，坏掉的
       一行 JSON 会让客户端报 -32700。
    3. **退出码**。EOF 之后必须 0；非 0 会被客户端读成"服务端崩了"。
    """
    env = dict(os.environ)
    env["PYTHONPATH"] = str(ROOT)
    env["PYTHONIOENCODING"] = "utf-8"
    argv = [sys.executable, *tail, "--config", str(cfg_path)]
    proc = subprocess.run(
        argv,
        input=SMOKE_SCRIPT,
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
        timeout=180,
    )
    assert proc.returncode == 0, f"stdout={proc.stdout!r} stderr={proc.stderr[-2000:]!r}"

    lines = [line for line in proc.stdout.splitlines() if line.strip()]
    assert lines, "一行都没写：stdout 是协议通道，空输出就是坏"
    messages = []
    for line in lines:
        try:
            messages.append(json.loads(line))
        except json.JSONDecodeError as exc:
            raise AssertionError(f"stdout 上出现非 JSON 行：{line!r}（{exc}）") from exc

    assert [message["id"] for message in messages] == [1, 2, 3]
    assert len(messages[1]["result"]["tools"]) == len(EXPECTED_TOOLS)
    info = messages[2]["result"]
    assert info["isError"] is False
    assert info["structuredContent"]["server"]["name"] == mcp.SERVER_NAME
