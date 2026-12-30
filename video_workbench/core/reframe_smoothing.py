"""Shot-boundary aware camera track smoothing."""
from __future__ import annotations

from typing import Any, Sequence

def _smooth_chunk(
    points: Sequence[dict[str, Any]],
    *,
    frame_width: int,
    clip_span_ms: int,
    frame_height: int | None = None,
    interval_ms: int = 500,
) -> list[dict[str, Any]]:
    from . import reframe as _rf

    if not points:
        return []
    xs = [_rf.point_x(p) for p in points]
    smoothed = _rf.median_smooth(xs)
    # 竖屏/横屏的裁切宽度都由真实高度决定；旧调用不传 height 时沿用历史近似。
    height = float(frame_height) if frame_height and frame_height > 0 else float(frame_width)
    crop_width = max(1.0, height * _rf.ASPECT)
    room = max(1.0, float(frame_width) - crop_width)
    step_frames = max(1.0, float(interval_ms) / 1000.0 * 25.0)
    max_step = (_rf.MAX_STEP_PX * step_frames) / room
    max_step = max(0.002, min(1.0, max_step))
    limited = _rf.limit_step(smoothed, max_step=max_step)
    return [{"t_ms": _rf.point_t(p), "x": round(_rf.clamp_x(v), 4)} for p, v in zip(points, limited)]


def smooth_track(
    points: Sequence[dict[str, Any]],
    *,
    frame_width: int,
    clip_span_ms: int,
    cuts: Sequence[int] = (),
    frame_height: int | None = None,
    interval_ms: int = 500,
) -> list[dict[str, Any]]:
    """中值滤波 + 限速，返回 `[{t_ms, x}]`。

    限速的单位是"每帧 8px"，采样间隔是 0.5 秒，所以一个采样点允许的位移 =
    8px × 该间隔折算的帧数。这里是保守估计：按 25fps 算 0.5 秒 = 12.5 帧。

    `cuts` 是镜头切换点：平滑按切点分段，**跨切点既不做中值也不限速**。否则一次换镜头
    会被"限速"拉成几秒钟的横移，观众看到的是画面缓慢地飘过去。
    """
    from . import reframe as _rf

    if not points:
        return []
    rows = sorted(points, key=_rf.point_t)
    marks = sorted({int(c) for c in cuts if 0 < int(c) < max(1, int(clip_span_ms))})
    if not marks:
        return _smooth_chunk(
            rows,
            frame_width=frame_width,
            clip_span_ms=clip_span_ms,
            frame_height=frame_height,
            interval_ms=interval_ms,
        )
    bounds = [0] + marks + [max(1, int(clip_span_ms))]
    out: list[dict[str, Any]] = []
    for index in range(len(bounds) - 1):
        low, high = bounds[index], bounds[index + 1]
        last = index == len(bounds) - 2
        chunk = [
            p
            for p in rows
            if _rf.point_t(p) >= low and (_rf.point_t(p) < high or (last and _rf.point_t(p) <= high))
        ]
        out.extend(
            _smooth_chunk(
                chunk,
                frame_width=frame_width,
                clip_span_ms=clip_span_ms,
                frame_height=frame_height,
                interval_ms=interval_ms,
            )
        )
    return out
