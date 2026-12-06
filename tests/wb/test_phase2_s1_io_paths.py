"""S1-A3 + S1-D3：I/O 侧只认一份解析真源，配置路径不许静默回落。

三件事，每件都对应一条"看起来正常、实际跑的是别人那份"的故障：

1. **FFmpeg 从哪来**。`onboard.ffmpeg_path` 以前自己写了一遍三段探测，
   `downloader.ffmpeg_location` 又写了一遍 `shutil.which`。两份答案在
   "配置里指了目录、但目录里没有 exe" 和 "内置目录里躺着 LGPL 构建" 这两处必然分叉：
   设置页说找到了，yt-dlp 合并时却说没有 ffmpeg。现在两边都走
   `infra.ffmpeg.resolve_binary`，这里钉的是**它真的被走了**（而不是又长回一份）。
2. **`ffmpeg_source` 的四档**。界面要能说清"用的是你指的那份"还是"安装包内置那份"，
   所以来源必须可判；同时不许出现"有路径但来源是 missing"这种自相矛盾。
3. **`download.yt_dlp_path` 填错必须当场失败**。留空保持历史查找链（内置/PATH/模块），
   非空则交给 `find_ytdlp` 严格解析：文件不在就抛 `DEPENDENCY_MISSING`。
   静默退回 PATH 上那个旧版本是这条链路最贵的错——用户明明填了路径，跑的还是别的 exe。

不需要真实二进制：全部在 `tmp_path` 里造假文件 + monkeypatch `shutil.which` / 环境变量。
"""

from __future__ import annotations

import os
from pathlib import Path
from types import SimpleNamespace

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core import downloader as D
from video_workbench.core import onboard
from video_workbench.infra import ffmpeg as ffmpeg_mod
from video_workbench.infra.ffmpeg import BUNDLED_FFMPEG_ENV


def _exe_name(name: str) -> str:
    """Windows 上 `_binary_in` 补 `.exe`，用例要造出它真正会找的那个文件名。"""
    return f"{name}.exe" if os.name == "nt" else name


def _make_binary(directory: Path, name: str) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / _exe_name(name)
    path.write_bytes(b"fake-binary")
    return path


def _cfg(*, ffmpeg_dir: str = "") -> SimpleNamespace:
    """够 `report()` 走完六项的最小配置：只带它真读的字段。

    `llm` / `transcribe` / `ui` 是另外两项体检（llm、bili）要用的，这里给空值即可
    ——本文件不测它们，但 `report()` 会把六项都跑一遍。
    """
    return SimpleNamespace(
        llm=SimpleNamespace(api_key="", model="deepseek-chat"),
        storage=SimpleNamespace(ffmpeg_dir=ffmpeg_dir, models_root=""),
        transcribe=SimpleNamespace(model="large-v3-turbo"),
        download=SimpleNamespace(ffmpeg_dir=ffmpeg_dir),
        ui=SimpleNamespace(onboarded=False),
    )


@pytest.fixture
def clean_lookup(monkeypatch: pytest.MonkeyPatch) -> None:
    """把"这台机器恰好装了 ffmpeg"关掉，四档优先级才可判。"""
    monkeypatch.delenv(BUNDLED_FFMPEG_ENV, raising=False)
    monkeypatch.setattr(ffmpeg_mod.shutil, "which", lambda _name: None)


@pytest.fixture
def no_real_ffmpeg(monkeypatch: pytest.MonkeyPatch) -> None:
    """下载侧：不让 `download()` 顺手把开发机上的真 ffmpeg 目录塞进命令行。"""
    monkeypatch.setattr(D, "ffmpeg_location", lambda *_a, **_kw: None)


# ------------------------------------------------- 一、内置 FFmpeg 被两边都命中


