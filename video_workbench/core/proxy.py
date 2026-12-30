"""H.264 Proxy 代理工作流：Chromium 播不了的素材先转一份 720p 代理。

规格来源：`docs/plan-desktop-pro-redesign.md` §3.2 第 2 条。三条硬约束，缺一条
整个工作流就不成立：

1. **代理只服务预览**。所有导出/切片/合并严格绑定原始母版路径，代理文件永远不参与
   最终渲染。这条不靠"记得别用错"来守：`ProxyManager.mark_ready` 在写状态前就
   拒绝 `proxy_path == source_path`，而状态表里根本不存母版路径。
2. **短边 ≤ 720p + GOP 15**。720p 是为了让 4K 素材在时间轴上拖得动；GOP 15 是为了
   帧级 Seek 不用等关键帧（默认 250 帧的 GOP 拖一次要等半秒）。宽高必须偶数对齐，
   否则 yuv420p 直接报 "width not divisible by 2"。
3. **低优先级 + 重任务并发**。构建走 `low_priority_flags()`（FFmpeg.run 内部已带）
   与 `heavy_concurrency()` 信号量（service 把它登记进 heavy 池），不能让代理构建把
   用户正在等的导出挤死。

状态机五态（`media.proxy.status` 事件的载荷就是这里的 `status`）：
`none` / `queued` / `building` / `ready` / `error`。
"""

from __future__ import annotations

import hashlib
import os
import re
import threading
from pathlib import Path
from typing import Any, Callable

from ..app.errors import WBError
from ..infra.resources import SOFTWARE_ENCODER, encoder_video_args
from . import ffmpeg_errors

#: 事件名（与 `desktop/shared/ipc-contract.ts` 的 `WbEventMap` 同名同形）。
PROXY_EVENT = "media.proxy.status"
#: 五态。顺序就是生命周期顺序，测试与前端都按它断言。
PROXY_STATES = ("none", "queued", "building", "ready", "error")

PROXY_SHORT_SIDE = 720
PROXY_GOP = 15
PROXY_PIX_FMT = "yuv420p"
PROXY_AUDIO_KBPS = 128
PROXY_CRF = 24
PROXY_PRESET = "veryfast"

#: 代理档的目标码率，与导出档的 `SOFTWARE_BITRATE_KBPS`（8000）**故意分开**。
#: 代理是给人快速预览的 720p 低码件，套导出档码率会让它比导出成片还费空间——
#: 实测同一段 720p 代理：改造前 libx264 crf24 = 407 KB / 1.08 Mbps，
#: 沿用 8000k 的 h264_mf = 1413 KB / 3.77 Mbps（3.5 倍）。
#:
#: 限制（别当成"已与改造前持平"）：`h264_mf` 的 `pc_vbr` 是峰值约束 VBR，
#: 低码率段**不严格服从**目标值——要 1500k 实测出 2.02 Mbps、要 2500k 实测出
#: 3.13 Mbps（3 秒高动态合成源容易过冲）。2000k 只是把代理拉回 2 Mbps 量级，
#: 不等于 libx264 crf24 的 1.08 Mbps。只有需要显式码率的编码器吃这个值：
#: libx264 走 crf、mpeg4 走 q:v，两者不受影响。
PROXY_BITRATE_KBPS = 2000

#: 硬编不可用时的兜底参数（§3.2 逐字：libx264 -preset veryfast -crf 24）。
PROXY_SOFTWARE_ARGS = [
    "-c:v",
    SOFTWARE_ENCODER,
    "-preset",
    PROXY_PRESET,
    "-crf",
    str(PROXY_CRF),
]

#: 浏览器能直接播的容器。webm 在里面：8bit vp9/vp8 的 webm 是 Chromium 的原生能力，
#: 只有高位深 vp9 才需要代理（由 `high_bit_depth` 那一路判）。
CONTAINER_ALLOWED = frozenset({".mp4", ".mov", ".m4v", ".webm"})

#: 编码别名 → 展示名。hvc1/hev1 是 HEVC 的 sample entry 写法，prores 有五种变体。
_CODEC_LABELS = {
    "hevc": "HEVC",
    "h265": "HEVC",
    "hvc1": "HEVC",
    "hev1": "HEVC",
    "av1": "AV1",
    "av01": "AV1",
    "prores": "ProRes",
    "apch": "ProRes",
    "apcn": "ProRes",
    "apcs": "ProRes",
    "apco": "ProRes",
    "ap4h": "ProRes",
}

_SAFE_SEGMENT = re.compile(r"[^0-9A-Za-z_.-]+")


