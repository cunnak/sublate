"""R3 媒体与 NLE 回归：超时/取消、画质、重下暂存、代理与队列。"""

from __future__ import annotations

import json
import threading
import xml.etree.ElementTree as ET
from pathlib import Path
from types import SimpleNamespace

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core import exporter, nle, quality_guard as qg, reframe
from video_workbench.core import downloader, transcriber
from video_workbench.core.layout import finalize_source
from video_workbench.app.handlers.system_core import SystemCoreMixin
from video_workbench.core.downloader import DownloadResult
from video_workbench.workers import batch_worker, download_worker as W


class _Ctx:
    project_id = "p1"
    job_id = "j-r3"

    def __init__(self) -> None:
        self.logs: list[str] = []
        self.procs: list[object] = []

    def progress(self, *_a, **_kw) -> None:
        pass

    def log(self, message: str) -> None:
        self.logs.append(message)

    def check_cancel(self) -> None:
        pass

    def should_cancel(self) -> bool:
        return False

    def register_process(self, proc) -> None:
        self.procs.append(proc)


def test_batch_worker_forwards_backend_to_children():
    submitted: list[dict] = []
    manager = SimpleNamespace(
        get=lambda _jid: {"status": "succeeded", "result": {}},
        cancel=lambda _jid: None,
    )

    def submit(_type: str, body: dict) -> dict:
        submitted.append(body)
        return {"id": f"j{len(submitted)}"}

    handler = batch_worker.make_batch_handler(manager=manager, poll=0.001, submit=submit)
    handler(_Ctx(), {"items": [{"bvid": "BV1"}], "backend": "bbdown", "quality": "1080P"})
    assert submitted and submitted[0]["backend"] == "bbdown"


def test_reframe_seek_uses_millisecond_units(monkeypatch):
    class _Capture:
        def __init__(self, _src):
            self.seeks: list[float] = []

        def isOpened(self):
            return True

        def get(self, prop):
            return 1920 if prop == fake_cv2.CAP_PROP_FRAME_WIDTH else 1080

        def set(self, prop, value):
            assert prop == fake_cv2.CAP_PROP_POS_MSEC
            self.seeks.append(value)
            return True

        def read(self):
            return True, object()

        def release(self):
            pass

    fake_cv2 = SimpleNamespace(
        CAP_PROP_POS_MSEC=1,
        CAP_PROP_FRAME_WIDTH=2,
        CAP_PROP_FRAME_HEIGHT=3,
        VideoCapture=_Capture,
    )
    monkeypatch.setattr(reframe, "_load_cv2", lambda: fake_cv2)
    detector = SimpleNamespace(kind="fake", detect=lambda _frame: [])
    monkeypatch.setattr(reframe, "prepare_detector", lambda *_a, **_kw: (detector, ""))
    result = reframe._detect_focus_single(
        "video.mp4", start_ms=125, end_ms=1125, models_root=".", interval_ms=500
    )
    assert result["frames"] == 2
    cap = fake_cv2.VideoCapture
    # 直接验证传给 VideoCapture.set 的毫秒数，而非被旧代码错除 1000 的秒数。
    captured: list[float] = []

    def _capture(_src):
        c = cap(_src)
        original = c.set
        c.set = lambda prop, value: (captured.append(value), original(prop, value))[1]
        return c

    fake_cv2.VideoCapture = _capture
    reframe._detect_focus_single(
        "video.mp4", start_ms=125, end_ms=1125, models_root=".", interval_ms=500
    )
    assert captured == [125.0, 625.0]


def test_exporter_fast_hard_subtitles_reencode_not_copy():
    args = exporter.build_args(
        "ffmpeg",
        src="source.mp4",
        dest="out.mp4",
        start_ms=0,
        end_ms=1000,
        mode="fast",
        subtitle="subs.ass",
        subtitle_mode="hard",
        encoder="libx264",
    )
    assert args[args.index("-c:v") + 1] == "libx264"
    assert "-crf" in args
    assert args[args.index("-c:a") + 1] == "aac"
    copies = [i for i, t in enumerate(args[:-1]) if t == "-c:v" and args[i + 1] == "copy"]
    assert not copies


