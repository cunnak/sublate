"""全局资源护栏：CPU 线程、重任务并发、编码器与 CUDA 的单一权威层。

所有模块都必须从这里取线程公式与编码器参数，禁止在别处复制一份。
环境变量覆盖（非法值一律忽略）：

- `WB_CPU_THREADS`：CPU 线程上限（正整数，钳位到 1..核数）
- `WB_DISABLE_HWENC`：`1/true/on` 时禁用硬件编码，直接回退 libx264
- `WB_HEAVY_CONCURRENCY`：全局重计算并发（正整数，默认 1）
"""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from .files import disk_usage

PRECISE_CRF = 18
# 兜底 CPU 编码用 `fast`：相比 `medium` 省约 15% CPU 时间，画质差在噪声级。
PRECISE_PRESET = "fast"
PRECISE_AUDIO_KBPS = 192

# 探测顺序：先硬编（几乎不吃 CPU），再限线程 CPU 兜底。
ENCODER_ORDER = ("h264_nvenc", "h264_amf", "h264_qsv", "libx264")
HARDWARE_ENCODERS = frozenset(ENCODER_ORDER[:-1])
SOFTWARE_ENCODER = "libx264"
# 硬编时解码仍然吃 CPU，限制它是这次防崩溃的关键之一。
DECODE_THREADS_HARDWARE = 2
NVENC_CQ = 20
AMF_QP = 20
QSV_QUALITY = 20

#: 软编探测候选表（detect_software_encoder() 按序真机探测，不是「这份构建里有什么」的清单）。
#:
#: **libx264 必须排第一**，理由是两个部署都要覆盖：
#:
#: - 用户自配本机完整 FFmpeg（storage.ffmpeg_dir 或 PATH 上有 libx264）时，它是画质最好的
#:   软编，必须优先命中；
#: - 内置纯 LGPL 构建里它不存在，探测会失败并被**跳过**——这正是探测链存在的意义，
#:   不需要为了那份构建把它从表里删掉。随后依次回落 h264_mf → libopenh264 → mpeg4。
#:
#: 口径区分：build/accept/phase2_s1/lgpl-ffmpeg-probe.json 里的
#: ["h264_mf","libopenh264","mpeg4"] 是「那份构建**存在**什么」的实测交集，不是本表。
#: 把本表写成实测交集会永久砍掉「用户自配完整 FFmpeg」这条路径。
SOFTWARE_ENCODER_ORDER: tuple[str, ...] = ("libx264", "h264_mf", "libopenh264", "mpeg4")

#: 全部软编名的集合（成员判断用，不表达顺序）。
SOFTWARE_ENCODERS = frozenset(SOFTWARE_ENCODER_ORDER)

#: 码率式软编的导出档默认码率（8 Mbps）。1080p 高质量 H.264 的合理量级。
#:
#: 这是**导出档**默认；代理/预览档由调用方显式传更低值（bitrate_kbps=）。
#: probe JSON 里的 -b:v 1M 只为探活，不是产品取值——1M 用在 1080p 导出上会明显糊。
SOFTWARE_BITRATE_KBPS = 8000

#: mpeg4 的默认质量档（-q:v，0..31，越小越好）。质量式与分辨率无关，比固定码率稳。
#:
#: **为什么是 10 而不是 3。** 1080p 合成源（`testsrc2=1920x1080:rate=30:duration=3`）
#: 上实测 `-q:v` 扫描：q=2 → 26.06 Mbps、q=3 → 19.27 Mbps、q=5 → 12.57、q=8 → 10.64、
#: q=10 → 9.60、q=12 → 7.27、q=15 → 6.22、q=20 → 3.49。q=3 产出的文件比 `h264_mf` 给
#: 8 Mbps 的结果还大一倍——而 mpeg4 是三个软编里画质最差的那个。用最高码率去喂最差的
#: 编码器，等于「画质最差、文件最大」两头都占。q=10 的 9.6 Mbps 与
#: `SOFTWARE_BITRATE_KBPS = 8000` 同一个量级，三者对齐：h264_mf 10.2 / libopenh264 7.9
#: / mpeg4 9.6 Mbps。
SOFTWARE_MPEG4_QP = 10

