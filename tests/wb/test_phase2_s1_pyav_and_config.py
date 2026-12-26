"""S1-C/D：`load_audio` 的零依赖解耦 + 两个配置键。

这一组钉的是三件事，每件都在"看起来正常、实际跑歪"的地方踩过：

1. **`load_audio` 永不返回路径字符串**。旧实现把非标准音频的 `path` 直接交回给
   引擎，那边转头去 `av.open`——PyAV 一旦不在，这条路就是死的。现在非标准格式
   一律经 FFmpeg 规整成 16k 单声道 float32 数组；找不到 FFmpeg 就抛清楚的话，
   绝不静默退回 `str`。
2. **`transcriber` 透传 `ffmpeg_dir`**，且必须是 `str`（spec 会整体 JSON 序列化
   给子进程）。空目录要传空串而不是 `None`。
3. **`transcribe.model_mirror` / `download.yt_dlp_path`** 的默认值、校验、
   以及镜像源在**同一进程内**切换不被旧 `HF_ENDPOINT` 锁死。

**`ensure_av_stub()` 那一整节已经撤了**（Batch 3）：它不是"没测到"，是**问题本身
不存在了**。那个 stub 存在的唯一理由是 `faster_whisper` 在 import 期就 `import av`，
没有 PyAV 的机器会在 import 阶段炸掉、用户只看到"转录失败"。CrispASR 是一个独立的
可执行文件，音频解码在它自己进程里，父进程根本不 import `av`——留着 stub 等于给一个
不存在的依赖打补丁，还顺带把"我们依赖 PyAV"这个已经假了的事实写进代码。

不需要真实 FFmpeg / 真实模型 / 网络：假二进制、假 `snapshot_download`、
`tmp_path` 里造文件。
"""

from __future__ import annotations

import json
import sys
import wave
from pathlib import Path

import pytest

from video_workbench import config as config_mod
from video_workbench.app.errors import WBError
from video_workbench.infra import models as models_mod
from video_workbench.workers import asr_worker as W

# ----------------------------------------------------------------- 夹具


def _wav(path: Path, *, seconds: float = 0.5, rate: int = 16000, channels: int = 1) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(channels)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes(b"\x00\x10" * (int(rate * seconds) * channels))
    return path


def _fake_ffmpeg_dir(tmp_path: Path) -> Path:
    """造一个目录，里面有一个能被 `find_binary` 认出来的 ffmpeg 占位。"""
    folder = tmp_path / "tools"
    folder.mkdir(parents=True, exist_ok=True)
    exe = folder / ("ffmpeg.exe" if sys.platform == "win32" else "ffmpeg")
    exe.write_bytes(b"fake")
    return folder


# ------------------------------------------------- 一、PyAV 依赖已彻底撤除


def test_the_worker_no_longer_imports_pyav_or_faster_whisper():
    """**父进程一行 `av` / `faster_whisper` 都不 import。**

    这条是「撤掉 stub」那一节的替代品，也是它的**反面**：
    stub 那节断言「没有 av 时也能起」，这节断言「根本不需要 av」。
    两者不是同一件事——前者会让人以为依赖还在，只是被兜住了。

    扫的是**代码行**，不是注释：`asr_worker` 里保留了几句解释「为什么不再需要
    PyAV」的注释，那是给下一个人看的护栏，不该被这条判据逼着删。
    """
    source = Path(W.__file__).read_text(encoding="utf-8")
    code = "\n".join(line.split("#", 1)[0] for line in source.splitlines())
    for banned in ("import av", "import faster_whisper", "from av ", "from faster_whisper"):
        assert banned not in code, f"asr_worker 的代码行里还有 {banned!r}"


def test_the_av_stub_is_gone():
    """`ensure_av_stub` 这个函数本身**不许回来**。

    它唯一的存在理由是 `faster_whisper` 在 import 期就 `import av`。CrispASR 是独立
    可执行文件，音频解码在它自己进程里，父进程不碰 `av`。留着它就是给一个不存在的
    依赖打补丁，还会让后来者以为「我们依赖 PyAV，只是兜住了」。
    """
    assert not hasattr(W, "ensure_av_stub"), "ensure_av_stub 回来了：它兜的是一个已经不存在的依赖"


