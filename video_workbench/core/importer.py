"""本地导入（P1-05）。

**导入不搬文件。** 用户的素材往往已经在素材盘/剪辑工程里排好了目录，把 4GB 的
``.mov`` 复制一份到 ``media_root`` 会吃掉双倍空间，而且从此"改哪个"都说不清。
所以：**原文件留在原地**（路径记进 asset），``media_root`` 下只建这一集的
「衍生品目录」（frames/clips/export/logs）。

**同名 SRT 直接认。** 有字幕就不该再花 40 分钟转录。找到字幕时项目直接进
``stage=subtitle``（待校对），没有就 ``stage=new``（待转录）——这个判断只做一次，
后面所有页面看的都是同一个 stage。

**重复导入静默跳过。** 用户会把整个文件夹拖两次。第二次不该报错，也不该多出
第二条项目——按「视频绝对路径」判重。

**拖拽探测只读**（``probe_drop``，D14 §14.1）：「用户把东西拖进窗口」这个动作
发生在**任何导入决定之前**。所以它只回答"这几条路径里有哪些文件、各是什么类型"，
不写库、不建目录、不搬文件、不抛错——路径不存在或读不出来一律记进 ``rejected``。
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Callable, Iterable

from ..app.errors import WBError
from .layout import allocate
from .probe import (
    SUBTITLE_EXTS,
    VIDEO_EXTS,
    is_video,
    make_thumbnail,
    probe_file,
    sibling_subtitles,
)

Prober = Callable[[Path], Any]
ThumbMaker = Callable[..., Any]

MAX_DEPTH = 8
MAX_ENTRIES = 5000


def _is_link_or_junction(entry: os.DirEntry[str]) -> bool:
    try:
        if entry.is_symlink():
            return True
    except OSError:
        return True
    is_junction = getattr(os.path, "isjunction", None)
    if callable(is_junction):
        try:
            if is_junction(entry.path):
                return True
        except OSError:
            return True
    return False


def scan_folder(
    folder: str | Path,
    recursive: bool = True,
    *,
    max_depth: int = MAX_DEPTH,
    max_entries: int = MAX_ENTRIES,
) -> list[Path]:
    """列出文件夹里的视频，受深度与条目双上限保护，且绝不跟随循环符号链接。"""
    root = Path(folder)
    if not root.exists():
        raise WBError("NOT_FOUND", "目录不存在", str(root))
    if not root.is_dir():
        return []
    limit_depth = max(0, int(max_depth))
    if not recursive:
        limit_depth = min(1, limit_depth)
    limit_entries = max(0, int(max_entries))
    if limit_depth <= 0 or limit_entries <= 0:
        return []

    files: list[Path] = []
    visited = 0
    seen_dirs: set[str] = set()
    try:
        seen_dirs.add(str(root.resolve()).lower())
    except OSError:
        seen_dirs.add(str(root).lower())

    queue: list[tuple[Path, int]] = [(root, 0)]
    while queue and visited < limit_entries:
        current, depth = queue.pop(0)
        try:
            with os.scandir(current) as scan:
                entries = sorted(scan, key=lambda entry: entry.name.lower())
        except OSError:
            continue
        subdirs: list[tuple[Path, int]] = []
        for entry in entries:
            if visited >= limit_entries:
                break
            visited += 1
            if _is_link_or_junction(entry):
                continue
            try:
                if entry.is_dir(follow_symlinks=False):
                    child_depth = depth + 1
                    if child_depth < limit_depth:
                        child_path = Path(entry.path)
                        try:
                            key = str(child_path.resolve()).lower()
                        except OSError:
                            key = str(child_path).lower()
                        if key not in seen_dirs:
                            seen_dirs.add(key)
                            subdirs.append((child_path, child_depth))
                    continue
                if entry.is_file(follow_symlinks=False):
                    path = Path(entry.path)
                    if is_video(path):
                        files.append(path)
            except OSError:
                continue
        queue.extend(subdirs)
    return sorted(files, key=lambda p: (str(p.parent).lower(), p.name.lower()))


def resolve_inputs(paths: Iterable[str | Path], recursive: bool = True) -> list[Path]:
    """把"若干个文件/文件夹"摊平成视频文件列表。目录递归展开，非视频忽略。"""
    out: list[Path] = []
    seen: set[str] = set()
    for raw in paths:
        item = Path(str(raw))
        candidates = (
            scan_folder(item, recursive) if item.is_dir() else ([item] if is_video(item) else [])
        )
        for path in candidates:
            key = str(path.resolve()).lower()
            if key not in seen:
                seen.add(key)
                out.append(path)
    return out


def import_videos(
    paths: Iterable[str | Path],
    *,
    media_root: str | Path,
    repo: Any,
    prober: Prober | None = None,
    thumbs: ThumbMaker | None = None,
    make_thumbs: bool = True,
    recursive: bool = True,
) -> dict[str, Any]:
    """把一批本地视频收进素材库。返回导入结果清单（成功/跳过/失败都记）。"""
    files = resolve_inputs(paths, recursive=recursive)
    if not files:
        raise WBError("VALIDATION", "没有找到视频文件")

    imported: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []
    failed: list[dict[str, Any]] = []

    for video in files:
        absolute = str(video.resolve())
        try:
            existing = _find_by_path(repo, absolute)
            if existing:
                skipped.append({"path": absolute, "reason": "已导入", "project_id": existing["id"]})
                continue

            layout = allocate(media_root, up_name="本地导入", title=video.stem).ensure()
            info = None
            if prober is not None:
                try:
                    info = prober(video)
                except Exception:  # noqa: BLE001 —— 读不出信息也允许入库，只是少了时长
                    info = None

            subtitles = sibling_subtitles(video)
            project = repo.project_create(
                title=video.stem,
                source_kind="local",
                root_dir=str(layout.root),
                stage="subtitle" if subtitles else "new",
                status="ready",
            )
            repo.asset_upsert(
                project["id"],
                "source",
                absolute,
                bytes=video.stat().st_size,
                **(_probe_fields(info) if info is not None else {}),
            )
            for sub in subtitles:
                repo.asset_upsert(project["id"], "subtitle", str(sub.resolve()), language="zh")

            thumb = None
            if make_thumbs and thumbs is not None:
                try:
                    thumb = thumbs(video, layout.root)
                except Exception:  # noqa: BLE001
                    thumb = None

            imported.append(
                {
                    "project_id": project["id"],
                    "path": absolute,
                    "root": str(layout.root),
                    "stage": project.get("stage"),
                    "subtitles": [str(s) for s in subtitles],
                    "thumb": str(thumb) if thumb else "",
                }
            )
        except WBError as exc:
            failed.append({"path": absolute, "code": exc.code, "message": exc.message})
        except Exception as exc:  # noqa: BLE001 —— 单个文件失败不能中断整批
            failed.append({"path": absolute, "code": "INTERNAL", "message": str(exc)})

    return {
        "imported": imported,
        "skipped": skipped,
        "failed": failed,
        "total": len(files),
    }


# --------------------------------------------------------------- 拖拽探测（D14 §14.1）

#: 拖拽探测里**只在这里定义一次**的分类扩展名。``video`` / ``subtitle`` 不写在这里：
#: 它们必须复用 ``core/probe.py`` 的 ``VIDEO_EXTS`` / ``SUBTITLE_EXTS``（D14 §14.1
#: 语义冻结第 2 条要求分类元组只有一个 owner）。音频/图片没有既有 owner，所以落在
#: 本模块，供 ``probe_drop`` 与判据共用——不许在测试里再抄一份当产品口径。
AUDIO_EXTS = (".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".wma", ".aif", ".aiff")
IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tif", ".tiff", ".heic", ".avif")

#: 探测结果里的分类取值，与 ``desktop/shared/ipc-contract.ts`` 的 ``FsProbeDropKind`` 同集。
PROBE_KINDS = ("video", "audio", "subtitle", "image", "other")

PROBE_DROP_MAX_DEPTH = MAX_DEPTH
PROBE_DROP_MAX_ENTRIES = MAX_ENTRIES


def classify_suffix(suffix: str) -> str:
    """按扩展名分类（大小写不敏感）。认不出的归 ``other``。

    ``other`` 不是"扔掉"：前端要显示"这个文件拖进来也不会用"，所以它必须被列出来
    而**不是**进 ``rejected``。``rejected`` 只留给真正读不到的东西。
    """
    ext = str(suffix or "").lower()
    if ext in VIDEO_EXTS:
        return "video"
    if ext in AUDIO_EXTS:
        return "audio"
    if ext in SUBTITLE_EXTS:
        return "subtitle"
    if ext in IMAGE_EXTS:
        return "image"
    return "other"


def probe_drop(
    paths: Iterable[str | Path],
    *,
    max_depth: int = PROBE_DROP_MAX_DEPTH,
    max_entries: int = PROBE_DROP_MAX_ENTRIES,
) -> dict[str, Any]:
    """探测一批被拖进窗口的路径，返回 ``FsProbeDropResult`` 形状的清单。

    契约真源是 ``docs/decisions-desktop-pro-redesign.md`` 的 D14 §14.1，这里逐条对齐：

    * 目录**递归展开**，``path`` 一律是 ``Path.resolve()`` 之后的绝对规范路径。
    * 分类只按扩展名（大小写不敏感）；``video`` / ``subtitle`` 复用 ``core/probe.py``
      的元组，音频/图片用本模块的 ``AUDIO_EXTS`` / ``IMAGE_EXTS``。
    * **容忍缺失**：不存在 / 既非文件也非目录 / ``stat`` 失败，一律进 ``rejected`` 并带
      ``reason``，**绝不抛**。拖到一半被删掉是正常用户场景，不是异常。
    * **防爆上限**：深度与条目双闸。触顶的那个根路径进 ``rejected``，``reason`` 里
      能看出是哪一把闸，绝不静默丢弃。
    * **只读**：不写库、不建目录、不搬文件；同输入两次调用结果逐字一致。
    * 去重按 ``resolve()`` 后的小写路径，所以「文件 + 它的父目录」一起传只出现一次。

    空输入返回 ``{"files": [], "rejected": []}``——由 RPC 层决定要不要报参数错误。
    """
    files: list[dict[str, Any]] = []
    rejected: list[dict[str, Any]] = []
    seen_files: set[str] = set()
    seen_rejects: set[str] = set()

    for raw in paths:
        text = str(raw or "").strip()
        if not text:
            continue
        target = Path(text)
        try:
            resolved = target.resolve()
        except (OSError, ValueError) as exc:
            _reject(rejected, seen_rejects, text, f"路径无法解析：{exc}")
            continue
        try:
            is_dir = resolved.is_dir()
            is_file = resolved.is_file()
        except OSError as exc:
            _reject(rejected, seen_rejects, str(resolved), f"读取失败：{exc}")
            continue
        if is_dir:
            _walk_drop_root(
                resolved,
                files=files,
                rejected=rejected,
                seen_files=seen_files,
                seen_rejects=seen_rejects,
                max_depth=max(0, int(max_depth)),
                max_entries=max(0, int(max_entries)),
            )
        elif is_file:
            _collect_drop_file(
                resolved,
                files=files,
                rejected=rejected,
                seen_files=seen_files,
                seen_rejects=seen_rejects,
            )
        else:
            _reject(rejected, seen_rejects, str(resolved), "路径不存在")

    files.sort(key=lambda item: str(item["path"]).lower())
    rejected.sort(key=lambda item: (str(item["path"]).lower(), str(item["reason"])))
    return {"files": files, "rejected": rejected}


def _walk_drop_root(
    root: Path,
    *,
    files: list[dict[str, Any]],
    rejected: list[dict[str, Any]],
    seen_files: set[str],
    seen_rejects: set[str],
    max_depth: int,
    max_entries: int,
) -> None:
    """广度优先展开一个拖进来的目录，两把闸都是「触顶立刻停 + 记账」。

    用 BFS 而不是递归 ``glob``：遍历顺序决定条目闸截在哪一批——BFS 先收齐浅层的，
    截断处才是"前面那些肯定拿到了"。两把闸各自只记一次 ``rejected``（记的是**被截断
    的那个根路径**，不是第 N 层那个目录），不按文件刷屏。

    **深度闸按"子目录深度"算，根目录算第 0 层**：``max_depth=2`` 表示"根 + 一层子目录"，
    ``max_depth=0`` 表示**根目录本身都不许展开**（根里的文件一个也不收）。
    所以闸必须在 ``os.scandir(root)`` **之前**判——先扫再判会把根里的文件收进 files，
    那就成了"闸没拦住"。
    """
    if max_depth <= 0:
        _reject(
            rejected,
            seen_rejects,
            str(root),
            f"目录嵌套层数超过深度上限 {max_depth} 层，已停止下钻（files 只含截断前的条目）",
        )
        return

    truncated = {"depth": False, "entries": False}
    queue: list[tuple[Path, int]] = [(root, 0)]
    while queue and not truncated["depth"] and not truncated["entries"]:
        current, depth = queue.pop(0)
        try:
            with os.scandir(current) as scan:
                entries = sorted(scan, key=lambda entry: entry.name.lower())
        except OSError as exc:
            _reject(rejected, seen_rejects, str(current), f"读取失败：{exc}")
            continue
        subdirs: list[tuple[Path, int]] = []
        for entry in entries:
            if len(files) >= max_entries:
                truncated["entries"] = True
                break
            try:
                if entry.is_dir(follow_symlinks=False):
                    child_depth = depth + 1
                    if child_depth >= max_depth and _has_entries(entry.path):
                        # 下一层还有东西但已经到闸了：说"深度上限"比说"空目录"诚实。
                        # 注意这一支只看**子目录**：根里直接躺着的文件与深度无关，
                        # 只要还没触顶就该照常收（`test_depth_limit_stops_digging…` 里
                        # `foo.mp4` 与 `b/` 同层，不能因为 `b/` 触顶就漏掉 `foo.mp4`）。
                        # 所以这里只**跳过这条子目录**，不 break：break 会连同一层里
                        # 剩余条目（含普通文件）一起丢掉，那是"闸吃多了"的缺陷。
                        truncated["depth"] = True
                        continue
                    subdirs.append((Path(entry.path), child_depth))
                    continue
                if not entry.is_file(follow_symlinks=False):
                    # 断链、设备文件、管道：不是"用户拖了个坏文件"，只是这里没东西可用。
                    continue
            except OSError:
                continue
            path = Path(entry.path)
            try:
                path = path.resolve()
            except (OSError, ValueError) as exc:
                _reject(rejected, seen_rejects, str(path), f"路径无法解析：{exc}")
                continue
            _collect_drop_file(
                path,
                files=files,
                rejected=rejected,
                seen_files=seen_files,
                seen_rejects=seen_rejects,
            )
        queue.extend(subdirs)
    if truncated["entries"]:
        _reject(
            rejected,
            seen_rejects,
            str(root),
            f"目录条目数超过上限 {max_entries} 条，已停止展开（files 只含截断前的条目）",
        )
    if truncated["depth"]:
        _reject(
            rejected,
            seen_rejects,
            str(root),
            f"目录嵌套层数超过深度上限 {max_depth} 层，已停止下钻（files 只含截断前的条目）",
        )


def _has_entries(path: str | Path) -> bool:
    """这一层里还有没有条目。读不出来按"有"算——宁可在闸上多记一条，也不静默丢。"""
    try:
        with os.scandir(path) as scan:
            return next(iter(scan), None) is not None
    except OSError:
        return True


def _collect_drop_file(
    path: Path,
    *,
    files: list[dict[str, Any]],
    rejected: list[dict[str, Any]],
    seen_files: set[str],
    seen_rejects: set[str],
) -> None:
    """一个文件：去重、分类、读 size。``stat`` 读不出来记 ``rejected``（契约要求 size 必填）。"""
    key = str(path).lower()
    if key in seen_files:
        return
    try:
        size = path.stat().st_size
    except OSError as exc:
        _reject(rejected, seen_rejects, str(path), f"读取失败：{exc}")
        return
    seen_files.add(key)
    files.append(
        {
            "path": str(path),
            "name": path.name,
            "kind": classify_suffix(path.suffix),
            "size": int(size),
        }
    )


def _reject(
    rejected: list[dict[str, Any]],
    seen: set[str],
    path: str,
    reason: str,
) -> None:
    """记账去重：同一条路径同一个原因只说一次（同一目录拖两次不该出现两遍）。"""
    key = f"{str(path).lower()}\x00{reason}"
    if key in seen:
        return
    seen.add(key)
    rejected.append({"path": str(path), "reason": reason})


def _find_by_path(repo: Any, absolute: str) -> dict[str, Any] | None:
    """按资产路径判重。查询走 SQL 而不是把全表拉进内存——素材库迟早会有上千条。"""
    conn = getattr(repo, "conn", None)
    if conn is not None:
        try:
            row = conn.execute(
                "SELECT p.* FROM wb_project p JOIN wb_asset a ON a.project_id=p.id"
                " WHERE a.kind='source' AND a.path=? LIMIT 1",
                (absolute,),
            ).fetchone()
            if row:
                return dict(row)
            return None
        except Exception:  # noqa: BLE001
            pass
    return None


def _probe_fields(info: Any) -> dict[str, Any]:
    fields: dict[str, Any] = {}
    for attr in ("duration_ms", "width", "height", "fps", "vcodec", "acodec"):
        value = getattr(info, attr, None)
        if value not in (None, ""):
            fields[attr] = value
    return fields


def default_import(
    paths: Iterable[str | Path],
    *,
    media_root: str | Path,
    repo: Any,
    ffmpeg_dir: str | None = None,
) -> dict[str, Any]:
    """给 service 用的默认装配：真 ffprobe + 真抽帧。"""
    from ..infra.ffmpeg import FFmpeg

    ff = FFmpeg(prefer_dir=ffmpeg_dir)

    def prober(path: Path) -> Any:
        return probe_file(path, ff)

    def thumbs(path: Path, root: str | Path) -> Any:
        return make_thumbnail(path, root, ff=ff)

    return import_videos(
        paths,
        media_root=media_root,
        repo=repo,
        prober=prober,
        thumbs=thumbs,
        make_thumbs=ff.available,
    )
