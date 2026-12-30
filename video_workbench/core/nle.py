"""剪辑工程导出：剪映草稿 / 达芬奇 OTIO / 降级包（P6-04）。

三个通道输出的是**给别的软件用的工程文件**，不是成片，所以这里只做三件事：

1. **剪映草稿**：`draft_content.json` + `draft_meta_info.json` 两个文件放进一个文件夹，
   剪映打开草稿箱就能看到。骨架来自 `resources/export_templates/jianying/`——
   那不是凭空写的结构，是从本机剪映（5.9.0 / draft version 360000）真实存下来的草稿里
   剥掉素材内容后留下的壳。字段名、`check_flag`、`clip`、`hdr_settings` 这些看着没用的
   值都是剪映自己写的，改了可能就打不开，**不要"顺手精简"**。
2. **达芬奇 OTIO**：`.otio` 是 OpenTimelineIO 的 JSON，达芬奇"文件 → 导入 → 时间线"认它。
   只写一条视频轨 + Clip，`media_reference` 指向源文件的 `file://` URL（**不拷贝素材**）。
3. **降级包**：一个文件夹，装成片/字幕/封面/文案 + 一份 `导入说明.txt`。这是"剪映版本不认
   草稿、又不想装 OTIO 插件"时的兜底：人按说明手动拖进去就行。

**字幕样式不跟随**（方案书 Phase 6 明写）：我们的 ASS 样式（字号/描边/圆角条）是
`subtitles.format_ass` 的产物，剪映和达芬奇各有一套自己的文字样式系统，没有无损映射。
所以草稿里的字幕只用中性样式（白字、默认字号），并在结果与说明里明确写一句
"字幕样式不跟随，进软件里再调"。不做"看起来很像但细节全错"的伪映射。

规格来源：方案书 §附录 B 三通道、任务清单 P6-04。
"""

from __future__ import annotations

import copy
import json
import math
import os
import re
import shutil
import uuid
import xml.etree.ElementTree as ET
from fractions import Fraction
from pathlib import Path
from typing import Any, Iterable, Sequence

from ..app.errors import WBError
from ..infra.files import atomic_write_text, ensure_free_space, sanitize_name, unique_path
from .nle_xml import _premiere_rate  # noqa: F401

# ---------------------------------------------------------------- 常量

#: 默认交付通道（Phase 1 起专业 NLE 主推 FCPXML）
DEFAULT_CHANNEL = "fcpxml"

#: 交付通道（展示顺位：推荐 → 兜底 → 旧版）
CHANNELS = ("fcpxml", "otio", "premiere_xml", "bundle", "jianying")
CHANNEL_LABELS = {
    "fcpxml": "FCPXML 工程",
    "otio": "达芬奇 OTIO",
    "premiere_xml": "Premiere XML",
    "bundle": "通用降级包",
    "jianying": "剪映草稿",
}

#: 每个通道的能力真值表。service.nle_info() 直接取这里，别在别处再抄一份。
CHANNEL_CAPABILITIES: dict[str, dict[str, Any]] = {
    "fcpxml": {
        "tier": "recommended",
        "compat_status": "verified",
        "compat_code": "",
        "capabilities": {
            "timeline": True,
            "subtitle_track": False,
            "multi_clip": True,
            "copy_media": False,
        },
    },
    "otio": {
        "tier": "recommended",
        "compat_status": "verified",
        "compat_code": "",
        "capabilities": {
            "timeline": True,
            "subtitle_track": False,
            "multi_clip": True,
            "copy_media": False,
        },
    },
    "premiere_xml": {
        "tier": "recommended",
        "compat_status": "verified",
        "compat_code": "",
        "capabilities": {
            "timeline": True,
            "subtitle_track": False,
            "multi_clip": True,
            "copy_media": False,
        },
    },
    "bundle": {
        "tier": "fallback",
        "compat_status": "verified",
        "compat_code": "",
        "capabilities": {
            "timeline": False,
            "subtitle_track": False,
            "multi_clip": False,
            "copy_media": True,
        },
    },
    "jianying": {
        "tier": "legacy",
        "compat_status": "version_limited",
        "compat_code": "nle.jianying.v5_limit",
        "capabilities": {
            "timeline": True,
            "subtitle_track": True,
            "multi_clip": False,
            "copy_media": False,
        },
    },
}

TEMPLATE_DIR = Path(__file__).resolve().parent.parent / "resources" / "export_templates"
JIANYING_TEMPLATE_DIR = TEMPLATE_DIR / "jianying"
DRAFT_CONTENT_TEMPLATE = "draft_content.json"
DRAFT_META_TEMPLATE = "draft_meta_info.json"

#: 剪映草稿里的中性文字样式（size 是剪映自己的字号刻度，5 ≈ 默认）
TEXT_SIZE = 5
#: OTIO 默认帧率（达芬奇会按工程帧率重算，写 30 是它能读的常见值）
OTIO_RATE = 30

BUNDLE_NOTE = "导入说明.txt"
BUNDLE_COPY = "文案.txt"
BUNDLE_SUBTITLE = "字幕.srt"

#: 剪映草稿箱候选路径（不同版本/改名后位置会变，全部试一遍）
_JIANYING_ROOTS = (
    "JianyingPro/User Data/Projects/com.lveditor.draft",
    "JianyingPro/User Data/Projects/com.lveditor.draft.local",
    "CapCut/User Data/Projects/com.lveditor.draft",
    "CapCut/User Data/Projects/com.lveditor.draft.local",
)


# ---------------------------------------------------------------- 小工具


def us(ms: int | float) -> int:
    """毫秒 → 微秒。剪映草稿里的时间**全是微秒**，混了毫秒会缩成 0.001 倍。"""
    return int(round(float(ms) * 1000))


def new_id() -> str:
    """剪映的 id 是 32 位小写 hex，不带连字符。"""
    return uuid.uuid4().hex


def draft_uid() -> str:
    """`draft_meta_info.json` 的 `draft_id` 是大写带连字符的 GUID。"""
    return str(uuid.uuid4()).upper()


def check_channel(channel: str) -> str:
    value = str(channel or "").strip().lower()
    if value not in CHANNELS:
        raise WBError("VALIDATION", f"交付通道只能是 {' / '.join(CHANNELS)}")
    return value


