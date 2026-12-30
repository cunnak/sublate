"""单文件 HTTP 流式下载器：多源回退 + Range 断点续传 + 强制 SHA256。

**为什么不再用 ``huggingface_hub`` 拉权重。** 决策档 D2.2 定了：CrispASR 之后每个
模型、每个伴生组件、每个推理底座都只是**一个单文件**（``.gguf`` / ``.bin`` / ``.zip``）。
为「一个文件」继续背一个会把 ``requests`` / ``tqdm`` / ``hf_xet`` 一起拖进 Sidecar 的
库不划算，而且它的断点续传是快照级的（按目录 bypass），拿不到「这个字节位置」这一层
控制——而我们要的正是这一层：断流之后从 ``.part`` 末尾接着写、校验失败立刻删掉坏字节、
取消要能秒级停。

**四条硬要求，各自对应一次真实事故的形状：**

1. **多源顺序回退**：``hf-mirror.com`` 实测对大文件偶发限速/断流（决策档 D2.2 风险项 2），
   单源裸下载等于把成功率绑在一个域名上。每个源内部对**瞬时**网络错做有限次指数退避，
   退避用尽才切下一个源；永久性失败（体积不足、SHA 不符、416 体积对不上）立刻切源。
2. **``Range: bytes=<offset>-`` 续传**：写 ``<dest>.part``，成功后 ``os.replace`` 原子落盘。
   必须正确处理三种响应：``206`` 追加、``200`` 从头覆盖（镜像不认 Range 时会这样）、
   ``416`` 核对体积后重下（``.part`` 比远端还大，或体积已齐可以直接收工）。
3. **可取消且不丢进度**：每 256 KiB 检查一次 ``cancel()``，命中抛
   ``WBError("CANCELED")`` 并**保留** ``.part``——下次点重试应当接着下，而不是从 0 开始。
4. **校验失败即删**：声明了 ``sha256`` 就必须逐字节核。不匹配或小于 ``min_bytes`` 时立刻
   删 ``.part`` 再换下一个源——留着坏字节会让下一次续传把垃圾拼进正式文件，那种
   「文件在、能打开、内容是坏的」比直接报错难查得多。

只用标准库。不是洁癖：这个模块会被 Sidecar 冻结进主包，每多一个依赖就多一份 GPL 与
体积风险（决策档 D5）。
"""

from __future__ import annotations

import hashlib
import http.client
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable, Sequence

from ..app.errors import WBError

Progress = Callable[[float, str], None]
Cancel = Callable[[], bool]

#: 读块大小。256 KiB 是「取消响应够快」与「系统调用次数够少」的折中：
#: 100 MB 文件也只有 400 次读，而取消最多等一块（局域网/镜像下通常几十毫秒）。
CHUNK_BYTES = 256 * 1024

_HASH_CHUNK = 1024 * 1024
_USER_AGENT = "VideoWorkbench-Downloader/1.0 (+stdlib urllib)"

#: 两个候选端点。放模块级是为了让设置页、模型层与下载层共用同一个真源。
HF_MIRROR_ENDPOINT = "https://hf-mirror.com"
HF_OFFICIAL_ENDPOINT = "https://huggingface.co"


class _SourceFailed(Exception):
    """单个下载源不可用，应当切下一个源。**不是**给用户看的错误。"""


class _Retry(Exception):
    """本次尝试失败但可以在同一个源上再试（例如 416 之后清空了 ``.part``）。"""


@dataclass
class DownloadResult:
    """一次成功下载的结果。

    失败不走返回值：没有「半个成功」这回事，全部源失败时抛 ``WBError("NETWORK")``。
    字段里保留 ``sources_tried`` 与 ``resumed``，是为了让上层能如实告诉用户
    「这次是从第几个镜像接着下的」——国内网络下这条信息直接决定用户会不会去改镜像配置。
    """

    url: str
    path: str
    bytes: int
    sha256: str = ""
    resumed: bool = False
    sources_tried: int = 1
    attempts: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return {
            "url": self.url,
            "path": self.path,
            "bytes": int(self.bytes),
            "sha256": self.sha256,
            "resumed": bool(self.resumed),
            "sources_tried": int(self.sources_tried),
            "attempts": list(self.attempts),
        }


def sha256_file(path: str | os.PathLike[str]) -> str:
    """逐字节算 SHA256。**必须**用二进制读：``read_text`` 会把 CRLF 折成 LF。"""
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(_HASH_CHUNK), b""):
            digest.update(block)
    return digest.hexdigest()


def _dedupe(items: Iterable[str]) -> list[str]:
    """去重保序。顺序就是优先级，所以不能用 ``set``。"""
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        text = str(item or "").strip()
        if not text or text in seen:
            continue
        seen.add(text)
        out.append(text)
    return out


