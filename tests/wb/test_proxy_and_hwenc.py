"""M5-1 后端专业能力核心单测：Proxy / 硬编归因 / 恢复 / 硬件摘要 / 导出队列。

三条只碰临时目录的原则：

1. 所有落盘路径都从 `tmp_path` 派生；恢复快照按 service 的 data_dir（DB 所在目录）
   解析，测试同时证明它没有写向真实 `~/.video-workbench/`。
2. 纯函数层断言命令形状；真实 ffmpeg/ffprobe leg 用 1 秒 lavfi 素材跑完整
   代理与真实失败归因，二进制缺失时显式 skip；其余后台任务用 fake `run` /
   fake `jobs.submit`。
3. 事件用假 EventBus / 真 EventBus 的 sink 收集，不依赖窗口。
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from types import SimpleNamespace

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core import exporter, ffmpeg_errors, proxy, recovery
from video_workbench.infra import resources
from video_workbench.infra.ffmpeg import FFmpeg, detect_software_encoder


class _CollectingBus:
    def __init__(self) -> None:
        self.events: list[tuple[str, dict]] = []

    def emit_now(self, name: str, payload: dict | None = None) -> None:
        self.events.append((name, dict(payload or {})))


# ============================================================ proxy.needs_proxy


@pytest.mark.parametrize(
    "codec",
    ["hevc", "h265", "hvc1", "hev1", "av1", "av01", "prores", "apch", "apcn"],
)
def test_needs_proxy_flags_codecs_chromium_cannot_decode(codec: str):
    needed, reason = proxy.needs_proxy(codec, ".mp4")
    assert needed is True
    assert reason


@pytest.mark.parametrize("ext", [".mkv", ".flv", ".ts", ".MKV", "mkv", "*.flv"])
def test_needs_proxy_flags_non_mp4_mov_containers(ext: str):
    needed, reason = proxy.needs_proxy("h264", ext)
    assert needed is True
    assert "容器" in reason


@pytest.mark.parametrize("ext", [".mp4", ".mov", ".m4v", ".webm"])
def test_needs_proxy_accepts_browser_containers(ext: str):
    needed, reason = proxy.needs_proxy("h264", ext, pix_fmt="yuv420p")
    assert needed is False
    assert reason == ""


@pytest.mark.parametrize(
    ("pix_fmt", "expected"),
    [
        ("yuv420p10le", True),
        ("yuv422p10be", True),
        ("p010le", True),
        ("p016le", True),
        ("yuv420p", False),
        ("nv12", False),  # 12 结尾但是 8bit，不能被松匹配判成 12bit
    ],
)
def test_needs_proxy_flags_high_bit_depth_but_not_nv12(pix_fmt: str, expected: bool):
    needed, _ = proxy.needs_proxy("vp9", ".webm", pix_fmt=pix_fmt)
    assert needed is expected


def test_needs_proxy_force_always_wins_even_for_h264_mp4():
    needed, reason = proxy.needs_proxy("h264", ".mp4", pix_fmt="yuv420p", force_always=True)
    assert needed is True
    assert "始终" in reason


# ============================================================ proxy paths/sizes


def test_proxy_output_path_is_project_sha8_under_cache_root(tmp_path: Path):
    dest = proxy.proxy_output_path(tmp_path / "cache", "pj_demo", r"C:\media\a.mkv")
    assert dest.parent == tmp_path / "cache" / "proxies"
    assert dest.name.startswith("pj_demo_")
    assert dest.name.endswith("_proxy.mp4")
    stem = dest.stem
    assert len(stem.split("_")[-2]) == 8
    other = proxy.proxy_output_path(tmp_path / "cache", "pj_demo", r"C:\media\b.mkv")
    assert other != dest


@pytest.mark.parametrize(
    ("width", "height", "expect"),
    [
        (3840, 2160, (1280, 720)),
        (1920, 1080, (1280, 720)),
        (1080, 1920, (720, 1280)),
        (1001, 721, (1000, 720)),
    ],
)
def test_proxy_target_size_caps_short_side_and_keeps_even(
    width: int, height: int, expect: tuple[int, int]
):
    got = proxy.proxy_target_size(width, height)
    assert got == expect
    assert got[0] % 2 == 0 and got[1] % 2 == 0
    assert min(got) <= proxy.PROXY_SHORT_SIDE


# ============================================================ build_proxy_ffmpeg_args


def test_build_proxy_ffmpeg_args_software_defaults_match_kickoff():
    args = proxy.build_proxy_ffmpeg_args("in.mkv", "out.mp4", width=1920, height=1080)
    joined = " ".join(args)
    assert args[0] == "ffmpeg"
    assert "-c:v libx264" in joined
    assert "-preset veryfast" in joined
    assert "-crf 24" in joined
    assert "-g 15" in joined
    assert "-pix_fmt yuv420p" in joined
    assert "-c:a aac" in joined
    assert "-b:a 128k" in joined
    assert "scale=1280:720" in joined
    assert args[-1] == "out.mp4"


def test_build_proxy_ffmpeg_args_hardware_keeps_single_pix_fmt():
    args = proxy.build_proxy_ffmpeg_args(
        "in.mkv",
        "out.mp4",
        encoder_args=proxy.proxy_encoder_args("h264_nvenc"),
        width=1080,
        height=1920,
    )
    assert "-c:v" in args
    assert args[args.index("-c:v") + 1] == "h264_nvenc"
    assert args.count("-pix_fmt") == 1
    assert "scale=720:1280" in " ".join(args)


def test_build_proxy_ffmpeg_args_never_emits_odd_dimensions():
    args = proxy.build_proxy_ffmpeg_args("in.mp4", "out.mp4", width=1919, height=1081)
    scale = next(token for token in args if token.startswith("scale="))
    width, height = (int(part) for part in scale.removeprefix("scale=").split(":"))
    assert width % 2 == 0 and height % 2 == 0
    assert min(width, height) <= 720


# ============================================================ run_proxy fallback


def test_run_proxy_falls_back_to_libx264_on_hwenc_oom(tmp_path: Path):
    source = tmp_path / "src.mkv"
    source.write_bytes(b"original-bytes")
    dest = tmp_path / "cache" / "out.mp4"
    calls: list[list[str]] = []

    def fake_run(args, **_kwargs):
        calls.append(list(args))
        if len(calls) == 1:
            raise WBError(
                "PROCESS_FAILED",
                "ffmpeg exit 1",
                "CUDA_ERROR_OUT_OF_MEMORY: out of memory",
            )
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(b"proxy")
        return ""

    result = proxy.run_proxy(
        run=fake_run,
        source=source,
        dest=dest,
        ffmpeg_bin="ffmpeg",
        encoder="h264_nvenc",
    )

    assert result["encoder"] == "libx264"
    assert result["fallback"] is True
    assert result["diagnosis"].code == ffmpeg_errors.HWENC_OOM
    assert len(calls) == 2
    assert "h264_nvenc" in calls[0]
    assert "libx264" in calls[1]
    assert source.read_bytes() == b"original-bytes"


def test_run_proxy_never_touches_source_path(tmp_path: Path):
    source = tmp_path / "media" / "master.mp4"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"master")
    dest = proxy.proxy_output_path(tmp_path / "cache", "pj", source)

    def fake_run(_args, **_kwargs):
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(b"proxy")
        return ""

    proxy.run_proxy(run=fake_run, source=source, dest=dest, ffmpeg_bin="ffmpeg", encoder="libx264")
    assert source.read_bytes() == b"master"
    assert dest != source


def _require_real_ffmpeg() -> FFmpeg:
    runner = FFmpeg()
    if not runner.available:
        pytest.skip("ffmpeg / ffprobe 不在 PATH 或工具目录，跳过真实二进制测试")
    return runner


def _make_one_second_source(runner: FFmpeg, dest: Path) -> None:
    ffmpeg_bin, _ = runner.require()
    sw_enc = detect_software_encoder(ffmpeg_bin)
    v_args = resources.encoder_video_args(sw_enc, crf=23, preset="ultrafast")
    runner.run(
        [
            ffmpeg_bin,
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=1920x1080:rate=30:duration=1",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=1",
            *v_args,
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-shortest",
            str(dest),
        ],
        timeout=120,
    )


def test_run_proxy_real_ffmpeg_generates_720p_proxy(tmp_path: Path):
    runner = _require_real_ffmpeg()
    source = tmp_path / "source.mp4"
    _make_one_second_source(runner, source)
    source_info = runner.probe(source)
    assert source_info.has_video is True
    assert (source_info.width, source_info.height) == (1920, 1080)

    ffmpeg_bin, _ = runner.require()
    sw_enc = detect_software_encoder(ffmpeg_bin)
    dest = proxy.proxy_output_path(tmp_path / "cache", "pj_real", source)
    # 故意从硬编入口起跑：无 GPU/无该编码器时 run_proxy 必须按产品逻辑降级软件编码器。
    encoder = "h264_nvenc"
    result = proxy.run_proxy(
        run=runner.run,
        source=source,
        dest=dest,
        ffmpeg_bin=ffmpeg_bin,
        encoder=encoder,
        software_encoder=sw_enc,
        width=source_info.width,
        height=source_info.height,
        duration_ms=source_info.duration_ms,
        timeout=120,
    )

    assert result["encoder"] in {encoder, sw_enc}
    if result["encoder"] == sw_enc and sw_enc != encoder:
        assert result["fallback"] is True
        assert result["diagnosis"] is not None
        assert result["diagnosis"].code in ffmpeg_errors.SOFTWARE_RETRYABLE
    assert dest.is_file()
    assert dest.stat().st_size > 0
    proxy_info = runner.probe(dest)
    assert proxy_info.has_video is True
    assert 800 <= proxy_info.duration_ms <= 1200
    assert proxy_info.height == 720
    assert proxy_info.width > 0 and proxy_info.width % 2 == 0


def test_ffmpeg_errors_reads_real_stderr_from_missing_input(tmp_path: Path):
    runner = _require_real_ffmpeg()
    ffmpeg_bin, _ = runner.require()
    missing = tmp_path / "missing-input.mp4"

    with pytest.raises(WBError) as raised:
        runner.run(
            [
                ffmpeg_bin,
                "-hide_banner",
                "-loglevel",
                "error",
                "-nostdin",
                "-i",
                str(missing),
                "-f",
                "null",
                "-",
            ],
            timeout=30,
        )

    diagnosis = ffmpeg_errors.diagnose_error(raised.value, encoder="libx264")
    assert diagnosis.code in ffmpeg_errors.CODES
    assert diagnosis.tail_lines
    real_stderr = "\n".join(diagnosis.tail_lines)
    assert "no such file" in real_stderr.lower() or missing.name in real_stderr
    assert ffmpeg_errors.classify(real_stderr, encoder="libx264", exit_code=1) == diagnosis.code


# ============================================================ ProxyManager states


def test_proxy_manager_broadcasts_five_states_and_rejects_master_path(tmp_path: Path):
    bus = _CollectingBus()
    manager = proxy.ProxyManager(tmp_path, events=bus)
    source = tmp_path / "master.mkv"
    source.write_bytes(b"x")
    dest = tmp_path / "proxies" / "p.mp4"

    assert manager.status("pj")["status"] == "none"
    manager.mark_queued(
        "pj", job_id="job_1", codec="HEVC", proxy_path=str(dest), source_path=str(source)
    )
    assert manager.status("pj")["status"] == "queued"
    assert manager.status("pj")["proxy_path"] == ""  # 文件还没生成，不能给路径
    manager.mark_building("pj")
    manager.mark_progress("pj", 55)
    assert manager.status("pj")["progress"] == 55
    manager.mark_ready("pj", proxy_path=dest, codec="h264")
    assert manager.status("pj")["status"] == "ready"
    assert manager.status("pj")["proxy_path"] == str(dest)
    manager.mark_error("pj", reason="HWENC_OOM：显存不足")

    states = [payload["status"] for name, payload in bus.events if name == proxy.PROXY_EVENT]
    assert states == ["queued", "building", "building", "ready", "error"]
    assert all(name == proxy.PROXY_EVENT for name, _ in bus.events)

    with pytest.raises(ValueError):
        manager.mark_ready("pj", proxy_path=source)


def test_proxy_clear_only_removes_proxy_cache_never_source(tmp_path: Path):
    manager = proxy.ProxyManager(tmp_path / "cache")
    source = tmp_path / "media" / "master.mp4"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"master")
    proxy_file = proxy.proxy_output_path(tmp_path / "cache", "pj", source)
    proxy_file.parent.mkdir(parents=True)
    proxy_file.write_bytes(b"proxy")

    assert manager.clear("pj") == {"removed": 1}
    assert proxy_file.exists() is False
    assert source.read_bytes() == b"master"


# ============================================================ ffmpeg_errors


@pytest.mark.parametrize(
    ("text", "encoder", "exit_code", "expected"),
    [
        ("CUDA_ERROR_OUT_OF_MEMORY: out of memory", "h264_nvenc", 1, ffmpeg_errors.HWENC_OOM),
        (
            "[h264_nvenc] Driver version 470.0 is incompatible with this build",
            "h264_nvenc",
            1,
            ffmpeg_errors.HWENC_DRIVER_UNSUPPORTED,
        ),
        (
            "[h264_nvenc] OpenEncodeSessionEx failed: no capable devices (session limit)",
            "h264_nvenc",
            1,
            ffmpeg_errors.HWENC_SESSION_LIMIT,
        ),
        ("[out#0/mp4] Error: No space left on device", "libx264", 1, ffmpeg_errors.DISK_FULL),
        ("[h264_qsv] unknown hardware failure", "h264_qsv", 1, ffmpeg_errors.HWENC_FAILED),
        ("Unknown decoder 'hevc_cuvid'", "libx264", 1, ffmpeg_errors.UNSUPPORTED_FORMAT),
        ("something odd happened", "libx264", 1, ffmpeg_errors.FFMPEG_UNKNOWN),
    ],
)
def test_ffmpeg_errors_cover_seven_codes(text: str, encoder: str, exit_code: int, expected: str):
    found = ffmpeg_errors.diagnose(text, encoder=encoder, exit_code=exit_code)
    assert found.code == expected
    assert found.human_reason
    assert isinstance(found.can_retry_software, bool)
    assert isinstance(found.tail_lines, list)


def test_ffmpeg_error_payload_has_exactly_four_fields():
    found = ffmpeg_errors.diagnose("CUDA_ERROR_OUT_OF_MEMORY", encoder="h264_nvenc")
    assert set(found.as_dict()) == {"code", "human_reason", "can_retry_software", "tail_lines"}


@pytest.mark.parametrize(
    ("code", "retryable"),
    [
        (ffmpeg_errors.HWENC_OOM, True),
        (ffmpeg_errors.HWENC_DRIVER_UNSUPPORTED, True),
        (ffmpeg_errors.HWENC_SESSION_LIMIT, True),
        (ffmpeg_errors.HWENC_FAILED, True),
        (ffmpeg_errors.DISK_FULL, False),
        (ffmpeg_errors.UNSUPPORTED_FORMAT, False),
        (ffmpeg_errors.FFMPEG_UNKNOWN, False),
    ],
)
def test_only_hwenc_errors_are_software_retryable(code: str, retryable: bool):
    assert ffmpeg_errors.is_software_retryable(code) is retryable


def test_tail_of_keeps_last_ten_non_empty_lines():
    text = "\n".join([f"line {i}" for i in range(1, 21)])
    tail = ffmpeg_errors.tail_of(text)
    assert len(tail) == 10
    assert tail[0] == "line 11"
    assert tail[-1] == "line 20"
    assert ffmpeg_errors.tail_of("") == []


def test_disk_full_diagnosis_reports_shortfall_bytes():
    found = ffmpeg_errors.disk_full_diagnosis(100, 250)
    assert found.code == ffmpeg_errors.DISK_FULL
    assert found.can_retry_software is False
    assert "还差" in found.human_reason


# ============================================================ exporter disk guard


def test_estimate_output_bytes_uses_video_plus_audio_bitrate():
    # (8_000_000 + 192_000) bit/s × 10s ÷ 8 = 10_240_000 bytes
    assert exporter.estimate_output_bytes(10, 8_000_000) == 10_240_000


def test_check_disk_headroom_requires_one_and_half_times(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(
        exporter, "disk_usage", lambda _path: {"free_bytes": 149, "total_bytes": 1000}
    )
    ok, free, shortfall = exporter.check_disk_headroom(tmp_path / "out.mp4", 100)
    assert (ok, free, shortfall) == (False, 149, 1)
    monkeypatch.setattr(
        exporter, "disk_usage", lambda _path: {"free_bytes": 150, "total_bytes": 1000}
    )
    ok, free, shortfall = exporter.check_disk_headroom(tmp_path / "out.mp4", 100)
    assert (ok, free, shortfall) == (True, 150, 0)


def test_export_build_args_force_software_overrides_hardware_encoder():
    args = exporter.build_args(
        "ffmpeg",
        src="a.mp4",
        dest="b.mp4",
        start_ms=0,
        end_ms=1000,
        encoder="h264_nvenc",
        force_software=True,
    )
    assert args[args.index("-c:v") + 1] == "libx264"


# ============================================================ ExportQueue retry


def _queue() -> exporter.ExportQueue:
    return exporter.ExportQueue()


def _add_failed(queue: exporter.ExportQueue, *, code: str, title: str) -> str:
    row = queue.add(
        project_id="pj",
        title=title,
        output_path=f"C:/out/{title}.mp4",
        status="failed",
        error_code=code,
        error_message="boom",
    )
    return str(row["id"])


def test_retry_software_marks_one_item_and_moves_it_to_tail():
    queue = _queue()
    first = _add_failed(queue, code="HWENC_OOM", title="one")
    _add_failed(queue, code="HWENC_FAILED", title="two")

    assert queue.retry_software(first) == 1
    items = queue.items()
    assert [item["id"] for item in items][-1] == first
    target = next(item for item in items if item["id"] == first)
    assert target["status"] == "queued"
    assert target["force_software"] is True
    assert target["error_code"] == "" and target["error_message"] == ""


def test_retry_software_apply_all_pending_only_touches_hwenc_entries():
    queue = _queue()
    _add_failed(queue, code="HWENC_OOM", title="one")
    _add_failed(queue, code="DISK_FULL", title="two")
    _add_failed(queue, code="UNSUPPORTED_FORMAT", title="three")
    _add_failed(queue, code="HWENC_SESSION_LIMIT", title="four")

    assert queue.retry_software("", apply_all_pending=True) == 2
    by_title = {item["title"]: item for item in queue.items()}
    assert by_title["one"]["status"] == "queued"
    assert by_title["four"]["status"] == "queued"
    assert by_title["two"]["status"] == "failed"
    assert by_title["three"]["status"] == "failed"


@pytest.mark.parametrize("code", ["DISK_FULL", "UNSUPPORTED_FORMAT", "FFMPEG_UNKNOWN"])
def test_retry_software_returns_zero_for_non_retryable_codes_without_raising(code: str):
    queue = _queue()
    item = _add_failed(queue, code=code, title="bad")
    assert queue.retry_software(item) == 0


# ============================================================ recovery


def test_recovery_path_is_data_dir_relative(tmp_path: Path):
    path = recovery.session_recovery_path(tmp_path / "data")
    assert path == tmp_path / "data" / "recovery" / "session-recovery.json"


def test_recovery_atomic_write_read_clear_leaves_no_tmp(monkeypatch, tmp_path: Path):
    path = recovery.session_recovery_path(tmp_path / "data")
    real_replace = os.replace
    sources: list[str] = []

    def spy_replace(src, dst):
        sources.append(str(src))
        return real_replace(src, dst)

    monkeypatch.setattr(recovery.os, "replace", spy_replace)

    written = recovery.write_session_recovery(path, dirty=True, snapshot={"playhead": 42})
    assert written["dirty"] is True
    assert written["snapshot"] == {"playhead": 42}
    assert written["saved_at"]
    assert sources and sources[0].endswith(".tmp")
    assert not list(path.parent.glob("*.tmp"))

    loaded = recovery.read_session_recovery(path)
    assert loaded["dirty"] is True
    assert loaded["snapshot"] == {"playhead": 42}

    cleared = recovery.clear_session_recovery(path)
    assert cleared["dirty"] is False and cleared["snapshot"] is None
    assert path.is_file()  # 文件保留，便于排查
    assert recovery.read_session_recovery(path)["dirty"] is False


def test_read_recovery_missing_file_is_clean_envelope(tmp_path: Path):
    loaded = recovery.read_session_recovery(tmp_path / "none" / "session-recovery.json")
    assert loaded == {"dirty": False, "snapshot": None}


# ============================================================ hardware_summary


def test_hardware_summary_shape_matches_contract_and_disk_can_be_null(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(resources, "disk_usage", lambda _path: None)
    summary = resources.hardware_summary(
        tmp_path,
        encoder="h264_nvenc",
        nvidia={"cuda_ready": True, "reason": "CUDA 运行时已就绪", "gpu_name": "RTX 4090"},
    )
    assert set(summary) == {
        "encoder_active",
        "encoders_available",
        "cuda_ready",
        "cuda_reason",
        "gpu_name",
        "cpu_threads",
        "heavy_concurrency",
        "disk_free_bytes",
    }
    assert summary["encoder_active"] == "nvenc"
    assert summary["encoders_available"] == ["h264_nvenc", "libx264"]
    assert summary["cuda_ready"] is True
    assert summary["disk_free_bytes"] is None  # 取不到是 null，不是 0
    assert resources.hardware_summary(tmp_path, encoder="h264_nvenc", nvidia={}) == (
        resources.hardware_summary(tmp_path, encoder="h264_nvenc", nvidia={})
    )


# ============================================================ service 11 RPC 端到端


def _make_project(service, tmp_path: Path, *, source: bool = True) -> tuple[str, Path]:
    root = tmp_path / "media" / "M5 项目"
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(title="M5 项目", root_dir=str(root))
    pid = str(project["id"])
    media = root / "source.mkv"
    if source:
        media.write_bytes(b"fake-media")
        service.repo.asset_upsert_singleton(pid, "source", str(media))
    return pid, media


def test_all_m5_rpc_methods_are_registered_and_dispatchable(service, tmp_path: Path, monkeypatch):
    m5_methods = {
        "system.hardware.summary",
        "media.proxy.status",
        "media.proxy.ensure",
        "media.proxy.clear",
        "workspace.recovery.get",
        "workspace.recovery.save",
        "workspace.recovery.clear",
        "export.queue.list",
        "export.queue.enqueue",
        "export.queue.control",
        "export.queue.retry_software",
    }
    assert m5_methods <= set(service.router.names())

    monkeypatch.setattr(service, "_encoder_name", lambda: "h264_nvenc")
    info = SimpleNamespace(
        vcodec="hevc", pix_fmt="yuv420p10le", width=3840, height=2160, duration_ms=5000
    )
    monkeypatch.setattr(service, "_media_info", lambda _path: info)
    submitted: list[dict] = []

    def fake_submit(job_type, project_id=None, payload=None, **_kwargs):
        submitted.append({"job_type": job_type, "project_id": project_id, "payload": payload})
        return {"id": "job_m5_proxy"}

    monkeypatch.setattr(service.jobs, "submit", fake_submit)
    service._export_queue.launch = None

    pid, _media = _make_project(service, tmp_path)

    assert service.dispatch("system.hardware.summary")["ok"] is True

    status = service.dispatch("media.proxy.status", {"project_id": pid})
    assert status["ok"] is True
    assert status["data"]["codec"] == "hevc"

    ensured = service.dispatch("media.proxy.ensure", {"project_id": pid})
    assert ensured["ok"] is True
    assert ensured["data"]["job_id"] == "job_m5_proxy"
    assert submitted and submitted[0]["job_type"] == "media.proxy"
    again = service.dispatch("media.proxy.ensure", {"project_id": pid})
    assert again["data"]["job_id"] == "job_m5_proxy"
    assert len(submitted) == 1  # 已在 queued，不重复编码
    assert service.dispatch("media.proxy.clear", {"project_id": pid})["ok"] is True

    assert service.dispatch("workspace.recovery.get")["ok"] is True
    saved = service.dispatch("workspace.recovery.save", {"dirty": True, "snapshot": {"x": 1}})
    assert saved["data"] == {"saved": True}
    assert service.dispatch("workspace.recovery.clear")["data"] == {"cleared": True}

    assert service.dispatch("export.queue.list")["data"] == []

    def fake_disk(path):
        if "full" in str(path).lower():
            return {"free_bytes": 100, "total_bytes": 1000}
        return {"free_bytes": 10**12, "total_bytes": 2 * 10**12}

    monkeypatch.setattr(exporter, "disk_usage", fake_disk)
    out_ok = tmp_path / "out" / "ok.mp4"
    out_full = tmp_path / "full" / "no.mp4"
    enqueued = service.dispatch(
        "export.queue.enqueue",
        {
            "items": [
                {
                    "project_id": pid,
                    "title": "正常",
                    "output_path": str(out_ok),
                    "duration_sec": 10,
                    "bitrate_bps": 8_000_000,
                },
                {
                    "project_id": pid,
                    "title": "缺空间",
                    "output_path": str(out_full),
                    "duration_sec": 10,
                    "bitrate_bps": 8_000_000,
                },
            ]
        },
    )
    assert enqueued["ok"] is True
    assert len(enqueued["data"]["queued"]) == 1
    rows = service.dispatch("export.queue.list")["data"]
    assert len(rows) == 2
    failed = next(row for row in rows if row["title"] == "缺空间")
    assert failed["status"] == "failed"
    assert failed["error_code"] == "DISK_FULL"
    assert "还差" in failed["error_message"]

    item_id = rows[0]["id"]
    for action in ("pause", "resume", "up", "down", "cancel", "clear_done"):
        result = service.dispatch("export.queue.control", {"id": item_id, "action": action})
        assert result["ok"] is True and result["data"] == {"ok": True}

    retried = service.dispatch(
        "export.queue.retry_software", {"id": failed["id"], "apply_all_pending": False}
    )
    assert retried["ok"] is True
    assert retried["data"]["retried"] == 0


def test_export_queue_retry_software_rpc_marks_hwenc_item(service):
    service._export_queue.launch = None
    item = service._export_queue.add(
        project_id="pj",
        title="硬编失败",
        output_path="C:/out/hw.mp4",
        status="failed",
        error_code="HWENC_OOM",
        error_message="显存不足",
    )
    result = service.dispatch(
        "export.queue.retry_software", {"id": item["id"], "apply_all_pending": True}
    )
    assert result["ok"] is True
    assert result["data"]["retried"] == 1
    row = service._export_queue.raw(item["id"])
    assert row["force_software"] is True
    assert row["status"] == "queued"


def test_export_queue_updated_event_carries_full_snapshot(service):
    captured: list[tuple[str, object]] = []
    service.events.set_sink(lambda name, body: captured.append((name, json.loads(body))))
    service._export_queue.launch = None
    service._export_queue.add(
        project_id="pj", title="事件", output_path="C:/out/e.mp4", estimated_bytes=1
    )
    names = [name for name, _ in captured]
    assert "export.queue.updated" in names
    payload = next(body for name, body in captured if name == "export.queue.updated")
    assert isinstance(payload, list)
    assert payload[0]["title"] == "事件"


def test_recovery_rpc_writes_inside_isolated_data_dir(service, tmp_path: Path):
    assert service.dispatch("workspace.recovery.save", {"dirty": True, "snapshot": {"a": 1}})["ok"]
    expected = Path(service.cfg.db_path).parent / "recovery" / "session-recovery.json"
    assert expected.is_file()
    assert tmp_path in expected.parents
    assert recovery.read_session_recovery(expected)["snapshot"] == {"a": 1}