def normalize_ext(container_ext: str) -> str:
    """`.MKV` / `mkv` / `"*.mkv"` 都收成 `.mkv`。"""
    text = str(container_ext or "").strip().lower().lstrip("*")
    if not text:
        return ""
    return text if text.startswith(".") else "." + text


def high_bit_depth(pix_fmt: str) -> int:
    """从像素格式反推位深；8bit 与认不出来都返回 0。

    只认两种写法：`yuv420p10le` 这种「p 后面跟位深」，以及 `p010le` 这种
    「0 开头的三位」。为什么要卡这么死：`nv12` 以 12 结尾但它是 8bit，松匹配会把它
    判成 12bit，于是每一段普通 H.264 都被迫生成代理。
    """
    text = str(pix_fmt or "").strip().lower()
    if not text:
        return 0
    for suffix in ("le", "be"):
        if text.endswith(suffix):
            text = text[: -len(suffix)]
            break
    digits = ""
    for char in reversed(text):
        if not char.isdigit():
            break
        digits = char + digits
    if not digits:
        return 0
    if len(digits) >= 3 and digits.startswith("0"):
        value = int(digits)
    elif text[: -len(digits)].endswith("p"):
        value = int(digits)
    else:
        return 0
    return value if value >= 9 else 0


def needs_proxy(
    codec: str,
    container_ext: str,
    *,
    pix_fmt: str = "",
    force_always: bool = False,
) -> tuple[bool, str]:
    """要不要给这段素材做代理；第二个值是给用户看的一句理由（不需要时是空串）。

    触发条件就是 §3.2 列的那三条：Chromium 不支持的编码、高位深、非 mp4/mov 容器。
    用户显式打开「始终使用代理剪辑」时无条件为真——那是产品开关，不是兜底。
    """
    if force_always:
        return True, "已开启「始终使用代理剪辑」"
    label = _CODEC_LABELS.get(str(codec or "").strip().lower())
    if label:
        return True, f"{label} 编码 Chromium 无法解码，需要代理"
    depth = high_bit_depth(pix_fmt)
    if depth:
        return True, f"{depth}bit 高位深画面 Chromium 无法解码，需要代理"
    ext = normalize_ext(container_ext)
    if ext and ext not in CONTAINER_ALLOWED:
        return True, f"{ext} 容器不在浏览器可播范围内，需要代理"
    return False, ""


def source_key(source_path: str | Path) -> str:
    """母版路径的短指纹（8 位）。按路径而不是按内容：整片算一遍 sha 比转码还慢。"""
    text = os.path.normcase(os.path.abspath(str(source_path)))
    return hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()[:8]


def _safe_segment(value: str, fallback: str = "item", limit: int = 48) -> str:
    text = _SAFE_SEGMENT.sub("_", str(value or "").strip()).strip("._")
    return (text or fallback)[:limit]


def proxy_output_path(cache_root: str | Path, project_id: str, source_path: str | Path) -> Path:
    """`<cache_root>/proxies/<project_id>_<source_sha8>_proxy.mp4`（§3.2 逐字）。"""
    return (
        Path(cache_root)
        / "proxies"
        / f"{_safe_segment(project_id, 'project')}_{source_key(source_path)}_proxy.mp4"
    )


def proxy_target_size(width: int, height: int) -> tuple[int, int]:
    """短边压到 ≤720p 后的目标尺寸；两边都偶数对齐。拿不到尺寸时返回 `(0, 0)`。

    偶数对齐用向下取偶而不是四舍五入：取偶后可能比 720 小 1 像素，但**绝不会**超过
    720，也绝不会出现奇数宽高（后者会让 yuv420p 直接失败）。
    """
    w = int(width or 0)
    h = int(height or 0)
    if w <= 0 or h <= 0:
        return (0, 0)
    short = min(w, h)
    if short > PROXY_SHORT_SIDE:
        scale = PROXY_SHORT_SIDE / float(short)
        w = int(round(w * scale))
        h = int(round(h * scale))
    return (_even(w), _even(h))


