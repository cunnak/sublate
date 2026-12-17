"""ASR 模型的注册表、状态、下载与卸载（Batch 2 换血：单文件 GGUF + 新目录）。

**这一版换了下载腿，但没换对外契约。** 上一版走 ``huggingface_hub.snapshot_download``
拉整个仓库快照，代价是：多一个重依赖、进度只能靠轮询目录体积猜、断点续传语义
藏在库内部、镜像切换要绕 endpoint 参数。CrispASR 的每个模型都是**一个文件**，
所以这一版直接用 ``infra/http_download.download_file``：多源顺序回退、``Range`` 断点
续传、字节级实时进度、秒级取消、强制 SHA256。函数签名与返回字典形状**逐字不变**，
``app/service.py``、``core/transcriber.py``、``core/onboard.py`` 一行都不用改。

**新目录。** 所有新版权重落在 ``<models_root>/crispasr/<name>/<filename>``。旧版
的 ``faster-whisper/``、``parakeet/``、``qwen3-asr/``、``lid/``、``vad/``、``cuda/`` 原地不动
（用户可能还想回滚），由 ``scan_legacy_models`` / ``clean_legacy_models`` 单独处置。
**清理只认那六个名字**，绝不递归、绝不碰 ``crispasr/`` 与 ``runtimes/``——后者住着
36 MB 的推理底座，删掉等于让用户的转录当场失效。

**为什么状态判定看文件而不是看目录。** 下载中断会留下 ``.part``：目录存在、文件不
完整，这种「看起来下过」的状态是最坑人的。这里要求那个单文件在位且字节数不低于
登记值的 95% 才叫已下载，真正的完整性由 SHA256 判（下载路径强制校验）。

**伴生组件与引用计数。** Qwen3 的 ForcedAligner 由 1.7B 与 0.6B 共享，Silero VAD
由全部五个主模型共享。卸载时按**共享引用计数**清理——只要还有一个变体在盘上就不
许删，否则另一个变体当场变成孤儿。
"""

from __future__ import annotations

import os
import shutil
from pathlib import Path
from typing import Any, Callable, Iterable

from ..app.errors import WBError

from . import http_download
from .model_catalog import (
    COMPONENT_SPECS as COMPONENT_SPECS,
    DEFAULT_MODEL as DEFAULT_MODEL,
    ENGINE_FASTER_WHISPER as ENGINE_FASTER_WHISPER,
    ENGINE_PARAKEET as ENGINE_PARAKEET,
    ENGINE_QWEN3 as ENGINE_QWEN3,
    ENGINE_WHISPER as ENGINE_WHISPER,
    LEGACY_MODEL_DIRS as LEGACY_MODEL_DIRS,
    MB as MB,
    MODEL_SUBDIR as MODEL_SUBDIR,
    REQUIRED_ALWAYS as REQUIRED_ALWAYS,
    REQUIRED_ANY as REQUIRED_ANY,
    SPECS as SPECS,
    ModelFile as ModelFile,
    ModelSpec as ModelSpec,
    _ALIASES as _ALIASES,
    _BY_NAME as _BY_NAME,
    _label as _label,
    _pinned as _pinned,
    normalize_engine_name as normalize_engine_name,
)


def spec(name: str) -> ModelSpec:
    key = str(name or "").strip().lower()
    key = _ALIASES.get(key, key)
    found = _BY_NAME.get(key)
    if found is None:
        raise WBError(
            "UNSUPPORTED",
            f"不认识的语音模型：{name}",
            "可选：" + "、".join(s.name for s in SPECS),
        )
    return found


def model_dir(models_root: str | os.PathLike[str], name: str) -> Path:
    """模型目录：``<models_root>/crispasr/<name>``。"""
    found = spec(name)
    return Path(models_root) / found.folder / found.name


def model_file_path(models_root: str | os.PathLike[str], name: str) -> Path:
    """单文件权重的绝对路径。CrispASR 每个条目只有一个文件，这里是它唯一的 owner。"""
    found = spec(name)
    return model_dir(models_root, found.name) / found.filename


def _required_files(found: ModelSpec) -> tuple[ModelFile, ...]:
    """spec 自己声明的必需文件（单文件模型恒为一项）。"""
    return found.required_files


