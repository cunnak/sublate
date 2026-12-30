"""Safe urllib opener policy and bounded response reads for LLM endpoints."""

from __future__ import annotations

import urllib.error
import urllib.parse
import urllib.request

MAX_RESPONSE_BYTES = 16 * 1024 * 1024


def require_http_url(url: str) -> str:
    text = str(url or "").strip()
    parts = urllib.parse.urlsplit(text)
    if parts.scheme.lower() not in ("http", "https") or not parts.netloc:
        raise ValueError("LLM 地址只允许 http:// 或 https://")
    return text


class SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Only same-origin, non-downgrade redirects; optionally forbid all 3xx."""

    def __init__(self, *, allow_redirects: bool = True) -> None:
        super().__init__()
        self._allow_redirects = allow_redirects

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not self._allow_redirects:
            return None
        old = urllib.parse.urlsplit(req.full_url)
        new = urllib.parse.urlsplit(newurl)
        if (
            old.scheme.lower() not in ("http", "https")
            or new.scheme.lower() != old.scheme.lower()
            or old.netloc.lower() != new.netloc.lower()
        ):
            return None
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def read_text_limited(response, max_bytes: int = MAX_RESPONSE_BYTES) -> str:
    data = response.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError(f"HTTP 响应超过大小上限 {max_bytes} 字节")
    return data.decode("utf-8", "replace")
