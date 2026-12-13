"""B站弹幕：抓取、解析、精选与项目级缓存。

## 这一层干什么

总结的素材以字幕为主，弹幕是"观众反应"这一层：高频弹幕代表情绪高点，时间轴采样
代表节奏推进。两者都是加分项——拿不到就不附，绝不能让总结失败。

## 为什么不直接用 bili_scribe 的 collector

副本 core/summary/summarizer.py 只吃 hot_replies: list[str]，不吃整段弹幕正文；
而这边还需要把原始弹幕落成项目级缓存（danmaku.json），下次生成直接复用。
所以解析与抽样在 WB 侧重写一份**纯标准库**实现：不联网、不引第三方包，字节由
app/service.py 通过既有的 B 站 gateway 取来再交给这里。

## 三种响应形态

B站弹幕接口历史上返回过 raw deflate / gzip / 明文 XML 三种形态，且头部没有可依赖的
标记。inflate 按窗口位逐个尝试，最后才退回"当明文读"——顺序错了会把压缩字节
当 UTF-8 硬解成乱码，再报"没有弹幕"。

## 缓存与降级

<project_root>/danmaku.json 是项目目录里的普通文件，写入走临时文件 + os.replace
的原子替换：总结任务并发跑时，读者只会看到完整的旧版或完整的新版。损坏/空的缓存
按"没有缓存"处理，重新抓取；同目录用户自备的 .xml 弹幕文件优先于公网请求。
"""

from __future__ import annotations

import gzip
import html
import json
import os
import re
import tempfile
import zlib
from collections import Counter
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable, Sequence

#: B站弹幕 XML 接口（oid 传 cid）。
DANMAKU_XML_URL = "https://api.bilibili.com/x/v1/dm/list.so"
#: 项目级缓存文件名。
CACHE_FILENAME = "danmaku.json"
#: 单次附给总结的弹幕硬上限：提示词里这是佐料，400 条已经足够覆盖情绪与节奏。
MAX_ITEMS_CAP = 400
#: 弹幕热度直方图的桶宽（毫秒）：5 秒一桶，既能定位"哪一段热闹"，体积又只有几 KB。
BUCKET_MS = 5_000

_DANMAKU_XML_PATTERN = re.compile(r'<d p="([^"]*)"[^>]*>(.*?)</d>', re.DOTALL)
_TAG_PATTERN = re.compile(r"<[^>]+>")
_SPACE_PATTERN = re.compile(r"\s+")


def _as_int(value: Any, default: int) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def inflate(raw: bytes) -> str:
    """把弹幕接口的响应字节解成 XML 文本（raw deflate / gzip / 明文都认）。

    zlib.MAX_WBITS | 32（= 47）是 zlib/gzip 自动识别；单独再试 gzip 常量是为了
    兼容一些奇怪的封装。全部失败就按 UTF-8 读——明文 XML 走的就是这一支。
    """
    if not raw:
        return ""
    for wbits in (-zlib.MAX_WBITS, zlib.MAX_WBITS | 16, zlib.MAX_WBITS, zlib.MAX_WBITS | 32):
        try:
            return zlib.decompress(raw, wbits).decode("utf-8", "ignore")
        except zlib.error:
            continue
    try:
        return gzip.decompress(raw).decode("utf-8", "ignore")
    except (OSError, EOFError):
        return raw.decode("utf-8", "ignore")


def parse_xml(text: str) -> list[tuple[float, str]]:
    """解析 <d p="...">text</d>，返回 (秒数, 正文)。

    p 的第一段是出现时间（秒，浮点），其余是模式/字号/颜色等，用不到。
    正文先剥标签再 HTML 反转义（&lt;笑&gt; 这类在弹幕里很常见），空行丢掉。
    """
    parsed: list[tuple[float, str]] = []
    for attrs, raw_text in _DANMAKU_XML_PATTERN.findall(text or ""):
        body = html.unescape(_TAG_PATTERN.sub("", raw_text))
        body = _SPACE_PATTERN.sub(" ", body).strip()
        if not body:
            continue
        try:
            seconds = float(attrs.split(",", 1)[0])
        except (ValueError, IndexError):
            seconds = 0.0
        parsed.append((seconds, body))
    return parsed


