"""导出队列与导出参数的 M5-1 行为测试。

这里守两类东西：`ExportQueueItem` 的 12 个字段（含 D15 additive 的
`force_software`）必须与 `desktop/shared/ipc-contract.ts` 一字不差；
队列泵必须串行，`up`/`down` 才真的有意义。
"""

from __future__ import annotations

from pathlib import Path

from video_workbench.core import exporter

CONTRACT_FIELDS = {
    "id",
    "project_id",
    "title",
    "status",
    "progress",
    "estimated_bytes",
    "output_path",
    "encoder",
    "error_code",
    "error_message",
    "force_software",
}


def _queue(**kwargs) -> exporter.ExportQueue:
    return exporter.ExportQueue(**kwargs)


def test_item_view_is_exactly_the_contract_shape():
    queue = _queue(id_factory=lambda: "q_1")
    row = queue.add(
        project_id="pj",
        title="片头",
        output_path="C:/out/a.mp4",
        estimated_bytes=123,
        encoder="h264_nvenc",
        params={"source": "C:/media/a.mp4"},
    )
    assert set(row) == CONTRACT_FIELDS
    assert row["id"] == "q_1"
    assert row["force_software"] is False
    assert "params" not in row  # 内部参数不外泄给渲染层


def test_queue_pump_is_serial_and_only_launches_queued_head():
    launched: list[str] = []
    queue = _queue(
        id_factory=iter(["q_1", "q_2"]).__next__, launch=lambda item: launched.append(item["id"])
    )
    queue.add(project_id="pj", title="一", output_path="C:/out/1.mp4")
    queue.add(project_id="pj", title="二", output_path="C:/out/2.mp4")

    first = queue.pump()
    assert first is not None and first["id"] == "q_1"
    assert queue.running()["id"] == "q_1"
    assert queue.pump() is None  # 已有 running，不并发
    assert launched == ["q_1"]

    queue.update("q_1", status="done", progress=100)
    second = queue.pump()
    assert second is not None and second["id"] == "q_2"
    assert launched == ["q_1", "q_2"]


def test_queue_pump_marks_item_failed_when_launch_raises():
    def boom(_item):
        raise RuntimeError("job manager down")

    queue = _queue(id_factory=lambda: "q_bad", launch=boom)
    queue.add(project_id="pj", title="坏", output_path="C:/out/bad.mp4")
    assert queue.pump() is None
    row = queue.raw("q_bad")
    assert row["status"] == "failed"
    assert row["error_code"] == "INTERNAL"
    assert "job manager down" in row["error_message"]


def test_queue_up_down_swaps_neighbours_and_ignores_edges():
    queue = _queue(id_factory=iter(["a", "b", "c"]).__next__)
    for name in ("甲", "乙", "丙"):
        queue.add(project_id="pj", title=name, output_path=f"C:/out/{name}.mp4")

    queue.control("c", "up")
    assert [item["id"] for item in queue.items()] == ["a", "c", "b"]
    queue.control("a", "up")  # 队首再上移是幂等空操作
    assert [item["id"] for item in queue.items()] == ["a", "c", "b"]
    queue.control("b", "down")  # 队尾再下移同理
    assert [item["id"] for item in queue.items()] == ["a", "c", "b"]


def test_queue_control_rejects_unknown_action_but_is_idempotent_for_missing_ids():
    queue = _queue()
    try:
        queue.control("nope", "explode")
    except ValueError as exc:
        assert "未知队列操作" in str(exc)
    else:  # pragma: no cover - 明确失败比静默通过好
        raise AssertionError("未知操作必须抛 ValueError")
    assert queue.control("missing", "pause") == {"ok": True}


def test_change_output_rebuilds_new_item_and_cancels_original():
    queue = _queue(id_factory=iter(["q_src", "q_new"]).__next__)
    source = queue.add(
        project_id="pj",
        title="换输出",
        output_path="C:/out/old.mp4",
        encoder="h264_nvenc",
        params={"source": "C:/media/a.mp4", "start_ms": 1000, "end_ms": 13000},
        duration_sec=12,
        bitrate_bps=4_000_000,
    )
    source_raw = queue.raw(str(source["id"]))
    assert source_raw is not None

    changed = queue.change_output(str(source["id"]), " C:/out/new.mp4 ")
    assert changed is not None
    assert changed["id"] == "q_new"

    new_raw = queue.raw("q_new")
    assert new_raw is not None
    assert new_raw["status"] == "queued"
    assert new_raw["output_path"] == "C:/out/new.mp4"
    assert new_raw["params"] == source_raw["params"]
    assert new_raw["duration_sec"] == 12
    assert new_raw["bitrate_bps"] == 4_000_000
    assert new_raw["estimated_bytes"] > 0
    assert new_raw["encoder"] == "h264_nvenc"
    assert queue.raw("q_src")["status"] == "canceled"


def test_change_output_keeps_terminal_source_status_and_rejects_empty_path():
    queue = _queue(id_factory=iter(["q_done", "q_new"]).__next__)
    queue.add(
        project_id="pj",
        title="已完成",
        output_path="C:/out/done.mp4",
        estimated_bytes=12345,
        status="done",
    )

    changed = queue.change_output("q_done", "C:/out/new.mp4")
    assert changed is not None
    assert queue.raw("q_done")["status"] == "done"
    assert queue.raw(str(changed["id"]))["estimated_bytes"] == 12345

    assert queue.change_output("missing", "C:/out/new.mp4") is None
    try:
        queue.change_output("q_done", "  ")
    except ValueError as exc:
        assert "输出路径不能为空" in str(exc)
    else:  # pragma: no cover - 明确失败比静默通过好
        raise AssertionError("空输出路径必须抛 ValueError")


def test_change_output_leaves_running_source_running():
    queue = _queue(id_factory=iter(["q_run", "q_new"]).__next__)
    queue.add(
        project_id="pj",
        title="正在跑",
        output_path="C:/out/run.mp4",
        estimated_bytes=1000,
        status="running",
    )

    changed = queue.change_output("q_run", "C:/out/new.mp4")
    assert changed is not None
    assert changed["id"] == "q_new"
    assert queue.raw("q_run")["status"] == "running"


def test_change_output_rpc_returns_new_id_and_preserves_params(service):
    service._export_queue.launch = None
    media_root = Path(service.cfg.media_root)
    before_path = str(media_root / "before.mp4")
    after_path = str(media_root / "after.mp4")
    source = service._export_queue.add(
        project_id="pj",
        title="RPC 换输出",
        output_path=before_path,
        params={"source": "C:/media/a.mp4"},
        duration_sec=5,
        bitrate_bps=8_000_000,
    )
    before = service._export_queue.raw(str(source["id"]))
    assert before is not None

    result = service.dispatch(
        "export.queue.change_output",
        {"item_id": str(source["id"]), "output_path": after_path},
    )
    assert result["ok"] is True
    new_id = result["data"]["id"]
    assert new_id != source["id"]
    after = service._export_queue.raw(new_id)
    assert after is not None
    assert after["params"] == before["params"]
    assert after["estimated_bytes"] > 0
    assert service._export_queue.raw(str(source["id"]))["status"] == "canceled"