def _unlink(path: Path) -> None:
    try:
        path.unlink()
    except OSError:
        pass


def _content_length(response: Any) -> int:
    headers = getattr(response, "headers", None)
    if headers is None:
        return 0
    try:
        raw = headers.get("Content-Length")
    except AttributeError:
        return 0
    try:
        return max(0, int(str(raw).strip()))
    except (TypeError, ValueError):
        return 0


def _urlopen(request: urllib.request.Request, timeout: float) -> Any:
    """urlopen 的唯一出口（离线单测替换此函数）。"""
    return urllib.request.urlopen(request, timeout=timeout)


_ORIGINAL_URL_OPEN = _urlopen


def _check_redirect_target(url: str, allowed_hosts: set[str], allow_loopback: bool) -> None:
    parsed = urllib.parse.urlsplit(str(url or ""))
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    scheme_ok = scheme == "https" or (allow_loopback and scheme == "http")
    if not scheme_ok or not host or host not in allowed_hosts:
        raise WBError("VALIDATION", "下载重定向到非官方或不安全的地址", str(url))


class _RedirectPolicyHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self, allowed_hosts: set[str], allow_loopback: bool) -> None:
        self.allowed_hosts = allowed_hosts
        self.allow_loopback = allow_loopback

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        resolved = urllib.parse.urljoin(req.full_url, str(newurl or ""))
        _check_redirect_target(resolved, self.allowed_hosts, self.allow_loopback)
        return super().redirect_request(req, fp, code, msg, headers, resolved)


def _open_for_source(
    request: urllib.request.Request,
    timeout: float,
    redirect_hosts: Iterable[str] | None,
    source_url: str,
) -> Any:
    if redirect_hosts is None:
        return _urlopen(request, timeout)
    source_host = (urllib.parse.urlsplit(source_url).hostname or "").lower()
    allow_loopback = source_host in {"127.0.0.1", "localhost", "::1"}
    allowed = {str(h).strip().lower() for h in redirect_hosts if str(h).strip()} | {source_host}
    if _urlopen is _ORIGINAL_URL_OPEN:
        handler = _RedirectPolicyHandler(allowed, allow_loopback)
        response = urllib.request.build_opener(handler).open(request, timeout=timeout)
    else:
        response = _urlopen(request, timeout)
    try:
        getter = getattr(response, "geturl", None)
        final_url = str(getter()) if callable(getter) else source_url
        _check_redirect_target(final_url, allowed, allow_loopback)
    except Exception:
        close = getattr(response, "close", None)
        if callable(close):
            close()
        raise
    return response


class _ProgressGate:
    """进度节流器。

    回调在 256 KiB 粒度上会被调用几千次，直接转发会让 RPC 事件队列淹掉（用户看到的
    反而是界面卡）。这里按「百分比整数位变了」放行，再给一个 0.15s 的时间下限兜底，
    首末两次强制放行，保证 0% 与 100% 一定到得了界面。
    """

    def __init__(self, callback: Progress | None, total: int) -> None:
        self.callback = callback
        self.total = int(total or 0)
        self.last_pct = -1
        self.last_time = 0.0

    def emit(self, done: int, message: str = "", *, force: bool = False) -> None:
        if self.callback is None:
            return
        ratio = min(1.0, float(done) / float(self.total)) if self.total > 0 else 0.0
        pct = int(ratio * 100) if self.total > 0 else -1
        now = time.monotonic()
        if not force:
            if pct >= 0:
                # 已知总体积：按百分比整数位变化放行。
                if pct == self.last_pct:
                    return
            elif (now - self.last_time) < 0.15:
                # 未知总体积（服务端没给 Content-Length）：pct 恒为 -1，此时**只能**靠
                # 时间节流。旧写法先判 `pct == last_pct` 会在这里永久短路——首帧
                # force=True 已把 last_pct 写成 -1，之后每一块都相等，于是整段
                # 中间进度一次都不回调，界面停在 0% 直到 100%。
                return
        self.last_pct = pct
        self.last_time = now
        text = message
        if not text:
            text = f"已下载 {done / 1048576:.1f} MB" if self.total <= 0 else f"{pct}%"
        self.callback(ratio, text)


def _handle_416(part: Path, *, offset: int, want_total: int) -> int:
    """统一处置 416：体积已齐就收工，否则清空 ``.part`` 后同源重下。

    两条入口共用它——真实 ``urllib`` 抛 ``HTTPError(416)``，替身对象/部分代理则把
    416 当响应体返回。写成两份会让「改一处漏一处」变成必然。
    """
    if want_total > 0 and offset == want_total:
        # ``.part`` 已经等于完整体积：上次其实下完了，只是没来得及 rename。
        return offset
    _unlink(part)
    raise _Retry(f"416 Range Not Satisfiable（offset={offset}），已清空 .part 重下")