def _files_ok(path: Path, found: ModelSpec) -> bool:
    """目录里那个单文件是否「下完了」。"""
    if not path.is_dir():
        return False
    for item in _required_files(found):
        target = path.joinpath(*item.relpath.split("/"))
        try:
            if not target.is_file() or target.stat().st_size < item.min_bytes:
                return False
        except OSError:
            return False
    return True


def dir_size(path: str | os.PathLike[str]) -> int:
    total = 0
    root = Path(path)
    if not root.is_dir():
        return 0
    for base, _dirs, files in os.walk(root):
        for name in files:
            try:
                total += (Path(base) / name).stat().st_size
            except OSError:
                continue
    return total


def is_downloaded(models_root: str | os.PathLike[str], name: str) -> bool:
    """主模型 + 全部伴生都齐了才算已下载。伴生缺一半时转录必然崩在推理里。"""
    found = spec(name)
    if not _files_ok(model_dir(models_root, found.name), found):
        return False
    return all(_files_ok(model_dir(models_root, cid), spec(cid)) for cid in found.companions)


def _component_status(models_root: str | os.PathLike[str], cid: str) -> dict[str, Any]:
    found = spec(cid)
    path = model_dir(models_root, found.name)
    return {
        "name": found.name,
        "label": found.label,
        "approx_bytes": found.size_bytes,
        "approx_label": found.approx_label,
        "downloaded": _files_ok(path, found),
        "bytes_on_disk": dir_size(path),
        "path": str(path),
        "file": str(model_file_path(models_root, found.name)),
        "license": found.license,
    }


def status(models_root: str | os.PathLike[str], name: str) -> dict[str, Any]:
    found = spec(name)
    path = model_dir(models_root, found.name)
    components = [_component_status(models_root, cid) for cid in found.companions]
    main_ok = _files_ok(path, found)
    total_approx = found.size_bytes + sum(c["approx_bytes"] for c in components)
    total_disk = dir_size(path) + sum(c["bytes_on_disk"] for c in components)
    return {
        "name": found.name,
        "label": found.label,
        "note": found.note,
        "engine": found.engine,
        "approx_bytes": found.size_bytes,
        "approx_label": found.approx_label,
        "size_bytes": found.size_bytes,
        "sha256": found.sha256,
        "filename": found.filename,
        "downloaded": main_ok and all(c["downloaded"] for c in components),
        "main_downloaded": main_ok,
        "bytes_on_disk": dir_size(path),
        "path": str(path),
        "file": str(model_file_path(models_root, found.name)),
        "license": found.license,
        "capabilities": dict(found.capabilities),
        "components": components,
        "total_approx_bytes": total_approx,
        "total_approx_label": _label(total_approx),
        "total_bytes_on_disk": total_disk,
    }


def list_status(models_root: str | os.PathLike[str], engine: str = "") -> list[dict[str, Any]]:
    """设置页的模型清单。``engine`` 非空时只列那个引擎的行。

    ``engine`` 先经 ``normalize_engine_name``：老配置里的 ``faster-whisper`` 与新的
    ``whisper`` 必须列出同一批行，否则用户改了配置反而看不到自己的模型。
    """
    want = normalize_engine_name(engine)
    rows = [status(models_root, s.name) for s in SPECS]
    if not want or want == "auto":
        return rows
    return [row for row in rows if row["engine"] == want]


def downloaded_engines(models_root: str | os.PathLike[str]) -> set[str]:
    """本地至少有一个引擎的模型是完整的。自动路由只在这个集合里决策。"""
    return {s.engine for s in SPECS if is_downloaded(models_root, s.name)}


def _prune_parent(path: Path, root: Path | None = None) -> None:
    """上层目录空了就一起收掉，别在用户目录里留一串空壳。

    ``root`` 是底线：``<models_root>/crispasr`` 本身不删（它是新版固定落点，
    删了下次下载要重建，而「目录消失」在排障时看不出是产品行为还是用户手滑）。
    """
    parent = path.parent
    try:
        if root is not None and parent == root:
            return
        if parent.is_dir() and not any(parent.iterdir()):
            parent.rmdir()
    except OSError:
        pass