# ------------------------------------------------- 二、load_audio 不再返回 str


def test_load_audio_standard_wav_uses_wave_no_ffmpeg(tmp_path: Path):
    """标准 16k 单声道 WAV 走零依赖 `wave`，不该碰 FFmpeg。"""
    audio = _wav(tmp_path / "std.wav", seconds=0.5)

    def boom(*_a, **_kw):
        raise AssertionError("标准 WAV 不该调 FFmpeg")

    import video_workbench.workers.asr_worker as mod

    original = mod.subprocess.run
    mod.subprocess.run = boom
    try:
        out = W.load_audio(str(audio))
    finally:
        mod.subprocess.run = original

    assert not isinstance(out, str)
    assert out.dtype.name == "float32"
    assert out.shape[0] == 8000


def test_load_audio_non_standard_wav_goes_through_ffmpeg(tmp_path: Path, monkeypatch):
    """44.1k 立体声 WAV 不是标准格式：必须经 FFmpeg 规整，且**返回数组不是路径**。"""
    audio = _wav(tmp_path / "weird.wav", seconds=0.5, rate=44100, channels=2)
    tools = _fake_ffmpeg_dir(tmp_path)
    seen: list[list[str]] = []

    class _Proc:
        returncode = 0
        stdout = b"\x00\x00" * 16000
        stderr = b""

    def fake_run(argv, **_kw):
        seen.append(list(argv))
        return _Proc()

    monkeypatch.setattr(W.subprocess, "run", fake_run)
    out = W.load_audio(str(audio), ffmpeg_dir=str(tools))

    assert not isinstance(out, str), "旧实现返回 str，转头让 faster-whisper 调 av.open"
    assert out.dtype.name == "float32"
    assert out.shape[0] == 16000
    assert seen, "非标准格式必须真的调一次 FFmpeg"
    argv = seen[0]
    assert "16000" in argv and "s16le" in argv, argv
    assert str(tools) in argv[0] or str(tools) in " ".join(argv), "要用传进来的目录里的 ffmpeg"


def test_load_audio_missing_ffmpeg_raises_clear_error(tmp_path: Path, monkeypatch):
    """没有 FFmpeg + 非标准格式：给人话，绝不静默退回路径字符串。"""
    import video_workbench.infra.ffmpeg as ffmpeg_mod

    audio = tmp_path / "a.mp3"
    audio.write_bytes(b"not a wav")
    monkeypatch.setattr(ffmpeg_mod, "find_binary", lambda *_a, **_kw: None)
    monkeypatch.setattr(ffmpeg_mod.shutil, "which", lambda _n: None)
    monkeypatch.delenv(ffmpeg_mod.BUNDLED_FFMPEG_ENV, raising=False)

    with pytest.raises(RuntimeError) as info:
        W.load_audio(str(audio))
    message = str(info.value)
    assert "FFmpeg" in message
    assert "PyAV" not in message, "缺 FFmpeg 的报错不该提 PyAV，用户看不懂"


def test_load_audio_ffmpeg_failure_reports_stderr_tail(tmp_path: Path, monkeypatch):
    """FFmpeg 退出码非 0 时把 stderr 末行带出来，别只报"失败了"。"""
    audio = tmp_path / "bad.mp3"
    audio.write_bytes(b"garbage")
    tools = _fake_ffmpeg_dir(tmp_path)

    class _Proc:
        returncode = 1
        stdout = b""
        stderr = "line one\nError opening input files: Invalid data found\n".encode()

    monkeypatch.setattr(W.subprocess, "run", lambda argv, **_kw: _Proc())
    with pytest.raises(RuntimeError) as info:
        W.load_audio(str(audio), ffmpeg_dir=str(tools))
    assert "Invalid data found" in str(info.value)