def round_half_up(value: float) -> int:
    """四舍五入（0.5 向上）；不用 Python 内建 round 的银行家舍入。"""
    return int(math.floor(float(value) + 0.5))


def rational_fps(fps: float | int | str) -> tuple[int, int, bool]:
    """帧率 → (分子, 分母, 是否 NTSC 分数帧率)。

    NTSC 的 23.976 / 29.97 / 59.94 必须映射到精确的 1001 分母，否则长视频会
    以每 1000 秒约 1 帧的速率漂移；其余合理浮点用 limit_denominator(1001)。
    """
    try:
        if isinstance(fps, str):
            text = fps.strip()
            if not text:
                raise ValueError
            value = float(text)
        else:
            value = float(fps)
    except (TypeError, ValueError):
        raise WBError("VALIDATION", "帧率必须是大于 0 的有限数值") from None
    if not math.isfinite(value) or value <= 0:
        raise WBError("VALIDATION", "帧率必须是大于 0 的有限数值")

    if math.isclose(value, 23.976, rel_tol=0.0, abs_tol=0.001):
        return 24000, 1001, True
    if math.isclose(value, 29.97, rel_tol=0.0, abs_tol=0.001):
        return 30000, 1001, True
    if math.isclose(value, 59.94, rel_tol=0.0, abs_tol=0.001):
        return 60000, 1001, True

    integral = int(round_half_up(value))
    if abs(value - integral) < 1e-9 and integral > 0:
        return integral, 1, False

    fraction = Fraction(str(value)).limit_denominator(1001)
    return fraction.numerator, fraction.denominator, fraction.denominator != 1


def media_file_uri(path: str | Path, *, style: str = "rfc8089") -> str:
    """源文件路径 → file:// URI；只引用，不拷贝、不读取内容。"""
    if style not in ("rfc8089", "premiere"):
        raise WBError("VALIDATION", "URI 风格只能是 rfc8089 / premiere")
    uri = Path(os.path.abspath(str(path))).as_uri()
    if style == "premiere" and uri.startswith("file:///"):
        uri = "file://localhost/" + uri[len("file:///") :]
    return uri


def align_frames(
    start_ms: int, end_ms: int, *, fps: float | int | str = 30.0
) -> tuple[int, int, int]:
    """毫秒区间 → (起帧, 止帧, 时长帧)；全部整数帧，避免浮点累计漂移。"""
    start = int(start_ms)
    end = int(end_ms)
    if start < 0:
        raise WBError("VALIDATION", "片段开始时间不能为负数")
    if end <= start:
        raise WBError("VALIDATION", "片段结束时间必须大于开始时间")
    num, den, _ = rational_fps(fps)
    start_frame = round_half_up(start * num / (1000 * den))
    end_frame = round_half_up(end * num / (1000 * den))
    return start_frame, end_frame, max(1, end_frame - start_frame)


def frames_to_rational(frames: int, num: int, den: int) -> str:
    """帧数 → FCPXML 的既约分数时间，如 29.97 的 1 帧 → 1001/30000s。"""
    count = int(frames)
    if count < 0:
        raise WBError("VALIDATION", "帧数不能为负数")
    if int(num) <= 0 or int(den) <= 0:
        raise WBError("VALIDATION", "帧率分子分母必须大于 0")
    value = Fraction(count * int(den), int(num))
    return f"{value.numerator}/{value.denominator}s"


def load_template(name: str, *, template_dir: Path | None = None) -> dict[str, Any]:
    """读骨架 JSON。缺文件是安装问题，直接说清楚少了哪个。"""
    base = Path(template_dir or JIANYING_TEMPLATE_DIR)
    path = base / name
    if not path.is_file():
        raise WBError("DEPENDENCY_MISSING", "缺少草稿模板文件", str(path))
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise WBError("PROCESS_FAILED", "草稿模板读不出来", f"{path}: {exc}") from exc
    if not isinstance(data, dict):
        raise WBError("PROCESS_FAILED", "草稿模板格式不对", str(path))
    return data


_VERSION_DIR_RE = re.compile(r"^\d+(?:\.\d+)*$")


def _semver_key(name: str) -> tuple[int, ...] | None:
    """版本目录名 → 可比较的数值元组；不是纯数字点分目录就返回 None。"""
    if not _VERSION_DIR_RE.match(name):
        return None
    return tuple(int(part) for part in name.split("."))


def _read_app_version(app_home: Path) -> str:
    """只读枚举 <App>/Apps 下的语义版本目录，取最高版本；读不到返回空串。"""
    apps = app_home / "Apps"
    try:
        if not apps.is_dir():
            return ""
        best_name = ""
        best_key: tuple[int, ...] | None = None
        for child in apps.iterdir():
            key = _semver_key(child.name)
            if key is None or not child.is_dir():
                continue
            if best_key is None or key > best_key:
                best_key = key
                best_name = child.name
        return best_name
    except OSError:
        return ""


def _find_jianying_entry(home: str | Path | None = None) -> tuple[Path, str] | None:
    """按 _JIANYING_ROOTS 声明顺序找草稿箱，返回 (草稿箱路径, edition)。"""
    base = Path(home) if home is not None else Path(os.environ.get("LOCALAPPDATA") or Path.home())
    for rel in _JIANYING_ROOTS:
        path = base / Path(rel)
        if path.is_dir():
            prefix = Path(rel).parts[0]
            edition = "capcut" if prefix.lower() == "capcut" else "jianying"
            return path, edition
    return None


def find_jianying_root(home: str | Path | None = None) -> Path | None:
    """找剪映的草稿箱目录；找不到返回 None（不是错误，装没装都可能）。"""
    entry = _find_jianying_entry(home)
    return entry[0] if entry else None


#: 达芬奇安装/用户目录的候选（只要有一个存在就当装了）
_RESOLVE_ROOTS = (
    "Blackmagic Design/DaVinci Resolve",
    "DaVinci Resolve Welcome",
)


