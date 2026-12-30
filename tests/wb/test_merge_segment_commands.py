# -*- coding: utf-8 -*-
"""P4-03 逐段规范化 + TS 无损拼接：命令构造这一层的纯函数断言。

这里只拼 argv、不起进程，所以断言全落在 list 内容上；真 ffmpeg 拼出来的
成片能不能播，在 `scripts/accept_p4_precise.py` 里验。
"""

from __future__ import annotations

import sys
from pathlib import Path

PROJ = Path(__file__).resolve().parents[2]
if str(PROJ) not in sys.path:
    sys.path.insert(0, str(PROJ))

import pytest  # noqa: E402

from video_workbench.app.errors import WBError  # noqa: E402
from video_workbench.core import merger  # noqa: E402


def make_plan(*, width: int = 1280, height: int = 720, fps: float = 30.0) -> dict:
    """用 `precise_plan` 自己造计划，免得测试手写一份会漂的形状。"""
    return merger.precise_plan(
        [
            {"has_audio": True, "duration_ms": 4000},
            {"has_audio": True, "duration_ms": 4000},
        ],
        width=width,
        height=height,
        fps=fps,
    )


def build(
    *,
    encoder: str = merger.SOFTWARE_ENCODER,
    has_audio: bool = True,
    duration_ms: int = 0,
    dest: str = "seg_0001.ts",
    plan: dict | None = None,
) -> list[str]:
    """一条单段规范化命令。"""
    return merger.segment_normalize_command(
        "ffmpeg",
        source="src.mp4",
        dest=dest,
        plan=make_plan() if plan is None else plan,
        encoder=encoder,
        has_audio=has_audio,
        duration_ms=duration_ms,
    )


def positions(args: list[str], flag: str) -> list[int]:
    """`flag` 在 argv 里出现的全部下标，用来数次数与定位第 n 处。"""
    return [i for i, token in enumerate(args) if token == flag]


# ------------------------------------------------------------ 单输入：不再随段数线性膨胀


def test_a_segment_command_opens_exactly_one_real_input():
    """每段只开一路输入；退回多输入写法会让解码线程数随段数线性涨，88 段能把机器顶到硬重启。"""
    args = build()
    assert len(positions(args, "-i")) == 1
    assert args[args.index("-i") + 1] == "src.mp4"


def test_only_the_missing_audio_case_adds_a_second_input():
    """缺音轨时补的那路 lavfi 静音是第二处 `-i`；把它当成第二段素材就会误判成旧的多输入实现。"""
    args = build(has_audio=False, duration_ms=5000)
    first, second = positions(args, "-i")
    assert args[first + 1] == "src.mp4"
    assert args[second - 2 : second + 1] == ["-f", "lavfi", "-i"]
    assert "-t" not in args[second - 2 : second + 1]
    assert args[second + 1].startswith("anullsrc=")


def test_one_hundred_and_twenty_segments_stay_far_below_the_command_line_limit():
    """120 段时每条命令仍远低于 Windows 32767 字符上限；旧写法在这里直接 WinError 206。"""
    cmds = [build(dest=merger.segment_ts_name(i)) for i in range(1, 121)]
    assert len(cmds) == 120
    assert max(len(c) for c in cmds) < 4000


# ------------------------------------------------------------ 编码器分支


def test_the_nvenc_branch_pins_the_quality_flags():
    """NVENC 的参数集写错会静默退化成 CBR 或落到驱动默认画质，成片码率会飘。"""
    args = build(encoder="h264_nvenc")
    assert args[args.index("-c:v") + 1] == "h264_nvenc"
    assert args[args.index("-preset") + 1] == "p4"
    assert args[args.index("-rc") + 1] == "vbr"
    assert args[args.index("-cq") + 1] == str(merger.NVENC_CQ)
    assert args[args.index("-b:v") + 1] == "0"
    assert args[args.index("-profile:v") + 1] == "high"
    assert args[args.index("-pix_fmt") + 1] == "yuv420p"
    # 硬编只限解码那一路，编码侧不许出现 -threads
    assert len(positions(args, "-threads")) == 1
    assert args[args.index("-threads") + 1] == str(merger.DECODE_THREADS_HARDWARE)


