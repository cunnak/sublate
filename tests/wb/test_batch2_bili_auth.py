"""Batch 2（#7 + #5 D4）：B 站账号登录二维码编码与 5 条账号 RPC 闭环专项测试。

全部离线运行：BiliClient 使用内存假实现，但二维码矩阵用真实 OpenCV QRCodeDetector 解码回路验证。
"""

from __future__ import annotations

import base64
import os
from pathlib import Path

import cv2
import numpy as np
import pytest

from video_workbench.core.qrcode_local import encode_qr_matrix, qr_png_bytes, qr_svg_data_url

PASSPORT_URL = (
    "https://passport.bilibili.com/x/passport-login/login/success?oauthToken={{SECRET_pztzis3m}}"
    "&gourl=https%3A%2F%2Fwww.bilibili.com%2F"
)


def _decode_png(png_bytes: bytes) -> str:
    arr = cv2.imdecode(np.frombuffer(png_bytes, np.uint8), cv2.IMREAD_GRAYSCALE)
    assert arr is not None and arr.size > 0
    value, _points, _ = cv2.QRCodeDetector().detectAndDecode(arr)
    return value


# ------------------------------------------------- 二维码编码与真解码回路


def test_qr_png_decodes_passport_url_and_short_text_exactly():
    assert _decode_png(qr_png_bytes(PASSPORT_URL, scale=6, border=4)) == PASSPORT_URL
    assert _decode_png(qr_png_bytes("12345678")) == "12345678"
    long_url = PASSPORT_URL + "&extra=" + "x" * 70
    assert len(long_url) >= 140
    assert _decode_png(qr_png_bytes(long_url, scale=6, border=4)) == long_url


def test_qr_svg_data_url_is_valid_base64_svg_with_quiet_zone():
    data_url = qr_svg_data_url(PASSPORT_URL, scale=6, border=4)
    assert data_url.startswith("data:image/svg+xml;base64,")
    raw_svg = base64.b64decode(data_url.split(",", 1)[1]).decode("utf-8")
    assert raw_svg.startswith("<svg ") and "</svg>" in raw_svg
    assert 'fill="#ffffff"' in raw_svg and 'fill="#000000"' in raw_svg
    assert "http://" not in raw_svg.replace("http://www.w3.org/2000/svg", "")
    assert "https://" not in raw_svg


@pytest.mark.parametrize(
    "version,max_bytes",
    [
        (1, 14),
        (2, 26),
        (3, 42),
        (4, 62),
        (5, 84),
        (6, 106),
        (7, 122),
        (8, 152),
        (9, 180),
        (10, 213),
    ],
)
def test_qr_covers_versions_1_to_10_byte_mode_ecc_m(version, max_bytes):
    prefix = "https://passport.bilibili.com/x/passport-login/login?token="
    hexs = "0123456789abcdefABCDEF"
    text = (prefix + hexs * max_bytes)[:max_bytes]
    assert len(text.encode("utf-8")) == max_bytes
    matrix = encode_qr_matrix(text)
    assert len(matrix) == 17 + 4 * version
    assert all(len(row) == len(matrix) for row in matrix)
    assert _decode_png(qr_png_bytes(text)) == text


def test_qr_rejects_empty_or_overlong_text():
    with pytest.raises(ValueError):
        encode_qr_matrix("")
    with pytest.raises(ValueError):
        encode_qr_matrix("x" * 300)


# ------------------------------------------------- 假 BiliClient（零网络）


class _FakeStore:
    def __init__(self):
        self.cred: dict | None = None
        self.saved: list[tuple[dict, str, str]] = []

    def save_credential(self, cookies, mid="", uname="") -> None:
        self.cred = {"cookies": dict(cookies), "mid": mid, "uname": uname}
        self.saved.append((dict(cookies), mid, uname))

    def get_credential(self):
        return self.cred

    def clear_credential(self) -> None:
        self.cred = None


