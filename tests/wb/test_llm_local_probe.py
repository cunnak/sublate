"""零 key 本机模型探测（`llm.local.probe`）的回归测试。

被测函数是 `infra.llm.probe_local_models`：首次启动向导靠它判断本机有没有
Ollama / LM Studio，**探测本身不许抛异常**——没开服务只是「这条产品线不存在」，
不是错误，更不该把整页向导打成报错。

守四条用户能感觉到的行为：

1. 两个服务都通 ⇒ `count == 2`，两条都 `available`，模型 id 来自响应体；
2. 只通 Ollama ⇒ `count == 1`，另一条 `reachable` 为假且 `error` 非空；
3. 两个都不通 ⇒ `count == 0`，两条 `error` 都非空，**不抛**；
4. 非回环地址 ⇒ 拒绝探测（这条路径的用户价值只有「本机那两个端口开着没有」，
   放行公网地址等于给向导装一根能往外打的探针）。

外加一条并发锁：两个目标各睡 0.5s，总耗时必须明显小于串行的 1.0s。串行实现会红。

传输层用 `monkeypatch` 换掉 `_urllib_get`，不真开端口也不联网。
"""

from __future__ import annotations

import json
import socket
import threading
import time
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from video_workbench.infra import llm


#: 每个目标「连不上」时假传输层要花的墙钟时间（秒）。只有并发那条用它。
SLOW_SEC = 0.5


@pytest.fixture(autouse=True)
def _clear_probe_env(monkeypatch):
    """注入口是环境变量，本机 shell 里设过就会串味，统一清掉。"""
    for name in ("WB_OLLAMA_PROBE_URL", "WB_LMSTUDIO_PROBE_URL"):
        monkeypatch.delenv(name, raising=False)
    yield


def _fake_getter(table):
    """按 URL 子串路由的假传输层。

    `table` 是 `{子串: (status, body)}`；没命中的子串按「连不上」处理
    （抛 `OSError`），这样「只通一个」不用另写一份实现。
    """

    def send(url, headers, timeout):
        for needle, reply in table.items():
            if needle in url:
                return reply
        raise OSError(f"连不上：{url}")

    return send


def _by_name(probed):
    return {item["name"]: item for item in probed}


def test_both_services_reachable(monkeypatch):
    """两个服务都在跑：各自报出自己的模型，且都标成可用。"""
    monkeypatch.setattr(
        llm,
        "_urllib_get",
        lambda proxy="": _fake_getter(
            {
                "11434": (200, '{"models": [{"name": "llama3.2:latest"}]}'),
                "1234": (200, '{"data": [{"id": "qwen2.5-7b-instruct"}]}'),
            }
        ),
    )
    out = llm.probe_local_models()

    assert out["count"] == 2
    assert len(out["probed"]) == 2
    services = _by_name(out["probed"])

    ollama = services["Ollama"]
    assert ollama["available"] is True
    assert ollama["reachable"] is True
    assert ollama["error"] == ""
    assert [m["id"] for m in ollama["models"]] == ["llama3.2:latest"]
    # base_url 是前端拿去建卡的地址（能发 chat/completions 的那个），不是探测用的
    # /api/tags —— 两者写成一个值必然有一条是错的。
    assert ollama["base_url"] == "http://127.0.0.1:11434/v1"
    assert ollama["protocol"] == "openai"

    studio = services["LM Studio"]
    assert studio["available"] is True
    assert [m["id"] for m in studio["models"]] == ["qwen2.5-7b-instruct"]
    assert studio["base_url"] == "http://127.0.0.1:1234/v1"
    assert studio["protocol"] == "openai"

    for item in out["probed"]:
        assert isinstance(item["latency_ms"], int)
        assert item["latency_ms"] >= 0
        for model in item["models"]:
            # 建卡要的两个键一个都不能少
            assert set(model) == {"id", "label"}