def test_the_amf_branch_pins_the_quality_flags():
    """AMF 走 cqp 且 i/p 两帧同一个 QP；写成别的 rc 模式会让画质随码率抖动。"""
    args = build(encoder="h264_amf")
    assert args[args.index("-c:v") + 1] == "h264_amf"
    assert args[args.index("-quality") + 1] == "balanced"
    assert args[args.index("-rc") + 1] == "cqp"
    assert args[args.index("-qp_i") + 1] == str(merger.AMF_QP)
    assert args[args.index("-qp_p") + 1] == str(merger.AMF_QP)
    assert args[args.index("-profile:v") + 1] == "high"
    assert args[args.index("-pix_fmt") + 1] == "yuv420p"
    assert len(positions(args, "-threads")) == 1
    assert args[args.index("-threads") + 1] == str(merger.DECODE_THREADS_HARDWARE)


def test_the_qsv_branch_pins_the_quality_flags():
    """QSV 的码控是 global_quality，不是 crf 也不是 cq；写错就会被 QSV 忽略而落到默认值。"""
    args = build(encoder="h264_qsv")
    assert args[args.index("-c:v") + 1] == "h264_qsv"
    assert args[args.index("-preset") + 1] == "medium"
    assert args[args.index("-global_quality") + 1] == str(merger.QSV_QUALITY)
    assert args[args.index("-profile:v") + 1] == "high"
    assert args[args.index("-pix_fmt") + 1] == "yuv420p"
    assert len(positions(args, "-threads")) == 1
    assert args[args.index("-threads") + 1] == str(merger.DECODE_THREADS_HARDWARE)


def test_the_software_branch_limits_both_decode_and_encode_threads():
    """CPU 兜底时解码与编码都要显式限线程；以前不传 -threads，x264 按 2×核数开线程吃满全部核心。"""
    args = build(encoder="libx264")
    assert args[args.index("-c:v") + 1] == "libx264"
    assert args[args.index("-crf") + 1] == str(merger.PRECISE_CRF)
    assert args[args.index("-preset") + 1] == merger.PRECISE_PRESET
    assert args[args.index("-profile:v") + 1] == "high"
    assert args[args.index("-pix_fmt") + 1] == "yuv420p"
    thread_slots = positions(args, "-threads")
    assert len(thread_slots) == 2
    assert [args[i + 1] for i in thread_slots] == [str(merger.cpu_threads())] * 2


@pytest.mark.parametrize(
    ("cores", "expected"), [(16, 4), (12, 4), (6, 2), (4, 2), (1, 2)]
)
def test_cpu_threads_is_capped_at_four_and_floored_at_two(monkeypatch, cores, expected):
    """线程数是 min(4, max(2, 核数//3))：没有上限会吃满全核，没有下限会在小机器上退化成单线程。"""
    monkeypatch.setattr(merger.os, "cpu_count", lambda: cores)
    assert merger.cpu_threads() == expected


# ------------------------------------------------------------ 缺音轨与音画对齐


def test_a_segment_without_audio_gets_a_silent_filler_bounded_by_shortest():
    """没有音轨时补无限 lavfi 静音，由输出端 -shortest 随视频收口，输入侧不写 -t。"""
    plan = make_plan()
    args = build(has_audio=False, duration_ms=5000, plan=plan)
    filler = [t for t in args if t.startswith("anullsrc=")]
    assert filler == [f"anullsrc=r={plan['sample_rate']}:cl={plan['layout']}"]
    assert "-t" not in args
    video_map, audio_map = positions(args, "-map")
    assert args[video_map + 1] == "0:v:0"
    assert args[audio_map + 1] == "1:a:0"
    assert "-shortest" in args
    assert "aresample" in args[args.index("-af") + 1]