def remove(models_root: str | os.PathLike[str], name: str) -> dict[str, Any]:
    """卸载一个模型，并按共享引用计数清理它的伴生组件。

    Aligner 是 1.7B 与 0.6B 共用的。只删主模型不管伴生，会让另一个变体变成孤儿；
    无条件连伴生一起删，又会在用户只卸 1.7B 时把 0.6B 弄坏。所以判据是
    「还有没有别的 spec 既引用它、又**真的还能用**」。

    **判据必须是 ``_files_ok``，不是目录存在。** 用户取消过一次 0.6B 的下载，
    盘上就留下一个空壳目录；拿 ``path.exists()`` 当「还在用」，卸载 1.7B 时那 940 MB
    的 Aligner 会被永久留下——它既没主模型配它，也没有任何界面入口能删掉它。
    """
    found = spec(name)
    base = Path(models_root) / found.folder
    path = model_dir(models_root, found.name)
    removed_companions: list[str] = []
    freed = 0
    removed = False
    if path.exists():
        freed += dir_size(path)
        shutil.rmtree(path, ignore_errors=True)
        _prune_parent(path, base)
        removed = True
    for cid in found.companions:
        still_used = any(
            cid in other.companions and _files_ok(model_dir(models_root, other.name), other)
            for other in SPECS
            if other.name != found.name
        )
        if still_used:
            continue
        comp_path = model_dir(models_root, cid)
        if not comp_path.exists():
            continue
        freed += dir_size(comp_path)
        shutil.rmtree(comp_path, ignore_errors=True)
        _prune_parent(comp_path, base)
        removed_companions.append(cid)
    return {
        "name": found.name,
        "removed": removed,
        "bytes_freed": freed,
        "removed_companions": removed_companions,
    }


Progress = Callable[[float, str], None]
Cancel = Callable[[], bool]


#: 两个候选端点。放在模块级是为了让测试与设置页有同一个真源。
#: 真正的 URL 拼接在 ``http_download.hf_file_urls``——**这里不抄第二份**。
HF_MIRROR_ENDPOINT = http_download.HF_MIRROR_ENDPOINT
HF_OFFICIAL_ENDPOINT = http_download.HF_OFFICIAL_ENDPOINT


def _hf_endpoint(mirror: str = "mirror") -> str:
    """解析本次下载该用的主端点（只用于错误文案，不参与 URL 拼接）。

    优先级：**显式 ``HF_ENDPOINT`` 环境变量 > 配置项**。用户手设的环境变量
    永远赢——那是排障时最后的手段，配置不该覆盖它。
    """
    explicit = (os.environ.get("HF_ENDPOINT") or "").strip()
    if explicit:
        return explicit
    if str(mirror or "").strip().lower() == "official":
        return HF_OFFICIAL_ENDPOINT
    return HF_MIRROR_ENDPOINT


def _sha256_of(path: Path) -> str:
    return http_download.sha256_file(path)


def verify_checksums(models_root: str | os.PathLike[str], name: str) -> dict[str, Any]:
    """核对 spec 里声明的 SHA256。只读；不匹配的文件**不会**被删。

    下载路径自己会删掉坏文件再报错，那是写入语义；这个函数是给排障与验收用的
    只读探针。
    """
    found = spec(name)
    path = model_dir(models_root, found.name)
    checked = 0
    mismatched: list[str] = []
    missing: list[str] = []
    for item in _required_files(found):
        if not item.sha256:
            continue
        target = path.joinpath(*item.relpath.split("/"))
        if not target.is_file():
            missing.append(item.relpath)
            continue
        checked += 1
        try:
            actual = _sha256_of(target)
        except OSError:
            missing.append(item.relpath)
            continue
        if actual.lower() != item.sha256.lower():
            mismatched.append(item.relpath)
    return {
        "name": found.name,
        "ok": not mismatched and not missing,
        "checked": checked,
        "mismatched": mismatched,
        "missing": missing,
    }


