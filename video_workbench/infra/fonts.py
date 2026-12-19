"""Windows 字体家族名解析与别名映射（OpenType name 表轻量读取）。

libass 在 Windows 上按 OpenType ``nameID=1``（Font Family）匹配字体，而注册表值名
往往是 Full Name（``nameID=4``，例如 ``舟方日明 不斜``），直接传给 ASS 会导致
libass 回退微软雅黑。本模块同时扫描 ``HKLM`` 与 ``HKCU`` 字体注册表，仅读取字体
文件头与 ``name`` 表提取 ``nameID=1``（中文 ``0x0804`` 优先，其次英文 ``0x0409``），
并建立 ``Full Name / Typographic Family / Registry Name -> Family Name`` 大小写无关
映射，为老配置自动兜底。非 Windows 平台安全降级为空。
"""

from __future__ import annotations

import os
import struct
from functools import lru_cache
from pathlib import Path
from typing import Any

_REG_SUBKEY = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts"
_SFNT_TAGS = (b"\x00\x01\x00\x00", b"OTTO", b"true", b"typ1")
_MAX_TTC_FONTS = 16


def _decode_name_bytes(raw: bytes, platform_id: int, encoding_id: int) -> str:
    if not raw:
        return ""
    if platform_id in (0, 3):
        try:
            return raw.decode("utf-16-be", errors="strict").strip("\x00").strip()
        except UnicodeDecodeError:
            return raw.decode("utf-16-be", errors="replace").strip("\x00").strip()
    if platform_id == 1:
        enc = "mac_roman" if encoding_id == 0 else "latin-1"
        return raw.decode(enc, errors="replace").strip("\x00").strip()
    return ""


def _pick_preferred_family(candidates: list[tuple[int, int, str]]) -> str:
    """从 (platform_id, language_id, text) 候选里挑最适合 libass 的 nameID=1 家族名。

    优先级：Windows 简中 (3, 0x0804) > Windows 英文 (3, 0x0409) > 其他 Windows > 其他平台。
    """
    if not candidates:
        return ""
    for pid, lid, text in candidates:
        if pid == 3 and lid == 0x0804:
            return text
    for pid, lid, text in candidates:
        if pid == 3 and lid == 0x0409:
            return text
    for pid, _lid, text in candidates:
        if pid == 3:
            return text
    return candidates[0][2]


def _parse_name_table_bytes(table: bytes) -> dict[str, Any]:
    if len(table) < 6:
        return {"family": "", "aliases": []}
    _fmt, count, string_offset = struct.unpack_from(">HHH", table, 0)
    if string_offset > len(table):
        return {"family": "", "aliases": []}

    family_candidates: list[tuple[int, int, str]] = []
    aliases: list[str] = []
    pos = 6
    for _ in range(count):
        if pos + 12 > len(table):
            break
        pid, eid, lid, name_id, length, offset = struct.unpack_from(">HHHHHH", table, pos)
        pos += 12
        if name_id not in (1, 4, 16) or length == 0:
            continue
        start = string_offset + offset
        end = start + length
        if end > len(table):
            continue
        text = _decode_name_bytes(table[start:end], pid, eid)
        if not text:
            continue
        if name_id == 1:
            family_candidates.append((pid, lid, text))
            aliases.append(text)
        else:
            aliases.append(text)

    family = _pick_preferred_family(family_candidates)
    dedup_aliases: list[str] = []
    seen: set[str] = set()
    for item in aliases:
        low = item.lower()
        if low not in seen:
            seen.add(low)
            dedup_aliases.append(item)
    return {"family": family, "aliases": dedup_aliases}