def test_a_segment_with_audio_takes_its_own_track_and_no_filler():
    """有音轨时不许多出静音输入或 -shortest，否则会把真音轨按视频长度截掉。"""
    args = build(has_audio=True)
    assert not [t for t in args if t.startswith("anullsrc=")]
    assert "-shortest" not in args
    video_map, audio_map = positions(args, "-map")
    assert args[video_map + 1] == "0:v:0"
    assert args[audio_map + 1] == "0:a:0"


def test_the_video_filter_zeroes_the_start_timestamp():
    """视频滤镜必须带 setpts=PTS-STARTPTS：源片段起始 PTS 不一定是 0，不归零拼接后会出现空洞。"""
    args = build()
    assert "setpts=PTS-STARTPTS" in args[args.index("-vf") + 1]


def test_the_audio_filter_zeroes_the_start_timestamp_and_eats_a_nonzero_origin():
    """音频滤镜必须 async=1:first_pts=0 加 asetpts：少了它整条音轨会往前顶一段。"""
    args = build()
    audio_filter = args[args.index("-af") + 1]
    assert "asetpts=PTS-STARTPTS" in audio_filter
    assert "async=1" in audio_filter
    assert "first_pts=0" in audio_filter


# ------------------------------------------------------------ 中间件容器与进度


def test_the_intermediate_is_mpeg_ts_so_the_concat_stays_legal():
    """中间件必须是 MPEG-TS：mp4 的 avcC 带每段各自的 SPS/PPS，字节拼接会花屏；TS 把参数集内联在码流里。"""
    args = build(dest="seg_0007.ts")
    assert args[args.index("-f") + 1] == "mpegts"
    assert args[args.index("-muxdelay") + 1] == "0"
    assert args[args.index("-muxpreload") + 1] == "0"
    assert args[-1] == "seg_0007.ts"


def test_progress_lands_on_stdout_right_before_the_output_path():
    """进度必须走 pipe:1 且紧挨着输出路径；位置错了会被 ffmpeg 当成输出文件名解析而直接报错。"""
    args = build(dest="seg_0001.ts")
    assert args[-4:] == ["-progress", "pipe:1", "-nostats", "seg_0001.ts"]


# ------------------------------------------------------------ 拼接命令


def test_the_concat_command_is_a_pure_stream_copy():
    """拼接只许 -c copy；任何重编码都会让中间件白做一遍，画质和耗时双输。"""
    args = merger.concat_ts_command("ffmpeg", listing="list.txt", dest="out.mp4")
    assert args[args.index("-f") + 1] == "concat"
    assert args[args.index("-safe") + 1] == "0"
    assert args[args.index("-c") + 1] == "copy"
    assert args[args.index("-bsf:a") + 1] == "aac_adtstoasc"
    assert args[args.index("-movflags") + 1] == "+faststart"
    assert args[args.index("-i") + 1] == "list.txt"
    assert args[-4:] == ["-progress", "pipe:1", "-nostats", "out.mp4"]


def test_the_concat_command_carries_no_encoding_parameter():
    """拼接命令里出现 -c:v/-crf/-preset 就等于又编码一遍，这条把重编码整类拦掉。"""
    args = merger.concat_ts_command("ffmpeg", listing="list.txt", dest="out.mp4")
    for flag in ("-c:v", "-crf", "-preset", "-vf", "-threads"):
        assert flag not in args


# ------------------------------------------------------------ 超时与命名


@pytest.mark.parametrize(
    ("seconds", "explicit", "expected"),
    [(3.0, None, 300.0), (120.0, None, 960.0), (120.0, 42.0, 42.0)],
)
def test_segment_timeout_is_the_larger_of_eight_times_and_five_minutes(
    seconds, explicit, expected
):
    """单段超时是 max(300, 段时长×8) 且用户显式值优先；写死一条共用超时会误杀长视频。"""
    assert merger.segment_timeout(seconds, explicit) == expected