def _stream_once(
    url: str,
    part: Path,
    *,
    expected_bytes: int,
    progress: Progress | None,
    cancel: Cancel | None,
    timeout: float,
    headers: dict[str, str],
    redirect_hosts: Iterable[str] | None = None,
) -> int:
    """对一个 URL 做一次流式写入，返回 .part 落盘后的字节数。"""
    offset = part.stat().st_size if part.is_file() else 0
    want_total = int(expected_bytes or 0)
    if want_total > 0 and offset > want_total:
        # 比远端还大的 ``.part`` 只可能是上一次写坏了（或换了源）。删掉重来，
        # 否则 Range 起点越界，服务器会回 416。
        _unlink(part)
        offset = 0

    hdrs: dict[str, str] = {"User-Agent": _USER_AGENT, "Accept": "*/*"}
    if headers:
        hdrs.update({str(key): str(value) for key, value in headers.items()})
    if offset > 0:
        hdrs["Range"] = f"bytes={offset}-"
    request = urllib.request.Request(url, headers=hdrs)

    try:
        response = _open_for_source(request, timeout, redirect_hosts, url)
    except urllib.error.HTTPError as exc:
        # **真实 urllib 在 416 时抛 HTTPError，不会把响应交给我们。** 旧写法只在
        # ``with _urlopen(...) as response`` 之后判 ``response.status == 416``，那条
        # 分支在真机上永远走不到：异常先被外层 ``except (URLError, OSError, ...)``
        # 吞成「瞬时网络错」，于是 ``.part`` 既不删也不重下，重试三次后切源——用户
        # 看到的是「镜像连不上」，而真相是本地半截文件比远端还长。
        # 这里显式接管 416，其余 HTTPError 原样重抛给外层分类。
        if int(getattr(exc, "code", 0) or 0) == 416:
            return _handle_416(part, offset=offset, want_total=want_total)
        raise

    with response:
        status = int(getattr(response, "status", 0) or 0)
        if status == 416:
            # 兼容「不抛异常、直接把 416 当响应返回」的替身对象与部分代理实现。
            return _handle_416(part, offset=offset, want_total=want_total)

        resumed = offset > 0 and status == 206
        if not resumed:
            # 200 意味着服务端不认 Range（很多加速镜像如此）：必须从头覆盖，
            # 不能 ``ab`` 追加，否则正文会变成「旧半截 + 新全量」。
            offset = 0

        total = want_total
        if total <= 0:
            length = _content_length(response)
            if length > 0:
                total = offset + length

        gate = _ProgressGate(progress, total)
        if cancel is not None and cancel():
            raise WBError("CANCELED", "下载已取消", f"已保留 {part.name}，下次可续传")
        gate.emit(offset, "续传中" if resumed else "开始下载", force=True)

        done = offset
        with open(part, "ab" if resumed else "wb") as handle:
            while True:
                if cancel is not None and cancel():
                    raise WBError("CANCELED", "下载已取消", f"已保留 {part.name}，下次可续传")
                chunk = response.read(CHUNK_BYTES)
                if not chunk:
                    break
                handle.write(chunk)
                done += len(chunk)
                gate.emit(done)
        gate.emit(done, "下载完成", force=True)
        return done


def _fetch_source(
    url: str,
    part: Path,
    *,
    max_retries_per_url: int,
    backoff_base: float,
    expected_bytes: int,
    progress: Progress | None,
    cancel: Cancel | None,
    timeout: float,
    headers: dict[str, str],
    redirect_hosts: Iterable[str] | None = None,
) -> int:
    """在一个源上做有限次指数退避重试；用尽后抛 ``_SourceFailed`` 让调用方切源。"""
    attempts = max(0, int(max_retries_per_url)) + 1
    last = "未知网络错误"
    for attempt in range(attempts):
        try:
            return _stream_once(
                url,
                part,
                expected_bytes=expected_bytes,
                progress=progress,
                cancel=cancel,
                timeout=timeout,
                headers=headers,
                redirect_hosts=redirect_hosts,
            )
        except WBError:
            raise
        except _Retry as exc:
            last = str(exc)
        except (urllib.error.URLError, OSError, http.client.HTTPException) as exc:
            last = f"{type(exc).__name__}: {exc}"
        if attempt + 1 >= attempts:
            break
        time.sleep(max(0.0, float(backoff_base)) * (2**attempt))
    raise _SourceFailed(last)


