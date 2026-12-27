"""WorkbenchService handler mixin: bili_auth."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any


class BiliAuthMixin:
    @staticmethod
    def _bili_redact(text: str, *secrets: str) -> str:
        out = str(text or "")
        for secret in secrets:
            if secret and secret.strip():
                out = out.replace(secret.strip(), "***")
        return out

    def _clear_bili_cookie_file(self) -> None:
        """清理导出的明文 cookies.bili.txt 缓存，使下次下载从新会话重新导出。"""
        path = self._cookie_path()
        _S.cookies_mod.remove(path)
        if _S.os.path.isfile(path):
            try:
                _S.os.remove(path)
            except OSError:
                pass
        self._cookie_file = None
        self._gateway.cache.clear()

    def _bili_identity_safe(self, client: Any) -> dict[str, Any] | None:
        try:
            ident = client.identity()
            return ident if isinstance(ident, dict) else None
        except Exception:  # noqa: BLE001 - 网络抖动/超时不打断登录态查询
            return None

    def _bili_status_dict(
        self, client: Any | None = None, *, verify: bool = True
    ) -> dict[str, Any]:
        """组装统一登录态摘要；verify=False 且本地已有 mid/uname 时不发起 identity 网络请求。"""

        empty = {
            "logged_in": False,
            "mid": "",
            "uname": "",
            "face": "",
            "vip_status": 0,
            "vip_label": "",
        }
        try:
            if client is None:
                client = self._gateway.client()
        except Exception:  # noqa: BLE001
            return empty
        logged_in = False
        try:
            flag = getattr(client, "is_logged_in", False)
            logged_in = bool(flag() if callable(flag) else flag)
        except Exception:  # noqa: BLE001
            logged_in = False
        saved: dict[str, Any] = {}
        try:
            store = getattr(client, "store", None)
            cred = store.get_credential() if store is not None else None
            if isinstance(cred, dict):
                saved = cred
        except Exception:  # noqa: BLE001
            saved = {}
        if not logged_in:
            try:
                snap = client.cookies if isinstance(getattr(client, "cookies", None), dict) else {}
                logged_in = bool(snap.get("SESSDATA") and snap.get("bili_jct"))
            except Exception:  # noqa: BLE001
                logged_in = False
        if not logged_in:
            return empty
        saved_mid = str(saved.get("mid") or "").strip()
        saved_uname = str(saved.get("uname") or "").strip()
        should_verify = verify or not (saved_mid or saved_uname)
        ident = self._bili_identity_safe(client) if should_verify else None
        mid = str((ident or {}).get("mid") or saved_mid)
        uname = str((ident or {}).get("uname") or saved_uname)
        face = str((ident or {}).get("face") or saved.get("face") or "")
        raw_vip = (ident or {}).get("vip_status")
        if raw_vip is not None:
            try:
                vip_status = int(raw_vip)
            except (TypeError, ValueError):
                vip_status = 0
        else:
            vip_status = 1 if (ident or {}).get("vip") else 0
        vip_label = str((ident or {}).get("vip_label") or ("大会员" if vip_status == 1 else ""))
        return {
            "logged_in": True,
            "mid": mid,
            "uname": uname,
            "face": face,
            "vip_status": vip_status,
            "vip_label": vip_label,
        }

    def bili_auth_status(self, verify: bool = False) -> dict[str, Any]:
        """查询当前 Sublate 独立凭据库（wb.db + key.bin）中的 B 站登录态。绝不抛错。"""
        try:
            return self._bili_status_dict(verify=bool(verify))
        except Exception:  # noqa: BLE001 - 状态口永远容错返回，不让设置页打不开
            return {
                "logged_in": False,
                "mid": "",
                "uname": "",
                "face": "",
                "vip_status": 0,
                "vip_label": "",
            }

    def bili_auth_qr_generate(self) -> dict[str, Any]:
        from video_workbench.core.qrcode_local import qr_svg_data_url

        try:
            client = self._gateway.client()
            data = client.qr_generate()
        except Exception as exc:  # noqa: BLE001
            raise _S.map_bili_error(exc, "获取登录二维码") from exc
        url = str((data or {}).get("url") or "")
        key = str((data or {}).get("key") or "")
        if not url or not key:
            raise _S.WBError(
                "BILI_ERROR", "获取登录二维码失败：接口未返回完整地址或 key", retryable=True
            )
        return {"key": key, "url": url, "qr_data_url": qr_svg_data_url(url)}

    def bili_auth_qr_poll(self, key: str = "") -> dict[str, Any]:
        key = str(key or "").strip()
        if not key:
            raise _S.WBError("VALIDATION", "二维码 key 不能为空")
        try:
            client = self._gateway.client()
            res = client.qr_poll(key)
        except Exception as exc:  # noqa: BLE001
            raise _S.map_bili_error(exc, "查询扫码状态") from exc
        raw_code = (res or {}).get("status", (res or {}).get("code", -1))
        try:
            code = int(raw_code)
        except (TypeError, ValueError):
            code = -1
        mapped = {
            86101: "waiting",
            86090: "scanned",
            86038: "expired",
            0: "confirmed",
        }.get(code, "unknown")
        message = str((res or {}).get("message") or "")
        if mapped == "confirmed":
            try:
                client.save_session()
            except Exception as exc:  # noqa: BLE001
                raise _S.map_bili_error(exc, "保存 B 站登录凭据") from exc
            self._clear_bili_cookie_file()
            status = self._bili_status_dict(client)
            status["logged_in"] = True
            return {
                "status": mapped,
                "code": code,
                "message": message,
                **status,
            }
        return {
            "status": mapped,
            "code": code,
            "message": message,
            "logged_in": False,
            "mid": "",
            "uname": "",
            "face": "",
            "vip_status": 0,
            "vip_label": "",
        }

    def bili_auth_cookies(
        self, sessdata: str = "", bili_jct: str = "", dedeuserid: str = ""
    ) -> dict[str, Any]:
        sessdata = str(sessdata or "").strip()
        bili_jct = str(bili_jct or "").strip()
        dedeuserid = str(dedeuserid or "").strip()
        if not sessdata or not bili_jct:
            raise _S.WBError("VALIDATION", "SESSDATA 与 bili_jct 都必须填写")
        try:
            client = self._gateway.client()
            client.login_with_cookies(sessdata, bili_jct, dedeuserid)
        except Exception as exc:  # noqa: BLE001
            mapped = _S.map_bili_error(exc, "验证 Cookie 登录")
            raise _S.WBError(
                mapped.code,
                self._bili_redact(mapped.message, sessdata, bili_jct),
                self._bili_redact(mapped.detail, sessdata, bili_jct),
                retryable=mapped.retryable,
            ) from None
        self._clear_bili_cookie_file()
        status = self._bili_status_dict(client)
        status["logged_in"] = True
        return status

    def bili_auth_logout(self) -> dict[str, Any]:
        try:
            client = self._gateway.client()
            client.logout()
        except Exception as exc:  # noqa: BLE001
            raise _S.map_bili_error(exc, "退出 B 站登录") from exc
        self._clear_bili_cookie_file()
        return {"logged_in": False}

    def _cookie_path(self) -> str:
        """导出的明文 Cookie 落点：缓存目录，不是系统临时目录。

        以前写在 ``tempfile.gettempdir()`` 下、固定名 ``video-workbench-cookies.txt``，
        两个问题：① 那是**全机器共用**的目录，任何本机进程都能读到 SESSDATA；
        ② ``close()`` 从来不删它，docstring 承诺的"退出即失效"从没兑现
        （实测 ``$TEMP/video-workbench-cookies.txt`` 715 B、7 个键全非空）。
        现在落到 ``cache_root``（跟着配置走，隔离夹具能把它关在临时目录里），
        写入走 ``infra/cookies.write_netscape``（原子替换 + chmod 0600），
        退出时 ``close()`` 删掉。
        """
        return str(_S.Path(self.cfg.cache_root) / "cookies.bili.txt")

    def _cookies(self) -> str | None:
        """把共用的登录态导成 Netscape cookie 文件，路径交给 yt-dlp。

        裸登录失败时 yt-dlp 还能下 480P，但"用户明明登录了却只能看 480P"
        是最容易被当成 bug 报上来的事，所以有 cookie 就一定带上。

        **这是明文凭据**：只挑 B站 的键（``cookies_mod.BILI_COOKIE_KEYS``）、
        权限 0600、超 6 小时重新导（SESSDATA 会滚）、进程退出删除。
        """
        path = self._cookie_path()
        if _S.os.path.isfile(path) and not _S.cookies_mod.is_stale(path):
            self._cookie_file = path
            return path
        try:
            client = self._gateway.client()
        except _S.WBError:
            return None
        written = _S.cookies_mod.export_from_client(client, path)
        if written is None:
            return None
        self._cookie_file = str(written)
        return self._cookie_file
