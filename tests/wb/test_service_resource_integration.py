"""W2-Lead：service 层资源护栏集成判据。

只测 service 三个新入口的合同形状与分支，不启动 GUI、不下载任何东西。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from video_workbench.app import service as service_mod
from video_workbench.app.errors import WBError


class _FakeTranscribeCfg:
    def __init__(self, device: str = "auto") -> None:
        self.device = device
        self.model = "base"
        self.engine = "whisper"
        self.model_mirror = "mirror"
        self.hotwords: list[str] = []


class _FakeCfg:
    def __init__(self, root: Path, device: str = "auto") -> None:
        self.models_root = str(root)
        self.transcribe = _FakeTranscribeCfg(device)
        self.applied: list[dict[str, Any]] = []
        self.saved = 0

    def apply(self, values: dict[str, Any]) -> None:
        self.applied.append(values)
        if "transcribe" in values and "device" in values["transcribe"]:
            self.transcribe.device = str(values["transcribe"]["device"])

    def save(self) -> None:
        self.saved += 1

    def public_view(self) -> dict[str, Any]:
        return {"transcribe": {"device": self.transcribe.device}}


class _FakeEvents:
    def __init__(self) -> None:
        self.emitted: list[tuple[str, dict[str, Any]]] = []

    def emit_now(self, name: str, payload: dict[str, Any]) -> None:
        self.emitted.append((name, payload))


class _FakeJobs:
    def __init__(self, job: dict[str, Any] | None = None) -> None:
        self.job = job or {"id": "job-1", "type": "cuda.install", "status": "queued"}
        self.submitted: list[tuple[str, Any, dict[str, Any]]] = []

    def submit(self, job_type: str, target: Any, payload: dict[str, Any]) -> dict[str, Any]:
        self.submitted.append((job_type, target, payload))
        return self.job


class _FakeRepo:
    def __init__(self, status: str = "ready") -> None:
        self.status = status

    def project_get(self, pid: str) -> dict[str, Any] | None:
        if pid == "missing":
            return None
        return {"id": pid, "status": self.status, "root_dir": "", "duration_ms": 0}


class _FakeCtx:
    def __init__(self) -> None:
        self.progress_calls: list[tuple[float, str]] = []

    def progress(self, ratio: float, stage: str = "") -> None:
        self.progress_calls.append((ratio, stage))

    def should_cancel(self) -> bool:
        return False


def _service(root: Path, device: str = "auto") -> Any:
    svc = object.__new__(service_mod.WorkbenchService)
    svc.cfg = _FakeCfg(root, device)
    svc.jobs = _FakeJobs()
    svc.events = _FakeEvents()
    svc.repo = _FakeRepo()
    return svc


def test_transcribe_hardware_returns_the_contract_shape(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        service_mod,
        "detect_nvidia_cuda",
        lambda root: {
            "has_nvidia": True,
            "cuda_ready": True,
            "gpu_name": "RTX 4060",
            "cpu_threads": 6,
            "reason": "CUDA 运行时已就绪",
        },
    )
    svc = _service(tmp_path, device="auto")
    info = svc.transcribe_hardware()
    # 旧键一个不少：改名/删键会让 desktop/ 与既有用例拿到 KeyError，而它们要问的
    # 问题没变——「有没有能加速的显卡」「底座装没装」。
    for key in (
        "has_nvidia",
        "cuda_ready",
        "configured",
        "effective",
        "gpu_name",
        "cpu_threads",
        "reason",
    ):
        assert key in info, f"旧键 {key} 被删了，桌面壳会拿到 KeyError"
    # 新增的底座键（additive）
    for key in (
        "runtime_version",
        "runtime_repo",
        "runtime_ready",
        "runtime_active_variant",
        "runtime_installed",
        "gpu_devices",
        "vulkan_unhealthy",
        "vulkan_unhealthy_reason",
    ):
        assert key in info, f"新增键 {key} 不在载荷里"
    assert info["has_nvidia"] is True
    assert info["cuda_ready"] is True
    assert info["configured"] == "auto"
    # **effective 现在是 auto，不是 cuda。** 取值域收成 auto/cpu：显卡选哪档
    # 由引擎自己看底座状态决定，父进程只表达「可以试加速」。
    assert info["effective"] == "auto"
    assert info["gpu_name"] == "RTX 4060"
    assert info["cpu_threads"] == 6


def test_transcribe_hardware_cpu_only_machine_is_cpu(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        service_mod,
        "detect_nvidia_cuda",
        lambda root: {
            "has_nvidia": False,
            "cuda_ready": False,
            "gpu_name": "",
            "cpu_threads": 4,
            "reason": "nvidia-smi 未找到",
        },
    )
    svc = _service(tmp_path, device="auto")
    info = svc.transcribe_hardware()
    assert info["effective"] == "cpu"
    assert info["has_nvidia"] is False


def test_transcribe_cuda_install_is_a_thin_forwarder(monkeypatch: pytest.MonkeyPatch) -> None:
    """``transcribe.cuda.install`` 现在是**旧名薄转发**，装的是推理底座。

    名字留着是因为桌面壳与首启向导按它调用；语义已经换成「装 CrispASR 底座」——
    底座自带 ``ggml-vulkan.dll``，显卡走 Vulkan，不再单独下载 cuBLAS / cuDNN。
    所以这里断言的不再是「拒绝不支持的系统」，而是「转发到 runtime.install」。
    """
    svc = _service(Path("."))
    monkeypatch.setattr(svc, "_runtime_status", lambda: {"ready": False})
    out = svc.transcribe_cuda_install()
    assert out["ready"] is False
    assert svc.jobs.submitted == [("runtime.install", None, {"variant": "auto", "force": False})]


def test_runtime_install_skips_when_the_base_is_already_ready(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """底座就绪时**不重复下载**：连点两次「安装」不该下两遍 36.4 MB。"""
    svc = _service(Path("."))
    monkeypatch.setattr(svc, "_runtime_status", lambda: {"ready": True})
    out = svc.transcribe_runtime_install("auto")
    assert out == {"job": None, "ready": True, "variant": "auto"}
    assert svc.jobs.submitted == []


def test_runtime_install_rejects_an_unknown_variant(monkeypatch: pytest.MonkeyPatch) -> None:
    svc = _service(Path("."))
    with pytest.raises(WBError) as err:
        svc.transcribe_runtime_install("tensorrt")
    assert err.value.code == "VALIDATION"
    assert svc.jobs.submitted == []


def _start_payload(svc: Any, monkeypatch: pytest.MonkeyPatch, has_nvidia: bool) -> dict[str, Any]:
    monkeypatch.setattr(service_mod, "detect_nvidia_cuda", lambda root: {"has_nvidia": has_nvidia})
    out = svc.transcribe_start(project_ids=["p1"], model="large-v3-turbo")
    assert out["count"] == 1
    _, target, payload = svc.jobs.submitted[0]
    assert target == "p1"
    return payload


def test_transcribe_start_auto_asks_for_acceleration_when_a_gpu_is_present(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """有显卡时给 ``auto``（不是 ``cuda``）。

    旧写法给 ``cuda``，因为那时要显式告诉 CTranslate2 用 CUDA。现在 ``auto`` 的含义
    是「能加速就加速」——引擎读底座状态自己决定走 Vulkan 还是 CPU。
    """
    svc = _service(tmp_path, device="auto")
    payload = _start_payload(svc, monkeypatch, True)
    assert payload["device"] == "auto"
    assert payload["project_id"] == "p1"


def test_transcribe_start_auto_uses_cpu_without_nvidia(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    svc = _service(tmp_path, device="auto")
    payload = _start_payload(svc, monkeypatch, False)
    assert payload["device"] == "cpu"


def test_transcribe_start_explicit_cpu_wins_over_nvidia(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    svc = _service(tmp_path, device="cpu")
    payload = _start_payload(svc, monkeypatch, True)
    assert payload["device"] == "cpu"


def test_runtime_install_job_reports_the_active_variant(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """装完要报「最终落在哪个变体」——带 Vulkan 但探活失败会降级到 CPU，

    那个 ``fallback_from`` 是用户唯一能看见「为什么没吃到显卡」的地方。

    **装完不许改 ``transcribe.device``。** 旧实现装完 CUDA 会把它拨到 ``cuda``，
    因为那时不拨就等于装了不用。现在 ``device="auto"`` 已经表示「能加速就加速」，
    底座就绪后下一次转录自己会挑 Vulkan 变体——替用户改一个他没动过的设置，是最难
    查的那类「我没动过它自己变了」。
    """
    models_root = tmp_path / "models"
    models_root.mkdir()
    monkeypatch.setattr(
        service_mod.crispasr_runtime_mod,
        "install_runtime",
        lambda root, variant, **kwargs: {
            "ok": True,
            "variant": "vulkan",
            "active_variant": "cpu",
            "fallback_from": "vulkan",
            "probe": {"reason": "VK_ERROR_DEVICE_LOST"},
        },
    )
    svc = _service(models_root)
    before = svc.cfg.transcribe.device
    ctx = _FakeCtx()
    result = svc._cuda_install_job(ctx, {})
    assert result["variant"] == "vulkan"
    assert result["active_variant"] == "cpu"
    assert result["fallback_from"] == "vulkan"
    assert svc.cfg.transcribe.device == before, "装底座不许改用户的 device 设置"
    assert svc.cfg.saved == 0, "既然没改配置，就不该有保存动作"
    assert ctx.progress_calls[-1][0] == 1.0


def test_runtime_install_job_maps_failure_to_dependency_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    svc = _service(tmp_path)
    monkeypatch.setattr(
        service_mod.crispasr_runtime_mod,
        "install_runtime",
        lambda root, variant, **kwargs: {"ok": False, "reason": "下载失败"},
    )
    with pytest.raises(WBError) as failed:
        svc._cuda_install_job(_FakeCtx(), {})
    assert failed.value.code == "DEPENDENCY_MISSING"
    assert "下载失败" in str(failed.value)


# -------------------------------- Batch 3 复审：安装闸门与硬件规格键


def _status(ready: bool, *, usable: dict[str, bool] | None = None, **extra: Any) -> dict[str, Any]:
    """底座状态的紧凑夹具。``usable`` 缺省按「装了就能用」推。"""
    installed = {k: True for k, v in (usable or {}).items() if v}
    data: dict[str, Any] = {
        "ready": ready,
        "active_variant": extra.pop("active_variant", "none"),
        "installed": installed,
        "usable": dict(usable or {}),
        "gpu_devices": extra.pop("gpu_devices", []),
        "vulkan_unhealthy": extra.pop("vulkan_unhealthy", False),
        "first_vulkan_warmup_done": extra.pop("first_vulkan_warmup_done", False),
    }
    data.update(extra)
    return data


def test_installing_a_named_variant_is_not_blocked_by_another_variant(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """**已装 vulkan 的用户点「安装 CPU 底座」必须真的装。**

    旧写法是 ``if ready: return job=None``，而 ``ready`` 只回答「有没有任何一个变体」
    ——对 ``variant="cpu"`` 是答非所问。用户想补装 CPU 底座（例如给无显卡的同事拷
    一份），点下去得到「已就绪」，永远装不上。
    """
    svc = _service(Path("."))
    monkeypatch.setattr(
        svc,
        "_runtime_status",
        lambda: _status(
            True,
            usable={"vulkan": True, "cpu": False, "cpu-legacy": False},
            active_variant="vulkan",
        ),
    )
    out = svc.transcribe_runtime_install("cpu")
    assert out["job"] is not None, "已装 vulkan 就把 cpu 的安装请求空返了"
    assert out["ready"] is False
    assert svc.jobs.submitted == [("runtime.install", None, {"variant": "cpu", "force": False})]


def test_reinstalling_a_burnt_variant_is_not_blocked_by_its_own_install_record(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """**熔断降级到 CPU 之后，用户更新驱动要点「重装 Vulkan」必须真的装。**

    熔断让 ``usable["vulkan"]`` 是 False、``ready`` 却是 True（CPU 还能跑）。只看
    ``ready`` 会空返，用户永远恢复不了显卡加速——而这条路径正是熔断设计的出口。
    """
    svc = _service(Path("."))
    monkeypatch.setattr(
        svc,
        "_runtime_status",
        lambda: _status(
            True,
            usable={"vulkan": False, "cpu": True, "cpu-legacy": False},
            active_variant="cpu",
            vulkan_unhealthy=True,
        ),
    )
    out = svc.transcribe_runtime_install("vulkan")
    assert out["job"] is not None, "熔断之后重装 vulkan 被空返了"
    assert svc.jobs.submitted == [("runtime.install", None, {"variant": "vulkan", "force": False})]


def test_installing_the_variant_that_is_already_usable_short_circuits(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """控制组：要装的那个变体**真的能用** ⇒ 才允许空返。

    没有这一条，上面两条的「提交了 job」可能来自「怎么都提交」，两条一起才证明
    闸门是被 ``usable[wanted]`` 判出来的。
    """
    svc = _service(Path("."))
    monkeypatch.setattr(
        svc,
        "_runtime_status",
        lambda: _status(
            True,
            usable={"vulkan": False, "cpu": True, "cpu-legacy": False},
            active_variant="cpu",
        ),
    )
    out = svc.transcribe_runtime_install("cpu")
    assert out["job"] is None and out["ready"] is True
    assert svc.jobs.submitted == []


def test_force_reinstalls_a_variant_that_is_already_usable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``force=True`` 穿透一切短路——用户显式说的「我知道它装了，重装」。"""
    svc = _service(Path("."))
    monkeypatch.setattr(svc, "_runtime_status", lambda: _status(True, usable={"vulkan": True}))
    out = svc.transcribe_runtime_install("auto", force=True)
    assert out["job"] is not None
    assert svc.jobs.submitted == [("runtime.install", None, {"variant": "auto", "force": True})]


