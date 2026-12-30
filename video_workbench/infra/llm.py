"""OpenAI 兼容的聊天接口客户端（P2-04 起用）。

**为什么自己写而不用 SDK。** 三个理由：

1. 只要 ``POST {base_url}/chat/completions`` 这一条路径。装一个 SDK 换来几十个用不到的
   依赖项，对"双击就能装"的桌面应用是负担。
2. 失败要能翻译成我们自己的错误码。SDK 抛的是 ``openai.APIStatusError``，到了界面上
   还是得翻译一遍，不如一开始就在边界处转。
3. 测试要能替换传输层。``ChatClient(transport=...)`` 把"怎么发 HTTP"抽出来，
   单测和本地假模型都不需要起服务器。

**超时与重试。** 只重试"重试有意义"的失败：429、5xx、连接错误、读超时。
401/403 立即失败（key 错了重试一百次也还是错）。
"""

from __future__ import annotations

import json
import os
import socket
import threading
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Iterable, Mapping, Protocol
from urllib.parse import urlsplit

from ..app.errors import WBError
from .http_policy import SafeRedirectHandler, read_text_limited, require_http_url

_PROBE_FLAGS = threading.local()

# 传输层签名：(url, payload_bytes, headers, timeout) -> (status, body_text)
Transport = Callable[[str, bytes, Mapping[str, str], float], tuple[int, str]]
# GET 用另一条签名（没有 body）。分开而不是给 Transport 加 method 参数：
# 加参数就得让已有的假传输层全部多接一个位置参数，改动面比新增一条大。
Getter = Callable[[str, Mapping[str, str], float], tuple[int, str]]

RETRY_STATUS = {408, 409, 425, 429, 500, 502, 503, 504}
MAX_ATTEMPTS = 3

# 默认 UA。为什么不能用 urllib 自带的那个：
# `Python-urllib/3.x` 命中 Cloudflare 防火墙的 "bad browser signature"（Error 1010），
# 会在**密钥完全正确**的情况下直接 403——用户看到的就是「别处能用，这里不能用」。
# 默认 UA 必须长得像浏览器：Cloudflare 的 1010 规则按「客户端指纹」放行或拦截。
# 实测同一把密钥、同一个地址：VideoWorkbench/0.1 一律 403，换成下面这串就 200。
DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
)

BACKOFF_SECONDS = (0.8, 2.4)


class ChatError(WBError):
    """带上原始状态码，日志里能直接看出是配额还是鉴权。"""

    def __init__(self, code: str, message: str, detail: str = "", status: int = 0) -> None:
        super().__init__(code, message, detail)
        self.status = int(status or 0)


def _urllib_transport(proxy: str = "") -> Transport:
    """默认传输：标准库 urllib。代理只认配置里的 llm.proxy（不走系统设置）。"""

    def send(
        url: str, payload: bytes, headers: Mapping[str, str], timeout: float
    ) -> tuple[int, str]:
        request = urllib.request.Request(url, data=payload, headers=dict(headers), method="POST")
        opener = _opener_for(proxy, url)
        try:
            with opener.open(request, timeout=timeout) as resp:
                return int(resp.status), read_text_limited(resp)
        except urllib.error.HTTPError as exc:  # 4xx/5xx 也带响应体，读出来才看得懂原因
            body = ""
            try:
                body = read_text_limited(exc)
            except Exception:  # noqa: BLE001
                body = ""
            return int(exc.code), body

    return send


_LOCAL_HOSTS = {"localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]", ""}


def _is_local_url(url: str) -> bool:
    """判断目标是不是本机/内网地址（这类请求永远不该走代理）。"""
    try:
        host = (urlsplit(url).hostname or "").strip().lower()
    except ValueError:
        return False
    if host in _LOCAL_HOSTS or host.endswith(".local"):
        return True
    parts = host.split(".")
    if len(parts) == 4 and all(p.isdigit() for p in parts):
        a, b = int(parts[0]), int(parts[1])
        if a == 127 or a == 10 or (a == 192 and b == 168) or (a == 172 and 16 <= b <= 31):
            return True
        if a == 169 and b == 254:
            return True
    return False


_LOOPBACK_HOSTS = {"localhost", "::1", "[::1]"}

#: 探针只放行这两个 scheme。不是洁癖：``urllib.request`` 默认装配的 handler 里
#: 就有 ``FileHandler``（``file://``）、``FTPHandler``（``ftp://``）、
#: ``DataHandler``（``data:``），它们的 hostname 一样可以是 ``localhost`` /
#: ``127.0.0.1``。只判 hostname 等于把 ``file://localhost/C:/Windows/win.ini``
#: 放行 —— 探针当场变成一条读本地文件的通道，而它走 IPC 不走 fetch，
#: 渲染层的 ``connect-src`` 管不到。
_ALLOWED_PROBE_SCHEMES = frozenset({"http", "https"})


