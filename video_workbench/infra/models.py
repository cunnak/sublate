"""ASR 模型的注册表、状态与下载（P2-01；多引擎扩容见 Phase 1）。

**为什么模型不打包。** 方案书 §0 已经定了：`large-v3-turbo` 1.6GB，打进安装包等于让
每个只想剪 30 秒短视频的人都先下载 1.6GB。模型放在用户目录，第一次转录时再要。

**为什么状态判定看文件而不是看目录。** 下载中断会留下半截目录——目录存在但
``model.bin`` 只有 300MB，这种"看起来下过"的状态是最坑人的：用户点了转录，
faster-whisper 报一个 `Unable to open file` 之类的底层错误。这里要求必需文件
齐全才叫已下载。

**为什么下载要能取消且要报进度。** 1.6GB 在没有代理的机器上可能要十几分钟，
不能只给一个转圈。进度是轮询目录体积算出来的（huggingface_hub 的快照下载
不回调字节数），够用且不依赖库的内部实现。

**多引擎之后新增的三件事**（决策档 D3 / D5.4 / D7）：

1. **按引擎分目录**：``<models_root>/<engine>/<model_name>``。Whisper 的子目录
   仍然是 ``faster-whisper``，老用户的缓存一个字节都不用搬。
2. **伴生组件**（隐藏条目，不进 ``list_status`` 顶层）：Qwen3 的 ForcedAligner、
   LID 的 whisper-tiny、Silero VAD。下载主模型时串联下缺失的伴生，卸载时按
   **共享引用计数**清理——1.7B 与 0.6B 共用同一份 Aligner，只要还有一个变体
   在盘上就不许删，否则另一个变体当场变成孤儿。
3. **逐文件 SHA256**：``mccma`` 与 ``valoomba`` 是社区仓，只认字节不认仓库名。
   声明了 sha256 的文件下载完必须核对，不匹配就删掉那个文件再报 NETWORK。

**``_files_ok`` 不再套用 Whisper 的规则。** 旧实现硬编码 ``model.bin >= 20MB``，
那是 Whisper 的专属经验（最小的 tiny 也有 75MB）。sherpa-onnx 的模型文件名、
数量、体积量级都不一样，所以判定下沉到每个 spec 自己声明的 ``required_files``。
"""

from __future__ import annotations

import hashlib
import inspect
import os
import shutil
import threading
import time
from pathlib import Path
from typing import Any, Callable, Iterable

from ..app.errors import WBError

from .model_catalog import (
    COMPONENT_SPECS as COMPONENT_SPECS,
    DEFAULT_MODEL as DEFAULT_MODEL,
    ENGINE_FASTER_WHISPER as ENGINE_FASTER_WHISPER,
    ENGINE_PARAKEET as ENGINE_PARAKEET,
    ENGINE_QWEN3 as ENGINE_QWEN3,
    MB as MB,
    REQUIRED_ALWAYS as REQUIRED_ALWAYS,
    REQUIRED_ANY as REQUIRED_ANY,
    SPECS as SPECS,
    ModelFile as ModelFile,
    ModelSpec as ModelSpec,
    _ALIASES as _ALIASES,
    _BY_NAME as _BY_NAME,
    _WHISPER_ALLOW as _WHISPER_ALLOW,
    _WHISPER_ANY as _WHISPER_ANY,
    _WHISPER_FILES as _WHISPER_FILES,
    _label as _label,
    _pinned as _pinned,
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
    found = spec(name)
    return Path(models_root) / found.folder / found.name


def _required_files(found: ModelSpec) -> tuple[ModelFile, ...]:
    """spec 自己声明的必需文件；没声明就退回旧 Whisper 规则。"""
    if found.required_files:
        return found.required_files
    return _WHISPER_FILES


def _files_ok(path: Path, found: ModelSpec | None = None) -> bool:
    """目录是否"下完了"。没给 spec 时按 Whisper 规则判（老调用点兼容）。"""
    if not path.is_dir():
        return False
    target_spec = found if found is not None else spec("tiny")
    for item in _required_files(target_spec):
        target = path.joinpath(*item.relpath.split("/"))
        try:
            if not target.is_file() or target.stat().st_size < item.min_bytes:
                return False
        except OSError:
            return False
    any_of = target_spec.required_any if found is not None else _WHISPER_ANY
    if any_of and not any(path.joinpath(*n.split("/")).is_file() for n in any_of):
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
        "approx_bytes": found.approx_bytes,
        "approx_label": found.approx_label,
        "downloaded": _files_ok(path, found),
        "bytes_on_disk": dir_size(path),
        "path": str(path),
        "license": found.license,
    }