def download_file(
    urls: Sequence[str],
    dest: str | os.PathLike[str],
    *,
    sha256: str = "",
    min_bytes: int = 0,
    expected_bytes: int = 0,
    progress: Progress | None = None,
    cancel: Cancel | None = None,
    timeout: float = 30.0,
    max_retries_per_url: int = 2,
    backoff_base: float = 0.6,
    headers: dict[str, str] | None = None,
    redirect_hosts: Iterable[str] | None = None,
) -> DownloadResult:
    """把一个文件下到 ``dest``：多源顺序回退 + 断点续传 + 强制 SHA256。

    成功返回 ``DownloadResult``；``cancel()`` 命中抛 ``WBError("CANCELED")`` 并保留
    ``.part``；所有源都失败抛 ``WBError("NETWORK")``，detail 里逐源列出原因。
    """
    candidates = _dedupe(urls or [])
    if not candidates:
        raise WBError("VALIDATION", "没有可用的下载源", "urls 为空，无法下载")

    target = Path(dest)
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_name(target.name + ".part")
    want_sha = str(sha256 or "").strip().lower()
    floor = max(0, int(min_bytes or 0))
    failures: list[str] = []

    for index, url in enumerate(candidates):
        before = part.stat().st_size if part.is_file() else 0
        try:
            size = _fetch_source(
                url,
                part,
                max_retries_per_url=max_retries_per_url,
                backoff_base=backoff_base,
                expected_bytes=int(expected_bytes or 0),
                progress=progress,
                cancel=cancel,
                timeout=float(timeout),
                headers=dict(headers or {}),
                redirect_hosts=redirect_hosts,
            )
        except _SourceFailed as exc:
            failures.append(f"{url} → {exc}")
            continue

        if size < floor:
            _unlink(part)
            failures.append(f"{url} → 体积不足（{size} < {floor}）")
            continue
        if want_sha:
            actual = sha256_file(part)
            if actual != want_sha:
                _unlink(part)
                failures.append(
                    f"{url} → SHA256 不符（得到 {actual[:12]}…，应为 {want_sha[:12]}…）"
                )
                continue

        os.replace(part, target)
        result = DownloadResult(
            url=url,
            path=str(target),
            bytes=int(size),
            sha256=want_sha or sha256_file(target),
            resumed=before > 0 and size > before,
            sources_tried=index + 1,
            attempts=list(failures),
        )
        if progress is not None:
            progress(1.0, "下载完成")
        return result

    raise WBError(
        "NETWORK",
        f"下载失败：{target.name}",
        "所有下载源都未成功：\n" + "\n".join(failures),
    )


def hf_file_urls(
    repo: str,
    filename: str,
    *,
    mirror: str = "mirror",
    extra_mirrors: Iterable[str] = (),
) -> list[str]:
    """拼出 HuggingFace 单文件的候选 URL 列表（去重保序）。

    优先级：**显式 ``HF_ENDPOINT`` 环境变量 > ``mirror`` 配置的主端点 > 另一个官方端点
    > ``extra_mirrors``（预留第二镜像位，随时可接自托管 Release / ModelScope）**。
    环境变量永远赢——那是排障时最后的手段，配置不该覆盖它（与 ``infra/models.py``
    的 ``_hf_endpoint`` 同一口径，别在两处写出两个优先级）。
    """
    repo_id = str(repo or "").strip().strip("/")
    name = str(filename or "").strip().lstrip("/")
    if not repo_id or not name:
        raise WBError(
            "VALIDATION",
            "HF 仓库或文件名缺失",
            f"repo={repo!r} filename={filename!r}",
        )

    official_first = str(mirror or "").strip().lower() == "official"
    primary = HF_OFFICIAL_ENDPOINT if official_first else HF_MIRROR_ENDPOINT
    secondary = HF_MIRROR_ENDPOINT if official_first else HF_OFFICIAL_ENDPOINT

    endpoints: list[str] = []
    explicit = (os.environ.get("HF_ENDPOINT") or "").strip()
    if explicit:
        endpoints.append(explicit)
    endpoints.extend([primary, secondary])
    endpoints.extend(str(item or "").strip() for item in extra_mirrors)

    urls: list[str] = []
    for endpoint in endpoints:
        if not endpoint:
            continue
        base = endpoint.rstrip("/")
        if "{filename}" in base or "{repo}" in base:
            try:
                urls.append(base.format(filename=name, repo=repo_id))
            except (KeyError, IndexError, ValueError):
                urls.append(f"{base}/{name}")
        elif base.lower().endswith((".gguf", ".bin", ".zip")):
            # 显式写全了文件名（自建 Release 常见）：原样当直链。
            urls.append(base)
        else:
            urls.append(f"{base}/{repo_id}/resolve/main/{name}")
    return _dedupe(urls)