def test_only_ollama_reachable(monkeypatch):
    """只有 Ollama 在跑：另一条必须是「连不上」，而不是「没有模型」。"""
    monkeypatch.setattr(
        llm,
        "_urllib_get",
        lambda proxy="": _fake_getter({"11434": (200, '{"models": ["llama3"]}')}),
    )
    out = llm.probe_local_models()

    assert out["count"] == 1
    services = _by_name(out["probed"])
    assert services["Ollama"]["available"] is True
    studio = services["LM Studio"]
    assert studio["available"] is False
    assert studio["reachable"] is False
    assert studio["error"]
    assert studio["models"] == []
    assert isinstance(studio["latency_ms"], int)


def test_nothing_listening_does_not_raise(monkeypatch):
    """两个都没开：count 为 0，两条都带原因，整个调用**不抛**。"""
    monkeypatch.setattr(llm, "_urllib_get", lambda proxy="": _fake_getter({}))
    out = llm.probe_local_models()

    assert out["count"] == 0
    for item in out["probed"]:
        assert item["reachable"] is False
        assert item["available"] is False
        assert item["error"]
        assert item["base_url"]
        assert item["protocol"] == "openai"
        assert isinstance(item["latency_ms"], int)


def test_non_loopback_url_is_refused(monkeypatch):
    """注入公网地址要被拒，且报错点名「已拒绝」——不能悄悄发出去。

    两个目标都注入公网地址，假传输层对**任何** URL 都回 200 + 一堆模型：
    只要有一条被放行，`available` 就会翻真、`count` 变 1、`calls` 非空。
    三个读数一起证明「一次都没发出去」。地址用真实公网 IP（example.com 那段），
    不用 10./192.168./172.16./169.254. —— 那几个在 `_is_local_url` 眼里算「本机」，
    拿它们当反例测不到这条腿。
    """
    calls = []

    def send(url, headers, timeout):
        calls.append(url)
        return 200, '{"models": ["should-not-be-seen"]}'

    monkeypatch.setattr(llm, "_urllib_get", lambda proxy="": send)
    out = llm.probe_local_models(
        ollama_url="http://93.184.216.34:11434/api/tags",
        lmstudio_url="http://93.184.216.34:1234/v1/models",
    )

    for item in out["probed"]:
        assert item["reachable"] is False
        assert item["available"] is False
        assert "已拒绝" in item["error"]
        assert item["models"] == []
    assert out["count"] == 0
    assert calls == []


#: 只判 hostname 会放行的五种坏输入。前三条是 scheme 的洞：``urllib.request``
#: 默认装配 ``FileHandler`` / ``FTPHandler``，``file://localhost/C:/Windows/win.ini``
#: 的 hostname 就是回环，探针当场变成一条读本地文件的通道；后两条是 IPv4 区间没查
#: 到底 —— ``127.999.0.1`` 的 ``int(parts[0]) == 127`` 照样成立。
NON_HTTP_OR_BAD_IPV4 = (
    "file://localhost/C:/Windows/win.ini",
    "file://127.0.0.1/etc/passwd",
    "ftp://127.0.0.1/x",
    "http://127.0.0.1.999/api/tags",
    "http://127.999.0.1/api/tags",
)


@pytest.mark.parametrize("bad_url", NON_HTTP_OR_BAD_IPV4)
def test_a_non_http_or_out_of_range_url_is_refused(bad_url, monkeypatch):
    """这五种地址一次请求都不许发出去。

    判据是**结构性的**，不靠墙钟：假传输层一被调用就记账，最后必须 `calls == []`。
    只断 `reachable is False` 挡不住「先发出去再报错」的实现，`latency_ms == 0`
    也挡不住快机器上的 0ms —— 只有「getter 调用次数为 0」才是「没发」。
    """
    calls: list[str] = []

    def send(url, headers, timeout):
        calls.append(url)
        return 200, '{"models": ["should-not-be-seen"]}'

    monkeypatch.setattr(llm, "_urllib_get", lambda proxy="": send)
    out = llm.probe_local_models(ollama_url=bad_url, lmstudio_url=bad_url)

    assert calls == [], f"这五种地址不该发出任何请求，实际发了 {calls}"
    assert out["count"] == 0
    for item in out["probed"]:
        assert item["reachable"] is False
        assert item["available"] is False
        assert item["latency_ms"] == 0
        assert "已拒绝" in item["error"]
        assert item["models"] == []