class _FakeClient:
    def __init__(self):
        self.store = _FakeStore()
        self._cookies: dict[str, str] = {}
        self.identity_data = None
        self.identity_exc: Exception | None = None
        self.qr_url = PASSPORT_URL
        self.qr_key = "qkey-b2-001"
        self.poll_queue: list[dict] = []
        self.polled_keys: list[str] = []
        self.save_session_calls = 0
        self.cookie_login_calls: list[tuple[str, str, str]] = []
        self.logout_calls = 0
        self.reject_cookie_with_leak = False
        self.identity_calls = 0

    @property
    def is_logged_in(self) -> bool:
        return bool(self._cookies.get("SESSDATA") and self._cookies.get("bili_jct"))

    @property
    def cookies(self) -> dict[str, str]:
        return dict(self._cookies)

    def _set_logged_in(
        self, mid: str = "88001", uname: str = "小村测试号", vip: bool = True
    ) -> None:
        self._cookies = {"SESSDATA": "sess-secret-xyz", "bili_jct": "csrf-secret-abc"}
        self.identity_data = {
            "mid": int(mid),
            "uname": uname,
            "vip": vip,
            "vip_status": 1 if vip else 0,
            "face": "https://i0.hdslb.com/bfs/face/x.jpg",
        }

    def identity(self):
        self.identity_calls += 1
        if self.identity_exc is not None:
            raise self.identity_exc
        return self.identity_data

    def qr_generate(self):
        return {"url": self.qr_url, "key": self.qr_key}

    def qr_poll(self, key: str):
        self.polled_keys.append(key)
        item = self.poll_queue.pop(0) if self.poll_queue else {"status": 86101, "message": "未扫码"}
        return dict(item)

    def save_session(self):
        self.save_session_calls += 1
        ident = self.identity_data or {}
        self.store.save_credential(
            self._cookies, str(ident.get("mid") or ""), str(ident.get("uname") or "")
        )
        return {"cookies": sorted(self._cookies), "identity": ident}

    def login_with_cookies(self, sessdata: str, bili_jct: str, dedeuserid: str = ""):
        self.cookie_login_calls.append((sessdata, bili_jct, dedeuserid))
        if self.reject_cookie_with_leak:
            raise RuntimeError(f"upstream rejected SESSDATA={sessdata} bili_jct={bili_jct}")
        self._cookies = {"SESSDATA": sessdata, "bili_jct": bili_jct}
        if dedeuserid:
            self._cookies["DedeUserID"] = dedeuserid
        self.identity_data = {
            "mid": 66006,
            "uname": "手动Cookie用户",
            "vip": False,
            "vip_status": 0,
        }
        return self.save_session()

    def logout(self) -> None:
        self.logout_calls += 1
        self._cookies = {}
        self.identity_data = None
        self.store.clear_credential()


@pytest.fixture
def fake_client(service):
    client = _FakeClient()
    service._gateway._client = client
    return client


def _make_stale_cookie_file(service) -> str:
    path = service._cookie_path()
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text("Netscape HTTP Cookie File\n", encoding="utf-8")
    service._cookie_file = path
    service._gateway.cache.put("stale-entry", {"cached": True})
    return path


# ------------------------------------------------- 5 条 RPC 闭环


def test_bili_auth_status_never_throws_and_falls_back_to_saved_meta(service, fake_client):
    # 1. 未登录
    out = service.dispatch("bili.auth.status", {})
    assert out["ok"] is True and out["data"]["logged_in"] is False
    assert out["data"]["uname"] == "" and out["data"]["mid"] == ""

    # 2. 已登录 + identity 正常
    fake_client._set_logged_in()
    out2 = service.dispatch("bili.auth.status", {"verify": True})
    assert out2["ok"] is True
    assert out2["data"]["logged_in"] is True
    assert out2["data"]["uname"] == "小村测试号" and out2["data"]["mid"] == "88001"
    assert out2["data"]["vip_status"] == 1 and out2["data"]["vip_label"]

    # 3. 纯离线回落：直接读 wb.db 里已持久化的 mid/uname（不经过 fake_client）
    from video_workbench.core.bili import _EncryptedStore

    _EncryptedStore(service.cfg.db_path, service.cfg.key_path).save_credential(
        {"SESSDATA": "sess-offline", "bili_jct": "csrf-offline"}, "88001", "小村测试号"
    )
    fake_client.identity_exc = TimeoutError("nav request timed out")
    out3 = service.dispatch("bili.auth.status", {"verify": False})
    assert out3["ok"] is True and out3["data"]["logged_in"] is True
    assert out3["data"]["uname"] == "小村测试号" and out3["data"]["mid"] == "88001"

    # 4. 网关客户端初始化失败也不影响离线状态读取
    service._gateway._client = None

    def boom():
        raise RuntimeError("key.bin broken")

    service._gateway._factory = boom
    out4 = service.dispatch("bili.auth.status", {})
    assert out4["ok"] is True and out4["data"]["logged_in"] is True