def _find_name_table_offset(data: bytes, sfnt_offset: int = 0) -> tuple[int, int] | None:
    if sfnt_offset < 0 or sfnt_offset + 12 > len(data):
        return None
    tag = data[sfnt_offset : sfnt_offset + 4]
    if tag not in _SFNT_TAGS:
        return None
    num_tables = struct.unpack_from(">H", data, sfnt_offset + 4)[0]
    dir_pos = sfnt_offset + 12
    for _ in range(num_tables):
        if dir_pos + 16 > len(data):
            break
        t_tag = data[dir_pos : dir_pos + 4]
        if t_tag == b"name":
            t_offset, t_length = struct.unpack_from(">II", data, dir_pos + 8)
            if t_length > 0 and t_offset + t_length <= len(data):
                return t_offset, t_length
            return None
        dir_pos += 16
    return None


def parse_opentype_name_table(data: bytes) -> list[dict[str, Any]]:
    """从 TTF/OTF/TTC 原始字节中解析每个子字体的 ``{family, aliases}``。"""
    if len(data) < 12:
        return []
    tag = data[:4]
    offsets: list[int] = []
    if tag == b"ttcf":
        if len(data) < 16:
            return []
        num_fonts = min(_MAX_TTC_FONTS, struct.unpack_from(">I", data, 8)[0])
        for index in range(num_fonts):
            pos = 12 + index * 4
            if pos + 4 > len(data):
                break
            offsets.append(struct.unpack_from(">I", data, pos)[0])
    elif tag in _SFNT_TAGS:
        offsets.append(0)
    else:
        return []

    out: list[dict[str, Any]] = []
    for sfnt_offset in offsets:
        loc = _find_name_table_offset(data, sfnt_offset)
        if loc is None:
            continue
        t_offset, t_length = loc
        parsed = _parse_name_table_bytes(data[t_offset : t_offset + t_length])
        if parsed["family"]:
            out.append(parsed)
    return out