def status(models_root: str | os.PathLike[str], name: str) -> dict[str, Any]:
    found = spec(name)
    path = model_dir(models_root, found.name)
    components = [_component_status(models_root, cid) for cid in found.companions]
    main_ok = _files_ok(path, found)
    total_approx = found.approx_bytes + sum(c["approx_bytes"] for c in components)
    total_disk = dir_size(path) + sum(c["bytes_on_disk"] for c in components)
    return {
        "name": found.name,
        "label": found.label,
        "note": found.note,
        "engine": found.engine,
        "approx_bytes": found.approx_bytes,
        "approx_label": found.approx_label,
        "downloaded": main_ok and all(c["downloaded"] for c in components),
        "main_downloaded": main_ok,
        "bytes_on_disk": dir_size(path),
        "path": str(path),
        "license": found.license,
        "capabilities": dict(found.capabilities),
        "components": components,
        "total_approx_bytes": total_approx,
        "total_approx_label": _label(total_approx),
        "total_bytes_on_disk": total_disk,
    }


def list_status(models_root: str | os.PathLike[str], engine: str = "") -> list[dict[str, Any]]:
    """设置页的模型清单。``engine`` 非空时只列那个引擎的行。"""
    want = str(engine or "").strip().lower()
    rows = [status(models_root, s.name) for s in SPECS]
    if not want or want == "auto":
        return rows
    return [row for row in rows if row["engine"] == want]


def downloaded_engines(models_root: str | os.PathLike[str]) -> set[str]:
    """本地至少有一个引擎的模型是完整的。自动路由只在这个集合里决策。"""
    return {s.engine for s in SPECS if is_downloaded(models_root, s.name)}


def _prune_parent(path: Path) -> None:
    """上层目录空了就一起收掉，别在用户目录里留一串空壳。"""
    parent = path.parent
    try:
        if parent.is_dir() and not any(parent.iterdir()):
            parent.rmdir()
    except OSError:
        pass


def remove(models_root: str | os.PathLike[str], name: str) -> dict[str, Any]:
    """卸载一个模型，并按共享引用计数清理它的伴生组件。

    Aligner 是 1.7B 与 0.6B 共用的。只删主模型不管伴生，会让另一个变体变成孤儿；
    无条件连伴生一起删，又会在用户只卸 1.7B 时把 0.6B 弄坏。所以判据是
    "还有没有别的 spec 既引用它、又**真的还能用**"。

    **判据必须是 ``_files_ok``，不是目录存在。** 用户取消过一次 0.6B 的下载，
    盘上就留下一个空壳目录；拿 ``path.exists()`` 当"还在用"，卸载 1.7B 时那 1 GB 的
    Aligner 会被永久留下——它既没主模型配它，也没有任何界面入口能删掉它。
    """
    found = spec(name)
    path = model_dir(models_root, found.name)
    removed_companions: list[str] = []
    freed = 0
    removed = False
    if path.exists():
        freed += dir_size(path)
        shutil.rmtree(path, ignore_errors=True)
        _prune_parent(path)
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
        _prune_parent(comp_path)
        removed_companions.append(cid)
    return {
        "name": found.name,
        "removed": removed,
        "bytes_freed": freed,
        "removed_companions": removed_companions,
    }


Progress = Callable[[float, str], None]
Cancel = Callable[[], bool]


# 两个候选端点。放在模块级是为了让测试与设置页有同一个真源。
HF_MIRROR_ENDPOINT = "https://hf-mirror.com"
HF_OFFICIAL_ENDPOINT = "https://huggingface.co"


