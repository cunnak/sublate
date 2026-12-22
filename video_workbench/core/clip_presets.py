"""切片共享导出规格预设（Sublate v3 · D5 / D8）。

权威定义 18 项跨视频导出规格字段、2 套只读内置预设，以及处理模式流水线
（task_modes）与切片台共用的一份解析器 resolve_clip_export_params。

单位约定（杜绝 100 倍换算坑）：
- 百分比字段：crop_x / bgm_volume 在预设与步骤参数里都是 0..100 数值，
  只有交给 service.clip_export_* / exporter 时才除以 100。
- 时长字段：hud_duration_sec 秒（0.5 步进），fade_ms 毫秒（50 步进）。

刻意不进预设的字段（留在单步 / 任务层）：
output_mode / scope / skip_exported / output_name / out_dir。
"""

from __future__ import annotations

import copy
import uuid
from pathlib import Path
from typing import Any

from video_workbench.app.errors import WBError

ASPECTS = ("16x9", "9x16")
VERTICAL_MODES = ("", "center", "follow", "blur")
EXPORT_MODES = ("precise", "fast")
SUBTITLE_MODES = ("none", "soft", "hard")
HUD_MODES = ("chapter_card", "card_and_badge")
HUD_STYLES = ("dark", "light", "minimal")
HUD_POSITIONS = ("top_left", "top_right")

_ASPECT_ALIASES = {
    "16:9": "16x9",
    "16x9": "16x9",
    "9:16": "9x16",
    "9x16": "9x16",
    "1x1": "16x9",
    "1:1": "16x9",
}

CLIP_EXPORT_PRESET_FIELDS: dict[str, dict[str, Any]] = {
    "aspect": {
        "kind": "select",
        "default": "16x9",
        "options": list(ASPECTS),
        "label": "画幅",
    },
    "vertical_mode": {
        "kind": "select",
        "default": "center",
        "options": list(VERTICAL_MODES),
        "label": "竖屏模式",
        "nullable": True,
    },
    "crop_x": {
        "kind": "range",
        "default": 50,
        "min": 0,
        "max": 100,
        "step": 1,
        "unit": "%",
        "label": "竖屏裁切横坐标",
    },
    "mode": {
        "kind": "select",
        "default": "precise",
        "options": list(EXPORT_MODES),
        "label": "导出模式",
    },
    "subtitle_mode": {
        "kind": "select",
        "default": "none",
        "options": list(SUBTITLE_MODES),
        "label": "字幕处理",
    },
    "style_id": {
        "kind": "text",
        "default": "",
        "label": "字幕样式",
        "nullable": True,
    },
    "strip_punctuation": {"kind": "bool", "default": False, "label": "去句末标点"},
    "hud_enabled": {"kind": "bool", "default": False, "label": "开场章节卡"},
    "hud_mode": {
        "kind": "select",
        "default": "chapter_card",
        "options": list(HUD_MODES),
        "label": "章节卡模式",
    },
    "hud_style": {
        "kind": "select",
        "default": "dark",
        "options": list(HUD_STYLES),
        "label": "章节卡样式",
    },
    "hud_position": {
        "kind": "select",
        "default": "top_left",
        "options": list(HUD_POSITIONS),
        "label": "章节卡位置",
    },
    "hud_duration_sec": {
        "kind": "number",
        "default": 4.0,
        "min": 3.0,
        "max": 10.0,
        "step": 0.5,
        "unit": "秒",
        "label": "章节卡时长",
    },
    "loudnorm": {"kind": "bool", "default": False, "label": "响度均衡"},
    "write_chapters": {"kind": "bool", "default": False, "label": "写入章节标记"},
    "bgm": {
        "kind": "file_audio",
        "default": "",
        "placeholder": "本地音频文件路径",
        "label": "背景音乐",
        "nullable": True,
    },
    "bgm_volume": {
        "kind": "range",
        "default": 25,
        "min": 0,
        "max": 100,
        "step": 1,
        "unit": "%",
        "label": "背景音乐音量",
    },
    "bgm_duck": {"kind": "bool", "default": True, "label": "人声闪避"},
    "fade_ms": {
        "kind": "number",
        "default": 200,
        "min": 0,
        "max": 3000,
        "step": 50,
        "unit": "ms",
        "label": "BGM 淡入淡出",
    },
}

CLIP_EXPORT_FIELDS: tuple[str, ...] = tuple(CLIP_EXPORT_PRESET_FIELDS)
CLIP_EXPORT_DEFAULTS: dict[str, Any] = {
    key: meta["default"] for key, meta in CLIP_EXPORT_PRESET_FIELDS.items()
}

