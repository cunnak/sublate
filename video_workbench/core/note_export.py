"""知识出口：把一版总结导出成 Obsidian 可直接打开的 Markdown 包。

这个模块只做纯函数与落盘，不碰网络、不碰数据库、不知道 RPC 长什么样。
服务层负责取项目 / 总结 / 截图，这里负责：

- YAML frontmatter（固定 10 个键，值做安全转义）
- 时间线节点归一化（兼容 {"t","text"} / {"time","title"} / [t, text] 三种历史形状）
- B 站 / YouTube 的带时间点回链，本地视频退化成 [mm:ss] 文本
- 正文里 Markdown 图片引用（assets/frame_xxx.jpg）
- 文件夹包 / zip 包：先写临时目录再整体切换，禁止半成品与静默覆盖
- 合集综述 MOC（Map of Content）：frontmatter + 总览正文 + 分集索引

为什么导出要有自己的模块：summary.content 是模型产出的 JSON，字段会随版本演进；
把「怎么读旧形状」收在一处，服务层和测试都不用各猜一套。
"""

from __future__ import annotations

import json
import logging
import math
import os
import re
import secrets
import shutil
import tempfile
import zipfile
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

from video_workbench.app.errors import WBError
from video_workbench.infra.files import (
    atomic_write_text, ensure_free_space, sanitize_name, unique_path,
)

logger = logging.getLogger(__name__)

#: 一版总结最多导出多少张截图（RPC 参数硬上限）。
MAX_EXPORT_FRAMES = 64
#: 前端不传 max_frames 时的默认张数；与 D4.1 / RPC 参数契约一致（16）。
DEFAULT_FRAME_COUNT = 16
#: frontmatter 固定键序。顺序就是用户看到的顺序，测试也按这个顺序钉。
FRONTMATTER_KEYS = (
    "title", "source_url", "platform", "author", "duration",
    "role", "model", "summary_version", "exported_at", "tags",
)

_TIME_PREFIX = re.compile(r"^\s*[\[\(]?(\d{1,2}:\d{2}(?::\d{2})?)[\]\)]?\s*[-—:：]?\s*(.*)$")
_YOUTUBE_PATTERNS = (
    re.compile(
        r"(?:youtube\.com/(?:watch\?(?:[^#\s]*&)?v=|shorts/|embed/|live/)|youtu\.be/)"
        r"([A-Za-z0-9_-]{6,})"
    ),
)


@dataclass(frozen=True)
class TimelineNode:
    """一条归一化后的时间线节点。index 保留原始顺序，截图映射靠它。"""

    index: int
    seconds: int | None
    label: str
    text: str


def _yaml_scalar(value: Any) -> str:
    """把 Python 值写成 YAML 双引号标量或列表。

    不手写转义规则：json.dumps 的引号 / 反斜杠 / 换行转义正好是 YAML 双引号字符串
    的子集，中文也不转义（ensure_ascii=False），Obsidian 里不会出现乱码。
    """
    if value is None:
        return '""'
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
            return "0"
        return str(value)
    if isinstance(value, (list, tuple)):
        return "[" + ", ".join(_yaml_scalar(item) for item in value) + "]"
    return json.dumps(str(value), ensure_ascii=False)


def build_frontmatter(values: dict[str, Any]) -> str:
    """按 FRONTMATTER_KEYS 固定顺序生成 frontmatter（缺键写空串）。"""
    lines = ["---"]
    for key in FRONTMATTER_KEYS:
        lines.append(f"{key}: {_yaml_scalar(values.get(key))}")
    lines.append("---")
    return "\n".join(lines) + "\n"


def format_timecode(seconds: int | None) -> str:
    """秒数 → mm:ss（不足 1 小时）或 h:mm:ss。负值/None 返回空串。"""
    if seconds is None:
        return ""
    sec = max(0, int(seconds))
    if sec >= 3600:
        return f"{sec // 3600}:{sec % 3600 // 60:02d}:{sec % 60:02d}"
    return f"{sec // 60:02d}:{sec % 60:02d}"


