"""S1 集成层：`app/service.py` 的单点接线判据。

这些接线全都**看不见**在模块层单测里：形参在模块里加了、调用方没传，行为与改之前
逐字一样，而模块自己的用例照样全绿。所以这里一律驱动真 `WorkbenchService`，
断的是「探测结果被谁拿走了」。

1. 导出队列的一键软编降级（`force_software`）必须拿到**探测出来的软编名**，
   不是 `_encoder_name()` 那个「硬编优先」的结论——本机有 nvenc 时后者是
   `h264_nvenc`，把它写进「已降级到软编」的命令里必然再失败一次；
2. 代理构建同一条注入链；
3. `models.download` 收到 `transcribe.model_mirror`；
4. `make_download_handler` 收到 `download.yt_dlp_path`；
5. 三个 `FFmpeg` 编码透传点只传 `encoder=`，不许硬造 `software_encoder=`
   （它们的降级由 `_run_with_fallback` 内部处理，多传一个键就是拼错的形参）。

「软编名」这一层不真跑 ffmpeg 探测：`detect_software_encoder` 在纯 LGPL 构建上要
起 4 次子进程，单测里那是几十秒的副作用。这里把它换成记账函数——探测本身由
`tests/wb/test_phase2_s1_software_fallback.py` 的真机构建负责。
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

import pytest

from video_workbench.infra.ffmpeg import MediaInfo
from video_workbench.infra.resources import SOFTWARE_ENCODER

#: 仓库根。源码级判据要读产品文件本身，不能只读被 monkeypatch 过的那个替身。
ROOT = Path(__file__).resolve().parents[2]

#: 假的「本机能用的硬编」与「本机能用的软编」。两者必须不同，否则「注入没生效」
#: 会被读成「注入对了」——这是本文件全部判据的判别力来源。
HW_ENCODER = "h264_nvenc"
SOFT_ENCODER = "h264_mf"


def _write_cfg(tmp_path: Path, **overrides: Any) -> Path:
    """写一份最小 workbench.json，允许按段覆盖。"""
    data: dict[str, Any] = {
        "schema_version": 1,
        "ui": {"skin": "ark"},
        "storage": {
            "db_path": str(tmp_path / "data" / "wb.db"),
            "key_path": str(tmp_path / "data" / "key.bin"),
            "media_root": str(tmp_path / "media"),
            "cache_root": str(tmp_path / "cache"),
            "models_root": str(tmp_path / "models"),
            "ffmpeg_dir": str(tmp_path / "tools"),
        },
    }
    for section, values in overrides.items():
        data[section] = values
    for sub in ("data", "media", "cache", "models", "tools"):
        (tmp_path / sub).mkdir(parents=True, exist_ok=True)
    path = tmp_path / "workbench.json"
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return path


@pytest.fixture
def make_service(tmp_path: Path):
    """按需装配真 service；用例结束统一 close。"""
    from video_workbench.app.service import WorkbenchService

    opened: list[Any] = []

    def build(**overrides: Any):
        svc = WorkbenchService(config_path=str(_write_cfg(tmp_path, **overrides)), picker=None)
        opened.append(svc)
        return svc

    try:
        yield build
    finally:
        for svc in opened:
            svc.close()


class FakeCtx:
    """`JobContext` 的最小替身：只实现 handler 真的会碰的那几个方法。"""

    def __init__(self, project_id: str = "") -> None:
        self.project_id = project_id
        self.job_id = "job_test"
        self.steps: list[tuple[Any, Any]] = []
        self.logs: list[str] = []

    def progress(self, value: float | None = None, stage: str | None = None, **_kw: Any) -> None:
        self.steps.append((value, stage))

    def log(self, line: str) -> None:
        self.logs.append(line)

    def should_cancel(self) -> bool:
        return False

    def check_cancel(self) -> None:
        return None

    def register_process(self, proc: Any) -> None:
        return None

    def guard_kwargs(self) -> dict[str, Any]:
        return {"should_cancel": self.should_cancel, "on_proc": self.register_process}


class RecordingFFmpeg:
    """够 `_export_item_job` / `_proxy_job` / `_export_job` 跑完的 FFmpeg 替身。

    `run` 会真写一个非空文件——`_export_item_job` 用 `stat().st_size > 0` 判产物，
    不写文件的话它会在「导出文件没有生成成功」上失败，测不到编码器注入。
    """

    def __init__(self, *, binary: str = "C:/fake/bin/ffmpeg.exe", probe: MediaInfo | None = None):
        self.ffmpeg = binary
        self.ffprobe = binary.replace("ffmpeg", "ffprobe")
        self.commands: list[list[str]] = []
        self.calls: dict[str, dict[str, Any]] = {}
        self._probe = probe or MediaInfo(duration_ms=1000, width=1920, height=1080, has_video=True)

    # -- 被 service 直接调的那几个 -------------------------------------

    def run(self, args: list[str], **kwargs: Any) -> str:
        self.commands.append([str(token) for token in args])
        Path(str(args[-1])).write_bytes(b"x" * 32)
        return ""

    def probe(self, _path: Any) -> MediaInfo:
        return self._probe

    def subtitle_streams(self, _path: Any) -> list[dict[str, Any]]:
        return [{"index": 2, "language": "chi"}]

    def burn_subtitle(self, source: Any, subtitle: Any, output: Any, **kwargs: Any) -> str:
        self.calls["burn_subtitle"] = dict(kwargs)
        Path(str(output)).write_bytes(b"x" * 32)
        return ""

    def export_clip(self, source: Any, output: Any, **kwargs: Any) -> str:
        self.calls["export_clip"] = dict(kwargs)
        Path(str(output)).write_bytes(b"x" * 32)
        return ""

    def merge_precise(self, **kwargs: Any) -> str:
        self.calls["merge_precise"] = dict(kwargs)
        return ""


def _make_project(service: Any, tmp_path: Path) -> dict[str, Any]:
    """建一条真工程记录：`_export_job` 会写 `wb_asset`，外键要求工程存在。"""
    root = tmp_path / "media" / "UP" / "标题"
    root.mkdir(parents=True, exist_ok=True)
    return service.repo.project_create(
        title="标题", up_name="UP", root_dir=str(root), stage="transcribed"
    )


def _install(monkeypatch: pytest.MonkeyPatch, service: Any, fake: RecordingFFmpeg) -> None:
    """把探测链换成记账函数，再换上假 FFmpeg。

    两个探测必须分开钉：`detect_encoder` 是「硬编优先」（本机有 nvenc 时返回
    `h264_nvenc`），`detect_software_encoder` 是「真正的软编」。注入链要的是后者，
    所以这里让两者返回不同的值。
    """
    from video_workbench.app import service as service_mod

    probed: list[str] = []

    def fake_software_encoder(binary: Any) -> str:
        probed.append(str(binary))
        return SOFT_ENCODER

    monkeypatch.setattr(service_mod, "detect_encoder", lambda _binary: HW_ENCODER)
    monkeypatch.setattr(service_mod, "detect_software_encoder", fake_software_encoder)
    monkeypatch.setattr(service, "_ffmpeg", fake)
    return probed


# ---------------------------------------------------------------- 导出队列降级


def test_the_forced_software_retry_uses_the_probed_software_encoder(
    make_service: Any, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """一键软编降级的命令里必须是探测出来的软编名，不是硬编名。

    `export.queue.retry_software` 只置 `force_software` 标志位、**不钉编码器名**；
    真名由执行器在 `build_args(..., software_encoder=...)` 里补上。这条断的就是那一步。
    """
    service = make_service()
    fake = RecordingFFmpeg()
    probed = _install(monkeypatch, service, fake)

    source = tmp_path / "src.mp4"
    source.write_bytes(b"x" * 32)
    output = tmp_path / "out.mp4"
    item = service._export_queue.add(
        project_id="pj_test",
        title="测试导出",
        output_path=str(output),
        params={"source": str(source), "start_ms": 0, "end_ms": 1000},
    )

    service._export_item_job(
        FakeCtx(),
        {
            "item_id": item["id"],
            "output_path": str(output),
            "params": {"source": str(source), "start_ms": 0, "end_ms": 1000},
            "force_software": True,
        },
    )

    assert probed, "降级路径没有问探测链要软编名——注入链断了"
    assert fake.commands, "导出队列没有真的拼出命令"
    argv = fake.commands[-1]
    encoder = argv[argv.index("-c:v") + 1]
    assert encoder == SOFT_ENCODER, (
        f"降级命令里的编码器是 {encoder}，不是探测到的软编 {SOFT_ENCODER}"
    )


def test_without_force_software_the_command_keeps_the_hardware_encoder(
    make_service: Any, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """控制组：不降级时仍走硬编。

    没有这一条，上面那条在「软编名恰好等于硬编名」或「整条注入把 encoder 覆盖掉」
    时会假绿——那正是把 `force_software` 写反的典型现场。
    """
    service = make_service()
    fake = RecordingFFmpeg()
    _install(monkeypatch, service, fake)

    source = tmp_path / "src.mp4"
    source.write_bytes(b"x" * 32)
    output = tmp_path / "out.mp4"
    item = service._export_queue.add(
        project_id="pj_test",
        title="测试导出",
        output_path=str(output),
        params={"source": str(source), "start_ms": 0, "end_ms": 1000},
    )

    service._export_item_job(
        FakeCtx(),
        {
            "item_id": item["id"],
            "output_path": str(output),
            "params": {"source": str(source), "start_ms": 0, "end_ms": 1000},
        },
    )

    argv = fake.commands[-1]
    assert argv[argv.index("-c:v") + 1] == HW_ENCODER


# ---------------------------------------------------------------- 软编名缓存


def test_the_software_encoder_probe_runs_once_per_service(
    make_service: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """探测结论进程内缓存一次：底栏、代理、导出队列共用，不能各探一遍。"""
    service = make_service()
    probed = _install(monkeypatch, service, RecordingFFmpeg())

    assert service._software_encoder_name() == SOFT_ENCODER
    assert service._software_encoder_name() == SOFT_ENCODER
    assert len(probed) == 1, f"探测被调了 {len(probed)} 次，缓存没生效"


def test_without_an_ffmpeg_binary_the_software_encoder_is_the_constant(
    make_service: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """没有 ffmpeg 时按常量算、绝不抛——底栏与代理预检都在首屏路径上。"""
    service = make_service()
    fake = RecordingFFmpeg(binary="")
    _install(monkeypatch, service, fake)

    assert service._software_encoder_name() == SOFTWARE_ENCODER


# ---------------------------------------------------------------- 代理构建


def test_the_proxy_job_injects_the_probed_software_encoder(
    make_service: Any, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """代理构建与导出队列走同一条注入链（`run_proxy(software_encoder=...)`）。"""
    from video_workbench.app import service as service_mod

    service = make_service()
    fake = RecordingFFmpeg()
    _install(monkeypatch, service, fake)

    seen: dict[str, Any] = {}

    def fake_run_proxy(**kwargs: Any) -> dict[str, Any]:
        seen.update(kwargs)
        Path(str(kwargs["dest"])).write_bytes(b"x" * 32)
        return {"encoder": kwargs["software_encoder"], "fallback": True, "diagnosis": None}

    monkeypatch.setattr(service_mod.proxy_core, "run_proxy", fake_run_proxy)

    source = tmp_path / "src.mp4"
    source.write_bytes(b"x" * 32)
    dest = tmp_path / "cache" / "proxy.mp4"

    service._proxy_job(
        FakeCtx("pj_test"),
        {
            "project_id": "pj_test",
            "source": str(source),
            "dest": str(dest),
            "duration_ms": 1000,
        },
    )

    assert seen.get("encoder") == HW_ENCODER, "代理构建没拿到硬编优先结论"
    assert seen.get("software_encoder") == SOFT_ENCODER, (
        f"代理构建的降级目标是 {seen.get('software_encoder')!r}，"
        f"不是探测到的软编 {SOFT_ENCODER}——降级仍会撞 libx264"
    )


# ---------------------------------------------------------------- 编码透传点


def test_the_subtitle_burn_passes_only_the_encoder(
    make_service: Any, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """`burn_subtitle` 只收 `encoder=`。

    它的降级由 `FFmpeg._run_with_fallback` 内部处理，方法本身没有
    `software_encoder` 形参——多传一个键就是 TypeError。这里断的是「别来补」。
    """
    service = make_service()
    fake = RecordingFFmpeg()
    _install(monkeypatch, service, fake)
    project = _make_project(service, tmp_path)

    source = tmp_path / "src.mp4"
    source.write_bytes(b"x" * 32)
    subtitle = tmp_path / "sub.srt"
    subtitle.write_text("1\n00:00:00,000 --> 00:00:01,000\n你好\n", encoding="utf-8")
    output = tmp_path / "out.mp4"

    service._export_job(
        FakeCtx(project["id"]),
        {
            "project_id": project["id"],
            "mode": "hard",
            "source": str(source),
            "subtitle": str(subtitle),
            "output": str(output),
            "duration_ms": 1000,
        },
    )

    kwargs = fake.calls["burn_subtitle"]
    assert kwargs.get("encoder") == HW_ENCODER
    assert "software_encoder" not in kwargs, (
        "burn_subtitle 没有 software_encoder 形参——它的降级在 _run_with_fallback 里"
    )


# ---------------------------------------------------------------- 配置透传


def test_the_model_download_job_passes_the_configured_mirror(
    make_service: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`transcribe.model_mirror` 必须到得了 `models.download`，否则设置页那格是死的。"""
    from video_workbench.infra import models as models_mod

    service = make_service(transcribe={"model_mirror": "official"})
    seen: dict[str, Any] = {}

    def fake_download(models_root: Any, name: str, **kwargs: Any) -> dict[str, Any]:
        seen["name"] = name
        seen.update(kwargs)
        return {"dir": "x", "bytes": 0}

    monkeypatch.setattr(models_mod, "download", fake_download)

    service._model_download_job(FakeCtx(), {"name": "large-v3-turbo"})

    assert seen.get("model_mirror") == "official", (
        f"models.download 收到的 model_mirror 是 {seen.get('model_mirror')!r}——配置没透传"
    )


