"""Wave 3 decomposition guardrails for ``video_workbench.app.service``.

Verifies that splitting ``service.py`` into ``app/schemas/`` and ``app/handlers/``
preserves the 180-method RPC contract, module-level re-exports, dynamic monkeypatch
propagation into extracted handler mixins, and PyInstaller static import discoverability.
"""

from __future__ import annotations

import ast
import pathlib

import pytest

from video_workbench.app import service as service_mod

ROOT = pathlib.Path(__file__).resolve().parents[2]
APP_DIR = ROOT / "video_workbench" / "app"
RPC_BASELINE = ROOT / "tests" / "wb" / "rpc_baseline.txt"


def _expected_rpc_routes() -> set[str]:
    return {
        ln.strip()
        for ln in RPC_BASELINE.read_text(encoding="utf-8").splitlines()
        if ln.strip() and not ln.strip().startswith("#")
    }


def _line_count(path: pathlib.Path) -> int:
    data = path.read_bytes()
    return 0 if not data else data.count(b"\n") + (0 if data.endswith(b"\n") else 1)


def test_service_facade_and_submodules_line_limits() -> None:
    svc_lines = _line_count(APP_DIR / "service.py")
    assert svc_lines < 1200, f"service.py should be < 1200 lines, got {svc_lines}"

    schemas_dir = APP_DIR / "schemas"
    handlers_dir = APP_DIR / "handlers"
    assert schemas_dir.is_dir(), "video_workbench/app/schemas package missing"
    assert handlers_dir.is_dir(), "video_workbench/app/handlers package missing"

    schema_files = sorted(schemas_dir.glob("*.py"))
    handler_files = sorted(handlers_dir.glob("*.py"))
    assert len(schema_files) >= 5
    assert len(handler_files) >= 20

    for path in [*schema_files, *handler_files]:
        lines = _line_count(path)
        assert lines <= 600, f"{path.relative_to(ROOT)} exceeds 600 lines ({lines})"


def test_service_static_imports_for_pyinstaller() -> None:
    src = (APP_DIR / "service.py").read_text(encoding="utf-8")
    tree = ast.parse(src)
    imported_from: set[str] = set()
    for node in tree.body:
        if isinstance(node, ast.ImportFrom) and node.module:
            imported_from.add(node.module)
    assert "video_workbench.app.schemas" in imported_from
    assert "video_workbench.app.handlers" in imported_from
    assert "import_module(" not in src, "Avoid dynamic importlib loading in service.py"


def test_rpc_baseline_preserved_exactly(tmp_path: pathlib.Path) -> None:
    cfg_path = tmp_path / "workbench.json"
    svc = service_mod.WorkbenchService(config_path=str(cfg_path))
    try:
        routes = set(svc.router.names())
        expected = _expected_rpc_routes()
        assert len(expected) == 180
        assert routes == expected, (
            f"RPC mismatch: extra={sorted(routes - expected)} missing={sorted(expected - routes)}"
        )
    finally:
        svc.close()


def test_key_reexports_exist_on_service_module() -> None:
    required = (
        "ChatClient",
        "ClipDeliverParams",
        "CollectionOverviewParams",
        "LegacyCleanParams",
        "SummaryRefineParams",
        "WorkbenchService",
        "_NLE_EXPORT_LOCK",
        "_ProgressWindow",
        "_llm_code",
        "_usage_totals",
        "_version_row",
        "atomic_write_text",
        "clip_longform",
        "clip_refine",
        "clipper",
        "detect_encoder",
        "detect_nvidia_cuda",
        "detect_software_encoder",
        "ensure_free_space",
        "import_videos",
        "make_download_handler",
        "roles_payload",
        "summarizer",
        "MAX_BATCH_PROJECTS",
        "MAX_DROP_PATHS",
        "SOURCE_GROUPS",
    )
    missing = [name for name in required if not hasattr(service_mod, name)]
    assert missing == [], f"Missing re-exports on video_workbench.app.service: {missing}"


def test_monkeypatch_detect_encoder_propagates_to_handler(
    tmp_path: pathlib.Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[tuple[object, ...], dict[str, object]]] = []

    def _fake_detect_encoder(*args: object, **kwargs: object) -> str:
        calls.append((args, kwargs))
        return "h264_nvenc"

    def _fake_detect_software_encoder(*args: object, **kwargs: object) -> str:
        return "libopenh264"

    monkeypatch.setattr(service_mod, "detect_encoder", _fake_detect_encoder)
    monkeypatch.setattr(service_mod, "detect_software_encoder", _fake_detect_software_encoder)

    cfg_path = tmp_path / "workbench.json"
    svc = service_mod.WorkbenchService(config_path=str(cfg_path))
    try:
        svc._active_encoder = ""
        svc._software_encoder = ""
        assert svc._encoder_name.__module__ == "video_workbench.app.handlers.system_core"
        assert svc._encoder_name() == "h264_nvenc"
        assert len(calls) == 1
        assert svc._software_encoder_name() == "libopenh264"
    finally:
        svc.close()


def test_monkeypatch_atomic_write_text_propagates_to_handler(
    tmp_path: pathlib.Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    written: list[pathlib.Path] = []
    real_write = service_mod.atomic_write_text

    def _spy_write(path: pathlib.Path, text: str, *args: object, **kwargs: object) -> None:
        written.append(pathlib.Path(path))
        real_write(path, text, *args, **kwargs)

    monkeypatch.setattr(service_mod, "atomic_write_text", _spy_write)

    cfg_path = tmp_path / "workbench.json"
    svc = service_mod.WorkbenchService(config_path=str(cfg_path))
    try:
        target = tmp_path / "demo_note.txt"
        service_mod._dump_json(target, {"ok": True})
        assert written == [target]
    finally:
        svc.close()
