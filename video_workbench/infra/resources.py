"""全局资源护栏：CPU 线程、重任务并发、编码器与 CUDA 的单一权威层。

所有模块都必须从这里取线程公式与编码器参数，禁止在别处复制一份。
环境变量覆盖（非法值一律忽略）：

- `WB_CPU_THREADS`：CPU 线程上限（正整数，钳位到 1..核数）
- `WB_DISABLE_HWENC`：`1/true/on` 时禁用硬件编码，直接回退 libx264
- `WB_HEAVY_CONCURRENCY`：全局重计算并发（正整数，默认 1）
"""

from __future__ import annotations

import os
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

# CUDA 12 的 wheel 清单随 CTranslate2 一起退役（Batch 3）。
#
# 那段历史的形状是：把 `nvidia-cublas-cu12` / `nvidia-cudnn-cu12` 两个 wheel 解压出
# `bin/*.dll` 到 `models_root/cuda`，再把目录挂进子进程的 PATH。整套东西只服务
# CTranslate2——CrispASR 是自带 `ggml-vulkan.dll` 的独立二进制，显卡走 Vulkan，
# 既不需要 cuBLAS 也不需要 cuDNN。留着这套常量等于在仓库里留一条永远不会被走到的
# 396 MB + 693 MB 下载路径。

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


# ---------------------------------------------------------------- 显卡/底座状态
#
# **这一节曾经是 CUDA 12 的天下，现在只剩「底座装没装、能不能用」。**
#
# 旧实现自己下载 396 MB 的 cuBLAS + 693 MB 的 cuDNN、解压 DLL、挂 PATH、再用
# `nvidia-smi` 探一遍——因为 CTranslate2 需要它们。CrispASR 是自带 `ggml-vulkan.dll`
# 的独立二进制，显卡走 Vulkan，上述四步一步都不需要。
#
# **键名保持不变。** `has_nvidia` / `cuda_ready` / `reason` 这些名字已经长在
# `desktop/shared/ipc-contract.ts` 与若干既有用例上；把它们改名等于让 Batch 4 的
# 桌面壳跟着改一遍，而语义其实没变——「有没有能用的 GPU 加速」是同一件事。
# 所以保留旧名、换掉来源，并在每处注明新语义。


def _runtime_status(models_root: str | os.PathLike[str] | None = None) -> dict[str, Any]:
    """读底座状态。**只读盘，不下载、不探活、不起子进程。**

    这是本模块唯一的硬约束：`hardware_summary` 会被底栏在每次刷新时调用，
    任何一次真探测都会把它的耗时转嫁给首屏。`runtime_status` 只 `stat` 几个文件。

    异常一律吞掉返回空 dict：底座状态读不出来时，界面该显示「未知」，而不是让
    整条硬件条崩掉。
    """
    try:
        from . import crispasr_runtime as rt

        return dict(rt.runtime_status(_resolve_models_root(models_root)))
    except Exception:  # noqa: BLE001 —— 读不到就当没有，绝不牵连调用方
        return {}


def _has_vulkan_loader() -> bool:
    """``crispasr_runtime.has_vulkan_loader()`` 的安全包装（导入/探测失败都算没有）。

    单独一层是为了让「未装底座时怎么判有卡」有一个可替换的接缝：常驻判据要能
    在不真的依赖本机有没有装 Vulkan 运行时的前提下，分别验「有加载器」与「没有」
    两条分支。
    """
    try:
        from . import crispasr_runtime as rt

        return bool(rt.has_vulkan_loader())
    except Exception:  # noqa: BLE001 —— 探测失败就当没有，绝不牵连硬件卡
        return False


def _vulkan_variant() -> str:
    """``crispasr_runtime.VARIANT_VULKAN`` 的**现取值**（拿不到就退回字面 ``"vulkan"``）。

    **不能模块顶层 import。** ``crispasr_runtime`` 反过来要 ``from .resources import
    ``low_priority_flags``，顶层取常量会成环。也**不在这里另立一个常量**：变体名的
    owner 是 ``crispasr_runtime``，抄第二份的结果是「改了一处、另一处判成未安装」。
    """
    try:
        from . import crispasr_runtime as rt

        return str(rt.VARIANT_VULKAN)
    except Exception:  # noqa: BLE001 —— 导入失败不该让硬件卡打不开
        return "vulkan"


