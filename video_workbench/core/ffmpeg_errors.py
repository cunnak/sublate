"""FFmpeg 失败归因：把 stderr 末几行翻译成界面能直接展示的一句话。

规格来源是 `docs/plan-desktop-pro-redesign.md` §3.7 的归因表。那张表是唯一
owner，这里的匹配特征与中文文案逐条从它抄下来；改表必须同时改这里，反之亦然。

**为什么必须归因。** 硬编失败时 FFmpeg 的原文是 `[h264_nvenc @ ...] Cannot load nvcuda.dll`
这一类，用户看不出「换个 CPU 编码就能过」。`can_retry_software` 这一个布尔值就是
导出队列里那两个软解按钮的存在理由——前端据它决定展示不展示，后端据它决定重试不重试。

**为什么 tail_lines 只有 10 行。** 硬编初始化失败的真正原因几乎总在最后几行，而整段
stderr 可能有几千行；把它整段塞进 `detail` 会挤掉 `error_message_for_row` 那一句
（见 `app/errors.py` 的 WBError docstring）。
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from ..infra.files import human_bytes
from ..infra.resources import HARDWARE_ENCODERS

#: 七个结构化错误码（与 §3.7 归因表逐条对齐）。
HWENC_OOM = "HWENC_OOM"
HWENC_DRIVER_UNSUPPORTED = "HWENC_DRIVER_UNSUPPORTED"
HWENC_SESSION_LIMIT = "HWENC_SESSION_LIMIT"
DISK_FULL = "DISK_FULL"
HWENC_FAILED = "HWENC_FAILED"
UNSUPPORTED_FORMAT = "UNSUPPORTED_FORMAT"
FFMPEG_UNKNOWN = "FFMPEG_UNKNOWN"

CODES = (
    HWENC_OOM,
    HWENC_DRIVER_UNSUPPORTED,
    HWENC_SESSION_LIMIT,
    DISK_FULL,
    HWENC_FAILED,
    UNSUPPORTED_FORMAT,
    FFMPEG_UNKNOWN,
)

#: 人话原因。前五条逐字来自 §3.7 的「界面展示原因」列。
REASONS = {
    HWENC_OOM: "显卡显存不足，无法初始化硬件编码器",
    HWENC_DRIVER_UNSUPPORTED: "显卡驱动过旧或不支持当前分辨率/编码参数",
    HWENC_SESSION_LIMIT: "显卡并发编码会话数已达上限（常见于 N 卡消费级 3/5/8 路限制）",
    DISK_FULL: "目标输出磁盘空间耗尽，请清理或更换输出路径",
    HWENC_FAILED: "硬件编码器异常退出（可展开查看 stderr 末 10 行）",
    UNSUPPORTED_FORMAT: "源文件的封装或编码不受支持，无法解码",
    FFMPEG_UNKNOWN: "FFmpeg 执行失败，原因未识别（可展开查看 stderr 末 10 行）",
}

#: 允许一键降级 `libx264` 的码。DISK_FULL 先清空间、UNSUPPORTED_FORMAT 换素材、
#: FFMPEG_UNKNOWN 连原因都没认出来——这三类换 CPU 只是白跑一遍。
SOFTWARE_RETRYABLE = frozenset(
    {HWENC_OOM, HWENC_DRIVER_UNSUPPORTED, HWENC_SESSION_LIMIT, HWENC_FAILED}
)

#: stderr 末尾保留多少行（表里写的是「末 10 行」）。
TAIL_LINES = 10

_OOM_PATTERNS = (
    "out of memory",
    "cannot allocate memory",
    "cuda_error_out_of_memory",
    "out of video memory",
    "memory allocation failed",
)
_SESSION_PATTERNS = (
    "no capable devices",
    "openencodesessionex failed",
    "session limit",
    "max_num_sessions",
    "maximum number of concurrent sessions",
    "too many concurrent sessions",
    "session",
)
_DRIVER_PATTERNS = (
    "incompatible",
    "unsupported",
    "does not support",
    "driver version",
    "nvenc api",
    "minimum required nvidia driver",
    "not supported by the driver",
)
_DISK_PATTERNS = (
    "no space left on device",
    "disk full",
    "enospc",
    "not enough space",
    "there is not enough space",
)
_FORMAT_PATTERNS = (
    "unknown encoder",
    "encoder not found",
    "decoder not found",
    "unsupported codec",
    "could not find codec",
    "invalid data found when processing input",
    "moov atom not found",
    "no such filter",
    "does not contain any stream",
    "unsupported format",
    "could not open codec",
    "unknown decoder",
)

#: 判断「这段 stderr 是不是在说硬件编码器」。驱动/会话这两类特征词（`unsupported`、
#: `session`）太泛，不设这道门会把「Unsupported codec」也判成硬编问题。
_HW_CONTEXT = re.compile(
    r"nvenc|nvcuda|nvidia|amf|qsv|cuda|mfenc|d3d11|dxva|hardware encoder|hwaccel|videotoolbox",
    re.IGNORECASE,
)
_EXIT_RE = re.compile(r"exit\s+(\d+)", re.IGNORECASE)


@dataclass
class FFmpegErrorDiagnosis:
    """归因结果。四字段就是界面/队列需要的全部，不额外造派生字段。"""

    code: str
    human_reason: str
    can_retry_software: bool
    tail_lines: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "human_reason": self.human_reason,
            "can_retry_software": bool(self.can_retry_software),
            "tail_lines": list(self.tail_lines),
        }


def is_software_retryable(code: str) -> bool:
    return str(code or "") in SOFTWARE_RETRYABLE


def tail_of(text: str, limit: int = TAIL_LINES) -> list[str]:
    """取末尾 `limit` 行非空内容。空文本返回空列表（不返回 `[""]`）。"""
    lines = [line.rstrip() for line in str(text or "").replace("\r\n", "\n").split("\n")]
    return [line for line in lines if line.strip()][-max(1, int(limit or 1)) :]


def _has(text: str, patterns: tuple[str, ...]) -> bool:
    return any(pattern in text for pattern in patterns)


def _hardware_context(text: str, encoder: str) -> bool:
    if str(encoder or "").strip() in HARDWARE_ENCODERS:
        return True
    return bool(_HW_CONTEXT.search(text))


def classify(text: str, *, encoder: str = "", exit_code: int | None = None) -> str:
    """把一段 stderr 映射成七个码之一。

    判定顺序就是优先级，不能乱：

    1. `HWENC_OOM`——「out of memory」没有第二种解释；
    2. `HWENC_SESSION_LIMIT`——比驱动特征更具体，先判；
    3. `DISK_FULL`——「no space left」也是无歧义的，且它必须压过驱动那一行
       （硬编失败的同时磁盘满，用户该做的是清空间，不是换 CPU）；
    4. `HWENC_DRIVER_UNSUPPORTED`——**必须带硬件上下文**，否则「Unsupported codec」
       会被误判成驱动问题；
    5. `UNSUPPORTED_FORMAT`——只在**没有**硬件上下文时才认，与第 4 条互补；
    6. `HWENC_FAILED`——有硬件上下文且退出非 0（表里写的「其他硬编初始化失败」）；
    7. `FFMPEG_UNKNOWN`——兜底，不猜。
    """
    body = str(text or "").lower()
    hw = _hardware_context(body, encoder)
    failed = exit_code is None or int(exit_code) != 0
    if _has(body, _OOM_PATTERNS):
        return HWENC_OOM
    if _has(body, _SESSION_PATTERNS) and hw:
        return HWENC_SESSION_LIMIT
    if _has(body, _DISK_PATTERNS):
        return DISK_FULL
    if hw and _has(body, _DRIVER_PATTERNS):
        return HWENC_DRIVER_UNSUPPORTED
    if not hw and _has(body, _FORMAT_PATTERNS):
        return UNSUPPORTED_FORMAT
    if hw and failed:
        return HWENC_FAILED
    return FFMPEG_UNKNOWN


def diagnose(
    text: str,
    *,
    encoder: str = "",
    exit_code: int | None = None,
    limit: int = TAIL_LINES,
) -> FFmpegErrorDiagnosis:
    """归因一段 stderr，返回四字段结构化结果。"""
    code = classify(text, encoder=encoder, exit_code=exit_code)
    return FFmpegErrorDiagnosis(
        code=code,
        human_reason=REASONS[code],
        can_retry_software=code in SOFTWARE_RETRYABLE,
        tail_lines=tail_of(text, limit),
    )


def diagnose_error(
    exc: BaseException,
    *,
    encoder: str = "",
    limit: int = TAIL_LINES,
) -> FFmpegErrorDiagnosis:
    """从 `WBError` 里取出 message + detail 一起归因。

    `FFmpeg.run` 失败时把 stderr 末 15 行放进 `detail`、把「exit N」放进
    `message`，两边都要看：只看 detail 会丢掉退出码，只看 message 会丢掉原因。
    """
    message = str(getattr(exc, "message", "") or "")
    detail = str(getattr(exc, "detail", "") or "")
    text = "\n".join(part for part in (message, detail) if part)
    found = _EXIT_RE.search(message)
    exit_code = int(found.group(1)) if found else None
    return diagnose(text, encoder=encoder, exit_code=exit_code, limit=limit)


def disk_full_diagnosis(
    free_bytes: int,
    need_bytes: int,
    *,
    limit: int = TAIL_LINES,
) -> FFmpegErrorDiagnosis:
    """空间硬预检没过时的结构化归因（不入 stderr 那条路，但码与文案必须同源）。

    `need_bytes` 已经含 1.5 倍余量，缺口 = need − free；两个数都写进人话里，
    用户才知道该清多少——只说「空间不足」等于让他自己猜。
    """
    need = max(0, int(need_bytes or 0))
    free = max(0, int(free_bytes or 0))
    shortfall = max(0, need - free)
    reason = (
        f"目标输出磁盘空间耗尽：需要 {human_bytes(need)}，"
        f"可用 {human_bytes(free)}，还差 {human_bytes(shortfall)}"
    )
    return FFmpegErrorDiagnosis(
        code=DISK_FULL,
        human_reason=reason,
        can_retry_software=False,
        tail_lines=tail_of("", limit),
    )