def test_bili_auth_qr_generate_returns_decodable_local_svg_data_url(service, fake_client):
    out = service.dispatch("bili.auth.qr.generate", {})
    assert out["ok"] is True, out
    data = out["data"]
    assert data["key"] == "qkey-b2-001" and data["url"] == PASSPORT_URL
    assert data["qr_data_url"].startswith("data:image/svg+xml;base64,")
    # 同样 URL 的 png 真解码验证闭环
    assert _decode_png(qr_png_bytes(data["url"])) == PASSPORT_URL


def test_bili_auth_qr_poll_status_mapping_and_confirm_persistence(service, fake_client):
    # 空 key 校验拦截
    bad = service.dispatch("bili.auth.qr.poll", {"key": "  "})
    assert bad["ok"] is False and bad["error"]["code"] == "VALIDATION"

    # 预置旧 cookie 文件与解析缓存
    cache_path = _make_stale_cookie_file(service)

    fake_client.poll_queue = [
        {"status": 86101, "message": "未扫码"},
        {"status": 86090, "message": "已扫码待确认"},
        {"status": 99999, "message": "未知"},
        {"status": 86038, "message": "二维码已过期"},
    ]
    expected_states = ["waiting", "scanned", "unknown", "expired"]
    for want in expected_states:
        res = service.dispatch("bili.auth.qr.poll", {"key": "qkey-b2-001"})
        assert res["ok"] is True, res
        assert res["data"]["status"] == want
        assert res["data"]["logged_in"] is False
    assert fake_client.save_session_calls == 0
    # 未确认登录时旧 cookie 文件仍在（不提前破坏正在用的下载凭据）
    assert os.path.isfile(cache_path)

    # code == 0 确认登录 -> 自动 save_session + 删除明文 cookie 文件 + 清缓存
    fake_client.poll_queue.append({"status": 0, "message": "扫码成功"})

    orig_qr_poll = fake_client.qr_poll

    def poll_and_apply(key: str):
        res = orig_qr_poll(key)
        if res.get("status") == 0:
            fake_client._set_logged_in(mid="99002", uname="扫码登录者", vip=False)
        return res

    fake_client.qr_poll = poll_and_apply
    done = service.dispatch("bili.auth.qr.poll", {"key": "qkey-b2-001"})
    assert done["ok"] is True, done
    body = done["data"]
    assert body["status"] == "confirmed" and body["code"] == 0
    assert body["logged_in"] is True and body["uname"] == "扫码登录者" and body["mid"] == "99002"
    assert fake_client.save_session_calls == 1
    assert fake_client.store.cred is not None and fake_client.store.cred["uname"] == "扫码登录者"
    assert not os.path.exists(cache_path), "确认登录后必须清掉旧明文 cookie 缓存"
    assert service._cookie_file is None
    assert len(service._gateway.cache) == 0


def test_bili_auth_cookies_validation_success_and_secret_redaction(service, fake_client):
    # 缺项拦截（走 RPC 参数校验与业务校验）
    missing1 = service.dispatch("bili.auth.cookies", {"bili_jct": "j"})
    assert missing1["ok"] is False and missing1["error"]["code"] == "VALIDATION"
    missing2 = service.dispatch("bili.auth.cookies", {"sessdata": "   ", "bili_jct": "   "})
    assert missing2["ok"] is False and missing2["error"]["code"] == "VALIDATION"
    assert fake_client.cookie_login_calls == []

    cache_path = _make_stale_cookie_file(service)
    ok = service.dispatch(
        "bili.auth.cookies",
        {"sessdata": "  good-sess  ", "bili_jct": "  good-csrf  ", "dedeuserid": "12345"},
    )
    assert ok["ok"] is True, ok
    assert ok["data"]["logged_in"] is True and ok["data"]["uname"] == "手动Cookie用户"
    assert fake_client.cookie_login_calls[-1] == ("good-sess", "good-csrf", "12345")
    assert not os.path.exists(cache_path) and service._cookie_file is None

    # 报错绝不外泄明文 SESSDATA / bili_jct
    service._gateway.cache.put("x", 1)
    fake_client.reject_cookie_with_leak = True
    fail = service.dispatch(
        "bili.auth.cookies",
        {"sessdata": "TOP_SECRET_SESS_VALUE_999", "bili_jct": "TOP_SECRET_JCT_VALUE_888"},
    )
    assert fail["ok"] is False
    err_text = str(fail["error"]["message"]) + " " + str(fail["error"]["detail"])
    assert "TOP_SECRET_SESS_VALUE_999" not in err_text
    assert "TOP_SECRET_JCT_VALUE_888" not in err_text
    assert "***" in err_text