# --------------------------------- 二·补：FFmpeg 子进程要低优先级且不弹窗


class _OkProc:
    """假子进程：成功、空 stdout，只为把 kwargs 录下来。"""

    returncode = 0
    stdout = b""
    stderr = b""


def _run_normalize_and_capture(tmp_path: Path, monkeypatch) -> dict:
    """调一次 `_normalize_with_ffmpeg`，把传给 `subprocess.run` 的 kwargs 录回来。"""
    audio = tmp_path / "src.mp3"
    audio.write_bytes(b"not a wav")
    tools = _fake_ffmpeg_dir(tmp_path)
    captured: dict = {}

    def fake_run(argv, **kwargs):
        captured["argv"] = list(argv)
        captured.update(kwargs)
        return _OkProc()

    monkeypatch.setattr(W.subprocess, "run", fake_run)
    W._normalize_with_ffmpeg(str(audio), str(tools))
    return captured


def test_normalize_applies_pts_resync_filter(tmp_path, monkeypatch):
    from video_workbench.core import audio_mix

    captured = _run_normalize_and_capture(tmp_path, monkeypatch)
    argv = captured["argv"]
    assert argv[argv.index("-af") + 1] == audio_mix.resync_filter(16000)


def test_normalize_forwards_whatever_low_priority_flags_returns(tmp_path: Path, monkeypatch):
    """缺陷 4：漏传 creationflags 会让 Windows 闪黑框并抢前台 CPU。

    这里只钉「helper 的返回值被原样送进 `subprocess.run`」——不自己算位。
    位本身归 `test_low_priority_flags_carry_no_window_and_below_normal`（只在
    Windows 上成立），两半分开才不会在非 Windows CI 上假红。
    """
    from video_workbench.infra import resources as resources_mod

    monkeypatch.setattr(W, "_is_windows", lambda: True)
    monkeypatch.setattr(resources_mod, "low_priority_flags", lambda *_a, **_k: 0x0A0B)
    captured = _run_normalize_and_capture(tmp_path, monkeypatch)

    assert "creationflags" in captured, f"没传 creationflags：{sorted(captured)}"
    assert captured["creationflags"] == 0x0A0B, captured["creationflags"]


@pytest.mark.skipif(not sys.platform.startswith("win"), reason="Windows 专属标志位")
def test_low_priority_flags_carry_no_window_and_below_normal():
    """真机上的两个位都要在：CREATE_NO_WINDOW 管黑框，BELOW_NORMAL 管抢 CPU。"""
    flags = W._ffmpeg_creationflags()
    assert flags & int(W.subprocess.CREATE_NO_WINDOW), (
        f"creationflags={flags:#x} 缺 CREATE_NO_WINDOW"
    )
    assert flags & int(W.subprocess.BELOW_NORMAL_PRIORITY_CLASS), (
        f"creationflags={flags:#x} 缺 BELOW_NORMAL_PRIORITY_CLASS"
    )


def test_normalize_passes_zero_creationflags_off_windows(tmp_path: Path, monkeypatch):
    """非 Windows 必须恰好是 0：否则 Linux/mac CI 上传这两面会 TypeError。"""
    monkeypatch.setattr(W, "_is_windows", lambda: False)
    captured = _run_normalize_and_capture(tmp_path, monkeypatch)

    assert captured.get("creationflags") == 0, captured.get("creationflags")


def test_creationflags_helper_is_zero_off_windows_without_touching_resources(monkeypatch):
    """非 Windows 分支不该去 import resources：钉住早返回，别让它在别的平台炸。"""
    monkeypatch.setattr(W, "_is_windows", lambda: False)
    assert W._ffmpeg_creationflags() == 0


def test_load_audio_empty_ffmpeg_dir_is_tolerated(tmp_path: Path):
    """空串（未配置）要能正常跑：内部按"没传"处理，走自动探测。"""
    audio = _wav(tmp_path / "std2.wav", seconds=0.25)
    out = W.load_audio(str(audio), ffmpeg_dir="")
    assert not isinstance(out, str)
    assert out.dtype.name == "float32"