def _download_one(
    models_root: str | os.PathLike[str],
    found: ModelSpec,
    *,
    model_mirror: str,
    timeout: float | None,
    progress: Progress | None,
    cancel: Cancel | None,
    ratio_base: float,
    ratio_span: float,
    extra_mirrors: Iterable[str] = (),
) -> None:
    """下载一个单文件条目（多源回退 + 断点续传 + SHA256 全在这一层）。"""
    target = model_file_path(models_root, found.name)
    target.parent.mkdir(parents=True, exist_ok=True)
    if _files_ok(model_dir(models_root, found.name), found):
        return

    urls = http_download.hf_file_urls(
        found.repo,
        found.filename,
        mirror=model_mirror,
        extra_mirrors=tuple(found.mirrors) + tuple(extra_mirrors),
    )

    def relay(ratio: float, text: str) -> None:
        if progress is None:
            return
        progress(round(ratio_base + max(0.0, min(1.0, ratio)) * ratio_span, 3), text)

    try:
        http_download.download_file(
            urls,
            target,
            sha256=found.sha256,
            min_bytes=int(found.size_bytes * 0.95),
            expected_bytes=found.size_bytes,
            progress=relay,
            cancel=cancel,
            timeout=float(timeout or 30.0),
        )
    except WBError as exc:
        if exc.code in ("CANCELED", "VALIDATION"):
            raise
        # ``WBError`` 的 detail 是**一个字符串**，不是可展开的列表。把下载器给的原文
        # 与我们的补救建议拼成多行——原文必须在，用户报障时要靠它定位是哪个源挂了。
        detail = "\n".join(
            [item for item in (str(exc.detail or "").strip(),) if item]
            + [
                f"可手动把文件放到：{target}",
                "或把设置页的 transcribe.model_mirror 换成 official"
                f"（当前端点：{_hf_endpoint(model_mirror)}）",
            ]
        )
        raise WBError("NETWORK", f"模型下载失败：{found.name}", detail) from exc

    if not _files_ok(model_dir(models_root, found.name), found):
        raise WBError(
            "NETWORK",
            "模型下载不完整",
            f"缺 {found.filename}（或体积不足），目录：{model_dir(models_root, found.name)}",
        )


def download(
    models_root: str | os.PathLike[str],
    name: str,
    *,
    progress: Progress | None = None,
    cancel: Cancel | None = None,
    poll_seconds: float = 0.5,
    timeout: float | None = None,
    model_mirror: str = "mirror",
    extra_mirrors: Iterable[str] = (),
) -> dict[str, Any]:
    """下载一个模型（含缺失的伴生组件）。同步阻塞，调用方负责放到 worker 线程里。

    进度是**跨主模型与伴生聚合**的：0.0→1.0 对应「总共还要下多少」，不是每个
    文件各跑一遍 0→1——那样用户会看到进度条反复归零，以为出错了。

    ``poll_seconds`` 保留但**不再使用**：上一版靠轮询目录体积报进度，这一版的
    进度是下载器直接回调的字节数。留着这个参数是为了不让既有调用点与用例报
    TypeError（它们是位置/关键字混传的）。
    """
    _ = poll_seconds
    found = spec(name)
    target = model_dir(models_root, found.name)
    comps = [(cid, spec(cid), model_dir(models_root, cid)) for cid in found.companions]
    main_ok = _files_ok(target, found)
    missing_comps = [(cid, cs, cp) for cid, cs, cp in comps if not _files_ok(cp, cs)]

    if main_ok and not missing_comps:
        if progress:
            progress(1.0, "已下载")
        return {
            "name": found.name,
            "downloaded": True,
            "bytes_on_disk": dir_size(target),
            "path": str(target),
            "cached": True,
            "components": [cid for cid, _cs, _cp in comps],
        }

    jobs: list[ModelSpec] = []
    if not main_ok:
        jobs.append(found)
    jobs.extend(cs for _cid, cs, _cp in missing_comps)
    total_expected = sum(item.size_bytes for item in jobs) or 1

    cursor = 0.0
    for item in jobs:
        span = item.size_bytes / total_expected
        _download_one(
            models_root,
            item,
            model_mirror=model_mirror,
            timeout=timeout,
            progress=progress,
            cancel=cancel,
            ratio_base=cursor,
            ratio_span=span,
            extra_mirrors=extra_mirrors,
        )
        cursor += span

    if progress:
        progress(1.0, "下载完成")
    return {
        "name": found.name,
        "downloaded": True,
        "bytes_on_disk": dir_size(target),
        "path": str(target),
        "cached": False,
        "components": [cid for cid, _cs, _cp in comps],
    }