def parse_timecode(raw: Any) -> int | None:
    """把 mm:ss / hh:mm:ss / 123 / 123s 统一解析成秒；解析不了返回 None。

    模型返回的 time 字段历史上出现过数字、字符串、带方括号的字符串三类形状，
    这里一次吃干净；返回 None 的节点仍然进正文，只是没有可点的回链。
    """
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        if isinstance(raw, float) and not math.isfinite(raw):
            return None
        return max(0, int(raw))
    text = str(raw).strip().strip("[]()（）")
    if not text:
        return None
    text = text.replace("：", ":")
    if text.lower().endswith("s") and text[:-1].strip().isdigit():
        return max(0, int(text[:-1].strip()))
    if ":" in text:
        parts = text.split(":")
        if not 2 <= len(parts) <= 3:
            return None
        try:
            numbers = [float(part) for part in parts]
        except ValueError:
            return None
        total = 0.0
        for number in numbers:
            total = total * 60 + number
        return max(0, int(total))
    if re.fullmatch(r"\d+(?:\.\d+)?", text):
        return max(0, int(float(text)))
    return None


def _node_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, (dict, list, tuple)):
        try:
            return json.dumps(value, ensure_ascii=False)
        except (TypeError, ValueError):
            logger.debug("时间线节点文本 JSON 序列化降级为 str", exc_info=True)
            return str(value)
    return str(value).replace("\r", " ").replace("\n", " ").strip()


def normalize_timeline(items: Any) -> list[TimelineNode]:
    """把 summary.content.timeline 的各种历史形状归一成 TimelineNode 列表。

    支持：
    - {"t": "01:23", "text": "..."} / {"time": "01:23", "title": "..."}
    - ["01:23", "..."] 二元数组
    - "01:23 标题" 单字符串

    未知形状跳过而不是抛异常：旧总结可能带模型幻觉字段，导出不该因此失败。
    """
    if not isinstance(items, (list, tuple)):
        return []
    nodes: list[TimelineNode] = []
    for order, item in enumerate(items):
        seconds: int | None = None
        text = ""
        if isinstance(item, dict):
            for key in ("t", "time", "timestamp", "start", "at", "sec", "seconds"):
                if key in item:
                    seconds = parse_timecode(item.get(key))
                    if seconds is not None:
                        break
            for key in ("text", "content", "title", "one_line", "summary", "desc"):
                if key in item:
                    text = _node_text(item.get(key))
                    if text:
                        break
        elif isinstance(item, (list, tuple)) and len(item) >= 2:
            seconds = parse_timecode(item[0])
            text = _node_text(item[1])
        elif isinstance(item, str):
            match = _TIME_PREFIX.match(item)
            if match:
                seconds = parse_timecode(match.group(1))
                text = match.group(2).strip()
            else:
                text = item.strip()
        else:
            logger.debug("跳过未知形状的时间线节点（index=%d, type=%s）", order, type(item).__name__)
            continue
        label = format_timecode(seconds)
        if not text and not label:
            continue
        nodes.append(TimelineNode(index=order, seconds=seconds, label=label, text=text))
    return nodes


def select_export_timestamps(
    nodes: list[TimelineNode], max_frames: int = DEFAULT_FRAME_COUNT
) -> list[TimelineNode]:
    """从时间线节点里挑出要截图的节点：首尾必留，中间按**时间跨度**均匀抽稀。

    D4.1 的关键不是数组下标，而是时长：先按秒稳定升序排序并按秒去重，再固定首尾，
    中间按 ``target_k = start + (end - start) * k / (limit - 1)`` 取目标时刻，
    每次从尚未选中的中间节点里挑绝对时间差最小者。这样前密后疏的长视频也不会
    把后半段饿死。返回按时间升序、长度恰好 limit、无重复、首尾必在。
    """
    limit = int(max_frames or DEFAULT_FRAME_COUNT)
    limit = max(1, min(limit, MAX_EXPORT_FRAMES))
    ordered = sorted(
        (node for node in nodes if node.seconds is not None),
        key=lambda node: int(node.seconds or 0),
    )
    usable: list[TimelineNode] = []
    seen: set[int] = set()
    for node in ordered:
        seconds = int(node.seconds or 0)
        if seconds in seen:
            continue
        seen.add(seconds)
        usable.append(node)
    if not usable:
        return []
    if len(usable) <= limit:
        return usable
    if limit == 1:
        return [usable[0]]
    start = int(usable[0].seconds or 0)
    end = int(usable[-1].seconds or 0)
    middle = usable[1:-1]
    chosen: set[int] = set()
    picked: list[TimelineNode] = [usable[0]]
    for k in range(1, limit - 1):
        target = start + (end - start) * k / (limit - 1)
        best_position = min(
            (position for position in range(len(middle)) if position not in chosen),
            key=lambda position: (
                abs(int(middle[position].seconds or 0) - target),
                int(middle[position].seconds or 0),
            ),
        )
        chosen.add(best_position)
        picked.append(middle[best_position])
    picked.append(usable[-1])
    return sorted(picked, key=lambda node: int(node.seconds or 0))