# ------------------------------------------------- 三、transcriber 透传 ffmpeg_dir


def test_transcriber_spec_carries_ffmpeg_dir(tmp_path: Path):
    """`spec["ffmpeg_dir"]` 必须来自 `ffmpeg.prefer_dir`，且是 str。"""
    from video_workbench.core import transcriber as t

    captured: list[dict] = []

    class _FF:
        prefer_dir = str(tmp_path / "tools")

        def extract_audio(self, src, dest, **_kw):
            Path(dest).parent.mkdir(parents=True, exist_ok=True)
            Path(dest).write_bytes(b"RIFF0000WAVE" + b"x" * 1024)
            return Path(dest)

    handler = t.make_transcribe_handler(
        repo=_repo(tmp_path),
        models_root=_models(tmp_path),
        cfg=_cfg(),
        ff=_FF(),
        runner=lambda spec, on_event, cancel: captured.append(dict(spec)) or _write(spec),
    )
    handler(_ctx(), {"project_id": _project(tmp_path)})

    assert captured, "runner 没被调用"
    assert captured[0]["ffmpeg_dir"] == str(tmp_path / "tools")
    assert isinstance(captured[0]["ffmpeg_dir"], str), "spec 要 JSON 序列化，不能是 Path/None"


def test_transcriber_spec_ffmpeg_dir_is_empty_string_when_unset(tmp_path: Path):
    """未配置时传空串，**不是 None**——worker 侧 `if ffmpeg_dir:` 靠这个兜底。"""
    from video_workbench.core import transcriber as t

    captured: list[dict] = []

    class _FF:
        prefer_dir = None

        def extract_audio(self, src, dest, **_kw):
            Path(dest).parent.mkdir(parents=True, exist_ok=True)
            Path(dest).write_bytes(b"RIFF0000WAVE" + b"x" * 1024)
            return Path(dest)

    handler = t.make_transcribe_handler(
        repo=_repo(tmp_path),
        models_root=_models(tmp_path),
        cfg=_cfg(),
        ff=_FF(),
        runner=lambda spec, on_event, cancel: captured.append(dict(spec)) or _write(spec),
    )
    handler(_ctx(), {"project_id": _project(tmp_path)})

    assert captured[0]["ffmpeg_dir"] == ""
    assert captured[0]["ffmpeg_dir"] is not None


def test_transcriber_spec_is_json_serializable(tmp_path: Path):
    """整份 spec 要能 json.dumps：`_default_runner` 就是把它写进临时文件。"""
    from video_workbench.core import transcriber as t

    captured: list[dict] = []

    class _FF:
        prefer_dir = str(tmp_path / "tools")

        def extract_audio(self, src, dest, **_kw):
            Path(dest).parent.mkdir(parents=True, exist_ok=True)
            Path(dest).write_bytes(b"RIFF0000WAVE" + b"x" * 1024)
            return Path(dest)

    handler = t.make_transcribe_handler(
        repo=_repo(tmp_path),
        models_root=_models(tmp_path),
        cfg=_cfg(),
        ff=_FF(),
        runner=lambda spec, on_event, cancel: captured.append(dict(spec)) or _write(spec),
    )
    handler(_ctx(), {"project_id": _project(tmp_path)})
    json.dumps(captured[0], ensure_ascii=False)


# ------------------------------------------------- 四、config 新增两个键


def test_model_mirror_defaults_to_mirror():
    cfg = config_mod.WorkbenchConfig()
    assert cfg.transcribe.model_mirror == "mirror"
    assert config_mod.MODEL_MIRRORS == ("mirror", "official")


def test_model_mirror_accepts_official_and_persists(tmp_path: Path):
    cfg = config_mod.WorkbenchConfig()
    cfg.apply({"transcribe": {"model_mirror": "official"}})
    assert cfg.transcribe.model_mirror == "official"

    target = tmp_path / "workbench.json"
    cfg.save(str(target))
    reread = config_mod.WorkbenchConfig.load(str(target))
    assert reread.transcribe.model_mirror == "official"


