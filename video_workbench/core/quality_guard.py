"""B 站画质档位映射与降级三态判定（Batch 3 / #8，决策档 D5①）。

真源契约（AGY 真机实测 ``x/player/playurl`` ``qn=120&fnval=4048&fourk=1``）：
- ``accept_quality`` 最大值是片源画质上限 ``source_max_qn``（如现代 1080P+ 片源为 112，老片 480P 为 32）；
- ``dash.video`` 里可选流的最大 ``id`` 是当前账号实得可选上限 ``available_max_qn``（未登录常见为 32）；
- 画质秩直接用 QN 单调序：``16(360P) < 32(480P) < 64(720P) < 80(1080P) < 112(1080P+) < 120(4K)``。

本模块只做纯计算与文案构造，不做网络请求，方便 worker 与单测共同复用。
"""

from __future__ import annotations

from typing import Any

PLAYURL_ENDPOINT = "https://api.bilibili.com/x/player/playurl"

QN_BY_LABEL = {
    "360P": 16,
    "480P": 32,
    "720P": 64,
    "1080P": 80,
    "1080P+": 112,
    "4K": 120,
}

_EXTRA_QN = {"1440P": 116}
_LABEL_BY_QN = {qn: label for label, qn in QN_BY_LABEL.items()}

_ALIASES = {
    "4K": "4K",
    "2160P": "4K",
    "2160": "4K",
    "1080P+": "1080P+",
    "1080+": "1080P+",
    "1080P": "1080P",
    "1080": "1080P",
    "1440P": "1440P",
    "1440": "1440P",
    "720P": "720P",
    "720": "720P",
    "480P": "480P",
    "480": "480P",
    "360P": "360P",
    "360": "360P",
}


def label_from_resolution(width: Any, height: Any) -> str:
    """由实测宽高推画质档：兼容横屏、电影宽银幕（长边判档）与竖屏（短边判档）。"""
    try:
        w, h = int(width or 0), int(height or 0)
    except (TypeError, ValueError):
        return ""
    if w <= 0 or h <= 0:
        return ""
    long_side, short_side = max(w, h), min(w, h)
    if long_side >= 3840 or short_side >= 2160:
        return "4K"
    if long_side >= 1920 or short_side >= 1080:
        return "1080P"
    if long_side >= 1280 or short_side >= 720:
        return "720P"
    if long_side >= 852 or short_side >= 480:
        return "480P"
    return "360P"


def normalize_quality_label(value: Any) -> str:
    """把 ``1080p`` / ``4k`` / ``1920x1080`` / ``1080`` 统一成标准画质标签。"""
    if value is None:
        return ""
    if isinstance(value, int):
        return qn_to_label(value)
    text = str(value or "").strip().upper()
    if not text:
        return ""
    if "X" in text:
        left, _, right = text.partition("X")
        try:
            return label_from_resolution(int(left), int(right))
        except ValueError:
            return ""
    if text in _ALIASES:
        return _ALIASES[text]
    if text.endswith("P") and text[:-1].isdigit():
        nominal = int(text[:-1])
        if nominal >= 2160:
            return "4K"
        if nominal >= 1440:
            return "1440P"
        if nominal >= 1080:
            return "1080P"
        if nominal >= 720:
            return "720P"
        if nominal >= 480:
            return "480P"
        if nominal > 0:
            return "360P"
        return ""
    return ""


def quality_rank(value: Any) -> int:
    """返回画质秩（等价于 QN）；未知标签返回 0。"""
    if isinstance(value, int):
        return max(0, int(value))
    label = normalize_quality_label(value)
    return QN_BY_LABEL.get(label, _EXTRA_QN.get(label, 0))


def qn_to_label(qn: Any) -> str:
    try:
        n = int(qn)
    except (TypeError, ValueError):
        return ""
    if n in _LABEL_BY_QN:
        return _LABEL_BY_QN[n]
    if n >= 120:
        return "4K"
    if n >= 116:
        return "1440P"
    if n >= 112:
        return "1080P+"
    if n >= 80:
        return "1080P"
    if n >= 64:
        return "720P"
    if n >= 32:
        return "480P"
    if n > 0:
        return "360P"
    return ""