def find_resolve_root(home: str | Path | None = None) -> Path | None:
    """找达芬奇的痕迹（用户目录或安装目录）。只用来在界面上给一句"检测到了"。

    显式传 `home` 时只看这个前缀（测试要能造"没装"的场景）；
    不传才去翻 Program Files——那是本机真实探测。
    """
    explicit = home is not None
    local = Path(home) if explicit else Path(os.environ.get("LOCALAPPDATA") or Path.home())
    for rel in _RESOLVE_ROOTS:
        path = local / Path(rel)
        if path.exists():
            return path
    if explicit:
        return None
    for base in (
        Path(os.environ.get("PROGRAMFILES") or "C:/Program Files"),
        Path(os.environ.get("PROGRAMFILES(X86)") or "C:/Program Files (x86)"),
    ):
        path = base / Path("Blackmagic Design")
        if path.is_dir():
            return path
    return None


#: Premiere Pro 安装/用户目录的候选（按顺序取首个存在）
_PREMIERE_ROOTS = (
    "Adobe/Premiere Pro",
    "Adobe/Adobe Premiere Pro",
)


def find_premiere_root(home: str | Path | None = None) -> Path | None:
    """找 Premiere Pro 的安装/用户目录；找不到返回 None，只读探测。"""
    explicit = home is not None
    base = Path(home) if explicit else Path(os.environ.get("LOCALAPPDATA") or Path.home())
    for rel in _PREMIERE_ROOTS:
        path = base / Path(rel)
        if path.exists():
            return path
    if explicit:
        return None
    for env_name, fallback in (
        ("PROGRAMFILES", "C:/Program Files"),
        ("PROGRAMFILES(X86)", "C:/Program Files (x86)"),
    ):
        adobe = Path(os.environ.get(env_name) or fallback) / "Adobe"
        try:
            if not adobe.is_dir():
                continue
            for path in sorted(adobe.glob("Adobe Premiere Pro*")):
                if path.exists():
                    return path
        except OSError:
            continue
    return None


def detect_apps(home: str | Path | None = None) -> dict[str, Any]:
    """本机装了哪些能接工程文件的软件（只读探测，不启动它们）。"""
    base = Path(home) if home is not None else Path(os.environ.get("LOCALAPPDATA") or Path.home())
    entry = _find_jianying_entry(home)
    if entry:
        draft_root, edition = entry
        app_name = "JianyingPro" if edition == "jianying" else "CapCut"
        jianying = {
            "found": True,
            "root": str(draft_root),
            "edition": edition,
            "version": _read_app_version(base / app_name),
        }
    else:
        jianying = {"found": False, "root": "", "edition": "", "version": ""}
    resolve = find_resolve_root(home)
    premiere = find_premiere_root(home)
    return {
        "jianying": jianying,
        "resolve": {"found": bool(resolve), "root": str(resolve or "")},
        "premiere": {"found": bool(premiere), "root": str(premiere or "")},
    }


def safe_draft_name(text: object, fallback: str = "VideoWorkbench") -> str:
    """剪映用文件夹名当草稿名，所以名字得能当文件夹名。"""
    raw = str(text or "").strip()
    if not raw:
        # 空名字不能交给 sanitize_name：它会回 "untitled"，那就不该出现在草稿箱里
        return fallback
    return sanitize_name(raw, max_len=60) or fallback


# ---------------------------------------------------------------- 剪映草稿


def _text_content(text: str) -> str:
    """剪映的文字素材把富文本塞进 `content` 这个**字符串**里（是 JSON 的 JSON）。"""
    body = {
        "text": text,
        "styles": [
            {
                "range": [0, len(text)],
                "size": TEXT_SIZE,
                "bold": False,
                "italic": False,
                "underline": False,
                "strokes": [],
                "fill": {
                    "alpha": 1.0,
                    "content": {
                        "render_type": "solid",
                        "solid": {"alpha": 1.0, "color": [1.0, 1.0, 1.0]},
                    },
                },
            }
        ],
    }
    return json.dumps(body, ensure_ascii=False)


def _video_material(
    *, path: str, name: str, width: int, height: int, duration_ms: int
) -> dict[str, Any]:
    material_id = new_id()
    return {
        "audio_fade": None,
        "category_id": "",
        "category_name": "local",
        "check_flag": 63487,
        "crop": {
            "upper_left_x": 0.0,
            "upper_left_y": 0.0,
            "upper_right_x": 1.0,
            "upper_right_y": 0.0,
            "lower_left_x": 0.0,
            "lower_left_y": 1.0,
            "lower_right_x": 1.0,
            "lower_right_y": 1.0,
        },
        "crop_ratio": "free",
        "crop_scale": 1.0,
        "duration": us(duration_ms),
        "height": int(height),
        "id": material_id,
        "local_material_id": "",
        "material_id": material_id,
        "material_name": Path(path).name,
        "media_path": "",
        "path": str(path),
        "type": "video",
        "width": int(width),
    }


def _video_segment(
    *,
    material_id: str,
    source_start_ms: int,
    span_ms: int,
    extra_refs: list[str],
    target_start_ms: int = 0,
) -> dict[str, Any]:
    return {
        "enable_adjust": True,
        "enable_color_correct_adjust": False,
        "enable_color_curves": True,
        "enable_color_match_adjust": False,
        "enable_color_wheels": True,
        "enable_lut": True,
        "enable_smart_color_adjust": False,
        "last_nonzero_volume": 1.0,
        "reverse": False,
        "track_attribute": 0,
        "track_render_index": 0,
        "visible": True,
        "id": new_id(),
        "material_id": material_id,
        "target_timerange": {"start": us(target_start_ms), "duration": us(span_ms)},
        "common_keyframes": [],
        "keyframe_refs": [],
        "source_timerange": {"start": us(source_start_ms), "duration": us(span_ms)},
        "speed": 1.0,
        "volume": 1.0,
        "extra_material_refs": extra_refs,
        "is_tone_modify": False,
        "clip": {
            "alpha": 1.0,
            "flip": {"horizontal": False, "vertical": False},
            "rotation": 0.0,
            "scale": {"x": 1.0, "y": 1.0},
            "transform": {"x": 0.0, "y": 0.0},
        },
        "uniform_scale": {"on": True, "value": 1.0},
        "hdr_settings": {"intensity": 1.0, "mode": 1, "nits": 1000},
        "render_index": 0,
    }