def _even(value: int) -> int:
    return max(2, int(value) // 2 * 2)


def _scale_filter(width: int, height: int) -> str:
    """有确切尺寸就用 `scale=WxH`；没有就让 FFmpeg 自己按表达式算。

    表达式版的 `-2` 是「保持比例并取偶数」，所以即使 probe 没跑到，也不会产出
    奇数宽高。逗号必须留在单引号里，否则会被 FFmpeg 当成滤镜分隔符。
    """
    target_w, target_h = proxy_target_size(width, height)
    if target_w > 0 and target_h > 0:
        return f"scale={target_w}:{target_h}"
    cap = str(PROXY_SHORT_SIDE)
    return f"scale=w='if(gt(iw,ih),-2,min({cap},iw))':h='if(gt(iw,ih),min({cap},ih),-2)'"


def _strip_pix_fmt(args: list[str]) -> list[str]:
    """把 `encoder_args` 里自带的 `-pix_fmt` 摘掉，让本模块统一追加一份。

    不摘的话同一条命令里会出现两个 `-pix_fmt`（`encoder_video_args` 每个分支都自带
    `yuv420p`）。重复本身 FFmpeg 能忍，但「这条命令到底要求什么像素格式」会变成
    "看最后一个"，验收时数不清。
    """
    out: list[str] = []
    skip = False
    for token in args:
        if skip:
            skip = False
            continue
        if token == "-pix_fmt":
            skip = True
            continue
        out.append(token)
    return out


def proxy_encoder_args(encoder: str, *, bitrate_kbps: int = 0) -> list[str]:
    """按编码器名给出 `-c:v ...` 那一段；未知/空一律按软编。

    `bitrate_kbps` 只对需要显式码率的编码器（`h264_mf` / `libopenh264`）生效，
    不传就用代理档 `PROXY_BITRATE_KBPS`（不是导出档的 8000k）。libx264 走 crf、
    mpeg4 走 q:v，由 `encoder_video_args` 内部分派，不受这个参数影响。

    这里**故意**只把 `libx264`（以及空名）走 `PROXY_SOFTWARE_ARGS`：那张表是
    libx264 的 `-preset veryfast -crf 24` 档，代理档位比导出档低一截，不能直接复用
    `encoder_video_args("libx264")` 的导出参数。其余名字（硬编，以及 LGPL 构建里的
    `h264_mf` / `libopenh264` / `mpeg4`）一律走 `encoder_video_args` 拿**各自的**
    码控参数——`h264_mf` 要 `-b:v`、`mpeg4` 要 `-q:v`，套 libx264 的 `-crf` 表
    会被 FFmpeg 静默忽略（exit=0、文件合法、画质掉到没人测过的默认值）。

    ⇒ 别把它"统一"成 `is_software_encoder(name)` 全走 libx264 表：那会把 `h264_mf`
    从 `-b:v` 打回 `-crf`，是纯 LGPL 构建上的假参数。
    """
    name = str(encoder or "").strip()
    if not name or name == SOFTWARE_ENCODER:
        return list(PROXY_SOFTWARE_ARGS)
    return _strip_pix_fmt(encoder_video_args(name, bitrate_kbps=bitrate_kbps or PROXY_BITRATE_KBPS))


def build_proxy_ffmpeg_args(
    source: str | Path,
    dest: str | Path,
    *,
    encoder_args: list[str] | None = None,
    width: int = 0,
    height: int = 0,
    ffmpeg_bin: str = "ffmpeg",
) -> list[str]:
    """拼代理转码命令。

    `encoder_args` 为 None 时走软编兜底（`libx264 -preset veryfast -crf 24`），
    这是「硬编不可用」这条路的唯一出口。`-sn -dn` 必须留着：mkv 里的字幕轨
    搬进 mp4 会直接 mux 失败，而代理根本不需要字幕。
    """
    video = list(encoder_args) if encoder_args else list(PROXY_SOFTWARE_ARGS)
    video = _strip_pix_fmt(video)
    return [
        str(ffmpeg_bin),
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-y",
        "-i",
        str(source),
        "-vf",
        _scale_filter(width, height),
        *video,
        "-g",
        str(PROXY_GOP),
        "-pix_fmt",
        PROXY_PIX_FMT,
        "-c:a",
        "aac",
        "-b:a",
        f"{PROXY_AUDIO_KBPS}k",
        "-sn",
        "-dn",
        "-movflags",
        "+faststart",
        str(dest),
    ]


def _with_progress(args: list[str]) -> list[str]:
    """在输出路径前插 `-progress pipe:1 -nostats`（与 `infra/ffmpeg.py` 同形）。"""
    if not args:
        return args
    return [*args[:-1], "-progress", "pipe:1", "-nostats", args[-1]]


def status_payload(project_id: str, state: dict[str, Any] | None = None) -> dict[str, Any]:
    """把内部状态收成 `MediaProxyStatus` 的六个字段（一个不多、一个不少）。"""
    raw = dict(state or {})
    status = str(raw.get("status") or "none")
    if status not in PROXY_STATES:
        status = "none"
    progress = int(raw.get("progress") or 0)
    return {
        "project_id": str(project_id or ""),
        "status": status,
        "progress": max(0, min(100, progress)),
        "proxy_path": str(raw.get("proxy_path") or ""),
        "codec": str(raw.get("codec") or ""),
        "reason": str(raw.get("reason") or ""),
    }


class ProxyManager:
    """进程内的 Proxy 状态表 + 状态广播。

    状态只活在内存里：代理文件本身就是缓存，重启后 `status` 会按「文件在不在」
    重新判成 `ready` 或 `none`，不需要额外的持久化账本。
    """

    def __init__(
        self,
        cache_root: str | Path,
        *,
        events: Any = None,
        logger: Callable[[str], None] | None = None,
    ) -> None:
        self.cache_root = Path(cache_root)
        self._events = events
        self._logger = logger
        self._lock = threading.Lock()
        self._states: dict[str, dict[str, Any]] = {}

    # ------------------------------------------------------------ 读

    @property
    def proxies_root(self) -> Path:
        return self.cache_root / "proxies"

    def raw(self, project_id: str) -> dict[str, Any]:
        with self._lock:
            return dict(self._states.get(str(project_id or "")) or {})

    def status(self, project_id: str) -> dict[str, Any]:
        return status_payload(project_id, self.raw(project_id))

    def job_id(self, project_id: str) -> str:
        return str(self.raw(project_id).get("job_id") or "")

    # ------------------------------------------------------------ 写

    def _emit(self, payload: dict[str, Any]) -> None:
        events = self._events
        if events is None:
            return
        try:
            events.emit_now(PROXY_EVENT, payload)
        except Exception as exc:  # noqa: BLE001 - 广播失败不该让转码跟着挂
            if self._logger is not None:
                self._logger(f"代理状态广播失败：{exc}")

    def _set(self, project_id: str, **fields: Any) -> dict[str, Any]:
        pid = str(project_id or "")
        with self._lock:
            state = self._states.setdefault(pid, {})
            state.update(fields)
            snapshot = dict(state)
        payload = status_payload(pid, snapshot)
        self._emit(payload)
        return payload

    def mark_queued(
        self,
        project_id: str,
        *,
        job_id: str = "",
        codec: str = "",
        proxy_path: str = "",
        source_path: str = "",
    ) -> dict[str, Any]:
        """入队。**此刻 `proxy_path` 一律留空**：文件还没生成，给了路径前端就会去播。"""
        if proxy_path and source_path and _same_path(proxy_path, source_path):
            raise ValueError("代理路径不能等于原始母版路径")
        return self._set(
            project_id,
            status="queued",
            progress=0,
            proxy_path="",
            codec=str(codec or ""),
            reason="",
            job_id=str(job_id or ""),
            source_path=str(source_path or ""),
            target_path=str(proxy_path or ""),
        )

    def mark_building(self, project_id: str, *, progress: int = 0) -> dict[str, Any]:
        return self._set(
            project_id, status="building", progress=max(0, min(99, int(progress))), reason=""
        )

    def mark_progress(self, project_id: str, progress: int) -> dict[str, Any]:
        with self._lock:
            state = self._states.setdefault(str(project_id or ""), {})
            if state.get("status") != "building":
                return status_payload(project_id, dict(state))
        return self._set(project_id, progress=max(0, min(99, int(progress))))

    def mark_ready(
        self, project_id: str, *, proxy_path: str | Path, codec: str = ""
    ) -> dict[str, Any]:
        """代理可用。这是唯一会把 `proxy_path` 写进状态的地方，母版路径在这里被拒。"""
        source_path = str(self.raw(project_id).get("source_path") or "")
        target = str(proxy_path or "")
        if source_path and _same_path(target, source_path):
            raise ValueError("代理路径不能等于原始母版路径")
        return self._set(
            project_id,
            status="ready",
            progress=100,
            proxy_path=target,
            codec=str(codec or self.raw(project_id).get("codec") or ""),
            reason="",
        )

    def mark_error(self, project_id: str, *, reason: str, codec: str = "") -> dict[str, Any]:
        text = str(reason or "").strip() or ffmpeg_errors.REASONS[ffmpeg_errors.FFMPEG_UNKNOWN]
        return self._set(
            project_id,
            status="error",
            proxy_path="",
            progress=0,
            codec=str(codec or self.raw(project_id).get("codec") or ""),
            reason=text,
        )

    def forget(self, project_id: str = "") -> None:
        with self._lock:
            if project_id:
                self._states.pop(str(project_id or ""), None)
            else:
                self._states.clear()

    # ------------------------------------------------------------ 清理

    def clear(self, project_id: str = "") -> dict[str, int]:
        """删 `<cache_root>/proxies/` 下的产物；**不碰任何源文件**。

        单项目模式按文件名前缀匹配，不依赖状态表（状态表重启就没了，产物还在）。
        """
        root = self.proxies_root
        removed = 0
        if root.is_dir():
            pattern = "*_proxy.mp4"
            if project_id:
                pattern = f"{_safe_segment(project_id, 'project')}_*_proxy.mp4"
            for path in sorted(root.glob(pattern)):
                if not path.is_file():
                    continue
                try:
                    path.unlink()
                    removed += 1
                except OSError as exc:
                    if self._logger is not None:
                        self._logger(f"代理清理失败：{path}（{exc}）")
        self.forget(project_id)
        if self._events is not None:
            self._emit(status_payload(project_id))
        return {"removed": removed}


def _same_path(left: str | Path, right: str | Path) -> bool:
    try:
        return os.path.normcase(os.path.abspath(str(left))) == os.path.normcase(
            os.path.abspath(str(right))
        )
    except (OSError, ValueError):  # pragma: no cover - 非法路径按「不同」处理
        return False


def run_proxy(
    *,
    run: Callable[..., Any],
    source: str | Path,
    dest: str | Path,
    ffmpeg_bin: str,
    encoder: str = SOFTWARE_ENCODER,
    software_encoder: str = SOFTWARE_ENCODER,
    width: int = 0,
    height: int = 0,
    duration_ms: int = 0,
    on_progress: Callable[[int], None] | None = None,
    on_log: Callable[[str], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
    on_proc: Callable[[Any], None] | None = None,
    timeout: float | None = None,
) -> dict[str, Any]:
    """编码一份代理；硬编失败自动降级到软编重跑一次。

    降级目标由**调用方注入**（`software_encoder`，service 侧走 `detect_software_encoder`
    拿），默认值仍是 `SOFTWARE_ENCODER` 所以旧调用点行为不变。这里**不**自己做探测：
    本模块是纯命令拼装层，探测要起子进程、还会让单测真跑 ffmpeg。

    返回 `{encoder, fallback, diagnosis}`：`fallback` 为真说明这次是降级跑成的，
    `diagnosis` 是失败那次的归因（成功时为 None）。两条信息都要回给上层——只报
    "成功"会让用户不知道自己的硬编坏了。
    """
    target = Path(dest)
    target.parent.mkdir(parents=True, exist_ok=True)
    total_us = max(0, int(duration_ms or 0)) * 1000
    fallback_encoder = str(software_encoder or SOFTWARE_ENCODER)
    active = str(encoder or fallback_encoder)
    diagnosis: ffmpeg_errors.FFmpegErrorDiagnosis | None = None
    fallback = False

    def _cancelled() -> bool:
        if should_cancel is None:
            return False
        try:
            return bool(should_cancel())
        except Exception:  # noqa: BLE001 - 判取消出岔子按未取消处理
            return False

    while True:
        if _cancelled():
            raise WBError("CANCELED", "代理构建已取消")
        args = build_proxy_ffmpeg_args(
            source,
            target,
            encoder_args=proxy_encoder_args(active, bitrate_kbps=PROXY_BITRATE_KBPS),
            width=width,
            height=height,
            ffmpeg_bin=ffmpeg_bin,
        )
        run_kwargs: dict[str, Any] = {
            "timeout": timeout,
            "should_cancel": should_cancel,
            "on_proc": on_proc,
        }
        if on_progress is not None:
            args = _with_progress(args)

            def report(micros: int, _total: int = total_us) -> None:
                if _total <= 0:
                    return
                on_progress(max(0, min(99, int(int(micros) * 100 / _total))))

            run_kwargs["on_progress"] = report
        try:
            run(args, **run_kwargs)
        except Exception as exc:  # noqa: BLE001 - 归因要看到全部失败形状
            found = ffmpeg_errors.diagnose_error(exc, encoder=active)
            diagnosis = found
            if _cancelled() or getattr(exc, "code", "") == "CANCELED":
                raise WBError("CANCELED", "代理构建已取消") from exc
            if (
                found.can_retry_software
                and active != fallback_encoder
                and not getattr(exc, "timed_out", False)
            ):
                if on_log is not None:
                    on_log(f"硬件编码失败（{found.code}），改用 CPU 软解重跑：{found.human_reason}")
                active = fallback_encoder
                fallback = True
                try:
                    target.unlink()
                except OSError:
                    pass
                continue
            raise
        if _cancelled():
            raise WBError("CANCELED", "代理构建已取消")
        return {"encoder": active, "fallback": fallback, "diagnosis": diagnosis}
