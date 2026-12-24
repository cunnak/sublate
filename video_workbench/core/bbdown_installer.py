"""BBDown 软件内一键下载与托管安装（Batch 4 / #6，决策档 D7）。

纯标准库实现（``urllib`` / ``zipfile``），绝不污染全局 ``os.environ``，零 TCP 监听。

- Release 探测双路径：GitHub API ``releases/latest`` 优先，撞 ``403`` / ``429`` 匿名限流时
  自动回落 ``releases/latest`` 302 最终 URL + ``expanded_assets/<tag>`` HTML 解析；
- 下载链接宿主严格限定官方 GitHub 域名白名单；
- 流式 ``.zip.part`` 下载（进度 + 可取消）→ 逐成员防 zip-slip / 绝对路径 / 符号链接 →
  同级临时目录校验 → 原子替换（保留旧版备份，失败自动回滚）。
"""

from __future__ import annotations

import json
import os
import platform
import re
import shutil
import stat
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any, Callable

from ..app.errors import WBError
from ..config import default_home

GITHUB_API_LATEST = "https://api.github.com/repos/nilaoda/BBDown/releases/latest"
GITHUB_HTML_LATEST = "https://github.com/nilaoda/BBDown/releases/latest"
GITHUB_EXPANDED = "https://github.com/nilaoda/BBDown/releases/expanded_assets"

ALLOWED_DOWNLOAD_HOSTS = frozenset(
    {
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
    }
)

META_FILENAME = "bbdown.meta.json"
_USER_AGENT = "Sublate-Desktop/1.7 (+https://github.com/nilaoda/BBDown)"
_CHUNK = 64 * 1024
_TAG_RE = re.compile(r"/releases/tag/([^/?#\"'>\s]+)")
_EXPANDED_RE = re.compile(r"/releases/expanded_assets/([^\"'>?#\s]+)")
_ASSET_HREF_RE = re.compile(
    r"(?:https://github\.com)?(/nilaoda/BBDown/releases/download/[^\"'>\s]+?\.zip)"
)


def network_hint_message(detail: str = "") -> str:
    tail = f"（{detail}）" if detail else ""
    return (
        "下载 BBDown 网络连接失败" + tail + "：请检查网络或在「代理地址」配置代理后重试，"
        "也可展开「工具路径」手动选择本地 BBDown。"
    )


def managed_bbdown_dir(data_dir: str | Path | None = None) -> Path:
    """托管目录 ``<data_dir>/tools/bbdown``（生产 ``~/.video-workbench/tools/bbdown/``）。"""
    base = Path(data_dir).expanduser() if data_dir else default_home()
    return base / "tools" / "bbdown"


def platform_target(
    platform_name: str | None = None, machine: str | None = None
) -> tuple[str, str]:
    """映射 ``(asset_suffix, exe_name)``，如 ``("win-x64", "BBDown.exe")``。"""
    raw_p = str(platform_name if platform_name is not None else platform.system()).strip().lower()
    if raw_p in ("win32", "windows", "win") or raw_p.startswith("win"):
        plat = "win"
    elif raw_p in ("darwin", "osx", "mac", "macos") or raw_p.startswith("osx"):
        plat = "osx"
    elif raw_p.startswith("linux"):
        plat = "linux"
    else:
        raise WBError("UNSUPPORTED", f"暂不支持在此平台安装 BBDown：{raw_p}")

    raw_m = str(machine if machine is not None else platform.machine()).strip().lower()
    if raw_m in ("amd64", "x86_64", "x64", "x86-64"):
        arch = "x64"
    elif raw_m in ("arm64", "aarch64"):
        arch = "arm64"
    else:
        raise WBError("UNSUPPORTED", f"暂不支持在此 CPU 架构安装 BBDown：{raw_m}")
    exe_name = "BBDown.exe" if plat == "win" else "BBDown"
    return f"{plat}-{arch}", exe_name


def _ensure_http_proxy(proxy: str) -> None:
    """urllib 不支持 socks://（本机无 PySocks）：明确归因到仅支持 HTTP 代理。"""
    text = str(proxy or "").strip().lower()
    scheme = text.split("://", 1)[0].strip() if "://" in text else ""
    if scheme.startswith("socks"):
        raise WBError(
            "NETWORK",
            f"BBDown 一键下载安装暂不支持 SOCKS 代理（{scheme}://）：当前仅支持 http:// 或 https:// 代理"
            "（例如 http://127.0.0.1:7897）。请改用 HTTP 代理后重试，也可展开「工具路径」手动选择本地 BBDown。",
        )