def _hf_endpoint(mirror: str = "mirror") -> str:
    """解析本次下载该用的端点。

    优先级：**显式 HF_ENDPOINT 环境变量 > 配置项**。用户手设的环境变量
    永远赢——那是排障时最后的手段，配置不该覆盖它。

    ``mirror`` 是默认值（国内直连 huggingface.co 基本必失败），
    ``official`` 给有稳定代理的人用。
    """
    explicit = (os.environ.get("HF_ENDPOINT") or "").strip()
    if explicit:
        return explicit
    if str(mirror or "").strip().lower() == "official":
        return HF_OFFICIAL_ENDPOINT
    return HF_MIRROR_ENDPOINT


def _snapshot_download(
    repo: str,
    target: Path,
    timeout: float | None,
    endpoint: str | None = None,
    allow_patterns: Iterable[str] | None = None,
) -> None:
    from huggingface_hub import snapshot_download  # 延迟导入：没装时状态页还能用

    kwargs: dict[str, Any] = {}
    if endpoint:
        # 显式传 endpoint：**不改全局 HF_ENDPOINT**。改环境变量会让同进程内
        # mirror ↔ official 的切换失效（第二次读到的还是上一次写进去的值）。
        kwargs["endpoint"] = endpoint
    snapshot_download(
        repo_id=repo,
        local_dir=str(target),
        allow_patterns=list(allow_patterns or _WHISPER_ALLOW),
        max_workers=4,
        # 断点续传：huggingface_hub 默认就会绕过已完成的文件
        local_dir_use_symlinks=False,
        **kwargs,
    )


def _accepts(fn: Any, keyword: str) -> bool:
    """``fn`` 接不接受这个关键字参数。

    ``_snapshot_download`` 在既有用例里被换成三种签名的假函数
    （``(repo, target, timeout, endpoint=None)`` 两种、``(repo, target, timeout)``
    一种）。无条件多传一个关键字会把后一种当场打红，所以这里探一下再传。
    """
    try:
        params = inspect.signature(fn).parameters
    except (TypeError, ValueError):  # pragma: no cover - 内建函数拿不到签名
        return True
    if keyword in params:
        return True
    return any(p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values())


def _invoke_snapshot(
    repo: str,
    target: Path,
    timeout: float | None,
    endpoint: str,
    patterns: Iterable[str],
) -> None:
    fn = _snapshot_download
    kwargs: dict[str, Any] = {}
    if _accepts(fn, "endpoint"):
        kwargs["endpoint"] = endpoint
    if _accepts(fn, "allow_patterns"):
        kwargs["allow_patterns"] = list(patterns)
    fn(repo, target, timeout, **kwargs)


def _download_one(
    target: Path,
    found: ModelSpec,
    *,
    endpoint: str,
    timeout: float | None,
    progress: Progress | None,
    cancel: Cancel | None,
    poll_seconds: float,
    ratio_base: float,
    ratio_span: float,
    total_expected: int,
) -> None:
    """跑一次（含镜像回退）快照下载，边轮询目录体积边报进度。"""
    target.mkdir(parents=True, exist_ok=True)
    if _files_ok(target, found):
        return
    patterns = found.allow_patterns or _WHISPER_ALLOW
    candidates = [found.repo, *(m for m in found.mirrors if m != found.repo)]
    last_error: BaseException | None = None
    started = time.time()
    for repo in candidates:
        error: list[BaseException] = []
        done = threading.Event()

        def work(repo_id: str = repo) -> None:
            try:
                _invoke_snapshot(repo_id, target, timeout, endpoint, patterns)
            except BaseException as exc:  # noqa: BLE001 —— 线程里必须兜住
                error.append(exc)
            finally:
                done.set()

        thread = threading.Thread(target=work, name=f"model-dl-{found.name}", daemon=True)
        thread.start()

        while not done.wait(poll_seconds):
            on_disk = dir_size(target)
            if progress:
                ratio = min(0.99, on_disk / max(1, found.approx_bytes))
                progress(
                    round(ratio_base + ratio * ratio_span, 3),
                    f"下载中 {found.name} {on_disk / MB:.0f}MB / 约 {found.approx_label}"
                    f"（总 {total_expected / MB:.0f}MB）",
                )
            if cancel and cancel():
                # 线程没法安全中断，只能不等它；残留文件下次下载会续传，不会白费。
                raise WBError("CANCELED", "已取消模型下载")
            if timeout and time.time() - started > timeout:
                raise WBError(
                    "NETWORK",
                    "模型下载超时",
                    f"已等待 {int(time.time() - started)} 秒",
                )

        if not error:
            return
        last_error = error[0]

    exc = last_error or RuntimeError("没有可用的下载源")
    raise WBError(
        "NETWORK",
        f"模型下载失败：{type(exc).__name__}",
        f"{exc}",
        f"可手动把模型放到：{target}",
        f"或把设置页的 transcribe.model_mirror 换成 official（当前端点：{endpoint}）",
    )


