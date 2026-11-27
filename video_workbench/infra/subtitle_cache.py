"""字幕批处理的磁盘缓存：同一批素材跨任务、跨进程只付一次 AI 钱。

## 为什么是「批级」而不是「任务级」

字幕清洗/翻译是按批跑的：一个 20 条视频的合集，术语表、上下文、语气判断都
是**整批共享**的。同一批素材被重开成第二个任务时（改错别字、换语气、补翻几条），
那些整批级的判断完全没变。按内容寻址存一份，第二次开始就是零调用。

## 为什么是文件而不是数据库表

和预读笔记（`infra/notecache.py`）同一条理由：缓存是可以整个删掉的东西，它的
生命周期不该和任务历史绑在一起。删缓存 = 删目录。原子写走
`infra.files.atomic_write_text`，并发写同一个 key 是无害的（内容由 key 决定）。

## 失败一律退化成「没命中」

读不到、JSON 坏了、目录不可写、条目过期——全部按未命中处理，调用方拿到的
永远是「有数据」或 `None`，不需要包 try。缓存坏了最多多花一次 AI 调用，
不该把一次正常的字幕任务变成报错。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import threading
import time
from pathlib import Path
from typing import Any

from .files import atomic_write_text

# 缓存条目格式版本。改了条目结构（不是业务数据）就要升，让旧条目自然不命中。
CACHE_VERSION = 1

# 目录名只允许这些字符：namespace 来自代码常量，但把校验放在这里，
# 以后有人拿用户输入拼 namespace 也不会走出缓存根目录。
_NAMESPACE_SAFE = re.compile(r"[^A-Za-z0-9_-]+")

# 条目文件名固定是 64 位小写 sha256 十六进制。
_KEY_SHAPE = re.compile(r"^[0-9a-f]{64}$")


def _digest(payload: Any) -> str:
    """把任意可 JSON 化的东西压成稳定摘要。

    `sort_keys` 是必须的：同一份 dict 换个插入顺序不该换一个 key，否则
    命中率会莫名其妙地掉。
    """
    text = json.dumps(
        payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str
    )
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class SubtitleCache:
    """按内容寻址的字幕 AI 结果缓存。

    目录结构：`<root>/subtitle-ai/<namespace>/<sha256>.json`。分 namespace
    是因为「上下文提取」「清洗」「翻译」的载荷形状不一样，混在一层里排查时
    分不清谁是谁。
    """

    def __init__(
        self,
        root: str | os.PathLike,
        *,
        ttl_days: float = 7,
        enabled: bool = True,
    ):
        self.root = Path(root) / "subtitle-ai"
        self.ttl_days = ttl_days
        self.enabled = enabled
        self._lock = threading.Lock()
        self.hits = 0
        self.misses = 0

    # ---------------------------------------------------------------- 寻址

    @staticmethod
    def make_key(
        namespace: str,
        *,
        model: str,
        prompt_hash: str,
        payload: Any,
    ) -> str:
        """算出这条结果的地址。

        地址必须覆盖**所有会影响结果的输入**：模型名换了产出会变（同一批字幕
        换个模型就是另一份判断），提示词换了更不能复用，payload 是素材本身。
        反过来，任务 id、时间、路径这类不影响内容的**刻意不进地址**——放进去
        等于把复用率归零。
        """
        return _digest(
            {
                "v": CACHE_VERSION,
                "namespace": namespace,
                "model": model or "",
                "prompt_hash": prompt_hash or "",
                "payload": payload,
            }
        )

    # ---------------------------------------------------------------- 读写

    def _record_hit(self) -> None:
        with self._lock:
            self.hits += 1

    def _record_miss(self) -> None:
        with self._lock:
            self.misses += 1

    def get(self, namespace: str, key: str) -> Any | None:
        """读一条。过期、损坏、读不到都返回 `None`，不抛。"""
        if not self.enabled:
            self._record_miss()
            return None
        path = self._path(namespace, key)
        if path is None:
            self._record_miss()
            return None
        try:
            with open(path, "r", encoding="utf-8") as handle:
                entry = json.load(handle)
        except FileNotFoundError:
            self._record_miss()
            return None
        except (OSError, ValueError):
            # 坏条目留着只会每次都读失败，顺手清掉；清不掉也无所谓。
            self._unlink(path)
            self._record_miss()
            return None
        if not isinstance(entry, dict) or entry.get("v") != CACHE_VERSION:
            self._record_miss()
            return None
        expires_at = entry.get("expires_at")
        if not isinstance(expires_at, (int, float)):
            self._record_miss()
            return None
        if expires_at <= time.time():
            self._unlink(path)
            self._record_miss()
            return None
        self._record_hit()
        return entry.get("data")

    def set(self, namespace: str, key: str, data: Any, *, model: str = "") -> None:
        """写一条。失败只当没写，绝不影响本次任务。"""
        if not self.enabled:
            return
        path = self._path(namespace, key)
        if path is None:
            return
        entry = {
            "v": CACHE_VERSION,
            "namespace": namespace,
            "key": key,
            "model": model or "",
            "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "expires_at": time.time() + float(self.ttl_days) * 86400.0,
            "data": data,
        }
        try:
            atomic_write_text(path, json.dumps(entry, ensure_ascii=False), encoding="utf-8")
        except (OSError, ValueError, TypeError):
            return

    # ---------------------------------------------------------------- 运维

    def stats(self) -> dict[str, Any]:
        """`{files, bytes, expired}`：给设置页显示「缓存占了多少」。"""
        files = 0
        total = 0
        expired = 0
        for path in self._iter_entries():
            try:
                total += path.stat().st_size
            except OSError:
                continue
            files += 1
            if self._is_expired(path):
                expired += 1
        return {"files": files, "bytes": total, "expired": expired}

    def clear(self) -> dict[str, Any]:
        """清空整个字幕缓存，返回删掉的条目数与释放的字节数。"""
        removed = 0
        freed = 0
        for path in list(self._iter_entries()):
            try:
                size = path.stat().st_size
            except OSError:
                size = 0
            if self._unlink(path):
                removed += 1
                freed += size
        # 顺手把空目录收掉，不然删完缓存还留一堆空壳。
        if self.root.exists():
            for folder in sorted(
                (p for p in self.root.rglob("*") if p.is_dir()),
                key=lambda p: len(p.parts),
                reverse=True,
            ):
                try:
                    folder.rmdir()
                except OSError:
                    pass
            try:
                self.root.rmdir()
            except OSError:
                pass
        return {"removed": removed, "freed_bytes": freed}

    def prune_expired(self) -> int:
        """删掉过期（含读不出来）的条目，返回删掉的条数。启动时调一次就够。"""
        removed = 0
        for path in list(self._iter_entries()):
            if self._is_expired(path) and self._unlink(path):
                removed += 1
        return removed

    # ---------------------------------------------------------------- 内部

    def _path(self, namespace: str, key: str) -> Path | None:
        """拼出条目路径；namespace / key 形状不对就返回 `None`（不抛）。"""
        folder = _NAMESPACE_SAFE.sub("_", str(namespace or "")).strip("_")
        if not folder or not _KEY_SHAPE.match(str(key or "")):
            return None
        return self.root / folder / f"{key}.json"

    def _iter_entries(self) -> list[Path]:
        if not self.root.exists():
            return []
        try:
            return [p for p in self.root.rglob("*.json") if p.is_file()]
        except OSError:
            return []

    def _is_expired(self, path: Path) -> bool:
        """读不出 `expires_at` 的条目按过期算：它已经不可用了。"""
        try:
            with open(path, "r", encoding="utf-8") as handle:
                entry = json.load(handle)
        except (OSError, ValueError):
            return True
        if not isinstance(entry, dict) or entry.get("v") != CACHE_VERSION:
            return True
        expires_at = entry.get("expires_at")
        if not isinstance(expires_at, (int, float)):
            return True
        return expires_at <= time.time()

    @staticmethod
    def _unlink(path: Path) -> bool:
        try:
            path.unlink()
        except OSError:
            return False
        return True