# CUDA 运行时 wheel：只解压 bin/*.dll，不把 CUDA 打进发布包。
# 版本锁定理由：ctranslate2 4.8.4 声明 CUDA 12.4；cudnn 9 系与 ct2 自带
# `cudnn64_9.dll` 命名一致，可被其加载。SHA-256 为 PyPI win_amd64 wheel 实测值。
CUDA_WHEELS: tuple[dict[str, Any], ...] = (
    {
        "package": "nvidia-cublas-cu12",
        "version": "12.4.5.8",
        "filename": "nvidia_cublas_cu12-12.4.5.8-py3-none-win_amd64.whl",
        "sha256": "5a796786da89203a0657eda402bcdcec6180254a8ac22d72213abc42069522dc",
        "size": 396895858,
        "dlls": ("cublas64_12.dll", "cublasLt64_12.dll", "nvblas64_12.dll"),
    },
    {
        "package": "nvidia-cudnn-cu12",
        "version": "9.10.2.21",
        "filename": "nvidia_cudnn_cu12-9.10.2.21-py3-none-win_amd64.whl",
        "sha256": "c6288de7d63e6cf62988f0923f96dc339cea362decb1bf5b3141883392a7d65e",
        "size": 692992268,
        "dlls": (
            "cudnn64_9.dll",
            "cudnn_adv64_9.dll",
            "cudnn_cnn64_9.dll",
            "cudnn_engines_precompiled64_9.dll",
            "cudnn_engines_runtime_compiled64_9.dll",
            "cudnn_graph64_9.dll",
            "cudnn_heuristic64_9.dll",
            "cudnn_ops64_9.dll",
        ),
    },
)

# CUDA 就绪判断所需的两个核心 DLL（其余由 ctranslate2 按需加载）。
CUDA_CORE_DLLS = ("cublas64_12.dll", "cudnn_ops64_9.dll", "cudnn64_9.dll")

_DLL_DIR_HANDLES: list[Any] = []
_NVIDIA_CACHE: dict[str, Any] = {}


def _env_positive_int(name: str) -> int | None:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return None
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return None
    return value if value > 0 else None


