"""P5-05 首次启动向导：体检五项 + 汇总 + 记录"看过了"。

这一组测试的重点不是"注册表读得到吗"（那取决于机器），而是三条**决策**：

1. 状态是三态（ok / todo / missing），不是两态——"模型没下"（能一键解决）
   和"FFmpeg 没装"（得用户自己装）必须能分辨。
2. `ready` 只在这几件都齐时为真；没登录、没配 key 不阻塞（还能本地导入 +
   规则兜底），否则用户会被挡在门外。
3. 跳过也要落盘：`ui.onboarded` 写过一次就不再弹。

体检函数依赖机器环境（WebView2 装没装、PATH 里有没有 ffmpeg），所以每个用例都
把不关心的几项替身掉，只留被测项走真逻辑。
"""

from __future__ import annotations

import json

import pytest

from video_workbench.core import onboard


class FakeCfg:
    """够 `report()` 用的最小配置：只带它真读的字段。"""

    def __init__(
        self,
        *,
        api_key="",
        model="deepseek-chat",
        transcribe_model="large-v3-turbo",
        ffmpeg_dir="",
        models_root=None,
        onboarded=False,
    ):
        self.llm = type("Llm", (), {"api_key": api_key, "model": model})()
        self.storage = type(
            "Storage",
            (),
            {"models_root": str(models_root or ""), "ffmpeg_dir": ffmpeg_dir},
        )()
        self.transcribe = type("Transcribe", (), {"model": transcribe_model})()
        self.download = type("Dl", (), {"ffmpeg_dir": ffmpeg_dir})()
        self.ui = type("Ui", (), {"onboarded": onboarded})()

    # app.settings.put / save 这类不在这里测，但 report 之后 service 会用到 apply
    def apply(self, values):
        if values.get("ui"):
            for key, value in values["ui"].items():
                setattr(self.ui, key, value)

    def save(self):
        return ""


class FakeGateway:
    def __init__(self, *, logged_in=False, who=""):
        self._logged_in = logged_in
        self._who = who

    def is_logged_in(self):
        return self._logged_in

    def identity(self):
        return {"name": self._who} if self._who else {}


@pytest.fixture
def clean_env(monkeypatch):
    """把"跟机器有关"的三项钉死，避免开发机装了 ffmpeg 就红。"""
    monkeypatch.setattr(onboard, "webview2_version", lambda: "120.0.2210.144")
    monkeypatch.setattr(onboard, "ffmpeg_path", lambda cfg: r"C:\ffmpeg\bin\ffmpeg.exe")
    monkeypatch.setattr(
        onboard,
        "model_state",
        lambda cfg: {"name": "large-v3-turbo", "downloaded": True, "bytes": 1717986918},
    )
    monkeypatch.setattr(onboard, "cached_models", lambda cfg: [], raising=False)
    monkeypatch.setattr(
        onboard,
        "cuda_state",
        lambda cfg: {
            "has_nvidia": False,
            "cuda_ready": False,
            "gpu_name": "",
            "reason": "",
            "cpu_threads": 8,
            "dll_dirs": [],
            "cuda_dlls": [],
        },
    )


def _ids(report):
    return [step["id"] for step in report["steps"]]


def test_report_has_six_steps_in_fixed_order(clean_env):
    report = onboard.report(
        cfg=FakeCfg(api_key="sk-x"), gateway=FakeGateway(logged_in=True, who="小村")
    )
    assert _ids(report) == ["webview2", "ffmpeg", "model", "cuda", "bili", "llm"]
    assert report["total"] == 6


def test_all_ready_when_everything_present(clean_env):
    report = onboard.report(
        cfg=FakeCfg(api_key="sk-x"), gateway=FakeGateway(logged_in=True, who="小村")
    )
    assert report["ok_count"] == 6
    assert report["ready"] is True
    assert report["blocking"] == []
    assert report["missing"] == []
    # 每项都带 detail，界面直接渲染；none of them 空着
    assert all(step["detail"] for step in report["steps"])