def build_opener(proxy: str = "", opener: Any | None = None) -> Any:
    """局部代理 opener：显式 proxy 写进局部 ProxyHandler，空串自然继承环境变量。"""
    _ensure_http_proxy(proxy)
    if opener is not None:
        return opener
    text = str(proxy or "").strip()
    if text:
        handler = urllib.request.ProxyHandler({"http": text, "https": text})
    else:
        handler = urllib.request.ProxyHandler()
    return urllib.request.build_opener(handler)


def validate_asset_url(url: str) -> str:
    """严格校验下载地址走 https 且宿主属于官方 GitHub 域名白名单。"""
    parsed = urllib.parse.urlparse(str(url or "").strip())
    host = (parsed.hostname or "").lower()
    if parsed.scheme.lower() != "https" or host not in ALLOWED_DOWNLOAD_HOSTS:
        raise WBError("VALIDATION", f"拒绝非官方 GitHub 域名或非法协议的下载地址：{url}")
    return str(url).strip()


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


def _is_http_limit(exc: Exception) -> bool:
    code = getattr(exc, "code", None)
    if code in (403, 429):
        return True
    return str(exc).find("403") >= 0 or str(exc).find("429") >= 0


def _pick_api_asset(data: dict[str, Any], asset_suffix: str) -> dict[str, str] | None:
    tag = str(data.get("tag_name") or "").strip()
    assets = data.get("assets") if isinstance(data.get("assets"), list) else []
    wanted_tail = f"_{asset_suffix}.zip"
    chosen: dict[str, Any] | None = None
    for item in assets:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "")
        if name.endswith(wanted_tail) and name.startswith("BBDown"):
            chosen = item
            break
    if chosen is None:
        for item in assets:
            if isinstance(item, dict) and str(item.get("name") or "").endswith(wanted_tail):
                chosen = item
                break
    if not tag or chosen is None:
        return None
    url = validate_asset_url(str(chosen.get("browser_download_url") or ""))
    return {
        "tag": tag,
        "version": tag[1:] if tag.lower().startswith("v") else tag,
        "asset_name": str(chosen.get("name") or ""),
        "url": url,
        "source_url": url,
    }


def _resolve_from_api(op: Any, asset_suffix: str) -> dict[str, str]:
    req = _request(GITHUB_API_LATEST, accept="application/vnd.github+json")
    raw = _read_body(op.open(req, timeout=20))
    data = json.loads(raw.decode("utf-8"))
    if not isinstance(data, dict):
        raise ValueError("GitHub API 返回非对象 JSON")
    picked = _pick_api_asset(data, asset_suffix)
    if picked is None:
        raise ValueError("GitHub API 最新版本列表中未找到匹配平台的 zip 资产")
    return picked


def _resolve_from_html(op: Any, asset_suffix: str) -> dict[str, str]:
    req = _request(GITHUB_HTML_LATEST)
    resp = op.open(req, timeout=20)
    try:
        final_url = _response_url(resp, GITHUB_HTML_LATEST)
        html = resp.read().decode("utf-8", errors="replace")
    finally:
        close = getattr(resp, "close", None)
        if callable(close):
            close()
    match = _TAG_RE.search(final_url)
    tag = match.group(1) if match else ""
    if not tag:
        ex_match = _EXPANDED_RE.search(html)
        tag = ex_match.group(1) if ex_match else ""
    if not tag or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", tag):
        raise ValueError("未能从官方 releases/latest 页面解析出版本号")

    assets_url = f"{GITHUB_EXPANDED}/{urllib.parse.quote(tag)}"
    assets_html = _read_body(op.open(_request(assets_url), timeout=20)).decode(
        "utf-8", errors="replace"
    )
    wanted_tail = f"_{asset_suffix}.zip"
    hrefs = _ASSET_HREF_RE.findall(assets_html)
    chosen_href = next((h for h in hrefs if h.endswith(wanted_tail)), "")
    if not chosen_href:
        raise ValueError(f"expanded_assets 中未找到 {asset_suffix} 安装包链接")
    url = validate_asset_url(
        "https://github.com" + chosen_href if chosen_href.startswith("/") else chosen_href
    )
    asset_name = PurePosixPath(urllib.parse.urlparse(url).path).name
    return {
        "tag": tag,
        "version": tag[1:] if tag.lower().startswith("v") else tag,
        "asset_name": asset_name,
        "url": url,
        "source_url": url,
    }