def cpu_threads(cpu_count: int | None = None) -> int:
    """CPU 兜底编码/原生库用几个线程：默认 `min(4, max(2, cpu // 3))`。

    环境变量 `WB_CPU_THREADS` 可覆盖（正整数有效），钳位在 1..核数。
    """
    count = int(cpu_count if cpu_count is not None else (os.cpu_count() or 4))
    count = max(1, count)
    override = _env_positive_int("WB_CPU_THREADS")
    if override is not None:
        return max(1, min(count, override))
    return min(4, max(2, count // 3))


def hwenc_disabled() -> bool:
    """`WB_DISABLE_HWENC=1/true/on` 时禁用硬件编码器探测。"""
    return os.environ.get("WB_DISABLE_HWENC", "").strip().lower() in {"1", "true", "on"}


def heavy_concurrency() -> int:
    """全局重计算并发数：默认 1，`WB_HEAVY_CONCURRENCY` 可覆盖。"""
    override = _env_positive_int("WB_HEAVY_CONCURRENCY")
    return override if override is not None else 1


def low_priority_flags(extra: int = 0) -> int:
    """子进程低优先级 + 不弹窗标志；非 Windows 恒为 0。"""
    if not sys.platform.startswith("win"):
        return 0
    flags = int(getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0)) | int(
        getattr(subprocess, "CREATE_NO_WINDOW", 0)
    )
    return flags | int(extra or 0)


def native_thread_env(threads: int | None = None) -> dict[str, str]:
    """原生多线程库统一线程上限的环境变量（传给 asr_worker 等子进程）。"""
    value = str(int(threads if threads is not None else cpu_threads()))
    return {
        "OMP_NUM_THREADS": value,
        "MKL_NUM_THREADS": value,
        "OPENBLAS_NUM_THREADS": value,
        "NUMEXPR_NUM_THREADS": value,
        "VECLIB_MAXIMUM_THREADS": value,
    }


def encoder_threads(encoder: str, *, cpu_count: int | None = None) -> tuple[int, int]:
    """返回 `(解码线程, 编码线程)`；编码线程为 0 表示硬编不显式限制。"""
    if str(encoder or SOFTWARE_ENCODER) in HARDWARE_ENCODERS:
        return DECODE_THREADS_HARDWARE, 0
    value = cpu_threads(cpu_count)
    return value, value


def is_hardware_encoder(name: str) -> bool:
    """是不是硬编。只认 nvenc / amf / qsv 三个。

    **h264_mf 不算硬编**：它走 Windows MediaFoundation，底层可能是 GPU MFT，但那属于
    「LGPL 合法、不依赖 libx264 的兜底」，不能宣传成「保证 CPU 编码」，也不能因此被
    当成硬编去做「硬编失败就切 CPU」的降级判断（那样会变成切到另一个软编的死循环）。
    """
    return str(name or "").strip() in HARDWARE_ENCODERS


def is_software_encoder(name: str) -> bool:
    """是不是已知的软编名（`SOFTWARE_ENCODER_ORDER` 的成员）。"""
    return str(name or "").strip() in SOFTWARE_ENCODERS


def _bitrate_kbps(bitrate_kbps: int) -> int:
    """码率式软编的取值：0/负数一律回落到导出档默认。"""
    value = int(bitrate_kbps or 0)
    return value if value > 0 else int(SOFTWARE_BITRATE_KBPS)


def _mpeg4_qp(crf: int) -> int:
    """mpeg4 是质量式（`-q:v 0..31`，越小越好），拿 crf 轻微映射过去。

    crf 18（导出档）→ `SOFTWARE_MPEG4_QP`；crf 越大 q 越大（画质越差）。
    映射只做线性近似并钳位到 0..31，不假装两个刻度等价——crf 与 q 不是同一个刻度，
    这里只保证"往同一个方向动"，不保证数值可比。
    """
    delta = int(crf) - int(PRECISE_CRF)
    return max(0, min(31, int(SOFTWARE_MPEG4_QP) + delta // 3))


def encoder_video_args(
    encoder: str,
    *,
    crf: int = PRECISE_CRF,
    preset: str = PRECISE_PRESET,
    threads: int = 0,
    bitrate_kbps: int = 0,
) -> list[str]:
    """各编码器的 `-c:v ...` 参数（方案书 §3.1 逐字照抄，改之前先测）。

    四条硬编分支 + `libx264` 分支的参数契约**逐字不变**（既有单测钉着）。

    三个「LGPL 合法软编」各有独立分支，参数来自实测（见
    `build/accept/phase2_s1/lgpl-ffmpeg-probe.json`）：

    - 一律**不带** `-crf` / `-preset`：对它们传这两样不会报错，只会被静默忽略
      （ffmpeg 还会在 stderr 打 "has not been used for any stream"），拼上去等于假参数；
    - `h264_mf` 连 `-profile:v` 都不能带（实测 exit=-22），用 `-b:v` + `-rate_control`；
    - `libopenh264` 用 `-b:v` + `-profile:v main`（`baseline` 这个字符串 exit=-22）；
    - `mpeg4` 用质量式 `-q:v`（与分辨率无关，比固定码率稳）。

    `bitrate_kbps` 是**关键字参数**、默认 0 = 用导出档 `SOFTWARE_BITRATE_KBPS`；
    代理/预览档由调用方显式传更低值。既有调用点全部不用改。
    """
    name = str(encoder or SOFTWARE_ENCODER)
    if name == "h264_nvenc":
        return [
            "-c:v",
            "h264_nvenc",
            "-preset",
            "p4",
            "-rc",
            "vbr",
            "-cq",
            str(int(NVENC_CQ)),
            "-b:v",
            "0",
            "-profile:v",
            "high",
            "-pix_fmt",
            "yuv420p",
        ]
    if name == "h264_amf":
        return [
            "-c:v",
            "h264_amf",
            "-quality",
            "balanced",
            "-rc",
            "cqp",
            "-qp_i",
            str(int(AMF_QP)),
            "-qp_p",
            str(int(AMF_QP)),
            "-profile:v",
            "high",
            "-pix_fmt",
            "yuv420p",
        ]
    if name == "h264_qsv":
        return [
            "-c:v",
            "h264_qsv",
            "-preset",
            "medium",
            "-global_quality",
            str(int(QSV_QUALITY)),
            "-profile:v",
            "high",
            "-pix_fmt",
            "yuv420p",
        ]
    if name == "h264_mf":
        # Windows MediaFoundation。`-crf`/`-preset`/`-profile:v` 三样全不合法（前者静默忽略，
        # 后者 exit=-22），只有 `-b:v` / `-rate_control` / `-pix_fmt` 可用。
        return [
            "-c:v",
            "h264_mf",
            "-b:v",
            f"{_bitrate_kbps(bitrate_kbps)}k",
            "-rate_control",
            "pc_vbr",
            "-pix_fmt",
            "yuv420p",
        ]
    if name == "libopenh264":
        # 纯 LGPL 构建里唯一带 H.264 语义的软编。`-profile:v baseline` 这个**字符串**
        # exit=-22（只认 constrained_baseline / main / high），这里用 main。
        return [
            "-c:v",
            "libopenh264",
            "-b:v",
            f"{_bitrate_kbps(bitrate_kbps)}k",
            "-profile:v",
            "main",
            "-pix_fmt",
            "yuv420p",
        ]
    if name == "mpeg4":
        # 质量式：`-q:v 0..31` 与分辨率无关，比固定码率更稳；`-threads` 它认。
        args = [
            "-c:v",
            "mpeg4",
            "-q:v",
            str(_mpeg4_qp(crf)),
            "-pix_fmt",
            "yuv420p",
        ]
        if int(threads or 0) > 0:
            args += ["-threads", str(int(threads))]
        return args
    if name not in {"libx264", ""}:
        # 拼错的编码器名曾经会静默落到 libx264 分支——在纯 LGPL 构建上那条命令必失败，
        # 而报错归因全指向 libx264，排查成本极高。现在直接暴露出来。
        raise ValueError(f"未知编码器：{name!r}（已知：{sorted(SOFTWARE_ENCODERS)}）")
    args = [
        "-c:v",
        "libx264",
        "-crf",
        str(int(crf)),
        "-preset",
        str(preset or PRECISE_PRESET),
        "-profile:v",
        "high",
        "-pix_fmt",
        "yuv420p",
    ]
    if int(threads or 0) > 0:
        args += ["-threads", str(int(threads))]
    return args


def _resolve_models_root(models_root: str | os.PathLike[str] | None = None) -> Path:
    if models_root:
        return Path(models_root)
    try:
        from ..config import AppConfig

        return Path(AppConfig.load().models_root)
    except Exception:
        base = os.environ.get("APPDATA") or str(Path.home())
        return Path(base) / "VideoWorkbench" / "models"


def cuda_dll_dir(models_root: str | os.PathLike[str] | None = None) -> Path:
    """CUDA 运行时 DLL 的落地目录：`<models_root>/cuda`。"""
    return _resolve_models_root(models_root) / "cuda"


def register_cuda_dll_dirs(
    models_root: str | os.PathLike[str] | None = None,
) -> list[str]:
    """把 CUDA DLL 目录注册进当前进程的 DLL 搜索路径（仅 Windows 生效）。

    返回实际注册成功的目录字符串列表；非 Windows 或目录不存在时返回空列表。
    """
    if not sys.platform.startswith("win"):
        return []
    candidates = [cuda_dll_dir(models_root)]
    added: list[str] = []
    for path in candidates:
        try:
            if not path.is_dir():
                continue
            handle = os.add_dll_directory(str(path))
        except (AttributeError, OSError):
            continue
        _DLL_DIR_HANDLES.append(handle)
        added.append(str(path))
    return added


def cuda_dll_search_path(
    models_root: str | os.PathLike[str] | None = None,
    *,
    current: str | None = None,
) -> str:
    """把 `<models_root>/cuda` 放到 PATH 最前面，返回新的 PATH 值（仅 Windows 有效）。

    为什么必须是 PATH、而不是 `os.add_dll_directory`：CTranslate2 在
    `ctranslate2.dll` 内部按名字加载 `cublas64_12.dll`，Windows 的现代搜索路径
    （`AddDllDirectory` 注册的那些目录）不参与这条链，只有 PATH 参与。
    三种变体实测（读数落 `%TEMP%\\wb-e2e2b-dllpath.json`）：

    - 只 `os.add_dll_directory`：`device=cpu`，`notes=["cpu_fallback"]`
    - 只 PATH 前置：`device=cuda`、`compute_type=float16`、`notes=[]`
    - 两者都做：同「只 PATH 前置」

    ⇒ 生产里两者都保留（add_dll_directory 兜别的库），但真正起作用的是这一条。
    目录不存在或非 Windows 时返回空串，调用方据此跳过赋值。
    """
    if not sys.platform.startswith("win"):
        return ""
    directory = cuda_dll_dir(models_root)
    try:
        if not directory.is_dir():
            return ""
    except OSError:
        return ""
    base = (os.environ.get("PATH") or "") if current is None else current
    head = base.split(os.pathsep, 1)[0] if base else ""
    if head:
        try:
            if os.path.normcase(os.path.abspath(head)) == os.path.normcase(
                os.path.abspath(str(directory))
            ):
                return base
        except (OSError, ValueError):
            pass
    return str(directory) + (os.pathsep + base if base else "")


def _cuda_dll_files(models_root: str | os.PathLike[str] | None = None) -> list[Path]:
    directory = cuda_dll_dir(models_root)
    if not directory.is_dir():
        return []
    return sorted(
        (p for p in directory.iterdir() if p.is_file() and p.suffix.lower() == ".dll"),
        key=lambda p: p.name.lower(),
    )


def cuda_env_signature(models_root: str | os.PathLike[str] | None = None) -> str:
    """CUDA 运行时目录的指纹：DLL 增删/替换都会改变它，用于负缓存失效。"""
    digest = hashlib.sha256()
    files = _cuda_dll_files(models_root)
    if not files:
        return "none"
    for path in files:
        try:
            stat = path.stat()
        except OSError:
            continue
        digest.update(path.name.lower().encode("utf-8", "replace"))
        digest.update(b"\0")
        digest.update(str(int(stat.st_size)).encode("ascii"))
        digest.update(b"\0")
        digest.update(str(int(getattr(stat, "st_mtime_ns", 0))).encode("ascii"))
        digest.update(b"\n")
    return digest.hexdigest()[:32]


def _probe_nvidia_smi() -> tuple[bool, str, str]:
    """返回 `(是否有 N 卡, GPU 名称, 原因)`。"""
    exe = shutil.which("nvidia-smi")
    if not exe:
        return False, "", "未找到 nvidia-smi"
    try:
        proc = subprocess.run(
            [exe, "--query-gpu=name", "--format=csv,noheader"],
            capture_output=True,
            text=True,
            timeout=8,
            creationflags=low_priority_flags(),
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return False, "", f"nvidia-smi 调用失败：{exc}"
    if proc.returncode != 0:
        return False, "", f"nvidia-smi 退出码 {proc.returncode}"
    names = [line.strip() for line in (proc.stdout or "").splitlines() if line.strip()]
    if not names:
        return False, "", "nvidia-smi 未返回 GPU"
    return True, names[0], ""


def detect_nvidia_cuda(
    models_root: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """检测本机 NVIDIA GPU 与 CUDA 运行时是否可用。

    返回键：`has_nvidia`、`cuda_ready`、`gpu_name`、`reason`、
    `cpu_threads`、`dll_dirs`、`cuda_dlls`。
    """
    root = _resolve_models_root(models_root)
    cache_key = str(root)
    cached = _NVIDIA_CACHE.get(cache_key)
    if cached is not None:
        return dict(cached)

    has_nvidia, gpu_name, reason = _probe_nvidia_smi()
    dll_dirs = register_cuda_dll_dirs(root)
    files = _cuda_dll_files(root)
    present = {p.name.lower() for p in files}
    missing = [name for name in CUDA_CORE_DLLS if name.lower() not in present]
    cuda_ready = bool(has_nvidia and files and not missing)
    if not has_nvidia:
        cuda_reason = reason or "未检测到 NVIDIA GPU"
    elif not files:
        cuda_reason = "未安装 CUDA 运行时（可在设置中一键安装）"
    elif missing:
        cuda_reason = "CUDA 运行时缺少：" + "、".join(missing)
    else:
        cuda_reason = "CUDA 运行时已就绪"
    result = {
        "has_nvidia": has_nvidia,
        "cuda_ready": cuda_ready,
        "gpu_name": gpu_name,
        "reason": cuda_reason,
        "cpu_threads": cpu_threads(),
        "dll_dirs": dll_dirs,
        "cuda_dlls": [p.name for p in files],
    }
    _NVIDIA_CACHE[cache_key] = dict(result)
    return result


def resolve_transcribe_device(configured: str, *, has_nvidia: bool) -> str:
    """把用户配置解析成实际转录设备：`cuda` 或 `cpu`。

    - 显式 `cpu` 永远用 CPU（即使有 N 卡）；
    - 显式 `cuda` 但无 N 卡时安全回退 CPU；
    - 空值 / `auto` 等未知值：有 N 卡用 CUDA，否则 CPU。
    """
    value = str(configured or "").strip().lower()
    if value == "cpu":
        return "cpu"
    if value in {"cuda", "gpu", "auto", ""}:
        return "cuda" if has_nvidia else "cpu"
    return "cuda" if has_nvidia else "cpu"


# ---------------------------------------------------------------- 硬件摘要
#
# `system.hardware.summary` 的载荷 owner。形状与 `desktop/shared/ipc-contract.ts`
# 的 `HardwareSummary` 逐字一致：八个键，一个不多、一个不少。

#: 编码器名 → 底栏徽章名（`HardwareSummary.encoder_active` 的取值域）。
ENCODER_BADGES = {
    "h264_nvenc": "nvenc",
    "h264_amf": "amf",
    "h264_qsv": "qsv",
    SOFTWARE_ENCODER: "cpu",
}

#: 没探测过 CUDA 时的原因文案。**不用空串**：空串在界面上等于「一切正常」。
CUDA_NOT_PROBED = "尚未探测 CUDA 运行时"


def encoder_badge(encoder: str) -> str:
    """`h264_nvenc` → `nvenc`；未知/空一律 `cpu`。

    宁可少报一个徽章，也不可错报：底栏那个徽章是用户判断"我这台机器到底有没有吃到
    硬编"的唯一读数，错报比不报坏得多。
    """
    return ENCODER_BADGES.get(str(encoder or "").strip(), "cpu")


def cached_nvidia(models_root: str | os.PathLike[str] | None = None) -> dict[str, Any] | None:
    """只读 `detect_nvidia_cuda` 留下的缓存；没探测过返回 None。

    **刻意不触发探测**：`_probe_nvidia_smi` 的 timeout 是 8 秒，驱动挂死时这 8 秒
    会原样转嫁给首屏。谁想要真结果，先在设置页跑一次 `transcribe.hardware`。
    """
    if models_root is None:
        if not _NVIDIA_CACHE:
            return None
        return dict(next(iter(_NVIDIA_CACHE.values())))
    found = _NVIDIA_CACHE.get(str(models_root))
    return dict(found) if found else None


def hardware_summary(
    media_root: str | os.PathLike[str] | None = None,
    *,
    encoder: str | None = None,
    nvidia: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """底栏硬件状态条的完整载荷（`HardwareSummary` 八键）。

    只读、幂等：同样的输入调两次得到同样的字典，不写任何文件、不改任何全局状态。

    **不引入慢阻塞**——这是本函数唯一的硬约束，因此三项探测全部走"已探测结果"：

    - `encoder`：调用方传进来（service 缓存了 `detect_encoder` 的结论）；
      不传按 `libx264` 算，**不在这里现场编 0.2s 黑场**；
    - `nvidia`：调用方传进来，或读 `_NVIDIA_CACHE`，**不在这里跑 nvidia-smi**；
    - 磁盘：`disk_usage` 只是一次 `shutil.disk_usage`（微秒级），取不到返回
      `None` 而不是 0——盘拔了/网络盘断线时界面要画「?」，不能画成「0 字节可用」。
    """
    active = str(encoder or SOFTWARE_ENCODER)
    probe = dict(nvidia) if isinstance(nvidia, dict) else (cached_nvidia() or {})
    badge = encoder_badge(active)
    # 软编分支只列**实测出来**的那个编码器，不许凭常量补名字。
    # 曾经写成 `[SOFTWARE_ENCODER] if badge == "cpu"`：纯 LGPL 构建上 active = "h264_mf"、
    # badge = "cpu"，于是底栏向用户宣告「可用编码器：libx264」——而它在这份构建里根本
    # 不存在。那是这条注释自己说的「错报比不报坏得多」。
    #
    # 硬编分支保持 `[active, SOFTWARE_ENCODER]` 不变：那里 SOFTWARE_ENCODER 是**真兜底**
    # （硬编失败会切到它），且既有判据钉着这个形状。
    available = [active] if badge == "cpu" else [active, SOFTWARE_ENCODER]
    disk = disk_usage(media_root) if media_root else None
    return {
        "encoder_active": badge,
        "encoders_available": available,
        "cuda_ready": bool(probe.get("cuda_ready")),
        "cuda_reason": str(probe.get("reason") or CUDA_NOT_PROBED),
        "gpu_name": str(probe.get("gpu_name") or ""),
        "cpu_threads": int(cpu_threads()),
        "heavy_concurrency": int(heavy_concurrency()),
        "disk_free_bytes": None if disk is None else int(disk["free_bytes"]),
    }
