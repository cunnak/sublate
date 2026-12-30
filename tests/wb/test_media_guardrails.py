"""W1-A 媒体链路资源护栏的常驻判据。

守的是四件事：
1. `WB_DISABLE_HWENC` 打开时 `detect_encoder()` 直接给软件编码器，不再探测硬件；
2. `build_args()` 的解码 `-threads` 必须落在 `-i` 之前，编码线程只经
   `encoder_video_args(encoder, threads=...)` 下发（软件编码器两处都带，硬件只有一处）；
3. 硬件编码失败时 `export_clip()` / `burn_subtitle()` 自动降级到限线程 libx264，
   并把降级原因交给 `on_log`；
4. 所有 ffmpeg 子进程都带 `creationflags=low_priority_flags()`（Windows 低优先级）。

全部用例不依赖真实 ffmpeg 可执行文件：探测路径用 monkeypatch 打断，进程用假 Popen，
片文件由假 `run()` 写出。
"""

from __future__ import annotations

import sys
import time
from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core import waveform
from video_workbench.core.exporter import build_args
from video_workbench.infra import ffmpeg as ffmpeg_mod
from video_workbench.infra import resources as resources_mod
from video_workbench.infra.ffmpeg import FFmpeg, detect_encoder, media_timeout
from video_workbench.infra.resources import SOFTWARE_ENCODER


def _index_of(args: list[str], value: str) -> int:
    return args.index(value)


def _threads_positions(args: list[str]) -> list[int]:
    return [i for i, item in enumerate(args) if item == "-threads"]


# ---------------------------------------------------------------- 1. 探测短路


