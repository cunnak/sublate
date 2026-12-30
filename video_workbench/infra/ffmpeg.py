"""ffmpeg / ffprobe 的唯一入口（P1-06）。

**为什么所有调用都收口在这里。** ffmpeg 的参数顺序很敏感（``-ss`` 放 ``-i`` 前面是
快速定位，放后面是逐帧解码），命令行拼错的表现往往不是报错，而是"导出的片子前
三秒是黑的"。把参数拼装集中在一个文件里，错一次就只错一处。

**为什么优先用配置目录里的二进制。** 用户机器上 ``PATH`` 里的 ffmpeg 可能是别的
软件（OBS、剪映）自带的老版本，行为不一致；``ffmpeg_dir`` 里那份是我们认的版本。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Sequence

from ..app.errors import WBError
from .resources import (
    SOFTWARE_ENCODER,
    SOFTWARE_ENCODER_ORDER,
    encoder_threads,
    encoder_video_args,
    hwenc_disabled,
    is_hardware_encoder,
    low_priority_flags,
)

_WIN = os.name == "nt"
_ALLOWED_BARE_BINARIES = frozenset({"ffmpeg", "ffmpeg.exe", "ffprobe", "ffprobe.exe"})


def _reject_same_path(src: str | Path, dest: str | Path) -> None:
    if not str(src or "").strip() or not str(dest or "").strip():
        return
    if os.path.normcase(os.path.realpath(str(src))) == os.path.normcase(os.path.realpath(str(dest))):
        raise WBError("VALIDATION", "输出路径不能与源文件相同", str(dest))


@dataclass(frozen=True)
class MediaInfo:
    """ffprobe 的一小撮字段。只要这些——其余字段用不上还占内存。"""

    duration_ms: int = 0
    width: int = 0
    height: int = 0
    fps: float = 0.0
    vcodec: str = ""
    acodec: str = ""
    has_video: bool = False
    has_audio: bool = False
    bytes: int = 0
    # 合并预检要判「能不能直接 copy」：像素格式与音频采样率/声道数不同就得转码
    pix_fmt: str = ""
    sample_rate: int = 0
    channels: int = 0

    @property
    def duration_s(self) -> float:
        return self.duration_ms / 1000.0


#: 打包内置 FFmpeg 目录的环境变量名。Electron 主进程在启动 Sidecar 时注入，
#: 值是 `resources/ffmpeg/bin` 这种"目录里躺着 ffmpeg.exe + ffprobe.exe"的路径。
BUNDLED_FFMPEG_ENV = "WB_BUNDLED_FFMPEG_DIR"


def _binary_in(directory: str | os.PathLike[str] | None, name: str) -> str | None:
    """在 `directory` 里找 `name`（Windows 补 .exe）。目录不存在/没有这个文件就 None。"""
    if not directory:
        return None
    stem = f"{name}.exe" if _WIN else name
    try:
        candidate = Path(directory) / stem
        if candidate.is_file():
            return str(candidate)
    except OSError:
        return None
    return None


def _names_the_binary(candidate: Path, name: str) -> bool:
    """这个文件本身的文件名是不是就叫 `name`（忽略大小写，Windows 允许带 `.exe`）。

    只用来回答"用户直指的那个 exe 就是我要找的那个吗"。**不是**大小写无关的路径比较：
    `C:/tools/ffmpeg.exe` 对 `ffprobe` 必须答 False，否则 `ffprobe` 会被解析成 ffmpeg。
    """
    wanted = name.strip().lower()
    try:
        actual = candidate.name.lower()
    except (OSError, ValueError):
        return False
    return actual in {wanted, f"{wanted}.exe"}


#: 冻结态内置 FFmpeg 相对 exe 的落点。打包目录形状是
#: `resources/sidecar/VideoWorkbenchSidecar.exe`，所以 `parents[1]` 正好是
#: `resources/`，内置那一份躺在 `resources/ffmpeg/bin`。
_FROZEN_FFMPEG_PARTS = ("ffmpeg", "bin")


def bundled_ffmpeg_dir() -> str | None:
    """内置 FFmpeg 目录的**唯一**判据，找不到返回 `None`。

    两条来源，严格按优先级：

    1. `WB_BUNDLED_FFMPEG_DIR` 非空 —— 原样返回。Electron 主进程拉起 Sidecar 时注入它，
       测试也靠它注入假目录；**它必须压过自动探测**，否则"我明确指了目录却没用上"会
       变成一个只在打包态出现、开发态复现不了的谜。
    2. `sys.frozen` 为真时，自动看 `Path(sys.executable).resolve().parents[1]/ffmpeg/bin`，
       且**同时**存在 `ffmpeg.exe` 与 `ffprobe.exe` 才算命中。

    第 2 条存在的理由：`VideoWorkbenchSidecar.exe --mcp` 会被 MCP 客户端**脱离 Electron
    直接拉起**，那种启动方式没有任何人注入环境变量。少了这条腿，干净机器上（PATH 里
    没有 ffmpeg）解析结果是 `missing`，而内置那一份明明就在 exe 旁边。

    "两个 exe 都在"是刻意的严格判据：只有 `ffmpeg.exe` 的目录多半是用户手放的一半，
    拿它当内置目录会让 `probe()` 在下一步才炸，报错点离成因很远。

    不抛异常：`sys.executable` 形状异常（层级不够）时按未命中处理，调用方照常往下走。
    """
    configured = os.environ.get(BUNDLED_FFMPEG_ENV, "").strip()
    if configured:
        return configured
    if not getattr(sys, "frozen", False):
        return None
    try:
        base = Path(sys.executable).resolve().parents[1]
    except (OSError, IndexError):
        return None
    candidate = base.joinpath(*_FROZEN_FFMPEG_PARTS)
    if _binary_in(candidate, "ffmpeg") and _binary_in(candidate, "ffprobe"):
        return str(candidate)
    return None


def resolve_binary(
    name: str, prefer_dir: str | os.PathLike[str] | None = None
) -> tuple[str | None, str]:
    """ffmpeg/ffprobe 的**唯一**解析真源，返回 `(路径, 来源)`。

    来源四档，严格按优先级：

    1. `"configured"` —— `prefer_dir`（用户显式配的 `storage.ffmpeg_dir`）。允许两种形状：
       目录（里面有 `ffmpeg.exe`），或直接指向 exe 的完整路径。**目录存在但没有 exe 不算命中**，
       必须继续往下走——否则"配了个空目录"会把内置/ PATH 里的那份永久遮住，
       而界面上看起来一切正常。

       直指 exe 那种形状**只有文件名与被找的 `name` 一致时才算命中**（忽略大小写，
       Windows 允许带 `.exe`）：`resolve_binary("ffmpeg", "C:/tools/ffmpeg.exe")` 返回它，
       而 `resolve_binary("ffprobe", "C:/tools/ffmpeg.exe")` **不返回它**——只把这个文件
       当目录线索，去它的同级目录找 `ffprobe.exe`，找不到就继续走 bundled → path → missing。
       否则 `FFmpeg(prefer_dir=...).ffprobe` 会拿到 ffmpeg.exe，`ffprobe -print_format json`
       必炸，且报错看起来像"用户装的 ffprobe 坏了"。
    2. `"bundled"` —— 内置的 LGPL 构建，判据收口在 `bundled_ffmpeg_dir()`：先是
       `WB_BUNDLED_FFMPEG_DIR`（Electron 注入 / 测试注入），冻结态再自动看
       `<exe 的上一级>/ffmpeg/bin`。**这里只调它一次，不另写一份判断**——
       两份判断迟早会不一致，而"到底在用哪一份 ffmpeg"正是设置页要回答的问题。
    3. `"path"` —— `shutil.which`。
    4. `"missing"` —— 都没有，路径为 None。

    不抛异常：调用方要能优雅降级（`require()` 才负责翻成 DEPENDENCY_MISSING）。
    """
    if prefer_dir:
        raw = str(prefer_dir)
        direct: Path | None = None
        try:
            candidate = Path(raw)
            if candidate.is_file():
                direct = candidate
        except OSError:
            direct = None
        if direct is not None:
            if _names_the_binary(direct, name):
                return str(direct), "configured"
            # 它指向的是**别的**二进制（典型：`storage.ffmpeg_dir` 被配成
            # `C:\tools\ffmpeg.exe`）。这时它只是一条"目录线索"：去它的同级目录找
            # 本次要的那个名字。**绝不能把这个文件本身当成 `name` 返回** ——
            # `FFmpeg(prefer_dir=...).ffprobe` 会拿到 ffmpeg.exe，`ffprobe -print_format
            # json` 必炸，而且报错长得像"用户装的 ffprobe 坏了"。
            found = _binary_in(direct.parent, name)
            if found:
                return found, "configured"
        else:
            found = _binary_in(raw, name)
            if found:
                return found, "configured"
    found = _binary_in(bundled_ffmpeg_dir(), name)
    if found:
        return found, "bundled"
    which = shutil.which(name)
    if which:
        return which, "path"
    return None, "missing"


def find_binary(name: str, prefer_dir: str | None = None) -> str | None:
    """先找配置目录，再找内置目录，再找 PATH。找不到返回 None（不要抛）。

    只是 `resolve_binary(...)[0]` 的薄壳：解析规则只有一份，别在这里复制第二份。
    """
    return resolve_binary(name, prefer_dir)[0]


def _ratio(text: Any) -> float:
    """ffprobe 的帧率是 ``"30000/1001"`` 这种分数，不是小数。"""
    raw = str(text or "").strip()
    if not raw:
        return 0.0
    if "/" in raw:
        num, _, den = raw.partition("/")
        try:
            return float(num) / float(den) if float(den) else 0.0
        except ValueError:
            return 0.0
    try:
        return float(raw)
    except ValueError:
        return 0.0


def parse_probe(payload: dict[str, Any], size: int = 0) -> MediaInfo:
    """把 ffprobe 的 JSON 摊平。缺字段不抛，全部按 0/"" 处理。"""
    streams = payload.get("streams") or []
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    fmt = payload.get("format") or {}
    duration = fmt.get("duration") or (video or {}).get("duration") or 0
    try:
        duration_ms = int(round(float(duration) * 1000))
    except (TypeError, ValueError):
        duration_ms = 0
    return MediaInfo(
        duration_ms=duration_ms,
        width=int((video or {}).get("width") or 0),
        height=int((video or {}).get("height") or 0),
        fps=_ratio((video or {}).get("r_frame_rate") or (video or {}).get("avg_frame_rate")),
        vcodec=str((video or {}).get("codec_name") or ""),
        acodec=str((audio or {}).get("codec_name") or ""),
        has_video=video is not None,
        has_audio=audio is not None,
        bytes=size,
        pix_fmt=str((video or {}).get("pix_fmt") or ""),
        sample_rate=int((audio or {}).get("sample_rate") or 0),
        channels=int((audio or {}).get("channels") or 0),
    )


_LOW_PRIORITY_FLAGS = 0
if _WIN:
    _LOW_PRIORITY_FLAGS = int(getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0)) | int(
        getattr(subprocess, "CREATE_NO_WINDOW", 0)
    )

SOFTWARE_ENCODER_FALLBACK = SOFTWARE_ENCODER
_PROBE_CANDIDATES: tuple[str, ...] = ("h264_nvenc", "h264_amf", "h264_qsv")
_ENCODER_CACHE: dict[tuple[str, ...], Any] = {}
_ENCODER_LOCK = threading.Lock()

#: 软编探测里各编码器**合法**的额外参数（实测自 LGPL 构建，见
#: build/accept/phase2_s1/lgpl-ffmpeg-probe.json）。三条红线：
#:
#: - h264_mf / libopenh264 / mpeg4 的 `-crf`、`-preset` 是**静默忽略**（exit=0 但完全不生效，
#:   ffmpeg 还会在 stderr 打 "has not been used for any stream"）⇒ 传了等于没传，必须换成 `-b:v`；
#: - h264_mf 的 `-profile:v` 直接 exit=-22 ⇒ 严禁传；
#: - libopenh264 的 `-profile:v baseline` 也是 exit=-22，只认 constrained_baseline / main / high。
#:
#: 探测只关心「能不能跑起来」，所以统一用三者都合法的 `-b:v`（探活档 1M，不是产品码率）。
_PROBE_EXTRA_ARGS: dict[str, tuple[str, ...]] = {
    "h264_mf": ("-b:v", "1M"),
    "libopenh264": ("-b:v", "1M"),
    "mpeg4": ("-b:v", "1M"),
}


def encoder_probe_command(ffmpeg_bin: str | Path, encoder: str) -> list[str]:
    """探测某个编码器是不是真的能用：编 0.2s 黑场丢进 null。

    为什么不扫 ffmpeg -encoders 的文本：那份列表说明的是"这个 ffmpeg 编译时带了
    什么"，不是"这台机器上跑得起来"。带了 h264_nvenc 而没有 NVIDIA 驱动、或者驱动
    版本不对时，列表里照样有它，一跑就报 Cannot load nvcuda.dll。只有真编一小段才
    算证据，代价是 0.2s 一帧。

    软编（h264_mf / libopenh264 / mpeg4）要补各自**合法**的参数，见 `_PROBE_EXTRA_ARGS`：
    对它们传 `-crf`/`-preset` 不会报错，只会被静默忽略——那种"探测通过"是假的。
    """
    extra = _PROBE_EXTRA_ARGS.get(str(encoder), ())
    return [
        str(ffmpeg_bin),
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=256x256:r=20:d=0.2",
        "-pix_fmt",
        "yuv420p",
        "-c:v",
        str(encoder),
        *extra,
        "-f",
        "null",
        "-",
    ]


def _probe_encoder(ffmpeg_bin: str | Path, encoder: str) -> bool:
    """真跑一次 0.2s 编码，`returncode == 0` 才算这个编码器在本机可用。

    **任何异常都记成"不可用"**（含超时、起不来、被测试打断）：探测是"找能用哪个"，
    不是"证明不能用哪个"。让它把异常抛出去，会让一次探测失败变成整条导出链失败，
    而调用方本来就有兜底路径。
    """
    try:
        done = subprocess.run(  # noqa: S603 —— 参数为列表，不经 shell
            encoder_probe_command(ffmpeg_bin, encoder),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
            creationflags=_LOW_PRIORITY_FLAGS,
            check=False,
        )
    except Exception:  # noqa: BLE001 —— 探测失败一律记成"这个编码器不可用"
        return False
    return done.returncode == 0


def detect_software_encoder(ffmpeg_bin: str | Path) -> str:
    """按 `SOFTWARE_ENCODER_ORDER` 逐个真机探测，返回第一个能用的软编。

    纯 LGPL 构建上 `libx264` 不存在，探测失败会被跳过，落到 `h264_mf` / `libopenh264` /
    `mpeg4`；用户自配完整 FFmpeg 时 `libx264` 第一顺位命中（画质最好）。全都不行时
    返回 `SOFTWARE_ENCODER`——那是**最终兜底名**，不代表本机真能用它（调用方要报错就报错，
    但至少命令里会写一个具体编码器名，而不是空串）。

    缓存键带 `"software"` 后缀，与硬编探测分开：同一条 ffmpeg 路径下两套结论互不覆盖。
    """
    key = (str(ffmpeg_bin), "software")
    with _ENCODER_LOCK:
        cached = _ENCODER_CACHE.get(key)
    if cached is not None:
        return str(cached)
    picked = SOFTWARE_ENCODER
    for name in SOFTWARE_ENCODER_ORDER:
        if _probe_encoder(ffmpeg_bin, name):
            picked = name
            break
    with _ENCODER_LOCK:
        _ENCODER_CACHE[key] = picked
    return picked


def detect_encoder(ffmpeg_bin: str | Path) -> str:
    """硬编优先（nvenc → amf → qsv），全不行就交给软编探测链。

    缓存键是 (ffmpeg_bin,)：换一个 ffmpeg 二进制（打包版 vs 开发态）就是另一套能力，
    不能共用一份结论。探测只跑一次，后面的每段重编码都吃这个结论。

    `WB_DISABLE_HWENC=1` 时**不探测硬件**，直接走软编探测链——注意仍然要探测软编：
    纯 LGPL 构建里 `libx264` 不存在，硬写 `SOFTWARE_ENCODER` 会拼出一条必失败的命令。
    """
    if hwenc_disabled():
        return detect_software_encoder(ffmpeg_bin)
    key = (str(ffmpeg_bin),)
    with _ENCODER_LOCK:
        cached = _ENCODER_CACHE.get(key)
    if cached is not None:
        return str(cached)
    picked = ""
    for name in _PROBE_CANDIDATES:
        if _probe_encoder(ffmpeg_bin, name):
            picked = name
            break
    if not picked:
        picked = detect_software_encoder(ffmpeg_bin)
    with _ENCODER_LOCK:
        _ENCODER_CACHE[key] = picked
    return picked


#: `-filter_complex` 超过此字符数（或整条命令行超过 `CMDLINE_SCRIPT_THRESHOLD`）时，
#: 自动落成临时 UTF-8 文件并改用 FFmpeg 的脚本载入参数（`-/filter_complex` 或
#: `-filter_complex_script`），绕开 Windows `CreateProcessW` 的 32,767 字符上限。
FILTER_COMPLEX_FILE_THRESHOLD = 2048
CMDLINE_SCRIPT_THRESHOLD = 8192
#: Windows `CreateProcessW` 上限为 32,767 字符；留足余量作为硬熔断阈值。
WIN_CMDLINE_SAFE_LIMIT = 30_000
#: FFmpeg 7.0+ 通用语法 `-/filter_complex`（8/9 已移除 `-filter_complex_script`），
#: FFmpeg 4–6 使用旧参数 `-filter_complex_script`；按真机探测结果缓存，不猜版本号。
_FILTER_SCRIPT_FLAGS: tuple[str, ...] = ("-/filter_complex", "-filter_complex_script")


def detect_filter_complex_file_flag(ffmpeg_bin: str | Path) -> str | None:
    """探测该 FFmpeg 支持从文件读 filter_complex 的哪个参数，均不支持返回 None。"""
    key = (str(ffmpeg_bin), "filter_complex_file_flag")
    with _ENCODER_LOCK:
        if key in _ENCODER_CACHE:
            cached = _ENCODER_CACHE[key]
            return str(cached) if cached else None
    picked: str | None = None
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            prefix="wb-fc-probe-",
            suffix=".txt",
            delete=False,
        ) as fh:
            fh.write("[0:v]null[vout]")
            tmp_path = Path(fh.name)
        for flag in _FILTER_SCRIPT_FLAGS:
            try:
                done = subprocess.run(  # noqa: S603 —— 参数为列表，不经 shell
                    [
                        str(ffmpeg_bin),
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-nostdin",
                        "-f",
                        "lavfi",
                        "-i",
                        "color=c=black:s=64x64:r=1:d=0.1",
                        flag,
                        str(tmp_path),
                        "-map",
                        "[vout]",
                        "-f",
                        "null",
                        "-",
                    ],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=10,
                    creationflags=_LOW_PRIORITY_FLAGS,
                    check=False,
                )
            except Exception:  # noqa: BLE001
                continue
            if done.returncode == 0:
                picked = flag
                break
    finally:
        if tmp_path is not None:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
    with _ENCODER_LOCK:
        _ENCODER_CACHE[key] = picked or ""
    return picked


def estimate_cmdline_length(args: Sequence[str], *, externalize_filter_complex: bool = True) -> int:
    """估算命令行传给 Windows CreateProcess 的字符长度。

    ``externalize_filter_complex=True`` 时模拟执行层把长 ``-filter_complex``
    置换成临时脚本路径后的真实长度，供 Step A 开跑前做 0 秒前置熔断。
    """
    items = [str(item) for item in args]
    if externalize_filter_complex and "-filter_complex" in items:
        idx = items.index("-filter_complex")
        if idx + 1 < len(items):
            graph = items[idx + 1]
            raw_len = len(subprocess.list2cmdline(items))
            if len(graph) >= FILTER_COMPLEX_FILE_THRESHOLD or raw_len >= CMDLINE_SCRIPT_THRESHOLD:
                placeholder = str(Path(tempfile.gettempdir()) / "wb-fc-placeholder-00000000.txt")
                items = [*items[:idx], "-/filter_complex", placeholder, *items[idx + 2 :]]
    return len(subprocess.list2cmdline(items))


def _prepare_filter_complex_script(
    args: Sequence[str],
) -> tuple[list[str], Path | None]:
    """长 ``-filter_complex`` 自动外置到临时 UTF-8 文件，返回 ``(新参数, 临时文件路径)``。"""
    run_args = [str(item) for item in args]
    if not run_args or "-filter_complex" not in run_args:
        return run_args, None
    idx = run_args.index("-filter_complex")
    if idx + 1 >= len(run_args):
        return run_args, None
    graph = run_args[idx + 1]
    raw_len = len(subprocess.list2cmdline(run_args))
    if len(graph) < FILTER_COMPLEX_FILE_THRESHOLD and raw_len < CMDLINE_SCRIPT_THRESHOLD:
        return run_args, None
    flag = detect_filter_complex_file_flag(run_args[0])
    if not flag:
        return run_args, None
    with tempfile.NamedTemporaryFile(
        mode="w",
        encoding="utf-8",
        prefix="wb-fc-",
        suffix=".txt",
        delete=False,
    ) as fh:
        fh.write(graph)
        script_path = Path(fh.name)
    replaced = [*run_args[:idx], flag, str(script_path), *run_args[idx + 2 :]]
    return replaced, script_path


def clear_encoder_cache() -> None:
    """清空探测缓存（测试用，也给"换了显卡想重测"留一个入口）。"""
    with _ENCODER_LOCK:
        _ENCODER_CACHE.clear()


def media_timeout(
    seconds: float, explicit: float | None = None, *, minimum: float = 600.0
) -> float:
    """长视频导出/烧录超时：显式指定则按指定值，否则 ``max(minimum, 时长 × 8)``。"""
    if explicit is not None and float(explicit) > 0:
        return float(explicit)
    return max(float(minimum), float(seconds or 0.0) * 8.0)


def _with_progress_args(args: list[Any]) -> list[Any]:
    """在输出路径前插入 ``-progress pipe:1 -nostats``，不改已有命令拼装契约。"""
    if not args:
        return args
    return [*args[:-1], "-progress", "pipe:1", "-nostats", args[-1]]


def _is_timeout_error(exc: WBError) -> bool:
    """区分超时与编码器本身故障：硬编超时再切更慢的 CPU 只会雪上加霜。"""
    return bool(getattr(exc, "timed_out", False))


def _next_fallback_encoder(
    active: str, attempted: Sequence[str], ffmpeg_bin: str | Path
) -> str | None:
    """给"这次编码失败了"挑下一个候选；没有可换的返回 None（调用方据此收手）。

    两条规则：

    1. 还在硬编 → 直接交给软编探测链（`detect_software_encoder`），不自己猜名字。
       猜一个本机不存在的 libx264，只会多烧一次完整编码。
    2. 已经在软编 → 沿 `SOFTWARE_ENCODER_ORDER` 里**本次没试过**的软编往后走一格。
       全部试完返回 None —— 调用方抛一个带完整尝试记录的错误，不做无限重试。

    判据一律用 `is_hardware_encoder` 的语义，不与任何字面量比。
    """
    if is_hardware_encoder(active):
        picked = detect_software_encoder(ffmpeg_bin)
        return picked if picked not in {str(item) for item in attempted} else None
    tried = {str(item) for item in attempted}
    # **只往表后面走，不回头。** 起点是 `active` 在表里的位置。
    #
    # 为什么必须"不回头"：探测链选中 `h264_mf` 的理由往往正是 `libx264` 在这份构建里
    # 不存在（纯 LGPL 构建就是这样）。从表头重新扫一遍会把 `libx264` 当成"还没试过的
    # 下一个"，白烧一次完整编码，然后必然再失败一次 —— 本函数开头那条"不自己猜名字"
    # 的规则要防的正是这件事，只是它发生在第二格。
    start = 0
    for index, name in enumerate(SOFTWARE_ENCODER_ORDER):
        if name == str(active):
            start = index + 1
            break
    if start == 0:
        # 名字不在表里（`h264_vaapi` 这类还没进表的硬编、或外部传进来的怪值）：
        # 没有任何位置信息，但**表头也不是有依据的选择** —— 表头 `libx264` 在纯 LGPL
        # 构建上根本不存在，从表头走等于白烧一次完整编码再失败一次，与上面那条
        # "不自己猜名字"的规则同一个病。所以这里问探测链要一个真实可用的名字。
        picked = detect_software_encoder(ffmpeg_bin)
        return picked if picked not in tried else None
    for name in SOFTWARE_ENCODER_ORDER[start:]:
        if name not in tried:
            return name
    return None


def _fallback_log_line(active: str, nxt: str, exc: WBError) -> str:
    """降级日志：一句话说清"从哪个换到哪个、为什么换"。

    两条文案分开写，因为两种降级对用户的含义完全不同：

    - **硬编 → 软编**：硬编彻底不可用，用户会明显感到变慢，但片子还是好的；
      文案保持「切限线程 CPU 重编码」，并**不点名**具体切到哪个软编 ——
      纯 LGPL 构建上探测出来的名字（`h264_mf` 等）对用户没有解释力，
      而写死一个本机可能不存在的名字反而误导排查。
    - **软编 → 软编**：这不是"硬编坏了"，是这一发编码器初始化/运行失败，
      换下一个。两个名字都写出来，否则用户看到的是一句含糊的"硬件编码失败"，
      而实际根本没用到硬编 —— 归因全错。
    """
    if is_hardware_encoder(active):
        return f"硬件编码失败，自动切限线程 CPU 重编码：{exc}"
    return f"软件编码器 {active} 失败，改用 {nxt} 重编码：{exc}"


class FFmpeg:
    """命令行封装。每个方法都只做一件事，方便单独替换/跳过。"""

    def __init__(self, prefer_dir=None, timeout=600.0, *, ffmpeg=None):
        self.prefer_dir = prefer_dir
        self.timeout = timeout
        self._ffmpeg_override = ffmpeg  # 显式可执行文件覆盖（测试替身）；仍走运行白名单

    # ------------------------------------------------------------ 可用性

    @property
    def ffmpeg(self) -> str | None:
        return self._ffmpeg_override or find_binary("ffmpeg", self.prefer_dir)

    @property
    def ffprobe(self) -> str | None:
        return find_binary("ffprobe", self.prefer_dir)

    @property
    def source(self) -> str:
        """ffmpeg 是从哪儿来的：`configured` / `bundled` / `path` / `missing`。

        给设置页和 `--check` 用：用户问"到底在用哪一份 ffmpeg"时，答案必须来自
        同一次解析（`resolve_binary`），不能另写一份判断——两份判断迟早会不一致。
        """
        return resolve_binary("ffmpeg", self.prefer_dir)[1]

    @property
    def available(self) -> bool:
        return bool(self.ffmpeg and self.ffprobe)

    def require(self) -> tuple[str, str]:
        if not self.available:
            raise WBError("DEPENDENCY_MISSING", "缺少 ffmpeg / ffprobe，请放到工具目录或加进 PATH")
        return self.ffmpeg or "", self.ffprobe or ""

    def _validate_run_binary(self, args: Sequence[str]) -> None:
        """纵深防线：只允许执行已解析的 ffmpeg/ffprobe 路径或标准二进制名，阻断任意命令执行。"""
        if not args:
            raise WBError("VALIDATION", "缺少外部命令参数")
        exe = str(args[0] or "").strip()
        if not exe or any(ord(ch) < 32 for ch in exe):
            raise WBError("VALIDATION", "外部命令可执行文件路径不合法")
        is_bare = "/" not in exe and "\\" not in exe and ":" not in exe
        if is_bare and exe.lower() in _ALLOWED_BARE_BINARIES:
            return
        allowed: set[str] = set()
        for resolved in (self.ffmpeg, self.ffprobe):
            if not resolved:
                continue
            allowed.add(os.path.normcase(os.path.abspath(resolved)))
            try:
                allowed.add(os.path.normcase(os.path.realpath(resolved)))
            except OSError:
                pass
        if not is_bare and allowed:
            cand_abs = os.path.normcase(os.path.abspath(exe))
            try:
                cand_real = os.path.normcase(os.path.realpath(exe))
            except OSError:
                cand_real = cand_abs
            if cand_abs in allowed or cand_real in allowed:
                return
        raise WBError("VALIDATION", f"不允许执行的外部命令：{Path(exe).name}", exe)

    # ------------------------------------------------------------ 执行

    def run(
        self,
        args: Sequence[str],
        timeout: float | None = None,
        *,
        should_cancel: Any = None,
        on_proc: Any = None,
        on_progress: Any = None,
    ) -> str:
        """跑一条 ffmpeg/ffprobe 命令，支持取消、超时、进度流与纵深二进制校验。"""
        from video_workbench.core.downloader import kill_tree

        self._validate_run_binary(args)
        limit = float(timeout if timeout is not None else self.timeout)
        run_args, script_path = _prepare_filter_complex_script(args)
        try:
            if _WIN:
                cmdline_len = len(subprocess.list2cmdline(run_args))
                if cmdline_len > WIN_CMDLINE_SAFE_LIMIT:
                    raise WBError(
                        "VALIDATION",
                        f"导出命令参数过长（{cmdline_len} 字符，超出 Windows 安全上限 {WIN_CMDLINE_SAFE_LIMIT}）",
                        f"args={len(run_args)}",
                    )
            popen_kwargs: dict[str, Any] = {}
            if _WIN:
                popen_kwargs["creationflags"] = low_priority_flags()
            if on_progress is not None:
                popen_kwargs["bufsize"] = 1
            try:
                proc = subprocess.Popen(  # noqa: S603 —— 参数为列表，不经 shell
                    run_args,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    **popen_kwargs,
                )
            except OSError as exc:
                if getattr(exc, "winerror", None) == 206:
                    raise WBError(
                        "PROCESS_FAILED",
                        "路径或导出命令超出 Windows 长度限制（WinError 206）",
                        str(exc),
                    ) from exc
                raise
            if on_proc is not None:
                try:
                    on_proc(proc)
                except Exception:  # noqa: BLE001 - 登记失败不该让命令跑不起来
                    pass
            deadline = time.monotonic() + limit if limit > 0 else None

            if on_progress is not None:
                return self._run_streaming(
                    proc,
                    run_args,
                    limit=limit,
                    deadline=deadline,
                    should_cancel=should_cancel,
                    on_progress=on_progress,
                    kill_tree=kill_tree,
                )

            stdout = ""
            stderr = ""
            while True:
                try:
                    stdout, stderr = proc.communicate(timeout=0.2)
                    break
                except subprocess.TimeoutExpired:
                    canceled = False
                    if should_cancel is not None:
                        try:
                            canceled = bool(should_cancel())
                        except Exception:  # noqa: BLE001 - 判取消出岔子就当没取消
                            canceled = False
                    if canceled:
                        kill_tree(proc.pid)
                        self._reap(proc)
                        raise WBError("CANCELED", "任务已取消")
                    if deadline is not None and time.monotonic() > deadline:
                        kill_tree(proc.pid)
                        self._reap(proc)
                        raise WBError(
                            "PROCESS_FAILED",
                            f"{Path(run_args[0]).name} 超时（{int(limit)} 秒）",
                            retryable=True,
                            timed_out=True,
                        )
            if proc.returncode != 0:
                tail = (stderr or stdout or "").strip().splitlines()[-15:]
                raise WBError(
                    "PROCESS_FAILED",
                    f"{Path(run_args[0]).name} 执行失败（exit {proc.returncode}）",
                    "\n".join(tail),
                    retryable=True,
                )
            return stdout
        finally:
            if script_path is not None:
                try:
                    script_path.unlink(missing_ok=True)
                except OSError:
                    pass

    def _run_streaming(
        self,
        proc: subprocess.Popen[str],
        args: Sequence[str],
        *,
        limit: float,
        deadline: float | None,
        should_cancel: Any,
        on_progress: Any,
        kill_tree: Any,
    ) -> str:
        from video_workbench.core.merger import parse_progress_line

        self._validate_run_binary(args)
        tail: list[str] = []

        def drain_stderr() -> None:
            if proc.stderr is None:
                return
            for line in proc.stderr:
                tail.append(line.rstrip("\n"))
                del tail[:-40]

        def drain_stdout() -> None:
            if proc.stdout is None:
                return
            for line in proc.stdout:
                fields = parse_progress_line(line)
                stamp = fields.get("out_time_us") or fields.get("out_time_ms")
                if stamp is None:
                    continue
                try:
                    micros = max(0, int(stamp))
                except ValueError:
                    continue
                try:
                    on_progress(micros)
                except Exception:  # noqa: BLE001 - 进度回调失败不该把编码搞挂
                    pass

        err_reader = threading.Thread(target=drain_stderr, name="wb-ffmpeg-stderr", daemon=True)
        out_reader = threading.Thread(target=drain_stdout, name="wb-ffmpeg-stdout", daemon=True)
        err_reader.start()
        out_reader.start()

        canceled = False
        timed_out = False
        try:
            while proc.poll() is None:
                if should_cancel is not None:
                    try:
                        canceled = bool(should_cancel())
                    except Exception:  # noqa: BLE001
                        canceled = False
                if canceled:
                    kill_tree(proc.pid)
                    self._reap(proc)
                    break
                if deadline is not None and time.monotonic() > deadline:
                    timed_out = True
                    kill_tree(proc.pid)
                    self._reap(proc)
                    break
                time.sleep(0.2)
        finally:
            out_reader.join(timeout=2)
            err_reader.join(timeout=2)

        if canceled:
            raise WBError("CANCELED", "任务已取消")
        if timed_out:
            raise WBError(
                "PROCESS_FAILED",
                f"{Path(args[0]).name} 超时（{int(limit)} 秒）",
                retryable=True,
                timed_out=True,
            )
        if proc.returncode != 0:
            raise WBError(
                "PROCESS_FAILED",
                f"{Path(args[0]).name} 执行失败（exit {proc.returncode}）",
                "\n".join(tail[-15:]),
                retryable=True,
            )
        return ""

    def probe(self, path: str | Path) -> MediaInfo:
        _, ffprobe = self.require()
        target = Path(path)
        if not target.is_file():
            raise WBError("NOT_FOUND", "文件不存在", str(target))
        out = self.run(
            [
                ffprobe,
                "-v",
                "error",
                "-print_format",
                "json",
                "-show_format",
                "-show_streams",
                str(target),
            ]
        )
        try:
            payload = json.loads(out or "{}")
        except ValueError as exc:
            raise WBError("PROCESS_FAILED", "ffprobe 输出不是 JSON", out[-800:]) from exc
        return parse_probe(payload, size=target.stat().st_size)

    # ------------------------------------------------------------ 抽帧

    def thumbnail(
        self,
        src: str | Path,
        dest: str | Path,
        *,
        at: float = 1.0,
        width: int = 480,
        quality: int = 4,
    ) -> Path:
        """抽一张缩略图。

        ``-ss`` 放在 ``-i`` 之前是"快速定位"（只解到关键帧附近），比放后面快一个数量级。
        代价是可能不准，但缩略图不需要准。
        """
        ffmpeg, _ = self.require()
        out = Path(dest)
        out.parent.mkdir(parents=True, exist_ok=True)
        self.run(
            [
                ffmpeg,
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-ss",
                f"{max(0.0, float(at)):.3f}",
                "-threads",
                "2",
                "-i",
                str(src),
                "-frames:v",
                "1",
                "-vf",
                f"scale={int(width)}:-2",
                "-q:v",
                str(int(quality)),
                str(out),
            ],
            timeout=120,
        )
        if not out.is_file() or out.stat().st_size == 0:
            raise WBError("PROCESS_FAILED", "抽帧没有产生文件", str(out))
        return out

    def extract_audio(
        self,
        src: str | Path,
        dest: str | Path,
        *,
        sample_rate: int = 16000,
        channels: int = 1,
    ) -> Path:
        """转录前的音频规整：16k 单声道 wav（faster-whisper 的标准输入）。

        统一走 `audio_mix.resync_filter()`，防止脏时间戳/PTS 坍缩簇把转录 WAV
        拉长并与视频时间轴脱节。
        """
        from ..core.audio_mix import resync_filter

        ffmpeg, _ = self.require()
        sr = int(sample_rate)
        out = Path(dest)
        out.parent.mkdir(parents=True, exist_ok=True)
        self.run(
            [
                ffmpeg,
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-threads",
                "2",
                "-i",
                str(src),
                "-vn",
                "-af",
                resync_filter(sr),
                "-ac",
                str(int(channels)),
                "-ar",
                str(sr),
                "-c:a",
                "pcm_s16le",
                str(out),
            ]
        )
        return out

    # ------------------------------------------------------------ 切片导出

    def _run_with_fallback(
        self,
        build_cmd: Any,
        *,
        output: Path,
        encoder: str | None,
        timeout: float,
        on_log: Any = None,
        on_progress: Any = None,
        should_cancel: Any = None,
        on_proc: Any = None,
        empty_message: str = "导出没有产生文件",
    ) -> Path:
        """硬编优先 + 非超时/非取消错误回退到软编的共享执行器。

        降级判据是**语义**的（`is_hardware_encoder`），不是和某个字面量比：
        纯 LGPL 构建上 `detect_encoder` 可能返回 `h264_mf`，若写成
        `active == SOFTWARE_ENCODER`（即 "libx264"），`h264_mf` 失败时会被判成"还在硬编"
        而去切一个本机根本不存在的 libx264 —— 白烧一次完整编码，归因还全错。

        已经处在软编时再失败，就沿 `SOFTWARE_ENCODER_ORDER` 里**剩下的**软编各试一次；
        全部试完仍失败则抛出带完整尝试记录的错误，不做无限重试。
        """
        ffmpeg, _ = self.require()
        active = str(encoder) if encoder else detect_encoder(ffmpeg)
        attempted: list[str] = [active]
        while True:
            decode_threads, encode_threads = encoder_threads(active)
            args = list(build_cmd(ffmpeg, active, decode_threads, encode_threads))
            if on_progress is not None:
                args = _with_progress_args(args)
            run_kwargs: dict[str, Any] = {
                "timeout": timeout,
                "should_cancel": should_cancel,
                "on_proc": on_proc,
            }
            if on_progress is not None:
                run_kwargs["on_progress"] = on_progress
            try:
                self.run(args, **run_kwargs)
                break
            except WBError as exc:
                if exc.code == "CANCELED" or _is_timeout_error(exc):
                    raise
                nxt = _next_fallback_encoder(active, attempted, ffmpeg)
                if nxt is None:
                    if len(attempted) > 1:
                        tried = ", ".join(attempted)
                        raise WBError(
                            "PROCESS_FAILED",
                            f"所有编码器都失败（已试：{tried}）",
                            exc.detail or exc.message,
                            retryable=exc.retryable,
                        ) from exc
                    raise
                if on_log is not None:
                    try:
                        on_log(_fallback_log_line(active, nxt, exc))
                    except Exception:  # noqa: BLE001 - 日志失败不影响导出
                        pass
                attempted.append(nxt)
                active = nxt
                if on_progress is not None:
                    try:
                        on_progress(0)
                    except Exception:  # noqa: BLE001
                        pass
                try:
                    output.unlink()
                except OSError:
                    pass
        if not output.is_file() or output.stat().st_size == 0:
            raise WBError("PROCESS_FAILED", empty_message, str(output))
        return output

    def export_clip(
        self,
        src: str | Path,
        dest: str | Path,
        *,
        start_ms: int,
        end_ms: int,
        mode: str = "precise",
        subtitle: str | Path = "",
        subtitle_mode: str = "none",
        crf: int = 18,
        preset: str = "medium",
        aspect: str = "16x9",
        vertical_mode: str = "center",
        crop_x: float = 0.5,
        focus: list[dict] | None = None,
        duration_ms: int = 0,
        src_crop: dict[str, int] | None = None,
        focus_cuts: list[int] | None = None,
        bgm: str | Path = "",
        bgm_volume: float = 0.25,
        bgm_duck: bool = True,
        fade_ms: int = 0,
        hud_events: list[Any] | None = None,
        loudnorm: bool = False,
        chapters_meta: str = "",
        fps: float = 0.0,
        encoder: str | None = None,
        timeout: float | None = None,
        on_progress: Any = None,
        on_log: Any = None,
        should_cancel: Any = None,
        on_proc: Any = None,
    ) -> Path:
        """按切点导出一段（P3-05）。命令拼装收口在 `core/exporter.build_args`。"""
        from ..core.exporter import build_args

        self.require()
        _reject_same_path(src, dest)
        _reject_same_path(subtitle, dest)
        output = Path(dest)
        source_audio = True
        if bgm or fade_ms or loudnorm:
            try:
                source_audio = bool(self.probe(src).has_audio)
            except WBError:
                source_audio = False
        output.parent.mkdir(parents=True, exist_ok=True)
        span_s = max(0.0, (int(end_ms) - int(start_ms)) / 1000.0)
        limit = media_timeout(span_s, timeout, minimum=self.timeout)
        return self._run_with_fallback(
            lambda ffmpeg, active, decode_threads, encode_threads: build_args(
                ffmpeg,
                src=str(src),
                dest=str(output),
                start_ms=start_ms,
                end_ms=end_ms,
                mode=mode,
                subtitle=str(subtitle),
                subtitle_mode=subtitle_mode,
                crf=crf,
                preset=preset,
                aspect=aspect,
                vertical_mode=vertical_mode,
                crop_x=crop_x,
                focus=focus,
                duration_ms=duration_ms,
                src_crop=src_crop,
                focus_cuts=focus_cuts,
                bgm=str(bgm or ""),
                bgm_volume=bgm_volume,
                bgm_duck=bgm_duck,
                fade_ms=fade_ms,
                hud_events=hud_events,
                loudnorm=loudnorm,
                chapters_meta=chapters_meta,
                fps=fps,
                source_audio=source_audio,
                encoder=active,
                decode_threads=decode_threads,
                encode_threads=encode_threads,
            ),
            output=output,
            encoder=encoder,
            timeout=limit,
            on_log=on_log,
            on_progress=on_progress,
            should_cancel=should_cancel,
            on_proc=on_proc,
            empty_message="导出没有产生文件",
        )

    # ---------------------------------------------------- 字幕 mux / 烧录

    def streams(self, path: str | Path) -> list[dict[str, Any]]:
        """读流清单。判断「软字幕有没有真的进去」只能看这里，命令退出码看不出这事。"""
        _, ffprobe = self.require()
        target = Path(path)
        if not target.is_file():
            raise WBError("NOT_FOUND", "文件不存在", str(target))
        out = self.run(
            [ffprobe, "-v", "error", "-print_format", "json", "-show_streams", str(target)]
        )
        try:
            payload = json.loads(out or "{}")
        except ValueError as exc:
            raise WBError("PROCESS_FAILED", "ffprobe 输出不是 JSON", out[-800:]) from exc
        return list(payload.get("streams") or [])

    def subtitle_streams(self, path: str | Path) -> list[dict[str, Any]]:
        return [s for s in self.streams(path) if s.get("codec_type") == "subtitle"]

    def merge_copy(
        self,
        list_path: str | Path,
        dest: str | Path,
        *,
        should_cancel: Any = None,
        on_proc: Any = None,
    ) -> Path:
        """快速拼接（`-f concat -c copy`）。规格一致才能用，判据在 `core/merger`。

        命令由 `merger.quick_command()` 拼——放在那边是为了单测能直接断言参数顺序，
        而不用起 ffmpeg。这里只负责建目录、跑、验产物。
        """
        from video_workbench.core.merger import quick_command

        ffmpeg, _ = self.require()
        listing = Path(list_path)
        if not listing.is_file():
            raise WBError("NOT_FOUND", "拼接清单不存在", str(listing))
        target = Path(dest)
        target.parent.mkdir(parents=True, exist_ok=True)
        self.run(
            quick_command(ffmpeg, listing, target),
            should_cancel=should_cancel,
            on_proc=on_proc,
        )
        if not target.is_file() or target.stat().st_size <= 0:
            raise WBError("PROCESS_FAILED", "拼接没有产生文件", str(target), retryable=True)
        return target

    def _reap(self, proc: subprocess.Popen, grace: float = 5.0) -> None:
        """等被杀的子进程退出；超时仍未退则强制 kill。"""
        deadline = time.monotonic() + grace
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                return
            time.sleep(0.1)
        try:
            proc.kill()
        except OSError:
            return
        try:
            proc.wait(timeout=grace)
        except subprocess.TimeoutExpired:
            pass

    def merge_precise(
        self,
        *,
        inputs: Sequence[str | Path],
        dest: str | Path,
        plan: dict[str, Any],
        segments_ms: Sequence[int] = (),
        expected_ms: int = 0,
        crf: int = 18,
        preset: str = "medium",
        on_progress: Any = None,
        should_cancel: Any = None,
        timeout: float | None = None,
        on_proc: Any = None,
        on_log: Any = None,
        tmp_dir: str | Path | None = None,
        encoder: str | None = None,
    ) -> Path:
        """精确合并：逐段规范化成统一 `.ts`，再 `-c copy` 无损拼接。

        旧实现是**一条命令 N 个 `-i`**：88 段就开 88 路并行解码，实测 1722 线程 /
        13552 句柄 / 2343 MB 内存 / 27228 字符命令行，把机器顶到硬重启；段数再多
        一点还会撞 Windows 32767 字符上限（`WinError 206`）。逐段做之后内存、线程、
        句柄、命令行长度全部与段数无关。

        中间统一走 MPEG-TS：SPS/PPS 内联在 Annex-B 流里，拼接时不会像 MP4 那样因为
        `avcC` 扩展数据不一致而花屏。代价是每段必须用同一个编码器 + 同一套规格参数，
        所以硬编中途失败就整体退回限线程 CPU 重来一次，绝不混着拼。

        `preset` 只为兼容旧调用保留；`libx264` 的预设由 `merger.PRECISE_PRESET`
        统一决定，不再由调用方传。
        """
        from video_workbench.core import merger as merger_core
        from video_workbench.core.downloader import kill_tree

        ffmpeg, _ = self.require()
        target = Path(dest)
        target.parent.mkdir(parents=True, exist_ok=True)
        sources = [Path(p) for p in inputs]
        if not sources:
            raise WBError("VALIDATION", "没有可合并的片段")

        work = Path(tmp_dir) if tmp_dir else target.parent / f"{target.stem}_segs"
        work.mkdir(parents=True, exist_ok=True)

        def note(text: str) -> None:
            if not on_log:
                return
            try:
                on_log(text)
            except Exception:
                pass

        infos = [self.probe(src) for src in sources]
        spans = [max(0, int(info.duration_ms or 0)) for info in infos]
        # service 侧把 fraction 映射到 0.10→0.95：规范化占这段的 0.10→0.90，
        # 封装占 0.90→0.95，所以规范化收在 0.94，留给封装与校验。
        normalize_share = 0.94

        def emit(done_ms: int, current_us: int) -> None:
            if not on_progress:
                return
            try:
                step = merger_core.merge_progress(
                    int(done_ms) * 1000 + max(0, int(current_us)),
                    spans,
                    expected_ms=expected_ms,
                )
            except Exception:
                return
            payload = dict(step)
            payload["fraction"] = round(normalize_share * float(step.get("fraction") or 0.0), 4)
            try:
                on_progress(payload)
            except Exception:
                pass

        def run_one(args: list[str], ts_path: Path, done_ms: int, limit: float) -> None:
            proc = subprocess.Popen(  # noqa: S603 —— 参数为列表，不经 shell
                args,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                creationflags=_LOW_PRIORITY_FLAGS,
            )
            if on_proc:
                try:
                    on_proc(proc)
                except Exception:
                    pass
            tail: list[str] = []

            def drain() -> None:
                assert proc.stderr is not None
                for line in proc.stderr:
                    tail.append(line.rstrip("\n"))
                    del tail[:-40]

            reader = threading.Thread(target=drain, name="wb-merge-seg-stderr", daemon=True)
            reader.start()

            deadline = time.monotonic() + max(1.0, float(limit))
            canceled = False
            timed_out = False
            try:
                assert proc.stdout is not None
                for line in proc.stdout:
                    fields = merger_core.parse_progress_line(line)
                    stamp = fields.get("out_time_us") or fields.get("out_time_ms")
                    if stamp is not None:
                        try:
                            micros = int(stamp)
                        except ValueError:
                            micros = 0
                        emit(done_ms, micros)
                    if should_cancel and should_cancel():
                        canceled = True
                        # kill_tree 收 pid、不收 Popen：传对象时 taskkill 拿到的是
                        # "<subprocess.Popen object at 0x...>"，静默失败后 wait 会一直等。
                        kill_tree(proc.pid)
                        break
                    if time.monotonic() > deadline:
                        timed_out = True
                        kill_tree(proc.pid)
                        break
                if canceled or timed_out:
                    self._reap(proc)
                else:
                    proc.wait(timeout=max(1.0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                timed_out = True
                kill_tree(proc.pid)
                self._reap(proc)
            finally:
                reader.join(timeout=2)

            if canceled:
                raise WBError("CANCELED", "已取消合并")
            if timed_out:
                raise WBError(
                    "PROCESS_FAILED",
                    "分段重编码超时，已中止",
                    f"{Path(ffmpeg).name} 超过 {int(limit)}s",
                    retryable=True,
                )
            if proc.returncode != 0 or not ts_path.is_file():
                detail = "\n".join(tail[-15:]) or f"exit {proc.returncode}"
                raise WBError("PROCESS_FAILED", "分段重编码失败", detail, retryable=True)
            if ts_path.stat().st_size <= 0:
                raise WBError(
                    "PROCESS_FAILED", "分段重编码产出空文件", str(ts_path), retryable=True
                )

        def run_all(use_encoder: str) -> list[Path]:
            ts_paths: list[Path] = []
            done_ms = 0
            for index, src in enumerate(sources, start=1):
                if should_cancel and should_cancel():
                    raise WBError("CANCELED", "已取消合并")
                info = infos[index - 1]
                ts_path = work / merger_core.segment_ts_name(index)
                args = merger_core.segment_normalize_command(
                    ffmpeg,
                    source=src,
                    dest=ts_path,
                    plan=plan,
                    encoder=use_encoder,
                    has_audio=bool(info.has_audio),
                    duration_ms=int(info.duration_ms or 0),
                    crf=crf,
                )
                limit = merger_core.segment_timeout(float(info.duration_ms or 0) / 1000.0, timeout)
                run_one(args, ts_path, done_ms, limit)
                ts_paths.append(ts_path)
                done_ms += max(0, int(info.duration_ms or 0))
            return ts_paths

        active = str(encoder) if encoder else detect_encoder(ffmpeg)
        decode_threads = merger_core.encoder_threads(active)[0]
        plan_w = plan.get("width")
        plan_h = plan.get("height")
        plan_fps = float(plan.get("fps") or 0)
        plan_sr = int(plan.get("sample_rate") or 0)
        note(
            f"精确重编码：{len(sources)} 段 → {plan_w}×{plan_h}"
            f" · {plan_fps:g}fps · {plan_sr}Hz"
            f"（编码器：{active}，解码 {decode_threads} 线程）"
        )

        try:
            # 降级判据同样是语义的：硬编失败 → 交给软编探测链；已在软编 → 沿
            # SOFTWARE_ENCODER_ORDER 里没试过的往后走一格；全试完则抛带记录的错，
            # 不做无限重试。
            attempted: list[str] = [active]
            while True:
                try:
                    ts_paths = run_all(active)
                    break
                except WBError as exc:
                    if exc.code == "CANCELED" or _is_timeout_error(exc):
                        raise
                    nxt = _next_fallback_encoder(active, attempted, ffmpeg)
                    if nxt is None:
                        if len(attempted) > 1:
                            raise WBError(
                                "PROCESS_FAILED",
                                f"所有编码器都失败（已试：{', '.join(attempted)}）",
                                exc.detail or exc.message,
                                retryable=exc.retryable,
                            ) from exc
                        raise
                    note(_fallback_log_line(active, nxt, exc))
                    for stale in work.glob("*.ts"):
                        try:
                            stale.unlink()
                        except OSError:
                            pass
                    attempted.append(nxt)
                    active = nxt

            listing = work / "segments.txt"
            # 每段真实时长必须现测规范化后的 `.ts`（而不是重编码前源文件的 `infos`）：
            # FLV 源头常见整秒截断 `onMetaData.duration`，写进 concat 清单会把接缝
            # 强行压塌成 1-tick PTS 坍缩簇；规范化后 `.ts` 的 `format.duration` 覆盖
            # 音视频较长流，既修正 MP4 的 `r_frame_rate` 元数据又零非单调 DTS。
            # 若任一段 `.ts` 探测不到有效时长，整份退回不写 `duration` 行，绝不猜值。
            ts_durations: list[int] = []
            for ts_path in ts_paths:
                try:
                    ms = int(self.probe(ts_path).duration_ms or 0)
                except WBError:
                    ms = 0
                if ms <= 0:
                    ts_durations = []
                    break
                ts_durations.append(ms)
            listing.write_text(
                merger_core.concat_list_text(ts_paths, ts_durations),
                encoding="utf-8",
            )
            emit(sum(spans), 0)
            self.run(
                merger_core.concat_ts_command(ffmpeg, listing=listing, dest=target),
                timeout=timeout or self.timeout,
                should_cancel=should_cancel,
                on_proc=on_proc,
            )
            if not target.is_file() or target.stat().st_size <= 0:
                raise WBError("PROCESS_FAILED", "拼接成片失败", str(target), retryable=True)
            if on_progress:
                try:
                    on_progress(
                        {
                            "done": len(ts_paths),
                            "index": len(ts_paths),
                            "total": len(ts_paths),
                            "file_fraction": 1.0,
                            "fraction": 1.0,
                        }
                    )
                except Exception:
                    pass
        except WBError:
            try:
                target.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        finally:
            for item in work.glob("*"):
                try:
                    item.unlink()
                except OSError:
                    pass
            try:
                work.rmdir()
            except OSError:
                pass

        return target

    def mux_subtitle(
        self,
        src: str | Path,
        subtitle: str | Path,
        dest: str | Path,
        *,
        language: str = "chi",
        title: str = "",
        should_cancel: Any = None,
        on_proc: Any = None,
    ) -> Path:
        """软字幕：视频/音频一律 ``-c copy``，只把字幕编成 ``mov_text``。"""
        ffmpeg, _ = self.require()
        _reject_same_path(src, dest)
        _reject_same_path(subtitle, dest)
        output = Path(dest)
        output.parent.mkdir(parents=True, exist_ok=True)
        args = [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            str(src),
            "-i",
            str(subtitle),
            "-map",
            "0:v:0",
            "-map",
            "0:a?",
            "-map",
            "1:0",
            "-c",
            "copy",
            "-c:s",
            "mov_text",
            "-metadata:s:s:0",
            f"language={language}",
        ]
        if title:
            args += ["-metadata:s:s:0", f"title={title}"]
        args += [str(output)]
        self.run(args, should_cancel=should_cancel, on_proc=on_proc)
        return output

    def burn_subtitle(
        self,
        src: str | Path,
        subtitle: str | Path,
        dest: str | Path,
        *,
        crf: int = 20,
        preset: str = "veryfast",
        encoder: str | None = None,
        duration_ms: int = 0,
        timeout: float | None = None,
        on_progress: Any = None,
        on_log: Any = None,
        should_cancel: Any = None,
        on_proc: Any = None,
    ) -> Path:
        """硬字幕：``ass`` 滤镜把样式画进画面，视频重编码；音频同步重编码并重同步 PTS，避免坍缩簇导致两轨错位。"""
        from ..core.audio_mix import resync_filter

        self.require()
        _reject_same_path(src, dest)
        _reject_same_path(subtitle, dest)
        output = Path(dest)
        output.parent.mkdir(parents=True, exist_ok=True)
        total_ms = int(duration_ms or 0)
        if total_ms <= 0 and timeout is None:
            try:
                total_ms = int(self.probe(src).duration_ms or 0)
            except WBError:
                total_ms = 0
        limit = media_timeout(total_ms / 1000.0, timeout, minimum=self.timeout)
        return self._run_with_fallback(
            lambda ffmpeg, active, decode_threads, encode_threads: [
                ffmpeg,
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-threads",
                str(int(decode_threads)),
                "-i",
                str(src),
                "-map",
                "0:v:0",
                "-map",
                "0:a?",
                "-vf",
                subtitle_filter(subtitle),
                *encoder_video_args(active, crf=crf, preset=preset, threads=encode_threads),
                "-af",
                resync_filter(48000),
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-ar",
                "48000",
                "-movflags",
                "+faststart",
                str(output),
            ],
            output=output,
            encoder=encoder,
            timeout=limit,
            on_log=on_log,
            on_progress=on_progress,
            should_cancel=should_cancel,
            on_proc=on_proc,
            empty_message="烧字幕没有产生文件",
        )


FILTER_UNSAFE_CHARS = "'`,;[]{}"

#: 镜像目录名：同一份字幕反复导出不要来回复制
_FILTER_MIRROR = "subs"


def mirror_for_filter(path: Path) -> Path:
    """把字幕文件复制到一个"滤镜安全"的临时路径，返回新路径。

    ffmpeg 的 filtergraph 有三层转义，文件名里一个 `'` 就能把引号提前关掉，
    报出来的是 `Error initializing filters / No such file or directory`——
    连文件名都不告诉你。与其跟解析器较劲，不如把文件放到我们自己起的安全名字下：
    只留字母数字和 `._-`，并且带上原路径哈希，不同项目同名文件不会互相覆盖。
    """
    import hashlib
    import os
    import shutil
    import tempfile

    stem = (
        "".join(ch if (ch.isalnum() or ch in "._-") else "_" for ch in path.stem)[:60] or "subtitle"
    )
    digest = hashlib.sha1(str(path).encode("utf-8")).hexdigest()[:10]
    name = f"{stem}-{digest}{path.suffix.lower()}"
    roots = [Path(tempfile.gettempdir()), Path(os.environ.get("SystemDrive", "C:")) / "wb-temp"]
    for root in roots:
        if any(ch in str(root) for ch in FILTER_UNSAFE_CHARS):
            continue
        dest = root / "video_workbench" / _FILTER_MIRROR / name
        try:
            dest.parent.mkdir(parents=True, exist_ok=True)
            if (
                not dest.is_file()
                or dest.stat().st_size != path.stat().st_size
                or dest.stat().st_mtime_ns < path.stat().st_mtime_ns
            ):
                shutil.copyfile(path, dest)
        except OSError:
            continue
        return dest
    return path


def filter_path(path: str | Path) -> str:
    """把路径塞进 ``-vf`` 的 filtergraph，返回带单引号与冒号转义的路径；含特殊字符先镜像。"""
    real = Path(path).resolve()
    if any(ch in str(real) for ch in FILTER_UNSAFE_CHARS):
        real = mirror_for_filter(real)
    text = real.as_posix().replace(":", "\\:")
    return "'" + text + "'"


#: libass 只吃 ASS/SSA；其余字幕格式必须先由 ffmpeg 的 ``subtitles`` 滤镜转一遍
ASS_LIKE_SUFFIXES = (".ass", ".ssa")


def subtitle_filter(path: str | Path) -> str:
    """按扩展名选出正确的烧录滤镜。

    实测：把 ``.srt`` 直接喂给 ``ass=`` 会得到
    ``Could not create a libass track when reading file '…'``，接着是
    ``Error opening output files: Invalid argument``（退出码 -22），
    而我们日志里只剩一句「ffmpeg 执行失败」——看不出是字幕格式配错了滤镜。

    没有字幕文件（`subtitle_mode="none"` 或用户没挂字幕）时返回空串，调用方
    据此跳过滤镜，而不是拼出一个 `subtitles=''` 让 ffmpeg 去开一个不存在的文件。
    """
    if not str(path or "").strip():
        return ""
    suffix = Path(str(path)).suffix.lower()
    name = "ass" if suffix in ASS_LIKE_SUFFIXES else "subtitles"
    return f"{name}={filter_path(path)}"


def best_thumb_time(duration_ms: int, offset_s: float = 1.0) -> float:
    """挑个抽帧时间点：太靠头可能还是黑场，取 10% 处但不超过 offset 之后的区间。"""
    total = max(0.0, duration_ms / 1000.0)
    if total <= 0:
        return offset_s
    return min(max(offset_s, total * 0.1), max(0.0, total - 0.2))