def _text_segment(
    *, material_id: str, start_ms: int, span_ms: int, track_render_index: int
) -> dict[str, Any]:
    return {
        "enable_adjust": True,
        "enable_color_correct_adjust": False,
        "enable_color_curves": True,
        "enable_color_match_adjust": False,
        "enable_color_wheels": True,
        "enable_lut": True,
        "enable_smart_color_adjust": False,
        "last_nonzero_volume": 1.0,
        "reverse": False,
        "track_attribute": 0,
        "track_render_index": track_render_index,
        "visible": True,
        "id": new_id(),
        "material_id": material_id,
        "target_timerange": {"start": us(start_ms), "duration": us(span_ms)},
        "common_keyframes": [],
        "keyframe_refs": [],
        "source_timerange": {"start": 0, "duration": us(span_ms)},
        "speed": 1.0,
        "volume": 1.0,
        "extra_material_refs": [],
        "is_tone_modify": False,
        "clip": {
            "alpha": 1.0,
            "flip": {"horizontal": False, "vertical": False},
            "rotation": 0.0,
            "scale": {"x": 1.0, "y": 1.0},
            "transform": {"x": 0.0, "y": 0.0},
        },
        "uniform_scale": {"on": True, "value": 1.0},
        "hdr_settings": {"intensity": 1.0, "mode": 1, "nits": 1000},
        "render_index": 0,
    }