def test_detect_encoder_returns_software_encoder_without_probing_when_hwenc_disabled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(ffmpeg_mod, "hwenc_disabled", lambda: True)

    def _must_not_probe(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("hwenc 被禁用时不该探测硬件编码器")

    monkeypatch.setattr(ffmpeg_mod.subprocess, "run", _must_not_probe)

    assert detect_encoder("ffmpeg-fake") == SOFTWARE_ENCODER == "libx264"


# ---------------------------------------------------------------- 2. build_args


def test_build_args_puts_decode_threads_before_input_and_encode_threads_after(
    tmp_path: Path,
) -> None:
    args = build_args(
        "ffmpeg-fake",
        src=str(tmp_path / "in.mp4"),
        dest=str(tmp_path / "out.mp4"),
        start_ms=0,
        end_ms=1000,
        encoder=SOFTWARE_ENCODER,
        decode_threads=2,
        encode_threads=3,
    )

    positions = _threads_positions(args)
    assert len(positions) == 2, args
    decode_pos, encode_pos = positions
    assert args[decode_pos + 1] == "2"
    assert args[encode_pos + 1] == "3"
    assert decode_pos < _index_of(args, "-i") < encode_pos
    assert args[_index_of(args, "-c:v") + 1] == SOFTWARE_ENCODER


def test_build_args_emits_no_encode_threads_for_hardware_encoder(tmp_path: Path) -> None:
    args = build_args(
        "ffmpeg-fake",
        src=str(tmp_path / "in.mp4"),
        dest=str(tmp_path / "out.mp4"),
        start_ms=0,
        end_ms=1000,
        encoder="h264_nvenc",
        decode_threads=2,
        encode_threads=4,
    )

    # 硬件编码分支不吃线程数：只剩解码那一处 -threads，且仍在 -i 之前。
    positions = _threads_positions(args)
    assert len(positions) == 1, args
    assert positions[0] < _index_of(args, "-i")
    assert args[_index_of(args, "-c:v") + 1] == "h264_nvenc"


def test_build_args_with_zero_threads_stays_silent(tmp_path: Path) -> None:
    args = build_args(
        "ffmpeg-fake",
        src=str(tmp_path / "in.mp4"),
        dest=str(tmp_path / "out.mp4"),
        start_ms=0,
        end_ms=1000,
        encoder=SOFTWARE_ENCODER,
        decode_threads=0,
        encode_threads=0,
    )
    assert _threads_positions(args) == []


# ---------------------------------------------------------------- 3. 导出降级


class _FakeFFmpeg(FFmpeg):
    """假 ffmpeg：前 `failures` 次 run 抛硬件错，之后把片文件写出来。"""

    def __init__(self, failures: int = 1) -> None:
        super().__init__()
        self.failures = failures
        self.calls: list[list[str]] = []

    def require(self) -> tuple[str, str]:
        return "ffmpeg-fake", "ffprobe-fake"

    def run(
        self,
        args: object,
        timeout: float | None = None,
        *,
        should_cancel: object = None,
        on_proc: object = None,
        on_progress: object = None,
    ) -> str:
        call = [str(item) for item in args]  # type: ignore[union-attr]
        self.calls.append(call)
        if len(self.calls) <= self.failures:
            raise WBError("PROCESS_FAILED", "nvenc 初始化失败")
        Path(call[-1]).write_bytes(b"fake-mp4")
        return ""


def test_export_clip_falls_back_to_thread_limited_libx264(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(ffmpeg_mod, "detect_encoder", lambda _binary: "h264_nvenc")
    logs: list[str] = []
    fake = _FakeFFmpeg()

    out = fake.export_clip(
        tmp_path / "in.mp4",
        tmp_path / "out.mp4",
        start_ms=0,
        end_ms=1000,
        on_log=logs.append,
    )

    assert out.is_file() and out.stat().st_size > 0
    assert len(fake.calls) == 2
    first, second = fake.calls
    assert first[_index_of(first, "-c:v") + 1] == "h264_nvenc"
    assert second[_index_of(second, "-c:v") + 1] == SOFTWARE_ENCODER
    positions = _threads_positions(second)
    assert len(positions) == 2, second
    assert positions[0] < _index_of(second, "-i") < positions[1]
    assert logs and "硬件编码失败" in logs[0] and "libx264" not in logs[0]


def test_export_clip_does_not_swallow_user_cancel(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(ffmpeg_mod, "detect_encoder", lambda _binary: "h264_nvenc")

    class _CancelFFmpeg(_FakeFFmpeg):
        def run(self, args: object, timeout: float | None = None, **_kwargs: object) -> str:
            self.calls.append([str(item) for item in args])  # type: ignore[union-attr]
            raise WBError("CANCELED", "任务已取消")

    fake = _CancelFFmpeg()
    with pytest.raises(WBError) as caught:
        fake.export_clip(tmp_path / "in.mp4", tmp_path / "out.mp4", start_ms=0, end_ms=1000)
    assert caught.value.code == "CANCELED"
    assert len(fake.calls) == 1


def test_burn_subtitle_falls_back_to_libx264(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(ffmpeg_mod, "detect_encoder", lambda _binary: "h264_nvenc")
    logs: list[str] = []
    fake = _FakeFFmpeg()
    subtitle = tmp_path / "sub.srt"
    subtitle.write_text("1\n00:00:00,000 --> 00:00:01,000\n你好\n", encoding="utf-8")

    out = fake.burn_subtitle(
        tmp_path / "in.mp4", subtitle, tmp_path / "out.mp4", on_log=logs.append
    )

    assert out.is_file()
    assert len(fake.calls) == 2
    second = fake.calls[1]
    assert second[_index_of(second, "-c:v") + 1] == SOFTWARE_ENCODER
    assert second[_index_of(second, "-c:a") + 1] == "aac"
    from video_workbench.core import audio_mix

    assert second[_index_of(second, "-af") + 1] == audio_mix.resync_filter(48000)
    assert "0:a?" in second
    assert logs and "硬件编码失败" in logs[0]


# ---------------------------------------------------------------- 4. 低优先级


class _FakePopen:
    def __init__(self, payload: tuple[object, object] = ("", "")) -> None:
        self.pid = 4321
        self.returncode = 0
        self._payload = payload

    def communicate(self, timeout: float | None = None) -> tuple[object, object]:
        return self._payload

    def kill(self) -> None:  # pragma: no cover - 这些用例不会走到超时分支
        self.returncode = -1


def test_run_passes_low_priority_creationflags(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    captured: dict[str, object] = {}

    def _fake_popen(*_args: object, **kwargs: object) -> _FakePopen:
        captured.update(kwargs)
        return _FakePopen()

    monkeypatch.setattr(ffmpeg_mod, "_WIN", True)
    monkeypatch.setattr(ffmpeg_mod, "low_priority_flags", lambda: 0x42)
    monkeypatch.setattr(ffmpeg_mod.subprocess, "Popen", _fake_popen)

    assert FFmpeg().run(["ffmpeg", "-version"]) == ""
    assert captured["creationflags"] == 0x42


def test_waveform_spawn_passes_low_priority_creationflags(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, object] = {}

    def _fake_popen(*_args: object, **kwargs: object) -> _FakePopen:
        captured.update(kwargs)
        return _FakePopen((b"", b""))

    monkeypatch.setattr(waveform.sys, "platform", "win32")
    monkeypatch.setattr(resources_mod, "low_priority_flags", lambda: 0x42)
    monkeypatch.setattr(waveform.subprocess, "Popen", _fake_popen)

    code, raw, err = waveform._spawn(["ffmpeg-fake", "-version"], 5.0)
    assert (code, raw, err) == (0, b"", b"")
    assert captured["creationflags"] == 0x42


def test_read_peaks_puts_threads_before_input(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[list[str]] = []

    def _fake_spawn(args: list[str], _timeout: float) -> tuple[int, bytes, bytes]:
        seen.append(list(args))
        return 0, b"", b""

    monkeypatch.setattr(waveform, "_spawn", _fake_spawn)
    peaks = waveform.read_peaks("in.wav", ffmpeg_bin="ffmpeg-fake", buckets=4)

    assert len(peaks) == 4
    args = seen[0]
    positions = _threads_positions(args)
    assert len(positions) == 1 and args[positions[0] + 1] == "2"
    assert positions[0] < _index_of(args, "-i")


# ---------------------------------------------------------------- 5. 长片超时与进度流


def test_media_timeout_scales_with_duration_and_respects_explicit() -> None:
    assert media_timeout(30.0) == 600.0
    assert media_timeout(12254.0) == pytest.approx(12254.0 * 8.0)
    assert media_timeout(12254.0, explicit=42.0) == 42.0


def test_timeout_does_not_fallback_to_libx264_in_burn_or_clip_export(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(ffmpeg_mod, "detect_encoder", lambda _binary: "h264_nvenc")

    class _TimeoutFFmpeg(_FakeFFmpeg):
        def run(
            self,
            args: object,
            timeout: float | None = None,
            *,
            should_cancel: object = None,
            on_proc: object = None,
            on_progress: object = None,
        ) -> str:
            self.calls.append([str(item) for item in args])  # type: ignore[union-attr]
            raise WBError("PROCESS_FAILED", "ffmpeg.exe 超时（600 秒）", timed_out=True)

    subtitle = tmp_path / "sub.ass"
    subtitle.write_text("[Script Info]\n", encoding="utf-8")

    burn_fake = _TimeoutFFmpeg()
    with pytest.raises(WBError) as burn_err:
        burn_fake.burn_subtitle(tmp_path / "in.mp4", subtitle, tmp_path / "burn.mp4")
    assert burn_err.value.timed_out is True
    assert len(burn_fake.calls) == 1

    clip_fake = _TimeoutFFmpeg()
    with pytest.raises(WBError) as clip_err:
        clip_fake.export_clip(tmp_path / "in.mp4", tmp_path / "clip.mp4", start_ms=0, end_ms=1000)
    assert clip_err.value.timed_out is True
    assert len(clip_fake.calls) == 1


def test_run_streaming_emits_progress_and_handles_timeout_and_cancel(tmp_path: Path) -> None:
    ff = FFmpeg(ffmpeg=sys.executable, timeout=10)
    seen: list[int] = []
    ff.run(
        [
            sys.executable,
            "-c",
            "print('out_time_us=500000\\nprogress=continue\\nout_time_us=1000000\\nprogress=end', flush=True)",
        ],
        on_progress=seen.append,
    )
    assert seen == [500000, 1000000]

    sleeper = [sys.executable, "-c", "import time; time.sleep(10)"]
    with pytest.raises(WBError) as timed:
        ff.run(sleeper, timeout=0.4, on_progress=lambda _us: None)
    assert timed.value.code == "PROCESS_FAILED"
    assert timed.value.timed_out is True

    t0 = time.monotonic()
    with pytest.raises(WBError) as canceled:
        ff.run(
            sleeper,
            timeout=10.0,
            should_cancel=lambda: time.monotonic() - t0 > 0.3,
            on_progress=lambda _us: None,
        )
    assert canceled.value.code == "CANCELED"
    assert time.monotonic() - t0 < 5.0
