"""章节对外物料的纯函数层：B 站空降简介 + FFmpeg 章节元数据。

两件事都在这里，因为它们**共用同一份时间码口径**：B 站简介里写 `03:24`，MP4
章节元数据里写 `START=204000`，两处只要各算一遍就必然有一天会算出不同的秒数。
把「毫秒 → 时间码」和「毫秒 → 章节区间」放在一个模块里，差异只可能出现在
格式化那一层，一眼能看出来。

**为什么不吃 `ChapterSlot` 而吃 dict。** `ChapterSlot` 是 `hud_overlay` 里为渲染
定义的（带 `span_ms`），而这里要的是「按成片时间轴排好序的章节列表」，来源可能
是 HUD 重映射结果、也可能是一条候选直接构造（没有 HUD 也要出简介）。用 dict
接一层薄适配，比在两个模块之间互相 import 一个 dataclass 更松耦合。
"""

from __future__ import annotations

from pathlib import Path
import re
from typing import Any, Sequence

#: B 站「章节文本编辑器」硬性限制：章节名称不超过 16 字，相邻章节间隔不小于 5 秒。
BILIBILI_CHAPTER_TITLE_MAX = 16
BILIBILI_CHAPTER_MIN_GAP_MS = 5_000
BILIBILI_CHAPTER_MAX_COUNT = 10

_TRAILING_PUNCT = "、，。；：！？,.;:!?-—–·|｜/\\([{（【「『《 "
_WS_COLLAPSE = re.compile(r"\s+")

#: 章节标题里出现这些字符时，FFMETADATA1 必须转义。
#: `=` 和 `;` 是键值对与行内分隔，`#` 是注释首字符，反斜杠是转义符本身。
_FFMETA_ESCAPES = (
    ("\\", "\\\\"),
    ("=", "\\="),
    (";", "\\;"),
    ("#", "\\#"),
)


def timecode(ms: int) -> str:
    """毫秒 → `MM:SS`；满 1 小时用 `HH:MM:SS`。

    秒一律**向下取整**，不四舍五入：观众按 `03:24` 跳过去时，如果实际起点是
    3:24.8，向上取整成 `03:25` 就会跳过开头 0.2 秒；向下取整则落在那句话之前，
    宁可早一点点。这与 B 站自己的空降行为一致。
    """
    total = max(0, int(ms or 0)) // 1000
    hours, rest = divmod(total, 3600)
    minutes, seconds = divmod(rest, 60)
    if hours:
        return f"{hours:02d}:{minutes:02d}:{seconds:02d}"
    return f"{minutes:02d}:{seconds:02d}"


def _chapter_fields(item: Any, fallback_index: int) -> dict[str, Any] | None:
    """把一条章节规整成 `{index, start_ms, end_ms, title, subtitle}`。

    ``end_ms`` 允许缺省（0）：只有起点也能出简介，元数据那侧再由调用方用
    「下一章起点 / 片尾」补。副标题兼容 ``summary`` / ``description`` 两个别名——
    与 :func:`hud_overlay.map_chapters_to_timeline` 保持同一套字段容忍度。
    """
    if not isinstance(item, dict):
        return None
    try:
        start = max(0, int(item.get("start_ms") or 0))
        end = max(0, int(item.get("end_ms") or 0))
    except (TypeError, ValueError):
        return None
    title = str(item.get("title") or "").strip()
    subtitle = str(
        item.get("subtitle") or item.get("summary") or item.get("description") or ""
    ).strip()
    if not title and not subtitle:
        return None
    try:
        index = int(item.get("index") or 0)
    except (TypeError, ValueError):
        index = 0
    return {
        "index": index or fallback_index,
        "start_ms": start,
        "end_ms": end,
        "title": title,
        "subtitle": subtitle,
    }