def _is_loopback_url(url: str) -> bool:
    """判断目标是不是**回环**地址（``localhost`` / ``127.0.0.0/8`` / ``::1``）。

    为什么不能直接用 :func:`_is_local_url` —— 两个函数长得像，服务的是两件事，
    **合并任何一边都会破另一边的真实用例**：

    * :func:`_is_local_url` 回答的是「这个请求该不该走代理」，所以它必须把
      10/8、172.16–31、192.168/16、169.254/16、``.local`` 都算进来：用户的内网
      网关与 mDNS 主机就是这些地址，把它们塞进代理是实打实的故障（详见
      :func:`_opener_for` 的说明）。它**故意**宽。
    * 本函数回答的是「允不允许发这个请求」，服务的是 ``llm.local.probe`` 这道闸。
      那里放行任何非回环地址都是 SSRF：``169.254.169.254`` 是云元数据端点，
      ``192.168.x`` 是用户内网里的其它设备。渲染层的 CSP 挡不住这条 ——
      它走 IPC 不走 fetch。所以这里**只认回环**，故意窄。

    **scheme 也必须白名单**，不是只看 hostname：``urllib.request`` 默认就带
    ``FileHandler`` / ``FTPHandler`` / ``DataHandler``，``file://localhost/C:/Windows/win.ini``
    的 hostname 命中的就是回环。只判 hostname 会让这道闸从「探测本机模型服务」
    退化成「读本机任意文件」—— 而它走 IPC 不走 fetch，渲染层的 CSP 管不到。
    所以 ``scheme`` 只认 http / https，见 :data:`_ALLOWED_PROBE_SCHEMES`。

    IPv4 四段要逐段落在 0..255：只判 ``isdigit()`` 时 ``127.999.0.1`` 的
    ``int(parts[0]) == 127`` 照样成立，等于把闸开在一条根本不存在的地址上。

    空串、非法 URL、缺 hostname 一律 False（不认识的输入不放行、也不抛）；
    调用方要区分「空」与「非法」就自己先判空，:func:`_probe_one` 正是这么做的。
    """
    try:
        parsed = urlsplit(url)
        scheme = (parsed.scheme or "").strip().lower()
        host = (parsed.hostname or "").strip().lower()
    except ValueError:
        return False
    if scheme not in _ALLOWED_PROBE_SCHEMES:
        return False
    if not host:
        return False
    if host in _LOOPBACK_HOSTS:
        return True
    parts = host.split(".")
    if len(parts) != 4 or not all(p.isdigit() for p in parts):
        return False
    if not all(0 <= int(p) <= 255 for p in parts):
        return False
    return int(parts[0]) == 127


