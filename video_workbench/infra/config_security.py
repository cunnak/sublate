"""Storage path, atomic save, and public-view redaction helpers for config.py."""

from __future__ import annotations

import copy
import json
import os
import re
import tempfile
import time
from pathlib import Path
from typing import Any

import yaml

from video_workbench.app.errors import WBError
from video_workbench.infra import files as files_mod
from video_workbench.infra import log as log_mod

STORAGE_STRING_FIELDS = (
    "db_path", "key_path", "media_root", "cache_root",
    "models_root", "ffmpeg_dir", "export_dir",
)
STORAGE_DEFAULTS = {
    "db_path": "~/.video-workbench/wb.db",
    "key_path": "~/.video-workbench/key.bin",
    "media_root": "%APPDATA%/VideoWorkbench/media",
    "cache_root": "%APPDATA%/VideoWorkbench/cache",
    "models_root": "%APPDATA%/VideoWorkbench/models",
    "ffmpeg_dir": "%APPDATA%/VideoWorkbench/bin",
    "export_dir": "~/.video-workbench/export",
}
_DRIVE_RE = re.compile(r"^[A-Za-z]:$")
_USERINFO_NOSCHEME_RE = re.compile(r"^([^/@\s:]+):([^/@\s]+)@")
_SENSITIVE_HEADER_WORDS = (
    "authorization", "api-key", "api_key", "apikey", "token", "cookie",
    "secret", "password", "session", "private-key", "private_key",
)


def is_device_or_unc(raw: str) -> bool:
    return files_mod.is_device_or_unc_path(str(raw or "").strip())


def is_drive_root(raw: str) -> bool:
    return files_mod.is_drive_root(str(raw or ""))


def is_legacy_storage_path(raw: str, legacy_home: Path) -> bool:
    text = os.path.expanduser(os.path.expandvars(str(raw or "").strip()))
    if not text:
        return False
    target = Path(os.path.realpath(os.path.abspath(text)))
    root = Path(os.path.realpath(os.path.abspath(str(legacy_home))))
    return target == root or root in target.parents


def validate_storage_value(field: str, raw: Any, legacy_home: Path, *, allow_empty: bool = False) -> None:
    text = str(raw or "").strip()
    if not text and allow_empty:
        return
    expanded = os.path.expanduser(os.path.expandvars(text))
    if (
        not text
        or is_device_or_unc(expanded)
        or is_drive_root(expanded)
        or is_legacy_storage_path(expanded, legacy_home)
    ):
        raise WBError("VALIDATION", f"storage.{field} 路径不合法（禁止旧目录、设备、UNC 与盘符根）", text)


def validate_storage_config(storage: Any, legacy_home: Path) -> None:
    for field in STORAGE_STRING_FIELDS:
        validate_storage_value(
            field, getattr(storage, field, ""), legacy_home, allow_empty=(field == "export_dir")
        )


def validate_storage_patch(values: dict[str, Any], legacy_home: Path | None = None) -> None:
    if legacy_home is None:
        from video_workbench.config import legacy_home as _legacy_home
        legacy_home = _legacy_home()
    patch = values.get("storage")
    if not isinstance(patch, dict):
        return
    for field in STORAGE_STRING_FIELDS:
        if field in patch:
            validate_storage_value(
                field, patch[field], legacy_home, allow_empty=(field == "export_dir")
            )


#: 旧配置搬家时仍指向旧家的三项重定目标（与原 _reroot_legacy_storage 契约一致）。
_LEGACY_REROUTE_DEFAULTS = {
    "db_path": "~/.video-workbench/wb.db",
    "key_path": "~/.video-workbench/key.bin",
    "cache_root": "~/.video-workbench/cache",
}


def _points_into_legacy_home(raw: Any, legacy_home: Path) -> bool:
    text = os.path.expanduser(os.path.expandvars(str(raw or "").strip()))
    if not text:
        return False
    path = Path(os.path.abspath(text))
    root = Path(os.path.abspath(str(legacy_home)))
    return path == root or root in path.parents


def reroot_legacy_storage(storage: Any, legacy_home: Path) -> None:
    """旧配置搬家：只重定位向旧家的库/密钥/缓存；用户写在别处的路径原样保留。"""
    for field, default in _LEGACY_REROUTE_DEFAULTS.items():
        current = getattr(storage, field, "")
        if current and _points_into_legacy_home(current, legacy_home):
            setattr(storage, field, default)


def _redact_proxy(raw: str) -> str:
    text = log_mod.redact_url_credentials(str(raw or ""))
    return _USERINFO_NOSCHEME_RE.sub(r"***:***@", text)


def redact_public_view(data: dict[str, Any]) -> dict[str, Any]:
    llm = data.get("llm")
    if isinstance(llm, dict):
        headers = llm.get("extra_headers")
        if isinstance(headers, dict):
            llm["extra_headers"] = {
                str(k): (
                    "***" if any(w in str(k).lower() for w in _SENSITIVE_HEADER_WORDS)
                    else log_mod.redact(str(v))
                )
                for k, v in headers.items()
            }
        for key in ("proxy",):
            if llm.get(key):
                llm[key] = _redact_proxy(str(llm[key]))
    download = data.get("download")
    if isinstance(download, dict) and download.get("proxy"):
        download["proxy"] = _redact_proxy(str(download["proxy"]))
    return data


def _redact_snapshot(value: Any, key: str = "") -> Any:
    if isinstance(value, dict):
        return {k: _redact_snapshot(v, str(k)) for k, v in value.items()}
    if isinstance(value, list):
        return [_redact_snapshot(item) for item in value]
    if key.lower() == "api_key" and value:
        return "***"
    if isinstance(value, str):
        return log_mod.redact(value)
    return value


def render_snapshot_yaml(data: dict[str, Any]) -> str:
    redacted = _redact_snapshot(redact_public_view(copy.deepcopy(data)))
    return yaml.safe_dump(redacted, allow_unicode=True, sort_keys=False, width=10000)


def save_config_atomic(cfg: Any, target: Path, schema_version: int) -> dict[str, Any]:
    import dataclasses

    target = Path(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    data = dataclasses.asdict(cfg)
    data.pop("source_path", None)
    payload = {"schema_version": schema_version, **data}
    if cfg.picked_dirs:
        payload["picked_dirs"] = list(cfg.picked_dirs)
    fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix=".workbench.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        for attempt in range(5):
            try:
                os.replace(tmp_name, target)
                break
            except PermissionError:
                if attempt == 4:
                    raise
                time.sleep(0.02)
        files_mod.restrict_file_to_current_user(target)
    except BaseException:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
        raise
    cfg.source_path = str(target)
    return {
        "path": str(target),
        "ext": None,
        "backup": None,
        "bytes": target.stat().st_size,
        "schema_version": schema_version,
    }
