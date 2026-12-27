"""切片候选的视觉精析（P6-01）。

前面几层（P3-01/02）只看得见字幕：位置对不对、句读吸附准不准、分数怎么算，
全是从文字和弹幕热度推出来的。它有个天然盲区——**文字漂亮的窗口可能是空镜**。

这一层补的就是这个：给 Top N 候选各抽 3 帧画面（开头/中间/结尾）和一小段音频，
交给 vision 模型复核，回来只改三样东西：

- ``score``：更准的分数（画面撑不撑得起）
- ``title``：更具体的标题
- ``reason``：说清加减分依据

**刻意不改 ``start_ms`` / ``end_ms``**。理由有两条：

1. 起止点是 P3-02 用句/词边界 + 2 秒容差吸附出来的，还过了 1 帧对齐校验。
   让模型顺手改时间，等于把它辛苦对齐的东西交给一个只会看图的模型重排。
2. ``wb_candidate`` 里 ``locked`` 的行代表"人已经确认过"，精析只允许改分和文案，
   边界一动，"锁定"就名不副实。

没配 vision 模型时整层跳过（``notes`` 里写清楚），不阻断候选生成——
功能不能被配置页锁住。
"""

from __future__ import annotations

import base64
import json
import logging
import math
import re
import shutil
import struct
import wave
from pathlib import Path
from typing import Any, Callable, Sequence

from video_workbench.app.errors import WBError
from video_workbench.core import chapters_export, clip_ranges
from video_workbench.core.prompt_loader import (
    PROMPTS_DIR,
    load_prompt_file,
    resolve_prompt_path,
)
from video_workbench.infra.jsonfix import parse_json

logger = logging.getLogger(__name__)
PROMPT_PATH = PROMPTS_DIR / "clip_refine.md"

#: 每个候选抽几帧。3 帧（头/中/尾）是性价比拐点：再多，模型也只是在看同一张幻灯片。
FRAME_COUNT = 3
#: 多段候选总帧数上限：超过 6 段时沿列表均匀挑 6 段各取中点，绝不抽到被删水段。
MAX_MULTI_RANGE_FRAMES = 6
#: 抽帧宽度。vision 模型通常会把长边压到 768 以内，给 480 足够认画面类型。
FRAME_WIDTH = 480
#: ffmpeg `-q:v`，2 最好 31 最差。6 大概是"能看清是 PPT 还是人"的档位。
FRAME_QUALITY = 6
#: 单次最多精析几个候选。按分数取 Top N——低分候选本来就要被删，不值得再花一次请求。
VISION_TOPN = 6
#: 标题上限，与 B 站章节标题上限一致（16 字）。
TITLE_MAX = chapters_export.BILIBILI_CHAPTER_TITLE_MAX
#: 相邻帧平均灰度差（0–1）低于该阈值视为纯固定画面，本地跳过 VLM 复核。
STATIC_CHANGE_THRESHOLD = 0.045
#: 过暗/过曝帧不作为封面首选。
DARK_LUMA = 15.0
BRIGHT_LUMA = 245.0
VISUAL_TERMS_MAX = 8
VISUAL_SUMMARY_MAX = 120
#: 单帧 base64 超过这个大小就丢弃（真实 480px JPEG 约 30–60KB，1.5MB 是异常值）。
MAX_IMAGE_BYTES = 1_500_000
#: 音频片段：单声道 16k，最多截 20 秒，只用来算响度/静音比例。
AUDIO_SAMPLE_RATE = 16_000
AUDIO_MAX_SECONDS = 20.0
#: 低于这个 RMS 当作静音（dBFS）。
SILENCE_DBFS = -45.0

SYSTEM = "你是严谨的短视频编导，只输出 JSON。"

#: 明确不是图像能力问题的上游错误（鉴权、限流、超时、断网、5xx、未配置）。
_NON_IMAGE_ERROR_CODES = frozenset(
    {
        "LLM_AUTH",
        "LLM_FORBIDDEN",
        "LLM_RATE_LIMIT",
        "LLM_TIMEOUT",
        "NETWORK",
        "LLM_UPSTREAM",
        "LLM_NOT_CONFIGURED",
        "CANCELED",
    }
)
_NON_IMAGE_STATUSES = frozenset({401, 403, 404, 408, 429})
_IMAGE_TOKENS = (
    "image_url",
    "input_image",
    "image content",
    "image input",
    "image block",
    "images",
    "image",
    "multimodal",
    "vision",
    "多模态",
    "图像",
    "图片",
)
_NEGATIVE_MARKERS = (
    "not support",
    "unsupported",
    "does not support",
    "do not support",
    "doesn't support",
    "not accept",
    "cannot process",
    "can't process",
    "only support text",
    "text-only",
    "text only",
    "invalid content type",
    "unsupported content type",
    "input should be a valid string",
    "不支持",
    "仅支持文本",
    "只支持文本",
    "纯文本模型",
    "不接受图片",
    "无法处理图像",
)
_IMAGE_ERROR_RE = re.compile(
    r"(?:image_url|input_image|images?|multimodal|vision|多模态|图像|图片)"
    r"[\s\S]{0,80}(?:not support|unsupported|does not support|do not support|doesn't support|"
    r"not accept|cannot process|can't process|text-only|text only|only support text|"
    r"invalid content type|unsupported content type|input should be a valid string|extra_forbidden|"
    r"不支持|仅支持文本|只支持文本|纯文本模型)"
    r"|(?:not support|unsupported|invalid content type|unsupported content type|"
    r"input should be a valid string|extra_forbidden|不支持|仅支持|只支持)"
    r"[\s\S]{0,80}(?:image_url|input_image|images?|multimodal|vision|多模态|图像|图片)"
    r"|image_url[\s\S]{0,60}(?:invalid value|invalid_request_error)",
    re.IGNORECASE,
)