def test_merge_precise_propagates_timeout_flag(monkeypatch, tmp_path):
    from video_workbench.infra import ffmpeg as ff

    engine = ff.FFmpeg()
    monkeypatch.setattr(engine, "require", lambda: ("ffmpeg", "ffprobe"))
    monkeypatch.setattr(
        engine,
        "probe",
        lambda _p: ff.MediaInfo(duration_ms=1000, width=1920, height=1080, fps=30.0),
    )
    calls: list[list[str]] = []

    def fake_run(args, **kw):
        calls.append(list(args))
        raise WBError("PROCESS_FAILED", "超时", retryable=True, timed_out=True)

    monkeypatch.setattr(engine, "run", fake_run)
    plan = {"width": 1920, "height": 1080, "fps": 30.0, "sample_rate": 48000, "layout": "stereo"}
    with pytest.raises(WBError) as exc:
        engine.merge_precise(
            inputs=[tmp_path / "a.mp4", tmp_path / "b.mp4"],
            dest=tmp_path / "out.mp4",
            plan=plan,
            tmp_dir=tmp_path / "work",
            encoder="libx264",
            should_cancel=lambda: False,
        )
    assert exc.value.timed_out is True and len(calls) == 1


def test_quality_guard_tiers_tolerance_and_auth_attribution():
    assert qg.qn_to_label(116) == "1080P60"
    assert qg.quality_rank("1080P60") > qg.quality_rank("1080P+") > qg.quality_rank("1080P")
    dec = qg.evaluate_post_download(
        requested="1080P60", actual="1080P", available_max="1080P60",
        source_max="1080P60", format_id="30116+30280", logged_in=True,
    )
    assert dec["allowed"] and dec["quality_actual"] == "1080P60"
    dec_plus = qg.evaluate_post_download(
        requested="1080P+", actual="1080P", available_max="4K",
        source_max="4K", format_id="30112+30280", logged_in=True,
    )
    assert dec_plus["allowed"] and dec_plus["quality_actual"] == "1080P+"
    plain = qg.evaluate_post_download(
        requested="1080P", actual="1080P", available_max="1080P+",
        source_max="1080P+", format_id="30080+30280", logged_in=True,
    )
    assert plain["allowed"] and plain["quality_actual"] == "1080P"
    assert qg.evaluate_post_download(
        requested="1080P60", actual="1080P", available_max="1080P+",
        format_id="30080+30280", logged_in=True,
    )["quality_actual"] == "1080P"
    assert qg.evaluate_post_download(
        requested="1080P", actual="1080P", available_max="1080P+",
        format_id="bogus116+30280", logged_in=True,
    )["quality_actual"] == "1080P"
    assert qg.label_from_resolution(1916, 1076) == "1080P"
    assert qg.label_from_resolution(1080, 1920) == "1080P"
    assert qg.label_from_resolution(1904, 1072) == "1080P"
    assert qg.label_from_resolution(3840, 1608) == "4K"
    pre = qg.evaluate_pre_download(
        requested="1080P", source_max="1080P", available_max="480P",
        policy="block", logged_in=True,
    )
    assert not pre["allowed"] and pre["code"] == "AUTH_REQUIRED"
    post = qg.evaluate_post_download(
        requested="1080P", actual="480P", source_max="1080P",
        available_max="480P", policy="block", logged_in=True,
    )
    assert not post["allowed"] and post["code"] == "AUTH_REQUIRED"


def test_downloader_formats_cover_portrait_video():
    # Portrait branches are gated and first: an ungated height<=1080 branch would
    # accept 480x852 before a portrait-only width<=1080 branch is ever tried.
    assert downloader.QUALITY_FORMATS == {
        "480P": "bv*[aspect_ratio<1][width<=480][vcodec^=avc1]+ba/bv*[height<=480][vcodec^=avc1]+ba/b[aspect_ratio<1][width<=480]/b[height<=480]",
        "720P": "bv*[aspect_ratio<1][width<=720][vcodec^=avc1]+ba/bv*[height<=720][vcodec^=avc1]+ba/b[aspect_ratio<1][width<=720]/b[height<=720]",
        "1080P": "bv*[aspect_ratio<1][width<=1080][vcodec^=avc1]+ba/bv*[height<=1080][vcodec^=avc1]+ba/b[aspect_ratio<1][width<=1080]/b[height<=1080]",
        "1080P+": "bv*[aspect_ratio<1][width<=1080]+ba/bv*[height<=1080]+ba/b[aspect_ratio<1][width<=1080]/b[height<=1080]",
        "4K": "bv*[aspect_ratio<1][width<=2160]+ba/bv*[height<=2160]+ba/b[aspect_ratio<1][width<=2160]/b[height<=2160]",
    }
    assert downloader.format_selector("480P") == downloader.QUALITY_FORMATS["480P"]
    from video_workbench.infra import cookies as cookies_mod
    guest = SimpleNamespace(cookies={"buvid3": "guest-only", "buvid4": "g4"})
    assert cookies_mod.export_from_client(guest, Path("unused.txt")) is None