def _vulkan_gpu_name(status: dict[str, Any]) -> str:
    """从 `gpu_devices` 里挑一个名字报给用户：独显优先，其次核显。

    顺序与 `crispasr._pick_gpu_index` 一致。两处不一致的后果是「底栏说 RTX 4060、
    实际跑在 Intel UHD 上」——用户看到的加速是真的，但慢得莫名其妙。

    **卡名优先取 `desc`，`name` 只是 Vulkan 的枚举序号。** 真机
    `crispasr.exe --diagnostics` 的 `gpu_devices` 长这样::

        {"device_index": 0, "kind": "gpu", "name": "Vulkan0",
         "desc": "NVIDIA GeForce RTX 4060 Laptop GPU", ...}

    `name` 是 Vulkan 驱动分配的枚举名（`Vulkan0` / `Vulkan1`），对用户毫无信息量
    且**同一台机器上换驱动就可能变**；真正的人可读卡名在 `desc`。只读 `name` 的
    后果是界面逐字显示「Vulkan0 的 Vulkan 加速已就绪」——用户既不知道那是哪张卡，
    也无从判断「它认错卡了吗」。

    某些驱动/平台不给 `desc`（核显、软件渲染器），此时回退 `name`：有名字总比空
    字符串好，而 `reason` 的模板会把空串走成「Vulkan 加速已就绪」那条无卡名分支。
    """
    devices = list(status.get("gpu_devices") or [])
    for kind in ("gpu", "igpu"):
        for item in devices:
            if not isinstance(item, dict):
                continue
            if str(item.get("kind") or "") != kind:
                continue
            # **先 strip 再回退，不能写成 `desc or name`。** 空白串 `"   "` 在
            # Python 里是 truthy，那样写会选中 desc、strip 成空串、然后跳过这台
            # 设备——卡名整个消失，`reason` 退化成无卡名分支。
            name = str(item.get("desc") or "").strip() or str(item.get("name") or "").strip()
            if name:
                return name
    return ""