def is_image_unsupported_error(exc: BaseException) -> bool:
    """精准判定上游拒绝图像输入，绝不把 401 / 超时 / 限流 / 5xx 误判成不支持看图。"""
    code = str(getattr(exc, "code", "") or "")
    if code in _NON_IMAGE_ERROR_CODES:
        return False
    status = int(getattr(exc, "status", 0) or 0)
    if status in _NON_IMAGE_STATUSES or status >= 500:
        return False
    if status and status not in (400, 422):
        return False
    message = str(getattr(exc, "message", "") or "") or str(exc or "")
    detail = str(getattr(exc, "detail", "") or "")
    text = (message + " " + detail).strip().lower()
    if not text or not any(token in text for token in _IMAGE_TOKENS):
        return False
    if ("timeout" in text or "timed out" in text or "rate limit" in text) and status not in (
        400,
        422,
    ):
        return False
    # 模型名本身含 image/vision 但报「模型不存在」时，不是图像输入问题。
    if (
        "image_url" not in text
        and "multimodal" not in text
        and "input_image" not in text
        and ("model not found" in text or "no such model" in text or "model does not exist" in text)
    ):
        return False
    return bool(_IMAGE_ERROR_RE.search(text)) or (
        status in (400, 422)
        and any(marker in text for marker in _NEGATIVE_MARKERS)
        and (
            "image_url" in text
            or "multimodal" in text
            or "不支持图像" in text
            or "not support image" in text
        )
    )


def build_image_input_error(model: str, *, used_default: bool) -> WBError:
    """构造带 msg_code / msg_params 与纯中文指路的「模型不支持看图」错误。"""
    model_name = str(model or "").strip() or "未知模型"
    if used_default:
        msg_code = "err.VISION_DEFAULT_MODEL_NOT_MULTIMODAL"
        message = (
            f"当前默认模型（{model_name}）不支持图像输入，请在「设置 → 模型 → "
            "按任务指定模型 → 图像理解（视觉精析）」中指定多模态模型"
        )
    else:
        msg_code = "err.VISION_TASK_MODEL_NOT_MULTIMODAL"
        message = (
            f"图像理解模型（{model_name}）不支持图像输入，请在「设置 → 模型 → "
            "按任务指定模型 → 图像理解（视觉精析）」中更换为多模态模型"
        )
    return WBError(
        "LLM_BAD_REQUEST",
        message,
        retryable=False,
        msg_code=msg_code,
        msg_params={"model": model_name},
    )


# ----------------------------------------------------------------- 小工具


def load_prompt() -> str:
    return load_prompt_file(resolve_prompt_path(PROMPT_PATH, "clip_refine.md"))


def stamp(ms: int) -> str:
    """毫秒 → `mm:ss.s`。"""
    total = max(0, int(ms)) / 1000.0
    return f"{int(total // 60):02d}:{total % 60:04.1f}"


def frame_offsets(start_ms: int, end_ms: int, count: int = FRAME_COUNT) -> list[int]:
    """在窗口内均匀取 ``count`` 个时间点（不含端点）。

    不含端点是有意的：切点两侧各差半帧，抽到的可能是上一段或下一段的画面。
    取 ``(i+1)/(count+1)`` 的位置，头尾各留一点余量。
    """
    start = max(0, int(start_ms))
    end = max(start + 1, int(end_ms))
    n = max(1, int(count))
    return [int(start + (end - start) * (i + 1) / (n + 1)) for i in range(n)]