def test_finalize_source_accepts_only_explicit_staging(tmp_path):
    home, stage, other = tmp_path / "home", tmp_path / "stage", tmp_path / "other"
    for d in (home, stage, other):
        d.mkdir()
    produced = stage / "source.mp4"
    produced.write_bytes(b"new")
    out = finalize_source(home, produced, stem="成片", source_root=stage)
    assert out == home / "成片.mp4" and out.read_bytes() == b"new" and not produced.exists()
    foreign = other / "source.mp4"
    foreign.write_bytes(b"keep")
    assert finalize_source(home, foreign, stem="成片", source_root=stage) == foreign
    assert foreign.exists()


def test_ffmpeg_cancel_never_falls_back_to_cpu(monkeypatch, tmp_path):
    from video_workbench.infra import ffmpeg as ff

    engine = ff.FFmpeg()
    monkeypatch.setattr(engine, "require", lambda: ("ffmpeg", "ffprobe"))
    calls: list[str] = []

    def fake_run(args, **kw):
        calls.append(str(args[-1]))
        raise WBError("PROCESS_FAILED", "进程被杀后非零退出")

    monkeypatch.setattr(engine, "run", fake_run)
    with pytest.raises(WBError) as exc:
        engine._run_with_fallback(
            lambda _ff, enc, _d, _e: ["ffmpeg", enc, str(tmp_path / "out.mp4")],
            output=tmp_path / "out.mp4",
            encoder="h264_nvenc",
            timeout=10.0,
            should_cancel=lambda: True,
        )
    assert exc.value.code == "CANCELED" and len(calls) == 1


def test_export_queue_tracks_job_id_and_cancel_reaches_job_manager():
    canceled: list[str] = []
    q = exporter.ExportQueue(
        launch=lambda _snap: {"id": "job-77"}, cancel_job=lambda jid: canceled.append(jid)
    )
    item = q.add(project_id="p1", title="t", output_path="out.mp4", params={"source": "s.mp4"})
    assert "job_id" not in item
    q.pump()
    assert q.raw(item["id"])["job_id"] == "job-77"
    assert "job_id" not in q.items()[0]
    fake_self = SimpleNamespace(
        _export_queue=q,
        jobs=SimpleNamespace(cancel=lambda jid: canceled.append(jid)),
    )
    SystemCoreMixin.export_queue_control(fake_self, id=item["id"], action="cancel")
    assert q.raw(item["id"])["status"] == "canceled"
    assert canceled == ["job-77"]


def test_transcriber_default_runner_drains_large_stderr_without_deadlock(monkeypatch, tmp_path):
    stderr_done = threading.Event()
    proc_holder: list[object] = []

    class _Out:
        def __init__(self):
            self._first = True

        def __iter__(self):
            return self

        def __next__(self):
            if not self._first:
                raise StopIteration
            assert stderr_done.wait(5), "stdout pump must not wait for stderr to finish"
            self._first = False
            return json.dumps({"event": "progress", "progress": 0.5}) + "\n"

        def close(self):
            pass

    class _Err:
        def __init__(self):
            self.n = 0

        def __iter__(self):
            for _ in range(90):
                yield "err-chunk-" + ("x" * 1000) + "\n"
            yield "TAILMARK\n"
            stderr_done.set()

        def close(self):
            pass

    class _Proc:
        pid = 4242
        returncode = 1
        stdout = _Out()
        stderr = _Err()

        def wait(self, timeout=None):
            return self.returncode

    def fake_popen(*_a, **_kw):
        proc = _Proc()
        proc_holder.append(proc)
        return proc

    monkeypatch.setattr(transcriber.subprocess, "Popen", fake_popen)
    events: list[dict] = []
    runner = transcriber._default_runner("python")
    seen: list[object] = []
    seen_procs: list[object] = []
    spec = {"_spec_path": str(tmp_path / "spec.json"), "_cwd": str(tmp_path)}

    def work():
        seen.append(runner(spec, events.append, lambda: False, on_proc=seen_procs.append))

    thread = threading.Thread(target=work, daemon=True)
    thread.start()
    thread.join(4)
    assert not thread.is_alive(), "stderr over 64KB must be drained concurrently"
    log_events = [e for e in events if e.get("event") == "log"]
    assert log_events and "TAILMARK" in log_events[0]["message"]
    assert len(log_events[0]["message"]) <= 600
    assert seen and seen[0] == 1
    assert len(seen_procs) == 1 and seen_procs[0] is proc_holder[0]