def _to_int(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def parse_playurl_quality(data: dict[str, Any] | None, *, logged_in: bool) -> dict[str, Any]:
    """按真源契约解析 ``playurl`` 返回体。"""
    body = data if isinstance(data, dict) else {}
    accept = [n for n in (_to_int(x) for x in (body.get("accept_quality") or [])) if n > 0]
    dash = body.get("dash") if isinstance(body.get("dash"), dict) else {}
    videos = dash.get("video") if isinstance(dash.get("video"), list) else []
    dash_qns = [
        _to_int(item.get("id"))
        for item in videos
        if isinstance(item, dict) and _to_int(item.get("id")) > 0
    ]
    source_qn = max(accept) if accept else (max(dash_qns) if dash_qns else 0)
    if dash_qns:
        available_qn = max(dash_qns)
    else:
        top_quality = _to_int(body.get("quality"))
        available_qn = top_quality if top_quality > 0 else (max(accept) if accept else 0)
    return {
        "source_max_qn": source_qn,
        "available_max_qn": available_qn,
        "source_max_quality": qn_to_label(source_qn),
        "available_max_quality": qn_to_label(available_qn),
        "logged_in": bool(logged_in),
    }


def downgrade_error(*, requested: str, actual: str, logged_in: bool) -> tuple[str, str]:
    """构造可避免降级阻断时的 ``(code, message)``；``code`` 均在 ``ERROR_CODES`` 在册。"""
    act_text = actual or "更低画质"
    if not logged_in:
        return (
            "AUTH_REQUIRED",
            f"画质不足：请求 {requested}，当前实得 {act_text}（未登录或 B 站 Cookie 失效）。"
            "请在「设置 → 下载与网络」登录 B 站账号后重试，或将画质不足策略改为「仅告警继续」。",
        )
    return (
        "QUALITY_DOWNGRADED",
        f"画质不足：请求 {requested}，当前实得 {act_text}（该档位可能需要大会员）。"
        "请切换到 1080P 或更低画质重试、开通大会员，"
        "或在「设置 → 下载与网络」将画质不足策略改为「仅告警继续」。",
    )


def evaluate_post_download(
    *,
    requested: str,
    actual: str,
    source_max: str = "",
    available_max: str = "",
    format_id: str = "",
    policy: str = "block",
    logged_in: bool = False,
) -> dict[str, Any]:
    """下载后三态裁决：``ok`` / ``source_capped`` / ``downgraded``。是否放行看 ``policy``。"""
    req_label = normalize_quality_label(requested) or str(requested or "")
    act_label = normalize_quality_label(actual)
    src_label = normalize_quality_label(source_max)
    avail_label = normalize_quality_label(available_max)
    req_rank = quality_rank(req_label)
    act_rank = quality_rank(act_label)
    src_rank = quality_rank(src_label)

    base: dict[str, Any] = {
        "allowed": True,
        "kind": "ok",
        "source_capped": False,
        "quality_downgraded": False,
        "source_max_quality": src_label,
        "quality_actual": act_label or str(actual or ""),
        "code": "",
        "message": "",
    }
    if req_rank <= 0:
        return base
    # 1080P+ 高码率物理分辨率同样是 1920x1080：结合 playurl 可选最高档 / format_id / 登录态补认。
    if req_label == "1080P+" and act_rank >= quality_rank("1080P"):
        fid = str(format_id or "")
        fid_says_1080p_plus = "112" in fid or "30112" in fid
        if fid_says_1080p_plus:
            is_plus = True
        elif avail_label:
            is_plus = quality_rank(avail_label) >= quality_rank("1080P+")
        else:
            is_plus = bool(logged_in)
        if is_plus:
            act_label = "1080P+"
            act_rank = quality_rank("1080P+")
            base["quality_actual"] = "1080P+"
    if act_rank >= req_rank:
        return base
    if act_rank <= 0:
        return base
    if 0 < src_rank < req_rank and act_rank >= src_rank:
        base["kind"] = "source_capped"
        base["source_capped"] = True
        base["message"] = (
            f"片源原生封顶：该片最高仅 {src_label}，低于请求的 {req_label}，按片源最高画质放行。"
        )
        return base
    base["kind"] = "downgraded"
    base["quality_downgraded"] = True
    if policy != "block":
        base["message"] = (
            f"画质降级告警：请求 {req_label}，实得 {act_label}，已按「仅告警继续」策略放行。"
        )
        return base
    code, message = downgrade_error(requested=req_label, actual=act_label, logged_in=logged_in)
    base["allowed"] = False
    base["code"] = code
    base["message"] = message
    return base


def evaluate_pre_download(
    *,
    requested: str,
    source_max: str = "",
    available_max: str = "",
    policy: str = "block",
    logged_in: bool = False,
) -> dict[str, Any]:
    """下载前探测裁决：仅在确定可避免的降级且策略为 block 时提前阻断，不白下糊片。"""
    req_label = normalize_quality_label(requested) or str(requested or "")
    src_label = normalize_quality_label(source_max)
    avail_label = normalize_quality_label(available_max)
    req_rank = quality_rank(req_label)
    src_rank = quality_rank(src_label)
    avail_rank = quality_rank(avail_label)
    decision: dict[str, Any] = {
        "allowed": True,
        "kind": "ok",
        "source_max_quality": src_label,
        "code": "",
        "message": "",
    }
    if policy != "block" or req_rank <= 0 or avail_rank <= 0 or avail_rank >= req_rank:
        return decision
    if 0 < src_rank < req_rank and avail_rank >= src_rank:
        decision["kind"] = "source_capped"
        return decision
    if src_rank > 0 and avail_rank >= src_rank and src_rank >= req_rank:
        return decision
    code, message = downgrade_error(requested=req_label, actual=avail_label, logged_in=logged_in)
    decision["allowed"] = False
    decision["kind"] = "downgraded"
    decision["code"] = code
    decision["message"] = message
    return decision
