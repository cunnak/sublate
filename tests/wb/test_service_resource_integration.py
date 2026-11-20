"""W2-Lead：service 层资源护栏集成判据。

只测 service 三个新入口的合同形状与分支，不启动 GUI、不下载任何东西。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from video_workbench.app import service as service_mod
from video_workbench.app.errors import WBError


class _FakeTranscribeCfg:
    def __init__(self, device: str = "auto") -> None:
        self.device = device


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

    def submit(
        self, job_type: str, target: Any, payload: dict[str, Any]
    ) -> dict[str, Any]:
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
    assert set(info) == {
        "has_nvidia",
        "cuda_ready",
        "configured",
        "effective",
        "gpu_name",
        "cpu_threads",
        "reason",
    }
    assert info["has_nvidia"] is True
    assert info["cuda_ready"] is True
    assert info["configured"] == "auto"
    assert info["effective"] == "cuda"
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


def test_transcribe_cuda_install_refuses_when_unsupported(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(service_mod, "cuda_install_supported", lambda: False)
    svc = _service(Path("."))
    with pytest.raises(WBError) as err:
        svc.transcribe_cuda_install()
    assert err.value.code == "UNSUPPORTED"
    assert svc.jobs.submitted == []


def test_transcribe_cuda_install_submits_one_heavy_job(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(service_mod, "cuda_install_supported", lambda: True)
    svc = _service(Path("."))
    out = svc.transcribe_cuda_install()
    assert out == {"job": svc.jobs.job}
    assert svc.jobs.submitted == [("cuda.install", None, {})]


def _start_payload(
    svc: Any, monkeypatch: pytest.MonkeyPatch, has_nvidia: bool
) -> dict[str, Any]:
    monkeypatch.setattr(
        service_mod, "detect_nvidia_cuda", lambda root: {"has_nvidia": has_nvidia}
    )
    out = svc.transcribe_start(project_ids=["p1"], model="large-v3-turbo")
    assert out["count"] == 1
    _, target, payload = svc.jobs.submitted[0]
    assert target == "p1"
    return payload


def test_transcribe_start_auto_uses_cuda_when_nvidia_present(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    svc = _service(tmp_path, device="auto")
    payload = _start_payload(svc, monkeypatch, True)
    assert payload["device"] == "cuda"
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


def test_cuda_install_job_clears_negative_cache_and_enables_cuda(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    models_root = tmp_path / "models"
    models_root.mkdir()
    (models_root / ".asr_device.json").write_text(
        json.dumps({"cuda_error": "old"}), encoding="utf-8"
    )
    monkeypatch.setattr(
        service_mod,
        "install_cuda_runtime",
        lambda **kwargs: {
            "ok": True,
            "installed": ["cublas64_12.dll"],
            "dir": str(models_root / "cuda"),
            "bytes": 123,
        },
    )
    svc = _service(models_root)
    ctx = _FakeCtx()
    result = svc._cuda_install_job(ctx, {})
    assert result["bytes"] == 123
    assert not (models_root / ".asr_device.json").exists()
    assert svc.cfg.transcribe.device == "cuda"
    assert svc.cfg.saved == 1
    assert any(name == "app.settings" for name, _ in svc.events.emitted)
    assert ctx.progress_calls[-1][0] == 1.0


def test_cuda_install_job_maps_canceled_and_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    svc = _service(tmp_path)
    monkeypatch.setattr(
        service_mod,
        "install_cuda_runtime",
        lambda **kwargs: {"canceled": True, "reason": "用户取消"},
    )
    with pytest.raises(WBError) as canceled:
        svc._cuda_install_job(_FakeCtx(), {})
    assert canceled.value.code == "CANCELED"

    monkeypatch.setattr(
        service_mod,
        "install_cuda_runtime",
        lambda **kwargs: {"ok": False, "reason": "下载失败"},
    )
    with pytest.raises(WBError) as failed:
        svc._cuda_install_job(_FakeCtx(), {})
    assert failed.value.code == "DEPENDENCY_MISSING"