def parse_bytes(raw: bytes) -> list[tuple[float, str]]:
    """响应字节 → (秒数, 正文) 列表。任何解压/解析异常都退化成空列表。"""
    try:
        return parse_xml(inflate(raw))
    except Exception:  # noqa: BLE001 - 弹幕只是佐料，解析坏了一律当空
        return []


def _stamp(seconds: float) -> str:
    total = int(seconds or 0)
    minutes, secs = divmod(total, 60)
    hours, minutes = divmod(minutes, 60)
    if hours:
        return f"{hours:02d}:{minutes:02d}:{secs:02d}"
    return f"{minutes:02d}:{secs:02d}"


def build_payload(
    parsed: Sequence[tuple[float, str]],
    *,
    cid: int = 0,
    bvid: str = "",
    hot_items: int = 200,
    sample_items: int = 200,
    max_items: int = 800,
) -> dict[str, Any]:
    """精选并组装 danmaku.json 的载荷。

    两部分：重复次数最多的 Top N（情绪高点）+ 沿时间轴均匀抽的 M 条（节奏推进）；
    总条数封顶 min(max_items, 400)——上限是产品纪律，不随配置无限放大。
    hot / sampled 记的是**真正进入 items 的条数**，不是候选数。
    """
    total = len(parsed)
    cap = max(1, min(_as_int(max_items, 800), MAX_ITEMS_CAP))
    hot_n = max(1, _as_int(hot_items, 200))
    sample_n = max(1, _as_int(sample_items, 200))

    counter = Counter(text for _seconds, text in parsed)
    hot = counter.most_common(hot_n)
    step = max(1, total // sample_n) if total else 1
    sampled = list(parsed[::step])[:sample_n] if total else []

    items: list[str] = []
    hot_used = 0
    for text, count in hot:
        if len(items) >= cap:
            break
        label = text if count <= 1 else f"{text}（出现 {count} 次）"
        items.append(label)
        hot_used += 1
    sampled_used = 0
    for seconds, text in sampled:
        if len(items) >= cap:
            break
        items.append(f"[{_stamp(seconds)}] {text}")
        sampled_used += 1
    buckets_5s = build_heat_buckets(parsed, bucket_ms=BUCKET_MS)
    return {
        "cid": _as_int(cid, 0),
        "bvid": str(bvid or ""),
        "fetched_at": datetime.now().isoformat(timespec="seconds"),
        "total": total,
        "hot": hot_used,
        "sampled": sampled_used,
        "items": items,
        "buckets_5s": buckets_5s,
        "has_timeline": bool(buckets_5s),
    }


def build_heat_buckets(
    parsed: Sequence[tuple[float, str]], *, bucket_ms: int = BUCKET_MS
) -> dict[str, int]:
    """弹幕 → 5 秒时间桶直方图（键为桶起点毫秒字符串，值为该桶全量条数）。

    与 clipper.heat_buckets 的区别：这里直接吃解析后的 (秒, 正文) 列表，键用字符串
    （落 JSON 后仍是 "0" / "5000" 这种稳定形状），供总结台与切片台共用同一份热度真源。
    """
    span = max(1_000, int(bucket_ms or BUCKET_MS))
    buckets: dict[str, int] = {}
    for seconds, _text in parsed or []:
        try:
            ms = int(float(seconds) * 1000)
        except (TypeError, ValueError):
            continue
        if ms < 0:
            continue
        slot = (ms // span) * span
        key = str(slot)
        buckets[key] = buckets.get(key, 0) + 1
    return buckets


def cache_path(project_root: str | os.PathLike[str]) -> Path:
    return Path(str(project_root or "")) / CACHE_FILENAME


def read_cache(project_root: str | os.PathLike[str]) -> dict[str, Any] | None:
    """读项目级弹幕缓存。文件不存在、坏 JSON、items 为空都按"没缓存"处理。"""
    if not str(project_root or "").strip():
        return None
    path = cache_path(project_root)
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    items = data.get("items")
    if not isinstance(items, list):
        return None
    clean = [str(item) for item in items if str(item).strip()]
    if not clean:
        return None
    out = dict(data)
    out["items"] = clean[:MAX_ITEMS_CAP]
    out["total"] = _as_int(out.get("total"), len(clean))
    out["hot"] = _as_int(out.get("hot"), 0)
    out["sampled"] = _as_int(out.get("sampled"), 0)
    return out


def write_cache(project_root: str | os.PathLike[str], payload: dict[str, Any]) -> Path:
    """原子写项目级缓存：临时文件落盘 + os.replace，读者永远看不到半截 JSON。"""
    root = Path(str(project_root or ""))
    root.mkdir(parents=True, exist_ok=True)
    path = root / CACHE_FILENAME
    fd, tmp_name = tempfile.mkstemp(prefix=".danmaku-", suffix=".tmp", dir=str(root))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, path)
    finally:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
    return path


def local_xml_file(project_root: str | os.PathLike[str]) -> Path | None:
    """找项目目录里用户自备的弹幕 XML（按文件名排序取第一个像样的）。"""
    if not str(project_root or "").strip():
        return None
    root = Path(str(project_root))
    if not root.is_dir():
        return None
    for candidate in sorted(root.glob("*.xml")):
        try:
            head = candidate.read_bytes()[:8192]
        except OSError:
            continue
        if b"<d p=" in head:
            return candidate
    return None


def read_local_xml(project_root: str | os.PathLike[str]) -> list[tuple[float, str]]:
    path = local_xml_file(project_root)
    if path is None:
        return []
    try:
        return parse_bytes(path.read_bytes())
    except OSError:
        return []


def _read_cache_raw(project_root: str | os.PathLike[str]) -> dict[str, Any] | None:
    """读原始缓存 dict（不像 read_cache 那样要求 items 非空）。

    热度桶可能存在于一份只有 total/buckets 的缓存里；这里只关心文件在不在、
    是不是合法 dict，把"items 是否为空"的判断留给 read_cache。
    """
    if not str(project_root or "").strip():
        return None
    path = cache_path(project_root)
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _buckets_from_cache(data: dict[str, Any]) -> dict[int, int] | None:
    """把缓存里的 buckets_5s 转成 {int: int}；键缺失/非映射返回 None（区别于空桶 {}）。"""
    raw = data.get("buckets_5s")
    if not isinstance(raw, dict):
        return None
    buckets: dict[int, int] = {}
    for key, value in raw.items():
        count = _as_int(value, 0)
        if count <= 0:
            continue
        buckets[_as_int(key, 0)] = count
    return buckets


def load_heat_buckets(
    project_root: str | os.PathLike[str], *, bucket_ms: int = BUCKET_MS
) -> tuple[dict[int, int], int]:
    """加载 5 秒弹幕热度桶。返回 (buckets, total)。

    优先读 danmaku.json 的 buckets_5s；老缓存缺这个键时静默回退读项目目录下本地 .xml
    现算并补写回 danmaku.json（保留既有字段）；两者都没有则返回 ({}, 0)。任何写盘异常
    都不外抛——热度是加分项，拿不到不该阻断选片。
    """
    root = str(project_root or "").strip()
    if not root:
        return {}, 0

    data = _read_cache_raw(root)
    total = _as_int(data.get("total"), 0) if data is not None else 0
    if data is not None:
        cached = _buckets_from_cache(data)
        # 非空桶直接用；空桶且 has_timeline 非真时也要落到本地 .xml 重算，别直接返回空。
        if cached is not None and (cached or bool(data.get("has_timeline"))):
            return cached, total

    parsed = read_local_xml(root)
    if not parsed:
        return {}, total
    buckets_5s = build_heat_buckets(parsed, bucket_ms=bucket_ms)
    if data is not None:
        # 老缓存：保留既有字段，只补 buckets_5s / has_timeline。
        data["buckets_5s"] = buckets_5s
        data["has_timeline"] = bool(buckets_5s)
        backfilled = data
        total = _as_int(data.get("total"), len(parsed))
    else:
        backfilled = build_payload(parsed)
        backfilled["buckets_5s"] = buckets_5s
        backfilled["has_timeline"] = bool(buckets_5s)
        total = len(parsed)
    try:
        write_cache(root, backfilled)
    except OSError:
        pass
    return {int(key): int(count) for key, count in buckets_5s.items()}, total


def summarize_counts(items: Iterable[str]) -> int:
    """给状态探测用的小工具：数 items 里非空条数（不解析正文）。"""
    return sum(1 for item in items if str(item).strip())
