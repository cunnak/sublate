"""Cookie 导出：把 bili-scribe 的登录态翻译成 yt-dlp 认识的 Netscape 文件。

**为什么要转一道。** B站的高清/大会员线路必须带登录 Cookie，而 yt-dlp 只认
``--cookies cookies.txt``（Netscape 格式）。我们复用的是 bili-scribe 的加密凭据库，
不能把 ``key.bin`` 直接喂给 yt-dlp——那是自家格式，喂过去等于没登录。

**为什么写到独立运行目录而非缓存根目录。** 这是从凭据库里**解出来的明文**，
落到 `key_path` 同级的私有 `.runtime/cookies.bili.txt`，彻底远离 `wb-media://`
可达目录，写后立刻收紧当前用户 ACL，过期或进程退出即删。
"""

from __future__ import annotations

import os
import tempfile
import time
from pathlib import Path
from typing import Any, Iterable, Mapping

from video_workbench.infra.files import restrict_file_to_current_user

HEADER = (
    "# Netscape HTTP Cookie File\n"
    "# 由 VideoWorkbench 导出本机登录态，仅供 yt-dlp 使用\n"
    "# 明文 Cookie，用完请删；不要提交到版本库\n"
)

DEFAULT_DOMAIN = ".bilibili.com"

# 只导 B站相关的键。凭据库里可能还有别的站（历史原因），一股脑写进 cookies.txt
# 会让 yt-dlp 把它们发给 bilibili.com——不该发的数据不发。
BILI_COOKIE_KEYS = (
    "SESSDATA",
    "bili_jct",
    "DedeUserID",
    "DedeUserID__ckMd5",
    "buvid3",
    "buvid4",
    "sid",
)


def to_netscape(
    cookies: Mapping[str, Any],
    domain: str = DEFAULT_DOMAIN,
    expires: int = 0,
) -> str:
    """把 ``{name: value}`` 拼成 Netscape 行。值里的制表符会被替换——它会把行结构撑坏。"""
    lines: list[str] = []
    for name, value in cookies.items():
        if value is None:
            continue
        text = str(value).replace("\t", " ").replace("\n", " ").strip()
        if not text:
            continue
        # 域以 . 开头说明是通配域，第二列必须是 TRUE，否则 yt-dlp 只在精确域上发
        include_sub = "TRUE" if domain.startswith(".") else "FALSE"
        lines.append("\t".join([domain, include_sub, "/", "TRUE", str(expires), name, text]))
    if not lines:
        return ""
    return HEADER + "\n".join(lines) + "\n"


def filter_bili(cookies: Mapping[str, Any]) -> dict[str, Any]:
    """挑出 B站需要的键；一个都没有就返回空（调用方据此判断"没登录"）。"""
    return {k: v for k, v in cookies.items() if k in BILI_COOKIE_KEYS and v}


def write_netscape(
    path: str | Path, cookies: Mapping[str, Any], domain: str = DEFAULT_DOMAIN
) -> Path:
    """原子写 Netscape Cookie 文件并把权限收到仅当前用户可读。"""
    target = Path(path)
    body = to_netscape(cookies, domain=domain)
    if not body:
        raise ValueError("没有可导出的 Cookie")
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(target.parent), prefix="." + target.name + ".", suffix=".tmp"
    )
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(body)
        os.replace(tmp, target)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    restrict_file_to_current_user(target)
    return target


def export_from_client(client: Any, path: str | Path) -> Path | None:
    """从 ``BiliClient`` 取 Cookie 并落盘。未登录或取不到就返回 None（不抛）。"""
    try:
        cookies = getattr(client, "cookies", None)
        if callable(cookies):
            cookies = cookies()
    except Exception:  # noqa: BLE001 —— 凭据坏了不能拦住整个下载
        return None
    if not isinstance(cookies, Mapping):
        return None
    picked = filter_bili(cookies)
    # 仅有 buvid3/buvid4/sid 的匿名游客态不算已登录：不落盘 cookies.bili.txt，
    # 避免 download_worker 误判 logged_in=True 错把未登录降级归因为大会员。
    if not picked or not str(picked.get("SESSDATA") or "").strip():
        return None
    try:
        return write_netscape(path, picked)
    except (OSError, ValueError):
        return None


def is_stale(path: str | Path, max_age_s: float = 6 * 3600) -> bool:
    """Cookie 放了太久就该重新导：B站的 SESSDATA 会滚，旧的可能已经失效。"""
    target = Path(path)
    if not target.exists():
        return True
    try:
        return (time.time() - target.stat().st_mtime) > max_age_s
    except OSError:
        return True


def remove(path: str | Path) -> None:
    try:
        Path(path).unlink()
    except OSError:
        pass


def purge_stale(paths: Iterable[str | Path]) -> None:
    for item in paths:
        remove(item)