@pytest.mark.parametrize(
    ("index", "expected"),
    [(1, "seg_0001.ts"), (7, "seg_0007.ts"), (1234, "seg_1234.ts")],
)
def test_intermediate_names_sort_in_concat_order(index, expected):
    """中间件名必须四位补零；不补零会让 ls 顺序与拼接顺序不一致，成片段落乱序。"""
    assert merger.segment_ts_name(index) == expected


def test_even_dimensions_are_floored_not_rounded_up():
    """yuv420p 要求偶数宽高，取整方向必须往下；往上会多出像素并改变画幅比例。"""
    assert merger._even(1081) == 1080
    assert merger._even(1080) == 1080
    assert merger._even(1) == 2


# ------------------------------------------------------------ concat 清单时长


def test_the_concat_list_declares_each_segment_duration_in_seconds():
    """每段后面必须跟一行 `duration <秒>`。

    这不是装饰：concat demuxer 缺这一行时，输出容器的 r_frame_rate 会算成怪值
    （实测 12 段 20fps 素材拼出来是 240/1）。去掉这一行，成片元数据就退回错的形状。
    """
    text = merger.concat_list_text(["a.ts", "b.ts"], durations_ms=[3000, 3026])
    assert text.splitlines() == [
        "file 'a.ts'",
        "duration 3.000000",
        "file 'b.ts'",
        "duration 3.026000",
    ]


def test_the_concat_list_without_durations_is_byte_identical_to_the_old_shape():
    """不给时长时输出必须与老版逐字节一致：快速拼接那条路不重编码，不需要这段修补。"""
    plain = merger.concat_list_text(["a.mp4", "b.mp4"])
    assert plain == "file 'a.mp4'\nfile 'b.mp4'\n"
    # 空 list 也不能多吐出一行 `duration`
    assert merger.concat_list_text(["a.mp4", "b.mp4"], []) == plain


def test_a_duration_count_mismatch_is_rejected_instead_of_padded():
    """条数对不上必须报错，不许补 0 或截断——声明值会被写进时间轴，猜错比没有更糟。"""
    with pytest.raises(WBError):
        merger.concat_list_text(["a.ts", "b.ts"], durations_ms=[3000])


def test_a_zero_duration_stays_zero_instead_of_being_dropped():
    """真的探测不到时长时写 0 是可接受的（调用方自己决定要不要传），但不要静默改成别的值。"""
    text = merger.concat_list_text(["a.ts"], durations_ms=[0])
    assert text.splitlines() == ["file 'a.ts'", "duration 0.000000"]