def _opener_for(proxy: str, url: str) -> urllib.request.OpenerDirector:
    """Explicit opener: http/https only, no file/ftp/data handlers, safe redirects."""
    require_http_url(url)
    proxy = (proxy or "").strip()
    allow_redirects = not getattr(_PROBE_FLAGS, "no_redirect", False)
    handlers = [
        urllib.request.HTTPHandler(), urllib.request.HTTPSHandler(),
        urllib.request.HTTPDefaultErrorHandler(),
        SafeRedirectHandler(allow_redirects=allow_redirects),
        urllib.request.HTTPErrorProcessor(),
    ]
    if _is_local_url(url):
        handlers.insert(0, urllib.request.ProxyHandler({}))
    elif proxy:
        handlers.insert(0, urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    else:
        handlers.insert(0, urllib.request.ProxyHandler())
    opener = urllib.request.OpenerDirector()
    for handler in handlers:
        opener.add_handler(handler)
    return opener


def _urllib_get(proxy: str = "") -> Getter:
    """默认 GET：列模型用。和 ``_urllib_transport`` 共用代理规则（只认 llm.proxy）。"""

    def send(url: str, headers: Mapping[str, str], timeout: float) -> tuple[int, str]:
        request = urllib.request.Request(url, headers=dict(headers), method="GET")
        opener = _opener_for(proxy, url)
        try:
            with opener.open(request, timeout=timeout) as resp:
                return int(resp.status), read_text_limited(resp)
        except urllib.error.HTTPError as exc:
            body = ""
            try:
                body = read_text_limited(exc)
            except Exception:  # noqa: BLE001
                body = ""
            return int(exc.code), body

    return send


def normalize_models(payload: Any) -> list[dict[str, str]]:
    """把各家 ``GET /models`` 的返回归一成 ``[{"id","owned_by"}]``。

    见过的三种形状（都不是猜测，是真跑出来的）：

    * 标准 OpenAI：``{"object":"list","data":[{"id":"gpt-4o","owned_by":"openai"}]}``
    * 网关常用：``{"models":["deepseek-chat", {...}]}``
    * 直给数组：``["qwen-max", "qwen-plus"]``

    统一按出现顺序去重（网关有时会重复列出同一个 id）。
    """
    raw: Any
    if isinstance(payload, dict):
        raw = payload.get("data")
        if raw is None:
            raw = payload.get("models")
        if raw is None:
            # 有的实现把列表塞在别的键里，只剩一个 list 值的情况也认
            lists = [v for v in payload.values() if isinstance(v, list)]
            raw = lists[0] if len(lists) == 1 else []
    elif isinstance(payload, list):
        raw = payload
    else:
        raw = []

    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for entry in raw if isinstance(raw, list) else []:
        if isinstance(entry, str):
            mid, owner = entry.strip(), ""
        elif isinstance(entry, dict):
            mid = str(entry.get("id") or entry.get("name") or entry.get("model") or "").strip()
            owner = str(entry.get("owned_by") or entry.get("owner") or "")
        else:
            continue
        if not mid or mid in seen:
            continue
        seen.add(mid)
        out.append({"id": mid, "owned_by": owner})
    return out


# ------------------------------------------------------------ 本机模型探测（零 key）


#: 本机两个常见「零配置」大模型服务的固定探测点。
#:
#: api_url 与 base_url **故意分开**：Ollama 的模型列表在 /api/tags，而它对外提供
#: OpenAI 兼容接口的前缀是 /v1 —— 写成一个值必然有一条是错的。base_url 是前端拿去
#: 直接建卡的地址，所以它必须是「能用 chat/completions 的那个」。
LOCAL_PROBE_TARGETS: tuple[dict[str, str], ...] = (
    {
        "name": "Ollama",
        "api_url": "http://127.0.0.1:11434/api/tags",
        "base_url": "http://127.0.0.1:11434/v1",
        "env": "WB_OLLAMA_PROBE_URL",
    },
    {
        "name": "LM Studio",
        "api_url": "http://127.0.0.1:1234/v1/models",
        "base_url": "http://127.0.0.1:1234/v1",
        "env": "WB_LMSTUDIO_PROBE_URL",
    },
)

#: 单目标超时上限（秒）。本机回环「连不上」就是服务没开，等再久也不会自己变好；
#: 而这一步挡在首次启动向导最前面，用户盯着一片空白等 1.6 秒会以为程序卡死。
#:
#: 取 0.6 而不是 0.8：urllib 的 timeout 只管 socket 层，实测「连一个没人监听的端口」
#: 从进 getter 到抛出来还要多花 60ms 左右（本机实测 860ms / timeout=0.8）。留出这段
#: 余量，才能保证「单目标实测 <= 0.8s」这条读数是真成立的。
LOCAL_PROBE_TIMEOUT = 0.6


def _blank_probe(target: Mapping[str, str]) -> dict[str, Any]:
    """探测结果的**完整骨架**。字段一个都不许少：前端就是照这份直接建卡的。"""
    return {
        "name": str(target.get("name") or ""),
        "base_url": str(target.get("base_url") or ""),
        "protocol": "openai",
        "available": False,
        "reachable": False,
        "latency_ms": 0,
        "models": [],
        "error": "",
    }


def _unwrap_probe_error(exc: BaseException) -> BaseException:
    """剥掉 urllib 的包装，拿到真正说明问题的那一层。

    ``URLError`` 本身是个壳：它把底层 socket 错误塞在 ``.reason`` 里。直接显示
    ``URLError`` 的字符串只会得到 ``<urlopen error timed out>`` 或更糟的
    ``<urlopen error [Errno 10061] ...>``——用户看不出「是没开服务，还是被防火墙
    拦了，还是代理在捣乱」。所以这里一层层剥到有意义的异常，再去归因。

    ``HTTPError`` 不剥：它是「服务在跑，但回了一个错误状态」，和「连不上」是两回事。
    """
    seen: set[int] = set()
    current: BaseException = exc
    while id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, urllib.error.HTTPError):
            return current
        reason = getattr(current, "reason", None)
        if isinstance(reason, BaseException):
            current = reason
            continue
        break
    return current


def _probe_reason(exc: BaseException) -> str:
    """把探测失败翻成一句能直接显示给用户的话（超时/拒连/解析/HTTP/其他）。"""
    root = _unwrap_probe_error(exc)

    # 4) 服务活着但接口不对：HTTPError 是 URLError 的子类，必须排在它前面判。
    if isinstance(root, urllib.error.HTTPError):
        code = int(getattr(root, "code", 0) or 0)
        hint = {
            401: "需要鉴权",
            403: "拒绝访问",
            404: "这个地址没有该接口，检查服务版本",
            405: "接口方法不对，检查服务版本",
        }.get(code, "服务在跑但这个接口返回了错误")
        return f"服务有响应，但返回 HTTP {code}（{hint}）"

    # 1) 超时。ConnectionRefusedError 也是 OSError，所以先判拒绝再判超时没意义——
    #    两者互斥，顺序只影响可读性；这里按「先具体后笼统」排。
    if isinstance(root, TimeoutError):
        return "连接超时：服务未启动、未响应或被防火墙拦截"

    # 2) 连接被拒：本机最常见，直接把处置方式写进句子。
    if isinstance(root, ConnectionRefusedError):
        return "连接被拒绝：端口没有服务在监听，先确认服务已启动"

    # 3) 域名解析。回环地址不该走到这里；真走到了说明地址被改坏了。
    if isinstance(root, socket.gaierror):
        return f"域名解析失败：{root}"

    if isinstance(root, ConnectionResetError):
        return "连接被对端重置：服务刚崩溃或被中间设备切断"

    if isinstance(root, urllib.error.URLError):
        # reason 可能是一句**字符串**而不是异常对象（urllib 在某些分支直接塞
        # 字符串进来，实测 URLError("timed out") 就是这样）。这种时候仍然要归因：
        # 只回一句 "连不上：timed out" 跟改造前一样没有信息量。
        reason = str(getattr(root, "reason", "") or root).strip()
        lowered = reason.lower()
        if "timed out" in lowered or "timeout" in lowered:
            return "连接超时：服务未启动、未响应或被防火墙拦截"
        if "refused" in lowered:
            return "连接被拒绝：端口没有服务在监听，先确认服务已启动"
        if "name or service not known" in lowered or "getaddrinfo" in lowered:
            return f"域名解析失败：{reason}"
        # 剩下的（如 unknown url type）本身已经是最清楚的描述，原样带出去。
        return f"连不上：{reason}"

    if isinstance(root, OSError):
        return f"网络错误：{root}"

    return f"探测失败：{type(root).__name__}: {root}"