def test_nvidia_without_cuda_runtime_offers_install_and_cpu_skip(clean_env, monkeypatch):
    """有 N 卡但缺运行库 = todo（可一键装），并给一条「先用 CPU」的退路。"""
    monkeypatch.setattr(
        onboard,
        "cuda_state",
        lambda cfg: {
            "has_nvidia": True,
            "cuda_ready": False,
            "gpu_name": "RTX 4060 Laptop GPU",
            "reason": "缺少 cublas64_12.dll",
            "cpu_threads": 8,
            "dll_dirs": [],
            "cuda_dlls": [],
        },
    )
    report = onboard.report(cfg=FakeCfg(api_key="sk-x"), gateway=FakeGateway(logged_in=True))
    step = {s["id"]: s for s in report["steps"]}["cuda"]
    assert step["status"] == "todo"
    assert "RTX 4060 Laptop GPU" in step["detail"]
    assert step["action"]["method"] == "transcribe.cuda.install"
    assert step["secondary_action"]["method"] == "app.settings.put"
    assert step["secondary_action"]["params"]["values"]["transcribe"]["device"] == "cpu"
    # 不装也能用 CPU 转录：不阻塞
    assert "cuda" not in report["blocking"]
    assert report["ready"] is True


def test_cuda_ready_reports_ok(clean_env, monkeypatch):
    monkeypatch.setattr(
        onboard,
        "cuda_state",
        lambda cfg: {
            "has_nvidia": True,
            "cuda_ready": True,
            "gpu_name": "RTX 4060 Laptop GPU",
            "reason": "",
            "cpu_threads": 8,
            "dll_dirs": [r"C:modelscuda"],
            "cuda_dlls": ["cublas64_12.dll", "cudnn64_9.dll"],
        },
    )
    report = onboard.report(cfg=FakeCfg(api_key="sk-x"), gateway=FakeGateway(logged_in=True))
    step = {s["id"]: s for s in report["steps"]}["cuda"]
    assert step["status"] == "ok"
    assert "RTX 4060 Laptop GPU" in step["detail"]
    assert step["action"] is None
    assert step["secondary_action"] is None


def test_model_missing_is_todo_with_download_action(clean_env, monkeypatch):
    """模型没下 = todo（能一键解决），且 action 指向真实的下载 RPC。"""
    monkeypatch.setattr(
        onboard,
        "model_state",
        lambda cfg: {"name": "large-v3-turbo", "downloaded": False, "bytes": 0},
    )
    report = onboard.report(cfg=FakeCfg(api_key="sk-x"), gateway=FakeGateway(logged_in=True))
    step = {s["id"]: s for s in report["steps"]}["model"]
    assert step["status"] == "todo"
    assert step["action"]["kind"] == "rpc"
    assert step["action"]["method"] == "transcribe.model.download"
    assert step["action"]["params"]["name"] == "large-v3-turbo"
    # 缺模型就干不了活：算阻塞
    assert "model" in report["blocking"]
    assert report["ready"] is False


def test_ffmpeg_missing_is_blocking_missing_with_url(clean_env, monkeypatch):
    monkeypatch.setattr(onboard, "ffmpeg_path", lambda cfg: "")
    report = onboard.report(cfg=FakeCfg(api_key="sk-x"), gateway=FakeGateway(logged_in=True))
    step = {s["id"]: s for s in report["steps"]}["ffmpeg"]
    assert step["status"] == "missing"
    assert step["action"]["kind"] == "url"
    assert "ffmpeg" in step["action"]["url"]
    assert "ffmpeg" in report["blocking"]
    assert report["ready"] is False


def test_no_login_does_not_block(clean_env):
    """没登录不该挡人：本地文件照样能导入。"""
    report = onboard.report(cfg=FakeCfg(api_key="sk-x"), gateway=FakeGateway(logged_in=False))
    step = {s["id"]: s for s in report["steps"]}["bili"]
    assert step["status"] == "missing"
    assert "bili" not in report["blocking"]
    assert report["ready"] is True