def test_model_mirror_rejects_unknown_value():
    cfg = config_mod.WorkbenchConfig()
    with pytest.raises(WBError) as info:
        cfg.apply({"transcribe": {"model_mirror": "huggingface"}})
    assert info.value.code == "VALIDATION"
    assert cfg.transcribe.model_mirror == "mirror", "失败要整体回滚"


def test_yt_dlp_path_defaults_to_empty():
    assert config_mod.WorkbenchConfig().download.yt_dlp_path == ""


def test_yt_dlp_path_strips_and_persists(tmp_path: Path):
    cfg = config_mod.WorkbenchConfig()
    cfg.apply({"download": {"yt_dlp_path": "  C:/tools/yt-dlp.exe  "}})
    assert cfg.download.yt_dlp_path == "C:/tools/yt-dlp.exe"

    target = tmp_path / "workbench.json"
    cfg.save(str(target))
    assert config_mod.WorkbenchConfig.load(str(target)).download.yt_dlp_path == (
        "C:/tools/yt-dlp.exe"
    )


def test_yt_dlp_path_none_becomes_empty_string():
    """设置页把没填的输入框传成 None 很常见，别让它变成 "None" 字符串。"""
    cfg = config_mod.WorkbenchConfig()
    cfg.apply({"download": {"yt_dlp_path": None}})
    assert cfg.download.yt_dlp_path == ""


def test_yt_dlp_path_rejects_non_string():
    cfg = config_mod.WorkbenchConfig()
    with pytest.raises(WBError) as info:
        cfg.apply({"download": {"yt_dlp_path": 123}})
    assert info.value.code == "VALIDATION"


# ------------------------------------------------- 五、HF 端点与同进程切换


