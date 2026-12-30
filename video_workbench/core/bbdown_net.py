"""Network, URL policy and streaming download helpers for bbdown_installer."""

from __future__ import annotations

import hashlib
import posixpath
import re
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable

from ..app.errors import WBError

ALLOWED_DOWNLOAD_HOSTS = frozenset(
    {
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
    }
)
_GITHUB_RELEASE_PREFIX = "/nilaoda/BBDown/releases/"
MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_USER_AGENT = "Sublate-Desktop/1.7 (+https://github.com/nilaoda/BBDown)"
_CHUNK = 64 * 1024

def network_hint_message(detail: str = "") -> str:
    tail = f"（{detail}）" if detail else ""
    return (
        "下载 BBDown 网络连接失败" + tail + "：请检查网络或在「代理地址」配置代理后重试，"
        "也可展开「工具路径」手动选择本地 BBDown。"
    )

def _ensure_http_proxy(proxy: str) -> None:
    """urllib 不支持 socks://（本机无 PySocks）：明确归因到仅支持 HTTP 代理。"""
    text = str(proxy or "").strip().lower()
    scheme = text.split("://", 1)[0].strip() if "://" in text else ""
    if scheme.startswith("socks"):
        raise WBError(
            "NETWORK",
            f"BBDown 一键下载安装暂不支持 SOCKS 代理（{scheme}://）：当前仅支持 http:// 或 https:// 代理"
            "（例如 http://127.0.0.1:8080）。请改用 HTTP 代理后重试，也可展开「工具路径」手动选择本地 BBDown。",
        )


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """每次 HTTP 重定向都复核官方域名白名单与 HTTPS，拒绝越域跳转或降级。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        resolved = urllib.parse.urljoin(req.full_url, str(newurl or ""))
        validate_asset_url(resolved)
        return super().redirect_request(req, fp, code, msg, headers, resolved)


def build_opener(proxy: str = "", opener: Any | None = None) -> Any:
    """局部代理 opener：显式 proxy 写进局部 ProxyHandler，挂载安全重定向校验。"""
    _ensure_http_proxy(proxy)
    if opener is not None:
        return opener
    text = str(proxy or "").strip()
    handler = (
        urllib.request.ProxyHandler({"http": text, "https": text})
        if text
        else urllib.request.ProxyHandler()
    )
    return urllib.request.build_opener(handler, _SafeRedirectHandler())


def validate_asset_url(url: str) -> str:
    """严格校验下载地址走 https、宿主属官方 GitHub 白名单且路径合法。"""
    raw = str(url or "").strip()
    if not raw or any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        raise WBError("VALIDATION", f"拒绝含控制字符或空的下载地址：{url}")
    parsed = urllib.parse.urlparse(raw)
    host = (parsed.hostname or "").lower()
    if parsed.scheme.lower() != "https" or host not in ALLOWED_DOWNLOAD_HOSTS:
        raise WBError("VALIDATION", f"拒绝非官方 GitHub 域名或非法协议的下载地址：{url}")
    if parsed.username or parsed.password:
        raise WBError("VALIDATION", f"拒绝携带凭据的下载地址：{url}")
    if host == "github.com":
        norm_path = posixpath.normpath(urllib.parse.unquote(parsed.path or ""))
        if not norm_path.startswith(_GITHUB_RELEASE_PREFIX):
            raise WBError("VALIDATION", f"拒绝非官方 BBDown Release 路径的下载地址：{url}")
    return raw


def _parse_sha256_digest(digest: str) -> str:
    text = str(digest or "").strip()
    if not text:
        return ""
    body = text[7:] if text.lower().startswith("sha256:") else text
    body = body.strip().lower()
    if not _SHA256_RE.fullmatch(body):
        raise WBError("VALIDATION", f"非法的 SHA-256 摘要格式：{text[:80]}")
    return body


def _request(url: str, *, accept: str = "") -> urllib.request.Request:
    headers = {"User-Agent": _USER_AGENT}
    if accept:
        headers["Accept"] = accept
    return urllib.request.Request(url, headers=headers)


def _response_url(resp: Any, fallback: str) -> str:
    getter = getattr(resp, "geturl", None)
    return str(getter() if callable(getter) else fallback)


def _read_body(resp: Any) -> bytes:
    try:
        return resp.read()
    finally:
        close = getattr(resp, "close", None)
        if callable(close):
            close()

def download_zip(
    url: str,
    dest_part: str | Path,
    *,
    proxy: str = "",
    opener: Any | None = None,
    progress: Callable[[float], None] | None = None,
    cancel: Callable[[], bool] | None = None,
    expected_sha256: str = "",
) -> Path:
    """流式下载到 ``.zip.part``，带体积上限、SHA-256 校验、进度回调与取消检查。"""
    _ensure_http_proxy(proxy)
    safe_url = validate_asset_url(url)
    want_sha = _parse_sha256_digest(expected_sha256)
    target = Path(dest_part)
    target.parent.mkdir(parents=True, exist_ok=True)
    op = build_opener(proxy, opener)
    received = 0
    hasher = hashlib.sha256()
    try:
        resp = op.open(_request(safe_url), timeout=60)
        try:
            validate_asset_url(_response_url(resp, safe_url))
            total = 0
            headers = getattr(resp, "headers", None)
            if headers is not None and hasattr(headers, "get"):
                try:
                    total = int(headers.get("Content-Length") or 0)
                except (TypeError, ValueError):
                    total = 0
            if not total:
                total = int(getattr(resp, "length", 0) or 0)
            if total > MAX_DOWNLOAD_BYTES:
                raise WBError("VALIDATION", f"BBDown 下载包体积超限（>{MAX_DOWNLOAD_BYTES} 字节）")
            with open(target, "wb") as fh:
                while True:
                    if cancel is not None and cancel():
                        raise WBError("CANCELED", "BBDown 下载已取消")
                    chunk = resp.read(_CHUNK)
                    if not chunk:
                        break
                    received += len(chunk)
                    if received > MAX_DOWNLOAD_BYTES:
                        raise WBError("VALIDATION", f"BBDown 下载包体积超限（>{MAX_DOWNLOAD_BYTES} 字节）")
                    hasher.update(chunk)
                    fh.write(chunk)
                    if progress is not None and total > 0:
                        progress(min(1.0, received / total))
        finally:
            close = getattr(resp, "close", None)
            if callable(close):
                close()
    except WBError:
        target.unlink(missing_ok=True)
        raise
    except Exception as exc:  # noqa: BLE001 —— 网络中断/代理拒绝统一成 NETWORK
        target.unlink(missing_ok=True)
        raise WBError("NETWORK", network_hint_message(str(exc)), detail=str(exc)) from exc
    if received <= 0:
        target.unlink(missing_ok=True)
        raise WBError("NETWORK", network_hint_message("下载内容为空"))
    if want_sha and hasher.hexdigest().lower() != want_sha:
        target.unlink(missing_ok=True)
        raise WBError("VALIDATION", "BBDown 下载包 SHA-256 完整性校验失败")
    return target