BUILTIN_CLIP_EXPORT_PRESETS: list[dict[str, Any]] = [
    {
        "id": "cep_builtin_bili_longform",
        "name": "B站横屏录播精剪",
        "desc": "横屏 16:9 精确重编码，硬字幕 + 开场章节卡与常驻角标，响度均衡并写入章节标记。",
        "builtin": True,
        "config": {
            "aspect": "16x9",
            "vertical_mode": "center",
            "crop_x": 50,
            "mode": "precise",
            "subtitle_mode": "hard",
            "style_id": "",
            "strip_punctuation": False,
            "hud_enabled": True,
            "hud_mode": "card_and_badge",
            "hud_style": "dark",
            "hud_position": "top_left",
            "hud_duration_sec": 4.0,
            "loudnorm": True,
            "write_chapters": True,
            "bgm": "",
            "bgm_volume": 25,
            "bgm_duck": True,
            "fade_ms": 0,
        },
    },
    {
        "id": "cep_builtin_short_vertical",
        "name": "短视频 9:16 高光成片",
        "desc": "竖屏 9:16 主体跟随裁切，硬字幕去句末标点，响度均衡，适合高光短切片。",
        "builtin": True,
        "config": {
            "aspect": "9x16",
            "vertical_mode": "follow",
            "crop_x": 50,
            "mode": "precise",
            "subtitle_mode": "hard",
            "style_id": "",
            "strip_punctuation": True,
            "hud_enabled": False,
            "hud_mode": "chapter_card",
            "hud_style": "dark",
            "hud_position": "top_left",
            "hud_duration_sec": 4.0,
            "loudnorm": True,
            "write_chapters": False,
            "bgm": "",
            "bgm_volume": 25,
            "bgm_duck": True,
            "fade_ms": 200,
        },
    },
]

BUILTIN_CLIP_EXPORT_PRESET_IDS: frozenset[str] = frozenset(
    str(item["id"]) for item in BUILTIN_CLIP_EXPORT_PRESETS
)


def _as_bool(value: Any, default: bool) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return default
    if isinstance(value, str):
        raw = value.strip().lower()
        if raw in ("1", "true", "on", "yes"):
            return True
        if raw in ("0", "false", "off", "no"):
            return False
        return default
    return bool(value)


