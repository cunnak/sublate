"""S1-A2：ffmpeg / ffprobe 的**唯一**解析真源（`resolve_binary`）与其薄壳。

这一组用例只钉一件事：**谁先谁后**。四档优先级（configured → bundled → path →
missing）一旦被写乱，表现不是报错而是"界面上看起来正常、实际跑的是别人那份 ffmpeg"，
排查成本极高（用户 PATH 里的 ffmpeg 可能是 OBS/剪映自带的旧版）。

另一个重点是**空目录不算命中**：`storage.ffmpeg_dir` 配了个空目录时，必须继续往下走，
否则内置构建和 PATH 里的那份会被永久遮住。

不需要真实二进制：全部在 `tmp_path` 里造假文件 + monkeypatch `shutil.which` / 环境变量。
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from video_workbench.infra import ffmpeg as ffmpeg_mod
from video_workbench.infra.ffmpeg import BUNDLED_FFMPEG_ENV, FFmpeg, find_binary, resolve_binary


def _exe_name(name: str) -> str:
    """Windows 上 `_binary_in` 补 `.exe`，用例要造出它真正会找的那个文件名。"""
    return f"{name}.exe" if os.name == "nt" else name


def _make_binary(directory: Path, name: str) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / _exe_name(name)
    path.write_bytes(b"fake-binary")
    return path


@pytest.fixture
def clean_lookup(monkeypatch: pytest.MonkeyPatch) -> None:
    """把"环境里恰好装了 ffmpeg"这条外部变量关掉，让四档优先级可判。"""
    monkeypatch.delenv(BUNDLED_FFMPEG_ENV, raising=False)
    monkeypatch.setattr(ffmpeg_mod.shutil, "which", lambda _name: None)


# ---------------------------------------------------------------- 1. 四档优先级


def test_a_configured_directory_with_the_binary_wins_over_everything(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    configured = tmp_path / "configured"
    expected = _make_binary(configured, "ffmpeg")
    _make_binary(tmp_path / "bundled", "ffmpeg")
    monkeypatch.setenv(BUNDLED_FFMPEG_ENV, str(tmp_path / "bundled"))
    monkeypatch.setattr(ffmpeg_mod.shutil, "which", lambda _name: "C:/from-path/ffmpeg.exe")

    found, source = resolve_binary("ffmpeg", str(configured))

    assert source == "configured"
    assert Path(found or "") == expected


def test_a_configured_directory_without_the_binary_does_not_shadow_the_bundled_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """配了个空目录必须继续往下走 —— 否则内置构建被永久遮住，界面还看不出异常。"""
    empty = tmp_path / "configured-empty"
    empty.mkdir()
    bundled = _make_binary(tmp_path / "bundled", "ffmpeg")
    monkeypatch.setenv(BUNDLED_FFMPEG_ENV, str(tmp_path / "bundled"))

    found, source = resolve_binary("ffmpeg", str(empty))

    assert source == "bundled"
    assert Path(found or "") == bundled


def test_a_configured_direct_exe_path_is_accepted(tmp_path: Path) -> None:
    """`ffmpeg_dir` 允许两种形状：目录，或直接指向 exe 的完整路径。"""
    exe = _make_binary(tmp_path / "configured", "ffmpeg")

    found, source = resolve_binary("ffmpeg", str(exe))

    assert source == "configured"
    assert Path(found or "") == exe


def test_a_configured_path_that_does_not_exist_falls_through_without_raising(
    tmp_path: Path, clean_lookup: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    bundled = _make_binary(tmp_path / "bundled", "ffmpeg")
    monkeypatch.setenv(BUNDLED_FFMPEG_ENV, str(tmp_path / "bundled"))

    found, source = resolve_binary("ffmpeg", str(tmp_path / "no-such-dir"))

    assert source == "bundled"
    assert Path(found or "") == bundled


def test_the_bundled_env_directory_is_the_second_choice(
    tmp_path: Path, clean_lookup: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    bundled = _make_binary(tmp_path / "bundled", "ffmpeg")
    monkeypatch.setenv(BUNDLED_FFMPEG_ENV, str(tmp_path / "bundled"))

    found, source = resolve_binary("ffmpeg")

    assert source == "bundled"
    assert Path(found or "") == bundled


def test_a_bundled_env_pointing_at_an_empty_directory_falls_through_to_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    empty = tmp_path / "bundled-empty"
    empty.mkdir()
    monkeypatch.setenv(BUNDLED_FFMPEG_ENV, str(empty))
    monkeypatch.setattr(ffmpeg_mod.shutil, "which", lambda _name: "C:/from-path/ffmpeg.exe")

    found, source = resolve_binary("ffmpeg")

    assert source == "path"
    assert found == "C:/from-path/ffmpeg.exe"


def test_path_is_the_third_choice(clean_lookup: None, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(ffmpeg_mod.shutil, "which", lambda name: f"C:/from-path/{name}.exe")

    found, source = resolve_binary("ffmpeg")

    assert source == "path"
    assert found == "C:/from-path/ffmpeg.exe"


def test_nothing_found_reports_missing_and_no_path(clean_lookup: None) -> None:
    """解析不抛异常：调用方要能优雅降级（`require()` 才翻成 DEPENDENCY_MISSING）。"""
    assert resolve_binary("ffmpeg") == (None, "missing")


def test_the_lookup_asks_for_the_name_it_was_given(
    clean_lookup: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    asked: list[str] = []

    def _which(name: str) -> str:
        asked.append(name)
        return f"C:/from-path/{name}.exe"

    monkeypatch.setattr(ffmpeg_mod.shutil, "which", _which)

    assert resolve_binary("ffprobe") == ("C:/from-path/ffprobe.exe", "path")
    assert asked == ["ffprobe"]


def test_ffprobe_is_resolved_out_of_the_same_directory_as_ffmpeg(tmp_path: Path) -> None:
    configured = tmp_path / "configured"
    _make_binary(configured, "ffmpeg")
    expected = _make_binary(configured, "ffprobe")

    found, source = resolve_binary("ffprobe", str(configured))

    assert source == "configured"
    assert Path(found or "") == expected


# ---------------------------------------------------------------- 2. 薄壳与 source


def test_find_binary_is_only_a_thin_shell_over_resolve_binary(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """解析规则只有一份：`find_binary` 不许自己再写一套判断。"""
    seen: list[tuple[str, object]] = []

    def _fake(name: str, prefer_dir: object = None) -> tuple[str, str]:
        seen.append((name, prefer_dir))
        return "C:/sentinel/ffmpeg.exe", "bundled"

    monkeypatch.setattr(ffmpeg_mod, "resolve_binary", _fake)

    assert find_binary("ffmpeg", "C:/prefer") == "C:/sentinel/ffmpeg.exe"
    assert seen == [("ffmpeg", "C:/prefer")]


def test_find_binary_and_resolve_binary_agree_on_the_same_directory(tmp_path: Path) -> None:
    configured = tmp_path / "configured"
    expected = _make_binary(configured, "ffmpeg")

    assert find_binary("ffmpeg", str(configured)) == str(expected)
    assert resolve_binary("ffmpeg", str(configured))[0] == str(expected)


def test_ffmpeg_source_reads_the_second_half_of_the_same_resolution(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """`source` 必须来自 `resolve_binary`，不能另写一份判断（两份迟早不一致）。"""
    monkeypatch.setattr(
        ffmpeg_mod,
        "resolve_binary",
        lambda _name, _prefer=None: ("C:/x/ffmpeg.exe", "bundled"),
    )

    assert FFmpeg().source == "bundled"


def test_ffmpeg_source_reports_configured_for_a_real_directory(tmp_path: Path) -> None:
    configured = tmp_path / "configured"
    _make_binary(configured, "ffmpeg")

    assert FFmpeg(prefer_dir=str(configured)).source == "configured"


def test_ffmpeg_source_reports_missing_when_nothing_resolves(clean_lookup: None) -> None:
    assert FFmpeg().source == "missing"


def test_ffmpeg_source_and_ffmpeg_property_describe_the_same_binary(tmp_path: Path) -> None:
    configured = tmp_path / "configured"
    expected = _make_binary(configured, "ffmpeg")
    instance = FFmpeg(prefer_dir=str(configured))

    assert instance.source == "configured"
    assert Path(instance.ffmpeg or "") == expected


# ---------------------------------------------------------------- 3. 直指 exe 的两种含义


def test_a_direct_exe_path_only_matches_when_it_is_the_binary_being_looked_for(
    tmp_path: Path,
) -> None:
    """`prefer_dir` 指向 `ffmpeg.exe` 时，找 `ffprobe` 必须落到同目录的 `ffprobe.exe`。

    回归现场：`storage.ffmpeg_dir` 被配成 `C:\\tools\\ffmpeg.exe` 这种直指 exe 的形状时，
    旧写法 `if Path(raw).is_file(): return raw` 会把 **ffmpeg.exe 当成 ffprobe 返回**，
    随后 `ffprobe -print_format json` 必炸，报错还长得像"用户装的 ffprobe 坏了"。
    """
    configured = tmp_path / "configured"
    ffmpeg_exe = _make_binary(configured, "ffmpeg")
    expected = _make_binary(configured, "ffprobe")

    found, source = resolve_binary("ffprobe", str(ffmpeg_exe))

    assert source == "configured"
    assert Path(found or "") == expected
    assert Path(found or "") != ffmpeg_exe


def test_a_direct_exe_path_never_stands_in_for_a_different_binary(
    tmp_path: Path, clean_lookup: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """同目录**没有** `ffprobe.exe` 时，也绝不能把 `ffmpeg.exe` 交出去当 ffprobe。

    必须正常往下走：bundled 里有就取 bundled。断言同时写"不等于那个 exe"与"等于 bundled"，
    前一截盯住"张冠李戴"，后一截盯住"回退真的发生了"（只写前一截的话，返回 None 也能过）。
    """
    configured = tmp_path / "configured"
    ffmpeg_exe = _make_binary(configured, "ffmpeg")
    bundled = _make_binary(tmp_path / "bundled", "ffprobe")
    monkeypatch.setenv(BUNDLED_FFMPEG_ENV, str(tmp_path / "bundled"))

    found, source = resolve_binary("ffprobe", str(ffmpeg_exe))

    assert Path(found or "") != ffmpeg_exe
    assert source == "bundled"
    assert Path(found or "") == bundled


def test_a_direct_exe_path_whose_sibling_is_absent_still_reports_missing(
    tmp_path: Path, clean_lookup: None
) -> None:
    """一路都没有时如实报 missing，不许拿那个不对的文件凑一个"配置好了"。"""
    configured = tmp_path / "configured"
    ffmpeg_exe = _make_binary(configured, "ffmpeg")

    found, source = resolve_binary("ffprobe", str(ffmpeg_exe))

    assert found is None
    assert source == "missing"


def test_a_direct_exe_path_still_works_for_the_binary_it_actually_names(tmp_path: Path) -> None:
    """反向对照：合法直指 exe 不能被这次修复打断。"""
    exe = _make_binary(tmp_path / "configured", "ffmpeg")

    found, source = resolve_binary("ffmpeg", str(exe))

    assert source == "configured"
    assert Path(found or "") == exe


def test_the_name_match_ignores_case_and_the_windows_exe_suffix(tmp_path: Path) -> None:
    """`FFMPEG.EXE` 这种大小写也认；判据是文件名，不是整条路径的字符串比较。"""
    configured = tmp_path / "configured"
    configured.mkdir(parents=True, exist_ok=True)
    upper = configured / _exe_name("ffmpeg").upper()
    upper.write_bytes(b"fake-binary")

    found, source = resolve_binary("ffmpeg", str(upper))

    assert source == "configured"
    assert Path(found or "") == upper