def test_an_http_url_with_a_valid_ipv4_is_still_accepted(monkeypatch):
    """控制组：区间校验不许把正常的 127.x.y.z 一起挡掉。

    没有这条，「把 `_is_loopback_url` 写成恒 False」也能让上面那条参数化全绿。
    """
    calls: list[str] = []

    def send(url, headers, timeout):
        calls.append(url)
        return 200, '{"models": ["llama3"]}'

    monkeypatch.setattr(llm, "_urllib_get", lambda proxy="": send)
    out = llm.probe_local_models(
        ollama_url="http://127.0.0.1:11434/api/tags",
        lmstudio_url="http://127.0.1.1:1234/v1/models",
    )

    assert calls == [
        "http://127.0.0.1:11434/api/tags",
        "http://127.0.1.1:1234/v1/models",
    ]
    assert out["count"] == 2


def test_two_targets_are_probed_concurrently(monkeypatch):
    """两个目标各睡 0.5s，总耗时必须明显小于串行的 1.0s。

    这一步挡在首次启动向导最前面，串行两个超时上限加起来会让用户盯着一片空白
    等 1.6 秒。判据只看墙钟，不写死毫秒数（会被慢机器打红）。
    """

    def send(url, headers, timeout):
        time.sleep(SLOW_SEC)
        return 200, '{"models": ["m"]}'

    monkeypatch.setattr(llm, "_urllib_get", lambda proxy="": send)
    started = time.monotonic()
    out = llm.probe_local_models()
    elapsed = time.monotonic() - started

    assert out["count"] == 2
    assert elapsed < 2 * SLOW_SEC, f"两个目标各睡 {SLOW_SEC}s，总耗时 {elapsed:.3f}s —— 像是串行"


# ---------------------------------------------------------------- 真端口 / 真时钟

#: 没人监听的端口。用 1 与 2：这两个端口在 Windows 与 Linux 上都不会有服务，
#: 而且 127.0.0.1 过得了回环守卫 —— 测的是「连不上」，不是「被拒绝」。
DEAD_PORTS = ("http://127.0.0.1:1/api/tags", "http://127.0.0.1:2/v1/models")


def _serve_once(payload, *, hits):
    """起一个真 HTTP 服务，返回它的探测地址；用完由调用方 `shutdown()`。

    真起服务而不是 monkeypatch 传输层：这一步要证明「这条链路真的会发请求、
    真的把响应体读回来」。把 getter 换掉就只测到了「它拿到了我给的东西」。
    """
    body = json.dumps(payload).encode("utf-8")

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 —— BaseHTTPRequestHandler 的固定名字
            hits.append(self.path)
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):  # 别把每个请求打到 stderr
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{server.server_address[1]}/api/tags"


def test_a_real_http_server_is_probed_end_to_end():
    """真起一个 mock Ollama：模型 id 必须来自响应体，建卡地址必须是 /v1。

    `base_url` 与探测用的 `api_url` 是两个值：Ollama 的模型列表在 `/api/tags`，
    而能发 `chat/completions` 的前缀是 `/v1`。写成一个值必然有一条是错的 ——
    前端拿错那个，卡片建出来就调不通。
    """
    hits: list[str] = []
    server, url = _serve_once({"models": [{"name": "llama3.2:latest"}]}, hits=hits)
    try:
        out = llm.probe_local_models(ollama_url=url, lmstudio_url=DEAD_PORTS[1])
    finally:
        server.shutdown()
        server.server_close()

    assert hits == ["/api/tags"], "没真的发出去过请求"
    ollama = _by_name(out["probed"])["Ollama"]
    assert ollama["available"] is True
    assert ollama["reachable"] is True
    assert ollama["error"] == ""
    assert [m["id"] for m in ollama["models"]] == ["llama3.2:latest"]
    assert ollama["base_url"] == "http://127.0.0.1:11434/v1"
    assert ollama["protocol"] == "openai"