def test_proxy_job_failure_leaves_no_destination_or_tmp(tmp_path, monkeypatch):
    from video_workbench.app import service as service_mod

    source = tmp_path / "source.mp4"
    source.write_bytes(b"src")
    dest = tmp_path / "proxy.mp4"
    state: dict[str, str] = {}

    class _Proxy:
        def mark_building(self, _pid):
            state["status"] = "building"

        def mark_progress(self, _pid, _p):
            pass

        def mark_error(self, _pid, *, reason, codec=""):
            state["status"] = "error"
            state["reason"] = reason

        def mark_ready(self, *_a, **_kw):
            state["status"] = "ready"

    class _FF:
        ffmpeg = "ffmpeg"

        def run(self, args, **_kw):
            Path(args[-1]).write_bytes(b"partial")
            raise WBError("PROCESS_FAILED", "simulated encoder failure")

        def probe(self, _path):
            raise AssertionError("invalid partial proxy must not be probed into ready")

    fake_self = SimpleNamespace(
        _proxy=_Proxy(),
        _ffmpeg=_FF(),
        _encoder_name=lambda: "libx264",
        _software_encoder_name=lambda: "libx264",
    )
    ctx = _Ctx()
    with pytest.raises(WBError):
        service_mod.WorkbenchService._proxy_job(
            fake_self, ctx, {"project_id": "p1", "source": str(source), "dest": str(dest), "codec": "h264"}
        )
    assert state["status"] == "error"
    assert not dest.exists()
    assert not Path(str(dest) + ".tmp.mp4").exists()


def test_nle_premiere_sequence_format_and_fcpxml_ndf_for_23976():
    clips = [{"name": "切片", "start_ms": 1000, "end_ms": 3000}]
    xml = nle.premiere_xml_document(
        name="R3", video_path="C:/media/source.mp4", clips=clips,
        width=1920, height=1080, fps=23.976, source_duration_ms=10_000, has_audio=True,
    )
    root = ET.fromstring(xml)
    sample = root.find("./sequence/media/video/format/samplecharacteristics")
    assert sample is not None
    assert sample.findtext("width") == "1920" and sample.findtext("height") == "1080"
    assert sample.findtext("./rate/timebase") == "24" and sample.findtext("./rate/ntsc") == "TRUE"
    video_items = root.findall("./sequence/media/video/track/clipitem")
    audio_items = root.findall("./sequence/media/audio/track/clipitem")
    source_frames = int(root.findtext("./sequence/media/video/track/clipitem/file/duration"))
    assert source_frames > 0
    assert all(int(i.findtext("duration")) == source_frames for i in video_items + audio_items)
    fcpx = ET.fromstring(
        nle.fcpxml_document(
            name="R3", video_path="C:/media/source.mp4", clips=clips,
            width=1920, height=1080, fps=23.976, source_duration_ms=10_000, has_audio=True,
        )
    )
    assert fcpx.find("./library/event/project/sequence").attrib["tcFormat"] == "NDF"
    fcpx_df = ET.fromstring(
        nle.fcpxml_document(
            name="R3", video_path="C:/media/source.mp4", clips=clips,
            width=1920, height=1080, fps=29.97, source_duration_ms=10_000, has_audio=True,
        )
    )
    assert fcpx_df.find("./library/event/project/sequence").attrib["tcFormat"] == "DF"


def test_extract_audio_uses_wav_temp_and_atomic_replace(monkeypatch, tmp_path):
    from video_workbench.infra import ffmpeg as ff

    engine = ff.FFmpeg()
    out = tmp_path / "audio.wav"
    seen = {}

    def fake_run(args, **kwargs):
        seen["args"], seen["kwargs"] = list(args), kwargs
        Path(args[-1]).write_bytes(b"RIFF-r3-wav")
        return ""

    monkeypatch.setattr(engine, "require", lambda: ("ffmpeg", "ffprobe"))
    monkeypatch.setattr(engine, "run", fake_run)
    assert engine.extract_audio(tmp_path / "video.mp4", out) == out
    args = seen["args"]
    tmp = Path(args[-1])
    assert tmp.name == "audio.tmp.wav" and tmp.suffix == ".wav"
    assert args[-3:] == ["-f", "wav", str(tmp)], "wav muxer is explicit and immediately precedes the temp output"
    assert seen["kwargs"] == {}, "None hooks stay omitted for three-argument FFmpeg.run fakes"
    assert out.read_bytes() == b"RIFF-r3-wav" and not tmp.exists()