def _platform_hint(project: dict[str, Any]) -> str:
    raw = str(project.get("platform") or "").strip().lower()
    if raw:
        return raw
    bvid = str(project.get("bvid") or "").strip()
    if bvid:
        return "bilibili"
    external = str(project.get("external_id") or "").strip()
    url = str(project.get("source_url") or "").strip()
    if external and ("youtu" in url.lower() or not url):
        return "youtube"
    if any(pattern.search(url) for pattern in _YOUTUBE_PATTERNS):
        return "youtube"
    return "local"


def resolve_platform(project: dict[str, Any]) -> str:
    """把项目来源归类成 bilibili / youtube / local（frontmatter 与回链共用）。"""
    hint = _platform_hint(project)
    if hint in ("bilibili", "b站", "bili"):
        return "bilibili"
    if hint in ("youtube", "yt"):
        return "youtube"
    if hint in ("local", "file", "import", "本地"):
        return "local"
    return "local"


def source_url_for(project: dict[str, Any]) -> str:
    """项目可对外的来源页 URL；没有就返回空串（本地视频是常态）。"""
    raw = str(project.get("source_url") or "").strip()
    if raw:
        return raw
    platform = resolve_platform(project)
    if platform == "bilibili":
        bvid = str(project.get("bvid") or "").strip()
        if bvid:
            return f"https://www.bilibili.com/video/{bvid}"
    if platform == "youtube":
        external = str(project.get("external_id") or "").strip()
        if external:
            return f"https://youtu.be/{external}"
    return ""


def _youtube_id(project: dict[str, Any]) -> str:
    external = str(project.get("external_id") or "").strip()
    if external:
        return external
    url = str(project.get("source_url") or "")
    for pattern in _YOUTUBE_PATTERNS:
        match = pattern.search(url)
        if match:
            return match.group(1)
    return ""


def timecode_url(project: dict[str, Any], seconds: int | None) -> str:
    """带时间点的回链。B 站 / YouTube 可点，本地视频返回空串走文本标签。"""
    if seconds is None:
        return ""
    sec = max(0, int(seconds))
    platform = resolve_platform(project)
    if platform == "bilibili":
        bvid = str(project.get("bvid") or "").strip()
        if not bvid:
            return ""
        page_no = project.get("page_no")
        url = f"https://www.bilibili.com/video/{bvid}?t={sec}"
        try:
            page = int(page_no or 0)
        except (TypeError, ValueError):
            page = 0
        if page > 1:
            url += f"&p={page}"
        return url
    if platform == "youtube":
        video_id = _youtube_id(project)
        if not video_id:
            return ""
        return f"https://youtu.be/{video_id}?t={sec}"
    return ""


def _string_list(value: Any) -> list[str]:
    if isinstance(value, str):
        return [part.strip() for part in re.split(r"[\n；;]+", value) if part.strip()]
    if isinstance(value, (list, tuple)):
        out: list[str] = []
        for item in value:
            if isinstance(item, dict):
                text = _node_text(item.get("text") or item.get("title") or item.get("content"))
            else:
                text = _node_text(item)
            if text:
                out.append(text)
        return out
    return []


def _safe_alt(value: str, fallback: str = "画面") -> str:
    return re.sub(r"[\[\]\r\n]+", " ", str(value or "")).strip()[:60] or fallback


def _safe_link_text(value: str) -> str:
    """合集索引的链接文字：清掉方括号/换行并折叠空白，避免破坏 Markdown 链接。"""
    text = re.sub(r"[\[\]\r\n]+", " ", str(value or ""))
    return re.sub(r"\s+", " ", text).strip()


def _duration_seconds(project: dict[str, Any], fallback: int = 0) -> int:
    for key in ("duration_sec", "duration"):
        try:
            value = int(project.get(key) or 0)
        except (TypeError, ValueError):
            value = 0
        if value > 0:
            return value
    return max(0, int(fallback or 0))