def test_two_dead_ports_do_not_raise():
    """两个死端口：`count` 为 0、两条都带原因、整个调用不抛。

    走真 socket 而不是假 getter —— 「连不上」这条腿的文案来自 urllib 的异常，
    替身掉传输层就测不到真实那句（`连不上：timed out`）。
    """
    out = llm.probe_local_models(ollama_url=DEAD_PORTS[0], lmstudio_url=DEAD_PORTS[1])

    assert out["count"] == 0
    assert len(out["probed"]) == 2
    for item in out["probed"]:
        assert item["reachable"] is False
        assert item["available"] is False
        assert item["error"]
        assert item["models"] == []
        assert isinstance(item["latency_ms"], int)


def test_dead_ports_are_probed_concurrently():
    """两个死端口要并发探：总耗时必须明显小于两个单目标之和。

    判据写成「比值」而不是写死毫秒：单目标耗时取决于本机 socket 超时行为，
    写死数字会被慢机器/别的系统打红。

    阈值取 **0.75** 而不是「小于 1.6 倍」那种写法：串行实现下总耗时≈单目标之和，
    比值≈1.0，任何大于 1 的阈值都会让它**照样通过**——那条断言就只是一句装饰。
    实测并发比值 0.51（单目标 0.62s / 0.62s，一起跑 0.63s），0.75 两头都留足余量。
    """
    getter = llm._urllib_get("")
    per_target = []
    for url in DEAD_PORTS:
        started = time.monotonic()
        llm._probe_one(llm.LOCAL_PROBE_TARGETS[0], url, getter=getter)
        per_target.append(time.monotonic() - started)

    started = time.monotonic()
    out = llm.probe_local_models(ollama_url=DEAD_PORTS[0], lmstudio_url=DEAD_PORTS[1])
    total = time.monotonic() - started

    assert out["count"] == 0
    serial = sum(per_target)
    ratio = total / serial if serial else 1.0
    assert ratio < 0.75, (
        f"两个目标单独跑共 {serial:.3f}s，一起跑 {total:.3f}s（比值 {ratio:.2f}）—— 像是串行"
    )


def test_the_env_var_reaches_the_same_probe_path(monkeypatch):
    """不传形参、只设环境变量也能探到 —— E2E 就是靠这个口注入本地 mock 的。

    另一条目标同时指到死端口：不指的话它会去探真机上的 1234，
    这台机器有没有开着 LM Studio 会决定用例红不红。
    """
    hits: list[str] = []
    server, url = _serve_once({"models": ["qwen2.5"]}, hits=hits)
    monkeypatch.setenv("WB_OLLAMA_PROBE_URL", url)
    monkeypatch.setenv("WB_LMSTUDIO_PROBE_URL", DEAD_PORTS[1])
    try:
        out = llm.probe_local_models()
    finally:
        server.shutdown()
        server.server_close()

    assert hits == ["/api/tags"]
    assert out["count"] == 1
    assert _by_name(out["probed"])["Ollama"]["available"] is True


def test_the_parameter_wins_over_the_env_var(monkeypatch):
    """形参优先级高于环境变量：设置页手动填的地址必须压过测试注入口。

    环境变量指死端口、形参指真服务：若优先级反了，读数会是「连不上」。
    """
    hits: list[str] = []
    server, url = _serve_once({"models": ["llama3"]}, hits=hits)
    monkeypatch.setenv("WB_OLLAMA_PROBE_URL", DEAD_PORTS[0])
    try:
        out = llm.probe_local_models(ollama_url=url, lmstudio_url=DEAD_PORTS[1])
    finally:
        server.shutdown()
        server.server_close()

    assert hits == ["/api/tags"]
    ollama = _by_name(out["probed"])["Ollama"]
    assert ollama["available"] is True
    assert ollama["error"] == ""


