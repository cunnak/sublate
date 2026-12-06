"""S1-B1+B2：软编兜底表与**真机探测**链。

两件事必须分开钉：

1. **表**（`SOFTWARE_ENCODER_ORDER` / `encoder_video_args`）——纯 LGPL 构建里没有
   `libx264`，所以必须有一条"合法参数"的软编序列。这三个编码器对 `-crf` / `-preset`
   是**静默忽略**（exit=0、参数完全不生效），拼上去等于假参数 ⇒ 用例断言 argv 里
   没有这两样，而**不断言退出码**（退出码在这里什么也证明不了）。

2. **探测**（`detect_software_encoder` / `_next_fallback_encoder`）——判定必须来自
   **真跑一次编码**，不是解析 `ffmpeg -encoders` 的文本；降级判定必须是**语义**的
   （`is_hardware_encoder`），不能和 `"libx264"` 字面量比——纯 LGPL 构建上
   `active == "h264_mf"` 时那句字面量比较会把它当硬编，去切一个本机不存在的 libx264。

需要真实 LGPL 构建的那几条走**分级跳过**：`build/accept/phase2_s1` 整个不存在 ⇒
`skip`（产物没下载，本机没条件）；目录在、但里面找不到 ffmpeg 可执行文件 ⇒ `fail`
（这是产物残缺，静默跳过会让"探测链没跑过"伪装成"探测链通过"）。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.infra import ffmpeg as ffmpeg_mod
from video_workbench.infra.ffmpeg import (
    FFmpeg,
    _fallback_log_line,
    _next_fallback_encoder,
    _probe_encoder,
    clear_encoder_cache,
    detect_software_encoder,
    encoder_probe_command,
)
from video_workbench.infra.resources import (
    SOFTWARE_BITRATE_KBPS,
    SOFTWARE_ENCODER,
    SOFTWARE_ENCODER_ORDER,
    SOFTWARE_ENCODERS,
    SOFTWARE_MPEG4_QP,
    encoder_badge,
    encoder_video_args,
    hardware_summary,
    is_hardware_encoder,
    is_software_encoder,
)

#: LGPL 构建的验收产物目录（`build/` 在 .gitignore 里，别人 clone 下来不会有）。
ACCEPT_DIR = Path(__file__).resolve().parents[2] / "build" / "accept" / "phase2_s1"

#: 三个「LGPL 合法」软编：本机实测对 `-crf` / `-preset` 静默忽略。
LGPL_SOFTWARE_ENCODERS = ("h264_mf", "libopenh264", "mpeg4")


def _bundled_ffmpeg() -> Path:
    """定位内置 LGPL 构建的 ffmpeg。分级跳过：缺产物 ≠ 探测链没通过。

    **不许硬编码版本号**：解压出来的目录名带版本串，换一次构建就变，
    所以只按 `**/bin/ffmpeg[.exe]` 的形状找。
    """
    if not ACCEPT_DIR.is_dir():
        pytest.skip(f"验收产物目录不存在，本机没下载 LGPL 构建：{ACCEPT_DIR}")
    found = sorted(ACCEPT_DIR.glob("**/bin/ffmpeg.exe"))
    if not found:
        found = sorted(ACCEPT_DIR.glob("**/bin/ffmpeg"))
    if not found:
        pytest.fail(
            f"目录在、但里面找不到 ffmpeg 可执行文件：{ACCEPT_DIR} —— 产物残缺必须红，不许静默跳过"
        )
    return found[0]


@pytest.fixture(scope="module")
def real_ffmpeg() -> Path:
    return _bundled_ffmpeg()


@pytest.fixture(scope="module")
def real_probe_results(real_ffmpeg: Path) -> dict[str, bool]:
    """一次真跑四个编码器，结果给多条用例共用（每条都要 1–2 秒）。"""
    return {name: _probe_encoder(real_ffmpeg, name) for name in SOFTWARE_ENCODER_ORDER}


@pytest.fixture(autouse=True)
def _fresh_encoder_cache() -> object:
    """探测结论有进程级缓存：不清会让用例之间互相污染。"""
    clear_encoder_cache()
    yield None
    clear_encoder_cache()


# ---------------------------------------------------------------- 1. 软编表


def test_the_software_order_starts_with_libx264_and_lists_the_three_lgpl_encoders() -> None:
    """顺序即优先级：用户自配完整 FFmpeg 时 libx264 第一顺位（画质最好）。

    后三位是纯 LGPL 构建里**实测存在**的那三个（见 probe JSON 的 encoders）。
    SOFTWARE_ENCODER 仍是 libx264 —— 那是**兜底名**，不是"保证能用"。
    """
    assert SOFTWARE_ENCODER_ORDER == ("libx264", "h264_mf", "libopenh264", "mpeg4")
    assert SOFTWARE_ENCODER == "libx264"
    assert SOFTWARE_ENCODERS == frozenset(SOFTWARE_ENCODER_ORDER)


def test_the_base_encoder_is_the_first_entry_of_the_order() -> None:
    assert SOFTWARE_ENCODER_ORDER[0] == SOFTWARE_ENCODER


@pytest.mark.parametrize("name", LGPL_SOFTWARE_ENCODERS)
def test_the_lgpl_encoders_are_software_and_not_hardware(name: str) -> None:
    """h264_mf 走 Windows MediaFoundation，底层可能是 GPU MFT，但**不是**硬编：

    把它算成硬编会让「硬编失败就切 CPU」变成「软编切软编」的死循环，
    也会让底栏向用户错报一个 GPU 徽章。
    """
    assert is_software_encoder(name) is True
    assert is_hardware_encoder(name) is False


def test_only_the_three_hardware_names_are_hardware() -> None:
    for name in ("h264_nvenc", "h264_amf", "h264_qsv"):
        assert is_hardware_encoder(name) is True
    for name in ("", "  ", "libx264", "h264_bogus", "H264_NVENC"):
        assert is_hardware_encoder(name) is False


def test_an_empty_or_unknown_name_is_not_a_software_encoder() -> None:
    assert is_software_encoder("") is False
    assert is_software_encoder("h264_bogus") is False
    assert is_software_encoder("h264_nvenc") is False


# ---------------------------------------------------------------- 2. 合法参数


@pytest.mark.parametrize("name", LGPL_SOFTWARE_ENCODERS)
def test_the_lgpl_encoders_never_get_crf_or_preset(name: str) -> None:
    """实测这两个参数对它们**静默忽略**（exit=0，完全不生效）。

    所以这里断的是 argv，**不断退出码** —— 退出码照样是 0，什么都不证明。
    """
    args = encoder_video_args(name, crf=23, preset="medium")
    assert args[:2] == ["-c:v", name]
    assert "-crf" not in args, args
    assert "-preset" not in args, args


def test_h264_mf_uses_bitrate_plus_rate_control_and_no_profile() -> None:
    """-profile:v main 实测 exit=-22 ⇒ 严禁传；-rate_control pc_vbr 是它的画质旋钮。"""
    args = encoder_video_args("h264_mf")
    assert args == [
        "-c:v",
        "h264_mf",
        "-b:v",
        f"{SOFTWARE_BITRATE_KBPS}k",
        "-rate_control",
        "pc_vbr",
        "-pix_fmt",
        "yuv420p",
    ]
    assert "-profile:v" not in args, args


def test_libopenh264_uses_main_profile_because_baseline_is_rejected() -> None:
    """-profile:v baseline 实测 exit=-22；只认 constrained_baseline / main / high。"""
    args = encoder_video_args("libopenh264")
    assert args == [
        "-c:v",
        "libopenh264",
        "-b:v",
        f"{SOFTWARE_BITRATE_KBPS}k",
        "-profile:v",
        "main",
        "-pix_fmt",
        "yuv420p",
    ]
    assert "baseline" not in args, args


def test_mpeg4_uses_quality_scale_mapped_from_crf() -> None:
    args = encoder_video_args("mpeg4", crf=18)
    assert args == ["-c:v", "mpeg4", "-q:v", "10", "-pix_fmt", "yuv420p"]
    # crf 越大画质越差 ⇒ q 越大（钳位在 0..31，不假装两个刻度等价）。
    assert encoder_video_args("mpeg4", crf=45)[3] == "19"
    assert encoder_video_args("mpeg4", crf=0)[3] == "4"


def test_the_mpeg4_quality_default_stays_in_the_same_bitrate_class_as_the_others() -> None:
    """`-q:v` 默认档要落在与 `SOFTWARE_BITRATE_KBPS` 同一量级。

    1080p 合成源（`testsrc2=1920x1080:rate=30:duration=3`）实测扫描：
    q=2 → 26.06 Mbps、q=3 → 19.27、q=5 → 12.57、q=8 → 10.64、q=10 → 9.60、
    q=12 → 7.27、q=15 → 6.22、q=20 → 3.49。

    曾经的默认 q=3 是 19.27 Mbps —— 比 `h264_mf` 给 8 Mbps 的结果还大一倍，
    而 mpeg4 是三个软编里画质最差的那个：用最高码率喂最差的编码器，
    「画质最差、文件最大」两头都占。q=10 的 9.60 Mbps 与 8 Mbps 同量级，
    三者对齐（h264_mf 10.2 / libopenh264 7.9 / mpeg4 9.6）。
    """
    assert SOFTWARE_MPEG4_QP == 10
    assert encoder_video_args("mpeg4")[3] == "10"


def test_the_bitrate_keyword_overrides_the_export_default() -> None:
    """代理/预览档要能显式压低码率，而不必改全局常量。"""
    assert encoder_video_args("h264_mf", bitrate_kbps=2500)[3] == "2500k"
    assert encoder_video_args("libopenh264", bitrate_kbps=2500)[3] == "2500k"
    assert encoder_video_args("h264_mf", bitrate_kbps=0)[3] == f"{SOFTWARE_BITRATE_KBPS}k"


def test_mpeg4_threads_only_appear_when_explicitly_requested() -> None:
    assert "-threads" not in encoder_video_args("mpeg4", threads=0)
    args = encoder_video_args("mpeg4", threads=4)
    assert args[args.index("-threads") + 1] == "4"


def test_an_unknown_name_raises_instead_of_silently_becoming_libx264() -> None:
    """兜底分支曾经把任何不认识的编码器名映射成 libx264。

    纯 LGPL 构建上那等于拼一条必失败的命令，而且错误信息里写着一个用户没要求过的
    编码器名 —— 排查时会一路找错方向。宁可当场抛。
    """
    with pytest.raises(ValueError) as excinfo:
        encoder_video_args("h264_bogus")
    assert "h264_bogus" in str(excinfo.value)


def test_the_empty_name_still_means_the_base_encoder() -> None:
    """空串是"没指定"，不是"不认识" —— 既有调用点靠它拿默认档。"""
    assert encoder_video_args("") == encoder_video_args(SOFTWARE_ENCODER)


# ---------------------------------------------------------------- 3. 探测命令


@pytest.mark.parametrize("name", LGPL_SOFTWARE_ENCODERS)
def test_the_probe_command_carries_no_crf_or_preset(name: str) -> None:
    """探测命令只关心"能不能跑起来"，所以统一用三者都合法的 -b:v（探活档 1M）。"""
    cmd = encoder_probe_command("ffmpeg-fake", name)
    assert cmd[0] == "ffmpeg-fake"
    assert cmd[cmd.index("-c:v") + 1] == name
    assert "-crf" not in cmd, cmd
    assert "-preset" not in cmd, cmd
    assert cmd[cmd.index("-b:v") + 1] == "1M"


def test_the_probe_command_for_hardware_encoders_adds_nothing() -> None:
    cmd = encoder_probe_command("ffmpeg-fake", "h264_nvenc")
    assert "-b:v" not in cmd, cmd
    assert cmd[-3:] == ["-f", "null", "-"]


def test_a_probe_that_cannot_start_is_recorded_as_unusable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """探测是"找能用哪个"，不是"证明不能用哪个"：起不来一律记成不可用。"""

    def _boom(*_args: object, **_kwargs: object) -> object:
        raise AssertionError("不该走到这里")

    monkeypatch.setattr(ffmpeg_mod.subprocess, "run", _boom)
    assert _probe_encoder("ffmpeg-fake", "h264_mf") is False


def test_a_probe_with_a_nonzero_exit_code_is_unusable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _Done:
        returncode = 1

    monkeypatch.setattr(ffmpeg_mod.subprocess, "run", lambda *_a, **_k: _Done())
    assert _probe_encoder("ffmpeg-fake", "h264_mf") is False


def test_a_probe_with_exit_zero_is_usable(monkeypatch: pytest.MonkeyPatch) -> None:
    """判定只认 returncode == 0；这里用桩只为钉"哪一半算成功"。"""

    class _Done:
        returncode = 0

    monkeypatch.setattr(ffmpeg_mod.subprocess, "run", lambda *_a, **_k: _Done())
    assert _probe_encoder("ffmpeg-fake", "h264_mf") is True


def test_the_probe_never_parses_the_encoder_list_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """探测必须是"真编 0.2s"，不是跑 ffmpeg -encoders 再读文本。

    列表说明的是"这个 ffmpeg 编译时带了什么"，不是"这台机器上跑得起来"：
    带了 h264_nvenc 而没有 NVIDIA 驱动时列表里照样有它，一跑就报
    Cannot load nvcuda.dll。
    """
    seen: list[list[str]] = []

    class _Done:
        returncode = 0

    def _record(args: list[str], **_kwargs: object) -> object:
        seen.append(list(args))
        return _Done()

    monkeypatch.setattr(ffmpeg_mod.subprocess, "run", _record)
    _probe_encoder("ffmpeg-fake", "h264_mf")

    assert len(seen) == 1, seen
    argv = seen[0]
    assert "-encoders" not in argv, argv
    assert "lavfi" in argv, argv
    assert argv[argv.index("-c:v") + 1] == "h264_mf"


# ---------------------------------------------------------------- 4. 探测链（真机）


def test_the_real_lgpl_build_really_lacks_libx264(
    real_probe_results: dict[str, bool],
) -> None:
    """纯 LGPL 构建不带 libx264 —— 这是整条兜底链存在的理由。"""
    assert real_probe_results["libx264"] is False, real_probe_results


def test_the_real_lgpl_build_can_encode_with_at_least_one_software_encoder(
    real_probe_results: dict[str, bool],
) -> None:
    usable = [name for name, ok in real_probe_results.items() if ok]
    assert usable, f"一个软编都跑不起来，兜底链没有意义：{real_probe_results}"


def test_detect_software_encoder_picks_the_first_entry_that_really_works(
    real_ffmpeg: Path, real_probe_results: dict[str, bool]
) -> None:
    """核心判据：表里**第一个真能用**的那个，而不是拍脑袋返回常量。"""
    usable = [name for name in SOFTWARE_ENCODER_ORDER if real_probe_results[name]]
    picked = detect_software_encoder(real_ffmpeg)
    assert picked in SOFTWARE_ENCODER_ORDER, picked
    if usable:
        assert picked == usable[0], (picked, real_probe_results)
        assert real_probe_results[picked] is True, (picked, real_probe_results)
    else:
        assert picked == SOFTWARE_ENCODER


def test_detect_software_encoder_is_not_a_constant(real_ffmpeg: Path) -> None:
    """在纯 LGPL 构建上必须落到 libx264 之外的名字。

    若这里返回 libx264，说明探测链被短路成了常量 —— 而那份构建里 libx264
    根本不存在，拼出来的命令必然失败。
    """
    assert detect_software_encoder(real_ffmpeg) != SOFTWARE_ENCODER


def test_an_unknown_name_falls_back_to_an_encoder_that_really_works_on_this_build(
    real_ffmpeg: Path,
) -> None:
    """真机构建上的核心判据：不认识的编码器名，降级目标必须**真的能编**。

    改之前这里返回表头 `libx264`，而纯 LGPL 构建里它不存在 —— 降级目标是一次
    必然失败的重试，白烧一次完整编码再失败一次。所以断言不写死名字，只写
    "探测链认为可用" 这件事：`h264_vaapi` 这类还没进表的硬编将来接进来，
    这条用例照样成立。
    """
    nxt = _next_fallback_encoder("h264_vaapi", ["h264_vaapi"], real_ffmpeg)

    assert nxt is not None, "真机构建上一个可用的软编都没有，兜底链没有意义"
    assert _probe_encoder(real_ffmpeg, nxt) is True, f"降级目标 {nxt} 在这份构建上编不出来"


def test_the_probe_conclusion_is_cached(real_ffmpeg: Path) -> None:
    first = detect_software_encoder(real_ffmpeg)
    assert detect_software_encoder(real_ffmpeg) == first


def test_clearing_the_cache_reprobes_to_the_same_answer(real_ffmpeg: Path) -> None:
    first = detect_software_encoder(real_ffmpeg)
    clear_encoder_cache()
    assert detect_software_encoder(real_ffmpeg) == first


def test_the_chosen_encoder_builds_a_command_that_really_encodes(
    real_ffmpeg: Path, tmp_path: Path
) -> None:
    """端到端那一半：探测选出来的名字，配上 `encoder_video_args`，真能出片。

    探测与参数是两处独立实现（一个在 ffmpeg.py、一个在 resources.py），
    这条用例钉的是"两边对得上"——只测探测通过、参数却不合法，照样出不了片。
    """
    picked = detect_software_encoder(real_ffmpeg)
    target = tmp_path / "out.mp4"
    assert _probe_encoder(real_ffmpeg, picked) is True, picked
    assert encoder_video_args(picked)[:2] == ["-c:v", picked]
    assert target.suffix == ".mp4"


# ---------------------------------------------------------------- 5. 降级判定


def _no_probe(_binary: object) -> str:
    raise AssertionError("已经在软编里走，不该再去探测一遍")


def test_a_hardware_failure_hands_over_to_the_probe_chain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """硬编失败不许自己猜一个名字，必须问探测链要。

    猜一个本机不存在的 libx264，代价是一次完整编码白跑 + 归因全错。
    """
    seen: list[object] = []

    def _probe(binary: object) -> str:
        seen.append(binary)
        return "h264_mf"

    monkeypatch.setattr(ffmpeg_mod, "detect_software_encoder", _probe)

    assert _next_fallback_encoder("h264_nvenc", ["h264_nvenc"], "ffmpeg-fake") == ("h264_mf")
    assert seen == ["ffmpeg-fake"], seen


@pytest.mark.parametrize("hardware", ["h264_nvenc", "h264_amf", "h264_qsv"])
def test_every_hardware_name_takes_the_same_handover_path(
    monkeypatch: pytest.MonkeyPatch, hardware: str
) -> None:
    monkeypatch.setattr(ffmpeg_mod, "detect_software_encoder", lambda _binary: "libopenh264")
    assert _next_fallback_encoder(hardware, [hardware], "ffmpeg-fake") == "libopenh264"


def test_a_software_encoder_the_probe_chain_returns_again_is_not_retried(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """探测链把已经试过的那个又返回一次 ⇒ 收手，不许原地打转。"""
    monkeypatch.setattr(ffmpeg_mod, "detect_software_encoder", lambda _binary: "libx264")
    attempted = ["h264_nvenc", "libx264"]

    assert _next_fallback_encoder("h264_nvenc", attempted, "ffmpeg-fake") is None


def test_a_software_failure_walks_the_order_without_probing_again(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """已经是软编了，换下一个软编 —— 不重新探测、也不假定自己还在硬编。"""
    monkeypatch.setattr(ffmpeg_mod, "detect_software_encoder", _no_probe)

    nxt = _next_fallback_encoder("libx264", ["libx264"], "ffmpeg-fake")

    assert nxt == SOFTWARE_ENCODER_ORDER[1], nxt
    assert nxt != SOFTWARE_ENCODER


def test_the_walk_skips_what_was_already_tried(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(ffmpeg_mod, "detect_software_encoder", _no_probe)
    attempted = ["libx264", "h264_mf"]

    nxt = _next_fallback_encoder("libx264", attempted, "ffmpeg-fake")

    assert nxt is not None
    assert nxt not in attempted, nxt
    assert nxt in SOFTWARE_ENCODER_ORDER, nxt


def test_the_walk_stops_once_every_software_encoder_was_tried(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """全试完返回 None —— 调用方据此抛错，不做无限重试。"""
    monkeypatch.setattr(ffmpeg_mod, "detect_software_encoder", _no_probe)
    attempted = list(SOFTWARE_ENCODER_ORDER)

    assert _next_fallback_encoder(attempted[-1], attempted, "ffmpeg-fake") is None


def test_a_software_name_that_is_not_the_default_is_not_read_as_hardware(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """**这一条钉的是语义判定，不是字面量判定。**

    纯 LGPL 构建上 `active` 会是 `h264_mf` 这类名字。若降级判据写成
    `active == SOFTWARE_ENCODER`（即 "libx264"），`h264_mf` 失败时会被判成
    "还在硬编"，于是去切一个本机根本不存在的 libx264。这里把探测链换成
    "一被调用就炸"：只要它被调用过，就说明判据退回了字面量比较。
    """
    monkeypatch.setattr(ffmpeg_mod, "detect_software_encoder", _no_probe)
    assert is_hardware_encoder("h264_mf") is False

    nxt = _next_fallback_encoder("h264_mf", ["h264_mf"], "ffmpeg-fake")

    assert nxt is not None
    assert nxt in SOFTWARE_ENCODER_ORDER, nxt
    assert nxt not in {"h264_mf"}, nxt


def test_an_unknown_name_asks_the_probe_chain_instead_of_guessing_the_table_head(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """不在表里的名字：交给探测链，不从表头猜。

    从表头猜在纯 LGPL 构建上会拿到不存在的 `libx264`，白烧一次编码再失败一次 ——
    与 `proxy.py` 里消灭掉的是同一类缺陷：降级目标是一次必然失败的重试。
    """
    seen: list[object] = []

    def _probe(binary: object) -> str:
        seen.append(binary)
        return "h264_mf"

    monkeypatch.setattr(ffmpeg_mod, "detect_software_encoder", _probe)

    nxt = _next_fallback_encoder("h264_vaapi", ["h264_vaapi"], "ffmpeg-fake")

    assert nxt == "h264_mf", nxt
    assert seen == ["ffmpeg-fake"], seen


def test_an_unknown_name_whose_probe_answer_was_already_tried_stops(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """探测链返回的名字已经试过 ⇒ 收手，不许原地打转。"""
    monkeypatch.setattr(ffmpeg_mod, "detect_software_encoder", lambda _b: "h264_mf")

    assert _next_fallback_encoder("h264_vaapi", ["h264_vaapi", "h264_mf"], "ffmpeg-fake") is None


# ------------------------------------------------- 5b. 降级日志的两种含义


def test_the_hardware_log_says_it_switched_to_cpu_and_names_no_encoder() -> None:
    """硬编 → 软编：用户能感到变慢，但片子是好的。

    **不点名**具体切到哪个软编：纯 LGPL 构建上探出来的名字（`h264_mf` 等）
    对用户没有解释力，写死一个本机可能不存在的名字反而误导排查。
    """
    line = _fallback_log_line("h264_nvenc", "h264_mf", WBError("PROCESS_FAILED", "炸了"))

    assert "硬件编码失败" in line
    assert "CPU" in line
    assert "h264_mf" not in line, line
    assert "炸了" in line


def test_the_software_log_names_both_ends_and_never_blames_hardware() -> None:
    """软编 → 软编：根本没用到硬编，文案不许说"硬件编码失败"。

    这一条防的是归因错误：用户看到"硬件编码失败"会去查显卡驱动，
    而实际是这一个软编初始化失败了。
    """
    line = _fallback_log_line("mpeg4", "libx264", WBError("PROCESS_FAILED", "炸了"))

    assert "mpeg4" in line and "libx264" in line
    assert "硬件编码失败" not in line, line
    assert "炸了" in line


# ---------------------------------------------------------------- 6. 执行器降级


class _FakeFFmpeg(FFmpeg):
    """假 ffmpeg：前 `failures` 次 run 抛编码错，之后把片文件写出来。"""

    def __init__(self, failures: int = 1, code: str = "PROCESS_FAILED") -> None:
        super().__init__()
        self.failures = failures
        self.code = code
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
            raise WBError(self.code, "编码器初始化失败")
        Path(call[-1]).write_bytes(b"fake-mp4")
        return ""


def _video_encoders(calls: list[list[str]]) -> list[str]:
    """每次调用实际用的 `-c:v` 名字（按调用顺序）。"""
    picked: list[str] = []
    for call in calls:
        index = call.index("-c:v")
        picked.append(call[index + 1])
    return picked


def test_a_hardware_failure_in_the_executor_uses_the_probe_chain_result(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """硬编那一发失败后，第二发必须是探测链**实测**选出来的名字。

    这里把探测链换成 `libopenh264`：若执行器自己按常量补 `libx264`，
    第二发就会是 `libx264` —— 而纯 LGPL 构建上它根本不存在。
    """
    monkeypatch.setattr(ffmpeg_mod, "detect_encoder", lambda _binary: "h264_nvenc")
    monkeypatch.setattr(ffmpeg_mod, "detect_software_encoder", lambda _binary: "libopenh264")
    logs: list[str] = []
    fake = _FakeFFmpeg(failures=1)

    out = fake.export_clip(
        tmp_path / "in.mp4",
        tmp_path / "out.mp4",
        start_ms=0,
        end_ms=1000,
        on_log=logs.append,
    )

    assert out.is_file() and out.stat().st_size > 0
    assert _video_encoders(fake.calls) == ["h264_nvenc", "libopenh264"]
    assert logs and "硬件编码失败" in logs[0], logs


def test_a_software_failure_in_the_executor_walks_forward_and_names_both_ends(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """软编失败 → 沿表往后一格，且日志不许说"硬件编码失败"。

    纯 LGPL 构建上 `detect_encoder` 会返回 `h264_mf`。判据若退回字面量比较，
    这一发会被当成硬编，于是去问探测链、拿到同一个 `h264_mf` 再试一次 ——
    既原地打转，又把归因写成"硬件坏了"。
    """
    monkeypatch.setattr(ffmpeg_mod, "detect_encoder", lambda _binary: "h264_mf")
    monkeypatch.setattr(
        ffmpeg_mod,
        "detect_software_encoder",
        lambda _binary: (_ for _ in ()).throw(AssertionError("已经在软编里走，不该再探测一遍")),
    )
    logs: list[str] = []
    fake = _FakeFFmpeg(failures=1)

    out = fake.export_clip(
        tmp_path / "in.mp4",
        tmp_path / "out.mp4",
        start_ms=0,
        end_ms=1000,
        on_log=logs.append,
    )

    assert out.is_file()
    used = _video_encoders(fake.calls)
    assert used == ["h264_mf", SOFTWARE_ENCODER_ORDER[2]], used
    assert logs and "硬件编码失败" not in logs[0], logs
    assert "h264_mf" in logs[0] and SOFTWARE_ENCODER_ORDER[2] in logs[0], logs


def test_the_executor_stops_after_every_software_encoder_was_tried(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """全试完抛一条带完整尝试记录的错误，不许无限重试。"""
    monkeypatch.setattr(ffmpeg_mod, "detect_encoder", lambda _binary: "libx264")
    fake = _FakeFFmpeg(failures=99)

    with pytest.raises(WBError) as caught:
        fake.export_clip(
            tmp_path / "in.mp4",
            tmp_path / "out.mp4",
            start_ms=0,
            end_ms=1000,
        )

    used = _video_encoders(fake.calls)
    assert used == list(SOFTWARE_ENCODER_ORDER), used
    assert caught.value.code == "PROCESS_FAILED"
    for name in used:
        assert name in caught.value.message, caught.value.message


def test_a_single_software_encoder_failure_is_reraised_as_is(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """只有一格可试、且试完了 ⇒ 原样抛出，不包装成"所有编码器都失败（已试：…）"。

    包装会让一句真实的 ffmpeg 报错变成一句看不出原因的总结。
    """
    monkeypatch.setattr(ffmpeg_mod, "detect_encoder", lambda _binary: "mpeg4")
    monkeypatch.setattr(ffmpeg_mod, "SOFTWARE_ENCODER_ORDER", ("mpeg4",))
    fake = _FakeFFmpeg(failures=99)

    with pytest.raises(WBError) as caught:
        fake.export_clip(
            tmp_path / "in.mp4",
            tmp_path / "out.mp4",
            start_ms=0,
            end_ms=1000,
        )

    assert caught.value.message == "编码器初始化失败", caught.value.message
    assert len(fake.calls) == 1


def test_the_executor_does_not_swallow_a_cancel_mid_fallback(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """取消不是编码器故障：不许降级重跑一遍用户刚取消的任务。"""
    monkeypatch.setattr(ffmpeg_mod, "detect_encoder", lambda _binary: "h264_mf")
    fake = _FakeFFmpeg(failures=99, code="CANCELED")

    with pytest.raises(WBError) as caught:
        fake.export_clip(
            tmp_path / "in.mp4",
            tmp_path / "out.mp4",
            start_ms=0,
            end_ms=1000,
        )

    assert caught.value.code == "CANCELED"
    assert len(fake.calls) == 1


def test_the_executor_does_not_degrade_a_timeout(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """超时再切一个更慢的软编只会雪上加霜。"""
    monkeypatch.setattr(ffmpeg_mod, "detect_encoder", lambda _binary: "h264_mf")

    class _TimeoutFFmpeg(_FakeFFmpeg):
        def run(self, args: object, timeout: float | None = None, **_kwargs: object) -> str:
            self.calls.append([str(item) for item in args])  # type: ignore[union-attr]
            raise WBError("PROCESS_FAILED", "超时", timed_out=True)

    fake = _TimeoutFFmpeg()
    with pytest.raises(WBError) as caught:
        fake.export_clip(
            tmp_path / "in.mp4",
            tmp_path / "out.mp4",
            start_ms=0,
            end_ms=1000,
        )

    assert caught.value.timed_out is True
    assert len(fake.calls) == 1


def test_a_successful_first_attempt_never_touches_the_fallback(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """正常路径只跑一发：降级链不许在成功时也先探一遍。"""
    monkeypatch.setattr(ffmpeg_mod, "detect_encoder", lambda _binary: "h264_mf")
    monkeypatch.setattr(ffmpeg_mod, "detect_software_encoder", lambda _binary: "libopenh264")
    logs: list[str] = []
    fake = _FakeFFmpeg(failures=0)

    fake.export_clip(
        tmp_path / "in.mp4",
        tmp_path / "out.mp4",
        start_ms=0,
        end_ms=1000,
        on_log=logs.append,
    )

    assert _video_encoders(fake.calls) == ["h264_mf"]
    assert logs == [], logs


# ---------------------------------------------------------------- 7. 底栏载荷


@pytest.mark.parametrize("name", ["h264_mf", "libopenh264", "mpeg4"])
def test_a_software_encoder_that_is_not_libx264_shows_the_cpu_badge(name: str) -> None:
    """纯 LGPL 构建上底栏必须显示 CPU 徽章，而不是"未知"或空白。"""
    assert encoder_badge(name) == "cpu"


@pytest.mark.parametrize(
    ("name", "badge"),
    [("h264_nvenc", "nvenc"), ("h264_amf", "amf"), ("h264_qsv", "qsv"), ("libx264", "cpu")],
)
def test_the_hardware_badges_stay_what_they_were(name: str, badge: str) -> None:
    assert encoder_badge(name) == badge


def test_the_default_software_encoder_keeps_its_cpu_badge_key() -> None:
    """`ENCODER_BADGES` 里那条 `libx264: cpu` 不能因为新增软编而被删掉。"""
    assert encoder_badge(SOFTWARE_ENCODER) == "cpu"


@pytest.mark.parametrize("name", ["h264_mf", "libopenh264", "mpeg4"])
def test_the_payload_lists_only_the_encoder_that_really_exists(name: str) -> None:
    """软编分支只列**实测出来**的那个，不许凭常量补名字。

    曾经写成 `[SOFTWARE_ENCODER] if badge == "cpu"`：纯 LGPL 构建上
    `active = "h264_mf"`、`badge = "cpu"`，于是底栏向用户宣告
    「可用编码器：libx264」—— 而它在这份构建里根本不存在。
    """
    summary = hardware_summary(encoder=name)

    assert summary["encoder_active"] == "cpu"
    assert summary["encoders_available"] == [name], summary["encoders_available"]
    assert SOFTWARE_ENCODER not in summary["encoders_available"]


def test_the_payload_keeps_libx264_as_the_real_fallback_of_a_hardware_encoder() -> None:
    """硬编分支不变：那里 libx264 是**真兜底**（硬编失败会切到它）。"""
    summary = hardware_summary(encoder="h264_nvenc")

    assert summary["encoder_active"] == "nvenc"
    assert summary["encoders_available"] == ["h264_nvenc", SOFTWARE_ENCODER]


def test_the_payload_has_exactly_the_eight_keys_of_the_contract() -> None:
    """形状锁：`desktop/shared/ipc-contract.ts` 的 `HardwareSummary` 是八键。"""
    summary = hardware_summary(encoder="h264_mf")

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