def normalize_slots(slots: Sequence[Any]) -> list[dict[str, Any]]:
    """规整并按起点升序排好；序号缺省时按顺序补 1、2、3…

    **排序会重编号**：调用方传进来的 index 可能来自原始章节树（跳号、倒序），
    观众看到的必须是 01、02、03 连续——空降简介里出现「05、09、12」会让人以为
    漏了章节。所以这里先按时间排，再按排好的顺序覆盖 index。
    """
    rows: list[dict[str, Any]] = []
    for position, raw in enumerate(slots or []):
        row = _chapter_fields(raw, position + 1)
        if row is not None:
            rows.append(row)
    rows.sort(key=lambda row: (row["start_ms"], row["end_ms"]))
    for order, row in enumerate(rows):
        row["index"] = order + 1
    return rows


def sanitize_bilibili_title(title: str, max_len: int = BILIBILI_CHAPTER_TITLE_MAX) -> str:
    """将章节标题规整为单行并限制在 B 站章节上限（默认 ≤ 16 字符）内。

    截断后顺手去掉末尾悬空标点（如 `、`，`，`），避免出现「虚拟漫游与、」这类半截尾巴；
    若整段都是标点导致清理为空，则兜底取原串前 ``max_len`` 字。
    """
    limit = max(1, int(max_len))
    cleaned = _WS_COLLAPSE.sub(" ", str(title or "").replace("\r", " ").replace("\n", " ")).strip()
    if len(cleaned) <= limit:
        return cleaned
    clipped = cleaned[:limit].rstrip(_TRAILING_PUNCT)
    return clipped or cleaned[:limit].strip()


def analyze_bilibili_chapters(
    slots: Sequence[Any],
    *,
    max_title_len: int = BILIBILI_CHAPTER_TITLE_MAX,
    min_gap_ms: int = BILIBILI_CHAPTER_MIN_GAP_MS,
    max_count: int = BILIBILI_CHAPTER_MAX_COUNT,
) -> dict[str, int]:
    """检查章节列表是否触碰 B 站规则（超长截断数、间隔不足 5 秒数、超限章数）。"""
    rows = normalize_slots(slots)
    limit = max(1, int(max_title_len))
    gap_floor = max(0, int(min_gap_ms))
    count_limit = max(1, int(max_count))
    truncated = 0
    short_gaps = 0
    prev_start: int | None = None
    for row in rows:
        raw_title = _WS_COLLAPSE.sub(" ", str(row["title"] or row["subtitle"] or "")).strip()
        if len(raw_title) > limit:
            truncated += 1
        start = int(row["start_ms"])
        if prev_start is not None and (start - prev_start) < gap_floor:
            short_gaps += 1
        prev_start = start
    return {
        "truncated_count": truncated,
        "short_gap_count": short_gaps,
        "max_count": count_limit,
        "over_limit_count": max(0, len(rows) - count_limit),
    }


def format_bilibili_chapters(
    slots: Sequence[Any],
    *,
    include_subtitle: bool = False,
    max_title_len: int = BILIBILI_CHAPTER_TITLE_MAX,
) -> str:
    """B 站章节文本编辑器可直接粘贴的格式：每行 ``MM:SS 标题``（标题严格 ≤ 16 字）。

    B 站投稿页「章节文本编辑器」硬要求「章节名称字数不超过 16 字」，因此默认
    **不拼接副标题**，且对已有超长标题按 ``max_title_len`` 安全截断（副标题仍
    保留用于画面 HUD 卡片）。仅在调用方显式传 ``include_subtitle=True`` 时才按
    ``MM:SS 标题｜副标题`` 输出。

    没有任何章节时返回空串（调用方据此不生成文件、不写返回字段）。
    """
    lines: list[str] = []
    for row in normalize_slots(slots):
        stamp = timecode(int(row["start_ms"]))
        raw_title = row["title"] or row["subtitle"]
        title = sanitize_bilibili_title(raw_title, max_len=max_title_len)
        head = f"{stamp} {title}".rstrip()
        if include_subtitle and row["subtitle"] and row["title"]:
            head = f"{head}｜{row['subtitle']}"
        lines.append(head)
    return "\n".join(lines)