def _probe_one(
    target: Mapping[str, str],
    url: str,
    *,
    getter: Getter,
    timeout: float = LOCAL_PROBE_TIMEOUT,
) -> dict[str, Any]:
    """探一个本机服务。**永不抛异常** —— 探不到就只是「这条产品线不存在」。

    注入地址（形参或环境变量）同样要过 :func:`_is_loopback_url`：放行非回环地址等于
    给向导装了一根能往外打的探针（SSRF），而这条路径的用户价值只有「本机那两个端口
    开着没有」。这里**故意不用** :func:`_is_local_url` —— 它把 169.254.169.254
    （云元数据）、192.168.x（用户内网设备）都算「本机」，那是给代理绕过的判据，
    不是给「允不允许发请求」的判据。理由写在 :func:`_is_loopback_url` 的 docstring 里。
    """
    started = time.monotonic()
    out = _blank_probe(target)
    url = str(url or "").strip()

    def _fail(message: str) -> dict[str, Any]:
        out["latency_ms"] = int((time.monotonic() - started) * 1000)
        out["error"] = message
        return out

    if not url:
        return _fail("探测地址为空")
    if not _is_loopback_url(url):
        return _fail(f"只允许探测本机回环地址（127.0.0.1 / localhost），已拒绝：{url}")

    _PROBE_FLAGS.no_redirect = True
    try:
        status, text = getter(url, {"Accept": "application/json"}, timeout)
    except Exception as exc:  # noqa: BLE001 —— 连不上/超时/系统错误都只是「没开」
        _PROBE_FLAGS.no_redirect = False
        return _fail(_probe_reason(exc))
    finally:
        _PROBE_FLAGS.no_redirect = False

    out["latency_ms"] = int((time.monotonic() - started) * 1000)
    out["reachable"] = True
    if not (200 <= status < 300):
        out["error"] = f"HTTP {status}"
        return out
    try:
        payload = json.loads(text or "null")
    except ValueError:
        out["error"] = "返回的不是 JSON"
        return out
    # normalize_models 归一出来的是 id / owned_by；建卡要的是 id / label，
    # 这里只换键名不重算 —— 归一口径只有那一份。
    models = [
        {"id": str(item["id"]), "label": str(item["id"])}
        for item in normalize_models(payload)
        if item.get("id")
    ]
    out["models"] = models
    out["available"] = bool(models)
    if not models:
        out["error"] = "服务在跑，但没有已下载的模型"
    return out


def probe_local_models(
    ollama_url: str = "",
    lmstudio_url: str = "",
    *,
    proxy: str = "",
    timeout: float = LOCAL_PROBE_TIMEOUT,
) -> dict[str, Any]:
    """并发探本机 Ollama 与 LM Studio，**永不抛异常**。

    地址优先级：显式形参 -> 环境变量 WB_OLLAMA_PROBE_URL / WB_LMSTUDIO_PROBE_URL ->
    上面的固定值。后两级是给测试与 E2E 注入本地 mock 服务用的（真起一个 http server
    比 mock 掉 getter 更能证明「这条链路真的会发请求」）。

    为什么要并发：串行两个 0.8 秒上限加起来 1.6 秒，而这是首次启动向导最前面那一步。
    并发之后总耗时约等于最慢的那一个。

    返回 {"probed": [...], "count": N}，其中 count 是 **available 为真的目标数**
    （「找到几套能用的本机模型」），不是 len(probed) —— 后者恒等于 2，没有信息量。
    """
    overrides = (ollama_url, lmstudio_url)
    getter = _urllib_get(proxy)

    urls: list[str] = []
    for index, target in enumerate(LOCAL_PROBE_TARGETS):
        injected = overrides[index] if index < len(overrides) else ""
        text = str(injected or "").strip()
        if not text:
            text = str(os.environ.get(target["env"]) or "").strip()
        urls.append(text or str(target["api_url"]))

    probed: list[dict[str, Any]] = [_blank_probe(target) for target in LOCAL_PROBE_TARGETS]
    with ThreadPoolExecutor(max_workers=len(LOCAL_PROBE_TARGETS)) as pool:
        futures = [
            (pool.submit(_probe_one, target, url, getter=getter, timeout=timeout), index)
            for index, (target, url) in enumerate(zip(LOCAL_PROBE_TARGETS, urls))
        ]
        for future, index in futures:
            try:
                probed[index] = future.result()
            except Exception as exc:  # noqa: BLE001 —— _probe_one 不该抛，这里只兜极端情况
                blank = _blank_probe(LOCAL_PROBE_TARGETS[index])
                blank["error"] = f"探测异常：{type(exc).__name__}: {exc}"
                probed[index] = blank

    return {"probed": probed, "count": sum(1 for item in probed if item.get("available"))}