def test_no_llm_key_does_not_block_and_points_to_settings(clean_env):
    report = onboard.report(cfg=FakeCfg(api_key=""), gateway=FakeGateway(logged_in=True))
    step = {s["id"]: s for s in report["steps"]}["llm"]
    assert step["status"] == "todo"
    assert step["action"]["kind"] == "route"
    assert step["action"]["route"] == "settings"
    assert step["action"]["params"]["section"] == "llm"
    assert report["ready"] is True


def test_missing_webview2_blocks_and_offers_url(clean_env, monkeypatch):
    monkeypatch.setattr(onboard, "webview2_version", lambda: "")
    report = onboard.report(cfg=FakeCfg(api_key="sk-x"), gateway=FakeGateway(logged_in=True))
    step = {s["id"]: s for s in report["steps"]}["webview2"]
    assert step["status"] == "missing"
    assert step["action"]["kind"] == "url"
    assert "webview2" in report["blocking"]


def test_platform_line_mentions_source_or_frozen(clean_env):
    report = onboard.report(cfg=FakeCfg(), gateway=FakeGateway(), command_line="VideoWorkbench.exe")
    assert report["command_line"] == "VideoWorkbench.exe"
    assert "python" in report["platform"]


def test_summary_counts_match_statuses(clean_env, monkeypatch):
    """ok_count / missing 必须是算出来的，不是写死的。"""
    monkeypatch.setattr(onboard, "ffmpeg_path", lambda cfg: "")
    report = onboard.report(cfg=FakeCfg(api_key=""), gateway=FakeGateway(logged_in=False))
    statuses = [s["status"] for s in report["steps"]]
    assert report["ok_count"] == statuses.count("ok")
    assert report["missing"] == [s["id"] for s in report["steps"] if s["status"] == "missing"]


# ------------------------------------------------------------------ 服务层


def test_service_onboard_and_done_persist(tmp_path):
    """`app.onboard.done` 必须真写进配置——否则每次启动都弹，等于没记。"""
    from video_workbench.app.service import WorkbenchService

    cfg_path = tmp_path / "workbench.json"
    cfg_path.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "storage": {
                    "media_root": str(tmp_path / "media"),
                    "cache_root": str(tmp_path / "cache"),
                    "models_root": str(tmp_path / "models"),
                    "db_path": str(tmp_path / "wb.db"),
                },
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    service = WorkbenchService(config_path=str(cfg_path))
    try:
        assert service.cfg.ui.onboarded is False
        report = service.app_onboard()
        assert report["total"] == 6
        assert report["done"] is False

        service.app_onboard_done(skipped=True)
    finally:
        service.close()

    # 单文件 workbench.json 是唯一事实文件：ui.onboarded 必须真的写进去。
    saved = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert saved["ui"]["onboarded"] is True
    assert not (tmp_path / "config.yaml").exists(), "单文件时代不许再生成 yaml"

    service2 = WorkbenchService(config_path=str(cfg_path))
    try:
        again = service2.app_onboard()
        assert again["done"] is True, "重启后没记住「看过了」"
    finally:
        service2.close()


def test_service_onboard_is_read_only(tmp_path):
    """体检只读：跑一次不该改配置、不该建库以外的文件。"""
    from video_workbench.app.service import WorkbenchService

    cfg_path = tmp_path / "workbench.json"
    cfg_path.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "server": {"host": "127.0.0.1", "port": 8765},
                "storage": {
                    "db_path": str(tmp_path / "wb.db"),
                    "media_root": str(tmp_path / "media"),
                    "cache_root": str(tmp_path / "cache"),
                    "models_root": str(tmp_path / "models"),
                },
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    before = cfg_path.read_text(encoding="utf-8")
    service = WorkbenchService(config_path=str(cfg_path))
    try:
        service.app_onboard()
        service.app_onboard()
    finally:
        service.close()
    assert cfg_path.read_text(encoding="utf-8") == before, "体检改动了配置文件"
    assert cfg_path.read_text(encoding="utf-8").count("onboarded") == 0


def _write_valid_model_dir(models_root, model_name="large-v3-turbo"):
    from video_workbench.infra import models as models_mod

    target = models_root / "faster-whisper" / model_name
    target.mkdir(parents=True, exist_ok=True)
    (target / "config.json").write_text("{}", encoding="utf-8")
    (target / "tokenizer.json").write_text("{}", encoding="utf-8")
    bin_path = target / "model.bin"
    with open(bin_path, "wb") as fh:
        fh.truncate(20 * models_mod.MB)
    return target