def test_ffmpeg_location_finds_the_bundled_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, clean_lookup: None
) -> None:
    """打包态注入 `WB_BUNDLED_FFMPEG_DIR` 后，yt-dlp 的 `--ffmpeg-location` 必须指到它。"""
    bundled = tmp_path / "resources" / "ffmpeg" / "bin"
    _make_binary(bundled, "ffmpeg")
    monkeypatch.setenv(BUNDLED_FFMPEG_ENV, str(bundled))

    assert D.ffmpeg_location() == str(bundled)


def test_onboard_ffmpeg_path_finds_the_bundled_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, clean_lookup: None
) -> None:
    """同一个内置目录，体检那侧也要认出来——两处答案是同一份。"""
    bundled = tmp_path / "resources" / "ffmpeg" / "bin"
    exe = _make_binary(bundled, "ffmpeg")
    monkeypatch.setenv(BUNDLED_FFMPEG_ENV, str(bundled))

    assert Path(onboard.ffmpeg_path(_cfg())) == exe


def test_a_configured_directory_wins_over_the_bundled_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, clean_lookup: None
) -> None:
    """用户显式指的目录优先级最高：他装了带硬件编码的完整版就该用他那一份。"""
    configured = tmp_path / "mine"
    expected = _make_binary(configured, "ffmpeg")
    _make_binary(tmp_path / "bundled", "ffmpeg")
    monkeypatch.setenv(BUNDLED_FFMPEG_ENV, str(tmp_path / "bundled"))

    assert Path(onboard.ffmpeg_path(_cfg(ffmpeg_dir=str(configured)))) == expected
    assert D.ffmpeg_location(str(configured)) == str(configured)


def test_ffmpeg_location_refuses_a_bare_name_from_which(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, clean_lookup: None
) -> None:
    """`which` 只回裸名字时 `parent` 是 `.`，传出去就成了 `--ffmpeg-location .`。"""
    monkeypatch.setattr(ffmpeg_mod.shutil, "which", lambda _name: "ffmpeg")

    assert D.ffmpeg_location() is None


# ------------------------------------------------- 二、ffmpeg_source 的四档


def test_ffmpeg_source_reports_configured(tmp_path: Path, clean_lookup: None) -> None:
    configured = tmp_path / "mine"
    _make_binary(configured, "ffmpeg")

    assert onboard.ffmpeg_source(_cfg(ffmpeg_dir=str(configured))) == "configured"


def test_ffmpeg_source_reports_bundled(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, clean_lookup: None
) -> None:
    bundled = tmp_path / "bundled"
    _make_binary(bundled, "ffmpeg")
    monkeypatch.setenv(BUNDLED_FFMPEG_ENV, str(bundled))

    assert onboard.ffmpeg_source(_cfg()) == "bundled"


def test_ffmpeg_source_reports_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, clean_lookup: None
) -> None:
    monkeypatch.setattr(ffmpeg_mod.shutil, "which", lambda _name: str(tmp_path / "ffmpeg"))

    assert onboard.ffmpeg_source(_cfg()) == "path"


def test_ffmpeg_source_reports_missing(clean_lookup: None) -> None:
    assert onboard.ffmpeg_source(_cfg()) == "missing"


def test_ffmpeg_source_never_contradicts_a_path_it_was_handed(
    tmp_path: Path, clean_lookup: None
) -> None:
    """`resolve_binary` 只按名字查；调用方手上已有路径时不许报 missing。

    真实场景：配置里给的是另一块盘上的绝对 exe，`prefer_dir` 那一路能命中；
    但测试会把 `ffmpeg_path` 整个 patch 掉，此时来源仍必须是 configured 而不是 missing
    ——"有路径但来源是 missing"会让界面自相矛盾。
    """
    assert onboard.ffmpeg_source(_cfg(), str(tmp_path / "somewhere" / "ffmpeg.exe")) == "configured"
    assert onboard.ffmpeg_source(_cfg(), "") == "missing"