#: 笔记 Markdown 的字面量。中文那一列逐字等于改动前写死的那几句（含全角「：」
#: 与「——」）；英文列只在 ``en-US`` 时被读到，历史中文笔记一个字节都不变。
_NOTE_MD: dict[str, dict[str, str]] = {
    "zh-CN": {
        "untitled": "未命名视频",
        "summary": "## 摘要",
        "timeline": "## 时间线",
        "points": "## 要点",
        "caution": "## 注意事项",
        "comment": "## 弹幕观察",
        "alt": "画面",
        "footer_ver": "由 VideoWorkbench 导出 · 总结版本 v{version}",
        "footer_plain": "由 VideoWorkbench 导出",
    },
    "en-US": {
        "untitled": "Untitled Video",
        "summary": "## Summary",
        "timeline": "## Timeline",
        "points": "## Key Points",
        "caution": "## Caveats",
        "comment": "## Danmaku Notes",
        "alt": "Frame",
        "footer_ver": "Exported by VideoWorkbench · Summary v{version}",
        "footer_plain": "Exported by VideoWorkbench",
    },
}

#: 合集 MOC 的字面量，切分方式与 ``_NOTE_MD`` 相同。
_COLLECTION_MD: dict[str, dict[str, str]] = {
    "zh-CN": {
        "untitled": "未命名合集",
        "conclusions": "## 核心结论",
        "order": "## 推荐观看顺序",
        "order_joiner": " —— ",
        "overlap": "## 重复、分歧与缺口",
        "overlap_line": "- **{kind}**：{text}",
        "index": "## 分集索引",
        "episode": "第 {index} 集",
        "index_joiner": "：",
        "footer_ver": "由 VideoWorkbench 导出 · 合集综述 v{version}",
        "footer_plain": "由 VideoWorkbench 导出",
    },
    "en-US": {
        "untitled": "Untitled Collection",
        "conclusions": "## Core Conclusions",
        "order": "## Recommended Watch Order",
        "order_joiner": " — ",
        "overlap": "## Overlaps, Divergences & Gaps",
        "overlap_line": "- **{kind}**: {text}",
        "index": "## Episode Index",
        "episode": "Episode {index}",
        "index_joiner": ": ",
        "footer_ver": "Exported by VideoWorkbench · Collection Overview v{version}",
        "footer_plain": "Exported by VideoWorkbench",
    },
}


def resolve_note_language(language: str = "", *holders: Any) -> str:
    """导出语言：显式 ``language`` > 总结行/正文里记的 ``output_language`` > ``zh-CN``。

    ``holders`` 依次是 summary 行、content 这类字典（``summary.run`` 在英文时把
    ``output_language`` 写进 ``content``）。历史中文总结没有这个键 ⇒ 仍然导出中文。
    """
    want = str(language or "").strip()
    if want:
        return "en-US" if want == "en-US" else "zh-CN"
    for holder in holders:
        if not isinstance(holder, dict):
            continue
        recorded = str(holder.get("output_language") or "").strip()
        if recorded:
            return "en-US" if recorded == "en-US" else "zh-CN"
    return "zh-CN"


def _note_labels(language: str) -> dict[str, str]:
    return _NOTE_MD["en-US" if str(language or "").strip() == "en-US" else "zh-CN"]


def _collection_labels(language: str) -> dict[str, str]:
    return _COLLECTION_MD["en-US" if str(language or "").strip() == "en-US" else "zh-CN"]


