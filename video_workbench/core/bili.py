"""复用 bili-scribe 的登录态与 HTTP 客户端。

**为什么不自己重写一套请求层。** wbi 签名、csrf、cookie 刷新这些坑，bili-scribe 已经
踩完并修完了。工作台要做的是"调它"，不是"再踩一遍"。硬约束也明确：不改 ``bili_scribe/``
的业务代码——所以这里只 ``import`` 它的 ``Store`` 与 ``BiliClient``，一个字节都不动。

**为什么客户端要懒建且单例。** ``BiliClient`` 初始化会读加密凭据文件（要解密 + 建表），
几十毫秒起步；而首屏的 ``app.bootstrap`` 根本不需要 B站。等到真的要解析链接了再建，
没登录的用户也不会因为"读不到 key.bin"而打不开程序。
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Callable

from bili_scribe.infra.bili_client import BiliClient, BiliError
from bili_scribe.infra.store import Store

from ..app.errors import WBError

# B站接口的负数码里有几个是有明确含义的，其余一律当 BILI_ERROR。
_NOT_FOUND_CODES = {-404, 62002, 62004}  # 稿件不存在 / 已删除 / 审核中不可见
_AUTH_CODES = {-101, -403, -352, 87007, 87008}  # 未登录 / 权限不足 / 风控


def map_bili_error(exc: Exception, action: str = "请求") -> WBError:
    """把 bili-scribe 的异常翻成工作台的错误码。

    分不清的就不猜：看不清原因的统一落到 ``BILI_ERROR`` 并保留原文，比假装知道
    "是网络问题"更有用——用户拿着原文去搜索，比照着我们编的原因试要快。
    """
    if isinstance(exc, WBError):
        return exc
    code = getattr(exc, "code", None)
    detail = str(exc)
    if code in _NOT_FOUND_CODES:
        return WBError("NOT_FOUND", f"{action}失败：稿件不存在或已删除", detail)
    if code in _AUTH_CODES:
        return WBError("AUTH_REQUIRED", f"{action}需要登录：{detail}", detail)
    if isinstance(exc, BiliError):
        return WBError("BILI_ERROR", f"{action}失败：{detail}", detail, retryable=True)
    if isinstance(exc, TimeoutError) or "timed out" in detail.lower():
        return WBError("BILI_ERROR", f"{action}超时：{detail}", detail, retryable=True)
    return WBError("BILI_ERROR", f"{action}失败：{detail}", detail, retryable=True)


class TtlCache:
    """极小的 TTL 缓存（只给解析结果用，不需要淘汰策略之外的任何东西）。

    方案书 7.1 要求解析结果缓存 10 分钟：用户把同一个链接粘两次、或者从合集里
    点进分P再返回，都不该重复打接口。带 ``now`` 注入是为了测试能不睡觉。
    """

    def __init__(self, ttl_s: float = 600.0, now: Callable[[], float] = time.monotonic):
        self.ttl_s = ttl_s
        self._now = now
        self._data: dict[str, tuple[float, Any]] = {}
        self._lock = threading.Lock()

    def get(self, key: str) -> Any | None:
        with self._lock:
            hit = self._data.get(key)
        if not hit:
            return None
        stamp, value = hit
        if self._now() - stamp > self.ttl_s:
            with self._lock:
                self._data.pop(key, None)
            return None
        return value

    def put(self, key: str, value: Any) -> None:
        with self._lock:
            self._data[key] = (self._now(), value)

    def clear(self) -> None:
        with self._lock:
            self._data.clear()

    def __len__(self) -> int:
        return len(self._data)


def _ensure_local_key(key_path: str) -> None:
    """首次凭据探测时确保本地加密密钥存在（只建密钥，不初始化 Store、不联网）。"""
    if not key_path:
        return
    path = Path(key_path).expanduser()
    if path.exists():
        return
    try:
        from cryptography.fernet import Fernet
    except ImportError:
        return
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except OSError:
        return
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(Fernet.generate_key())
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    except OSError:
        pass


class _EncryptedStore(Store):
    """Refuse Store's plaintext fallback when cryptography is unavailable."""

    def save_credential(self, cookies: dict[str, str], mid: str = "", uname: str = "") -> None:
        if getattr(self, "_cipher", None) is None:
            raise WBError("DEPENDENCY_MISSING", "缺少 cryptography，拒绝明文写入 B 站凭据")
        super().save_credential(cookies, mid=mid, uname=uname)