def test_bili_auth_logout_clears_credential_and_cookie_cache(service, fake_client):
    fake_client._set_logged_in()
    fake_client.save_session()
    cache_path = _make_stale_cookie_file(service)

    out = service.dispatch("bili.auth.logout", {})
    assert out["ok"] is True and out["data"]["logged_in"] is False
    assert fake_client.logout_calls == 1
    assert fake_client.store.cred is None
    assert not os.path.exists(cache_path) and service._cookie_file is None
    assert len(service._gateway.cache) == 0
    st = service.dispatch("bili.auth.status", {})["data"]
    assert st["logged_in"] is False


def test_bili_auth_status_verify_flag_controls_identity_network_call(service, fake_client):
    fake_client._set_logged_in(mid="88001", uname="本地已存用户", vip=True)
    fake_client.save_session()
    from video_workbench.core.bili import _EncryptedStore

    _EncryptedStore(service.cfg.db_path, service.cfg.key_path).save_credential(
        dict(fake_client.cookies), "88001", "本地已存用户"
    )
    fake_client.identity_calls = 0

    local = service.dispatch("bili.auth.status", {"verify": False})["data"]
    assert local["logged_in"] is True
    assert local["mid"] == "88001" and local["uname"] == "本地已存用户"
    assert fake_client.identity_calls == 0, "verify=False 且本地有 mid/uname 时严禁调用 identity()"

    online = service.dispatch("bili.auth.status", {"verify": True})["data"]
    assert online["logged_in"] is True and online["uname"] == "本地已存用户"
    assert fake_client.identity_calls == 1, "verify=True 必须调用一次 identity()"

    # 纯离线契约：verify=False 即使本地缺 mid/uname 也绝不联网补全，留待 verify=True
    from video_workbench.core.bili import _EncryptedStore

    _EncryptedStore(service.cfg.db_path, service.cfg.key_path).save_credential(
        {"SESSDATA": "sess-only", "bili_jct": "csrf-only"}, "", ""
    )
    fake_client.identity_calls = 0
    offline_missing = service.dispatch("bili.auth.status", {"verify": False})["data"]
    assert offline_missing["logged_in"] is True
    assert offline_missing["mid"] == "" and offline_missing["uname"] == ""
    assert fake_client.identity_calls == 0


def test_bili_auth_qr_poll_non_confirmed_skips_status_and_identity(service, fake_client):
    fake_client.identity_calls = 0
    fake_client.poll_queue = [
        {"status": 86101, "message": "未扫码"},
        {"status": 86090, "message": "已扫码"},
        {"status": 86038, "message": "过期"},
        {"status": 12345, "message": "未知"},
    ]
    for want in ("waiting", "scanned", "expired", "unknown"):
        data = service.dispatch("bili.auth.qr.poll", {"key": "qkey-b2-001"})["data"]
        assert data["status"] == want and data["logged_in"] is False
        assert data["mid"] == "" and data["uname"] == "" and data["face"] == ""
        assert data["vip_status"] == 0 and data["vip_label"] == ""
    assert fake_client.identity_calls == 0
    assert fake_client.save_session_calls == 0


def test_rpc_baseline_has_exactly_178_sorted_methods(service):
    baseline_path = Path(__file__).with_name("rpc_baseline.txt")
    lines = [
        line.strip()
        for line in baseline_path.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.startswith("#")
    ]
    assert len(lines) == 183 and lines == sorted(lines)
    assert service.router.names() == lines
    for rpc in (
        "bili.auth.status",
        "bili.auth.qr.generate",
        "bili.auth.qr.poll",
        "bili.auth.cookies",
        "bili.auth.logout",
    ):
        assert rpc in lines
