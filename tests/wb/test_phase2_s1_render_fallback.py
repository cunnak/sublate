"""S1-B3：exporter / proxy / merger 的软编兜底**透传**。

三件事必须分开钉：

1. **注入而不是字面量**：build_args(force_software=True) 必须换成**调用方注入**的软编。
   断言一律用非默认值（h264_mf）—— 只断言「降级后是 libx264」会让「加了形参但忘改赋值」
   这个 bug 照样全绿（默认值本来就是 libx264，行为与改之前逐字一样）。
2. **注入不许污染硬编通路**：force_software=False 时那个形参必须是惰性的，硬编照旧。
3. **纯 LGPL 构建上的合法性**：-crf / -preset 在 h264_mf / libopenh264 / mpeg4 上是
   **静默忽略**（exit=0、参数完全不生效）⇒ 断言只写在 argv 上，**不断言退出码**，
   退出码在这里什么也证明不了。h264_mf 的 -profile:v 是硬错误（实测 exit=-22），
   同样不许出现。

需要真实 LGPL 构建的那几条走**分级跳过**：build/accept/phase2_s1 整个不存在 ⇒ skip
（产物没下载，本机没条件）；目录在、但里面找不到 ffmpeg 可执行文件 ⇒ fail（产物残缺
必须红，静默跳过会让「端到端没跑过」伪装成「端到端通过」）。

**落盘位置只能取 build/accept/phase2_s1/ 下面**：内置 LGPL ffmpeg 的可执行文件带
Low 完整性标签，写 %TEMP%（Medium）会被拒成 Permission denied，而 build/ 整棵树
本身就是 Low 标签，子目录会被继承 —— 这不是产品缺陷，是这支二进制的强制策略。
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core import exporter, merger
from video_workbench.core import proxy as proxy_mod
from video_workbench.infra.resources import (
    SOFTWARE_BITRATE_KBPS,
    SOFTWARE_ENCODER,
    SOFTWARE_MPEG4_QP,
)

#: 验收产物目录（build/ 在 .gitignore 里，别人 clone 下来不会有）。
ACCEPT_DIR = Path(__file__).resolve().parents[2] / "build" / "accept" / "phase2_s1"

#: 纯 LGPL 构建里实测存在、且对 -crf / -preset 静默忽略的三个软编。
LGPL_SOFTWARE_ENCODERS = ("h264_mf", "libopenh264", "mpeg4")

#: 注入用的非默认软编：**故意不等于** SOFTWARE_ENCODER（libx264）。
INJECTED = "h264_mf"

#: 换行符：本文件不写反斜杠转义，统一走 chr(10)。
NL = chr(10)


def _encoder_of(args: list[str]) -> str:
    """取 -c:v 的值；没有就返回空串（拼错位置时让断言自己红，不要 IndexError）。"""
    return args[args.index("-c:v") + 1] if "-c:v" in args else ""


def _lgpl_bin_dir() -> Path:
    """定位内置 LGPL 构建的 bin 目录。分级跳过：缺产物不等于端到端没通过。

    **不许硬编码版本号**：解压出来的目录名带版本串，换一次构建就变。
    """
    if not ACCEPT_DIR.is_dir():
        pytest.skip(f"验收产物目录不存在，本机没下载 LGPL 构建：{ACCEPT_DIR}")
    found = sorted(ACCEPT_DIR.glob("**/bin/ffmpeg.exe")) or sorted(ACCEPT_DIR.glob("**/bin/ffmpeg"))
    if not found:
        pytest.fail(
            f"目录在、但里面找不到 ffmpeg 可执行文件：{ACCEPT_DIR} —— 产物残缺必须红，不许静默跳过"
        )
    return found[0].parent


def _lgpl_tools() -> tuple[Path, Path]:
    bin_dir = _lgpl_bin_dir()
    ffmpeg = bin_dir / ("ffmpeg.exe" if (bin_dir / "ffmpeg.exe").is_file() else "ffmpeg")
    ffprobe = bin_dir / ("ffprobe.exe" if (bin_dir / "ffprobe.exe").is_file() else "ffprobe")
    if not ffmpeg.is_file() or not ffprobe.is_file():
        pytest.fail(f"bin 目录里缺 ffmpeg/ffprobe：{bin_dir} —— 产物残缺必须红")
    return ffmpeg, ffprobe


def _work_dir() -> Path:
    """真实编码的落盘位置：必须在这棵树里（Low 标签可继承，见模块 docstring）。"""
    out = ACCEPT_DIR / "t4-render-fallback"
    out.mkdir(parents=True, exist_ok=True)
    return out


def _probe(ffprobe: Path, path: Path) -> dict:
    proc = subprocess.run(
        [
            str(ffprobe),
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-show_entries",
            "stream=codec_name",
            "-of",
            "json",
            str(path),
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    return json.loads(proc.stdout or "{}")


# ==================================================== 1. exporter：注入而非字面量


def test_the_export_downgrade_uses_the_injected_software_encoder() -> None:
    """force_software=True 时换成**注入的**软编，不是写死的 libx264。

    注入 h264_mf（不等于 SOFTWARE_ENCODER）后，命令行里不许再出现 libx264：
    纯 LGPL 构建上那条命令必失败（Unknown encoder）。
    """
    args = exporter.build_args(
        "ffmpeg",
        src="a.mp4",
        dest="b.mp4",
        start_ms=0,
        end_ms=1000,
        encoder="h264_nvenc",
        force_software=True,
        software_encoder=INJECTED,
    )

    assert _encoder_of(args) == INJECTED, f"降级没换成注入的 {INJECTED}：{args}"
    assert SOFTWARE_ENCODER not in args, (
        f"降级那条仍在用字面量 {SOFTWARE_ENCODER}：{args} —— 纯 LGPL 上必失败"
    )


def test_the_export_downgrade_carries_no_crf_or_preset_for_a_lgpl_encoder() -> None:
    """换成 LGPL 软编之后，导出档的 -crf / -preset 必须一起消失。

    这两个参数在这三个编码器上被**静默忽略**：命令行照跑、exit=0、文件合法，
    但画质参数完全没生效。只断退出码的检查永远看不见它。
    """
    args = exporter.build_args(
        "ffmpeg",
        src="a.mp4",
        dest="b.mp4",
        start_ms=0,
        end_ms=1000,
        force_software=True,
        software_encoder=INJECTED,
    )

    assert _encoder_of(args) == INJECTED, args
    assert "-crf" not in args, f"{INJECTED} 不认 -crf，拼上去等于假参数：{args}"
    assert "-preset" not in args, f"{INJECTED} 不认 -preset，拼上去等于假参数：{args}"
    assert f"{SOFTWARE_BITRATE_KBPS}k" in args, (
        f"{INJECTED} 是码率式编码器，必须带上导出档码率 {SOFTWARE_BITRATE_KBPS}k：{args}"
    )


def test_the_injected_software_encoder_is_inert_without_force_software() -> None:
    """force_software=False 时那个形参必须是惰性的，硬编照旧。

    少了这条，「把 encoder = software_encoder 写在了 if 外面」这种改动会让
    每一次正常导出都悄悄变成软编 —— 而上面那条注入用例照样绿。
    """
    args = exporter.build_args(
        "ffmpeg",
        src="a.mp4",
        dest="b.mp4",
        start_ms=0,
        end_ms=1000,
        encoder="h264_nvenc",
        software_encoder=INJECTED,
    )

    assert _encoder_of(args) == "h264_nvenc", f"没开降级却换了编码器：{args}"
    assert INJECTED not in args, f"注入值漏进了硬编通路：{args}"


def test_the_export_default_still_downgrades_to_software_encoder_when_nobody_injects() -> None:
    """不传 software_encoder 的旧调用点行为逐字不变（默认值仍是 libx264）。

    这是**兼容性**那一半：默认值等于 SOFTWARE_ENCODER，所以没改的调用点不受影响。
    """
    args = exporter.build_args(
        "ffmpeg",
        src="a.mp4",
        dest="b.mp4",
        start_ms=0,
        end_ms=1000,
        encoder="h264_nvenc",
        force_software=True,
    )

    assert _encoder_of(args) == SOFTWARE_ENCODER, args


def test_the_export_queue_downgrade_flag_does_not_pin_an_encoder_name() -> None:
    """「一键降级软编」只打标记，**不**在条目上存编码器名。

    队列里存名字等于在纯 LGPL 构建上写死一条必失败的命令；真正取名字的是执行侧
    （build_args(..., software_encoder=探测结果)）。所以对外视图里只有布尔标记。
    """
    queue = exporter.ExportQueue()
    row = queue.add(
        project_id="pj",
        title="one",
        output_path="C:/out/one.mp4",
        status="failed",
        error_code="HWENC_OOM",
        error_message="boom",
    )

    assert queue.retry_software(str(row["id"])) == 1
    item = queue.items()[-1]
    assert item["force_software"] is True
    assert item["encoder"] == "", f"队列条目不该带上编码器名：{item['encoder']!r}"


# ======================================================== 2. proxy：降级目标注入


def test_the_proxy_fallback_keeps_the_proxy_bitrate_not_the_export_one(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """降级那次不仅要换编码器，还必须仍是**代理档**码率。

    gates 的 G-8 只钉了「降级命令带上了注入的编码器」，没钉码率：把它接成
    encoder_video_args(name) 的默认（8000k）会让代理档静默涨到导出档，
    而「带上了 h264_mf」这句断言照样绿。
    """
    from video_workbench.core import ffmpeg_errors as ffmpeg_errors_mod

    class _Diag:
        code = "HWENC_FAILED"
        human_reason = "stub：硬编失败"
        can_retry_software = True
        tail_lines: list[str] = []

    monkeypatch.setattr(ffmpeg_errors_mod, "diagnose_error", lambda exc, encoder=None: _Diag())

    seen: list[list[str]] = []

    def fake_run(args, **_kwargs):
        seen.append([str(token) for token in args])
        if len(seen) == 1:
            raise WBError("PROCESS_FAILED", "ffmpeg exit 1", "hardware encoder exploded")

    proxy_mod.run_proxy(
        run=fake_run,
        source=tmp_path / "src.mp4",
        dest=tmp_path / "out.mp4",
        ffmpeg_bin="ffmpeg",
        encoder="h264_nvenc",
        software_encoder=INJECTED,
    )

    assert len(seen) == 2, f"应当跑两次（硬编 + 降级），实际 {len(seen)} 次：{seen}"
    fallback = seen[-1]
    assert _encoder_of(fallback) == INJECTED, f"降级没换成注入的编码器：{fallback}"
    assert f"{proxy_mod.PROXY_BITRATE_KBPS}k" in fallback, (
        f"降级那次丢了代理档码率 {proxy_mod.PROXY_BITRATE_KBPS}k：{fallback}"
    )
    assert f"{SOFTWARE_BITRATE_KBPS}k" not in fallback, (
        f"降级那次用了导出档码率 {SOFTWARE_BITRATE_KBPS}k：{fallback} —— 代理只服务预览"
    )


def test_a_successful_proxy_run_never_touches_the_injected_fallback(tmp_path: Path) -> None:
    """没失败就不许降级：注入值一次都不该出现在命令行里。"""
    source = tmp_path / "src.mkv"
    source.write_bytes(b"original")
    dest = tmp_path / "cache" / "out.mp4"
    seen: list[list[str]] = []

    def fake_run(args, **_kwargs):
        seen.append([str(token) for token in args])
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(b"proxy")
        return ""

    result = proxy_mod.run_proxy(
        run=fake_run,
        source=source,
        dest=dest,
        ffmpeg_bin="ffmpeg",
        encoder="h264_nvenc",
        software_encoder=INJECTED,
    )

    assert result["fallback"] is False, result
    assert result["encoder"] == "h264_nvenc", result
    assert len(seen) == 1, seen
    assert INJECTED not in seen[0], f"没失败却用了兜底编码器：{seen[0]}"


# ===================================================== 3. merger：纯 LGPL 上的合法 argv


def _segment_argv(encoder: str) -> list[str]:
    plan = merger.precise_plan(
        [{"has_audio": True, "duration_ms": 1000}, {"has_audio": True, "duration_ms": 1000}],
        width=640,
        height=360,
        fps=30,
    )
    return merger.segment_normalize_command(
        "ffmpeg", source="a.mp4", dest="seg_0001.ts", plan=plan, encoder=encoder
    )


@pytest.mark.parametrize("encoder", LGPL_SOFTWARE_ENCODERS)
def test_the_merge_segment_command_is_legal_on_a_pure_lgpl_build(encoder: str) -> None:
    """逐段规范化在三个 LGPL 软编上都不许带 -crf / -preset / 非法参数。"""
    args = _segment_argv(encoder)

    assert _encoder_of(args) == encoder, args
    assert "-crf" not in args, f"{encoder} 不认 -crf（静默忽略），拼上去等于假参数：{args}"
    assert "-preset" not in args, f"{encoder} 不认 -preset（静默忽略），拼上去等于假参数：{args}"
    assert "-pix_fmt" in args and args[args.index("-pix_fmt") + 1] == "yuv420p", (
        f"ts 分段必须显式 yuv420p：{args}"
    )


def test_the_h264_mf_merge_segment_uses_a_bitrate_and_never_profile() -> None:
    """h264_mf 的合法参数是 -b:v + -rate_control；-profile:v 实测 exit=-22。"""
    args = _segment_argv("h264_mf")

    assert args[args.index("-b:v") + 1] == f"{SOFTWARE_BITRATE_KBPS}k", args
    assert args[args.index("-rate_control") + 1] == "pc_vbr", args
    assert "-profile:v" not in args, f"h264_mf 不接受 -profile:v（实测 exit=-22）：{args}"


def test_the_libopenh264_merge_segment_keeps_its_legal_profile() -> None:
    """libopenh264 认 -profile:v，但不认 baseline；这里只许 main。"""
    args = _segment_argv("libopenh264")

    assert args[args.index("-profile:v") + 1] == "main", args
    assert "-crf" not in args and "-preset" not in args, args


def test_the_mpeg4_merge_segment_uses_the_shared_qp() -> None:
    """mpeg4 是质量式：-q:v 必须是 SOFTWARE_MPEG4_QP，且不许带 -b:v。"""
    args = _segment_argv("mpeg4")

    assert args[args.index("-q:v") + 1] == str(SOFTWARE_MPEG4_QP), args
    assert "-b:v" not in args, args


def test_the_merge_concat_step_is_a_pure_stream_copy() -> None:
    """拼接那一步只许 -c copy：一旦在那里重编码，软编参数又得再对一遍。"""
    args = merger.concat_ts_command("ffmpeg", listing="segments.txt", dest="out.mp4")

    assert "-c" in args and args[args.index("-c") + 1] == "copy", args
    assert "-c:v" not in args, f"拼接不该指定视频编码器：{args}"
    assert "-crf" not in args and "-preset" not in args, args


# ============================================ 4. 真 LGPL ffmpeg：端到端跑一遍


@pytest.fixture(scope="module")
def lgpl_tools() -> tuple[Path, Path]:
    return _lgpl_tools()


@pytest.fixture(scope="module")
def lgpl_source() -> Path:
    src = ACCEPT_DIR / "media" / "src_av.mp4"
    if not src.is_file():
        pytest.skip(f"验收素材不存在，本机没有真实短片：{src}")
    return src


def test_a_real_lgpl_concat_produces_a_playable_file(
    lgpl_tools: tuple[Path, Path], lgpl_source: Path
) -> None:
    """逐段规范化 → -c copy 拼接，在真 LGPL 构建上跑通并读回时长。

    这条钉的是「参数形状全对但 -c copy 在 ts 上不成立」这一类：只有真跑一遍才知道。
    """
    ffmpeg, ffprobe = lgpl_tools
    work = _work_dir()
    plan = merger.precise_plan(
        [{"has_audio": True, "duration_ms": 1000}, {"has_audio": True, "duration_ms": 1000}],
        width=640,
        height=360,
        fps=30,
    )

    segments: list[Path] = []
    for index in (1, 2):
        dest = work / f"e2e_seg_{index:04d}.ts"
        if dest.exists():
            dest.unlink()
        args = merger.segment_normalize_command(
            str(ffmpeg),
            source=str(lgpl_source),
            dest=str(dest),
            plan=plan,
            encoder=INJECTED,
            has_audio=True,
        )
        proc = subprocess.run(args, capture_output=True)
        assert proc.returncode == 0, (
            f"分段 {index} 失败 exit={proc.returncode}："
            f"{proc.stderr.decode('utf-8', 'replace')[-600:]}"
        )
        assert dest.is_file() and dest.stat().st_size > 0
        segments.append(dest)

    listing = work / "e2e_segments.txt"
    listing.write_text(
        "".join(f"file '{path.as_posix()}'{NL}" for path in segments), encoding="utf-8"
    )
    out = work / "e2e_concat.mp4"
    if out.exists():
        out.unlink()
    proc = subprocess.run(
        merger.concat_ts_command(str(ffmpeg), listing=str(listing), dest=str(out)),
        capture_output=True,
    )
    assert proc.returncode == 0, (
        f"拼接失败 exit={proc.returncode}：{proc.stderr.decode('utf-8', 'replace')[-600:]}"
    )

    payload = _probe(ffprobe, out)
    codecs = [stream.get("codec_name") for stream in payload.get("streams", [])]
    duration = float((payload.get("format") or {}).get("duration") or 0)
    assert "h264" in codecs, f"拼接产物里没有 h264 视频流：{codecs}"
    assert "aac" in codecs, f"拼接产物里没有 aac 音频流：{codecs}"
    assert duration > 1.5, f"拼接产物时长异常：{duration}s"


def test_a_real_lgpl_subtitle_burn_works_with_a_soft_encoder(
    lgpl_tools: tuple[Path, Path], lgpl_source: Path
) -> None:
    """硬烧字幕 + 软编在真 LGPL 构建上跑通（ass 与 srt 各一次）。

    Windows 上 ass/subtitles 滤镜对路径很挑，这条是唯一能抓到「命令拼得对、
    滤镜起不来」的手段。

    实测口径（本机现跑，同一份 LGPL 构建 / 同一段素材 / 同一条 `h264_mf`）：

    - `ass=C:/…/zh_test.ass`（冒号不转义）→ rc=-22，逐字
      `Error applying option 'original_size' to filter 'ass': Invalid argument`；
    - `ass='C\\:/…/zh_test.ass'`（`filter_path` 的转义结果，**仍是绝对路径**）→ rc=0，189329 B；
    - 相对路径 + `cwd` 指向媒体目录 → rc=0，同样 189329 B。

    所以「Windows 上必须改成相对路径 + cwd」这条不成立：`filter_path` 已经
    把绝对路径处理干净了，两条路等价。这里继续走绝对路径，是因为
    `build_args` 拿到的是任意位置的绝对字幕路径，不能要求调用方先 chdir。
    """
    ffmpeg, _ffprobe = lgpl_tools
    work = _work_dir()
    burned: list[Path] = []
    for name in ("zh_test.ass", "zh_test.srt"):
        subtitle = ACCEPT_DIR / "media" / name
        if not subtitle.is_file():
            pytest.skip(f"验收字幕不存在：{subtitle}")
        dest = work / f"e2e_burn_{subtitle.suffix.lstrip('.')}.mp4"
        if dest.exists():
            dest.unlink()
        args = exporter.build_args(
            str(ffmpeg),
            src=str(lgpl_source),
            dest=str(dest),
            start_ms=0,
            end_ms=1000,
            mode="precise",
            subtitle=str(subtitle),
            subtitle_mode="hard",
            encoder=INJECTED,
        )
        filtergraph = args[args.index("-vf") + 1]
        assert filtergraph.startswith("ass=" if subtitle.suffix == ".ass" else "subtitles="), (
            f"{name} 选错了烧录滤镜：{filtergraph}"
        )
        assert "\\:" in filtergraph, (
            f"{name} 的滤镜路径没有转义冒号，Windows 上会炸在 original_size：{filtergraph}"
        )
        proc = subprocess.run(args, capture_output=True)
        assert proc.returncode == 0, (
            f"{name} 硬烧失败 exit={proc.returncode}："
            f"{proc.stderr.decode('utf-8', 'replace')[-600:]}"
        )
        assert dest.is_file() and dest.stat().st_size > 0
        burned.append(dest)

    assert len(burned) == 2, burned


def test_a_real_lgpl_proxy_falls_back_to_the_injected_encoder(
    lgpl_tools: tuple[Path, Path], lgpl_source: Path
) -> None:
    """硬编失败 → 注入的软编**真编出一份代理**，在纯 LGPL 构建上。

    降级目标若还是字面量 libx264，这条会在第二次调用上再炸一次 Unknown encoder，
    错误全指向 libx264 —— 那正是用户看到的现场。
    """
    ffmpeg, ffprobe = lgpl_tools
    work = _work_dir()
    dest = work / f"e2e_proxy_{INJECTED}.mp4"
    if dest.exists():
        dest.unlink()

    calls: list[list[str]] = []

    def run(args, **_kwargs):
        calls.append([str(token) for token in args])
        if len(calls) == 1:
            raise WBError(
                "PROCESS_FAILED", "ffmpeg exit 1", "CUDA_ERROR_OUT_OF_MEMORY: out of memory"
            )
        proc = subprocess.run(
            args, capture_output=True, text=True, encoding="utf-8", errors="replace"
        )
        if proc.returncode != 0:
            raise WBError("PROCESS_FAILED", f"ffmpeg exit {proc.returncode}", proc.stderr[-600:])
        return ""

    result = proxy_mod.run_proxy(
        run=run,
        source=lgpl_source,
        dest=dest,
        ffmpeg_bin=str(ffmpeg),
        encoder="h264_nvenc",
        software_encoder=INJECTED,
    )

    assert result["fallback"] is True, result
    assert result["encoder"] == INJECTED, result
    assert len(calls) == 2, calls
    assert dest.is_file() and dest.stat().st_size > 0, f"降级没有产出代理：{dest}"
    payload = _probe(ffprobe, dest)
    codecs = [stream.get("codec_name") for stream in payload.get("streams", [])]
    assert "h264" in codecs, f"降级产物里没有 h264 视频流：{codecs}"


def test_a_real_lgpl_merge_precise_runs_on_the_software_chain(
    lgpl_tools: tuple[Path, Path], lgpl_source: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """WB_DISABLE_HWENC=1 + 纯 LGPL 构建：merge_precise 全通，且日志里的编码器不是 libx264。

    这条钉的是**整条合并链**（逐段规范化 → concat -c copy）在真 LGPL 构建上成立，
    而不是只有命令拼装对。日志那句是唯一的编码器证据：纯 LGPL 构建里 libx264
    根本不存在，一旦回退目标写错，这里会逐字出现 libx264。
    """
    from video_workbench.infra.ffmpeg import FFmpeg

    ffmpeg, ffprobe = lgpl_tools
    monkeypatch.setenv("WB_BUNDLED_FFMPEG_DIR", str(ffmpeg.parent))
    monkeypatch.setenv("WB_DISABLE_HWENC", "1")

    work = _work_dir()
    dest = work / "e2e_merge_precise.mp4"
    if dest.exists():
        dest.unlink()
    plan = merger.precise_plan(
        [{"has_audio": True, "duration_ms": 1000}, {"has_audio": True, "duration_ms": 1000}],
        width=640,
        height=360,
        fps=30,
    )
    logs: list[str] = []
    engine = FFmpeg(prefer_dir=str(ffmpeg.parent))
    produced = engine.merge_precise(
        inputs=[lgpl_source, lgpl_source],
        dest=dest,
        plan=plan,
        expected_ms=2000,
        on_log=logs.append,
    )

    assert Path(produced).is_file() and Path(produced).stat().st_size > 0
    encoder_line = next((line for line in logs if "编码器：" in line), "")
    assert encoder_line, f"没有拿到编码器日志，无法证明走了哪条链：{logs}"
    assert SOFTWARE_ENCODER not in encoder_line, (
        f"纯 LGPL 构建上仍选了 {SOFTWARE_ENCODER}：{encoder_line}"
    )
    assert any(name in encoder_line for name in LGPL_SOFTWARE_ENCODERS), (
        f"日志里的编码器不是任何 LGPL 软编：{encoder_line}"
    )

    payload = _probe(ffprobe, Path(produced))
    codecs = [stream.get("codec_name") for stream in payload.get("streams", [])]
    assert "h264" in codecs, f"合并产物里没有 h264 视频流：{codecs}"
    assert "aac" in codecs, f"合并产物里没有 aac 音频流：{codecs}"
