"""S1 交付门 G-7 / G-8 / G-9：代理档码率、降级目标注入、真实导出码率。

三条门各钉一个「验收全绿但用户会踩」的缺陷，共同点是**退出码证明不了任何事**：

- G-7 代理档用了导出档码率。缺陷命令行里**根本不出现 libx264**，所以任何
  "grep 命令行没有 libx264" 式的检查都会放它过去；必须显式断言 8000k not in args。
- G-8 失败路径的降级目标是字面量 SOFTWARE_ENCODER。纯 LGPL 构建上
  SOFTWARE_ENCODER == "libx264" 而该编码器不存在 ⇒ 硬编失败后的"改用 CPU
  软解重跑"会再炸一次，错误全指向 libx264。门必须**注入一个 != SOFTWARE_ENCODER
  的值**再断言降级那次真的带上了它；只断言"降级后是 libx264"会让
  "加了形参但忘改赋值" 这个 bug 照样全绿。
- G-9 真实短片导出的**体积/码率**。参数形状全对、退出码 0、文件合法，画质仍可能
  静默崩（-crf 在非 libx264 编码器上被静默忽略就是这么发生的）。

G-9 需要真实 LGPL 构建与素材，按既有口径分级：build/accept/phase2_s1 整个不存在
⇒ skip；目录在但找不到 ffmpeg 可执行文件或素材 ⇒ fail（产物残缺必须红）。
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from video_workbench.core import proxy as proxy_mod
from video_workbench.infra.resources import (
    SOFTWARE_BITRATE_KBPS,
    SOFTWARE_ENCODER_ORDER,
    SOFTWARE_MPEG4_QP,
    encoder_video_args,
)

#: 验收产物目录（build/ 在 .gitignore 里，别人 clone 下来不会有）。
ACCEPT_DIR = Path(__file__).resolve().parents[2] / "build" / "accept" / "phase2_s1"

#: 代理档的码率上限（kbps）。导出档是 8000，代理只服务预览，必须明显更低。
#: 取 4000 是因为实测 720p 代理档 1.5M–2.5M 就够拖时间轴；4000 之上等于没降档。
PROXY_BITRATE_CEILING_KBPS = 4000


def _bundled_bin_dir() -> Path:
    """定位内置 LGPL 构建的 bin 目录。缺产物 ≠ 门没通过，但残缺必须红。"""
    if not ACCEPT_DIR.is_dir():
        pytest.skip(f"验收产物目录不存在，本机没下载 LGPL 构建：{ACCEPT_DIR}")
    found = sorted(ACCEPT_DIR.glob("**/bin/ffmpeg.exe")) or sorted(ACCEPT_DIR.glob("**/bin/ffmpeg"))
    if not found:
        pytest.fail(
            f"目录在、但里面找不到 ffmpeg 可执行文件：{ACCEPT_DIR} —— 产物残缺必须红，不许静默跳过"
        )
    return found[0].parent


# ================================================================ G-7 代理档码率


def test_g7_the_proxy_bitrate_is_its_own_knob_and_is_lower_than_the_export_one() -> None:
    """代理档必须有独立码率常量，且低于导出档。

    没有这个常量时，proxy_encoder_args("h264_mf") 会直接落到
    encoder_video_args 的导出档 SOFTWARE_BITRATE_KBPS = 8000。
    实测（1280x720 代理档）：导出档 1413283 B / 3.77 Mbps，改造前 libx264 代理档
    407311 B / 1.08 Mbps —— 体积 3.5 倍、码率 3.5 倍，代理"只服务预览"的前提没了。
    """
    value = getattr(proxy_mod, "PROXY_BITRATE_KBPS", None)
    assert isinstance(value, int) and value > 0, (
        f"proxy.py 缺少 PROXY_BITRATE_KBPS —— 代理档会沿用导出档码率 {SOFTWARE_BITRATE_KBPS}k"
    )
    assert value <= PROXY_BITRATE_CEILING_KBPS, (
        f"PROXY_BITRATE_KBPS={value} 高于代理档上限 {PROXY_BITRATE_CEILING_KBPS}k，等于没降档"
    )
    assert value < SOFTWARE_BITRATE_KBPS, (
        f"PROXY_BITRATE_KBPS={value} 必须小于导出档 {SOFTWARE_BITRATE_KBPS}k"
    )


@pytest.mark.parametrize(
    "encoder",
    [name for name in SOFTWARE_ENCODER_ORDER if name not in {"libx264", "mpeg4"}],
)
def test_g7_the_proxy_args_of_a_bitrate_encoder_carry_the_proxy_bitrate_not_the_export_one(
    encoder: str,
) -> None:
    """码率式软编的代理参数必须带 PROXY_BITRATE_KBPS，且**不许**出现导出档的 8000k。

    这条是本门的核心：缺陷命令行里没有 libx264，只有 -b:v 8000k，
    所以只查 "有没有 libx264" 一定放它过去。
    """
    proxy_bitrate = getattr(proxy_mod, "PROXY_BITRATE_KBPS", None)
    assert isinstance(proxy_bitrate, int), "缺少 PROXY_BITRATE_KBPS，无法判定代理档码率"

    args = proxy_mod.proxy_encoder_args(encoder)

    assert "-b:v" in args, f"{encoder} 的代理参数必须带 -b:v：{args}"
    assert f"{proxy_bitrate}k" in args, f"{encoder} 的代理参数没带上代理档码率：{args}"
    assert f"{SOFTWARE_BITRATE_KBPS}k" not in args, (
        f"{encoder} 的代理档用了导出档码率 {SOFTWARE_BITRATE_KBPS}k：{args} —— "
        "代理只服务预览，必须走 PROXY_BITRATE_KBPS"
    )


def test_g7_the_mpeg4_proxy_args_keep_the_quality_knob_at_the_shared_qp() -> None:
    """mpeg4 是质量式（-q:v），没有码率可降；它必须仍与导出档同一个 QP。

    SOFTWARE_MPEG4_QP 已从 3 改成 10：实测 1080p 上 -q:v 3 是 19.27 Mbps
    （比 h264_mf 给 8M 的 10.2 Mbps 还大一倍），-q:v 10 是 9.60 Mbps。
    形状断言写 10，不要写 3。
    """
    args = proxy_mod.proxy_encoder_args("mpeg4")

    assert "-q:v" in args, f"mpeg4 必须用质量式 -q:v：{args}"
    assert args[args.index("-q:v") + 1] == str(SOFTWARE_MPEG4_QP), (
        f"mpeg4 的 -q:v 应是 SOFTWARE_MPEG4_QP={SOFTWARE_MPEG4_QP}：{args}"
    )
    assert "-b:v" not in args, f"mpeg4 走质量式，不该再带 -b:v：{args}"


def test_g7_the_libx264_proxy_path_is_not_polluted_by_the_bitrate_work() -> None:
    """libx264 通路逐字不变。改造最容易顺手把它一起改成 -b:v。"""
    assert proxy_mod.proxy_encoder_args("libx264") == [
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "24",
    ]
    assert proxy_mod.proxy_encoder_args("") == proxy_mod.proxy_encoder_args("libx264")


# ================================================================ G-8 降级目标注入


def _proxy_entry():
    """降级逻辑的入口：run_proxy（历史名 encode_proxy）。"""
    for name in ("run_proxy", "encode_proxy"):
        fn = getattr(proxy_mod, name, None)
        if fn is not None:
            return name, fn
    pytest.fail("proxy 模块里找不到 run_proxy / encode_proxy")


def test_g8_the_proxy_fallback_target_is_an_injected_parameter_not_a_literal() -> None:
    """降级目标必须是形参，不能是 SOFTWARE_ENCODER 字面量。

    纯 LGPL 构建上 SOFTWARE_ENCODER == "libx264" 而该编码器**不存在**：
    硬编失败后的"改用 CPU 软解重跑"会再炸一次，两次错误都指向 libx264。
    """
    import inspect

    _name, fn = _proxy_entry()

    assert "software_encoder" in inspect.signature(fn).parameters, (
        "降级入口缺少 software_encoder 形参 —— 降级目标只能是字面量 SOFTWARE_ENCODER"
    )


def test_g8_the_fallback_command_uses_the_injected_encoder_not_software_encoder(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """行为门：注入 software_encoder="h264_mf"，降级那次命令行必须带 h264_mf。

    **必须注入一个 != SOFTWARE_ENCODER 的值**。只写 encoder="h264_nvenc" 再断言
    "降级后是 libx264"，会让"加了形参但忘改赋值"这个 bug 照样全绿 —— 行为与改之前逐字一样。
    """
    from video_workbench.core import ffmpeg_errors as ffmpeg_errors_mod

    class _Diag:
        code = "HWENC_FAILED"
        human_reason = "stub：硬编失败"
        can_retry_software = True
        tail_lines: list[str] = []

    class _Boom(Exception):
        pass

    monkeypatch.setattr(ffmpeg_errors_mod, "diagnose_error", lambda exc, encoder=None: _Diag())

    seen: list[list[str]] = []

    def fake_run(args, **_kwargs):
        seen.append([str(token) for token in args])
        if len(seen) == 1:
            raise _Boom("hardware encoder exploded")

    _name, fn = _proxy_entry()
    result = fn(
        run=fake_run,
        source=tmp_path / "src.mp4",
        dest=tmp_path / "out.mp4",
        ffmpeg_bin="ffmpeg",
        encoder="h264_nvenc",
        software_encoder="h264_mf",
    )

    assert len(seen) == 2, f"应当跑两次（硬编 + 降级），实际 {len(seen)} 次：{seen}"
    fallback = " ".join(seen[-1])
    assert "h264_mf" in fallback, f"降级那次没带上注入的 h264_mf：{fallback}"
    assert "libx264" not in fallback, (
        f"降级那次仍在用字面量 SOFTWARE_ENCODER(libx264)：{fallback} —— 纯 LGPL 上必失败"
    )
    assert result["fallback"] is True, result
    assert result["encoder"] == "h264_mf", result


# ================================================================ G-9 真实导出码率


@pytest.fixture(scope="module")
def bundled_tools() -> tuple[Path, Path]:
    bin_dir = _bundled_bin_dir()
    ffmpeg = bin_dir / ("ffmpeg.exe" if (bin_dir / "ffmpeg.exe").is_file() else "ffmpeg")
    ffprobe = bin_dir / ("ffprobe.exe" if (bin_dir / "ffprobe.exe").is_file() else "ffprobe")
    if not ffmpeg.is_file() or not ffprobe.is_file():
        pytest.fail(f"bin 目录里缺 ffmpeg/ffprobe：{bin_dir} —— 产物残缺必须红")
    return ffmpeg, ffprobe


@pytest.fixture(scope="module")
def source_clip() -> Path:
    src = ACCEPT_DIR / "media" / "src_av.mp4"
    if not src.is_file():
        pytest.skip(f"验收素材不存在，本机没有真实短片：{src}")
    return src


def _probe_stream(ffprobe: Path, path: Path) -> dict[str, object]:
    proc = subprocess.run(
        [
            str(ffprobe),
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_name,width,height,bit_rate",
            "-show_entries",
            "format=duration,bit_rate",
            "-of",
            "json",
            str(path),
        ],
        capture_output=True,
        text=True,
    )
    payload = json.loads(proc.stdout or "{}")
    stream = (payload.get("streams") or [{}])[0]
    fmt = payload.get("format") or {}
    return {
        "codec_name": stream.get("codec_name"),
        "width": stream.get("width"),
        "height": stream.get("height"),
        "stream_bit_rate": int(stream.get("bit_rate") or 0),
        "format_bit_rate": int(fmt.get("bit_rate") or 0),
        "duration": float(fmt.get("duration") or 0),
    }


#: 640x360 / 2s 源片的实测码率区间（bps）。下界抓"画质静默崩"，
#: 上界抓"代理/导出档位搞混"（导出档 8000k 在这里会顶穿上界）。
EXPECTED_BITRATE_BANDS = {
    "h264_mf": (1_000_000, 1_600_000),
    "libopenh264": (2_400_000, 3_200_000),
    "mpeg4": (900_000, 1_400_000),
}


@pytest.mark.parametrize("encoder", list(EXPECTED_BITRATE_BANDS))
def test_g9_a_real_export_lands_in_a_sane_bitrate_band(
    encoder: str,
    bundled_tools: tuple[Path, Path],
    source_clip: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """真跑一次导出，读体积与 ffprobe 码率。

    这是唯一能抓"参数形状全对、退出码 0、文件合法，但画质静默崩"的手段：
    -crf 在非 libx264 编码器上被静默忽略时，形状门看不出任何异常。
    """
    from video_workbench.core import exporter

    ffmpeg, ffprobe = bundled_tools
    monkeypatch.setenv("WB_DISABLE_HWENC", "1")

    probe = subprocess.run(
        [
            str(ffprobe),
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "json",
            str(source_clip),
        ],
        capture_output=True,
        text=True,
    )
    duration_ms = int(round(float(json.loads(probe.stdout)["format"]["duration"]) * 1000))
    out_dir = ACCEPT_DIR / "gates-t8" / "pytest-g9"
    out_dir.mkdir(parents=True, exist_ok=True)
    dest = out_dir / f"g9_{encoder}.mp4"
    if dest.exists():
        dest.unlink()

    args = exporter.build_args(
        str(ffmpeg),
        src=str(source_clip),
        dest=str(dest),
        start_ms=0,
        end_ms=duration_ms,
        mode="precise",
        encoder=encoder,
    )
    cut = args.index("-c:v")
    assert args[cut : cut + 2] == encoder_video_args(encoder)[0:2]

    proc = subprocess.run(args, capture_output=True)
    assert proc.returncode == 0, (
        f"{encoder} 导出失败 exit={proc.returncode}："
        f"{proc.stderr.decode('utf-8', 'replace')[-600:]}"
    )
    assert dest.is_file() and dest.stat().st_size > 0, f"{encoder} 没产出文件：{dest}"

    reading = _probe_stream(ffprobe, dest)
    bytes_on_disk = dest.stat().st_size
    low, high = EXPECTED_BITRATE_BANDS[encoder]
    assert reading["codec_name"] in {"h264", "mpeg4"}, reading
    assert (reading["width"], reading["height"]) == (640, 360), reading
    assert bytes_on_disk > 0, f"{encoder} 产出了 0 字节文件：{dest}"
    assert low <= reading["stream_bit_rate"] <= high, (
        f"{encoder} 码率 {reading['stream_bit_rate']} bps 落在区间外 "
        f"[{low}, {high}]：参数形状对但画质档位不对 —— {reading}"
    )


# ================================================================ G-8 集成层：调用方必须注入


def test_g8_service_injects_the_detected_software_encoder_at_every_call_site() -> None:
    """形参加了但没人传 = 行为与改之前逐字一样。

    run_proxy / build_args 的 software_encoder 默认值是 SOFTWARE_ENCODER == "libx264"，
    而纯 LGPL 构建里**没有** libx264（实测 ffmpeg -hide_banner -encoders 无该行）。
    所以只要 service.py 不显式注入探测出来的软编名，硬编失败后的降级仍然是
    -c:v libx264 -preset veryfast -crf 24，会再炸一次，错误全指向 libx264。

    这条门查的就是"加了形参但忘改调用点"——模块层单测看不见它。
    """
    import inspect
    import re

    from video_workbench.app import service as service_mod

    src = inspect.getsource(service_mod)

    assert "detect_software_encoder" in src, (
        "service.py 没有引用 detect_software_encoder —— 探测链没接到调用方"
    )

    def _call_bodies(fn_name: str) -> list[tuple[int, str]]:
        rows: list[tuple[int, str]] = []
        for match in re.finditer(fn_name + r"\(", src):
            start = match.end()
            depth = 1
            cursor = start
            while cursor < len(src) and depth:
                if src[cursor] == "(":
                    depth += 1
                elif src[cursor] == ")":
                    depth -= 1
                cursor += 1
            rows.append((src[: match.start()].count("\n") + 1, src[start : cursor - 1]))
        return rows

    for fn_name in ("run_proxy", "build_args"):
        sites = _call_bodies(fn_name)
        assert sites, f"service.py 里找不到 {fn_name}(...) 调用点"
        for line, body in sites:
            assert "software_encoder" in body, (
                f"service.py:{line} 的 {fn_name}(...) 没传 software_encoder —— "
                "降级目标会落到默认值 libx264，纯 LGPL 构建上必失败"
            )


def test_g8_the_default_call_shape_still_falls_back_to_libx264_so_injection_is_load_bearing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """反证：不注入时降级目标确实是 libx264。这条钉住"注入不是可有可无"。

    它同时是判别力自检 —— 若有人把默认值改成 h264_mf，上面那条集成门就失去意义，
    这里会立刻变红提醒重新设计。
    """
    import inspect

    from video_workbench.core import exporter as exporter_mod
    from video_workbench.core import ffmpeg_errors as ffmpeg_errors_mod

    assert (
        inspect.signature(proxy_mod.run_proxy).parameters["software_encoder"].default == "libx264"
    )
    assert (
        inspect.signature(exporter_mod.build_args).parameters["software_encoder"].default
        == "libx264"
    )

    class _Diag:
        code = "HWENC_FAILED"
        human_reason = "stub"
        can_retry_software = True
        tail_lines: list[str] = []

    class _Boom(Exception):
        pass

    monkeypatch.setattr(ffmpeg_errors_mod, "diagnose_error", lambda exc, encoder=None: _Diag())

    seen: list[str] = []

    def fake_run(args, **_kwargs):
        seen.append(" ".join(str(token) for token in args))
        if len(seen) == 1:
            raise _Boom("boom")

    proxy_mod.run_proxy(
        run=fake_run,
        source="s.mp4",
        dest="o.mp4",
        ffmpeg_bin="ffmpeg",
        encoder="h264_mf",
    )

    assert len(seen) == 2, seen
    assert "libx264" in seen[-1], (
        "不传 software_encoder 时降级目标不再是 libx264 —— 上面那条集成门的必要性变了，重新设计"
    )