# ---------------------------------------------------------------------------
# 失败归因（_probe_reason）：每一句都要回答「下一步干什么」
# ---------------------------------------------------------------------------
#
# 改造前这里只有三个分支，`URLError` 一律走 f"连不上：{reason}"。于是最常见的那
# 两个场景——「服务没启动」和「端口被防火墙丢包」——显示的都是
# 「连不上：timed out」，用户拿不到任何可执行信息。下面把五个成因各钉一条。


@pytest.mark.parametrize(
    ("exc", "must_contain"),
    [
        # 1) 超时：端口有东西在听但不回数据。
        (urllib.error.URLError(TimeoutError("timed out")), "超时"),
        (urllib.error.URLError(socket.timeout("timed out")), "超时"),
        # urllib 有时直接把字符串塞进 reason，不带异常对象。
        (urllib.error.URLError("timed out"), "超时"),
        (TimeoutError("timed out"), "超时"),
        # 2) 连接被拒：端口没人听——本机最常见，处置方式要直接写出来。
        (urllib.error.URLError(ConnectionRefusedError(10061, "refused")), "拒绝"),
        (urllib.error.URLError(OSError(10061, "No connection could be made")), "拒绝"),
        (ConnectionRefusedError(10061, "refused"), "拒绝"),
        # 3) 域名解析。
        (urllib.error.URLError(socket.gaierror(11001, "getaddrinfo failed")), "解析"),
        # 4) 服务活着但接口不对。
        (ConnectionResetError(10054, "reset"), "重置"),
    ],
)
def test_probe_reason_attributes_the_cause(exc, must_contain):
    """每个成因都要有**专属**说法，不许一律回「连不上：xxx」。"""
    reason = llm._probe_reason(exc)
    assert must_contain in reason, f"{type(exc).__name__} 归因错了：{reason!r}"
    # 归因句必须比原始异常字符串更有信息量，否则等于没做。
    assert reason.strip() and "timed out" not in reason.replace("超时", ""), reason


def test_probe_reason_http_error_is_not_connection_failure():
    """HTTP 错误状态 ≠ 连不上：服务在跑，是接口/版本/鉴权的问题。

    ``HTTPError`` 是 ``URLError`` 的子类，若分支顺序写反，404 会被说成
    「连不上」，用户去查网络方向就全错了。
    """
    err = urllib.error.HTTPError("http://127.0.0.1:11434/api/tags", 404, "Not Found", {}, None)
    reason = llm._probe_reason(err)
    assert "404" in reason
    assert "连不上" not in reason
    assert "服务" in reason


def test_probe_reason_keeps_unknown_text_visible():
    """认不出的原因原样带出去：不许把未知伪装成已知。"""
    reason = llm._probe_reason(urllib.error.URLError("unknown url type: xyz"))
    assert "unknown url type" in reason


def test_probe_reason_walks_into_the_wrapped_cause():
    """``URLError`` 是壳：归因要基于剥出来的内层异常。"""
    wrapped = urllib.error.URLError(ConnectionRefusedError(10061, "refused"))
    assert llm._unwrap_probe_error(wrapped) is wrapped.reason
    # HTTPError 不剥：它是「服务有响应」，和「连不上」是两回事。
    http = urllib.error.HTTPError("http://x", 500, "boom", {}, None)
    assert llm._unwrap_probe_error(http) is http


def test_probe_one_surfaces_the_attribution(monkeypatch):
    """归因要真的走到 ``error`` 字段上——前端读的就是它。"""

    def boom(url, headers, timeout):
        raise urllib.error.URLError(ConnectionRefusedError(10061, "refused"))

    out = llm._probe_one(
        llm.LOCAL_PROBE_TARGETS[0], llm.LOCAL_PROBE_TARGETS[0]["api_url"], getter=boom
    )
    assert out["available"] is False
    assert "拒绝" in out["error"]
    assert "timed out" not in out["error"]
