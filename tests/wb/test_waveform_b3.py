"""批次 3 后端判据：波形提速、长视频自适应采样率与 service 兼容字段。

这一份只测本批新增/变化的行为：

1. `bucketize` 的 C 级 max/min 与旧逐元素算法在边界值上必须逐项相等
   （尤其是 `-32768` 这条 short 最小值），且 200 万采样要明显快于旧的 Python 循环；
2. `read_peaks` 对短片用 8000Hz、对 >= 30 分钟长片用 2000Hz，且 `-threads` 仍在 `-i` 之前；
3. `get_peaks` 收到空采样时安全产出全 0 平线而不是崩/空数组；
4. `audio_peaks` 在原片缺失时回退到 `audio` 资产，代理文件也可作为最后回退；
5. `app.info` 带 `cache_root`；`subtitle.get` 带 `source_path` 与 `duration_ms`。
"""

from __future__ import annotations

import array
import time
from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core import waveform


def make_samples(values: list[int]) -> array.array:
    return array.array("h", values)


def reference_bucketize(samples: array.array, buckets: int = waveform.BUCKETS) -> list[int]:
    """旧实现的逐字复刻：用来做数值等价对照，不是产品路径。"""
    total = len(samples)
    out = [0] * max(1, buckets)
    if total == 0:
        return out
    size = max(1, total // buckets)
    for index in range(buckets):
        start = index * size
        if start >= total:
            break
        chunk = samples[start : min(total, start + size)]
        peak = 0
        for value in chunk:
            magnitude = value if value >= 0 else -value
            if magnitude > peak:
                peak = magnitude
        out[index] = min(255, peak * 255 // 32768)
    return out


@pytest.mark.parametrize(
    "values",
    [
        [],
        [0],
        [1],
        [-1],
        [32767],
        [-32768],
        [32767, -32768],
        [0, 100, -200, 300, 0, 0, -32768, 10],
        list(range(-1000, 1000)),
        [(-1) ** i * (i * 17 % 32768) for i in range(5000)],
    ],
    ids=["empty", "zero", "one", "minus-one", "max", "min", "extremes", "mixed", "ramp", "saw"],
)
@pytest.mark.parametrize("buckets", [1, 3, 7, 1200])
def test_bucketize_matches_the_old_algorithm_exactly(values: list[int], buckets: int) -> None:
    samples = make_samples(values)
    assert waveform.bucketize(samples, buckets=buckets) == reference_bucketize(samples, buckets)


def test_bucketize_more_buckets_than_samples_stays_flat_and_keeps_peak() -> None:
    peaks = waveform.bucketize(make_samples([1234, -32768]), buckets=10)
    assert len(peaks) == 10
    assert peaks.count(0) >= 8
    assert peaks[0] == 1234 * 255 // 32768
    assert peaks[1] == 255


def test_bucketize_two_million_samples_is_fast_enough() -> None:
    # 2M 采样 ≈ 4 分钟的 8kHz 音频；旧实现逐元素 Python 循环在这台机器上远超 0.5s。
    samples = array.array("h", (index % 4001 - 2000 for index in range(2_000_000)))
    started = time.perf_counter()
    peaks = waveform.bucketize(samples, buckets=waveform.BUCKETS)
    elapsed = time.perf_counter() - started
    assert len(peaks) == waveform.BUCKETS
    assert max(peaks) > 0
    assert elapsed < 0.5, f"200 万采样耗时 {elapsed:.3f}s，超过 0.5s 预算"


@pytest.mark.parametrize(
    ("duration_ms", "expected"),
    [
        (None, waveform.SAMPLE_RATE),
        (0, waveform.SAMPLE_RATE),
        (29 * 60 * 1000, waveform.SAMPLE_RATE),
        (30 * 60 * 1000, waveform.LONG_SAMPLE_RATE),
        (2 * 60 * 60 * 1000, waveform.LONG_SAMPLE_RATE),
    ],
)
def test_sample_rate_for_duration_switches_at_thirty_minutes(
    duration_ms: int | None, expected: int
) -> None:
    assert waveform.sample_rate_for_duration(duration_ms) == expected


@pytest.mark.parametrize(
    ("duration_ms", "expected_rate"),
    [(None, "8000"), (10 * 60 * 1000, "8000"), (30 * 60 * 1000, "2000"), (95 * 60 * 1000, "2000")],
)
def test_read_peaks_uses_adaptive_sample_rate_and_keeps_threads_before_input(
    monkeypatch: pytest.MonkeyPatch, duration_ms: int | None, expected_rate: str
) -> None:
    seen: list[list[str]] = []

    def fake_spawn(args: list[str], timeout: float) -> tuple[int, bytes, bytes]:
        seen.append(list(args))
        return 0, b"", b""

    monkeypatch.setattr(waveform, "_spawn", fake_spawn)
    peaks = waveform.read_peaks(
        "in.wav", ffmpeg_bin="ffmpeg-fake", buckets=4, duration_ms=duration_ms
    )

    assert len(peaks) == 4
    args = seen[0]
    assert args[args.index("-ar") + 1] == expected_rate
    from video_workbench.core import audio_mix

    assert args[args.index("-af") + 1] == audio_mix.resync_filter(int(expected_rate))
    positions = [index for index, item in enumerate(args) if item == "-threads"]
    assert len(positions) == 1 and args[positions[0] + 1] == "2"
    assert positions[0] < args.index("-i")


def test_get_peaks_forwards_duration_ms_to_read_peaks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    media = tmp_path / "long.mp4"
    media.write_bytes(b"x" * 16)
    captured: dict[str, object] = {}

    def fake_read_peaks(path: Path, **kwargs: object) -> list[int]:
        captured["path"] = path
        captured.update(kwargs)
        return [7] * 8

    monkeypatch.setattr(waveform, "read_peaks", fake_read_peaks)
    result = waveform.get_peaks(tmp_path, media, buckets=8, duration_ms=31 * 60 * 1000)

    assert captured["path"] == media
    assert captured["duration_ms"] == 31 * 60 * 1000
    assert result["peaks"] == [7] * 8
    assert result["duration_ms"] == 31 * 60 * 1000


def test_get_peaks_empty_samples_return_flat_line(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    media = tmp_path / "silent.mp4"
    media.write_bytes(b"x")
    monkeypatch.setattr(waveform, "read_peaks", lambda *_args, **_kwargs: [])

    result = waveform.get_peaks(tmp_path, media, buckets=16, duration_ms=5000)

    assert result["peaks"] == [0] * 16
    assert result["buckets"] == 16
    assert result["duration_ms"] == 5000
    assert "error" not in result


def _make_project(service, tmp_path: Path, name: str) -> tuple[str, Path]:
    root = tmp_path / "media" / name
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(title=name, root_dir=str(root))
    return str(project["id"]), root


def test_audio_peaks_falls_back_to_audio_asset_when_source_is_missing(
    service, tmp_path: Path, monkeypatch
):
    project_id, root = _make_project(service, tmp_path, "音频回退")
    audio = root / "audio.wav"
    audio.write_bytes(b"fake-audio")
    service.repo.asset_upsert(project_id, "audio", str(audio), duration_ms=123456, status="ready")

    captured: dict[str, object] = {}

    def fake_get_peaks(project_root: Path, media: Path, **kwargs: object) -> dict[str, object]:
        captured["root"] = project_root
        captured["media"] = media
        captured["duration_ms"] = kwargs.get("duration_ms")
        return {
            "peaks": [1, 2, 3],
            "buckets": 3,
            "duration_ms": kwargs.get("duration_ms") or 0,
            "cached": False,
        }

    monkeypatch.setattr(waveform, "get_peaks", fake_get_peaks)
    result = service.audio_peaks(project_id)

    assert captured["root"] == root
    assert captured["media"] == audio
    assert captured["duration_ms"] == 123456
    assert result["peaks"] == [1, 2, 3]
    assert result["duration_ms"] == 123456


def test_audio_peaks_falls_back_to_ready_proxy_file(service, tmp_path: Path, monkeypatch):
    project_id, _root = _make_project(service, tmp_path, "代理回退")
    proxy_file = Path(service.cfg.cache_root) / "proxies" / f"{project_id}_proxy.mp4"
    proxy_file.parent.mkdir(parents=True, exist_ok=True)
    proxy_file.write_bytes(b"fake-proxy")
    service._proxy.mark_ready(project_id, proxy_path=proxy_file)

    captured: dict[str, object] = {}

    def fake_get_peaks(_root: Path, media: Path, **kwargs: object) -> dict[str, object]:
        captured["media"] = media
        return {"peaks": [9], "buckets": 1, "duration_ms": 0, "cached": False}

    monkeypatch.setattr(waveform, "get_peaks", fake_get_peaks)
    monkeypatch.setattr(
        service, "_media_info", lambda _path: (_ for _ in ()).throw(WBError("IO", "假的"))
    )

    result = service.audio_peaks(project_id)

    assert captured["media"] == proxy_file
    assert result["peaks"] == [9]


def test_app_info_carries_cache_root(service) -> None:
    info = service.app_info()
    assert info["cache_root"] == service.cfg.cache_root


def test_subtitle_get_carries_source_path_and_duration_ms(service, tmp_path: Path) -> None:
    project_id, root = _make_project(service, tmp_path, "字幕路径")
    source = root / "source.mp4"
    source.write_bytes(b"fake-video")
    service.repo.asset_upsert_singleton(
        project_id, "source", str(source), duration_ms=654321, status="ready"
    )

    payload = service.subtitle_get(project_id)

    assert payload["source_path"] == str(source)
    assert payload["duration_ms"] == 654321