def resolve_release(
    *,
    proxy: str = "",
    opener: Any | None = None,
    release_fetcher: Callable[..., Any] | None = None,
    asset_suffix: str | None = None,
) -> dict[str, str]:
    """双路径解析最新版本与当前平台 zip 下载链接（永不返回非白名单 URL）。"""
    _ensure_http_proxy(proxy)
    suffix = asset_suffix or platform_target()[0]
    if release_fetcher is not None:
        try:
            raw = release_fetcher(asset_suffix=suffix)
        except TypeError:
            raw = release_fetcher()
        if not isinstance(raw, dict):
            raise WBError("NETWORK", network_hint_message("release_fetcher 返回格式异常"))
        if raw.get("url") and not raw.get("asset_name"):
            raw = dict(raw)
            raw["asset_name"] = PurePosixPath(urllib.parse.urlparse(str(raw["url"])).path).name
        tag = str(raw.get("tag") or raw.get("version") or "")
        url = validate_asset_url(str(raw.get("url") or raw.get("source_url") or ""))
        version = tag[1:] if tag.lower().startswith("v") else tag
        return {
            "tag": tag,
            "version": version,
            "asset_name": str(
                raw.get("asset_name") or PurePosixPath(urllib.parse.urlparse(url).path).name
            ),
            "url": url,
            "source_url": url,
        }

    op = build_opener(proxy, opener)
    api_exc: Exception | None = None
    try:
        return _resolve_from_api(op, suffix)
    except urllib.error.HTTPError as exc:
        api_exc = exc
    except WBError:
        # 非官方域名等安全校验拒绝不回落、不包装成网络错误。
        raise
    except Exception as exc:  # noqa: BLE001 —— API 解析/网络异常都尝试 HTML 兜底
        api_exc = exc

    try:
        return _resolve_from_html(op, suffix)
    except urllib.error.HTTPError as exc:
        raise WBError(
            "NETWORK",
            network_hint_message(f"GitHub API 与 Release 页面均返回 HTTP {exc.code}"),
            detail=str(api_exc or exc),
        ) from exc
    except WBError:
        raise
    except Exception as exc:  # noqa: BLE001 —— 网络/代理失败统一给清晰指引
        if isinstance(api_exc, urllib.error.HTTPError) and _is_http_limit(api_exc):
            hint = f"API 限流 HTTP {api_exc.code}，页面解析亦失败：{exc}"
        else:
            hint = str(exc)
        raise WBError("NETWORK", network_hint_message(hint), detail=str(api_exc or exc)) from exc


def download_zip(
    url: str,
    dest_part: str | Path,
    *,
    proxy: str = "",
    opener: Any | None = None,
    progress: Callable[[float], None] | None = None,
    cancel: Callable[[], bool] | None = None,
) -> Path:
    """流式下载到 ``.zip.part``，带进度回调与取消检查。"""
    _ensure_http_proxy(proxy)
    safe_url = validate_asset_url(url)
    target = Path(dest_part)
    target.parent.mkdir(parents=True, exist_ok=True)
    op = build_opener(proxy, opener)
    received = 0
    try:
        resp = op.open(_request(safe_url), timeout=60)
        try:
            total = 0
            headers = getattr(resp, "headers", None)
            if headers is not None and hasattr(headers, "get"):
                try:
                    total = int(headers.get("Content-Length") or 0)
                except (TypeError, ValueError):
                    total = 0
            if not total:
                total = int(getattr(resp, "length", 0) or 0)
            with open(target, "wb") as fh:
                while True:
                    if cancel is not None and cancel():
                        raise WBError("CANCELED", "BBDown 下载已取消")
                    chunk = resp.read(_CHUNK)
                    if not chunk:
                        break
                    fh.write(chunk)
                    received += len(chunk)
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
    return target