def test_report_carries_the_ffmpeg_source_without_touching_old_keys(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`source` 是附加键：既有六个键一个都不能动，否则界面与既有断言一起炸。"""
    monkeypatch.setattr(onboard, "webview2_version", lambda: "120.0.2210.144")
    monkeypatch.setattr(
        onboard,
        "model_state",
        lambda _cfg: {"name": "large-v3-turbo", "downloaded": True, "bytes": 1},
    )
    monkeypatch.setattr(onboard, "cached_models", lambda _cfg: [], raising=False)
    monkeypatch.setattr(
        onboard,
        "cuda_state",
        lambda _cfg: {
            "has_nvidia": False,
            "cuda_ready": False,
            "gpu_name": "",
            "reason": "",
            "cpu_threads": 8,
            "dll_dirs": [],
            "cuda_dlls": [],
        },
    )
    bundled = tmp_path / "bundled"
    _make_binary(bundled, "ffmpeg")
    monkeypatch.setenv(BUNDLED_FFMPEG_ENV, str(bundled))
    monkeypatch.setattr(ffmpeg_mod.shutil, "which", lambda _name: None)

    gateway = SimpleNamespace(is_logged_in=lambda: False, identity=lambda: {})
    report = onboard.report(cfg=_cfg(), gateway=gateway)
    step = {s["id"]: s for s in report["steps"]}["ffmpeg"]

    assert step["source"] == "bundled"
    # S2-B 追加了四个语义码键（title_code / detail_code / detail_params / hint_code）。
    # 这里是**逐键相等**而不是"包含"：键集是这条用例真正守的东西——多一个键就要
    # 有人来这里显式承认一次，少一个键也当场红。
    assert set(step) == {
        "id",
        "title",
        "status",
        "detail",
        "hint",
        "action",
        "secondary_action",
        "source",
        "title_code",
        "detail_code",
        "detail_params",
        "hint_code",
    }


# ------------------------------------------------- 三、yt_dlp_path 全链路


def test_find_ytdlp_keeps_the_historical_chain_when_unset(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """留空 = 完全沿用老查找链，新参数不许改掉既有行为。"""
    monkeypatch.setattr(D.shutil, "which", lambda name: f"/fake/{name}")

    assert D.find_ytdlp("") == "/fake/yt-dlp"


def test_find_ytdlp_prefers_the_configured_path(tmp_path: Path) -> None:
    exe = tmp_path / "yt-dlp.exe"
    exe.write_bytes(b"MZ")

    assert D.find_ytdlp(str(exe)) == str(exe)


def test_find_ytdlp_raises_on_a_configured_path_that_is_not_there(tmp_path: Path) -> None:
    """填错路径必须当场失败，不许静默退回 PATH 上那个旧版本。"""
    missing = tmp_path / "nope.exe"

    with pytest.raises(WBError) as info:
        D.find_ytdlp(str(missing))

    assert info.value.code == "DEPENDENCY_MISSING"
    assert "nope.exe" in info.value.message


def test_ytdlp_info_turns_that_error_into_a_readable_hint(tmp_path: Path) -> None:
    """设置页要的是"没找到 + 你填的那个路径有问题"，抛出去只会变成一句内部错误。"""
    missing = tmp_path / "nope.exe"

    info = D.ytdlp_info(str(missing))

    assert info["found"] is False
    assert "nope.exe" in info["hint"]
    assert info["configured"] == str(missing)


def _fake_runner(*, calls: list[list[str]]):
    def run(cmd, cwd, on_line, cancel):
        calls.append(list(cmd))
        (Path(cwd) / "source.mp4").write_bytes(b"x" * 64)
        return 0, ""

    return run


def test_download_uses_the_configured_yt_dlp_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, no_real_ffmpeg: None
) -> None:
    """非空配置值就是实际启动的那个 exe，PATH 上那个不参与。"""
    exe = tmp_path / "custom" / "yt-dlp.exe"
    exe.parent.mkdir(parents=True)
    exe.write_bytes(b"MZ")
    monkeypatch.setattr(D.shutil, "which", lambda name: f"/path/{name}")
    calls: list[list[str]] = []

    D.download(
        url="u", home=tmp_path / "ep", yt_dlp_path=str(exe), runner=_fake_runner(calls=calls)
    )

    assert calls[0][0] == str(exe)


def test_download_fails_loudly_on_a_bad_configured_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, no_real_ffmpeg: None
) -> None:
    """填错路径 = 任务带着清晰原因失败，不是悄悄换一个 exe 继续跑。"""
    monkeypatch.setattr(D.shutil, "which", lambda name: f"/path/{name}")
    calls: list[list[str]] = []

    with pytest.raises(WBError) as info:
        D.download(
            url="u",
            home=tmp_path / "ep",
            yt_dlp_path=str(tmp_path / "nope.exe"),
            runner=_fake_runner(calls=calls),
        )

    assert info.value.code == "DEPENDENCY_MISSING"
    assert calls == [], "解析失败时不许真的起进程"


def test_download_keeps_the_historical_lookup_when_unset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, no_real_ffmpeg: None
) -> None:
    monkeypatch.setattr(D.shutil, "which", lambda name: f"/path/{name}")
    calls: list[list[str]] = []

    D.download(url="u", home=tmp_path / "ep", runner=_fake_runner(calls=calls))

    assert calls[0][0] == "/path/yt-dlp"


def test_youtube_client_is_still_constructible_with_no_arguments() -> None:
    """公开契约：`YouTubeClient()` 必须还能无参构造，新参数只能是尾部默认值。"""
    from video_workbench.core import youtube as y

    client = y.YouTubeClient()

    assert client.yt_dlp_path == ""


def test_youtube_probe_forwards_the_configured_path(monkeypatch: pytest.MonkeyPatch) -> None:
    from video_workbench.core import youtube as y

    seen: list[str] = []

    def fake_run(args, *, timeout=90, yt_dlp_path=""):
        seen.append(yt_dlp_path)
        return {"id": "dQw4w9WgXcQ", "title": "t"}

    monkeypatch.setattr(y, "_run_json", fake_run)

    y.YouTubeClient(yt_dlp_path="C:/custom/yt-dlp.exe").probe(
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
    )

    assert seen == ["C:/custom/yt-dlp.exe"]


def test_resolver_hands_the_configured_path_to_its_client(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from video_workbench.core import resolver as r

    captured: dict = {}

    class _Client:
        def __init__(self, **kw):
            captured.update(kw)

        def resolve(self, _url):
            raise WBError("VALIDATION", "提前退出，只验构造参数")

    monkeypatch.setattr(r.youtube_mod, "YouTubeClient", _Client)
    resolver = r.Resolver(gateway=object(), yt_dlp_path="D:/bin/yt-dlp.exe")
    with pytest.raises(WBError):
        resolver._resolve_youtube("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "raw")

    assert captured.get("yt_dlp_path") == "D:/bin/yt-dlp.exe"


# ------------------------------------------------- 四、worker 传的是原始配置值


class _Ctx:
    def __init__(self) -> None:
        self.logs: list[str] = []

    def progress(self, *_a, **_kw) -> None:
        pass

    def log(self, line: str) -> None:
        self.logs.append(line)

    def should_cancel(self) -> bool:
        return False

    def check_cancel(self) -> None:
        pass


def _worker_payload() -> dict:
    return {
        "item": {
            "bvid": "BV1xx411c7mD",
            "cid": 1001,
            "page": 1,
            "title": "第一讲 · 引论",
            "aid": 42,
        },
        "up_name": "示例UP",
        "collection_title": "方法论合集",
        "quality": "1080P",
    }


def _worker_downloader(calls: list[dict]):
    from video_workbench.core.downloader import DownloadResult

    def run(**kwargs):
        calls.append(kwargs)
        target = Path(kwargs["home"]) / "source.mp4"
        target.write_bytes(b"x" * 64)
        return DownloadResult(path=target, height=1080, format_id="137+140")

    return run


def test_worker_passes_the_raw_config_value_not_the_resolved_binary(
    service, tmp_path: Path
) -> None:
    """`yt_dlp_bin` 排在 `or` 链最前面：传它等于跳过 `find_ytdlp` 的严格校验与展开。

    这是这条链路上最容易写错的一处（两个形参名字只差一个词），所以钉死键名。
    """
    from video_workbench.workers import download_worker as W

    calls: list[dict] = []
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_worker_downloader(calls),
        yt_dlp_path="D:/bin/yt-dlp.exe",
    )

    handler(_Ctx(), _worker_payload())

    assert calls[0]["yt_dlp_path"] == "D:/bin/yt-dlp.exe"
    assert "yt_dlp_bin" not in calls[0]


def test_worker_reads_the_live_config_every_job(service, tmp_path: Path) -> None:
    """设置页改了路径不需要重启：每任务现读一次，与 cookies/proxy 同构。"""
    from video_workbench.workers import download_worker as W

    calls: list[dict] = []
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_worker_downloader(calls),
        yt_dlp_path="D:/stale/yt-dlp.exe",
        download_settings=lambda: SimpleNamespace(yt_dlp_path="E:/live/yt-dlp.exe"),
    )

    handler(_Ctx(), _worker_payload())

    assert calls[0]["yt_dlp_path"] == "E:/live/yt-dlp.exe"


def test_worker_keeps_the_call_shape_when_no_path_is_configured(service, tmp_path: Path) -> None:
    """空值不许塞空串：注入的 downloader 可能是显式签名，多余键会让它当场 TypeError。"""
    from video_workbench.workers import download_worker as W

    calls: list[dict] = []

    def run(**kwargs):
        calls.append(kwargs)
        from video_workbench.core.downloader import DownloadResult

        target = Path(kwargs["home"]) / "source.mp4"
        target.write_bytes(b"x" * 64)
        return DownloadResult(path=target, height=1080, format_id="137+140")

    handler = W.make_download_handler(
        repo=service.repo, media_root=tmp_path / "media", downloader=run
    )

    handler(_Ctx(), _worker_payload())

    assert "yt_dlp_path" not in calls[0]


def test_worker_omits_yt_dlp_path_after_the_live_config_clears_it(service, tmp_path: Path) -> None:
    """设置页把路径删掉 = 回到自动探测。`"" or 旧值` 会把它悄悄钉回启动时那个 exe。"""
    from video_workbench.workers import download_worker as W

    calls: list[dict] = []
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_worker_downloader(calls),
        yt_dlp_path="D:/stale/yt-dlp.exe",
        # 用户在设置页清空：字段还在，值是空串。
        download_settings=lambda: SimpleNamespace(yt_dlp_path=""),
    )

    handler(_Ctx(), _worker_payload())

    assert "yt_dlp_path" not in calls[0]


# ------------------------------------------------- 五、argv 不许按空格截断


def test_a_spaced_executable_path_survives_as_one_argv_entry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, no_real_ffmpeg: None
) -> None:
    """S1 新增的 `download.yt_dlp_path` 一旦落在 Program Files 这种带空格的目录下：

    旧实现是 `cmd[0].split() + cmd[1:] if " " in cmd[0] else cmd`，会把一截路径
    拆成两截，Popen 直接找不到程序。这里钉的是**真的只有一截**。
    """
    exe = tmp_path / "Program Files" / "yt-dlp" / "yt-dlp.exe"
    exe.parent.mkdir(parents=True)
    exe.write_bytes(b"MZ")
    monkeypatch.setattr(D.shutil, "which", lambda name: f"/path/{name}")
    calls: list[list[str]] = []

    D.download(
        url="u", home=tmp_path / "ep", yt_dlp_path=str(exe), runner=_fake_runner(calls=calls)
    )

    assert " " in str(exe), "前提：这个路径本身就带空格，否则这条用例是空转"
    assert calls[0][0] == str(exe)
    assert sum(1 for part in calls[0] if "Program Files" in part) == 1, (
        "整条路径只该占一格；出现两格就是被空格截断了"
    )


def test_the_module_launch_string_still_splits_into_interpreter_and_flag() -> None:
    """反向对照：只有 `<python> -m yt_dlp` / `<python> --ytdlp` 这两种模块启动串该拆。"""
    py = "C:\\Program Files\\Python311\\python.exe"

    assert D.ytdlp_argv(f"{py} -m yt_dlp") == [py, "-m", "yt_dlp"]
    assert D.ytdlp_argv(f'"{py}" --ytdlp') == [py, "--ytdlp"]


def test_download_in_module_mode_builds_the_argv_without_a_spaced_string(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, no_real_ffmpeg: None
) -> None:
    """模块态以前拼 `f"{sys.executable} -m yt_dlp"` 再交给 .split()，解释器路径带空格就崩。

    现在前缀在解析阶段就是列表，与打包态 `--ytdlp` 分支同构。
    """
    monkeypatch.setattr(D.shutil, "which", lambda _name: None)
    monkeypatch.setattr(D, "_module_available", lambda _name: True)
    monkeypatch.setattr(D.sys, "frozen", False, raising=False)
    calls: list[list[str]] = []

    D.download(url="u", home=tmp_path / "ep", runner=_fake_runner(calls=calls))

    assert calls[0][:3] == [D.sys.executable, "-m", "yt_dlp"]


# ------------------------------------------------- 六、FFmpeg 目录透传到 download


def _ffmpeg_dir(tmp_path: Path) -> Path:
    directory = tmp_path / "ffmpeg" / "bin"
    _make_binary(directory, "ffmpeg")
    return directory


def test_worker_passes_the_configured_ffmpeg_directory(service, tmp_path: Path) -> None:
    """只在 storage.ffmpeg_dir 配了 FFmpeg（无内置、无 PATH）的机器：

    不传 `--ffmpeg-location` 就拿不到 ffmpeg，音视频流合并不了。
    """
    from video_workbench.workers import download_worker as W

    directory = _ffmpeg_dir(tmp_path)
    calls: list[dict] = []
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_worker_downloader(calls),
        ffmpeg_dir=str(directory),
    )

    handler(_Ctx(), _worker_payload())

    assert calls[0]["ffmpeg_dir"] == str(directory)


def test_worker_accepts_a_getter_for_the_ffmpeg_directory(service, tmp_path: Path) -> None:
    """设置页改完立刻生效：传 getter 时每任务现取，不在构造时快照。"""
    from video_workbench.workers import download_worker as W

    directory = _ffmpeg_dir(tmp_path)
    calls: list[dict] = []
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_worker_downloader(calls),
        ffmpeg_dir=lambda: str(directory),
    )

    handler(_Ctx(), _worker_payload())

    assert calls[0]["ffmpeg_dir"] == str(directory)


def test_worker_omits_ffmpeg_dir_when_the_directory_has_none(
    service, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """配置目录里没有 ffmpeg 时不塞空值：塞了会把 downloader 自己的兜底链堵死。"""
    from video_workbench.workers import download_worker as W

    monkeypatch.setattr(W.downloader_mod, "ffmpeg_location", lambda *_a, **_kw: None)
    calls: list[dict] = []
    ctx = _Ctx()
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_worker_downloader(calls),
        ffmpeg_dir=str(tmp_path / "empty"),
    )

    handler(ctx, _worker_payload())

    assert "ffmpeg_dir" not in calls[0]
    assert any("[ffmpeg]" in line for line in ctx.logs), "解析失败要留一条日志"


def test_worker_omits_ffmpeg_dir_when_nothing_is_configured(service, tmp_path: Path) -> None:
    """没配就不传：既有 fake downloader 的显式签名不受影响。"""
    from video_workbench.workers import download_worker as W

    calls: list[dict] = []
    handler = W.make_download_handler(
        repo=service.repo, media_root=tmp_path / "media", downloader=_worker_downloader(calls)
    )

    handler(_Ctx(), _worker_payload())

    assert "ffmpeg_dir" not in calls[0]