_GREEN = {"source_max_quality": "1080P+", "available_max_quality": "1080P+", "logged_in": True}
_OLD = b"O" * (W.MIN_REUSE_BYTES + 1024)
_NEW = b"new-atomically-replaced-source"


def _r3_worker(service, tmp_path, run, dims, policy="block"):
    return W.make_download_handler(
        repo=service.repo, media_root=tmp_path / "media", downloader=run,
        prober=lambda _p: SimpleNamespace(width=dims[0], height=dims[1], duration_ms=60000, fps=30.0, vcodec="h264", acodec="aac"),
        quality_prober=lambda _b, _c: dict(_GREEN),
        quality_downgrade_policy=policy, bili_subtitle_mode="off",
    )


def _r3_payload(bvid, quality):
    return {"item": {"bvid": bvid, "cid": 1001, "page": 1, "title": "R3 staging", "aid": 88001},
            "up_name": "R3", "quality": quality}


def _seed_r3_source(service, tmp_path, bvid):
    dims = [854, 480]

    def first(**kwargs):
        target = Path(kwargs["home"]) / "source.mp4"
        target.write_bytes(_OLD)
        return DownloadResult(path=target, height=480, quality_requested=str(kwargs["quality"]))

    out = _r3_worker(service, tmp_path, first, dims, policy="warn")(_Ctx(), _r3_payload(bvid, "480P"))
    old = Path(out["path"])
    assert old.read_bytes() == _OLD
    return old, dims


def test_redownload_quality_block_uses_staging_and_preserves_old_source(service, tmp_path):
    bvid = "BV1R3StageBlock"
    old, dims = _seed_r3_source(service, tmp_path, bvid)
    root, seen = old.parent, []

    def low_again(**kwargs):
        home = Path(kwargs["home"])
        seen.append(home)
        assert home.parent == root and home.name.startswith(".redownload-") and home.is_dir()
        assert old.read_bytes() == _OLD, "old source stays intact while replacement downloads"
        target = home / "source.mp4"
        target.write_bytes(b"LOW-REPLACEMENT" * 256)
        return DownloadResult(path=target, height=480, quality_requested=str(kwargs["quality"]))

    with pytest.raises(WBError) as caught:
        _r3_worker(service, tmp_path, low_again, dims)(_Ctx(), _r3_payload(bvid, "1080P"))
    assert caught.value.code == "QUALITY_DOWNGRADED"
    assert seen and old.read_bytes() == _OLD
    assert not list(root.glob(".redownload-*")) and not list(root.glob("source.tmp*"))


def test_redownload_cancel_uses_staging_and_preserves_old_source(service, tmp_path):
    bvid = "BV1R3StageCancel"
    old, dims = _seed_r3_source(service, tmp_path, bvid)
    root, seen = old.parent, []

    def cancel(**kwargs):
        home = Path(kwargs["home"])
        seen.append(home)
        assert home.parent == root and home.name.startswith(".redownload-")
        target = home / "source.mp4"
        target.write_bytes(b"UNFINISHED")
        assert old.read_bytes() == _OLD
        raise WBError("CANCELED", "cancelled during redownload")

    with pytest.raises(WBError) as caught:
        _r3_worker(service, tmp_path, cancel, dims)(_Ctx(), _r3_payload(bvid, "1080P"))
    assert caught.value.code == "CANCELED"
    assert seen and old.read_bytes() == _OLD and not list(root.glob(".redownload-*"))


def test_redownload_success_atomically_replaces_old_source_and_cleans_staging(service, tmp_path):
    bvid = "BV1R3StageSuccess"
    old, dims = _seed_r3_source(service, tmp_path, bvid)
    root, seen = old.parent, []
    dims[:] = [1920, 1080]

    def fresh(**kwargs):
        home = Path(kwargs["home"])
        seen.append(home)
        assert home.parent == root and home.name.startswith(".redownload-")
        target = home / "source.mp4"
        target.write_bytes(_NEW)
        assert old.read_bytes() == _OLD, "old source remains visible until finalize_source"
        return DownloadResult(path=target, height=1080, format_id="30080+30280", quality_requested=str(kwargs["quality"]))

    out = _r3_worker(service, tmp_path, fresh, dims)(_Ctx(), _r3_payload(bvid, "1080P"))
    assert out["reused"] is False and seen
    assert Path(out["path"]) == old and old.read_bytes() == _NEW
    assert not list(root.glob(".redownload-*")) and not list(root.glob("source.tmp*"))