def test_merge_precise_writes_normalized_ts_durations_not_source_header_durations(
    tmp_path, monkeypatch
):
    """精确合并的 segments.txt 必须写规范化 `.ts` 的现测时长，而不是源 FLV 的截断头时长。"""
    from video_workbench.infra import ffmpeg as ffmpeg_mod

    src_a = tmp_path / "a.flv"
    src_b = tmp_path / "b.flv"
    src_a.write_bytes(b"flv-a")
    src_b.write_bytes(b"flv-b")
    dest = tmp_path / "out.mp4"
    work = tmp_path / "work"

    engine = ffmpeg_mod.FFmpeg()
    monkeypatch.setattr(engine, "require", lambda: ("ffmpeg", "ffprobe"))

    def fake_probe(path):
        p = Path(path)
        # 源 FLV 头被整秒截断为 5000ms，规范化后的 .ts 实际为 5653ms
        dur = 5653 if p.suffix == ".ts" else 5000
        return ffmpeg_mod.MediaInfo(
            duration_ms=dur,
            width=1920,
            height=1080,
            fps=30.0,
            vcodec="h264",
            acodec="aac",
            has_video=True,
            has_audio=True,
            bytes=1024,
            pix_fmt="yuv420p",
            sample_rate=48000,
            channels=2,
        )

    monkeypatch.setattr(engine, "probe", fake_probe)

    class _FakeProc:
        def __init__(self, out_file: Path) -> None:
            out_file.parent.mkdir(parents=True, exist_ok=True)
            out_file.write_bytes(b"ts-bytes")
            self.stdout = iter(["progress=end\n"])
            self.stderr = iter([])
            self.returncode = 0
            self.pid = 1

        def wait(self, timeout=None):
            return 0

    monkeypatch.setattr(
        ffmpeg_mod.subprocess, "Popen", lambda args, **kw: _FakeProc(Path(args[-1]))
    )

    captured_listings: list[str] = []

    def fake_run(args, **kw):
        input_path = Path(args[args.index("-i") + 1])
        if input_path.suffix == ".txt":
            captured_listings.append(input_path.read_text(encoding="utf-8"))
        out = Path(args[-1])
        out.write_bytes(b"mp4-bytes")
        return ""

    monkeypatch.setattr(engine, "run", fake_run)

    plan = {"width": 1920, "height": 1080, "fps": 30.0, "sample_rate": 48000, "layout": "stereo"}
    engine.merge_precise(
        inputs=[src_a, src_b],
        dest=dest,
        plan=plan,
        tmp_dir=work,
        encoder="libx264",
    )

    assert len(captured_listings) == 1
    assert "duration 5.653000" in captured_listings[0]
    assert "duration 5.000000" not in captured_listings[0]


def test_merge_precise_omits_duration_lines_when_ts_probe_returns_zero(tmp_path, monkeypatch):
    """任一段 `.ts` 探测不出有效时长时，整份清单必须省略 `duration` 行，不能写 0 压塌后续段。"""
    from video_workbench.infra import ffmpeg as ffmpeg_mod

    src_a = tmp_path / "a.flv"
    src_b = tmp_path / "b.flv"
    src_a.write_bytes(b"flv-a")
    src_b.write_bytes(b"flv-b")
    dest = tmp_path / "out.mp4"
    work = tmp_path / "work"

    engine = ffmpeg_mod.FFmpeg()
    monkeypatch.setattr(engine, "require", lambda: ("ffmpeg", "ffprobe"))

    def fake_probe(path):
        p = Path(path)
        dur = 0 if p.name == "seg_0002.ts" else 5653
        return ffmpeg_mod.MediaInfo(
            duration_ms=dur,
            width=1920,
            height=1080,
            fps=30.0,
            vcodec="h264",
            acodec="aac",
            has_video=True,
            has_audio=True,
            bytes=1024,
            pix_fmt="yuv420p",
            sample_rate=48000,
            channels=2,
        )

    monkeypatch.setattr(engine, "probe", fake_probe)

    class _FakeProc:
        def __init__(self, out_file: Path) -> None:
            out_file.parent.mkdir(parents=True, exist_ok=True)
            out_file.write_bytes(b"ts-bytes")
            self.stdout = iter(["progress=end\n"])
            self.stderr = iter([])
            self.returncode = 0
            self.pid = 1

        def wait(self, timeout=None):
            return 0

    monkeypatch.setattr(
        ffmpeg_mod.subprocess, "Popen", lambda args, **kw: _FakeProc(Path(args[-1]))
    )

    captured_listings: list[str] = []

    def fake_run(args, **kw):
        input_path = Path(args[args.index("-i") + 1])
        if input_path.suffix == ".txt":
            captured_listings.append(input_path.read_text(encoding="utf-8"))
        out = Path(args[-1])
        out.write_bytes(b"mp4-bytes")
        return ""

    monkeypatch.setattr(engine, "run", fake_run)

    plan = {"width": 1920, "height": 1080, "fps": 30.0, "sample_rate": 48000, "layout": "stereo"}
    engine.merge_precise(
        inputs=[src_a, src_b],
        dest=dest,
        plan=plan,
        tmp_dir=work,
        encoder="libx264",
    )

    assert len(captured_listings) == 1
    assert "duration " not in captured_listings[0]