def _sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_checksums(models_root: str | os.PathLike[str], name: str) -> dict[str, Any]:
    """核对 spec 里声明了 sha256 的文件。只读；不匹配的文件**不会**被删。

    下载路径（``download``）自己会删掉坏文件再报错，那是写入语义；这个函数是
    给排障与验收用的只读探针。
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


def _verify_and_scrub(models_root: str | os.PathLike[str], target: Path, found: ModelSpec) -> None:
    """下载完成后核对 sha256；不匹配就删掉那个文件再报 NETWORK。

    为什么删而不是留着：留一个哈希对不上的模型，用户每次转录都会拿到一堆
    莫名其妙的结果，而且"文件在、体积够"会让状态页显示已下载——比报错更难查。
    """
    report = verify_checksums(models_root, found.name)
    if report["ok"]:
        return
    for relpath in report["mismatched"]:
        try:
            target.joinpath(*relpath.split("/")).unlink()
        except OSError:
            pass
    detail = "、".join(report["mismatched"] or report["missing"])
    raise WBError(
        "NETWORK",
        f"模型文件校验失败：{found.name}",
        f"以下文件的 SHA256 与登记值不符，已删除待重下：{detail}（目录：{target}）",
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
) -> dict[str, Any]:
    """下载一个模型（含缺失的伴生组件）。同步阻塞，调用方负责放到 worker 线程里。

    进度是**跨主模型与伴生聚合**的：0.0→1.0 对应"总共还要下多少"，不是每个
    文件各跑一遍 0→1——那样用户会看到进度条反复归零，以为出错了。
    """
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

    # 端点在这里算一次，显式传给 snapshot_download。**不写 os.environ**：
    # 那个写法会让同进程内后续切换 mirror ↔ official 失效（环境变量一旦被写上，
    # _hf_endpoint 的 "显式设置优先" 分支就会读到我们刚写进去的值）。
    endpoint = _hf_endpoint(model_mirror)

    jobs: list[tuple[Path, ModelSpec]] = []
    if not main_ok:
        jobs.append((target, found))
    jobs.extend((cp, cs) for _cid, cs, cp in missing_comps)
    total_expected = sum(item.approx_bytes for _p, item in jobs) or 1

    cursor = 0.0
    for path, item in jobs:
        span = item.approx_bytes / total_expected
        _download_one(
            path,
            item,
            endpoint=endpoint,
            timeout=timeout,
            progress=progress,
            cancel=cancel,
            poll_seconds=poll_seconds,
            ratio_base=cursor,
            ratio_span=span,
            total_expected=total_expected,
        )
        cursor += span
        if not _files_ok(path, item):
            raise WBError(
                "NETWORK",
                "模型下载不完整",
                f"缺 {[f.relpath for f in _required_files(item)]}，目录：{path}",
            )
        _verify_and_scrub(models_root, path, item)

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
    信息在离网机器上是超时，用户完全看不出"其实是模型没下"。
    """
    found = spec(name)
    path = model_dir(models_root, found.name)
    companions: dict[str, str] = {}
    missing: list[str] = []
    if not _files_ok(path, found):
        missing.append(found.name)
    for cid in found.companions:
        comp_path = model_dir(models_root, cid)
        if _files_ok(comp_path, spec(cid)):
            companions[cid] = str(comp_path)
        else:
            missing.append(cid)
    if missing:
        need = found.approx_bytes + sum(spec(cid).approx_bytes for cid in found.companions)
        raise WBError(
            "DEPENDENCY_MISSING",
            f"语音模型 {found.name} 还没下载（约 {_label(need)}）",
            f"缺：{'、'.join(missing)}。到设置页点下载，或手动放到：{path}",
        )
    return {
        "model": found.name,
        "engine": found.engine,
        "path": str(path),
        "source": "local",
        "companions": companions,
    }