def frame_offsets_for_ranges(
    ranges: Sequence[dict[str, Any]],
    *,
    count: int = FRAME_COUNT,
    max_frames: int = MAX_MULTI_RANGE_FRAMES,
) -> list[int]:
    """多段候选抽帧：每段取中点；段数超过 max_frames 时均匀挑段。

    单段（len <= 1）等价于 frame_offsets，保证既有单段精析零回归。
    """
    rows = [r for r in ranges or [] if int(r.get("end_ms") or 0) > int(r.get("start_ms") or 0)]
    if len(rows) <= 1:
        if not rows:
            return []
        row = rows[0]
        return frame_offsets(int(row["start_ms"]), int(row["end_ms"]), count)
    limit = max(1, int(max_frames))
    picked = rows
    if len(rows) > limit:
        picked = [rows[int(round(i * (len(rows) - 1) / (limit - 1)))] for i in range(limit)]
    offsets = [int((int(r["start_ms"]) + int(r["end_ms"])) // 2) for r in picked]
    return offsets[:limit]


def _strip_fence(text: str) -> str:
    raw = (text or "").strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```[a-zA-Z]*\s*", "", raw)
        raw = re.sub(r"\s*```$", "", raw)
    return raw.strip()


def _first_json(text: str) -> str:
    raw = _strip_fence(text)
    start = raw.find("{")
    end = raw.rfind("}")
    if start < 0 or end <= start:
        raise WBError("LLM_BAD_RESPONSE", "模型没有返回 JSON 对象")
    return raw[start : end + 1]


# ----------------------------------------------------------------- 抽帧


def candidate_frame_offsets(
    start_ms: int,
    end_ms: int,
    *,
    count: int = FRAME_COUNT,
    ranges: Sequence[dict[str, Any]] | None = None,
) -> list[int]:
    """候选实际抽帧的绝对毫秒点（多段只取保留子段中点）。"""
    multi_ranges = [
        r for r in (ranges or []) if int(r.get("end_ms") or 0) > int(r.get("start_ms") or 0)
    ]
    if len(multi_ranges) > 1:
        return frame_offsets_for_ranges(multi_ranges, count=count)
    return frame_offsets(start_ms, end_ms, count)


def analyze_frames_local(
    paths: Sequence[str | Path],
    offsets_ms: Sequence[int] = (),
) -> dict[str, Any]:
    """本地零成本预筛：灰度帧差 + 拉普拉斯清晰度，不调模型。

    相邻帧最大平均灰度差低于 STATIC_CHANGE_THRESHOLD（且可解码帧 ≥2）判为纯静态。
    过暗（luma<15）/过曝（luma>245）帧不作封面首选；全黑白或全不可解码时回退中间帧。
    """
    fallback_ms = int(offsets_ms[len(offsets_ms) // 2]) if offsets_ms else 0
    result: dict[str, Any] = {
        "is_static": False,
        "best_cover_ms": fallback_ms,
        "decoded_count": 0,
        "max_change": 0.0,
    }
    try:
        import numpy as np  # noqa: PLC0415 - 本地轻量门控按需加载
        from PIL import Image  # noqa: PLC0415
    except (ImportError, OSError):
        logger.debug("跳过本地静态帧预筛：缺少 numpy 或 Pillow", exc_info=True)
        return result

    items: list[tuple[int, float, float, Any]] = []
    for index, raw_path in enumerate(paths or []):
        try:
            with Image.open(raw_path) as im:
                gray = im.convert("L").resize((160, 90))
                arr = np.asarray(gray, dtype=np.float32)
        except Exception:  # noqa: BLE001 - 假字节/坏帧不计入可解码帧
            logger.debug("本地预筛解码单帧失败：%s", raw_path, exc_info=True)
            continue
        at_ms = int(offsets_ms[index]) if index < len(offsets_ms) else fallback_ms
        luma = float(np.mean(arr))
        lap = (
            arr[1:-1, 1:-1] * -4.0 + arr[:-2, 1:-1] + arr[2:, 1:-1] + arr[1:-1, :-2] + arr[1:-1, 2:]
        )
        sharpness = float(np.var(lap))
        items.append((at_ms, luma, sharpness, arr))

    if not items:
        return result
    changes = [
        float(np.mean(np.abs(items[i + 1][3] - items[i][3]))) / 255.0 for i in range(len(items) - 1)
    ]
    max_change = max(changes) if changes else 0.0
    decent = [it for it in items if DARK_LUMA <= it[1] <= BRIGHT_LUMA]
    if decent:
        best_ms = max(decent, key=lambda it: it[2])[0]
    else:
        best_ms = items[len(items) // 2][0]
    result.update(
        {
            "is_static": bool(len(items) >= 2 and max_change < STATIC_CHANGE_THRESHOLD),
            "best_cover_ms": int(best_ms),
            "decoded_count": len(items),
            "max_change": round(max_change, 5),
        }
    )
    return result


def extract_frames(
    ffmpeg: Any,
    source: str | Path,
    *,
    start_ms: int,
    end_ms: int,
    out_dir: str | Path,
    stem: str,
    count: int = FRAME_COUNT,
    ranges: Sequence[dict[str, Any]] | None = None,
) -> list[Path]:
    """按窗口抽帧。多段候选按每子段中点抽（绝不落入被删水段）。"""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    paths: list[Path] = []
    offsets = candidate_frame_offsets(start_ms, end_ms, count=count, ranges=ranges)
    for index, at_ms in enumerate(offsets):
        dest = out / f"{stem}_{index}.jpg"
        try:
            ffmpeg.thumbnail(
                source, dest, at=at_ms / 1000.0, width=FRAME_WIDTH, quality=FRAME_QUALITY
            )
        except Exception:  # noqa: BLE001 - 单帧失败不该毁掉整次精析
            logger.debug("精析抽帧失败：source=%s at_ms=%s", source, at_ms, exc_info=True)
            continue
        if dest.is_file() and dest.stat().st_size:
            paths.append(dest)
    return paths


def data_url(path: str | Path) -> str:
    """读成 `data:image/jpeg;base64,...`。太大的一律丢掉（返回空串）。"""
    file = Path(path)
    size = file.stat().st_size if file.is_file() else 0
    if not size or size > MAX_IMAGE_BYTES:
        return ""
    raw = base64.b64encode(file.read_bytes()).decode("ascii")
    return f"data:image/jpeg;base64,{raw}"


# ----------------------------------------------------------------- 音频片段


def extract_audio_snippet(
    ffmpeg: Any,
    source: str | Path,
    dest: str | Path,
    *,
    start_ms: int,
    end_ms: int,
    seconds: float = AUDIO_MAX_SECONDS,
) -> Path | None:
    """截一小段 wav（单声道 16k）。只为了算响度/静音比例，不做识别。"""
    from .audio_mix import resync_filter

    ffmpeg_bin, _ = ffmpeg.require()
    out = Path(dest)
    out.parent.mkdir(parents=True, exist_ok=True)
    span = min(max(0.2, float(seconds)), max(0.2, (int(end_ms) - int(start_ms)) / 1000.0))
    try:
        ffmpeg.run(
            [
                ffmpeg_bin,
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-ss",
                f"{max(0, int(start_ms)) / 1000.0:.3f}",
                "-t",
                f"{span:.3f}",
                "-i",
                str(source),
                "-vn",
                "-af",
                resync_filter(AUDIO_SAMPLE_RATE),
                "-ac",
                "1",
                "-ar",
                str(AUDIO_SAMPLE_RATE),
                "-f",
                "wav",
                str(out),
            ],
            timeout=60,
        )
    except Exception:  # noqa: BLE001 - 没音轨/解码失败都只是"没有响度信息"
        logger.debug("提取精析音频片段失败：source=%s", source, exc_info=True)
        return None
    return out if out.is_file() and out.stat().st_size else None


def audio_features(wav_path: str | Path) -> dict[str, float]:
    """从 wav 算峰值/RMS/静音比例。

    没有 numpy 或文件读不了时返回空 dict——上游据此少一句描述，而不是报错。
    """
    try:
        import numpy as np  # noqa: PLC0415 - 只在真要看音频时才需要
    except (ImportError, OSError):
        logger.debug("跳过音频响度特征：numpy 不可用", exc_info=True)
        return {}
    file = Path(wav_path)
    if not file.is_file():
        return {}
    try:
        with wave.open(str(file), "rb") as fh:
            frames = fh.readframes(fh.getnframes())
            width = fh.getsampwidth()
        if width != 2 or not frames:
            return {}
        data = np.frombuffer(frames, dtype="<i2").astype("float32") / 32768.0
    except (OSError, wave.Error, ValueError, EOFError, struct.error):
        logger.debug("解析精析音频特征失败：%s", file, exc_info=True)
        return {}
    if data.size == 0:
        return {}
    peak = float(np.max(np.abs(data)))
    rms = float(math.sqrt(float(np.mean(np.square(data)))))
    # 每 50ms 一格看静音比例：整段都静音和"中间有停顿"是两件事
    step = max(1, int(AUDIO_SAMPLE_RATE * 0.05))
    chunks = [data[i : i + step] for i in range(0, data.size, step)]
    quiet = 0
    for chunk in chunks:
        if chunk.size == 0:
            continue
        level = math.sqrt(float(np.mean(np.square(chunk))))
        if 20 * math.log10(max(level, 1e-9)) < SILENCE_DBFS:
            quiet += 1
    return {
        "peak_dbfs": round(20 * math.log10(max(peak, 1e-9)), 1),
        "rms_dbfs": round(20 * math.log10(max(rms, 1e-9)), 1),
        "silence_ratio": round(quiet / max(1, len(chunks)), 3),
    }


# ----------------------------------------------------------------- 组装请求


def window_text(
    segments: Sequence[dict[str, Any]],
    start_ms: int,
    end_ms: int,
    *,
    limit: int = 24,
    ranges: Sequence[dict[str, Any]] | None = None,
) -> str:
    """窗口内的字幕原文。多段候选只取保留子段，严格跳过被删水段。"""
    multi_ranges = [
        r for r in (ranges or []) if int(r.get("end_ms") or 0) > int(r.get("start_ms") or 0)
    ]
    if len(multi_ranges) > 1:
        picked: list[dict[str, Any]] = [
            dict(seg) for seg in clip_ranges.filter_segments_for_ranges(segments, multi_ranges)
        ]
    else:
        picked = []
        for seg in segments or []:
            start = int(seg.get("start_ms") or 0)
            end = int(seg.get("end_ms") or 0)
            if end <= start_ms or start >= end_ms:
                continue
            picked.append(seg)
    if not picked:
        return "（这一段没有字幕）"
    lines = []
    for seg in picked[:limit]:
        text = str(seg.get("text") or "").strip()
        if text:
            lines.append(f"[{stamp(int(seg['start_ms']))}] {text}")
    return "\n".join(lines) or "（这一段没有字幕）"


def item_block(
    candidate: dict[str, Any],
    segments: Sequence[dict[str, Any]],
    audio: dict[str, float] | None = None,
) -> str:
    start = int(candidate.get("start_ms") or 0)
    end = int(candidate.get("end_ms") or 0)
    ranges = candidate.get("ranges") or []
    multi_ranges = [r for r in ranges if int(r.get("end_ms") or 0) > int(r.get("start_ms") or 0)]
    if len(multi_ranges) > 1:
        span = (
            f"时间范围：共 {len(multi_ranges)} 段，有效 "
            f"{clip_ranges.effective_duration_ms(multi_ranges) / 1000.0:.1f} 秒"
            f"（{stamp(start)} – {stamp(end)}）"
        )
    else:
        span = f"时间范围：{stamp(start)} – {stamp(end)}（{(end - start) / 1000.0:.1f} 秒）"
    lines = [
        span,
        f"类型：{candidate.get('kind') or 'highlight'}",
        f"当前分数：{candidate.get('score')}",
        f"当前标题：{candidate.get('title') or '（无）'}",
    ]
    if audio:
        lines.append(
            "音频：RMS {rms} dBFS，静音占比 {s:.0%}".format(
                rms=audio.get("rms_dbfs"), s=float(audio.get("silence_ratio") or 0)
            )
        )
    lines.append("字幕原文：")
    lines.append(window_text(segments, start, end, ranges=multi_ranges))
    return "\n".join(lines)


def _frame_legend_label(ms: int) -> str:
    total = max(0, int(ms))
    return f"{total // 60000:02d}:{(total % 60000) / 1000.0:04.1f}"


def build_messages(
    candidate: dict[str, Any],
    images: Sequence[str],
    segments: Sequence[dict[str, Any]],
    *,
    prompt_template: str | None = None,
    audio: dict[str, float] | None = None,
    frame_offsets_ms: Sequence[int] | None = None,
) -> list[dict[str, Any]]:
    """一个候选一条 user 消息：文字在前、图在后。

    每候选单独请求，而不是把 N 个候选塞进一条消息：模型对"哪三张图属于哪个窗口"
    的对齐能力很差，混在一起会拿 A 的画面给 B 打分。
    """
    template = prompt_template if prompt_template is not None else load_prompt()
    text = template.replace("$item", item_block(candidate, segments, audio))
    if frame_offsets_ms:
        legend = "、".join(
            f"[帧 {i} | {_frame_legend_label(ms)}]" for i, ms in enumerate(frame_offsets_ms)
        )
        text += f"\n\n抽帧图例（按下面图片先后顺序对应）：{legend}"
    parts: list[dict[str, Any]] = [{"type": "text", "text": text}]
    for url in images:
        if url:
            parts.append({"type": "image_url", "image_url": {"url": url}})
    return [
        {"role": "system", "content": SYSTEM},
        {"role": "user", "content": parts},
    ]


# ----------------------------------------------------------------- 解析与应用


def parse_reply(raw: str) -> dict[str, Any]:
    """把模型的一句话收拾成 ``{"score","title","reason"}``。

    三个字段都可缺省：缺的按"没改"处理，不因为模型少写一个字段就把整条丢掉。
    """
    try:
        payload = json.loads(_first_json(raw))
    except WBError:
        raise
    except json.JSONDecodeError as exc:
        payload = parse_json(raw)
        if payload is None:
            raise WBError("LLM_BAD_RESPONSE", "精析返回的不是合法 JSON", str(exc)) from exc
    if not isinstance(payload, dict):
        raise WBError("LLM_BAD_RESPONSE", "精析返回的不是对象")
    out: dict[str, Any] = {}
    raw_score = payload.get("score")
    try:
        score = float(raw_score)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        score = None
    if score is not None and not math.isnan(score):
        out["score"] = int(round(max(0.0, min(100.0, score))))
    title = str(payload.get("title") or "").strip()
    if title:
        cleaned = chapters_export.sanitize_bilibili_title(title, max_len=TITLE_MAX)
        if cleaned:
            out["title"] = cleaned
    reason = str(payload.get("reason") or "").strip()
    if reason:
        out["reason"] = reason[:200]
    raw_terms = payload.get("visual_terms")
    if isinstance(raw_terms, str):
        term_items: list[Any] = re.split(r"[,，、\s]+", raw_terms)
    elif isinstance(raw_terms, (list, tuple)):
        term_items = list(raw_terms)
    else:
        term_items = []
    terms: list[str] = []
    for term in term_items:
        text_term = str(term or "").strip().lstrip("#＃")
        if text_term and text_term not in terms:
            terms.append(text_term[:24])
        if len(terms) >= VISUAL_TERMS_MAX:
            break
    if terms:
        out["visual_terms"] = terms
    visual_summary = str(payload.get("visual_summary") or "").strip()
    if visual_summary:
        out["visual_summary"] = visual_summary[:VISUAL_SUMMARY_MAX]
    raw_best = payload.get("best_frame_index")
    if isinstance(raw_best, int) and not isinstance(raw_best, bool) and raw_best >= 0:
        out["best_frame_index"] = raw_best
    if not out:
        raise WBError("LLM_BAD_RESPONSE", "精析没给出 score/title/reason 中的任何一项")
    return out


def apply(
    candidates: Sequence[dict[str, Any]],
    refined: Sequence[dict[str, Any] | None],
) -> dict[str, Any]:
    """把精析结果贴回去并按新分数重排。

    ``refined[i]`` 是第 i 个候选的结果，``None`` 表示这个候选没精析成功（原样保留）。
    返回的 ``changed`` 只数真正改动了分数或文案的条数——验收脚本和界面都用它。
    """
    rows: list[dict[str, Any]] = []
    changed = 0
    for index, item in enumerate(candidates or []):
        row = dict(item)
        patch = refined[index] if index < len(refined or []) else None
        if patch:
            touched = False
            if "score" in patch and int(patch["score"]) != int(row.get("score") or 0):
                row["score"] = int(patch["score"])
                touched = True
            old_title = str(row.get("title") or "").strip()
            new_title = str(patch.get("title") or "").strip()
            if new_title and (not old_title or len(old_title) > TITLE_MAX):
                cleaned_title = chapters_export.sanitize_bilibili_title(
                    new_title, max_len=TITLE_MAX
                )
                if cleaned_title and cleaned_title != old_title:
                    row["title"] = cleaned_title
                    touched = True
            if patch.get("reason") and str(patch["reason"]) != str(row.get("reason") or ""):
                row["reason"] = str(patch["reason"])
                touched = True
            if touched:
                row["refined"] = True
                changed += 1
        rows.append(row)
    rows.sort(key=lambda r: (-int(r.get("score") or 0), int(r.get("start_ms") or 0)))
    return {"candidates": rows, "changed": changed}


# ----------------------------------------------------------------- 编排


def refine_candidates(
    candidates: Sequence[dict[str, Any]],
    *,
    client: Any,
    segments: Sequence[dict[str, Any]] = (),
    ffmpeg: Any = None,
    source_path: str | Path = "",
    work_dir: str | Path = "",
    model: str = "",
    vision_source: str = "task",
    prompt_template: str | None = None,
    topn: int = VISION_TOPN,
    temperature: float = 0.2,
    on_progress: Callable[[str], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """对 Top N 候选做一次视觉精析。

    这个函数**不抛**（除了被取消或模型明确不支持图像输入）：抽帧失败、模型抽风、
    没有源文件，都退化成"这条没精析"，把原因写进 notes。理由是一条候选的图看不清，
    不该让整批候选作废；但模型根本不吃图时继续刷 N 次请求没有意义，直接精准归因报错。

    返回 ``{"candidates", "refined", "failed", "notes", "model", "audio"}``。
    """
    rows = [dict(item) for item in (candidates or [])]
    notes: list[str] = []
    def _skip(model_out: str = model) -> dict[str, Any]:
        return {
            "candidates": rows,
            "refined": 0,
            "failed": 0,
            "notes": notes,
            "model": model_out,
            "audio": 0,
        }

    if not rows:
        return _skip()
    if client is None:
        notes.append("没配 vision 模型，跳过画面精析（分数仍按字幕与弹幕热度算）")
        return _skip("")
    if not str(source_path or "").strip() or not Path(str(source_path)).is_file():
        notes.append("找不到源视频文件，跳过画面精析")
        return _skip()
    if ffmpeg is None or not getattr(ffmpeg, "available", False):
        notes.append("FFmpeg 不可用，抽不出画面，跳过精析")
        return _skip()

    root = Path(work_dir or ".") / "refine"
    picked = min(len(rows), max(1, int(topn)))
    results: list[dict[str, Any] | None] = [None] * len(rows)
    meta: dict[int, dict[str, Any]] = {}
    failed = 0
    audio_used = 0

    try:
        for index in range(picked):
            if should_cancel is not None and should_cancel():
                raise WBError("CANCELED", "任务已取消")
            item = rows[index]
            start = int(item.get("start_ms") or 0)
            end = int(item.get("end_ms") or 0)
            stem = f"c{index:02d}"
            if on_progress:
                on_progress(f"精析第 {index + 1}/{picked} 个候选：{stamp(start)}–{stamp(end)}")
            offsets = candidate_frame_offsets(
                start, end, count=FRAME_COUNT, ranges=item.get("ranges")
            )
            frames = extract_frames(
                ffmpeg,
                source_path,
                start_ms=start,
                end_ms=end,
                out_dir=root,
                stem=stem,
                ranges=item.get("ranges"),
            )
            paired_offsets: list[int] = []
            paired_paths: list[Path] = []
            images: list[str] = []
            for seq, path in enumerate(frames):
                try:
                    off_idx = int(path.stem.rsplit("_", 1)[1])
                except (ValueError, IndexError):
                    off_idx = seq
                url = data_url(path)
                if not url:
                    continue
                paired_paths.append(path)
                paired_offsets.append(offsets[off_idx] if 0 <= off_idx < len(offsets) else start)
                images.append(url)
            local = analyze_frames_local(paired_paths, paired_offsets)
            if not images:
                failed += 1
                notes.append(f"「{item.get('title') or stem}」抽不到画面，这条保持原样")
                continue
            if local["is_static"]:
                meta[index] = {
                    "refine_status": "skipped_static",
                    "best_cover_ms": int(local["best_cover_ms"]),
                    "visual_terms": [],
                    "visual_summary": "",
                }
                notes.append(
                    f"「{item.get('title') or stem}」画面静止，本地跳过 VLM 复核（已选封面帧）"
                )
                continue
            audio: dict[str, float] = {}
            audio_start, audio_end = start, end
            multi_ranges = [
                r
                for r in (item.get("ranges") or [])
                if int(r.get("end_ms") or 0) > int(r.get("start_ms") or 0)
            ]
            if len(multi_ranges) > 1:
                longest = max(multi_ranges, key=lambda r: int(r["end_ms"]) - int(r["start_ms"]))
                audio_start = int(longest["start_ms"])
                audio_end = int(longest["end_ms"])
            wav = extract_audio_snippet(
                ffmpeg,
                source_path,
                root / f"{stem}.wav",
                start_ms=audio_start,
                end_ms=audio_end,
            )
            if wav is not None:
                audio = audio_features(wav)
                if audio:
                    audio_used += 1
            messages = build_messages(
                item,
                images,
                segments,
                prompt_template=prompt_template,
                audio=audio,
                frame_offsets_ms=paired_offsets,
            )
            try:
                reply = client.chat(messages, temperature=temperature)
            except TypeError:
                try:
                    reply = client.chat(messages)
                except Exception as exc:  # noqa: BLE001
                    if is_image_unsupported_error(exc):
                        raise build_image_input_error(
                            model, used_default=(vision_source == "default")
                        ) from exc
                    logger.debug("候选视觉精析请求失败（stem=%s）", stem, exc_info=True)
                    failed += 1
                    notes.append(
                        f"「{item.get('title') or stem}」精析请求失败：{type(exc).__name__}"
                    )
                    continue
            except Exception as exc:  # noqa: BLE001 - 网络/鉴权/非多模态拒收
                if is_image_unsupported_error(exc):
                    raise build_image_input_error(
                        model, used_default=(vision_source == "default")
                    ) from exc
                logger.debug("候选视觉精析请求失败（stem=%s）", stem, exc_info=True)
                failed += 1
                notes.append(f"「{item.get('title') or stem}」精析请求失败：{type(exc).__name__}")
                continue
            try:
                parsed = parse_reply(reply if isinstance(reply, str) else str(reply))
                results[index] = parsed
                best_idx = parsed.get("best_frame_index")
                if isinstance(best_idx, int) and 0 <= best_idx < len(paired_offsets):
                    best_ms = paired_offsets[best_idx]
                else:
                    best_ms = int(local["best_cover_ms"])
                meta[index] = {
                    "refine_status": "vision",
                    "best_cover_ms": int(best_ms),
                    "visual_terms": list(parsed.get("visual_terms") or []),
                    "visual_summary": str(parsed.get("visual_summary") or ""),
                }
            except WBError as exc:
                failed += 1
                notes.append(f"「{item.get('title') or stem}」{exc.message}")
    finally:
        shutil.rmtree(root, ignore_errors=True)

    for idx in meta:
        rows[idx]["_refine_pos"] = idx
    packed = apply(rows, results)
    for row in packed["candidates"]:
        pos = row.pop("_refine_pos", None)
        if pos is not None and int(pos) in meta:
            row.update(meta[int(pos)])
    if not packed["changed"] and not any(
        m["refine_status"] == "skipped_static" for m in meta.values()
    ):
        notes.append("精析没有改动任何候选（模型给的分和标题与现状一致）")
    return {
        "candidates": packed["candidates"],
        "refined": packed["changed"],
        "failed": failed,
        "notes": notes,
        "model": model,
        "audio": audio_used,
    }


# ----------------------------------------------------------------- 整片版式与遮挡感知

LAYOUT_CORNERS = ("top_left", "top_right", "bottom_left", "bottom_right")
VISUAL_LAYOUT_FILENAME = "visual_layout.json"


def read_visual_layout(root_dir: str | Path) -> dict[str, Any] | None:
    """读取项目缓存的版式 JSON；文件不存在或内容损坏时返回 None。"""
    target = Path(root_dir or ".") / VISUAL_LAYOUT_FILENAME
    if not target.is_file():
        return None
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        logger.debug("读取视觉版式缓存失败，按无缓存处理：%s", target, exc_info=True)
        return None
    return data if isinstance(data, dict) else None


def _source_fingerprint(source_path: str | Path) -> dict[str, int]:
    st = Path(source_path).stat()
    return {"size": int(st.st_size), "mtime_ns": int(st.st_mtime_ns)}


def normalize_visual_layout(payload: dict[str, Any]) -> dict[str, Any]:
    """把模型回的版式 JSON 收敛到安全白名单内。"""
    from video_workbench.core import hud_overlay  # noqa: PLC0415 - 避免顶层耦合

    raw_corners = payload.get("occupied_corners")
    corners: list[str] = []
    if isinstance(raw_corners, list):
        for c in raw_corners:
            name = str(c or "").strip()
            if name in LAYOUT_CORNERS and name not in corners:
                corners.append(name)
    allowed_hud = [str(p) for p in hud_overlay.HUD_POSITIONS]
    pos = str(payload.get("recommended_hud_position") or "").strip()
    if pos not in allowed_hud or pos in corners:
        free = [p for p in allowed_hud if p not in corners]
        pos = free[0] if free else (allowed_hud[0] if allowed_hud else "top_left")
    has_hardsub = payload.get("has_bottom_hardsub") is True
    margin_v: int | None = None
    if has_hardsub:
        raw_margin = payload.get("safe_subtitle_margin_v")
        try:
            m_val = int(raw_margin)  # type: ignore[arg-type]
            margin_v = max(36, min(160, m_val))
        except (TypeError, ValueError):
            margin_v = 80
    summary = str(payload.get("summary") or "").strip()[:200]
    return {
        "recommended_hud_position": pos,
        "occupied_corners": corners,
        "has_bottom_hardsub": has_hardsub,
        "safe_subtitle_margin_v": margin_v,
        "summary": summary,
    }


def analyze_video_layout(
    client: Any,
    ffmpeg: Any,
    source_path: str | Path,
    *,
    duration_ms: int = 0,
    cache_path: str | Path = "",
    force: bool = False,
    model: str = "",
    work_dir: str | Path = "",
    temperature: float = 0.2,
    vision_source: str = "task",
) -> tuple[dict[str, Any], bool]:
    """抽 20%/50%/80% 三帧识别固定遮挡、推荐 HUD 位置与字幕安全底距。

    返回 ``(layout_dict, cache_hit)``。缓存写入 ``<root>/visual_layout.json``（``cache_path``
    给定时以它为准），带源文件 size/mtime_ns 指纹；命中缓存或 force=False 且指纹一致时不再调 VLM。
    """
    if client is None:
        raise WBError("LLM_NOT_CONFIGURED", "没有可用的视觉模型，无法检测画面避让")
    src = Path(str(source_path or ""))
    if not src.is_file():
        raise WBError("NOT_FOUND", "找不到源视频文件，无法检测画面避让")
    cache_file = Path(cache_path) if str(cache_path or "") else None
    fingerprint = _source_fingerprint(src)
    if not force and cache_file is not None and cache_file.is_file():
        cached = (
            read_visual_layout(cache_file.parent)
            if cache_file.name == VISUAL_LAYOUT_FILENAME
            else None
        )
        if cached is None:
            try:
                raw_cached = json.loads(cache_file.read_text(encoding="utf-8"))
                cached = raw_cached if isinstance(raw_cached, dict) else None
            except (OSError, ValueError, TypeError):
                logger.debug("读取自定义版式缓存失败：%s", cache_file, exc_info=True)
                cached = None
        if (
            cached
            and cached.get("source_fingerprint") == fingerprint
            and str(cached.get("recommended_hud_position") or "")
        ):
            return cached, True

    total_ms = int(duration_ms or 0)
    if total_ms <= 0:
        try:
            probe = ffmpeg.probe(str(src))
            total_ms = int(getattr(probe, "duration_ms", 0) or 0)
        except Exception:  # noqa: BLE001
            logger.debug("版式检测探测视频时长失败，回退默认 60s：%s", src, exc_info=True)
            total_ms = 0
    if total_ms <= 0:
        total_ms = 60_000
    offsets = [max(0, min(total_ms - 1, int(total_ms * ratio))) for ratio in (0.2, 0.5, 0.8)]
    base_tmp = (
        Path(work_dir)
        if str(work_dir or "")
        else Path(cache_file.parent if cache_file else src.parent) / "_layout_tmp"
    )
    tmp_dir = base_tmp / "layout_frames"
    prompt = (
        "请观察这三张按时间顺序（20%/50%/80%）抽出的视频画面，判断画面固定遮挡与原生字幕位置。"
        '只输出 JSON：{"occupied_corners": ["top_right"], "recommended_hud_position": "top_left", '
        '"has_bottom_hardsub": true, "safe_subtitle_margin_v": 80, "summary": "一句话说明画面遮挡与避让理由"}。'
        "occupied_corners 只能从 top_left/top_right/bottom_left/bottom_right 里选（水印、固定logo、窗栏、人像常驻区）；"
        "recommended_hud_position 只能从 top_left/top_right 里选且避开 occupied_corners；"
        "has_bottom_hardsub 表示画面底部是否已有烧录字幕或字幕条；"
        "safe_subtitle_margin_v 是避免压住原生底部字幕所需的安全底边像素（36-160 的整数，无底部遮挡也填 60）。"
    )
    parts: list[dict[str, Any]] = [{"type": "text", "text": prompt}]
    try:
        tmp_dir.mkdir(parents=True, exist_ok=True)
        for i, ms in enumerate(offsets):
            dest = tmp_dir / f"layout_{i}.jpg"
            try:
                ffmpeg.thumbnail(src, dest, at=ms / 1000.0, width=480, quality=6)
            except Exception:  # noqa: BLE001 - 单帧失败跳过
                logger.debug("版式检测抽帧失败：source=%s at_ms=%s", src, ms, exc_info=True)
                continue
            url = data_url(dest)
            if url:
                parts.append({"type": "image_url", "image_url": {"url": url}})
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        try:
            if base_tmp.name == "_layout_tmp":
                shutil.rmtree(base_tmp, ignore_errors=True)
            else:
                base_tmp.rmdir()
        except OSError:
            logger.debug("清理版式检测临时目录失败：%s", base_tmp, exc_info=True)
    if len(parts) < 2:
        raise WBError("PROCESS_FAILED", "版式检测抽帧全部失败")
    messages = [
        {"role": "system", "content": SYSTEM},
        {"role": "user", "content": parts},
    ]
    try:
        try:
            reply = client.chat(messages, temperature=temperature)
        except TypeError:
            reply = client.chat(messages)
    except Exception as exc:
        if is_image_unsupported_error(exc):
            raise build_image_input_error(
                str(model or getattr(client, "model", "") or ""),
                used_default=(vision_source == "default"),
            ) from exc
        raise
    text = reply if isinstance(reply, str) else str(getattr(reply, "text", "") or "")
    data = parse_json(text)
    if not isinstance(data, dict):
        raise WBError("LLM_BAD_RESPONSE", "版式检测返回的不是合法 JSON")
    layout = normalize_visual_layout(data)
    layout["source_fingerprint"] = fingerprint
    layout["model"] = str(model or getattr(client, "model", "") or "")
    if cache_file is not None:
        cache_file.parent.mkdir(parents=True, exist_ok=True)
        cache_file.write_text(json.dumps(layout, ensure_ascii=False, indent=2), encoding="utf-8")
    return layout, False