def resolve_for_use(models_root: str | os.PathLike[str], name: str) -> dict[str, Any]:
    """转录前调用：返回实际要交给引擎的路径（含伴生组件的路径）。

    本地没有就报 ``DEPENDENCY_MISSING``，而不是让引擎自己去连网——它的报错
    信息在离网机器上是超时，用户完全看不出「其实是模型没下」。

    ``path`` 保持「目录」，新增 ``file`` 是那个单文件的绝对路径：CrispASR 的
    ``-m`` 要的是文件，而旧调用点读 ``path`` 当目录用，两个都得在。
    """
    found = spec(name)
    path = model_dir(models_root, found.name)
    companions: dict[str, str] = {}
    companion_files: dict[str, str] = {}
    missing: list[str] = []
    if not _files_ok(path, found):
        missing.append(found.name)
    for cid in found.companions:
        comp_path = model_dir(models_root, cid)
        if _files_ok(comp_path, spec(cid)):
            companions[cid] = str(comp_path)
            companion_files[cid] = str(model_file_path(models_root, cid))
        else:
            missing.append(cid)
    if missing:
        need = found.size_bytes + sum(spec(cid).size_bytes for cid in found.companions)
        raise WBError(
            "DEPENDENCY_MISSING",
            f"语音模型 {found.name} 还没下载（约 {_label(need)}）",
            f"缺：{'、'.join(missing)}。到设置页点下载，或手动放到：{path}",
        )
    return {
        "model": found.name,
        "engine": found.engine,
        "path": str(path),
        "file": str(model_file_path(models_root, found.name)),
        "filename": found.filename,
        "source": "local",
        "companions": companions,
        "companion_files": companion_files,
    }


# --------------------------------------------------------------- 手动导入


def _identify_by_sha(sha: str) -> ModelSpec | None:
    want = str(sha or "").strip().lower()
    if not want:
        return None
    for item in (*SPECS, *COMPONENT_SPECS):
        if item.sha256.lower() == want:
            return item
    return None


def import_local_model(
    models_root: str | os.PathLike[str],
    file_path: str | os.PathLike[str],
    *,
    name: str = "auto",
    progress: Progress | None = None,
) -> dict[str, Any]:
    """把用户手里的单个权重文件收进新目录。**按 SHA256 认件，不按文件名**。

    为什么按字节认：用户手动下载后重命名（``ggml-base (1).bin``）、或者从别的
    镜像拿到同名不同内容的文件都很常见。文件名只能当提示，SHA256 才是身份。

    ``name`` 指定时按该 spec 校验（用户已经知道自己在导什么，报错要能直接说他
    导错了哪一个）；``auto`` 时在全部 8 个条目里按 SHA256 反查。

    校验不通过抛 ``VALIDATION``，**不落盘**：宁可让用户重下一次，也不要在他
    ``models_root`` 里留一个「看起来下好了」的坏文件——那种状态会让状态页显示
    已下载，而转录每次都在推理层炸。
    """
    source = Path(file_path)
    if not source.is_file():
        raise WBError("VALIDATION", "要导入的文件不存在", str(source))

    size = source.stat().st_size
    want_name = str(name or "auto").strip()
    if want_name and want_name.lower() != "auto":
        found = spec(want_name)
        if size != found.size_bytes:
            raise WBError(
                "VALIDATION",
                f"文件大小与 {found.name} 登记值不符",
                f"得到 {size} 字节，应为 {found.size_bytes} 字节（{found.filename}）",
            )
    else:
        found = None

    if progress:
        progress(0.05, "校验文件")
    actual = _sha256_of(source)
    if found is None:
        found = _identify_by_sha(actual)
        if found is None:
            # 第 4 个位置参数是 ``retryable: bool``，**不是**第二个指引串。
            # 传错会同时丢文案 + 把 VALIDATION 标成可重试（重试必然还是同一个哈希）。
            raise WBError(
                "VALIDATION",
                "认不出这个模型文件",
                "\n".join(
                    [
                        f"SHA256={actual}",
                        "支持的模型：" + "、".join(f"{s.name}（{s.filename}）" for s in SPECS),
                    ]
                ),
            )
    elif actual.lower() != found.sha256.lower():
        raise WBError(
            "VALIDATION",
            f"文件校验失败：{found.name}",
            f"SHA256 得到 {actual}，应为 {found.sha256}",
        )

    target = model_file_path(models_root, found.name)
    target.parent.mkdir(parents=True, exist_ok=True)
    if progress:
        progress(0.6, "复制到模型目录")
    # 先写同目录临时名再 os.replace：中途失败不会留一个半截的正式文件，
    # 而「正式文件存在但只有一半」正是 ``_files_ok`` 之外最难查的状态。
    staging = target.with_name(target.name + ".importing")
    try:
        shutil.copyfile(source, staging)
        os.replace(staging, target)
    except OSError as exc:
        try:
            staging.unlink()
        except OSError:
            pass
        raise WBError("VALIDATION", "复制模型文件失败", f"{type(exc).__name__}: {exc}") from exc

    if progress:
        progress(1.0, "导入完成")
    return {
        "name": found.name,
        "filename": found.filename,
        "path": str(target),
        "bytes": size,
        "sha256": actual,
        "engine": found.engine,
        "companions_missing": [
            cid for cid in found.companions if not _files_ok(model_dir(models_root, cid), spec(cid))
        ],
    }


