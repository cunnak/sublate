# -*- coding: utf-8 -*-
"""批次 6 挂起后端 3 处修复回归单测（D23 1A）：
1. SummaryRefineParams 接受并透传 model；
2. CollectionOverviewParams 接受并透传 model；
3. _style_preview_frame 查 kind == "source"（而非不存在的 "video"）。
"""

from pathlib import Path

from video_workbench.app.service import (
    CollectionOverviewParams,
    SummaryRefineParams,
    WorkbenchService,
)


def test_summary_refine_params_accepts_model() -> None:
    parsed = SummaryRefineParams.model_validate(
        {
            "project_id": "proj_1",
            "requirement": "精简第三段并补充数据",
            "role": "wengao",
            "summary_id": "sum_1",
            "model": "openai:gpt-4o",
        }
    )
    assert parsed.model == "openai:gpt-4o"


def test_collection_overview_params_accepts_model() -> None:
    parsed = CollectionOverviewParams.model_validate(
        {
            "collection": "测试合集",
            "role": "wengao",
            "extra": "突出主线对比",
            "model": "openai:gpt-4o",
        }
    )
    assert parsed.model == "openai:gpt-4o"


def test_style_preview_frame_queries_source_asset_kind(tmp_path: Path, monkeypatch) -> None:
    cfg = tmp_path / "workbench.json"
    svc = WorkbenchService(config_path=str(cfg))
    try:
        proj_dir = tmp_path / "proj"
        proj_dir.mkdir()
        src_file = proj_dir / "demo.mp4"
        src_file.write_bytes(b"\x00\x00\x00\x18ftypmp42")
        svc.repo.project_create(
            id="proj_style_src",
            title="source asset test",
            root_dir=str(proj_dir),
            stage="new",
            status="idle",
        )
        svc.repo.asset_upsert_singleton(
            "proj_style_src",
            "source",
            str(src_file),
            bytes=src_file.stat().st_size,
            duration_ms=5000,
        )

        called_cmd: list[str] = []

        def fake_require():
            return ("ffmpeg", "ffprobe")

        def fake_run(cmd: list[str]):
            called_cmd.extend(cmd)
            out_path = Path(cmd[-1])
            out_path.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 32)

        monkeypatch.setattr(svc._ffmpeg, "require", fake_require)
        monkeypatch.setattr(svc._ffmpeg, "run", fake_run)

        frame_path = svc._style_preview_frame("proj_style_src", 1500)
        assert frame_path != ""
        assert Path(frame_path).is_file()
        assert str(src_file) in called_cmd
    finally:
        svc.close()