def test_hf_endpoint_defaults(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("HF_ENDPOINT", raising=False)
    assert models_mod._hf_endpoint() == models_mod.HF_MIRROR_ENDPOINT
    assert models_mod._hf_endpoint("mirror") == models_mod.HF_MIRROR_ENDPOINT
    assert models_mod._hf_endpoint("official") == models_mod.HF_OFFICIAL_ENDPOINT


def test_hf_endpoint_env_wins(monkeypatch: pytest.MonkeyPatch):
    """用户显式设了 `HF_ENDPOINT` 就始终尊重它，两种 mirror 值都一样。"""
    monkeypatch.setenv("HF_ENDPOINT", "https://example.test/hf")
    assert models_mod._hf_endpoint("mirror") == "https://example.test/hf"
    assert models_mod._hf_endpoint("official") == "https://example.test/hf"


def _spy_download(monkeypatch: pytest.MonkeyPatch) -> list[list[str]]:
    """把真正的 HTTP 腿换成记账函数，记下**每一次**拿到的候选 URL 列表。

    下载腿现在是 ``http_download.download_file(urls, target, ...)``——单文件直连，
    不再走 ``huggingface_hub.snapshot_download``。所以桩必须打在 URL 层：
    只 patch 我们自己的 ``_snapshot_download`` 是打不到的（它已经不存在了），
    而 patch ``_files_ok`` 会让「已缓存」那条早返回吃掉整条分支，记到的永远是空表。
    """
    seen: list[list[str]] = []

    def fake_download(urls, target, **kwargs):
        seen.append(list(urls))
        Path(target).parent.mkdir(parents=True, exist_ok=True)
        # **必须写到声明大小**：下载腿收尾会 `_files_ok` 复核（≥95%），写小了
        # 会变成 NETWORK「模型下载不完整」，而那个报错看起来像下载器坏了。
        expected = int(kwargs.get("expected_bytes") or 0)
        with open(target, "wb") as handle:
            handle.truncate(expected)

    monkeypatch.setattr(models_mod.http_download, "download_file", fake_download)
    return seen


def test_download_switches_mirror_in_same_process(tmp_path: Path, monkeypatch):
    """**关键回归**：旧实现写 `os.environ["HF_ENDPOINT"]`，同一进程内切

    mirror → official 会读到上一次自己写进去的值，切不动。现在端点只作为参数
    流进 URL 拼装，进程环境始终干净。
    """
    monkeypatch.delenv("HF_ENDPOINT", raising=False)
    seen = _spy_download(monkeypatch)

    models_mod.download(tmp_path / "m1", "base", model_mirror="mirror")
    models_mod.download(tmp_path / "m2", "base", model_mirror="official")
    models_mod.download(tmp_path / "m3", "base", model_mirror="mirror")

    # 每次下载会走**两个**条目（主权 + silero-vad 伴生），所以是 6 而不是 3。
    assert len(seen) == 6, "三次下载都该真的走到 HTTP 腿"
    # 每两次一组的**第一个**候选就是该次配置的主端点。
    for group, expected in enumerate(
        [
            models_mod.HF_MIRROR_ENDPOINT,
            models_mod.HF_OFFICIAL_ENDPOINT,
            models_mod.HF_MIRROR_ENDPOINT,
        ]
    ):
        assert seen[group * 2][0].startswith(expected), (
            f"第 {group + 1} 次下载的主端点不对：{seen[group * 2][0]}"
        )
    assert "HF_ENDPOINT" not in __import__("os").environ, "不许偷偷写进程环境变量"


def test_hf_file_urls_puts_the_env_endpoint_first(monkeypatch: pytest.MonkeyPatch):
    """显式 ``HF_ENDPOINT`` 永远排第一——那是排障时最后的手段。

    旧用例 patch 的是上游 ``huggingface_hub.snapshot_download`` 的 ``endpoint=``
    kwarg；现在没有那个 kwarg 了，端点直接进 URL。判据跟着挪到 URL 首位。
    """
    monkeypatch.setenv("HF_ENDPOINT", "https://example.test/hf")
    urls = models_mod.http_download.hf_file_urls("org/repo", "w.bin")
    assert urls[0].startswith("https://example.test/hf")
    assert any(models_mod.HF_MIRROR_ENDPOINT in item for item in urls)
    assert any(models_mod.HF_OFFICIAL_ENDPOINT in item for item in urls)


def test_download_defaults_to_mirror(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("HF_ENDPOINT", raising=False)
    seen = _spy_download(monkeypatch)

    models_mod.download(tmp_path / "m", "base")
    assert seen[0][0].startswith(models_mod.HF_MIRROR_ENDPOINT)


# ------------------------------------------------- 六、find_ytdlp / 透传


def test_find_ytdlp_uses_configured_path(tmp_path: Path):
    from video_workbench.core import downloader as d

    exe = tmp_path / "yt-dlp.exe"
    exe.write_bytes(b"MZ")
    assert d.find_ytdlp(str(exe)) == str(exe)


def test_find_ytdlp_expands_home_and_env(tmp_path: Path, monkeypatch):
    from video_workbench.core import downloader as d

    exe = tmp_path / "yt-dlp.exe"
    exe.write_bytes(b"MZ")
    monkeypatch.setenv("WB_TEST_YTDLP", str(exe))
    assert d.find_ytdlp("%WB_TEST_YTDLP%") == str(exe)

    # `~` 也要展开：用户从教程里抄来的写法常带波浪号
    home = tmp_path / "home"
    home.mkdir()
    (home / "yt-dlp.exe").write_bytes(b"MZ")
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("HOME", str(home))
    assert d.find_ytdlp("~/yt-dlp.exe") == str(home / "yt-dlp.exe")


def test_find_ytdlp_raises_on_missing_configured_path(tmp_path: Path):
    """用户填错路径要立刻报，不许静默退回内置 yt-dlp。"""
    from video_workbench.core import downloader as d

    with pytest.raises(WBError) as info:
        d.find_ytdlp(str(tmp_path / "nope.exe"))
    assert info.value.code == "DEPENDENCY_MISSING"
    assert "nope.exe" in str(info.value)


def test_find_ytdlp_empty_falls_back(monkeypatch: pytest.MonkeyPatch):
    """空值保持既有查找链，不许因为新参数把老行为改掉。"""
    from video_workbench.core import downloader as d

    monkeypatch.setattr(d.shutil, "which", lambda name: f"/fake/{name}")
    assert d.find_ytdlp("") == "/fake/yt-dlp"


def test_youtube_client_forwards_yt_dlp_path(monkeypatch: pytest.MonkeyPatch):
    from video_workbench.core import youtube as y

    seen: list[str] = []

    def fake_run(args, *, timeout=90, yt_dlp_path=""):
        seen.append(yt_dlp_path)
        return {"id": "dQw4w9WgXcQ", "title": "t"}

    monkeypatch.setattr(y, "_run_json", fake_run)
    client = y.YouTubeClient(yt_dlp_path="C:/custom/yt-dlp.exe")
    assert client.yt_dlp_path == "C:/custom/yt-dlp.exe"
    client.probe("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
    assert seen == ["C:/custom/yt-dlp.exe"], "probe 必须把配置路径交给 _run_json"


def test_resolver_forwards_yt_dlp_path(monkeypatch: pytest.MonkeyPatch):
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


# ------------------------------------------------- 小夹具


class _Ctx:
    def progress(self, *_a, **_kw):
        pass

    def log(self, *_a, **_kw):
        pass

    def should_cancel(self):
        return False

    def check_cancel(self):
        pass


def _ctx():
    return _Ctx()


def _cfg():
    return type(
        "C",
        (),
        {
            "model": "base",
            "language": "zh",
            "device": "cpu",
            "compute_type": "int8",
        },
    )()


def _make_model(root: Path, name: str) -> None:
    """按新版布局造一份「已下载」的权重（含全部伴生组件）。

    ``_files_ok`` 判的是「文件在、且不小于声明大小的 95%」，所以只要造出正确
    文件名并用 ``truncate`` 撑到声明大小即可（稀疏文件，不真占盘）。伴生组件必须
    一起造：``is_downloaded`` 要求主模型 + 全部伴生都齐。
    """
    found = models_mod.spec(name)
    for item in (found.name, *found.companions):
        one = models_mod.spec(item)
        target = models_mod.model_file_path(root, one.name)
        target.parent.mkdir(parents=True, exist_ok=True)
        with open(target, "wb") as handle:
            handle.truncate(one.size_bytes)


def _models(tmp_path: Path) -> Path:
    root = tmp_path / "models"
    _make_model(root, "base")
    return root


def _repo(tmp_path: Path):
    from video_workbench.infra.db import open_and_migrate
    from video_workbench.infra.repo import Repo

    return Repo(open_and_migrate(str(tmp_path / "wb.db")))


def _project(tmp_path: Path) -> str:
    repo = _repo(tmp_path)
    root = tmp_path / "media" / "UP" / "T"
    root.mkdir(parents=True, exist_ok=True)
    (root / "source.mp4").write_bytes(b"fake")
    project = repo.project_create(
        title="T", up_name="UP", root_dir=str(root), stage="downloaded", status="ready"
    )
    repo.asset_upsert(
        project["id"],
        "source",
        str(root / "source.mp4"),
        bytes=4,
        duration_ms=60_000,
        status="ready",
    )
    return project["id"]


def _write(spec: dict) -> int:
    from pathlib import Path as _P

    payload = {
        "language": "zh",
        "duration_ms": 1000,
        "segments": [{"id": "s1", "start": 0.0, "end": 1.0, "text": "hi", "words": []}],
        "notes": [],
    }
    _P(spec["out_json"]).write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    _P(spec["out_srt"]).write_text("1\n00:00:00,000 --> 00:00:01,000\nhi\n", encoding="utf-8")
    # `_default_runner` 的返回值是子进程退出码，不是解析结果
    return 0