def chapter_rows(slots: Sequence[Any], total_duration_ms: int = 0) -> list[dict[str, Any]]:
    """给前端/任务结果用的章节列表（时间码已格式化）。

    ``end_ms`` 缺失或非正时，用**下一章的起点**补；最后一章用 ``total_duration_ms``
    补。两者都没有就留 0，前端据此知道「这条只有起点」。
    """
    rows = normalize_slots(slots)
    total = max(0, int(total_duration_ms or 0))
    out: list[dict[str, Any]] = []
    for order, row in enumerate(rows):
        end = int(row["end_ms"])
        if end <= int(row["start_ms"]):
            if order + 1 < len(rows):
                end = int(rows[order + 1]["start_ms"])
            elif total > int(row["start_ms"]):
                end = total
            else:
                end = int(row["start_ms"])
        out.append(
            {
                "index": int(row["index"]),
                "start_ms": int(row["start_ms"]),
                "end_ms": int(end),
                "timecode": timecode(int(row["start_ms"])),
                "title": row["title"],
                "subtitle": row["subtitle"],
            }
        )
    return out


def build_ffmetadata(slots: Sequence[Any], total_duration_ms: int = 0) -> str:
    """生成 FFmpeg `FFMETADATA1` 章节文本。

    格式（`ffmpeg -i meta.txt -i in.mp4 -map_metadata 1 out.mp4` 认的那套）：

    ```
    ;FFMETADATA1
    [CHAPTER]
    TIMEBASE=1/1000
    START=0
    END=204000
    title=第一章
    ```

    ``TIMEBASE=1/1000`` 让 START/END 直接用毫秒整数，不必做分数运算——换成
    ``1/1000000`` 之类虽然也能工作，但一旦有人手工改这个文件就会算错数量级。

    转义只做 ``=`` ``;`` ``#`` 与反斜杠四种。**换行不转义**：FFMETADATA1 没有
    「行内换行」的写法，真出现换行只能把标题压成一行——所以这里先把标题里的
    换行替换成空格，而不是生成一个自己都解析不了的文件。

    没有任何章节、或全部章节时长为零时返回空串：ffmpeg 拿到一个只有头的
    ffmetadata 会报「章节为空」，不如干脆不写。
    """
    rows = chapter_rows(slots, total_duration_ms)
    blocks: list[str] = []
    for row in rows:
        start = int(row["start_ms"])
        end = int(row["end_ms"])
        if end <= start:
            continue
        title = _escape_ffmeta(row["title"] or row["subtitle"])
        blocks.append(f"[CHAPTER]\nTIMEBASE=1/1000\nSTART={start}\nEND={end}\ntitle={title}")
    if not blocks:
        return ""
    return ";FFMETADATA1\n" + "\n".join(blocks) + "\n"


def _escape_ffmeta(text: str) -> str:
    """按 FFMETADATA1 规则转义。顺序敏感：反斜杠必须**先**替换。

    反过来做的话，`title=A=B` 先变成 `A\\=B`，再被反斜杠那条规则变成
    `A\\\\=B`，多出一层转义，ffmpeg 读出来是 `A\\=B`——标题里凭空多个反斜杠。
    """
    out = str(text or "").replace("\r", " ").replace("\n", " ").strip()
    for raw, escaped in _FFMETA_ESCAPES:
        out = out.replace(raw, escaped)
    return out


def write_chapters_text(path: str, slots: Sequence[Any]) -> str:
    """把空降简介写到 ``.chapters.txt``。返回写入的路径；无内容时不建文件。

    用 UTF-8 **无 BOM**：B 站简介框粘贴时带 BOM 会在开头出现一个看不见的字符，
    有的人能忍、有的人会看到「第」字前面多一格。
    """
    text = format_bilibili_chapters(slots)
    if not text:
        return ""
    target = Path(str(path))
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text + "\n", encoding="utf-8")
    return str(target)


def write_ffmetadata(path: str, slots: Sequence[Any], total_duration_ms: int = 0) -> str:
    """把章节元数据写到临时文件。返回路径；无内容时返回空串（调用方据此不挂输入）。"""
    text = build_ffmetadata(slots, total_duration_ms)
    if not text:
        return ""
    target = Path(str(path))
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")
    return str(target)