def test_model_state_and_report_expand_env_models_root(tmp_path, monkeypatch):
    """storage.models_root 含 %ENV% 时，model_state 与 report 必须展开后再判就绪，且读取真实 bytes_on_disk。"""
    monkeypatch.setenv("WB_TEST_MODELS_ROOT", str(tmp_path))
    models_root = tmp_path / "models"
    _write_valid_model_dir(models_root, "large-v3-turbo")

    monkeypatch.setattr(onboard, "webview2_version", lambda: "120.0.2210.144")
    monkeypatch.setattr(onboard, "ffmpeg_path", lambda cfg: r"C:\ffmpeg\bin\ffmpeg.exe")
    monkeypatch.setattr(
        onboard,
        "cuda_state",
        lambda cfg: {
            "has_nvidia": False,
            "cuda_ready": False,
            "gpu_name": "",
            "reason": "",
            "cpu_threads": 4,
            "dll_dirs": [],
            "cuda_dlls": [],
        },
    )

    cfg = FakeCfg(
        api_key="sk-x",
        transcribe_model="large-v3-turbo",
        models_root="%WB_TEST_MODELS_ROOT%/models",
    )
    state = onboard.model_state(cfg)
    assert state["downloaded"] is True
    assert state["bytes"] >= 20 * 1024 * 1024
    assert state["name"] == "large-v3-turbo"

    report = onboard.report(cfg=cfg, gateway=FakeGateway(logged_in=True))
    step = {s["id"]: s for s in report["steps"]}["model"]
    assert step["status"] == "ok"
    assert "large-v3-turbo 已就绪" in step["detail"]
    assert step["action"] is None
    assert "model" not in report["blocking"]
    assert report["ready"] is True


def test_model_state_resolves_model_alias(tmp_path):
    """transcribe.model 写别名（如 turbo）时，仍应命中已下载的标准目录 large-v3-turbo。"""
    models_root = tmp_path / "models"
    _write_valid_model_dir(models_root, "large-v3-turbo")
    cfg = FakeCfg(transcribe_model="turbo", models_root=models_root)
    state = onboard.model_state(cfg)
    assert state["name"] == "large-v3-turbo"
    assert state["downloaded"] is True
    assert state["bytes"] > 0


def test_cuda_state_expands_env_models_root(tmp_path, monkeypatch):
    """cuda_state 传给 detect_nvidia_cuda 的目录必须是已展开路径。"""
    from video_workbench.infra import resources as resources_mod

    monkeypatch.setenv("WB_TEST_CUDA_ROOT", str(tmp_path))
    seen = []

    def fake_detect(root):
        seen.append(root)
        return {
            "has_nvidia": True,
            "cuda_ready": True,
            "gpu_name": "RTX 4060",
            "reason": "",
            "cpu_threads": 4,
            "dll_dirs": [root],
            "cuda_dlls": ["cublas64_12.dll"],
        }

    monkeypatch.setattr(resources_mod, "detect_nvidia_cuda", fake_detect)
    cfg = FakeCfg(models_root="%WB_TEST_CUDA_ROOT%/models")
    res = onboard.cuda_state(cfg)
    assert res["cuda_ready"] is True
    assert len(seen) == 1
    assert "%" not in seen[0]
    assert seen[0].replace("\\", "/").endswith("/models")


def test_ffmpeg_path_expands_env_dir(tmp_path, monkeypatch):
    """storage.ffmpeg_dir 含环境变量时，ffmpeg_path 应先展开再查 ffmpeg.exe。"""
    monkeypatch.setenv("WB_TEST_FFMPEG_ROOT", str(tmp_path))
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    exe = bin_dir / "ffmpeg.exe"
    exe.write_bytes(b"")
    cfg = FakeCfg(ffmpeg_dir="%WB_TEST_FFMPEG_ROOT%/bin")
    assert onboard.ffmpeg_path(cfg) == str(exe)