def build_note_markdown(
    *,
    project: dict[str, Any],
    row: dict[str, Any],
    content: dict[str, Any],
    timeline: list[TimelineNode],
    frames: dict[int, str],
    exported_at: str = "",
    tags: list[str] | None = None,
    duration_sec: int = 0,
    language: str = "",
) -> str:
    """生成单集笔记 Markdown 全文（不含图片文件本身）。"""
    lang = resolve_note_language(language, row, content)
    labels = _note_labels(lang)
    title = str(project.get("title") or labels["untitled"]).strip()
    platform = resolve_platform(project)
    frontmatter = build_frontmatter(
        {
            "title": title,
            "source_url": source_url_for(project),
            "platform": platform,
            "author": str(project.get("up_name") or ""),
            "duration": _duration_seconds(project, duration_sec),
            "role": str(row.get("role") or ""),
            "model": str(row.get("model") or ""),
            "summary_version": int(row.get("version") or 0),
            "exported_at": exported_at or datetime.now().astimezone().isoformat(timespec="seconds"),
            "tags": tags if tags is not None else ["video-summary", platform],
        }
    )
    lines = [frontmatter, f"# {title}", ""]
    one_line = _node_text(content.get("one_line"))
    if one_line:
        lines += [f"> {one_line}", ""]
    summary_md = str(content.get("summary_md") or "").strip()
    if summary_md:
        lines += [labels["summary"], "", summary_md, ""]
    if timeline:
        lines += [labels["timeline"], ""]
        for node in timeline:
            link = timecode_url(project, node.seconds)
            text = node.text or ""
            if link:
                bullet = f"- [{node.label}]({link}) {text}".rstrip()
            elif node.label:
                bullet = f"- [{node.label}] {text}".rstrip()
            else:
                bullet = f"- {text}".rstrip()
            lines.append(bullet)
            filename = frames.get(node.index)
            if filename:
                caption = _safe_alt(node.text or node.label, labels["alt"])
                lines.append(f"  ![{caption}](assets/{filename})")
        lines.append("")
    points = _string_list(content.get("key_points"))
    if points:
        lines += [labels["points"], ""]
        lines += [f"- {point}" for point in points]
        lines.append("")
    caution = _node_text(content.get("caution"))
    if caution:
        lines += [labels["caution"], "", caution, ""]
    comment = _node_text(content.get("comment_short"))
    if comment:
        lines += [labels["comment"], "", comment, ""]
    version = int(row.get("version") or 0)
    footer = labels["footer_ver"].format(version=version) if version else labels["footer_plain"]
    if row.get("model"):
        footer += f" · {row.get('model')}"
    lines += ["---", "", footer, ""]
    return "\n".join(lines).rstrip() + "\n"


def build_collection_markdown(
    *,
    collection: dict[str, Any],
    row: dict[str, Any],
    children: list[dict[str, Any]],
    exported_at: str = "",
    tags: list[str] | None = None,
    language: str = "",
) -> str:
    """生成合集综述 MOC：frontmatter + 总览正文 + 分集索引与链接。"""
    content = dict(row.get("content") or {})
    lang = resolve_note_language(language, row, content)
    labels = _collection_labels(lang)
    title = str(collection.get("title") or labels["untitled"]).strip()
    frontmatter = build_frontmatter(
        {
            "title": title,
            "source_url": str(collection.get("source_url") or ""),
            "platform": "collection",
            "author": str(collection.get("up_name") or ""),
            "duration": int(collection.get("duration") or 0),
            "role": str(row.get("role") or ""),
            "model": str(row.get("model") or ""),
            "summary_version": int(row.get("version") or 0),
            "exported_at": exported_at or datetime.now().astimezone().isoformat(timespec="seconds"),
            "tags": tags if tags is not None else ["video-summary", "collection"],
        }
    )
    lines = [frontmatter, f"# {title}", ""]
    theme = _node_text(content.get("theme"))
    if theme:
        lines += [f"> {theme}", ""]
    conclusions = _string_list(content.get("conclusions"))
    if conclusions:
        lines += [labels["conclusions"], ""]
        lines += [f"- {item}" for item in conclusions]
        lines.append("")
    watch_order = content.get("watch_order") if isinstance(content.get("watch_order"), list) else []
    if watch_order:
        lines += [labels["order"], ""]
        for index, item in enumerate(watch_order, start=1):
            if isinstance(item, dict):
                item_title = _node_text(item.get("title"))
                reason = _node_text(item.get("reason"))
            else:
                item_title, reason = _node_text(item), ""
            text = f"{item_title}{labels['order_joiner']}{reason}" if reason else item_title
            lines.append(f"{index}. {text}".rstrip())
        lines.append("")
    overlap = content.get("overlap") if isinstance(content.get("overlap"), list) else []
    if overlap:
        lines += [labels["overlap"], ""]
        for item in overlap:
            if isinstance(item, dict):
                kind = _node_text(item.get("kind"))
                text = _node_text(item.get("text"))
                line = labels["overlap_line"].format(kind=kind, text=text)
                lines.append(line if kind else f"- {text}")
            else:
                lines.append(f"- {_node_text(item)}")
        lines.append("")
    lines += [labels["index"], ""]
    for index, child in enumerate(children, start=1):
        fallback = labels["episode"].format(index=index)
        child_title = str(child.get("title") or child.get("name") or fallback).strip()
        url = str(child.get("url") or "").strip()
        one_line = _node_text(child.get("one_line"))
        joiner = labels["index_joiner"]
        label = f"{child_title}{joiner}{one_line}" if one_line else child_title
        label = _safe_link_text(label) or fallback
        lines.append(f"{index}. [{label}]({url})" if url else f"{index}. {label}")
    lines.append("")
    version = int(row.get("version") or 0)
    footer = labels["footer_ver"].format(version=version) if version else labels["footer_plain"]
    lines += ["---", "", footer, ""]
    return "\n".join(lines).rstrip() + "\n"


