"""Pure zip member policy helpers for crispasr_runtime (extracted for size ratchet)."""

from __future__ import annotations

import stat
import zipfile
from pathlib import PurePosixPath

_WIN_RESERVED_NAMES = frozenset(
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{i}" for i in range(1, 10)}
    | {f"LPT{i}" for i in range(1, 10)}
)


def _normalize_member(name: str) -> PurePosixPath | None:
    raw = str(name or "")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        return None
    text = raw.replace("\\", "/").strip()
    if not text or text.endswith("/") or text.startswith("/"):
        return None
    raw_parts = text.split("/")
    if any(part == "" for part in raw_parts):
        return None
    parts: list[str] = []
    for part in raw_parts:
        if part == ".." or ":" in part:
            return None
        if part == ".":
            continue
        if part.rstrip(" .").split(".", 1)[0].upper() in _WIN_RESERVED_NAMES:
            return None
        parts.append(part)
    if not parts:
        return None
    return PurePosixPath(*parts)


def _is_symlink_member(info: zipfile.ZipInfo) -> bool:
    mode = (info.external_attr >> 16) & 0xFFFF
    return bool(mode) and stat.S_ISLNK(mode)


def _plan_members(
    archive: zipfile.ZipFile,
) -> tuple[list[tuple[zipfile.ZipInfo, PurePosixPath]], list[str], bool]:
    entries: list[tuple[zipfile.ZipInfo, PurePosixPath]] = []
    rejected: list[str] = []
    for info in archive.infolist():
        if info.is_dir():
            continue
        if _is_symlink_member(info):
            rejected.append(f"{info.filename} (symlink)")
            continue
        rel = _normalize_member(info.filename)
        if rel is None:
            rejected.append(f"{info.filename} (illegal path)")
            continue
        entries.append((info, rel))

    if not entries:
        return [], rejected, False
    tops = {rel.parts[0] for _info, rel in entries}
    nested = all(len(rel.parts) > 1 for _info, rel in entries)
    if not (len(tops) == 1 and nested):
        return entries, rejected, False
    return [(info, PurePosixPath(*rel.parts[1:])) for info, rel in entries], rejected, True