def read_local_credential(db_path: str, key_path: str = "") -> dict[str, Any] | None:
    """Pure offline read of wb.db's credential row (no Store init, key creation, or network)."""
    if not db_path or not os.path.isfile(db_path):
        return None
    uri = Path(db_path).resolve().as_uri() + "?mode=ro"
    try:
        with sqlite3.connect(uri, uri=True, timeout=2) as conn:
            row = conn.execute(
                "SELECT payload, encrypted, mid, uname FROM credential WHERE id = 1"
            ).fetchone()
    except (sqlite3.Error, OSError):
        return None
    if not row:
        return None
    payload, encrypted, mid, uname = row
    try:
        if encrypted:
            from cryptography.fernet import Fernet

            key = Path(key_path).read_bytes().strip() if key_path and os.path.isfile(key_path) else b""
            if not key:
                return None
            raw = Fernet(key).decrypt(bytes(payload))
            cookies = json.loads(raw.decode("utf-8"))
        else:
            cookies = json.loads(payload.decode("utf-8") if isinstance(payload, bytes) else str(payload))
    except Exception:  # noqa: BLE001 - corrupt/undecryptable credential reads as absent
        return None
    if not isinstance(cookies, dict):
        return None
    return {
        "cookies": cookies,
        "mid": str(mid or cookies.get("DedeUserID") or ""),
        "uname": str(uname or ""),
    }


def read_local_login_status(db_path: str, key_path: str = "") -> dict[str, Any]:
    cred = read_local_credential(db_path, key_path) or {}
    cookies = cred.get("cookies") or {}
    logged = bool(cookies.get("SESSDATA") and cookies.get("bili_jct"))
    return {
        "logged_in": logged,
        "mid": str(cred.get("mid") or "") if logged else "",
        "uname": str(cred.get("uname") or "") if logged else "",
        "face": "",
        "vip_status": 0,
        "vip_label": "",
    }


class BiliGateway:
    """工作台唯一的 B站入口：给一个客户端，外加一层错误翻译与缓存。

    测试里把 ``client_factory`` 换成假的就能完全离线跑——这一层存在的意义之一
    就是"让上层代码不需要知道 BiliClient 怎么造"。
    """

    def __init__(
        self,
        client_factory: Callable[[], Any],
        cache: TtlCache | None = None,
        db_path: str = "",
        key_path: str = "",
    ) -> None:
        self._factory = client_factory
        self._db_path = db_path
        self._key_path = key_path
        self._client: Any | None = None
        self._lock = threading.Lock()
        self.cache = cache if cache is not None else TtlCache()

    # ------------------------------------------------------------- 客户端

    def local_credential_status(self) -> dict[str, Any]:
        """Offline local login status; never calls the client factory."""
        # 与既有冷启动契约一致：首次凭据探测确保 key.bin 已生成（不建 Store）。
        _ensure_local_key(self._key_path)
        return read_local_login_status(self._db_path, self._key_path)

    def client(self) -> Any:
        """懒建单例。首次调用会读凭据；失败包成 WBError 而不是把栈抛给前端。"""
        with self._lock:
            if self._client is None:
                try:
                    self._client = self._factory()
                except Exception as exc:  # noqa: BLE001 —— 凭据文件坏了也要能提示
                    raise map_bili_error(exc, "初始化B站客户端") from exc
            return self._client

    @property
    def started(self) -> bool:
        return self._client is not None

    # ------------------------------------------------------------- 调用

    def get_data(
        self,
        url: str,
        params: dict[str, Any] | None = None,
        action: str = "请求",
        *,
        signed: bool = False,
    ) -> dict[str, Any]:
        """请求一个返回 JSON 的接口。

        ``signed`` 只在需要 WBI 签名的接口上开（字幕接口 ``x/player/wbi/v2`` 就是）：
        不签名时它稳定返回空列表，看起来像"这个视频没字幕"，其实是没被认成登录用户。
        默认关着——绝大多数接口（稿件、合集、番剧）不签名也能拿到数据，而签名本身要
        多算一次 w_rid。

        **参数只在需要时透传**：底层 ``BiliClient.get_data`` 有 ``signed`` 形参，但
        测试里的假客户端签名是 ``get_data(url, params=None)``；无条件把这个 kwarg
        传下去会当场把那些用例打成 TypeError。
        """
        try:
            client = self.client()
            if signed:
                data = client.get_data(url, params or {}, signed=True)
            else:
                data = client.get_data(url, params or {})
        except Exception as exc:  # noqa: BLE001
            raise map_bili_error(exc, action) from exc
        if not isinstance(data, dict):
            raise WBError("BILI_ERROR", f"{action}返回结构异常", str(type(data)))
        return data

    def is_logged_in(self) -> bool:
        """bili-scribe 那边 `is_logged_in` 有时是方法、有时是属性，两种都认。"""
        try:
            flag = self.client().is_logged_in
        except WBError:
            return False
        try:
            return bool(flag() if callable(flag) else flag)
        except WBError:
            return False

    def identity(self) -> dict[str, Any] | None:
        try:
            return self.client().identity()
        except WBError:
            return None


def default_gateway(db_path: str, key_path: str, cache: TtlCache | None = None) -> BiliGateway:
    """按库与密钥路径造网关；写凭据强制加密并传 logger。"""
    from video_workbench.infra.log import get_logger

    logger = get_logger("bili").info

    def factory() -> BiliClient:
        store = _EncryptedStore(db_path, key_path, logger=logger)
        return BiliClient(store, logger=logger)

    return BiliGateway(factory, cache=cache, db_path=db_path, key_path=key_path)