def detect_asr_hardware(
    models_root: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """本机转录加速能力的完整读数。**键集与旧 `detect_nvidia_cuda` 完全一致。**

    逐键说明新旧语义：

    - `has_nvidia`：本机**有没有能用于加速的显卡**。现在不再只看 NVIDIA——
      核显也能跑 Vulkan，而用户不关心是哪家的卡。旧名保留是为了不炸前端。
    - `cuda_ready`：**底座是否就绪**。名字是历史包袱，语义是「GPU 加速能用」。
    - `gpu_name`：独显优先的卡名，取不到给空串。
    - `reason`：一句能直接显示给用户的中文。
    - `dll_dirs` / `cuda_dlls`：**保留为恒空列表**。旧前端若还读它们，得到的是
      「没有额外 DLL 目录」——这恰好是 Vulkan 底座的事实（DLL 就在变体目录里，
      由二进制自己加载，不需要我们挂任何路径）。删掉这两个键会让读它的旧代码
      拿到 `KeyError`。

    结果进 `_NVIDIA_CACHE`，`cached_nvidia` 才能继续当「上次探测结果」用。
    """
    root = _resolve_models_root(models_root)
    cache_key = str(root)
    cached = _NVIDIA_CACHE.get(cache_key)
    if cached is not None:
        return dict(cached)

    status = _runtime_status(root)
    ready = bool(status.get("ready"))
    gpu_name = _vulkan_gpu_name(status)
    installed = dict(status.get("installed") or {})
    active = str(status.get("active_variant") or "none")
    unhealthy = bool(status.get("vulkan_unhealthy"))
    # **未装底座时也要判得出「这机器有卡」。** 旧写法只看 ``gpu_name`` 与
    # ``installed["vulkan"]``，两者都依赖探活结果——而探活发生在底座装完之后。
    # 于是 RTX 4060 新机在首启前 ``has_nvidia=False``，
    # ``resolve_transcribe_device("auto", has_nvidia=False)`` 落成 ``"cpu"``，
    # 用户装完底座才发现配置里写着「只用 CPU」。
    #
    # 未装底座且未熔断时用 ``has_vulkan_loader()`` 做**有卡预判**：那是必要条件
    # （没装 Vulkan 加载器的机器一定跑不了 Vulkan），不是充分条件。装完底座探活
    # 之后 ``gpu_devices`` 有值，上面两条就接管了，预判自动退居二线。
    has_gpu = bool(gpu_name) or bool(installed.get("vulkan"))
    if not has_gpu and not ready and not unhealthy:
        has_gpu = _has_vulkan_loader()

    if not ready:
        reason = "尚未安装 CrispASR 推理底座（到设置页安装后即可加速）"
    elif unhealthy:
        broken = str(status.get("vulkan_unhealthy_reason") or "").strip()
        reason = "显卡加速上次运行失败，已改用 CPU" + (f"：{broken}" if broken else "")
    elif active == "vulkan" and gpu_name:
        reason = f"{gpu_name} 的 Vulkan 加速已就绪"
    elif active == "vulkan":
        reason = "Vulkan 加速已就绪"
    else:
        reason = "当前使用 CPU 底座（可装显卡加速底座提速）"

    # ``cuda_ready`` 的语义是「**GPU 加速**能用」，不是「底座装好了」。
    # 旧写法写 ``ready``，于是只装了 CPU 底座的机器会谎报 GPU 加速就绪——
    # 底栏显示「显卡加速已就绪」，实际每一次转录都走 CPU。三个条件缺一不可：
    # 底座就绪、活跃变体是 vulkan、且没有熔断。
    gpu_ready = bool(ready and active == _vulkan_variant() and not unhealthy)
    result = {
        "has_nvidia": has_gpu,
        "cuda_ready": gpu_ready,
        "gpu_name": gpu_name,
        "reason": reason,
        "cpu_threads": cpu_threads(),
        "dll_dirs": [],
        "cuda_dlls": [],
    }
    _NVIDIA_CACHE[cache_key] = dict(result)
    return result


def invalidate_hardware_cache(models_root: str | os.PathLike[str] | None = None) -> None:
    """清掉 ``detect_asr_hardware`` 的缓存。**装完/导入底座之后必须调它。**

    为什么必须有这个入口：``_NVIDIA_CACHE`` 是「上次探测结果」，而探测结果里最关键
    的两个字段（``gpu_name`` / ``cuda_ready``）都来自**底座装完之后的探活**。底座
    装好却不清缓存，前端重启前一直读到装之前那份读数，用户看到的是「装完了，可它
    还说尚未安装底座」——比不装更让人困惑。

    ``models_root=None`` 清全部：调用点多半刚做完一次「不知道落在哪个 root」的
    安装，留一份脏读数比多清一份代价大得多。
    """
    if models_root is None:
        _NVIDIA_CACHE.clear()
        return
    try:
        _NVIDIA_CACHE.pop(str(_resolve_models_root(models_root)), None)
    except Exception:  # noqa: BLE001 —— root 解析不出来就整份清掉，别留脏值
        _NVIDIA_CACHE.clear()


def detect_nvidia_cuda(
    models_root: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """`detect_asr_hardware` 的旧名转发壳。

    全仓还有 `service.py` 与 `onboard.py` 按旧名调用，而改名会把 Batch 3 的改动面
    无谓地推到 Batch 4/5。名字留下、语义换成「显卡加速就绪」，一条转发就够。
    """
    return detect_asr_hardware(models_root)


def resolve_transcribe_device(configured: str, *, has_nvidia: bool) -> str:
    """把用户配置解析成传给引擎的 `device`：`auto` 或 `cpu`。

    **取值域从 `cuda`/`cpu` 收成 `auto`/`cpu`。** 引擎自己读底座状态决定走
    Vulkan 还是 CPU（`crispasr.build_crispasr_command` 里的 `--gpu-backend`），
    所以这里只需要表达「可以试显卡」还是「只准用 CPU」两件事。

    - 显式 `cpu`：永远 CPU，即使有显卡；
    - 显式 `cuda`（老配置）：折成 `auto`——旧语义是「有 N 卡就用」，
      新语义是「能加速就加速」，同一件事；无卡时 `auto` 自己会落到 CPU；
    - 空值 / `auto` / `gpu`：有卡给 `auto`，无卡给 `cpu`。

    `has_nvidia` 参数保留：调用方还在传，且「无卡时直接给 cpu」能让引擎少一次
    无效的 Vulkan 尝试。
    """
    value = str(configured or "").strip().lower()
    if value == "cpu":
        return "cpu"
    return "auto" if has_nvidia else "cpu"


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