def test_the_download_handler_receives_the_configured_yt_dlp_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`download.yt_dlp_path` 必须在装配时交给 handler。

    handler 里 `yt_dlp_path`（原始配置值）与 `yt_dlp_bin`（已解析的 exe）**不是同义词**：
    只有原始值会走 expanduser/expandvars，填错的路径也才能带着清晰原因失败，
    而不是静默回落到 PATH 上那个旧版本。
    """
    from video_workbench.app import service as service_mod

    seen: dict[str, Any] = {}

    def fake_make_download_handler(**kwargs: Any) -> Any:
        seen.update(kwargs)

        def handler(_ctx: Any, _payload: Any) -> dict[str, Any]:
            return {}

        return handler

    monkeypatch.setattr(service_mod, "make_download_handler", fake_make_download_handler)

    configured = str(tmp_path / "tools" / "yt-dlp.exe")
    svc = service_mod.WorkbenchService(
        config_path=str(_write_cfg(tmp_path, download={"yt_dlp_path": configured})),
        picker=None,
    )
    try:
        assert seen.get("yt_dlp_path") == configured, (
            f"make_download_handler 收到的 yt_dlp_path 是 {seen.get('yt_dlp_path')!r}"
        )
    finally:
        svc.close()


# ---------------------------------------------------------------- 信息与诊断


def test_app_info_reports_the_resolved_binary_not_a_bare_path_probe(
    make_service: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`deps.ffmpeg` 跟的是单一真源 `self._ffmpeg.ffmpeg`，不是 `shutil.which`。

    改之前这里是 `bool(shutil.which("ffmpeg") or <配置目录里有没有 ffmpeg.exe>)`：
    内置 FFmpeg（打包版唯一形态）在 PATH 上没有，配置目录也不是它落地的位置，
    于是「有 ffmpeg」被读成 False——S1 验收的核心误报。
    """
    service = make_service()
    _install(monkeypatch, service, RecordingFFmpeg(binary="C:/fake/bin/ffmpeg.exe"))

    deps = service.app_info()["deps"]
    assert deps["ffmpeg"] is True
    assert isinstance(deps["ffmpeg"], bool), "首屏契约要布尔，不是路径"

    service._ffmpeg.ffmpeg = ""
    assert service.app_info()["deps"]["ffmpeg"] is False


