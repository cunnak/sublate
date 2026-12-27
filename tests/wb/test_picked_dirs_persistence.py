"""Defect #6：自选输出目录跨重启仍被信任 + 续跑/恢复/重试自动复用落盘的 out_dir。

两层：
- A 层：`_remember_picked_dir` 把对话框选过的目录落进 workbench.json 顶层 `picked_dirs`，
  `WorkbenchService.__init__` 读回（缺失/非法项静默跳过）；
- B 层：`resume_pipeline` / `restore_waiting_reviews` / `job_retry` 把库里已落盘任务的
  `out_dir` 重新登记为可信（仍要过「绝对 + 非设备 + 存在的目录」）。

安全边界同样在这里钉死：页面递来的任意路径、经 `app.settings.put` /
`app.desktop_prefs.put` 夹带的 `picked_dirs` 都不能让一个没选过的目录变成可信。
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any

import pytest

from video_workbench.app.errors import WBError
from video_workbench.app.service import WorkbenchService
from video_workbench.config import WorkbenchConfig
from video_workbench.core import task_modes
from video_workbench.infra import picked_dirs as picked_mod


def _norm(path: Path | str) -> str:
    return os.path.normcase(os.path.abspath(str(path)))


def _saved(cfg_path: Path) -> dict[str, Any]:
    return json.loads(Path(cfg_path).read_text(encoding="utf-8"))


def _forget_persisted_picks(cfg_path: Path) -> None:
    """模拟「旧版本落的盘 / A 层写盘失败」：只剩 B 层（库里 out_dir）能救场。"""
    data = _saved(cfg_path)
    data.pop("picked_dirs", None)
    Path(cfg_path).write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def _expect_validation(service: WorkbenchService, path: Path | str) -> None:
    with pytest.raises(WBError) as caught:
        service._resolve_manual_out_dir(str(path))
    assert caught.value.code == "VALIDATION"


@pytest.fixture
def external(tmp_path_factory) -> Path:
    """工作区之外的目录（tmp_path 的兄弟，不在任何允许根里）。"""
    return tmp_path_factory.mktemp("external_out")


@pytest.fixture
def stranger(tmp_path_factory) -> Path:
    """存在、但从没被选过的另一个外部目录。"""
    return tmp_path_factory.mktemp("stranger_out")


@pytest.fixture
def opened():
    """收集本用例开的服务，结束时统一关掉。"""
    services: list[WorkbenchService] = []

    def _open(cfg_path: Path, picker=None) -> WorkbenchService:
        svc = WorkbenchService(config_path=str(cfg_path), picker=picker)
        svc.pipelines.POLL_SECONDS = 0.02
        services.append(svc)
        return svc

    yield _open
    for svc in services:
        try:
            svc.close()
        except Exception:  # noqa: BLE001 - 已手动关过的服务再关一次无所谓
            pass


def _seed_project(service: WorkbenchService, tmp_path: Path, name: str = "ep") -> str:
    root = tmp_path / f"proj_{name}"
    root.mkdir(parents=True, exist_ok=True)
    video = root / f"{name}.mp4"
    video.write_bytes(b"\x00\x00\x00\x18ftypmp42")
    proj = service.repo.project_create(title=f"测试视频-{name}", root_dir=str(root))
    service.repo.asset_upsert_singleton(proj["id"], "source", str(video))
    service.repo.transcript_upsert(
        proj["id"],
        language="zh",
        model="stub",
        segments=[
            {"start_ms": 0, "end_ms": 15_000, "text": "开场导语内容"},
            {"start_ms": 15_000, "end_ms": 45_000, "text": "核心讨论段内容"},
        ],
    )
    return str(proj["id"])


def _wait_until(predicate, *, timeout: float = 10.0, what: str = "条件") -> Any:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.02)
    raise AssertionError(f"等待 {what} 超时（{timeout}s）")


# ------------------------------------------------------------------ A 层：落盘 + 读回


def test_picked_dir_survives_restart_and_is_accepted_after_reload(
    cfg_path, external, stranger, opened
):
    svc1 = opened(cfg_path, picker=lambda _kind: str(external))
    assert svc1.fs_pick(kind="dir")["path"] == str(external)
    svc1.close()

    assert _saved(cfg_path)["picked_dirs"] == [_norm(external)]

    svc2 = opened(cfg_path)
    assert svc2._picked_dirs == [_norm(external)]
    assert _norm(svc2._resolve_manual_out_dir(str(external))) == _norm(external)
    _expect_validation(svc2, stranger)


def test_sidecar_register_picked_dir_path_also_persists(cfg_path, external, opened):
    svc = opened(cfg_path)
    svc._remember_picked_dir(str(external))
    assert _saved(cfg_path)["picked_dirs"] == [_norm(external)]
    assert svc.cfg.picked_dirs == [_norm(external)]


def test_persisted_list_is_capped_at_32_deduped_most_recent_last(cfg_path, tmp_path_factory, opened):
    svc = opened(cfg_path)
    folders = [tmp_path_factory.mktemp(f"cap{i:02d}") for i in range(40)]
    for folder in folders:
        svc._remember_picked_dir(str(folder))
    svc._remember_picked_dir(str(folders[20]))  # 再选一次：挪到最后，不重复
    on_disk = _saved(cfg_path)["picked_dirs"]
    assert len(on_disk) == 32
    assert on_disk[-1] == _norm(folders[20])
    assert len(set(on_disk)) == 32
    assert _norm(folders[0]) not in on_disk
    assert _norm(folders[39]) in on_disk


def test_startup_skips_missing_relative_device_and_junk_entries(cfg_path, external, opened):
    data = _saved(cfg_path)
    data["picked_dirs"] = [
        _norm(external),
        _norm(external) + "_gone",
        "relative\\dir",
        "\\\\?\\C:\\device",
        "\\\\.\\pipe\\x",
        123,
        "",
        str(Path(cfg_path)),  # 是文件不是目录
    ]
    Path(cfg_path).write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    svc = opened(cfg_path)
    assert svc._picked_dirs == [_norm(external)]


def test_startup_caps_oversized_persisted_list(cfg_path, tmp_path_factory, opened):
    folders = [tmp_path_factory.mktemp(f"big{i:02d}") for i in range(40)]
    data = _saved(cfg_path)
    data["picked_dirs"] = [str(f) for f in folders]
    Path(cfg_path).write_text(json.dumps(data), encoding="utf-8")
    svc = opened(cfg_path)
    assert len(svc._picked_dirs) == 32
    assert svc._picked_dirs[-1] == _norm(folders[-1])


def test_read_only_startup_never_writes_picked_dirs_or_creates_config(tmp_path, cfg_path, opened):
    fresh = tmp_path / "fresh-home" / "workbench.json"
    cfg = WorkbenchConfig.load(str(fresh))
    assert cfg.picked_dirs == []
    assert not fresh.exists()

    before = Path(cfg_path).read_bytes()
    svc = opened(cfg_path)
    assert svc._picked_dirs == []
    assert "picked_dirs" not in _saved(cfg_path)
    assert Path(cfg_path).read_bytes() == before


def test_persist_failure_never_breaks_the_pick(cfg_path, external, opened, monkeypatch):
    svc = opened(cfg_path)

    def _boom(*_a, **_k):
        raise OSError("disk full")

    monkeypatch.setattr(svc.cfg, "save", _boom)
    svc._remember_picked_dir(str(external))  # 不抛
    assert svc._picked_dirs == [_norm(external)]
    assert svc._resolve_manual_out_dir(str(external))


def test_picked_dirs_survive_unrelated_settings_saves(cfg_path, external, opened):
    svc = opened(cfg_path)
    svc._remember_picked_dir(str(external))
    out = svc.dispatch("app.settings.put", {"values": {"ui": {"rail_collapsed": True}}})
    assert out.get("ok"), out
    assert _saved(cfg_path)["picked_dirs"] == [_norm(external)]
    assert "picked_dirs" not in svc.cfg.settings_view()
    assert "picked_dirs" not in svc.cfg.public_view()


# ------------------------------------------------------------------ 安全边界


def test_renderer_cannot_inject_picked_dirs_via_settings_put(cfg_path, stranger, opened):
    svc = opened(cfg_path)
    evil = [str(stranger)]
    for values in (
        {"picked_dirs": evil},
        {"storage": {"picked_dirs": evil}},
        {"app": {"picked_dirs": evil}},
        {"desktop": {"picked_dirs": evil}},
    ):
        out = svc.dispatch("app.settings.put", {"values": values})
        assert not out.get("ok"), (values, out)
    assert svc.cfg.picked_dirs == []
    assert svc._picked_dirs == []
    assert "picked_dirs" not in _saved(cfg_path)
    _expect_validation(svc, stranger)


def test_renderer_cannot_inject_picked_dirs_via_desktop_prefs_put(cfg_path, stranger, opened):
    svc = opened(cfg_path)
    out = svc.dispatch("app.desktop_prefs.put", {"picked_dirs": [str(stranger)]})
    assert not out.get("ok"), out
    assert svc.cfg.picked_dirs == []
    _expect_validation(svc, stranger)


def test_unpicked_external_path_is_still_rejected_everywhere(cfg_path, stranger, opened, tmp_path):
    svc = opened(cfg_path)
    _expect_validation(svc, stranger)
    _expect_validation(svc, tmp_path / "does-not-exist-anywhere")
    _expect_validation(svc, "relative\\dir")
    _expect_validation(svc, "\\\\?\\C:\\Windows")
    pid = _seed_project(svc, tmp_path, "gate")
    out = svc.dispatch(
        "task_mode.run_projects",
        {"project_ids": [pid], "steps": [{"module": "transcribe", "params": {}}], "out_dir": str(stranger)},
    )
    assert not out.get("ok")
    assert out["error"]["code"] == "VALIDATION"
    out = svc.dispatch(
        "clip.export.batch", {"project_id": pid, "candidate_ids": ["x"], "out_dir": str(stranger)}
    )
    assert not out.get("ok")
    assert out["error"]["code"] == "VALIDATION"


def test_trust_helper_rejects_non_directories_and_ignores_step_params(cfg_path, stranger, opened, tmp_path):
    svc = opened(cfg_path)
    a_file = tmp_path / "file.txt"
    a_file.write_text("x")
    for bad in ("", "relative\\dir", "\\\\?\\C:\\x", str(a_file), str(stranger) + "_gone", None):
        assert svc._trust_persisted_out_dir(bad) is False
    # 步骤 params.out_dir 是可编辑的模式配置，不是「启动时校验过」的值：不信任。
    svc._trust_persisted_payload(
        {"steps": [{"module": "clip.export", "params": {"out_dir": str(stranger)}}]}
    )
    _expect_validation(svc, stranger)
    # payload / state 里的 out_dir 才信任（且仍要此刻存在）。
    svc._trust_persisted_payload({"out_dir": str(stranger)})
    assert svc._resolve_manual_out_dir(str(stranger))


def test_trusting_persisted_dirs_does_not_write_the_config(cfg_path, external, opened):
    svc = opened(cfg_path)
    before = Path(cfg_path).read_bytes()
    assert svc._trust_persisted_out_dir(str(external)) is True
    assert Path(cfg_path).read_bytes() == before
    assert svc.cfg.picked_dirs == []


# ------------------------------------------------------------------ B 层：跨重启续跑 / 恢复 / 重试


def test_cross_restart_resume_pipeline_with_external_out_dir(cfg_path, external, tmp_path, opened):
    svc1 = opened(cfg_path, picker=lambda _k: str(external))
    svc1.fs_pick(kind="dir")
    pid = _seed_project(svc1, tmp_path, "resume")
    steps = task_modes.validate_steps([{"module": "transcribe", "params": {}}])
    run = svc1.pipelines.create_pipeline(
        mode_id="transcribe_summary",
        source_kind="local",
        title="外部目录续跑",
        out_dir=str(external),
        steps=steps,
        project_ids=[pid],
    )
    assert run is not None
    svc1.repo.job_update(run.pipeline_id, status="failed", error_code="PIPELINE_FAILED")
    svc1.close()
    _forget_persisted_picks(cfg_path)  # 只留 B 层

    svc2 = opened(cfg_path)
    assert svc2._picked_dirs == []
    _expect_validation(svc2, external)  # 重启后、续跑前：确实会被拦（复现原缺陷）

    launched: list[str] = []

    def _launch(project_ids, steps_, mode_id, collection_title, out_dir="", **_kw):
        # 下游真实路径对 out_dir 的校验就是这一句：没登记会抛 VALIDATION。
        launched.append(str(svc2._resolve_manual_out_dir(out_dir)))

    svc2.pipelines._launch = _launch
    out = svc2.dispatch("job.retry", {"id": run.pipeline_id})
    assert out.get("ok"), out
    assert launched == [str(svc2._resolve_manual_out_dir(str(external)))]
    # 登记的只是这一个目录，别的外部目录照旧不行。
    _expect_validation(svc2, external.parent / "other-unpicked")


def test_cross_restart_resume_via_layer_a_alone(cfg_path, external, tmp_path, opened):
    """A 层单独就够：重启读回名单，续跑不依赖 B 层。"""
    svc1 = opened(cfg_path, picker=lambda _k: str(external))
    svc1.fs_pick(kind="dir")
    pid = _seed_project(svc1, tmp_path, "resume_a")
    run = svc1.pipelines.create_pipeline(
        mode_id="transcribe_summary",
        source_kind="local",
        title="A 层",
        out_dir=str(external),
        steps=task_modes.validate_steps([{"module": "transcribe", "params": {}}]),
        project_ids=[pid],
    )
    svc1.repo.job_update(run.pipeline_id, status="failed", error_code="PIPELINE_FAILED")
    svc1.close()

    svc2 = opened(cfg_path)
    seen: list[str] = []
    svc2.pipelines._launch = lambda ids, s, m, c, out_dir="", **_k: seen.append(
        str(svc2._resolve_manual_out_dir(out_dir))
    )
    assert svc2.dispatch("job.retry", {"id": run.pipeline_id}).get("ok")
    assert len(seen) == 1


def test_cross_restart_restore_waiting_review_trusts_external_out_dir(
    cfg_path, external, tmp_path, opened, monkeypatch
):
    monkeypatch.setattr(task_modes, "_model_ready", lambda _svc, _name: True)
    svc1 = opened(cfg_path, picker=lambda _k: str(external))
    svc1.fs_pick(kind="dir")
    pid = _seed_project(svc1, tmp_path, "restore")
    svc1.repo.candidate_insert(
        pid, kind="segment", start_ms=0, end_ms=30_000, title="章A", score=85
    )
    steps = [
        {"module": "transcribe", "params": {}},
        {"module": "clip.analyze", "params": {"stage": "chapters"}},
        {"module": "clip.review", "params": {}},
        {"module": "clip.copy", "params": {"scope": "picked"}},
    ]
    out = svc1.dispatch(
        "task_mode.run_projects",
        {"project_ids": [pid], "steps": steps, "mode_id": "longform_to_nle", "out_dir": str(external)},
    )
    assert out.get("ok"), out
    pipeline_id = out["data"]["pipeline_id"]
    _wait_until(
        lambda: any(
            it["pipeline_id"] == pipeline_id for it in svc1.pipelines.pending_reviews()["items"]
        ),
        what="svc1 进入 waiting_review",
    )
    svc1.close()
    _forget_persisted_picks(cfg_path)

    svc2 = opened(cfg_path)  # __init__ 自动 restore_waiting_reviews
    assert _norm(external) in svc2._trusted_dirs()
    assert svc2._picked_dirs == []
    pending = [it for it in svc2.pipelines.pending_reviews()["items"] if it["pipeline_id"] == pipeline_id]
    assert pending, "重启后应恢复待挑片项"
    assert svc2._resolve_manual_out_dir(str(external))
    entries = list(svc2.pipelines._pending_reviews.values())
    assert [e["out_dir"] for e in entries if e["pipeline_id"] == pipeline_id] == [str(external)]
    svc2.pipelines.cancel_review(pending[0]["review_id"])


def test_cross_restart_job_retry_of_failed_clip_export_with_persisted_out_dir(
    cfg_path, external, tmp_path, opened
):
    svc1 = opened(cfg_path, picker=lambda _k: str(external))
    svc1.fs_pick(kind="dir")
    pid = _seed_project(svc1, tmp_path, "retry")
    payload = {"project_id": pid, "output": str(external / "a.mp4"), "out_dir": _norm(external)}
    svc1.repo.job_create("job_export_failed", "clip.export", pid, payload)
    svc1.repo.job_update("job_export_failed", status="failed", error_code="EXPORT_FAILED")
    svc1.close()
    _forget_persisted_picks(cfg_path)

    svc2 = opened(cfg_path)
    ran: list[str] = []

    def _stub(ctx, body):
        ran.append(str(svc2._resolve_manual_out_dir(str(body["out_dir"]))))
        return {"path": body["output"]}

    svc2.jobs._handlers["clip.export"] = _stub
    out = svc2.dispatch("job.retry", {"id": "job_export_failed"})
    assert out.get("ok"), out
    _wait_until(
        lambda: svc2.jobs.get(out["data"]["id"]).get("status") in ("succeeded", "failed"),
        what="重试任务结束",
    )
    assert svc2.jobs.get(out["data"]["id"])["status"] == "succeeded"
    assert len(ran) == 1


def test_picked_helpers_are_pure_and_symmetric(tmp_path):
    folder = tmp_path / "d"
    folder.mkdir()
    assert picked_mod.usable_dir(str(folder)) == _norm(folder)
    assert picked_mod.usable_dir(str(folder / "nope")) == ""
    assert picked_mod.normalize("") == ""
    assert picked_mod.clean_config_list("not-a-list") == []
    items: list[str] = []
    for i in range(40):
        picked_mod.push(items, f"/x/{i}")
    assert len(items) == 32 and items[-1] == "/x/39"


def test_layer_b_trust_does_not_evict_layer_a_and_skips_orphan_review(
    cfg_path, tmp_path_factory, opened
):
    ext_root = tmp_path_factory.mktemp("layer_ab_ext")
    a_dirs = []
    for idx in range(32):
        d = ext_root / f"a_dir_{idx}"
        d.mkdir()
        a_dirs.append(d)
    b_dirs = []
    for idx in range(10):
        d = ext_root / f"b_dir_{idx}"
        d.mkdir()
        b_dirs.append(d)
    orphan_dir = ext_root / "orphan_dir"
    orphan_dir.mkdir()

    svc1 = opened(cfg_path)
    for d in a_dirs:
        svc1._remember_picked_dir(str(d))
    svc1.close()

    svc2 = opened(cfg_path)
    assert len(svc2._picked_dirs) == 32
    for d in b_dirs:
        assert svc2._trust_persisted_out_dir(str(d)) is True
    # B 层信任不挤占 A 层 32 槽位
    assert len(svc2._picked_dirs) == 32
    for d in a_dirs:
        assert svc2._resolve_manual_out_dir(str(d)) == d.resolve()
    for d in b_dirs:
        assert svc2._resolve_manual_out_dir(str(d)) == d.resolve()

    # 孤儿 waiting_review（项目已删）不应把 orphan_dir 登记进信任集合
    svc2.repo.job_create(
        "pipe_orphan_review",
        "pipeline.run",
        None,
        {
            "mode_id": "clip",
            "source_kind": "projects",
            "steps": [{"module": "clip.review", "params": {}}, {"module": "clip.export", "params": {}}],
            "project_ids": ["pj_deleted_404"],
            "out_dir": str(orphan_dir),
        },
    )
    svc2.repo.job_update(
        "pipe_orphan_review",
        status="running",
        result={
            "waiting_review": True,
            "pending_reviews": [{"review_id": "rev_orphan", "project_id": "pj_deleted_404"}],
            "review_contexts": {
                "rev_orphan": {
                    "review_id": "rev_orphan",
                    "project_id": "pj_deleted_404",
                    "pipeline_id": "pipe_orphan_review",
                    "out_dir": str(orphan_dir),
                    "post_steps": [{"module": "clip.export", "params": {}}],
                }
            },
            "groups": [],
        },
    )
    assert svc2.pipelines.restore_waiting_reviews() == 0
    with pytest.raises(WBError) as exc_info:
        svc2._resolve_manual_out_dir(str(orphan_dir))
    assert exc_info.value.code == "VALIDATION"