def jianying_document(
    template: dict[str, Any],
    *,
    name: str,
    video_path: str,
    source_duration_ms: int,
    width: int,
    height: int,
    start_ms: int = 0,
    end_ms: int = 0,
    fps: float = 30.0,
    subtitles: Iterable[dict[str, Any]] | None = None,
    bgm_path: str = "",
    clips: Sequence[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """按骨架拼出一份剪映草稿（`draft_content.json` 的内容）。

    只做这一段切片：素材指向源文件、`source_timerange` 卡在 `start_ms`，
    所以打开就是已经剪好的那一段，不用再自己掐头去尾。
    """
    clip_rows = (
        _export_clips(list(clips))
        if clips
        else [{"name": "", "start_ms": int(start_ms), "end_ms": int(end_ms)}]
    )
    total_span = sum(max(1, row["end_ms"] - row["start_ms"]) for row in clip_rows)
    doc = copy.deepcopy(template)
    doc["id"] = draft_uid()
    doc["name"] = str(name)
    doc["fps"] = float(fps or 30.0)
    doc["duration"] = us(total_span)
    doc["canvas_config"] = {
        "width": int(width or 1920),
        "height": int(height or 1080),
        "ratio": "original",
    }

    materials = doc.setdefault("materials", {})
    speed_id = new_id()
    materials["speeds"] = [
        {"curve_speed": None, "id": speed_id, "mode": 0, "speed": 1.0, "type": "speed"}
    ]
    video = _video_material(
        path=str(video_path),
        name=Path(str(video_path)).name,
        width=width,
        height=height,
        duration_ms=max(int(source_duration_ms), total_span),
    )
    materials["videos"] = [video]
    video_segments: list[dict[str, Any]] = []
    target_start = 0
    for row in clip_rows:
        span = max(1, row["end_ms"] - row["start_ms"])
        video_segments.append(
            _video_segment(
                material_id=video["id"],
                source_start_ms=int(row["start_ms"]),
                span_ms=span,
                extra_refs=[speed_id],
                target_start_ms=target_start,
            )
        )
        target_start += span
    doc["tracks"] = [
        {
            "attribute": 0,
            "flag": 0,
            "id": new_id(),
            "is_default_name": True,
            "name": "",
            "segments": video_segments,
            "type": "video",
        }
    ]

    if bgm_path:
        audio_id = new_id()
        materials["audios"] = [
            {
                "app_id": 0,
                "category_id": "",
                "category_name": "local",
                "check_flag": 1,
                "duration": us(total_span),
                "id": audio_id,
                "local_material_id": "",
                "music_id": "",
                "name": Path(str(bgm_path)).name,
                "path": str(bgm_path),
                "request_id": "",
                "resource_id": "",
                "source_platform": 0,
                "team_id": "",
                "type": "extract_music",
                "wave_points": [],
            }
        ]
        doc["tracks"].append(
            {
                "attribute": 0,
                "flag": 0,
                "id": new_id(),
                "is_default_name": True,
                "name": "",
                "segments": [
                    _text_segment(
                        material_id=audio_id,
                        start_ms=0,
                        span_ms=total_span,
                        track_render_index=0,
                    )
                ],
                "type": "audio",
            }
        )

    raw_subs = [s for s in (subtitles or []) if str(s.get("text") or "").strip()]
    if clips:
        subtitle_rows = remap_subtitles_for_clips(raw_subs, clip_rows)
    else:
        subtitle_rows = []
        first_start = int(clip_rows[0]["start_ms"])
        first_span = max(1, clip_rows[0]["end_ms"] - first_start)
        for row in raw_subs:
            start = max(0, int(row.get("start_ms") or 0) - first_start)
            end = min(first_span, int(row.get("end_ms") or 0) - first_start)
            if end - start < 100:
                continue
            item = dict(row)
            item["start_ms"] = start
            item["end_ms"] = end
            subtitle_rows.append(item)
    if subtitle_rows:
        texts: list[dict[str, Any]] = []
        segments: list[dict[str, Any]] = []
        for row in subtitle_rows:
            body = str(row.get("text") or "").strip()
            start = max(0, int(row.get("start_ms") or 0))
            end = max(start + 1, int(row.get("end_ms") or 0))
            if end - start < 100:
                continue
            material_id = new_id()
            texts.append(
                {
                    "id": material_id,
                    "content": _text_content(body),
                    "typesetting": 0,
                    "alignment": 1,
                    "letter_spacing": 0.0,
                    "line_spacing": 0.02,
                    "line_feed": 1,
                    "line_max_width": 0.82,
                    "force_apply_line_max_width": False,
                    "check_flag": 7,
                    "type": "subtitle",
                    "global_alpha": 1.0,
                }
            )
            segments.append(
                _text_segment(
                    material_id=material_id,
                    start_ms=start,
                    span_ms=end - start,
                    track_render_index=1,
                )
            )
        if segments:
            materials["texts"] = texts
            doc["tracks"].append(
                {
                    "attribute": 0,
                    "flag": 0,
                    "id": new_id(),
                    "is_default_name": True,
                    "name": "",
                    "segments": segments,
                    "type": "text",
                }
            )
    return doc


def jianying_meta(
    template: dict[str, Any],
    *,
    name: str,
    folder: Path,
    created_ms: int = 0,
) -> dict[str, Any]:
    """`draft_meta_info.json`：剪映靠 `draft_fold_path` 记住草稿在哪。"""
    doc = copy.deepcopy(template)
    text = str(folder).replace("\\", "/")
    doc["draft_name"] = str(name)
    doc["draft_fold_path"] = text
    doc["draft_root_path"] = str(Path(text).parent).replace("\\", "/")
    doc["draft_id"] = draft_uid()
    doc["draft_cover"] = "draft_cover.jpg"
    stamp = int(created_ms or 0) // 1000 if created_ms else 0
    if stamp:
        doc["tm_draft_create"] = stamp
        doc["tm_draft_modified"] = stamp
    return doc


def write_jianying(
    folder: Path,
    content: dict[str, Any],
    meta: dict[str, Any],
) -> dict[str, Any]:
    """落两个文件。剪映认的是**文件夹名**，文件夹名和 `draft_name` 得一致。

    S-17：先在同级临时目录写全两个文件，全部成功后再整体切换；失败只清理
    临时目录，不触碰既有草稿文件。
    """
    folder = Path(folder)
    parent = folder.parent
    parent.mkdir(parents=True, exist_ok=True)
    if folder.exists():
        raise WBError("CONFLICT", f"目标草稿目录已存在，拒绝覆盖：{folder.name}")
    temp = parent / f".{folder.name}.{uuid.uuid4().hex}.tmp"
    temp.mkdir(parents=True, exist_ok=True)
    content_path = temp / DRAFT_CONTENT_TEMPLATE
    meta_path = temp / DRAFT_META_TEMPLATE
    try:
        content_path.write_text(
            json.dumps(content, ensure_ascii=False, separators=(",", ":")), encoding="utf-8"
        )
        meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(temp, folder)
    except BaseException:
        shutil.rmtree(temp, ignore_errors=True)
        raise
    final_content = folder / DRAFT_CONTENT_TEMPLATE
    final_meta = folder / DRAFT_META_TEMPLATE
    return {
        "dir": str(folder),
        "files": [str(final_content), str(final_meta)],
        "bytes": final_content.stat().st_size + final_meta.stat().st_size,
    }


# ---------------------------------------------------------------- FCPXML / Premiere XMEML


def _export_clips(clips: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """校验并归一化导出片段列表；空列表不算合法工程。"""
    if not clips:
        raise WBError("VALIDATION", "至少需要一个片段")
    rows: list[dict[str, Any]] = []
    for item in clips:
        try:
            start = int(item.get("start_ms"))
            end = int(item.get("end_ms"))
        except (TypeError, ValueError):
            raise WBError("VALIDATION", "片段区间必须是毫秒整数") from None
        if start < 0:
            raise WBError("VALIDATION", "片段开始时间不能为负数")
        if end <= start:
            raise WBError("VALIDATION", "片段结束时间必须大于开始时间")
        rows.append({"name": str(item.get("name") or ""), "start_ms": start, "end_ms": end})
    return rows


def _check_dimensions(width: int, height: int, source_duration_ms: int) -> tuple[int, int, int]:
    width = int(width)
    height = int(height)
    source_duration_ms = int(source_duration_ms)
    if width <= 0 or height <= 0:
        raise WBError("VALIDATION", "画布宽高必须大于 0")
    if source_duration_ms < 0:
        raise WBError("VALIDATION", "源视频时长不能为负数")
    return width, height, source_duration_ms


def _frame_segments(
    rows: list[dict[str, Any]], fps: float | int | str
) -> tuple[list[dict[str, Any]], int, int]:
    """把毫秒片段换算成整数帧时间线，返回 (段列表, 时间线总帧数, 最大源出帧)。"""
    segments: list[dict[str, Any]] = []
    offset = 0
    max_end = 0
    for row in rows:
        start_frame, end_frame, duration_frames = align_frames(
            row["start_ms"], row["end_ms"], fps=fps
        )
        segments.append(
            {
                "name": row["name"],
                "start_ms": row["start_ms"],
                "end_ms": row["end_ms"],
                "offset": offset,
                "start_frame": start_frame,
                "end_frame": end_frame,
                "duration_frames": duration_frames,
            }
        )
        offset += duration_frames
        max_end = max(max_end, end_frame)
    return segments, offset, max_end


def fcpxml_document(
    *,
    name: str,
    video_path: str,
    clips: list[dict[str, Any]],
    width: int = 1920,
    height: int = 1080,
    fps: float | int | str = 30.0,
    source_duration_ms: int = 0,
    has_audio: bool = True,
) -> str:
    """生成 FCPXML v1.10 工程文本（纯内存，不落盘、不拷贝素材）。"""
    rows = _export_clips(clips)
    width, height, source_duration_ms = _check_dimensions(width, height, source_duration_ms)
    num, den, is_ntsc = rational_fps(fps)
    segments, timeline_frames, max_end = _frame_segments(rows, fps)
    source_frames = round_half_up(source_duration_ms * num / (1000 * den))
    total_frames = max(source_frames, max_end)

    root = ET.Element("fcpxml", {"version": "1.10"})
    resources = ET.SubElement(root, "resources")
    ET.SubElement(
        resources,
        "format",
        {
            "id": "r1",
            "frameDuration": f"{den}/{num}s",
            "width": str(width),
            "height": str(height),
        },
    )
    asset_attrs = {
        "id": "r2",
        "name": Path(str(video_path)).name,
        "start": "0s",
        "duration": frames_to_rational(total_frames, num, den),
        "hasVideo": "1",
        "hasAudio": "1" if has_audio else "0",
        "format": "r1",
    }
    if has_audio:
        asset_attrs.update({"audioSources": "1", "audioChannels": "2", "audioRate": "48000"})
    asset = ET.SubElement(resources, "asset", asset_attrs)
    ET.SubElement(asset, "media-rep", {"kind": "original-media", "src": media_file_uri(video_path)})
    library = ET.SubElement(root, "library")
    event = ET.SubElement(library, "event", {"name": str(name)})
    project = ET.SubElement(event, "project", {"name": str(name)})
    sequence = ET.SubElement(
        project,
        "sequence",
        {
            "format": "r1",
            "duration": frames_to_rational(timeline_frames, num, den),
            "tcStart": "0s",
            "tcFormat": "DF" if (num, den) in {(30000, 1001), (60000, 1001)} else "NDF",
        },
    )
    spine = ET.SubElement(sequence, "spine")
    for index, segment in enumerate(segments):
        ET.SubElement(
            spine,
            "asset-clip",
            {
                "ref": "r2",
                "name": segment["name"] or f"clip-{index + 1}",
                "offset": frames_to_rational(segment["offset"], num, den),
                "start": frames_to_rational(segment["start_frame"], num, den),
                "duration": frames_to_rational(segment["duration_frames"], num, den),
                "format": "r1",
            },
        )
    body = ET.tostring(root, encoding="utf-8")
    return '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n' + body.decode("utf-8")


def write_fcpxml(path: str | Path, xml_text: str) -> dict[str, Any]:
    """原子写 FCPXML；中途失败不留下半截目标或 .tmp 残留。"""
    target = Path(path)
    atomic_write_text(target, xml_text)
    return {"path": str(target), "bytes": target.stat().st_size}


def _premiere_file(
    parent: ET.Element,
    *,
    video_path: str,
    width: int,
    height: int,
    timebase: int,
    is_ntsc: bool,
    duration_frames: int,
    has_audio: bool,
) -> None:
    file_el = ET.SubElement(parent, "file", {"id": "file-1"})
    ET.SubElement(file_el, "name").text = Path(str(video_path)).name
    ET.SubElement(file_el, "pathurl").text = media_file_uri(video_path, style="premiere")
    _premiere_rate(file_el, timebase, is_ntsc)
    ET.SubElement(file_el, "duration").text = str(max(0, int(duration_frames)))
    media = ET.SubElement(file_el, "media")
    video = ET.SubElement(media, "video")
    sample = ET.SubElement(video, "samplecharacteristics")
    ET.SubElement(sample, "width").text = str(width)
    ET.SubElement(sample, "height").text = str(height)
    if has_audio:
        audio = ET.SubElement(media, "audio")
        audio_sample = ET.SubElement(audio, "samplecharacteristics")
        ET.SubElement(audio_sample, "depth").text = "16"
        ET.SubElement(audio_sample, "samplerate").text = "48000"
        ET.SubElement(audio, "channelcount").text = "2"


def premiere_xml_document(
    *,
    name: str,
    video_path: str,
    clips: list[dict[str, Any]],
    width: int = 1920,
    height: int = 1080,
    fps: float | int | str = 30.0,
    source_duration_ms: int = 0,
    has_audio: bool = True,
) -> str:
    """生成 Adobe Premiere Pro XMEML v4 工程文本（纯内存，不落盘）。"""
    rows = _export_clips(clips)
    width, height, source_duration_ms = _check_dimensions(width, height, source_duration_ms)
    num, den, is_ntsc = rational_fps(fps)
    timebase = max(1, round_half_up(num / den))
    segments, timeline_frames, max_end = _frame_segments(rows, fps)
    source_frames = round_half_up(source_duration_ms * num / (1000 * den))
    total_source_frames = max(source_frames, max_end)

    root = ET.Element("xmeml", {"version": "4"})
    sequence = ET.SubElement(root, "sequence", {"id": "sequence-1"})
    ET.SubElement(sequence, "name").text = str(name)
    ET.SubElement(sequence, "duration").text = str(timeline_frames)
    _premiere_rate(sequence, timebase, is_ntsc)
    media = ET.SubElement(sequence, "media")
    video = ET.SubElement(media, "video")
    seq_format = ET.SubElement(video, "format")
    seq_sample = ET.SubElement(seq_format, "samplecharacteristics")
    _premiere_rate(seq_sample, timebase, is_ntsc)
    ET.SubElement(seq_sample, "width").text = str(width)
    ET.SubElement(seq_sample, "height").text = str(height)
    video_track = ET.SubElement(video, "track")
    for index, segment in enumerate(segments):
        number = index + 1
        item = ET.SubElement(video_track, "clipitem", {"id": f"clipitem-v-{number}"})
        ET.SubElement(item, "name").text = segment["name"] or f"clip-{number}"
        ET.SubElement(item, "enabled").text = "TRUE"
        ET.SubElement(item, "duration").text = str(total_source_frames)
        _premiere_rate(item, timebase, is_ntsc)
        ET.SubElement(item, "start").text = str(segment["offset"])
        ET.SubElement(item, "end").text = str(segment["offset"] + segment["duration_frames"])
        ET.SubElement(item, "in").text = str(segment["start_frame"])
        ET.SubElement(item, "out").text = str(segment["end_frame"])
        if index == 0:
            _premiere_file(
                item,
                video_path=video_path,
                width=width,
                height=height,
                timebase=timebase,
                is_ntsc=is_ntsc,
                duration_frames=total_source_frames,
                has_audio=has_audio,
            )
        else:
            ET.SubElement(item, "file", {"id": "file-1"})
        if has_audio:
            link = ET.SubElement(item, "link")
            ET.SubElement(link, "linkclipref").text = f"clipitem-a-{number}"
            ET.SubElement(link, "mediatype").text = "audio"
            ET.SubElement(link, "trackindex").text = "1"
            ET.SubElement(link, "clipindex").text = str(number)
            ET.SubElement(link, "groupindex").text = "1"
    if has_audio:
        audio = ET.SubElement(media, "audio")
        audio_track = ET.SubElement(audio, "track")
        for index, segment in enumerate(segments):
            number = index + 1
            item = ET.SubElement(audio_track, "clipitem", {"id": f"clipitem-a-{number}"})
            ET.SubElement(item, "name").text = segment["name"] or f"clip-{number}"
            ET.SubElement(item, "enabled").text = "TRUE"
            ET.SubElement(item, "duration").text = str(total_source_frames)
            _premiere_rate(item, timebase, is_ntsc)
            ET.SubElement(item, "start").text = str(segment["offset"])
            ET.SubElement(item, "end").text = str(segment["offset"] + segment["duration_frames"])
            ET.SubElement(item, "in").text = str(segment["start_frame"])
            ET.SubElement(item, "out").text = str(segment["end_frame"])
            ET.SubElement(item, "file", {"id": "file-1"})
            source_track = ET.SubElement(item, "sourcetrack")
            ET.SubElement(source_track, "mediatype").text = "audio"
            ET.SubElement(source_track, "trackindex").text = "1"
            link = ET.SubElement(item, "link")
            ET.SubElement(link, "linkclipref").text = f"clipitem-v-{number}"
            ET.SubElement(link, "mediatype").text = "video"
            ET.SubElement(link, "trackindex").text = "1"
            ET.SubElement(link, "clipindex").text = str(number)
            ET.SubElement(link, "groupindex").text = "1"
    body = ET.tostring(root, encoding="utf-8")
    return '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n' + body.decode("utf-8")


def write_premiere_xml(path: str | Path, xml_text: str) -> dict[str, Any]:
    """原子写 Premiere XMEML；中途失败不留下半截目标或 .tmp 残留。"""
    target = Path(path)
    atomic_write_text(target, xml_text)
    return {"path": str(target), "bytes": target.stat().st_size}


# ---------------------------------------------------------------- 达芬奇 OTIO


def _rational(value: int | float, rate: float) -> dict[str, Any]:
    return {"OTIO_SCHEMA": "RationalTime.1", "rate": float(rate), "value": float(value)}


def _time_range(start_frames: int, duration_frames: int, rate: float) -> dict[str, Any]:
    return {
        "OTIO_SCHEMA": "TimeRange.1",
        "start_time": _rational(start_frames, rate),
        "duration": _rational(duration_frames, rate),
    }


def otio_document(
    *,
    name: str,
    video_path: str,
    start_ms: int = 0,
    end_ms: int = 0,
    width: int = 1920,
    height: int = 1080,
    rate: float = OTIO_RATE,
    source_duration_ms: int = 0,
    clips: list[dict[str, Any]] | None = None,
    has_audio: bool = True,
) -> dict[str, Any]:
    """OTIO 时间线：V1 视频轨（多段顺序拼接），有音轨时追加同步 A1。"""
    if clips is None:
        if int(end_ms) <= int(start_ms):
            raise WBError("VALIDATION", "片段结束时间必须大于开始时间")
        rows = [{"name": str(name), "start_ms": int(start_ms), "end_ms": int(end_ms)}]
    else:
        rows = _export_clips(clips)
    width, height, source_duration_ms = _check_dimensions(width, height, source_duration_ms)
    num, den, _ = rational_fps(rate)
    rate_value = num / den
    segments, _, max_end = _frame_segments(rows, rate)
    source_frames = round_half_up(source_duration_ms * num / (1000 * den))
    available_frames = max(source_frames, max_end)
    target = Path(str(video_path))

    def _make_clip(segment: dict[str, Any], label: str) -> dict[str, Any]:
        reference = {
            "OTIO_SCHEMA": "ExternalReference.1",
            "metadata": {},
            "name": target.name,
            "target_url": media_file_uri(video_path),
            "available_range": _time_range(0, available_frames, rate_value),
        }
        return {
            "OTIO_SCHEMA": "Clip.1",
            "metadata": {
                "video_workbench": {
                    "source_start_ms": segment["start_ms"],
                    "source_end_ms": segment["end_ms"],
                }
            },
            "name": label,
            "source_range": _time_range(
                segment["start_frame"], segment["duration_frames"], rate_value
            ),
            "media_reference": reference,
            "effects": [],
            "markers": [],
            "enabled": True,
        }

    video_clips = [_make_clip(segment, segment["name"] or str(name)) for segment in segments]
    tracks: list[dict[str, Any]] = [
        {
            "OTIO_SCHEMA": "Track.1",
            "metadata": {"video_workbench": {"width": width, "height": height}},
            "name": "V1",
            "source_range": None,
            "effects": [],
            "markers": [],
            "enabled": True,
            "children": video_clips,
            "kind": "Video",
        }
    ]
    if has_audio:
        audio_clips = [
            _make_clip(segment, f"{segment['name'] or str(name)} (audio)") for segment in segments
        ]
        tracks.append(
            {
                "OTIO_SCHEMA": "Track.1",
                "metadata": {"video_workbench": {"channels": 2}},
                "name": "A1",
                "source_range": None,
                "effects": [],
                "markers": [],
                "enabled": True,
                "children": audio_clips,
                "kind": "Audio",
            }
        )
    stack = {
        "OTIO_SCHEMA": "Stack.1",
        "metadata": {},
        "name": "tracks",
        "source_range": None,
        "effects": [],
        "markers": [],
        "enabled": True,
        "children": tracks,
    }
    return {
        "OTIO_SCHEMA": "Timeline.1",
        "metadata": {
            "video_workbench": {
                "width": width,
                "height": height,
                "note": "字幕样式不跟随：字幕在成片里烧好或单独导入，OTIO 只带画面",
            }
        },
        "name": str(name),
        "global_start_time": None,
        "tracks": stack,
    }


def write_otio(path: str | Path, doc: dict[str, Any]) -> dict[str, Any]:
    """原子写 OTIO JSON；中途失败不留下半截目标或 .tmp 残留。"""
    target = Path(path)
    atomic_write_text(target, json.dumps(doc, ensure_ascii=False, indent=1))
    return {"path": str(target), "bytes": target.stat().st_size}


def normalize_cue_text(text: str) -> str:
    """字幕文本归一：CRLF/CR → LF、去 NUL、转义 cue 边界标记。"""
    if not isinstance(text, str):
        raise WBError("VALIDATION", "字幕文本必须是字符串")
    value = text.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
    value = re.sub(r"\n{2,}", "\n", value)
    value = value.replace("<!--", "&lt;!--").replace("-->", "--&gt;")
    return "" if not value.strip() else value


def remap_subtitles_for_clips(
    segments: Iterable[dict[str, Any]],
    clips: list[dict[str, Any]],
    *,
    min_fragment_ms: int = 80,
) -> list[dict[str, Any]]:
    """把原片字幕按交付片段顺序裁剪，并重映射到 0 点开始的时间线。"""
    if int(min_fragment_ms) < 0:
        raise WBError("VALIDATION", "最小字幕碎片不能为负数")
    rows = list(segments or [])
    if not clips:
        return []
    result: list[dict[str, Any]] = []
    offset = 0
    for clip in clips:
        try:
            clip_start = int(clip.get("start_ms"))
            clip_end = int(clip.get("end_ms"))
        except (TypeError, ValueError):
            continue
        span = clip_end - clip_start
        if span <= 0:
            continue
        for segment in rows:
            try:
                seg_start = int(segment.get("start_ms"))
                seg_end = int(segment.get("end_ms"))
            except (TypeError, ValueError):
                continue
            clipped_start = max(seg_start, clip_start)
            clipped_end = min(seg_end, clip_end)
            if clipped_end - clipped_start < int(min_fragment_ms):
                continue
            text = normalize_cue_text(segment.get("text") or "")
            if not text:
                continue
            result.append(
                {
                    "start_ms": offset + (clipped_start - clip_start),
                    "end_ms": offset + (clipped_end - clip_start),
                    "text": text,
                }
            )
        offset += span
    return result


def _format_srt_time(ms: int) -> str:
    total = max(0, int(ms))
    hours, rest = divmod(total, 3_600_000)
    minutes, rest = divmod(rest, 60_000)
    seconds, millis = divmod(rest, 1000)
    return f"{hours:02d}:{minutes:02d}:{seconds:02d},{millis:03d}"


def build_aligned_srt(
    segments: Iterable[dict[str, Any]],
    clips: list[dict[str, Any]],
    *,
    min_fragment_ms: int = 80,
) -> str:
    """生成伴生 0 点对齐 SRT 文本；没有有效字幕返回空串，调用方不得写空文件。"""
    cues = remap_subtitles_for_clips(segments, clips, min_fragment_ms=min_fragment_ms)
    if not cues:
        return ""
    blocks = []
    for index, cue in enumerate(cues, 1):
        blocks.append(
            f"{index}\n{_format_srt_time(cue['start_ms'])} --> {_format_srt_time(cue['end_ms'])}\n{cue['text']}\n"
        )
    return "\n".join(blocks) + "\n"


# ---------------------------------------------------------------- 降级包


def bundle_notes(
    *,
    project_title: str,
    clip_title: str,
    start_ms: int,
    end_ms: int,
    files: Iterable[str] = (),
    subtitle_style_note: bool = True,
) -> str:
    """降级包里的说明书。写清"这是什么、怎么拖进去、哪些东西不会跟过来"。"""
    names = [Path(str(f)).name for f in files]
    lines = [
        f"VideoWorkbench 降级包 · {project_title} / {clip_title}",
        "",
        f"片段区间：{_human_ms(start_ms)} → {_human_ms(end_ms)}",
        "",
        "## 这个包里有什么",
    ]
    for name in names:
        lines.append(f"- {name}")
    if not names:
        lines.append("- （空）")
    lines += [
        "",
        "## 剪映怎么用",
        "1. 打开剪映专业版，新建一个草稿；",
        "2. 把本文件夹里的视频拖进时间线，需要的话把字幕文件拖到文字轨；",
        "3. 字幕若是 .srt，用「文本 → 智能字幕 → 导入字幕」；若是 .ass，剪映不认这个格式，"
        "请用同名的 .srt。",
        "",
        "## 达芬奇怎么用",
        "1. 打开达芬奇，新建工程（帧率建议与素材一致）；",
        "2. 把视频拖进媒体池，再拖到时间线；",
        "3. 字幕：把 .srt 拖到媒体池，然后拖到时间线对应的字幕轨上。",
        "",
        "## 会被丢掉的东西",
    ]
    if subtitle_style_note:
        lines += [
            "- **字幕样式不跟随**：这里的字号、描边、圆角条是 VideoWorkbench 的 ASS 参数，"
            "剪映/达芬奇各有一套文字样式，没有无损映射，进软件后需要自己调一次。",
        ]
    lines += [
        "- 人声闪避（BGM 自动压低）是导出时用滤镜做的，工程文件里没有这条逻辑；"
        "要可编辑，得在软件里手动打关键帧或重新混音。",
        "- 竖屏取景（居中/模糊/跟随）同上：降级包里是已经算好的画面，不是可调的参数。",
        "",
        "## 为什么会有这个包",
        "当剪映版本不认草稿、或不想装 OTIO 插件时，用它兜底：素材和说明都是现成的，"
        "手动拖进去花不了一分钟。",
        "",
    ]
    return "\n".join(lines)


def _human_ms(ms: int) -> str:
    total = max(0, int(ms))
    minutes, rest = divmod(total, 60_000)
    seconds, millis = divmod(rest, 1000)
    return f"{minutes:02d}:{seconds:02d}.{millis // 100:01d}"


def write_bundle(
    folder: Path,
    *,
    files: Iterable[tuple[str, str]],
    notes: str,
    copy_text: str = "",
) -> dict[str, Any]:
    """把 `(源路径, 目标文件名)` 逐条拷进包里，再写说明书与文案。

    拷贝前先算磁盘：一个降级包可能几百 MB，写到一半没空间比直接报错更糟。
    """
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    wanted = [(str(src), str(name)) for src, name in files if str(src)]

    # 音频/视频可能是几百 MB：按实际大小 + 200MB 余量算，不够就提前报错
    need = 200 * 1024 * 1024
    for src, _name in wanted:
        try:
            need += Path(src).stat().st_size
        except OSError:
            continue
    ensure_free_space(folder, need)

    written: list[str] = []
    for src, name in wanted:
        source = Path(src)
        if not source.is_file():
            raise WBError("NOT_FOUND", "要打包的文件不在了", str(source))
        target = unique_path(folder / sanitize_name(name, max_len=80) or source.name)
        shutil.copy2(source, target)
        written.append(str(target))
    note_path = folder / BUNDLE_NOTE
    note_path.write_text(notes, encoding="utf-8")
    written.append(str(note_path))
    if copy_text.strip():
        copy_path = folder / BUNDLE_COPY
        copy_path.write_text(copy_text, encoding="utf-8")
        written.append(str(copy_path))
    return {
        "dir": str(folder),
        "files": written,
        "bytes": sum(Path(p).stat().st_size for p in written if Path(p).is_file()),
    }