def test_the_diagnostics_sections_print_the_resolved_binary_paths(
    make_service: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """诊断包要写**解析后的真实路径**，缺了写「(未找到)」。

    改之前 ffprobe 那一行写的是配置目录拼出来的猜测路径，与真正在用的二进制无关。
    """
    service = make_service()
    binary = "C:/fake/bin/ffmpeg.exe"
    _install(monkeypatch, service, RecordingFFmpeg(binary=binary))

    body = "\n".join(text for _title, text in service._diagnostics_sections())
    assert binary in body, "诊断包里没有解析后的 ffmpeg 路径"
    assert binary.replace("ffmpeg", "ffprobe") in body, "诊断包里没有解析后的 ffprobe 路径"

    service._ffmpeg.ffmpeg = ""
    service._ffmpeg.ffprobe = ""
    body = "\n".join(text for _title, text in service._diagnostics_sections())
    assert "(未找到)" in body


# ------------------------------------------------- 下载 handler 的 FFmpeg 目录


def _make_download_handler_call_source() -> str:
    """取 `service.py` 里那一次 `make_download_handler(` 调用的实参块。

    只认括号配平后的那一段，不按行号也不按缩进猜：实参里加一个 lambda 就多一层
    括号，靠缩进切会在下一次改动时静默切错，而切错的方向恰好是"断言看不见那一格"。
    """
    scan = os.environ.get("WB_SERVICE_SOURCE", "").strip()
    source_path = Path(scan) if scan else ROOT / "video_workbench" / "app" / "service.py"
    assert source_path.is_file(), f"扫描目标不存在：{source_path}"
    source = source_path.read_text(encoding="utf-8")

    sites = list(re.finditer(r"\bmake_download_handler\(", source))
    assert len(sites) == 1, f"make_download_handler 应当只有一处装配点，实际 {len(sites)} 处"
    open_at = sites[0].end() - 1
    depth = 0
    for offset in range(open_at, len(source)):
        char = source[offset]
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                return source[open_at : offset + 1]
    raise AssertionError("make_download_handler( 的实参块括号不配平")


def test_the_download_handler_is_wired_with_the_ffmpeg_directory() -> None:
    """装配点必须把 `storage.ffmpeg_dir` 交给 handler，而且是**取值器**不是快照。

    缺这一格时，机器上只剩「配置里指了一个目录」这一档（没内置、PATH 里也没有
    ffmpeg）会让 yt-dlp 拿不到 `--ffmpeg-location`，合并音视频流直接失败；而设置页
    与诊断里 ffmpeg 明明显示「找到了」——两个界面各说一套，最难排查的那一类。
    """
    block = _make_download_handler_call_source()
    assert "ffmpeg_dir=" in block, "装配点没把 ffmpeg_dir 交给下载 handler"
    assert re.search(r"ffmpeg_dir\s*=\s*lambda\b", block), (
        "ffmpeg_dir 必须是 lambda（取值器），不能是装配那一刻的快照——"
        "否则在设置页改 FFmpeg 目录要重启应用才生效"
    )
    assert "yt_dlp_path=" in block, "同一次装配里 yt_dlp_path 不见了，实参块可能被切错"


def test_the_wired_ffmpeg_directory_follows_the_live_config(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """交给 handler 的那一格必须跟着配置走，不是装配时的快照。

    `yt_dlp_path` 那条只断"值传到了"，这条断"传的是取值器"——两者在装配那一刻
    读起来一模一样，只有改了配置之后才分得开。
    """
    from video_workbench.app import service as service_mod

    seen: dict[str, Any] = {}

    def fake_make_download_handler(**kwargs: Any) -> Any:
        seen.update(kwargs)

        def handler(_ctx: Any, _payload: Any) -> dict[str, Any]:
            return {}

        return handler

    monkeypatch.setattr(service_mod, "make_download_handler", fake_make_download_handler)

    svc = service_mod.WorkbenchService(config_path=str(_write_cfg(tmp_path)), picker=None)
    try:
        getter = seen.get("ffmpeg_dir")
        assert callable(getter), f"装配点交给 handler 的 ffmpeg_dir 是 {getter!r}，不是取值器"
        assert getter() == str(tmp_path / "tools"), f"取值器返回 {getter()!r}，期望配置里那个目录"

        # 关键那一半：改了配置之后同一个取值器要跟着变。快照写法在这里恒返回旧值。
        moved = tmp_path / "tools-moved"
        moved.mkdir()
        svc.cfg.storage.ffmpeg_dir = str(moved)
        assert getter() == str(moved), "改了配置后取值器没跟着变，说明装配时取了快照"
    finally:
        svc.close()