# ----------------------------------------------------------- 旧残留扫描与清理


def _legacy_entry(models_root: str | os.PathLike[str], folder: str) -> dict[str, Any] | None:
    """一个旧目录的实读信息。不存在、不是目录、或是符号链接都返回 ``None``。

    **符号链接一律不认。** 用户可能把 ``models_root/faster-whisper`` 链到别的盘，
    跟着链走会把「删除一个链接」变成「删掉链接指向的真目录」——那是不可逆的
    数据事故，而清理功能只是个省空间的便利。
    """
    path = Path(models_root) / folder
    try:
        if path.is_symlink() or not path.is_dir():
            return None
    except OSError:
        return None
    return {"name": folder, "path": str(path), "bytes": dir_size(path)}


def scan_legacy_models(models_root: str | os.PathLike[str]) -> dict[str, Any]:
    """只读扫描旧版残留目录。**绝不碰 ``crispasr/`` 与 ``runtimes/``。**

    只认 ``LEGACY_MODEL_DIRS`` 里那六个名字，不做递归搜索、不按体积猜、不扫
    ``models_root`` 下的其他任何东西——那是用户的目录，不是我们的。
    """
    items: list[dict[str, Any]] = []
    for folder in LEGACY_MODEL_DIRS:
        found = _legacy_entry(models_root, folder)
        if found is not None:
            items.append(found)
    total = sum(int(item["bytes"]) for item in items)
    return {
        "has_legacy": bool(items),
        "total_bytes": total,
        "total_label": _label(total) if total else "",
        "items": items,
    }


def clean_legacy_models(models_root: str | os.PathLike[str]) -> dict[str, Any]:
    """删除旧版残留目录。**只删 ``scan_legacy_models`` 实读到的那几项。**

    调用方（RPC ``transcribe.legacy.clean``）负责拿用户确认；这一层只负责删，
    并且**每删一个都先重扫一次**——用户可能在确认对话框开着的时候自己动了手，
    也可能有别的进程正在往里写。

    绝不删 ``crispasr/``（新版权重）与 ``runtimes/``（推理底座）：前者是用户的
    下载成果，后者删了转录当场失效。
    """
    removed: list[str] = []
    items: list[dict[str, Any]] = []
    freed = 0
    base = Path(models_root)
    for folder in LEGACY_MODEL_DIRS:
        found = _legacy_entry(base, folder)
        if found is None:
            continue
        path = Path(found["path"])
        try:
            shutil.rmtree(path)
        except OSError:
            # 删不掉（被占用/权限）就如实报告它还在，不要谎报释放了空间。
            continue
        removed.append(folder)
        items.append(found)
        freed += int(found["bytes"])
    return {
        "removed": removed,
        "bytes_freed": freed,
        "bytes_freed_label": _label(freed) if freed else "",
        "items": items,
    }