def safe_note_title(title: str, fallback: str = "未命名笔记") -> str:
    """标题 → 单级文件夹/文件名。空标题用中文兜底，再交给统一的 sanitize_name。"""
    text = str(title or "").strip() or fallback
    return sanitize_name(text, max_len=80)


def _copy_assets(assets: list[str] | tuple[str, ...], assets_dir: Path) -> list[str]:
    copied: list[str] = []
    if not assets:
        return copied
    assets_dir.mkdir(parents=True, exist_ok=True)
    for asset in assets:
        source = Path(str(asset))
        if not source.is_file():
            logger.debug("笔记导出跳过不存在的截图资源：%s", source)
            continue
        target = assets_dir / source.name
        shutil.copyfile(source, target)
        copied.append(source.name)
    return copied


def write_note_package(
    *,
    base_dir: str | Path,
    title: str,
    markdown: str,
    assets: list[str] | tuple[str, ...] = (),
    format: str = "folder",
) -> dict[str, Any]:
    """把 markdown + 图片写成一个文件夹包或 zip 包，返回实际落点。

    先写 base_dir 下的临时目录，全部成功后再 os.replace 整体切换：
    - 文件夹包：包名用 unique_path，不覆盖既有导出；
    - zip 包：arcname 一律用 /（跨平台解压不出现反斜杠）。
    目标目录不可写或磁盘不足时抛 WBError，不留下半成品。
    """
    fmt = str(format or "folder").strip().lower()
    if fmt not in ("folder", "zip"):
        raise WBError("VALIDATION", "导出格式只支持文件夹或压缩包")
    base = Path(base_dir)
    try:
        base.mkdir(parents=True, exist_ok=True)
        ensure_free_space(base, 1_048_576)
    except OSError as exc:
        raise WBError("IO", f"导出目录不可用：{exc}", detail=str(base)) from exc
    safe = safe_note_title(title)
    staging: Path | None = Path(tempfile.mkdtemp(prefix=f".{safe}.", dir=str(base)))
    zip_tmp: Path | None = None
    try:
        md_path = staging / f"{safe}.md"
        atomic_write_text(md_path, markdown)
        copied = _copy_assets(assets, staging / "assets")
        if fmt == "zip":
            final_zip = unique_path(base / f"{safe}.zip")
            zip_tmp = base / f".{safe}.{os.getpid()}.{secrets.token_hex(4)}.tmp.zip"
            with zipfile.ZipFile(zip_tmp, "w", zipfile.ZIP_DEFLATED) as archive:
                archive.write(md_path, arcname=f"{safe}/{safe}.md")
                for name in copied:
                    archive.write(staging / "assets" / name, arcname=f"{safe}/assets/{name}")
            os.replace(zip_tmp, final_zip)
            zip_tmp = None
            return {
                "path": str(final_zip),
                "markdown_path": "",
                "format": "zip",
                "title": safe,
                "assets": len(copied),
                "bytes": final_zip.stat().st_size,
            }
        final_dir = unique_path(base / safe)
        os.replace(staging, final_dir)
        staging = None
        total_bytes = (final_dir / f"{safe}.md").stat().st_size
        for name in copied:
            total_bytes += (final_dir / "assets" / name).stat().st_size
        return {
            "path": str(final_dir),
            "markdown_path": str(final_dir / f"{safe}.md"),
            "format": "folder",
            "title": safe,
            "assets": len(copied),
            "bytes": total_bytes,
        }
    except WBError:
        raise
    except OSError as exc:
        raise WBError("IO", f"笔记包写入失败：{exc}", detail=str(base)) from exc
    finally:
        if zip_tmp is not None:
            try:
                zip_tmp.unlink()
            except OSError:
                logger.debug("清理笔记导出临时压缩包失败：%s", zip_tmp, exc_info=True)
        if staging is not None:
            try:
                shutil.rmtree(staging)
            except OSError:
                logger.debug("清理笔记导出临时目录失败：%s", staging, exc_info=True)