def parse_font_file(path: str | os.PathLike[str]) -> list[dict[str, Any]]:
    """轻量读取字体文件头与 OpenType ``name`` 表，不加载字形数据。"""
    try:
        with open(path, "rb") as handle:
            head = handle.read(16)
            if len(head) < 12:
                return []
            tag = head[:4]
            offsets: list[int] = []
            if tag == b"ttcf":
                if len(head) < 16:
                    return []
                num_fonts = min(_MAX_TTC_FONTS, struct.unpack_from(">I", head, 8)[0])
                handle.seek(12)
                raw_offsets = handle.read(num_fonts * 4)
                for index in range(len(raw_offsets) // 4):
                    offsets.append(struct.unpack_from(">I", raw_offsets, index * 4)[0])
            elif tag in _SFNT_TAGS:
                offsets.append(0)
            else:
                return []

            out: list[dict[str, Any]] = []
            for sfnt_offset in offsets:
                handle.seek(sfnt_offset)
                sfnt_head = handle.read(12)
                if len(sfnt_head) < 12 or sfnt_head[:4] not in _SFNT_TAGS:
                    continue
                num_tables = struct.unpack_from(">H", sfnt_head, 4)[0]
                dir_bytes = handle.read(num_tables * 16)
                name_loc: tuple[int, int] | None = None
                for idx in range(len(dir_bytes) // 16):
                    pos = idx * 16
                    if dir_bytes[pos : pos + 4] == b"name":
                        t_offset, t_length = struct.unpack_from(">II", dir_bytes, pos + 8)
                        if 0 < t_length <= 2 * 1024 * 1024:
                            name_loc = (t_offset, t_length)
                        break
                if name_loc is None:
                    continue
                t_offset, t_length = name_loc
                handle.seek(t_offset)
                table = handle.read(t_length)
                parsed = _parse_name_table_bytes(table)
                if parsed["family"]:
                    out.append(parsed)
            return out
    except (OSError, struct.error, ValueError):
        return []


def _locate_font_file(raw_value: str) -> Path | None:
    text = str(raw_value or "").strip()
    if not text:
        return None
    candidate = Path(text)
    if candidate.is_absolute():
        return candidate if candidate.is_file() else None
    windir = Path(os.environ.get("WINDIR") or r"C:\Windows")
    sys_path = windir / "Fonts" / text
    if sys_path.is_file():
        return sys_path
    local_app = os.environ.get("LOCALAPPDATA") or ""
    if local_app:
        user_path = Path(local_app) / "Microsoft" / "Windows" / "Fonts" / text
        if user_path.is_file():
            return user_path
    return None


def _clean_registry_names(raw_name: str) -> list[str]:
    base = str(raw_name or "").split("(")[0].strip()
    if not base:
        return []
    parts = [part.strip() for part in base.split("&") if part.strip()]
    return parts or [base]


def _scan_windows_fonts() -> tuple[tuple[str, ...], dict[str, str]]:
    if os.name != "nt":
        return (), {}
    try:
        import winreg  # noqa: PLC0415
    except ImportError:
        return (), {}

    families_map: dict[str, str] = {}
    alias_map: dict[str, str] = {}
    hives = (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER)

    for hive in hives:
        try:
            key = winreg.OpenKey(hive, _REG_SUBKEY)
        except OSError:
            continue
        try:
            count = winreg.QueryInfoKey(key)[1]
            for index in range(count):
                try:
                    reg_name, reg_value, _kind = winreg.EnumValue(key, index)
                except OSError:
                    continue
                reg_parts = _clean_registry_names(str(reg_name))
                font_path = _locate_font_file(str(reg_value))
                parsed_entries = parse_font_file(font_path) if font_path is not None else []
                if parsed_entries:
                    for entry in parsed_entries:
                        fam = entry["family"]
                        families_map.setdefault(fam.lower(), fam)
                        alias_map.setdefault(fam.lower(), fam)
                        for alias in entry["aliases"]:
                            alias_map.setdefault(alias.lower(), fam)
                    # 注册表显示名（Full Name 等）映射到解析出的家族名
                    for idx, reg_part in enumerate(reg_parts):
                        target = (
                            parsed_entries[idx]["family"]
                            if idx < len(parsed_entries)
                            else parsed_entries[0]["family"]
                        )
                        alias_map.setdefault(reg_part.lower(), target)
                else:
                    for reg_part in reg_parts:
                        families_map.setdefault(reg_part.lower(), reg_part)
                        alias_map.setdefault(reg_part.lower(), reg_part)
        finally:
            winreg.CloseKey(key)

    sorted_families = tuple(sorted(families_map.values(), key=str.lower))
    return sorted_families, alias_map


@lru_cache(maxsize=1)
def _cached_font_index() -> tuple[tuple[str, ...], dict[str, str]]:
    return _scan_windows_fonts()


def clear_font_cache() -> None:
    """清除进程内字体扫描缓存（测试或安装新字体后可用）。"""
    _cached_font_index.cache_clear()


def list_font_families() -> list[str]:
    """返回本机可用字体家族名列表（已去重、按字母排序）。"""
    families, _aliases = _cached_font_index()
    return list(families)


def resolve_font_family(name: str) -> str:
    """把字体名或旧注册表 Full Name 归一为 libass 可命中的家族名；未命中原样返回。"""
    text = str(name or "").strip()
    if not text:
        return ""
    _families, aliases = _cached_font_index()
    return aliases.get(text.lower(), text)


def resolve_style_fonts(style: dict[str, Any] | None) -> dict[str, Any]:
    """返回浅拷贝后的样式配置，把 primary/secondary/rounded 里的字体名归一为家族名。"""
    if not isinstance(style, dict):
        return {}
    out = dict(style)
    for key in ("primary", "secondary", "rounded"):
        face = out.get(key)
        if isinstance(face, dict) and face.get("font"):
            resolved = resolve_font_family(str(face.get("font") or ""))
            if resolved != face.get("font"):
                out[key] = {**face, "font": resolved}
    if out.get("font"):
        resolved_top = resolve_font_family(str(out.get("font") or ""))
        if resolved_top != out.get("font"):
            out["font"] = resolved_top
    return out