def _check_member(info: zipfile.ZipInfo) -> PurePosixPath | None:
    name = str(info.filename or "").replace("\\", "/")
    if not name or name.endswith("/"):
        return None
    if name.startswith("/") or re.match(r"^[A-Za-z]:", name):
        raise WBError("VALIDATION", f"BBDown 压缩包包含绝对路径成员：{info.filename}")
    parts = PurePosixPath(name).parts
    if not parts or ".." in parts:
        raise WBError("VALIDATION", f"BBDown 压缩包包含路径穿越（..）成员：{info.filename}")
    mode = (int(info.external_attr or 0) >> 16) & 0xFFFF
    if mode and stat.S_ISLNK(mode):
        raise WBError("VALIDATION", f"BBDown 压缩包包含符号链接成员：{info.filename}")
    return PurePosixPath(*[p for p in parts if p != "."])


def _locate_exe_dir(staging: Path, exe_name: str) -> Path:
    if (staging / exe_name).is_file():
        return staging
    for child in sorted(staging.iterdir()):
        if child.is_dir() and (child / exe_name).is_file():
            return child
    found = next(iter(staging.rglob(exe_name)), None)
    return found.parent if found is not None else staging


def read_managed_meta(managed_dir: str | Path) -> dict[str, Any]:
    """读取托管目录下的 ``bbdown.meta.json``；不存在或损坏返回空 dict。"""
    path = Path(managed_dir) / META_FILENAME
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def install_from_zip(
    zip_path: str | Path,
    target_dir: str | Path,
    *,
    version: str = "",
    asset_name: str = "",
    source_url: str = "",
    exe_name: str | None = None,
) -> dict[str, Any]:
    """安全解压 ``zip_path`` 并原子替换到 ``target_dir``（保留旧版备份，失败自动回滚）。"""
    target = Path(target_dir)
    target.parent.mkdir(parents=True, exist_ok=True)
    expected_exe = exe_name or platform_target()[1]
    token = f"{os.getpid()}-{time.time_ns()}"
    raw_stage = target.parent / f".extract-bbdown-{token}"
    pkg_stage = target.parent / f".staging-bbdown-{token}"
    backup = target.parent / f".previous-bbdown-{token}"
    raw_stage.mkdir(parents=True, exist_ok=False)

    try:
        with zipfile.ZipFile(str(zip_path)) as zf:
            members: list[tuple[zipfile.ZipInfo, PurePosixPath]] = []
            for info in zf.infolist():
                rel = _check_member(info)
                if rel is not None:
                    members.append((info, rel))
            for info, rel in members:
                dest = raw_stage.joinpath(*rel.parts)
                dest.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info, "r") as src, open(dest, "wb") as out:
                    shutil.copyfileobj(src, out)

        exe_dir = _locate_exe_dir(raw_stage, expected_exe)
        candidate = exe_dir / expected_exe
        if not candidate.is_file() or candidate.stat().st_size <= 0:
            raise WBError("VALIDATION", "BBDown 压缩包中未找到非空的 BBDown 可执行文件")

        pkg_stage.mkdir(parents=True, exist_ok=False)
        for item in exe_dir.iterdir():
            if item.is_file():
                shutil.copy2(item, pkg_stage / item.name)
        staged_exe = pkg_stage / expected_exe
        if not staged_exe.is_file() or staged_exe.stat().st_size <= 0:
            raise WBError("VALIDATION", "BBDown 可执行文件暂存校验失败")
        if expected_exe != "BBDown.exe" or os.name != "nt":
            try:
                staged_exe.chmod(0o755)
            except OSError:
                pass

        ver_clean = str(version or "").lstrip("vV")
        meta = {
            "version": ver_clean,
            "asset_name": str(asset_name or ""),
            "installed_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "source_url": str(source_url or ""),
            "exe_name": expected_exe,
        }
        (pkg_stage / META_FILENAME).write_text(
            json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8"
        )

        moved_old = False
        try:
            if target.exists() or target.is_symlink():
                os.replace(target, backup)
                moved_old = True
            os.replace(pkg_stage, target)
        except Exception as exc:  # noqa: BLE001 —— 原子替换失败立即回滚旧版
            try:
                if target.exists() and moved_old:
                    shutil.rmtree(target, ignore_errors=True)
                if moved_old and backup.exists() and not target.exists():
                    try:
                        os.replace(backup, target)
                    except OSError:
                        shutil.move(str(backup), str(target))
            except Exception as rb_exc:  # pragma: no cover - 回滚本身极端失败
                raise WBError(
                    "IO",
                    "BBDown 安装落盘失败且自动回滚异常，旧版备份保留在临时目录",
                    f"{exc}; rollback={rb_exc}",
                ) from exc
            raise WBError(
                "IO",
                "BBDown 安装落盘失败，已回滚到原有版本",
                str(exc),
            ) from exc
        finally:
            if backup.exists() and target.exists() and backup.is_dir():
                # 成功路径才清理备份；回滚失败时保留备份便于人工恢复。
                try:
                    ok_meta = (target / META_FILENAME).is_file() and (
                        target / expected_exe
                    ).is_file()
                except OSError:
                    ok_meta = False
                if ok_meta:
                    shutil.rmtree(backup, ignore_errors=True)

        return {
            "ok": True,
            "dir": str(target),
            "path": str(target / expected_exe),
            "version": ver_clean,
            "exe_name": expected_exe,
            "asset_name": str(asset_name or ""),
            "source_url": str(source_url or ""),
        }
    finally:
        shutil.rmtree(raw_stage, ignore_errors=True)
        if pkg_stage.exists():
            shutil.rmtree(pkg_stage, ignore_errors=True)