def test_auto_install_still_short_circuits_when_anything_is_ready(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``auto`` 的语义不变：任何一个变体能跑就不重复下 36.4 MB。"""
    svc = _service(Path("."))
    monkeypatch.setattr(
        svc,
        "_runtime_status",
        lambda: _status(True, usable={"vulkan": False, "cpu": True}, active_variant="cpu"),
    )
    assert svc.transcribe_runtime_install("auto")["job"] is None
    assert svc.jobs.submitted == []


def test_legacy_clean_refuses_without_confirmation(monkeypatch: pytest.MonkeyPatch) -> None:
    """**没确认就一个字节都不许删。**

    这是不可撤销的磁盘删除（旧目录加起来可能上 GB）。与 ``publish.do`` 同一个闸门
    形状：默认 False，让「忘了勾」变成一次可恢复的拒绝。
    """
    svc = _service(Path("."))
    called: list[Any] = []
    monkeypatch.setattr(
        service_mod.models_mod,
        "clean_legacy_models",
        lambda root: called.append(root) or {"removed": [], "freed_bytes": 0},
    )

    for params in ({}, {"confirmed": False}):
        with pytest.raises(WBError) as failed:
            svc.transcribe_legacy_clean(**params)
        assert failed.value.code == "VALIDATION"
        assert "确认" in str(failed.value)
    assert called == [], "没确认却调用了删除"


def test_legacy_clean_runs_once_confirmed(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """``confirmed=True`` 才真删；且删的只是登记过的旧目录，``crispasr/`` 与
    ``runtimes/`` 永不碰。"""
    (tmp_path / "faster-whisper").mkdir()
    (tmp_path / "faster-whisper" / "model.bin").write_bytes(b"x" * 16)
    (tmp_path / "crispasr" / "base").mkdir(parents=True)
    (tmp_path / "crispasr" / "base" / "ggml-base.bin").write_bytes(b"keep")
    (tmp_path / "runtimes" / "crispasr" / "cpu").mkdir(parents=True)
    (tmp_path / "runtimes" / "crispasr" / "cpu" / "crispasr.exe").write_bytes(b"keep")

    svc = _service(tmp_path)
    out = svc.transcribe_legacy_clean(confirmed=True)
    assert "faster-whisper" in out.get("removed", []), out
    assert not (tmp_path / "faster-whisper").exists(), "确认了却没删"
    assert (tmp_path / "crispasr" / "base" / "ggml-base.bin").read_bytes() == b"keep"
    assert (tmp_path / "runtimes" / "crispasr" / "cpu" / "crispasr.exe").read_bytes() == b"keep"


def test_legacy_clean_requires_the_confirmed_flag_through_the_rpc(
    tmp_path: Path,
) -> None:
    """走 RPC 面也要拦住：参数模型绑上了 ``confirmed``，裸调拿 VALIDATION。

    直接调方法是「实现层自己守住了」，绑定 ``LegacyCleanParams`` 才是「外部也进不来」。
    两条一起才证明闸门在链路上，而不只是在某个函数里。
    """
    # 绑定的是哪一个参数模型，看 ``_register`` 那条 ``r.add(...)`` 现读——
    # 直接问一个已经装好的 router 需要整套装配，而这里要钉的是「绑没绑」。
    source = Path(service_mod.__file__).read_text(encoding="utf-8")
    assert (
        'r.add("transcribe.legacy.clean", self.transcribe_legacy_clean, LegacyCleanParams)'
        in source
    ), "RPC 没绑 LegacyCleanParams，外部可以不带 confirmed 直接调"
    assert service_mod.LegacyCleanParams().confirmed is False


def test_hardware_exposes_the_four_batch4_keys(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """``transcribe_hardware`` additive 补齐 Batch 4 前端要消费的四个键。

    三态 ``backend_mode`` 必须与 ``resources.detect_asr_hardware`` 的 ``cuda_ready``
    同一判据：就绪 + 活跃变体是 vulkan + 未熔断才算 ``vulkan``。两处判据分开写，
    后果是设置页说 vulkan、底栏说 cpu。
    """
    svc = _service(tmp_path)
    monkeypatch.setattr(
        service_mod,
        "detect_nvidia_cuda",
        lambda root: {"has_nvidia": True, "cuda_ready": True, "gpu_name": "RTX 4060"},
    )
    monkeypatch.setattr(
        svc,
        "_runtime_status",
        lambda: _status(
            True,
            usable={"vulkan": True, "cpu": True},
            active_variant="vulkan",
            gpu_devices=[{"kind": "gpu", "name": "RTX 4060"}],
            first_vulkan_warmup_done=False,
        ),
    )
    data = svc.transcribe_hardware()
    assert data["runtime_variant"] == "vulkan"
    assert data["vulkan_gpus"] == [{"kind": "gpu", "name": "RTX 4060"}]
    assert data["backend_mode"] == "vulkan"
    assert data["needs_warmup_hint"] is True, "首次 Vulkan 预热没做过就该提示"


def test_backend_mode_is_cpu_on_a_cpu_only_runtime(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """只有 CPU 底座 ⇒ ``backend_mode == "cpu"``，且不该有预热提示。"""
    svc = _service(tmp_path)
    monkeypatch.setattr(
        service_mod, "detect_nvidia_cuda", lambda root: {"has_nvidia": True, "cuda_ready": False}
    )
    monkeypatch.setattr(
        svc,
        "_runtime_status",
        lambda: _status(
            True, usable={"cpu": True}, active_variant="cpu", first_vulkan_warmup_done=False
        ),
    )
    data = svc.transcribe_hardware()
    assert data["backend_mode"] == "cpu"
    assert data["needs_warmup_hint"] is False, "CPU 底座没有预热这回事"
    assert data["runtime_variant"] == "cpu"


def test_backend_mode_is_none_without_a_runtime(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """没装底座 ⇒ ``"none"``（三态里的第三态，不是空串）。"""
    svc = _service(tmp_path)
    monkeypatch.setattr(service_mod, "detect_nvidia_cuda", lambda root: {})
    monkeypatch.setattr(svc, "_runtime_status", lambda: _status(False))
    data = svc.transcribe_hardware()
    assert data["backend_mode"] == "none"
    assert data["runtime_variant"] == "none"
    assert data["vulkan_gpus"] == []
    assert data["needs_warmup_hint"] is False


def test_a_burnt_vulkan_reports_cpu_backend_mode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """熔断后即使 ``active_variant`` 还是 vulkan，也不许报 vulkan 后端。"""
    svc = _service(tmp_path)
    monkeypatch.setattr(service_mod, "detect_nvidia_cuda", lambda root: {"has_nvidia": True})
    monkeypatch.setattr(
        svc,
        "_runtime_status",
        lambda: _status(
            True,
            usable={"vulkan": False, "cpu": True},
            active_variant="vulkan",
            vulkan_unhealthy=True,
        ),
    )
    data = svc.transcribe_hardware()
    assert data["backend_mode"] == "cpu"
    assert data["needs_warmup_hint"] is False


def test_installing_the_runtime_clears_the_hardware_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """装完底座必须清硬件缓存，否则前端重启前一直看到「尚未安装」。"""
    svc = _service(Path("."))
    cleared: list[Any] = []
    monkeypatch.setattr(
        service_mod.resources_mod,
        "invalidate_hardware_cache",
        lambda root=None: cleared.append(root),
    )
    monkeypatch.setattr(
        service_mod.crispasr_runtime_mod,
        "install_runtime",
        lambda root, variant, **kw: {"ok": True, "variant": "cpu", "active_variant": "cpu"},
    )
    svc._runtime_install_job(_FakeCtx(), {"variant": "auto"})
    assert cleared == [svc.cfg.models_root], "装完没清硬件缓存"


def test_importing_the_runtime_clears_the_hardware_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """离线导入同样是一次「底座落盘」。"""
    svc = _service(Path("."))
    cleared: list[Any] = []
    monkeypatch.setattr(
        service_mod.resources_mod,
        "invalidate_hardware_cache",
        lambda root=None: cleared.append(root),
    )
    monkeypatch.setattr(
        service_mod.crispasr_runtime_mod,
        "import_runtime_zip",
        lambda root, path, variant: {"ok": True, "variant": "cpu"},
    )
    svc.transcribe_runtime_import("pkg.zip", "auto")
    assert cleared == [svc.cfg.models_root], "导入完没清硬件缓存"


def test_a_failing_runtime_install_still_clears_the_hardware_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """失败也要清：让界面别继续展示装之前那份可能已过期的读数。

    这条单独写，是因为「失败时清不清」最容易被漏——而它恰好是用户最需要看到
    真实状态的时候。
    """
    svc = _service(Path("."))
    cleared: list[Any] = []
    monkeypatch.setattr(
        service_mod.resources_mod,
        "invalidate_hardware_cache",
        lambda root=None: cleared.append(root),
    )
    monkeypatch.setattr(svc, "_runtime_status", lambda: {"ready": False})
    monkeypatch.setattr(
        service_mod.crispasr_runtime_mod,
        "install_runtime",
        lambda root, variant, **kw: {"ok": False, "reason": "下载失败"},
    )
    monkeypatch.setattr(
        service_mod.models_mod,
        "download",
        lambda root, name, **kw: {"name": name, "downloaded": True},
    )
    out = svc._model_download_job(_FakeCtx(), {"name": "base"})
    assert out.get("runtime_note"), "底座失败该挂一句可行动的话"
    assert cleared, "底座安装失败后没清硬件缓存"


def test_a_failed_install_still_clears_the_hardware_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """**失败路径也必须清缓存。**

    上一轮的清缓存写在 ``if not result.get("ok"): raise`` **之后**，于是失败时一行
    都没执行——而那正是用户最需要看到真实读数的时候：下了一半的变体目录、探活失败
    写进 state 的熔断标志，全都改了盘上状态，缓存里却还是装之前那份「尚未安装」。
    用户重试时看不出这次到底动没动。

    现在清缓存放进 ``finally``：成功、失败、以及 ``install_runtime`` 自己抛异常
    三种出口都清。
    """
    svc = _service(Path("."))
    cleared: list[Any] = []
    monkeypatch.setattr(
        service_mod.resources_mod,
        "invalidate_hardware_cache",
        lambda root=None: cleared.append(root),
    )
    monkeypatch.setattr(
        service_mod.crispasr_runtime_mod,
        "install_runtime",
        lambda root, variant, **kw: {
            "ok": False,
            "variant": "vulkan",
            "probe": {"ok": False, "error": "解压失败：磁盘空间不足"},
        },
    )
    with pytest.raises(WBError):
        svc._runtime_install_job(_FakeCtx(), {"variant": "vulkan"})
    assert cleared == [svc.cfg.models_root], "安装失败后没清硬件缓存"


def test_a_failed_install_clears_the_cache_even_when_install_raises(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``install_runtime`` 自己抛异常时同样要清——``finally`` 的另一条出口。"""
    svc = _service(Path("."))
    cleared: list[Any] = []
    monkeypatch.setattr(
        service_mod.resources_mod,
        "invalidate_hardware_cache",
        lambda root=None: cleared.append(root),
    )

    def boom(root, variant, **kw):
        raise OSError("网络断了")

    monkeypatch.setattr(service_mod.crispasr_runtime_mod, "install_runtime", boom)
    with pytest.raises(OSError):
        svc._runtime_install_job(_FakeCtx(), {"variant": "auto"})
    assert cleared == [svc.cfg.models_root], "抛异常那条出口没清硬件缓存"


def test_a_failed_install_reports_the_probe_error(monkeypatch: pytest.MonkeyPatch) -> None:
    """**错误原因不在 ``reason`` 里**：``install_runtime`` 的返回字典没有这个键。

    只读 ``reason`` 会让每一种失败都显示同一句「推理底座安装失败」——用户拿不到任何
    可行动信息。真原因在 ``probe.error``（这个变体压根没装成）。
    """
    svc = _service(Path("."))
    monkeypatch.setattr(service_mod.resources_mod, "invalidate_hardware_cache", lambda r=None: None)
    monkeypatch.setattr(
        service_mod.crispasr_runtime_mod,
        "install_runtime",
        lambda root, variant, **kw: {
            "ok": False,
            "variant": "vulkan",
            "probe": {"ok": False, "error": "解压失败：磁盘空间不足"},
        },
    )
    with pytest.raises(WBError) as failed:
        svc._runtime_install_job(_FakeCtx(), {"variant": "vulkan"})
    assert failed.value.code == "DEPENDENCY_MISSING"
    assert "解压失败：磁盘空间不足" in str(failed.value), str(failed.value)


def test_a_failed_install_prefers_the_fallback_reason_over_the_probe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """vulkan 装好但探活失败、已降级到 CPU 时，``fallback_reason`` 比 ``probe.error``
    更贴近用户看到的现场（它记的是熔断原因）。优先级：``reason`` >
    ``fallback_reason`` > ``probe.error``。"""
    svc = _service(Path("."))
    monkeypatch.setattr(service_mod.resources_mod, "invalidate_hardware_cache", lambda r=None: None)
    monkeypatch.setattr(
        service_mod.crispasr_runtime_mod,
        "install_runtime",
        lambda root, variant, **kw: {
            "ok": False,
            "variant": "vulkan",
            "probe": {"ok": False, "error": "probe 里的次要原因"},
            "fallback_reason": "vulkan 探活失败：device lost",
        },
    )
    with pytest.raises(WBError) as failed:
        svc._runtime_install_job(_FakeCtx(), {"variant": "vulkan"})
    assert "device lost" in str(failed.value)
    assert "probe 里的次要原因" not in str(failed.value)


def test_a_failed_install_with_no_reason_falls_back_to_the_generic_copy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """控制组：三个来源都空时给那句通用文案，不许抛空消息。"""
    svc = _service(Path("."))
    monkeypatch.setattr(service_mod.resources_mod, "invalidate_hardware_cache", lambda r=None: None)
    monkeypatch.setattr(
        service_mod.crispasr_runtime_mod,
        "install_runtime",
        lambda root, variant, **kw: {"ok": False},
    )
    with pytest.raises(WBError) as failed:
        svc._runtime_install_job(_FakeCtx(), {"variant": "auto"})
    assert "推理底座安装失败" in str(failed.value)