class _SupportsChat(Protocol):  # pragma: no cover - 仅用于类型说明
    def chat(self, messages: Iterable[dict[str, str]], **kwargs: Any) -> str: ...


def _as_int(value: Any) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return 0
    return max(0, number)


class ChatClient:
    """一次请求 = 一次 ``chat``。批量、分批、进度由调用方管（那是业务逻辑）。"""

    def __init__(
        self,
        base_url: str = "",
        api_key: str = "",
        model: str = "",
        *,
        timeout: float = 120.0,
        proxy: str = "",
        transport: Transport | None = None,
        getter: Getter | None = None,
        sleep: Callable[[float], None] = time.sleep,
        provider_name: str = "",
        user_agent: str = "",
        extra_headers: Mapping[str, str] | None = None,
        thinking_protocol: str = "auto",
        allow_empty_key: bool = False,
        default_json_mode: bool = False,
        provider_profile: str = "cloud_standard",
    ) -> None:
        self.base_url = (require_http_url(base_url) if (base_url or "").strip() else "").rstrip("/")
        self.api_key = api_key or ""
        self.model = model or ""
        # 服务商名字只为报错文案与「测试连接」回显服务。它有值不代表能用，
        # 判据仍然走 configured/require。
        self.provider_name = provider_name or ""
        self.timeout = float(timeout or 120.0)
        self.proxy = proxy or ""
        self._transport = transport or _urllib_transport(self.proxy)
        self.user_agent = (user_agent or "").strip() or DEFAULT_USER_AGENT
        self.extra_headers = {
            str(k): str(v) for k, v in dict(extra_headers or {}).items() if str(k).strip()
        }
        self._session_id = ""
        self._lock = threading.Lock()
        self._getter = getter or _urllib_get(self.proxy)
        self._sleep = sleep
        # 用量计数：网关不一定回 usage，缺失时保持 0 而不是猜。
        # 计数放客户端而不是调用方，是因为一次总结会连着调十几次，
        # 每一处都手工累加必然漏。
        self.calls = 0
        self.prompt_tokens = 0
        self.completion_tokens = 0
        self.total_tokens = 0
        self.reasoning_tokens = 0
        # 关思考协议：auto 不注入任何扩展字段；其余四种见 config.THINKING_PROTOCOLS。
        # 协议是「打算怎么关」，thinking_fallback 记「发了但端点不认、已剥离重试」。
        self.thinking_protocol = str(thinking_protocol or "auto").strip().lower() or "auto"
        self.allow_empty_key = bool(allow_empty_key)
        self.default_json_mode = bool(default_json_mode)
        self.provider_profile = str(provider_profile or "cloud_standard")
        self.thinking_fallback = False

    # ------------------------------------------------------------- 列模型

    def _headers(self, *, json_body: bool) -> dict[str, str]:
        """按网关要求拼请求头。

        ``extra_headers`` 是给「需要私有请求头」的网关留的通用旋钮。
        ``opencode.ai`` 那家另外有一个固定的坑：``chat/completions`` 必须带
        ``x-opencode-session``（任意字符串都行，缺了回 400 MissingSessionID），
        这里给它补一个进程内稳定的值，用户不必自己去读文档。
        """
        headers = {
            "Accept": "application/json",
            "User-Agent": self.user_agent,
        }
        # 本地推理服务（llama.cpp / vLLM 等）通常不校验密钥；只有填了 key 才带
        # Authorization，空 key 时带一个 "Bearer " 反而会被某些网关判成坏凭证。
        if self.api_key:
            headers["Authorization"] = "Bearer " + self.api_key
        if json_body:
            headers["Content-Type"] = "application/json"
        headers.update(self.extra_headers)
        lowered = {k.lower() for k in headers}
        if "opencode.ai" in self.base_url.lower() and "x-opencode-session" not in lowered:
            with self._lock:
                if not self._session_id:
                    self._session_id = "wb-" + uuid.uuid4().hex[:16]
                session_id = self._session_id
            headers["x-opencode-session"] = session_id
        return headers

    def list_models(self) -> list[dict[str, str]]:
        """``GET {base_url}/models`` —— 这家密钥能用的模型有哪些。

        为什么要单独一个方法而不是塞进 ``chat``：这条路径**不需要 model**，
        用户正是在「还不知道有哪些模型」的时候点它。所以只校验地址与密钥，
        不走 ``require()``（那会把"没填模型"也算作没配置）。

        失败一律翻成 ``ChatError``，码和 ``chat`` 同一套：界面上 401 是
        「密钥不对」、连不上是 NETWORK，不需要另写一套文案。
        """
        required = [("base_url", self.base_url)]
        if not self.allow_empty_key:
            required.append(("api_key", self.api_key))
        missing = [name for name, value in required if not value]
        if missing:
            who = f"：{self.provider_name}" if self.provider_name else ""
            raise ChatError(
                "LLM_NOT_CONFIGURED",
                f"服务商还没有配置完整{who}",
                "缺：" + "、".join(missing),
            )
        url = f"{self.base_url}/models"

        headers = self._headers(json_body=False)
        try:
            status, text = self._getter(url, headers, self.timeout)
        except TimeoutError as exc:
            raise ChatError("LLM_TIMEOUT", "获取模型列表超时", str(exc)) from exc
        except OSError as exc:
            raise ChatError("NETWORK", "连不上大模型服务", str(exc)) from exc
        if not (200 <= status < 300):
            raise self._error_for(status, text)
        try:
            payload = json.loads(text or "null")
        except ValueError as exc:
            raise ChatError(
                "LLM_BAD_RESPONSE", "模型列表返回的不是 JSON", (text or "")[:400]
            ) from exc
        models = normalize_models(payload)
        if not models:
            # 200 但空列表：多半是网关不实现 /models（有的只认 chat 路径）。
            # 不当成成功——否则界面上会弹出「0 个模型」的空窗，用户以为坏了。
            raise ChatError(
                "LLM_BAD_RESPONSE",
                "这家没有返回可用模型列表",
                "该地址可能不支持 /models，手动填模型名即可",
            )
        return models

    # ------------------------------------------------------------- 装配

    @classmethod
    def from_config(
        cls, cfg: Any, *, transport: Transport | None = None, task: str = "", provider: str = ""
    ) -> "ChatClient":
        """按配置装配客户端。

        **传 ``task`` 才会走服务商映射**（``llm.tasks.<task>``），传 ``provider``
        则指名某一家（设置页「测试连接」用）。为什么不直接读 ``llm.base_url``：
        那是「当前生效服务商」的镜像，而任务可能指名另一家（文字走 DeepSeek、
        视觉走 GLM）。取参数只有 ``config.resolve_task_model`` 一个入口，
        界面、任务、报错文案都从它拿——避免出现「设置页显示 A 家、实际打 B 家」。
        """
        from video_workbench.config import resolve_provider_execution, resolve_task_model

        llm = getattr(cfg, "llm", cfg)
        picked = None
        if provider:
            from video_workbench.config import find_provider

            picked = find_provider(llm, provider)
            # 指名了一家不存在的服务商时**不要**造一个空客户端：那样报出来的是
            # 「这家还没填接口地址和密钥」，指的是一个根本不存在的服务商，把排查方向
            # 引到填表上去了。这里安静退到「任务/默认」那条路（与 resolve_task_model
            # 的「服务商写错就退下一条」一致），provider_name 仍带上用户写的名字，
            # 报错文案里能看出是哪一次点名没对上。
        subtitle_cfg = getattr(cfg, "subtitle", None)
        if picked is not None:
            execution = resolve_provider_execution(picked, subtitle_cfg)
            model = str(getattr(llm, "model", "") or "")
            if picked.models:
                model = model if model in picked.models else picked.models[0]
            return cls(
                base_url=picked.base_url,
                api_key=picked.api_key,
                model=model,
                timeout=float(getattr(llm, "timeout_seconds", 120) or 120),
                proxy=str(getattr(llm, "proxy", "") or ""),
                transport=transport,
                provider_name=picked.name,
                user_agent=str(getattr(llm, "user_agent", "") or ""),
                extra_headers=dict(getattr(llm, "extra_headers", {}) or {}),
                thinking_protocol=execution["thinking_protocol"],
                allow_empty_key=execution["allow_empty_key"],
                default_json_mode=execution["json_mode"],
                provider_profile=execution["profile"],
            )
        provider_obj, model = resolve_task_model(llm, task)
        execution = resolve_provider_execution(provider_obj, subtitle_cfg)
        provider_key = str(getattr(provider_obj, "api_key", "") or "")
        api_key = (
            provider_key
            if execution["allow_empty_key"]
            else (provider_key or str(getattr(llm, "api_key", "") or ""))
        )
        return cls(
            base_url=str(
                getattr(provider_obj, "base_url", "") or getattr(llm, "base_url", "") or ""
            ),
            api_key=api_key,
            model=str(model or ""),
            timeout=float(getattr(llm, "timeout_seconds", 120) or 120),
            proxy=str(getattr(llm, "proxy", "") or ""),
            transport=transport,
            provider_name=str(getattr(provider_obj, "name", "") or "") or (provider or ""),
            user_agent=str(getattr(llm, "user_agent", "") or ""),
            extra_headers=dict(getattr(llm, "extra_headers", {}) or {}),
            thinking_protocol=execution["thinking_protocol"],
            allow_empty_key=execution["allow_empty_key"],
            default_json_mode=execution["json_mode"],
            provider_profile=execution["profile"],
        )

    @property
    def configured(self) -> bool:
        key_ok = bool(self.api_key) or self.allow_empty_key
        return bool(self.base_url and key_ok and self.model)

    def require(self) -> None:
        """没配置就别往下走，省得在第一批请求里炸出 401。"""
        required = [("base_url", self.base_url), ("model", self.model)]
        if not self.allow_empty_key:
            required.insert(1, ("api_key", self.api_key))
        missing = [name for name, value in required if not value]
        if missing:
            # 报错要说清是**哪一家**没配齐。多服务商之后，「还没有配置大模型」
            # 用户不知道该点哪张卡；带上卡名一句就定位了。
            who = f"：{self.provider_name}" if self.provider_name else ""
            raise ChatError(
                "LLM_NOT_CONFIGURED",
                f"服务商还没有配置完整{who}",
                "缺：" + "、".join(missing),
            )

    # ------------------------------------------------------------- 请求

    def chat(
        self,
        messages: Iterable[dict[str, str]],
        *,
        temperature: float | None = None,
        max_tokens: int | None = None,
        model: str | None = None,
        json_mode: bool = False,
    ) -> str:
        self.require()
        payload: dict[str, Any] = {
            "model": model or self.model,
            "messages": list(messages),
            "stream": False,
        }
        if temperature is not None:
            payload["temperature"] = float(temperature)
        if max_tokens:
            payload["max_tokens"] = int(max_tokens)
        # 思考抑制字段与 response_format 都属于「扩展参数」：兼容端点未必认，
        # 认不认只有发过去才知道。这里按协议注入，下面 400/422 时整组剥离重试一次。
        extension_keys = self._apply_thinking_controls(payload)
        if bool(json_mode or self.default_json_mode):
            # 让服务端保证"只吐 JSON"。
            payload["response_format"] = {"type": "json_object"}
            extension_keys.append("response_format")

        url = f"{self.base_url}/chat/completions"
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")

        headers = self._headers(json_body=True)

        last: ChatError | None = None
        stripped = False
        attempt = 0
        while attempt < MAX_ATTEMPTS:
            try:
                status, text = self._transport(url, body, headers, self.timeout)
            except TimeoutError as exc:
                last = ChatError("LLM_TIMEOUT", "大模型响应超时", str(exc))
            except OSError as exc:  # 连接被拒、DNS 失败、代理不通都归这里
                last = ChatError("NETWORK", "连不上大模型服务", str(exc))
            else:
                if 200 <= status < 300:
                    if stripped:
                        with self._lock:
                            self.thinking_fallback = True
                    self._account(text)
                    return self._extract(text)
                last = self._error_for(status, text)
                if status in (400, 422) and extension_keys and not stripped:
                    # 只剥「我们自己加的」扩展字段，model/messages 等原样保留。
                    # 模型名不存在也会回 400/404，那种情况剥完再试仍会失败，
                    # 只多花一次请求，不会把真实错误盖掉。
                    for key in extension_keys:
                        payload.pop(key, None)
                    extension_keys = []
                    stripped = True
                    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                    continue
                if status not in RETRY_STATUS:
                    raise last
            if attempt < MAX_ATTEMPTS - 1:
                self._sleep(BACKOFF_SECONDS[min(attempt, len(BACKOFF_SECONDS) - 1)])
            attempt += 1
        raise last or ChatError("INTERNAL", "大模型调用失败")

    # ------------------------------------------------------------- 内部

    def _apply_thinking_controls(self, payload: dict[str, Any]) -> list[str]:
        """按 thinking_protocol 注入关思考字段，返回注入的键名列表。

        auto 不注入任何字段（留给网关默认行为）；其余四种各对应一类常见
        推理开关。返回键名是为了 400/422 时能精确剥离重试。
        """
        protocol = self.thinking_protocol
        if protocol == "enable_thinking":
            payload["enable_thinking"] = False
            return ["enable_thinking"]
        if protocol == "chat_template":
            payload["chat_template_kwargs"] = {"enable_thinking": False}
            return ["chat_template_kwargs"]
        if protocol == "reasoning_effort":
            payload["reasoning_effort"] = "none"
            return ["reasoning_effort"]
        if protocol == "reasoning_budget":
            payload["reasoning_budget_tokens"] = 0
            return ["reasoning_budget_tokens"]
        return []

    def _account(self, text: str) -> None:
        """把这次响应的 ``usage`` 累加进计数器。

        解析失败要静默——统计出错不该把已经成功的调用判成失败。
        """
        prompt = 0
        completion = 0
        total = 0
        reasoning = 0
        try:
            data = json.loads(text)
        except ValueError:
            data = None
        usage = data.get("usage") if isinstance(data, dict) else None
        if isinstance(usage, dict):
            prompt = _as_int(usage.get("prompt_tokens"))
            completion = _as_int(usage.get("completion_tokens"))
            total = _as_int(usage.get("total_tokens")) or (prompt + completion)
            details = usage.get("completion_tokens_details")
            if isinstance(details, dict):
                reasoning = _as_int(details.get("reasoning_tokens"))
            if not reasoning:
                # 少数网关把 reasoning_tokens 直接平铺在 usage 上。
                reasoning = _as_int(usage.get("reasoning_tokens"))
        with self._lock:
            self.calls += 1
            self.prompt_tokens += prompt
            self.completion_tokens += completion
            self.total_tokens += total
            self.reasoning_tokens += reasoning

    def usage_summary(self) -> dict[str, Any]:
        """返回本客户端累计用量，含思考 token 与思考抑制状态。

        这是给上层做诊断快照用的，不参与请求构造，也不改任何计数器。
        """
        with self._lock:
            calls = self.calls
            prompt = self.prompt_tokens
            completion = self.completion_tokens
            reasoning = self.reasoning_tokens
            total = self.total_tokens
            thinking_fallback = self.thinking_fallback
        return {
            "calls": calls,
            "prompt_tokens": prompt,
            "completion_tokens": completion,
            "reasoning_tokens": reasoning,
            "total_tokens": total,
            "reasoning_ratio": round(reasoning / max(1, completion), 4),
            "thinking_protocol": self.thinking_protocol,
            "thinking_fallback": thinking_fallback,
        }

    def _error_for(self, status: int, text: str) -> ChatError:
        from video_workbench.infra.log import redact as _redact
        snippet = _redact((text or "").strip())[:400]
        if status == 401:
            return ChatError(
                "LLM_AUTH", "大模型鉴权失败（api_key 不对或没有权限）", snippet, status
            )
        if status == 403:
            # 403 ≠ 密钥错。最常见是 CDN 按客户端指纹/UA 拦人（Cloudflare 1010）。
            # 文案必须把这条说清，否则用户会一直怀疑自己的 key。
            low = snippet.lower()
            if "cloudflare" in low or "1010" in low or "blocked access" in low:
                why = "被服务端前面的 CDN 拦了（Cloudflare 1010：按客户端指纹/UA 判定为机器人）"
                tip = "密钥本身没问题。可在设置里填代理再试；或在「上下文与长素材」填一个自己的 llm.user_agent"
            else:
                why = "服务端拒绝了这次请求（403，不是密钥格式问题）"
                tip = "该 key 可能没有这个接口或模型的权限"
            return ChatError("LLM_FORBIDDEN", why, (tip + " | " + snippet)[:600], status)
        if status == 429:
            return ChatError("LLM_RATE_LIMIT", "大模型限流，稍后再试", snippet, status)
        if status in (400, 404, 422):
            return ChatError(
                "LLM_BAD_REQUEST", "大模型拒绝了这次请求（模型名或参数不对）", snippet, status
            )
        if status >= 500:
            return ChatError("LLM_UPSTREAM", "大模型服务端错误", snippet, status)
        return ChatError("LLM_FAILED", f"大模型调用失败（HTTP {status}）", snippet, status)

    @staticmethod
    def _extract(text: str) -> str:
        try:
            data = json.loads(text)
        except ValueError as exc:
            raise ChatError(
                "LLM_BAD_RESPONSE", "大模型返回的不是 JSON", (text or "")[:400]
            ) from exc
        choices = data.get("choices") or []
        if not choices:
            # 有些网关把错误塞进 200 的 body 里，这种情况也要说清楚
            raise ChatError(
                "LLM_BAD_RESPONSE", "大模型没有返回内容", json.dumps(data, ensure_ascii=False)[:400]
            )
        choice = choices[0] or {}
        message = choice.get("message") or {}
        content = message.get("content")
        if isinstance(content, list):  # 少数实现返回分段结构
            content = "".join(
                str(part.get("text", "")) for part in content if isinstance(part, dict)
            )
        out = str(content or "").strip()
        if out:
            return out

        # 空正文不能当成功返回。推理型模型（gateway 的 auto/*、deepseek-reasoner 等）
        # 在 max_tokens 不够时会把预算全烧在 reasoning 上，content 给 null、
        # finish_reason 是 length——上层拿到空串只会以为「模型不想说话」。
        reasoning = message.get("reasoning_content") or message.get("reasoning") or ""
        details = (data.get("usage") or {}).get("completion_tokens_details") or {}
        spent = details.get("reasoning_tokens")
        if reasoning or spent:
            raise ChatError(
                "LLM_EMPTY",
                "模型这次只输出了思考过程，正文是空的（预算被思考吃掉了）",
                (
                    "finish_reason=%s，思考用了 %s tokens。把 max_tokens 调大，"
                    "或换一个非推理模型，再试。"
                    % (choice.get("finish_reason") or "?", spent or "?")
                ),
            )
        raise ChatError(
            "LLM_EMPTY",
            "模型没有返回正文",
            json.dumps(data, ensure_ascii=False)[:400],
        )


def thinking_warning(client: Any) -> dict[str, Any] | None:
    """只对「本该关掉思考、实际却在思考」的客户端返回告警，其余返回 None。

    thinking_protocol 为 auto 表示我们本来就没打算干预，思考产生多少都不算
    异常；只有显式要求抑制、却仍统计到 reasoning_tokens 时才告警。
    """
    protocol = getattr(client, "thinking_protocol", "auto")
    reasoning = getattr(client, "reasoning_tokens", 0)
    if protocol == "auto" or not reasoning:
        return None
    return {
        "code": "THINKING_NOT_SUPPRESSED",
        "reasoning_tokens": reasoning,
        "message": (
            "已按 thinking_protocol=%s 要求关闭思考，但服务端仍统计到 %s 个思考 token；"
            "该端点可能不识别这个参数。" % (protocol, reasoning)
        ),
    }
