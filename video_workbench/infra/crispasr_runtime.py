"""CrispASR 推理底座管理器：版本锁定、多源下载、安全解压、活体探活与 Vulkan 降级保险丝。

**为什么底座要「按需下载」而不是打进安装包。** 决策档 D0.1 的第三维是主安装包体积：
CrispASR 的 Vulkan 版解压后带 ``ggml-vulkan.dll`` 与整套 Vulkan 运行时，CPU 版带
``openblas.dll``——把它们冻进 Sidecar 等于让每个只用 CPU 的用户白背 36 MB。底座放
``<models_root>/runtimes/crispasr/<variant>/``，与权重目录（``<models_root>/crispasr/``）
物理分开：底座是「可执行文件」，权重是「数据」，两者的升级节奏与校验方式都不同。

**为什么必须有 Vulkan → CPU 的自动降级保险丝。** 实测（决策档 D1.2）：CrispASR 的 Vulkan
版在异常显卡驱动上**不会自己退回 CPU**，而是直接非零退出或枚举不到设备。用户看到的
会是「转录一点就失败」，而真正该做的是换 10 MB 的 CPU 版跑通。所以 ``install_runtime
(variant="auto")`` 在探活失败时会写 ``vulkan_unhealthy`` 并**立刻自动装 CPU 版**——
这不是「多一层兜底」，是把这个已知的驱动生态问题挡在用户视野之外。

**为什么解压要自己写而不是 ``zipfile.extractall``。** ``extractall`` 会忠实还原
``../../evil.exe`` 这种成员名（zip-slip），而底座的 zip 来自多个镜像——包括用户自配的
自托管镜像。所以这里逐成员校验：拒绝绝对路径、拒绝 ``..``、拒绝符号链接，先解到同级临时
目录、确认 ``required_files`` 齐全，再用 ``os.replace`` 原子切换。半截目录比没有目录更糟：
它会让「已安装」判定为真，然后用户点转录得到一个 ``FileNotFoundError``。

**为什么探活要跑 ``--diagnostics`` 而不是猜。** 有 ``vulkan-1.dll`` 不等于有可用设备
（虚拟机、远程桌面、驱动装歪的机器都齐备但没有设备）。真正的判据是让二进制自己枚举一遍，
并且**不传任何联网参数**（``--auto-download`` 之类一律不传）、``stdin=DEVNULL``，
严守决策档 D0.2 的「子进程禁私自联网」。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import stat
import subprocess
import sys
import zipfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Iterable

from ..app.errors import WBError
from .http_download import download_file, sha256_file
from .resources import low_priority_flags

Progress = Callable[[float, str], None]
Cancel = Callable[[], bool]

#: 锁定的上游 Release 标签与仓库。改标签等于换底座，必须同步改 ``RUNTIME_SPECS`` 的
#: 字节数与 SHA256，并重跑 ``import_runtime_zip`` 的真盘验收。
#: 从 Release 标签派生纯版本号，既直接拼 GitHub URL，也避免在产品码里出现第二个裸三段
#: 版本号字面量撞上 ``test_version_owner.py`` 的产品版本单真源锁。
CRISPASR_RELEASE_TAG = "v0.8.60"
CRISPASR_VERSION = CRISPASR_RELEASE_TAG.removeprefix("v")
CRISPASR_REPO = "CrispStrobe/CrispASR"

#: 官方 Release 直链前缀。所有镜像都受同一份 SHA256 约束，镜像只是「换条路取同样的字节」。
RELEASE_BASE = f"https://github.com/{CRISPASR_REPO}/releases/download/{CRISPASR_RELEASE_TAG}"

#: 状态文件名。放在 ``runtimes/crispasr/`` 而不是每个变体目录里：降级状态是**跨变体**的，
#: 写进 vulkan 自己的目录会在切到 cpu 之后读不到它。
STATE_FILENAME = "runtime.json"

#: 变体名常量（别在调用方手写字符串，拼错会变成「未安装」而不是报错）。
VARIANT_VULKAN = "vulkan"
VARIANT_CPU = "cpu"
VARIANT_CPU_LEGACY = "cpu-legacy"


@dataclass(frozen=True)
class RuntimeSpec:
    """一个底座变体的全部锁定信息（逐字对齐决策档 D1.1 的表格）。"""

    variant: str
    filename: str
    #: 官方 Release 上的压缩包字节数。**不叫 ``bytes``**：那是内置类型名，同名属性会
    #: 让 `spec.bytes` 读起来像在取类型对象，也让 IDE/类型检查器误判。
    size_bytes: int
    sha256: str
    required_files: tuple[str, ...]
    label: str


RUNTIME_SPECS: dict[str, RuntimeSpec] = {
    VARIANT_VULKAN: RuntimeSpec(
        variant=VARIANT_VULKAN,
        filename="crispasr-windows-x86_64-vulkan.zip",
        size_bytes=38215129,
        sha256="2cc6efa693eb5bec9cc9bce2d46f4c9e88c6af8d851b571d1f2839358fccdb3d",
        required_files=("crispasr.exe", "ggml-vulkan.dll", "crispasr.dll"),
        label="Vulkan（显卡加速）",
    ),
    VARIANT_CPU: RuntimeSpec(
        variant=VARIANT_CPU,
        filename="crispasr-windows-x86_64-cpu.zip",
        size_bytes=10014052,
        sha256="fb8627056e18729c10128e542eb64792ccf77083c2a4f66a14999b37f1d19cbb",
        required_files=("crispasr.exe", "openblas.dll"),
        label="CPU（需 AVX2）",
    ),
    VARIANT_CPU_LEGACY: RuntimeSpec(
        variant=VARIANT_CPU_LEGACY,
        filename="crispasr-windows-x86_64-cpu-legacy.zip",
        size_bytes=9424919,
        sha256="4b07de82322b5ab40d73e5376a59217867658bab17e11fe5c0eda07d5ca28f34",
        required_files=("crispasr.exe",),
        label="CPU Legacy（无 AVX2 老机器）",
    ),
}

#: SHA256 → 变体。``import_runtime_zip(variant="auto")`` 靠它识别用户手里是哪一个包；
#: 按字节认包而不是按文件名，是因为用户手动下载后重命名（``crispasr (1).zip``）很常见。
_BY_SHA: dict[str, str] = {spec.sha256: spec.variant for spec in RUNTIME_SPECS.values()}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def spec_of(variant: str) -> RuntimeSpec:
    key = str(variant or "").strip().lower()
    found = RUNTIME_SPECS.get(key)
    if found is None:
        raise WBError(
            "VALIDATION",
            f"未知的底座变体：{variant!r}",
            f"可用变体：{sorted(RUNTIME_SPECS)}",
        )
    return found


def runtime_root(models_root: str | os.PathLike[str]) -> Path:
    return Path(models_root) / "runtimes" / "crispasr"


def variant_dir(models_root: str | os.PathLike[str], variant: str) -> Path:
    return runtime_root(models_root) / spec_of(variant).variant


def state_path(models_root: str | os.PathLike[str]) -> Path:
    return runtime_root(models_root) / STATE_FILENAME


def executable_path(models_root: str | os.PathLike[str], variant: str) -> Path:
    """``crispasr.exe`` 的绝对路径。未安装时也返回路径（调用方自己判存在）。"""
    return variant_dir(models_root, variant) / "crispasr.exe"


def _default_state() -> dict[str, Any]:
    return {
        "version": CRISPASR_VERSION,
        "installed": {},
        "variants": {},
        "active_variant": "none",
        "vulkan_unhealthy": False,
        "vulkan_unhealthy_reason": "",
        "first_vulkan_warmup_done": False,
        "gpu_devices": [],
        "probed_at": "",
    }


def _read_state(models_root: str | os.PathLike[str]) -> dict[str, Any]:
    """读状态文件。**坏文件不抛**：底座状态坏掉不该让整个设置页打不开。"""
    state = _default_state()
    path = state_path(models_root)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return state
    if not isinstance(raw, dict):
        return state
    for key, value in raw.items():
        if key in state and isinstance(value, type(state[key])):
            state[key] = value
        elif key in ("vulkan_unhealthy", "first_vulkan_warmup_done"):
            state[key] = bool(value)
        elif key in ("active_variant", "vulkan_unhealthy_reason", "probed_at", "version"):
            state[key] = str(value or "")
        elif key in ("installed", "variants"):
            state[key] = value if isinstance(value, dict) else {}
        elif key == "gpu_devices":
            state[key] = value if isinstance(value, list) else []
    return state


def _write_state(models_root: str | os.PathLike[str], state: dict[str, Any]) -> dict[str, Any]:
    """原子写状态文件：先写 ``.tmp`` 再 ``os.replace``，避免断电留下半个 JSON。"""
    path = state_path(models_root)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(
        json.dumps(state, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    os.replace(tmp, path)
    return state


def is_variant_installed(models_root: str | os.PathLike[str], variant: str) -> bool:
    """变体是否「完整可用」：``required_files`` 逐个存在且非空。

    只看目录存在会把「解压到一半崩了」判成已安装——那是最难查的一种假就绪。
    """
    try:
        spec = spec_of(variant)
    except WBError:
        return False
    root = variant_dir(models_root, spec.variant)
    for name in spec.required_files:
        candidate = root / name
        try:
            if not candidate.is_file() or candidate.stat().st_size <= 0:
                return False
        except OSError:
            return False
    return True


def _installed_map(models_root: str | os.PathLike[str]) -> dict[str, bool]:
    return {name: is_variant_installed(models_root, name) for name in RUNTIME_SPECS}


def _mirror_to_url(base: str, filename: str) -> str:
    """把一个镜像配置项变成直链。支持三种写法：模板、完整直链、前缀目录。"""
    text = str(base or "").strip()
    if not text:
        return ""
    if "{filename}" in text or "{version}" in text:
        try:
            return text.format(filename=filename, version=CRISPASR_VERSION)
        except (KeyError, IndexError, ValueError):
            return f"{text.rstrip('/')}/{filename}"
    if text.lower().endswith(".zip"):
        return text
    return f"{text.rstrip('/')}/{filename}"


def runtime_urls(variant: str, *, extra_mirrors: Iterable[str] = ()) -> list[str]:
    """底座的候选下载源（去重保序）。

    优先级：**``WB_CRISPASR_MIRROR`` 环境变量 > ``extra_mirrors``（配置预留镜像位）>
    GitHub Releases 官方直链**。环境变量排第一是因为它是排障时最后的手段（与
    ``http_download.hf_file_urls`` 对 ``HF_ENDPOINT`` 的口径一致）；官方直链排最后是
    因为国内直连 GitHub Release 大文件基本必失败，让它当兜底而不是主力。

    镜像项既可以是前缀目录（``https://my.mirror/asr``），也可以是带 ``{filename}`` 的
    模板，还可以直接写完整 ``.zip`` 直链——三种写法在 ``_mirror_to_url`` 里归一。
    """
    spec = spec_of(variant)
    candidates: list[str] = []
    env_mirror = (os.environ.get("WB_CRISPASR_MIRROR") or "").strip()
    if env_mirror:
        candidates.append(_mirror_to_url(env_mirror, spec.filename))
    for item in extra_mirrors or ():
        candidates.append(_mirror_to_url(str(item or ""), spec.filename))
    candidates.append(f"{RELEASE_BASE}/{spec.filename}")

    seen: set[str] = set()
    urls: list[str] = []
    for url in candidates:
        if url and url not in seen:
            seen.add(url)
            urls.append(url)
    return urls


def has_vulkan_loader() -> bool:
    """本机是否具备 Vulkan 加载器（只是**必要条件**，不是「有可用显卡」）。

    非 Windows 一律 False 且不抛：底座目前只有 Windows 构建，这里报 True 只会让
    调用方去装一个跑不起来的包。
    """
    if not sys.platform.startswith("win"):
        return False
    windir = os.environ.get("SystemRoot") or os.environ.get("windir") or r"C:\Windows"
    dll = Path(windir) / "System32" / "vulkan-1.dll"
    try:
        if dll.is_file() and dll.stat().st_size > 0:
            return True
    except OSError:
        pass
    try:
        import ctypes

        handle = ctypes.WinDLL("vulkan-1.dll")
    except (OSError, AttributeError, ImportError):
        return False
    return handle is not None


def pick_preferred_variant(
    models_root: str | os.PathLike[str],
    requested_device: str = "auto",
) -> str:
    """按「用户意图 + 硬件 + 历史熔断状态」挑一个变体名。

    顺序：用户显式要 CPU ⇒ ``cpu``；``vulkan_unhealthy`` 已置位 ⇒ ``cpu``（熔断优先于
    硬件探测，否则每次都会重装一个已知跑不起来的 36 MB 包）；有 Vulkan 加载器 ⇒
    ``vulkan``；其余 ⇒ ``cpu``。
    """
    device = str(requested_device or "auto").strip().lower()
    if device == VARIANT_CPU:
        return VARIANT_CPU
    state = _read_state(models_root)
    if bool(state.get("vulkan_unhealthy")):
        return VARIANT_CPU
    if has_vulkan_loader():
        return VARIANT_VULKAN
    return VARIANT_CPU


_DEVICE_RE = re.compile(r"^\s*\[(?P<index>\d+)\]\s+(?P<kind>gpu|igpu)\b(?P<rest>.*)$")
_DEVICE_LOOSE_RE = re.compile(r"^\s*(?P<kind>gpu|igpu)\s+(?P<rest>name=.*)$")
_FIELD_RE = re.compile(r"(name|desc|mem|id)=([^=]*?)(?=\s+(?:name|desc|mem|id)=|$)")
_MEM_RE = re.compile(r"(\d+)\s*/\s*(\d+)")
_VERSION_RE = re.compile(r"(?:crispasr|CrispASR)\s+v?(\d+\.\d+\.\d+)")
_VERSION_KV_RE = re.compile(r"version\s*[:=]\s*v?(\d+\.\d+\.\d+)", re.IGNORECASE)
_BACKENDS_RE = re.compile(r"ggml[_-]?backends?\s*[:=]\s*(.+)", re.IGNORECASE)


def _parse_device(match: re.Match[str], index_fallback: int) -> dict[str, Any]:
    """把一行 ``[0] gpu name=Vulkan0 desc=... mem=7188/7956 MiB id=...`` 拆成字段。

    ``desc`` 里有空格（``NVIDIA GeForce RTX 4060 Laptop GPU``），所以不能按空格切词；
    这里用「下一个键名之前都算值」的 lookahead 逐个抓。
    """
    rest = match.group("rest")
    fields = {key: value.strip() for key, value in _FIELD_RE.findall(rest)}
    raw_index = match.groupdict().get("index")
    try:
        device_index = int(raw_index) if raw_index is not None else index_fallback
    except (TypeError, ValueError):
        device_index = index_fallback
    free_mb = 0
    total_mb = 0
    mem = _MEM_RE.search(fields.get("mem", ""))
    if mem is not None:
        free_mb = int(mem.group(1))
        total_mb = int(mem.group(2))
    return {
        "device_index": device_index,
        "kind": match.group("kind"),
        "name": fields.get("name", ""),
        "desc": fields.get("desc", ""),
        "mem_free_mb": free_mb,
        "mem_total_mb": total_mb,
        "device_id": fields.get("id", ""),
    }


def parse_diagnostics(text: str) -> dict[str, Any]:
    """解析 ``--diagnostics`` 的文本输出。

    单独抽出来是为了能在离线单测里喂真实输出样本（实测样本逐字见文件底部注释与用例），
    不必为了测解析去起一个 36 MB 的二进制。
    """
    body = str(text or "")
    devices: list[dict[str, Any]] = []
    for line in body.splitlines():
        match = _DEVICE_RE.match(line)
        if match is not None:
            devices.append(_parse_device(match, len(devices)))
            continue
        loose = _DEVICE_LOOSE_RE.match(line)
        if loose is not None:
            devices.append(_parse_device(loose, len(devices)))

    version = ""
    found = _VERSION_RE.search(body)
    if found is not None:
        version = found.group(1)
    else:
        kv = _VERSION_KV_RE.search(body)
        if kv is not None:
            version = kv.group(1)

    backends: list[str] = []
    for line in body.splitlines():
        hit = _BACKENDS_RE.search(line)
        if hit is None:
            continue
        for token in re.split(r"[,\s]+", hit.group(1).strip()):
            cleaned = token.strip().strip("[]")
            if cleaned and cleaned not in backends:
                backends.append(cleaned)
    if not backends:
        # 输出里没有显式的 backend 行时按设备类型推断：有 Vulkan 设备必然有 Vulkan 后端，
        # CPU 后端永远在（它是 ggml 的必选后端）。
        if any(item["kind"] in ("gpu", "igpu") for item in devices):
            backends.append("Vulkan")
        backends.append("CPU")

    return {"version": version, "ggml_backends": backends, "gpu_devices": devices}


def _spawn_diagnostics(exe_path: Path, timeout: float) -> tuple[int, str, str, bool]:
    """真跑一次 ``crispasr.exe --diagnostics``，返回 ``(rc, stdout, stderr, timed_out)``。

    抽成模块级函数是为了让离线单测换掉它（``monkeypatch.setattr(module,
    "_spawn_diagnostics", ...)``），而不是去打 ``subprocess.run`` 的全局补丁。

    三条硬约束都在这里：``stdin=DEVNULL``（不许二进制读到我们的管道）、
    ``creationflags=low_priority_flags()``（探活不该抢前台资源、也不许弹窗）、
    **不传任何联网参数**（决策档 D0.2）。
    """
    kwargs: dict[str, Any] = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "timeout": max(0.5, float(timeout)),
    }
    if sys.platform.startswith("win"):
        kwargs["creationflags"] = low_priority_flags()
    try:
        done = subprocess.run(
            [str(exe_path), "--diagnostics"],
            text=True,
            encoding="utf-8",
            errors="replace",
            **kwargs,
        )
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout or ""
        err = exc.stderr or ""
        if isinstance(out, bytes):
            out = out.decode("utf-8", "replace")
        if isinstance(err, bytes):
            err = err.decode("utf-8", "replace")
        return -9, out, err, True
    except OSError as exc:
        return -1, "", f"{type(exc).__name__}: {exc}", False
    return int(done.returncode or 0), done.stdout or "", done.stderr or "", False


def probe_binary(exe_path: str | os.PathLike[str], timeout: float = 15.0) -> dict[str, Any]:
    """活体探活：跑一次 ``--diagnostics`` 并解析版本、后端与设备。

    返回的 ``ok`` 是「二进制真的跑起来了」——**不含**「有没有显卡」这一层判断。
    把两件事混成一个布尔会让 ``cpu`` 变体永远探活失败（它本来就不该有设备）。
    """
    target = Path(exe_path)
    if not target.is_file():
        return {
            "ok": False,
            "rc": -1,
            "version": "",
            "ggml_backends": [],
            "gpu_devices": [],
            "timed_out": False,
            "stdout": "",
            "stderr": "",
            "error": f"找不到可执行文件：{target}",
        }
    rc, out, err, timed_out = _spawn_diagnostics(target, timeout)
    parsed = parse_diagnostics(out + ("\n" + err if err else ""))
    error = ""
    if timed_out:
        error = f"--diagnostics 超时（>{timeout:.0f}s）"
    elif rc != 0:
        tail = (err or out).strip().splitlines()
        error = tail[-1] if tail else f"--diagnostics 退出码 {rc}"
    return {
        "ok": (not timed_out) and rc == 0,
        "rc": rc,
        "version": parsed["version"],
        "ggml_backends": parsed["ggml_backends"],
        "gpu_devices": parsed["gpu_devices"],
        "timed_out": timed_out,
        "stdout": out,
        "stderr": err,
        "error": error,
    }


def _normalize_member(name: str) -> PurePosixPath | None:
    """把 zip 成员名归一成安全的相对路径；不安全一律 ``None``。

    zip-slip 的三个入口全在这里挡：绝对路径（``/etc/x``、``C:/x``）、``..`` 段、
    以及 Windows 上会被当成分隔符的反斜杠（``..\\x``）。
    """
    text = str(name or "").replace("\\", "/").strip()
    if not text or text.endswith("/"):
        return None
    if text.startswith("/"):
        return None
    if re.match(r"^[A-Za-z]:", text):
        return None
    parts = [part for part in text.split("/") if part not in ("", ".")]
    if not parts or any(part == ".." for part in parts):
        return None
    return PurePosixPath(*parts)


def _is_symlink_member(info: zipfile.ZipInfo) -> bool:
    mode = (info.external_attr >> 16) & 0xFFFF
    return bool(mode) and stat.S_ISLNK(mode)


def _plan_members(
    archive: zipfile.ZipFile,
) -> tuple[list[tuple[zipfile.ZipInfo, PurePosixPath]], list[str], bool]:
    """规划「每个成员解到哪」，并顺手剥掉单层顶层包装目录。

    上游的 zip 是 ``crispasr-windows-x86_64-vulkan/crispasr.exe`` 这种形状，而我们要的是
    ``<variant>/crispasr.exe`` 直接可执行。判据是「所有成员共享同一个第一段且没有文件
    落在根部」——只有这种情况剥，别把恰好只有一个目录的包误剥成空目录。
    """
    entries: list[tuple[zipfile.ZipInfo, PurePosixPath]] = []
    rejected: list[str] = []
    for info in archive.infolist():
        if info.is_dir():
            continue
        if _is_symlink_member(info):
            rejected.append(f"{info.filename}（符号链接）")
            continue
        rel = _normalize_member(info.filename)
        if rel is None:
            rejected.append(f"{info.filename}（非法路径）")
            continue
        entries.append((info, rel))

    if not entries:
        return [], rejected, False

    tops = {rel.parts[0] for _info, rel in entries}
    nested = all(len(rel.parts) > 1 for _info, rel in entries)
    if not (len(tops) == 1 and nested):
        return entries, rejected, False
    return [(info, PurePosixPath(*rel.parts[1:])) for info, rel in entries], rejected, True


def extract_runtime_zip(
    zip_path: str | os.PathLike[str], target_dir: str | os.PathLike[str]
) -> dict[str, Any]:
    """安全解压到 ``target_dir``（**不含**原子切换，切换由 ``_install_extracted`` 做）。

    返回 ``{"files": [...], "stripped": bool, "rejected": [...]}``。``rejected`` 非空不算
    失败：一个恶意成员不该让整包报废，但它一定不会落在目标目录里。
    """
    source = Path(zip_path)
    target = Path(target_dir)
    if not source.is_file():
        raise WBError("VALIDATION", "底座压缩包不存在", str(source))
    try:
        archive = zipfile.ZipFile(source)
    except (OSError, zipfile.BadZipFile) as exc:
        raise WBError("VALIDATION", "底座压缩包损坏", f"{source}：{exc}") from exc

    with archive:
        planned, rejected, stripped = _plan_members(archive)
        if not planned:
            raise WBError(
                "VALIDATION",
                "底座压缩包为空或成员全被拒绝",
                f"{source}：{rejected}",
            )
        written: list[str] = []
        for info, rel in planned:
            destination = target.joinpath(*rel.parts)
            try:
                destination.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(info) as reader, open(destination, "wb") as writer:
                    shutil.copyfileobj(reader, writer, 1024 * 1024)
            except OSError as exc:
                raise WBError("IO", "底座解压失败", f"{destination}：{exc}") from exc
            written.append(str(rel))
    return {"files": written, "stripped": stripped, "rejected": rejected}


def _remove_tree(path: Path) -> None:
    shutil.rmtree(path, ignore_errors=True)


def _unlink(path: str | os.PathLike[str]) -> None:
    """删一个文件，删不掉也不抛——清理失败不该让一次成功的安装变成失败。"""
    try:
        Path(path).unlink()
    except OSError:
        pass


def _install_extracted(
    models_root: str | os.PathLike[str],
    variant: str,
    zip_path: str | os.PathLike[str],
) -> dict[str, Any]:
    """解压到同级临时目录 → 校验必需文件 → 原子切换成正式目录。"""
    spec = spec_of(variant)
    root = runtime_root(models_root)
    root.mkdir(parents=True, exist_ok=True)
    final = variant_dir(models_root, spec.variant)
    staging = root / f".staging-{spec.variant}-{os.getpid()}"
    backup = root / f".previous-{spec.variant}-{os.getpid()}"
    _remove_tree(staging)
    _remove_tree(backup)
    staging.mkdir(parents=True, exist_ok=True)
    try:
        report = extract_runtime_zip(zip_path, staging)
        missing = [name for name in spec.required_files if not (staging / name).is_file()]
        if missing:
            raise WBError(
                "VALIDATION",
                f"底座压缩包缺少必需文件：{spec.variant}",
                f"缺少 {missing}；压缩包内顶层为 {sorted({Path(p).parts[0] for p in report['files']})}",
            )
        if final.exists():
            os.replace(final, backup)
        os.replace(staging, final)
    except BaseException:
        _remove_tree(staging)
        if backup.exists() and not final.exists():
            os.replace(backup, final)
        raise
    _remove_tree(backup)
    return report


def _download_variant(
    models_root: str | os.PathLike[str],
    variant: str,
    *,
    progress: Progress | None,
    cancel: Cancel | None,
    extra_mirrors: Iterable[str],
) -> Path:
    """把底座 zip 下到 ``_download/`` 下并返回路径（已过 SHA256 与体积校验）。"""
    spec = spec_of(variant)
    folder = runtime_root(models_root) / "_download"
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / spec.filename
    urls = runtime_urls(spec.variant, extra_mirrors=extra_mirrors)
    result = download_file(
        urls,
        target,
        sha256=spec.sha256,
        min_bytes=spec.size_bytes,
        expected_bytes=spec.size_bytes,
        progress=progress,
        cancel=cancel,
        timeout=30.0,
    )
    return Path(result.path)


def _record_probe(
    models_root: str | os.PathLike[str],
    variant: str,
    probe: dict[str, Any],
) -> dict[str, Any]:
    """把一次探活结果写进状态文件（``installed`` / ``variants`` / ``gpu_devices`` / ``probed_at``）。"""
    state = _read_state(models_root)
    state["version"] = CRISPASR_VERSION
    installed = dict(state.get("installed") or {})
    installed.update(_installed_map(models_root))
    state["installed"] = installed
    variants = dict(state.get("variants") or {})
    spec = spec_of(variant)
    variants[spec.variant] = {
        "sha256": spec.sha256,
        "bytes": int(spec.size_bytes),
        "probe_ok": bool(probe.get("ok")),
        "version": str(probe.get("version") or ""),
        "probed_at": _now(),
    }
    state["variants"] = variants
    if probe.get("gpu_devices"):
        state["gpu_devices"] = list(probe["gpu_devices"])
    state["probed_at"] = _now()
    if installed.get(spec.variant):
        state["active_variant"] = spec.variant
    return _write_state(models_root, state)


def mark_vulkan_unhealthy(models_root: str | os.PathLike[str], reason: str) -> dict[str, Any]:
    """置位熔断标志。此后 ``pick_preferred_variant`` 不会再选 vulkan，直到被显式清除。"""
    state = _read_state(models_root)
    state["vulkan_unhealthy"] = True
    state["vulkan_unhealthy_reason"] = str(reason or "").strip() or "Vulkan 探活失败"
    state["installed"] = _installed_map(models_root)
    return _write_state(models_root, state)


def clear_vulkan_unhealthy(models_root: str | os.PathLike[str]) -> dict[str, Any]:
    """清除熔断（用户手动点「重新检测」或换了驱动之后走这里）。"""
    state = _read_state(models_root)
    state["vulkan_unhealthy"] = False
    state["vulkan_unhealthy_reason"] = ""
    state["installed"] = _installed_map(models_root)
    return _write_state(models_root, state)


def mark_vulkan_warmup_done(models_root: str | os.PathLike[str]) -> dict[str, Any]:
    """标记「首次 Vulkan 着色器预热已完成」。

    首次在新驱动上跑 Vulkan 推理有 6–15s 一次性编译耗时（决策档 D1.2 第 3 条）。这条标志
    决定转录阶段要不要提示「首次显卡加速需预热约 6–15 秒」，所以它必须只在**真的跑过**
    一次 Vulkan 推理之后才置位，不能凭「装了 vulkan 变体」推断。
    """
    state = _read_state(models_root)
    state["first_vulkan_warmup_done"] = True
    state["installed"] = _installed_map(models_root)
    return _write_state(models_root, state)


def _probe_or_reason(models_root: str | os.PathLike[str], variant: str) -> dict[str, Any]:
    return probe_binary(executable_path(models_root, variant), timeout=15.0)


def vulkan_ready(probe: dict[str, Any]) -> bool:
    """Vulkan 变体是否**真的**可用：跑起来了 **且**枚举到至少一个 GPU 设备。

    这两条必须同时成立，缺一不可——实测（决策档 D1.2）CrispASR 的 Vulkan 版在异常驱动上
    有两种失败形状：① ``--diagnostics`` 直接非零退出；② **``rc=0`` 但设备列表为空**
    （驱动能加载、枚举不到卡）。只判 ``ok`` 会把第 ② 种读成「装好了」，于是用户点转录
    就失败，而熔断标志一直没置位。

    这个判据只有一处 owner：``install_runtime`` 与 ``import_runtime_zip`` 都必须经它，
    否则「导入时漏判、安装时判了」这种不对称会立刻变成熔断标志卡死或该熔断没熔断。
    """
    return bool(probe.get("ok")) and bool(probe.get("gpu_devices"))


def _sync_vulkan_state(models_root: str | os.PathLike[str], probe: dict[str, Any]) -> bool:
    """按探活结果**双向**同步 ``vulkan_unhealthy``，返回是否达标。

    「只置位、从不清除」会让熔断变成单向棘轮：用户换驱动/换卡之后重装 vulkan 明明成功，
    标志还挂着，于是 ``pick_preferred_variant`` 永远返回 cpu，显卡白装。
    """
    if vulkan_ready(probe):
        if bool(_read_state(models_root).get("vulkan_unhealthy")):
            clear_vulkan_unhealthy(models_root)
        return True
    reason = str(probe.get("error") or "").strip()
    if not reason:
        reason = f"Vulkan 探活未枚举到任何 GPU 设备（rc={probe.get('rc')}）"
    mark_vulkan_unhealthy(models_root, reason)
    return False


def _install_one(
    models_root: str | os.PathLike[str],
    variant: str,
    *,
    progress: Progress | None,
    cancel: Cancel | None,
    extra_mirrors: Iterable[str],
) -> dict[str, Any]:
    """下载 → 校验 → 解压 → 原子切换 → 探活，并把探活结果写进状态。

    解压成功后**删掉已消费的 zip**：它是 38 MB / 10 MB 的中间产物，留着等于让每个装过
    底座的用户永久白占这份磁盘，而重装永远会重新下载（SHA 校验保证拿到的就是同一份）。
    取消或解压失败时不删——那时 zip 还是「下次重试的输入」，而 ``.part`` 本来也保留着。
    """
    spec = spec_of(variant)
    zip_path = _download_variant(
        models_root,
        spec.variant,
        progress=progress,
        cancel=cancel,
        extra_mirrors=extra_mirrors,
    )
    _install_extracted(models_root, spec.variant, zip_path)
    _unlink(zip_path)
    probe = _probe_or_reason(models_root, spec.variant)
    _record_probe(models_root, spec.variant, probe)
    return probe


def install_runtime(
    models_root: str | os.PathLike[str],
    variant: str = "auto",
    *,
    progress: Progress | None = None,
    cancel: Cancel | None = None,
    extra_mirrors: Iterable[str] = (),
) -> dict[str, Any]:
    """安装底座并探活；``variant="auto"`` 时带 Vulkan → CPU 自动降级保险丝。

    返回结构化状态（``ok`` / ``variant`` / ``active_variant`` / ``probe`` / ``fallback_from``），
    不靠异常表达「装上了但显卡不行」——那不是错误，是已知驱动生态问题的正常处置。
    """
    requested = str(variant or "auto").strip().lower()
    if requested not in ("auto", *RUNTIME_SPECS):
        raise WBError(
            "VALIDATION",
            f"未知的底座变体：{variant!r}",
            f"可用：auto / {sorted(RUNTIME_SPECS)}",
        )

    if requested == "auto":
        chosen = pick_preferred_variant(models_root, requested_device="auto")
    else:
        chosen = requested

    probe = _install_one(
        models_root,
        chosen,
        progress=progress,
        cancel=cancel,
        extra_mirrors=extra_mirrors,
    )

    fallback_from = ""
    fallback_reason = ""
    reused_cpu = False
    ok = bool(probe.get("ok"))
    if chosen == VARIANT_VULKAN:
        # 判据只有一处（``_sync_vulkan_state``）：达标则顺手清熔断，不达标则置位。
        healthy = _sync_vulkan_state(models_root, probe)
        ok = healthy
        if not healthy and requested == "auto":
            fallback_from = VARIANT_VULKAN
            fallback_reason = str(_read_state(models_root).get("vulkan_unhealthy_reason") or "")
            chosen = VARIANT_CPU
            if is_variant_installed(models_root, VARIANT_CPU):
                # 盘上已有 cpu 底座（上次降级装过、或用户手动导入过）：只探活，不重复下
                # 10 MB。这不是优化，是「点重装不该每次都重新下同一个包」的语义。
                reused_cpu = True
                probe = _probe_or_reason(models_root, VARIANT_CPU)
                _record_probe(models_root, VARIANT_CPU, probe)
            else:
                probe = _install_one(
                    models_root,
                    VARIANT_CPU,
                    progress=progress,
                    cancel=cancel,
                    extra_mirrors=extra_mirrors,
                )
            ok = bool(probe.get("ok"))

    state = _read_state(models_root)
    return {
        "ok": ok,
        "requested": requested,
        "variant": chosen,
        "active_variant": state.get("active_variant", "none"),
        "version": CRISPASR_VERSION,
        "path": str(variant_dir(models_root, chosen)),
        "executable": str(executable_path(models_root, chosen)),
        "probe": probe,
        "fallback_from": fallback_from,
        "fallback_reason": fallback_reason,
        "reused_cpu": reused_cpu,
        "vulkan_unhealthy": bool(state.get("vulkan_unhealthy")),
        "installed": dict(state.get("installed") or _installed_map(models_root)),
    }


def identify_variant_by_sha(zip_path: str | os.PathLike[str]) -> str:
    """按 SHA256 认出手里的 zip 是哪个变体；不认识返回空串。"""
    digest = sha256_file(zip_path)
    return _BY_SHA.get(digest.lower(), "")


def import_runtime_zip(
    models_root: str | os.PathLike[str],
    zip_path: str | os.PathLike[str],
    *,
    variant: str = "auto",
) -> dict[str, Any]:
    """校验并导入用户本地选择的底座 ``.zip``（离线/强墙环境的兜底入口）。

    ``variant="auto"`` 按 SHA256 认包——用户手动下载后重命名是常态，按文件名认包会
    把好包判成坏包。认不出来或与锁定值不符一律 ``VALIDATION`` 拒收：宁可让用户重下，
    也不许把一个来路不明的二进制解到可执行目录里。
    """
    source = Path(zip_path)
    if not source.is_file():
        raise WBError("VALIDATION", "底座压缩包不存在", str(source))
    digest = sha256_file(source).lower()
    requested = str(variant or "auto").strip().lower()
    if requested == "auto":
        found = _BY_SHA.get(digest)
        if not found:
            raise WBError(
                "VALIDATION",
                "无法识别这个底座压缩包",
                f"SHA256 {digest} 不在锁定清单里；请从官方 Release 重新下载",
            )
    else:
        spec = spec_of(requested)
        if digest != spec.sha256:
            raise WBError(
                "VALIDATION",
                f"底座压缩包校验失败：{spec.variant}",
                f"实际 {digest}，应为 {spec.sha256}",
            )
        found = spec.variant

    report = _install_extracted(models_root, found, source)
    probe = _probe_or_reason(models_root, found)
    _record_probe(models_root, found, probe)
    # 导入与在线安装必须走**同一份** Vulkan 判据：漏了这一处就会出现「导入的 vulkan
    # 探活 rc=0 但零设备却报 ok=True」，而 ``install_runtime`` 那条路是对的——
    # 这种不对称比两边都错更难查。达标时同样顺手清掉旧熔断（用户修好驱动后的正路）。
    ok = (
        _sync_vulkan_state(models_root, probe) if found == VARIANT_VULKAN else bool(probe.get("ok"))
    )
    state = _read_state(models_root)
    return {
        "ok": ok,
        "variant": found,
        "requested": requested,
        "sha256": digest,
        "path": str(variant_dir(models_root, found)),
        "executable": str(executable_path(models_root, found)),
        "probe": probe,
        "extracted": len(report.get("files") or []),
        "rejected": list(report.get("rejected") or []),
        "active_variant": state.get("active_variant", "none"),
        "installed": dict(state.get("installed") or {}),
    }


def runtime_status(models_root: str | os.PathLike[str]) -> dict[str, Any]:
    """给设置页/硬件卡用的完整底座状态（``installed`` 是现读磁盘的活值，不是缓存）。"""
    state = _read_state(models_root)
    installed = _installed_map(models_root)
    unhealthy = bool(state.get("vulkan_unhealthy"))
    # **已熔断的 vulkan 不许再参与「就绪」与「活跃」判定。** 只看 `installed` 会让
    # 「vulkan 装过、但驱动探活失败、cpu 还没装」这种状态报成 ready=True /
    # active_variant="vulkan"，于是前端显示「显卡加速可用」，用户点转录立刻失败。
    usable = dict(installed)
    if unhealthy:
        usable[VARIANT_VULKAN] = False
    ready = any(usable.values())
    active = str(state.get("active_variant") or "none")
    if active != "none" and not usable.get(active):
        active = "none"
    if active == "none":
        for name in (VARIANT_VULKAN, VARIANT_CPU, VARIANT_CPU_LEGACY):
            if usable.get(name):
                active = name
                break
    return {
        "version": CRISPASR_VERSION,
        "repo": CRISPASR_REPO,
        "ready": ready,
        "active_variant": active,
        "installed": installed,
        # 与 ``installed`` 分开报：前者是「盘上有什么」，后者是「熔断之后还能用什么」。
        # 合成一个字段会让「装了但熔断了」这种最需要解释的状态无从表达。
        "usable": usable,
        "variants": dict(state.get("variants") or {}),
        "vulkan_unhealthy": bool(state.get("vulkan_unhealthy")),
        "vulkan_unhealthy_reason": str(state.get("vulkan_unhealthy_reason") or ""),
        "first_vulkan_warmup_done": bool(state.get("first_vulkan_warmup_done")),
        "gpu_devices": list(state.get("gpu_devices") or []),
        "probed_at": str(state.get("probed_at") or ""),
        "root": str(runtime_root(models_root)),
    }


def resolve_active_runtime(
    models_root: str | os.PathLike[str],
    requested_device: str = "auto",
) -> dict[str, Any]:
    """决定这次该用哪个已安装变体，并给出可执行文件绝对路径。

    不下载、不安装、不探活——纯读盘判定。调用方（转录引擎）拿到的永远是「现在能跑
    的那个」，所以缺底座时返回 ``ok=False`` 而不是抛异常：首启流程要先弹「需要下载
    36.4 MB 底座」的提示，抛异常会让那条提示变成一次失败。
    """
    state = _read_state(models_root)
    installed = _installed_map(models_root)
    unhealthy = bool(state.get("vulkan_unhealthy"))
    preferred = pick_preferred_variant(models_root, requested_device=requested_device)
    # **熔断时把 vulkan 从候选池里彻底摘掉**，而不是「排到后面」。旧写法把它无条件放进
    # `order`，于是「只装了 vulkan + 已熔断 + cpu 未装」会跳过 cpu 又把刚熔断的 vulkan
    # 以 ok=True 返回——引擎拿到的正是那个探活失败的可执行文件。
    candidates = (
        [VARIANT_CPU, VARIANT_CPU_LEGACY]
        if unhealthy
        else [VARIANT_VULKAN, VARIANT_CPU, VARIANT_CPU_LEGACY]
    )
    order = [preferred] + [name for name in candidates if name != preferred]
    seen: set[str] = set()
    for name in order:
        if name in seen:
            continue
        seen.add(name)
        if installed.get(name):
            return {
                "ok": True,
                "variant": name,
                "preferred": preferred,
                "degraded": name != preferred,
                "executable": str(executable_path(models_root, name)),
                "path": str(variant_dir(models_root, name)),
                "version": CRISPASR_VERSION,
                "needs_warmup_hint": name == VARIANT_VULKAN
                and not bool(state.get("first_vulkan_warmup_done")),
                # **必须带出来。** 引擎要拿它挑 ``-dev`` 索引（独显优先）。少了这个键，
                # ``build_crispasr_command`` 读到 ``[]`` 就会抛「没有枚举到可用显卡」——
                # 一个 100% 必现的假故障，而且只在真装了 vulkan 的机器上出现。
                "gpu_devices": (
                    list(state.get("gpu_devices") or []) if name == VARIANT_VULKAN else []
                ),
                "reason": "",
                "vulkan_unhealthy": unhealthy,
            }
    reason = "尚未安装 CrispASR 推理底座"
    if unhealthy:
        detail = str(state.get("vulkan_unhealthy_reason") or "").strip()
        reason = "显卡加速（Vulkan）底座已被标记为不可用，且未安装 CPU 底座"
        if detail:
            reason = f"{reason}：{detail}"
    return {
        "ok": False,
        "variant": "none",
        "preferred": preferred,
        "degraded": False,
        "executable": "",
        "path": str(runtime_root(models_root)),
        "version": CRISPASR_VERSION,
        "needs_warmup_hint": False,
        # 键集与 ok=True 分支保持一致：调用方不必为「有没有这个键」分支。
        "gpu_devices": [],
        "reason": reason,
        "vulkan_unhealthy": unhealthy,
    }