def install_bbdown(
    data_dir: str | Path | None = None,
    *,
    proxy: str = "",
    force: bool = False,
    progress: Callable[[float], None] | None = None,
    cancel: Callable[[], bool] | None = None,
    opener: Any | None = None,
    release_fetcher: Callable[..., Any] | None = None,
    zip_downloader: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    """一键下载安装/更新 BBDown 到托管目录，返回版本与可执行文件路径。"""
    _ = force
    _ensure_http_proxy(proxy)
    asset_suffix, exe_name = platform_target()
    target_dir = managed_bbdown_dir(data_dir)
    target_dir.parent.mkdir(parents=True, exist_ok=True)

    def report(ratio: float, label: str = "") -> None:
        if progress is not None:
            try:
                progress(ratio) if not label else progress(ratio, label)  # type: ignore[call-arg]
            except TypeError:
                progress(ratio)

    report(0.02)
    release = resolve_release(
        proxy=proxy,
        opener=opener,
        release_fetcher=release_fetcher,
        asset_suffix=asset_suffix,
    )
    report(0.06)
    part_path = target_dir.parent / f"bbdown-{os.getpid()}-{time.time_ns()}.zip.part"
    try:

        def zip_progress(ratio: float) -> None:
            report(min(0.82, 0.08 + 0.74 * float(ratio)))

        if zip_downloader is not None:
            part_path = Path(
                zip_downloader(
                    release["url"],
                    part_path,
                    progress=zip_progress,
                    cancel=cancel or (lambda: False),
                )
            )
        else:
            download_zip(
                release["url"],
                part_path,
                proxy=proxy,
                opener=opener,
                progress=zip_progress,
                cancel=cancel,
            )
        if cancel is not None and cancel():
            raise WBError("CANCELED", "BBDown 安装已取消")
        report(0.86)
        installed = install_from_zip(
            part_path,
            target_dir,
            version=release["version"],
            asset_name=release["asset_name"],
            source_url=release["source_url"],
            exe_name=exe_name,
        )
        report(1.0)
        return {**installed, "managed": True, "tag": release["tag"]}
    finally:
        part_path.unlink(missing_ok=True)


def managed_info(data_dir: str | Path | None = None) -> dict[str, Any]:
    """给 ``download.backends`` 用的托管安装状态摘要。"""
    mdir = managed_bbdown_dir(data_dir)
    meta = read_managed_meta(mdir)
    expected_exe = str(meta.get("exe_name") or "")
    candidates = [expected_exe] if expected_exe else ["BBDown.exe", "BBDown"]
    exe_path: Path | None = None
    chosen_name = ""
    for name in candidates:
        if not name:
            continue
        p = mdir / name
        try:
            if p.is_file():
                exe_path = p
                chosen_name = name
                break
        except OSError:
            continue
    installed = exe_path is not None
    return {
        "dir": str(mdir),
        "installed": installed,
        "version": str(meta.get("version") or "") if installed else "",
        "path": str(exe_path) if exe_path is not None else "",
        "exe_name": chosen_name if installed else "",
    }
