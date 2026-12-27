"""Regression checks for the Wave 3 decomposition of ``core.task_modes``."""

from __future__ import annotations

import ast
import pathlib
from types import SimpleNamespace

from video_workbench.core import modes, task_modes

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
TASK_MODES_PATH = REPO_ROOT / "video_workbench" / "core" / "task_modes.py"
MODES_DIR = REPO_ROOT / "video_workbench" / "core" / "modes"

REQUIRED_FACADE_SYMBOLS = (
    "BUILTIN_TASK_MODES", "DEFAULT_TASK_MODE_ID", "MODULE_GROUPS", "MODULE_ORDER",
    "MODULE_SPECS", "PipelineCoordinator", "PipelineRunTracker",
    "_MERGED_GROUP_KEY", "_PICKED_SCOPE_MODULES", "_PICKED_SCOPE_OPTION",
    "_PICKED_WITH_HL_SCOPE_OPTION", "_PIPELINE_PUSH_SECONDS", "_PIPELINE_SCHEMA_VERSION",
    "_SEGMENT_ONLY_CLIP_MODULES", "_SHARED_COLLECTION_KEY", "_SHARED_DOWNLOAD_KEY",
    "_SHARED_MERGE_KEY", "_SUMMARY_KEYS", "_SYNC_MODULES", "_bool",
    "_build_remaining_step_details", "_eligible_kinds_for", "_err_text",
    "_export_preset", "_extract_project_ids", "_extract_reused_project_ids",
    "_file_audio", "_job_id", "_model_ready", "_model_spec", "_number",
    "_overall_progress", "_pipeline_stage", "_public_pending", "_public_review",
    "_range", "_run_toast", "_seconds_to_ms", "_select", "_serialize_review_context",
    "_slot", "_slot_contribution", "_slot_kind", "_summary_of", "_text",
    "_to_bool", "_tri_bool", "all_modes", "builtin_mode", "default_params",
    "ensure_prerequisites", "groups_view", "logger", "module_label",
    "modules_view", "normalize_steps", "validate_config_modes", "validate_steps",
)


def test_task_modes_facade_shrunk_and_submodules_bounded() -> None:
    facade_lines = len(TASK_MODES_PATH.read_text(encoding="utf-8").splitlines())
    assert facade_lines < 400, f"task_modes.py should stay < 400 lines, got {facade_lines}"

    py_files = sorted(MODES_DIR.glob("*.py"))
    assert len(py_files) >= 15
    for path in py_files:
        count = len(path.read_text(encoding="utf-8").splitlines())
        assert count <= 600, f"{path.name} exceeds 600 lines ({count})"


def test_static_imports_only_no_importlib() -> None:
    for path in [TASK_MODES_PATH, *sorted(MODES_DIR.glob("*.py"))]:
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                assert all(a.name.split(".")[0] != "importlib" for a in node.names), path.name
            elif isinstance(node, ast.ImportFrom):
                assert not (node.module or "").startswith("importlib"), path.name
            elif isinstance(node, ast.Name):
                assert node.id != "importlib", path.name


def test_all_facade_symbols_reexported() -> None:
    for name in REQUIRED_FACADE_SYMBOLS:
        assert hasattr(task_modes, name), f"Missing task_modes.{name}"
        if name != "logger":
            assert hasattr(modes, name), f"Missing modes.{name}"
    assert task_modes.PipelineCoordinator is modes.PipelineCoordinator
    assert task_modes.PipelineRunTracker is modes.PipelineRunTracker
    assert task_modes.MODULE_SPECS is modes.MODULE_SPECS
    assert len(task_modes.MODULE_SPECS) == len(task_modes.MODULE_ORDER)


def test_model_ready_monkeypatch_propagates_to_coordinator(monkeypatch) -> None:
    calls: list[str] = []

    def fake_model_ready(_svc, name: str) -> bool:
        calls.append(name)
        return True

    started: list[dict] = []

    class FakeService:
        cfg = SimpleNamespace(models_root="", transcribe=SimpleNamespace(model="small"))
        repo = SimpleNamespace(
            project_get=lambda _pid: {"id": "p1", "title": "demo", "source_path": ""},
            subtitle_latest=lambda _pid: None,
        )
        jobs = SimpleNamespace(get=lambda _jid: {"id": "jb_1", "status": "succeeded"})

        def transcribe_start(self, **kwargs):
            started.append(kwargs)
            return {"jobs": [{"job_id": "jb_1"}]}

    monkeypatch.setattr(task_modes, "_model_ready", fake_model_ready)
    coord = task_modes.PipelineCoordinator(FakeService())
    coord._transcribe("p1", {"engine": "", "language": ""})
    assert len(calls) == 1
    assert len(started) == 1
    assert started[0]["project_ids"] == ["p1"]


def test_logger_and_slot_kind_monkeypatch_propagate(monkeypatch) -> None:
    warnings: list[str] = []
    monkeypatch.setattr(
        task_modes.logger,
        "warning",
        lambda msg, *args: warnings.append(msg % args if args else str(msg)),
    )
    monkeypatch.setattr(task_modes, "_slot_kind", lambda _mod, _params=None: "custom_kind")

    class BrokenService:
        events = SimpleNamespace(
            emit=lambda *_args, **_kwargs: (_ for _ in ()).throw(RuntimeError("boom"))
        )
        repo = SimpleNamespace(
            project_get=lambda _pid: {"id": "p1", "title": "demo"},
            job_get=lambda _jid: {"id": "pj_1", "status": "running", "result_json": "{}"},
            job_update=lambda *_args, **_kwargs: (_ for _ in ()).throw(RuntimeError("db down")),
        )

    tracker = task_modes.PipelineRunTracker(
        SimpleNamespace(
            service=BrokenService(),
            _project_title=lambda _pid, _order=0: "demo",
        ),
        pipeline_id="pj_1",
        mode_id="transcribe_summary",
        mode_name="test",
        steps=task_modes.validate_steps([{"module": "transcribe"}]),
        project_ids=["p1"],
    )
    assert tracker.slots()[0]["kind"] == "custom_kind"
    tracker.push(force=True)
    assert warnings


def test_coordinator_and_tracker_surface_preserved() -> None:
    for method in (
        "resolve_steps",
        "start_for_projects",
        "run_for_existing_projects",
        "start_for_download",
        "pending_merges",
        "confirm_merge",
        "cancel_merge",
        "pending_reviews",
        "confirm_review",
        "cancel_review",
        "restore_waiting_reviews",
        "create_pipeline",
        "get_run",
        "cancel_pipeline",
        "resume_pipeline",
        "attach_retried_child",
        "shutdown",
        "_run_project",
        "_run_step",
        "_wait_job",
    ):
        assert callable(getattr(task_modes.PipelineCoordinator, method))

    for method in (
        "snapshot",
        "stage_text",
        "progress",
        "push",
        "finish",
        "restore_from_snapshot",
    ):
        assert callable(getattr(task_modes.PipelineRunTracker, method))