def _as_number(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            number = float(text)
        except ValueError:
            return None
    elif isinstance(value, (int, float)):
        number = float(value)
    else:
        return None
    if number != number:  # NaN
        return None
    return number


def _clean_int(number: float) -> int | float:
    return int(number) if float(number).is_integer() else float(number)


def _range_error(label: str, low: Any, high: Any) -> str:
    return f"{label} 必须在 {low}..{high} 之间"


def _coerce_field(key: str, value: Any, *, strict: bool = False) -> Any:
    """把单个字段值收敛到规范形态；strict 下非法值抛 VALIDATION。"""
    meta = CLIP_EXPORT_PRESET_FIELDS[key]
    default = meta["default"]
    kind = meta["kind"]
    label = str(meta["label"])

    if key == "aspect":
        text = str(value or "").strip().lower()
        if strict and text in ("1x1", "1:1"):
            raise WBError("VALIDATION", f"{label} 只能是 16x9 / 9x16（1x1 已下线）")
        mapped = _ASPECT_ALIASES.get(text, "")
        if mapped:
            return mapped
        if text == "" and not strict:
            return default
        if strict:
            raise WBError("VALIDATION", f"{label} 只能是 16x9 / 9x16")
        return default

    if kind == "select":
        allowed = meta["options"]
        if value is None:
            return default
        text = str(value).strip()
        if text in allowed:
            return text
        if strict:
            choices = " / ".join(x or "跟随设置" for x in allowed)
            raise WBError("VALIDATION", f"{label} 只能是 {choices}")
        return default

    if kind == "bool":
        return _as_bool(value, default)

    if key in ("style_id", "bgm"):
        if value is None:
            return ""
        return str(value).strip()

    if key in ("crop_x", "bgm_volume"):
        number = _as_number(value)
        if number is None:
            if value is None or (isinstance(value, str) and not value.strip()):
                return default
            if strict:
                raise WBError("VALIDATION", f"{label} 必须是数字")
            return default
        low, high = float(meta["min"]), float(meta["max"])
        if number < low or number > high:
            if strict:
                raise WBError("VALIDATION", _range_error(label, meta["min"], meta["max"]))
            number = min(high, max(low, number))
        return _clean_int(number)

    if key == "hud_duration_sec":
        number = _as_number(value)
        if number is None:
            if value is None or (isinstance(value, str) and not value.strip()):
                return default
            if strict:
                raise WBError("VALIDATION", f"{label} 必须是数字")
            return default
        low, high = float(meta["min"]), float(meta["max"])
        if number < low or number > high:
            if strict:
                raise WBError("VALIDATION", _range_error(label, meta["min"], meta["max"]))
            number = min(high, max(low, number))
        number = round(number * 2) / 2
        return float(min(high, max(low, number)))

    if key == "fade_ms":
        number = _as_number(value)
        if number is None:
            if value is None or (isinstance(value, str) and not value.strip()):
                return default
            if strict:
                raise WBError("VALIDATION", f"{label} 必须是数字")
            return default
        low, high = float(meta["min"]), float(meta["max"])
        if number < low or number > high:
            if strict:
                raise WBError("VALIDATION", _range_error(label, meta["min"], meta["max"]))
            number = min(high, max(low, number))
        rounded = int(round(number / 50.0) * 50)
        return int(min(int(high), max(int(low), rounded)))

    return value if value is not None else default


def normalize_preset_config(raw: Any, strict: bool = False) -> dict[str, Any]:
    """把任意来源的预设 config 洗成 18 项规范字段。

    strict=False（读老配置 / 兜底）：非法值回落默认，未知键忽略，永不抛错。
    strict=True（RPC 保存）：未知键与非法值直接抛 WBError("VALIDATION")。
    """
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        if strict:
            raise WBError("VALIDATION", "导出预设配置必须是对象")
        raw = {}
    if strict:
        unknown = sorted(key for key in raw if key not in CLIP_EXPORT_PRESET_FIELDS)
        if unknown:
            joined = ", ".join(unknown)
            raise WBError("VALIDATION", f"导出预设存在未知字段：{joined}")
    out: dict[str, Any] = {}
    for key in CLIP_EXPORT_FIELDS:
        if key in raw:
            out[key] = _coerce_field(key, raw[key], strict=strict)
        else:
            out[key] = CLIP_EXPORT_DEFAULTS[key]
    return out


def new_preset_id() -> str:
    return "cep_" + uuid.uuid4().hex[:10]


def validate_custom_presets(items: Any) -> list[dict[str, Any]]:
    """安全归一化 workbench.json 里的自定义预设（丢弃脏项，绝不抛错）。"""
    if not isinstance(items, (list, tuple)):
        return []
    out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    seen_names: set[str] = set()
    for item in items:
        if not isinstance(item, dict):
            continue
        preset_id = str(item.get("id") or "").strip()
        if not preset_id or preset_id in BUILTIN_CLIP_EXPORT_PRESET_IDS:
            continue
        if preset_id in seen_ids:
            continue
        name = str(item.get("name") or "").strip()[:40] or "未命名预设"
        if name in seen_names:
            continue
        config_raw = item.get("config")
        config = normalize_preset_config(config_raw if isinstance(config_raw, dict) else {})
        out.append(
            {
                "id": preset_id,
                "name": name,
                "desc": str(item.get("desc") or "").strip(),
                "builtin": False,
                "config": config,
            }
        )
        seen_ids.add(preset_id)
        seen_names.add(name)
    return out


def check_custom_presets(items: Any) -> None:
    """严格校验自定义预设列表（save / apply 的门）；非法抛 WBError("VALIDATION")。"""
    if items is None:
        return
    if not isinstance(items, (list, tuple)):
        raise WBError("VALIDATION", "clip.export_presets 必须是数组")
    seen_ids: set[str] = set()
    seen_names: set[str] = set()
    for index, item in enumerate(items):
        if not isinstance(item, dict):
            raise WBError("VALIDATION", f"clip.export_presets[{index}] 必须是对象")
        preset_id = str(item.get("id") or "").strip()
        if not preset_id:
            raise WBError("VALIDATION", f"clip.export_presets[{index}] 缺少 id")
        if preset_id in BUILTIN_CLIP_EXPORT_PRESET_IDS:
            raise WBError("VALIDATION", f"内置导出预设「{preset_id}」只读，不能覆盖")
        if preset_id in seen_ids:
            raise WBError("VALIDATION", f"导出预设 id 重复：{preset_id}")
        name = str(item.get("name") or "").strip()
        if not name:
            raise WBError("VALIDATION", f"导出预设「{preset_id}」缺少名称")
        if len(name) > 40:
            raise WBError("VALIDATION", f"导出预设名称最多 40 个字符：{name}")
        if name in seen_names:
            raise WBError("VALIDATION", f"导出预设名称重复：{name}")
        normalize_preset_config(item.get("config"), strict=True)
        seen_ids.add(preset_id)
        seen_names.add(name)


def all_presets(custom_presets: Any = None) -> list[dict[str, Any]]:
    """内置（只读，排前面）+ 自定义预设。返回深拷贝，调用方改不坏常量。"""
    out = [copy.deepcopy(item) for item in BUILTIN_CLIP_EXPORT_PRESETS]
    used_ids = {str(item["id"]) for item in out}
    used_names = {str(item["name"]) for item in out}
    for item in validate_custom_presets(custom_presets):
        if item["id"] in used_ids or item["name"] in used_names:
            continue
        out.append(item)
        used_ids.add(item["id"])
        used_names.add(item["name"])
    return out


def resolve_clip_export_params(
    step_params: Any,
    presets: Any,
    clip_cfg: Any,
    *,
    valid_style_ids: Any = None,
    check_bgm_exists: bool = True,
) -> tuple[dict[str, Any], list[str]]:
    """把步骤参数 / 预设 / 配置基线解析成 18 项生效值。

    优先级：默认基线（空 vertical_mode 取 clip_cfg） < 命中的 export_preset_id
    预设 config < 步骤显式覆写（preset_overrides 与直接参数键）。
    """
    params = dict(step_params) if isinstance(step_params, dict) else {}
    notes: list[str] = []
    resolved: dict[str, Any] = dict(CLIP_EXPORT_DEFAULTS)

    cfg_vertical = str(getattr(clip_cfg, "vertical_mode", "") or "").strip()
    if cfg_vertical and cfg_vertical in VERTICAL_MODES:
        resolved["vertical_mode"] = cfg_vertical
    cfg_volume = getattr(clip_cfg, "bgm_volume", None)
    volume_number = _as_number(cfg_volume)
    if volume_number is not None and 0.0 <= volume_number <= 1.0:
        resolved["bgm_volume"] = int(round(volume_number * 100))
    cfg_duck = getattr(clip_cfg, "bgm_duck", None)
    if isinstance(cfg_duck, bool):
        resolved["bgm_duck"] = cfg_duck

    preset_id = str(params.get("export_preset_id") or "").strip()
    if preset_id:
        hit = None
        for item in presets or []:
            if isinstance(item, dict) and str(item.get("id") or "") == preset_id:
                hit = item
                break
        if hit is not None:
            raw_cfg = hit.get("config") if isinstance(hit.get("config"), dict) else {}
            hit_name = str(hit.get("name") or preset_id)
            if str((raw_cfg or {}).get("aspect") or "").strip().lower() in ("1x1", "1:1"):
                notes.append(f"导出预设「{hit_name}」的 1x1 画幅已下线，已回落 16x9")
            resolved.update(normalize_preset_config(raw_cfg, strict=False))
        else:
            notes.append(f"找不到导出预设（{preset_id}），已按步骤自有参数执行")

    overrides: dict[str, Any] = {}
    raw_over = params.get("preset_overrides")
    if isinstance(raw_over, dict):
        overrides.update(raw_over)
    for key in CLIP_EXPORT_FIELDS:
        if key in params and params[key] is not None:
            overrides[key] = params[key]
    for key, value in overrides.items():
        if key not in CLIP_EXPORT_PRESET_FIELDS:
            continue
        if key == "aspect" and str(value or "").strip().lower() in ("1x1", "1:1"):
            notes.append("1x1 画幅已下线，已回落 16x9")
        resolved[key] = _coerce_field(key, value, strict=False)

    if not str(resolved.get("vertical_mode") or "").strip():
        resolved["vertical_mode"] = (
            cfg_vertical if cfg_vertical and cfg_vertical in VERTICAL_MODES else "center"
        )

    style_id = str(resolved.get("style_id") or "").strip()
    resolved["style_id"] = style_id
    if (
        resolved.get("subtitle_mode") == "hard"
        and style_id
        and valid_style_ids is not None
        and style_id not in {str(x) for x in valid_style_ids}
    ):
        resolved["style_id"] = ""
        notes.append(f"字幕样式「{style_id}」已不存在，已回落默认样式")

    bgm = str(resolved.get("bgm") or "").strip()
    resolved["bgm"] = bgm
    if check_bgm_exists and bgm and not Path(bgm).expanduser().is_file():
        raise WBError("NOT_FOUND", f"找不到 BGM 音频文件：{bgm}", bgm)

    if (
        resolved.get("hud_enabled")
        or resolved.get("loudnorm")
        or resolved.get("write_chapters")
        or resolved.get("subtitle_mode") == "hard"
        or resolved.get("aspect") == "9x16"
        or bool(bgm)
    ):
        resolved["mode"] = "precise"

    final = {key: resolved[key] for key in CLIP_EXPORT_FIELDS}
    return final, notes
