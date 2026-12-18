"""任务状态机的验收（P0-05）。

任务系统是这个应用里唯一"异步、多线程、会失败重试"的东西，因此验收标准不是
"能跑完"，而是：状态一定落库、进度在 0..1、取消一定生效、重试一定是新的一条记录。
"""

from __future__ import annotations

import time

import pytest

from video_workbench.app.errors import WBError


def _wait(service, job_id: str, statuses: set[str], timeout: float = 15.0) -> dict:
    deadline = time.time() + timeout
    row: dict = {}
    while time.time() < deadline:
        row = service.dispatch("job.get", {"id": job_id})["data"]
        if row["status"] in statuses:
            return row
        time.sleep(0.05)
    raise AssertionError(
        f"任务 {job_id} 在 {timeout}s 内没有进入 {statuses}，最后状态 {row.get('status')}"
    )


def test_demo_job_runs_to_success(service):
    job = service.dispatch("job.demo.submit", {"seconds": 0.5})["data"]
    assert job["status"] in ("queued", "running")
    assert job["progress"] == 0

    done = _wait(service, job["id"], {"succeeded", "failed", "canceled"})
    assert done["status"] == "succeeded", done
    assert done["progress"] == 1.0
    assert done["result"] == {"seconds": 0.5}
    assert done["started_at"] and done["finished_at"]

    listed = service.dispatch("job.list")["data"]
    assert job["id"] in [row["id"] for row in listed]


def test_cancel_stops_running_job(service):
    job = service.dispatch("job.demo.submit", {"seconds": 5})["data"]
    time.sleep(0.2)
    service.dispatch("job.cancel", {"id": job["id"]})

    done = _wait(service, job["id"], {"succeeded", "failed", "canceled"}, timeout=10)
    assert done["status"] == "canceled", done
    assert done["error_code"] == "CANCELED"


def test_cancel_completed_job_is_idempotent(service):
    job = service.dispatch("job.demo.submit", {"seconds": 0.5})["data"]
    _wait(service, job["id"], {"succeeded"})
    again = service.dispatch("job.cancel", {"id": job["id"]})
    assert again["ok"] is True
    assert again["data"]["status"] == "succeeded"


def test_retry_creates_new_record_with_attempt_count(service):
    job = service.dispatch("job.demo.submit", {"seconds": 0.5})["data"]
    _wait(service, job["id"], {"succeeded"})

    again = service.dispatch("job.retry", {"id": job["id"]})["data"]
    assert again["id"] != job["id"], "重试必须是新记录，覆盖旧记录会丢掉失败历史"
    assert again["attempts"] == 1
    assert again["payload"] == {"seconds": 0.5}
    _wait(service, again["id"], {"succeeded"})


def test_retry_while_running_is_conflict(service):
    job = service.dispatch("job.demo.submit", {"seconds": 5})["data"]
    time.sleep(0.2)
    try:
        resp = service.dispatch("job.retry", {"id": job["id"]})
        assert resp["ok"] is False
        assert resp["error"]["code"] == "CONFLICT"
    finally:
        service.dispatch("job.cancel", {"id": job["id"]})
        _wait(service, job["id"], {"canceled", "succeeded", "failed"}, timeout=10)


def test_unknown_job_type_is_unsupported(service):
    with pytest.raises(WBError) as info:
        service.jobs.submit("no.such.job")
    assert info.value.code == "UNSUPPORTED"


def test_cancel_unknown_job(service):
    resp = service.dispatch("job.cancel", {"id": "job_nope"})
    assert resp["ok"] is False
    assert resp["error"]["code"] == "NOT_FOUND"


def test_progress_and_log_events_are_emitted(service):
    """界面靠事件推进度条；只落库不发事件的话进度条会一直是 0。"""
    import json

    updates: list[dict] = []
    logs: list[dict] = []

    def sink(name: str, payload_json: str) -> None:
        payload = json.loads(payload_json)
        (updates if name == "job.updated" else logs).append(payload)

    service.events.set_sink(sink)
    job = service.dispatch("job.demo.submit", {"seconds": 1.0})["data"]
    _wait(service, job["id"], {"succeeded"})
    time.sleep(0.4)  # 节流线程 flush

    assert any(item.get("id") == job["id"] and item.get("progress") is not None for item in updates)
    # 日志按 200ms 攒批发出：一条事件里带 `lines` 数组（见 events.py）
    flat = [line for item in logs for line in (item.get("lines") or [])]
    assert any("[demo]" in str(line) for line in flat), f"没收到任务日志：{logs}"


def test_job_target_title_decoration(service, tmp_path):
    """任务列表要显示「这条任务动的是谁」。装饰只活在查询出口，库里一列都不加。

    四种形状各钉一条：项目类读 wb_project.title；批量下载读合集名并带总集数；
    单集下载把分 P 名接在主名后面；没有目标的类型整个键都不出现（不是 None、
    也不是空串）；job.list 出口与 job.get 出口必须给出同一份装饰——只补一个
    出口等于任务中心仍然认不出片子。
    """
    title = "装饰测试片名"
    project = service.repo.project_create(title=title, root_dir=str(tmp_path))
    pid = str(project["id"])

    proj_job = "job_deco_proj"
    service.repo.job_create(proj_job, "transcribe", pid, {"pid": pid})

    collection = "装饰测试合集"
    batch_job = "job_deco_batch"
    service.repo.job_create(
        batch_job,
        "download.batch",
        None,
        {"collection_title": collection, "page_count": 7},
    )

    bare_job = "job_deco_bare"
    service.repo.job_create(bare_job, "cuda.install", None, {})

    item_title = "装饰测试单集"
    part_title = "装饰测试分P"
    item_job = "job_deco_item"
    service.repo.job_create(
        item_job,
        "download.item",
        None,
        {"item": {"title": item_title, "part_title": part_title}},
    )
    single_job = "job_deco_item_single"
    service.repo.job_create(single_job, "download.item", None, {"item": {"title": item_title}})

    row = service.dispatch("job.get", {"id": proj_job})["data"]
    assert row["target_title"] == title

    row = service.dispatch("job.get", {"id": batch_job})["data"]
    assert row["target_title"] == collection
    assert row["batch_total"] == 7

    row = service.dispatch("job.get", {"id": item_job})["data"]
    assert row["target_title"] == f"{item_title} - {part_title}"

    row = service.dispatch("job.get", {"id": single_job})["data"]
    assert row["target_title"] == item_title

    row = service.dispatch("job.get", {"id": bare_job})["data"]
    assert "target_title" not in row
    assert "batch_total" not in row

    listed = {item["id"]: item for item in service.dispatch("job.list")["data"]}
    assert listed[proj_job]["target_title"] == title
    assert listed[batch_job]["target_title"] == collection
    assert listed[batch_job]["batch_total"] == 7
    assert listed[item_job]["target_title"] == f"{item_title} - {part_title}"
    assert listed[single_job]["target_title"] == item_title
    assert "target_title" not in listed[bare_job]


def test_batch_target_title_falls_back_to_item_titles(service):
    """没有合集名时，批量任务必须退到**批次里的条目标题**，不能只剩裸 job_id。

    这是任务中心的一个真实死角：单集下载与「下载这一P」都不带 collection_title，
    于是那条任务在列表里只显示 ``job_xxxxxxxx``——用户认不出它对应哪条片子。

    items 要能从**两个来源**读到：排队/进行中时只有 payload（result 还是空的），
    完成后 payload 可能被裁剪但 result.items 一定在。只看一边会让任务在某个
    阶段突然丢掉标题。
    """
    # 1) 单集：直接显示那一集的标题（不带「等 N 集」）。
    single = "job_batch_single"
    service.repo.job_create(single, "download.batch", None, {"items": [{"title": "第一讲 行列式"}]})
    row = service.dispatch("job.get", {"id": single})["data"]
    assert row["target_title"] == "第一讲 行列式"

    # 2) 多集：第一集标题 + 总集数。与 merge.run 的「成片.mp4 · 3 段」同一取向：
    #    先让人认出来，再谈精确。
    multi = "job_batch_multi"
    service.repo.job_create(
        multi,
        "download.batch",
        None,
        {"items": [{"title": "第一讲"}, {"title": "第二讲"}, {"title": "第三讲"}]},
    )
    row = service.dispatch("job.get", {"id": multi})["data"]
    assert row["target_title"] == "第一讲 等 3 集"

    # 3) 只有 result 里有 items（payload 被裁掉/重试时换了形状）：仍然要认出来。
    from_result = "job_batch_result"
    service.repo.job_create(from_result, "download.batch", None, {})
    service.repo.job_update(
        from_result,
        result={"items": [{"title": "甲"}, {"title": "乙"}]},
    )
    row = service.dispatch("job.get", {"id": from_result})["data"]
    assert row["target_title"] == "甲 等 2 集"

    # 4) 一条都取不到：整个键不出现（不是空串、也不是 None）。
    empty = "job_batch_empty"
    service.repo.job_create(empty, "download.batch", None, {})
    row = service.dispatch("job.get", {"id": empty})["data"]
    assert "target_title" not in row

    # 5) 合集名优先于条目标题：合集名是提交方给的、更准确。
    named = "job_batch_named"
    service.repo.job_create(
        named,
        "download.batch",
        None,
        {"collection_title": "线性代数 全集", "items": [{"title": "第一讲"}]},
    )
    row = service.dispatch("job.get", {"id": named})["data"]
    assert row["target_title"] == "线性代数 全集"

    # list 出口与 get 出口必须给出同一份装饰——只补一个出口等于任务中心仍认不出。
    listed = {item["id"]: item for item in service.dispatch("job.list")["data"]}
    assert listed[single]["target_title"] == "第一讲 行列式"
    assert listed[multi]["target_title"] == "第一讲 等 3 集"
    assert listed[from_result]["target_title"] == "甲 等 2 集"
    assert "target_title" not in listed[empty]
    assert listed[named]["target_title"] == "线性代数 全集"


# ---------------------------------------------------------------------------
# 自动化父任务（pipeline.run）：标题装饰、父子绑定、批量透传
# ---------------------------------------------------------------------------


def test_pipeline_target_title_names_the_mode_and_the_material(service):
    """父卡没有项目行，它的"目标"是「哪个模式 + 哪批素材」，两段都在 payload 里。

    缺一段就只显示那一段——宁短不编；两段都空时整个键都不出现（不是空串），
    否则界面会给它画一行空白标题。
    """
    both = "job_pipe_both"
    service.repo.job_create(
        both,
        "pipeline.run",
        None,
        {"mode_name": "转录与总结", "title": "装饰测试片名"},
    )
    only_mode = "job_pipe_mode"
    service.repo.job_create(only_mode, "pipeline.run", None, {"mode_name": "转录与总结"})
    only_title = "job_pipe_title"
    service.repo.job_create(only_title, "pipeline.run", None, {"title": "装饰测试片名"})
    nothing = "job_pipe_none"
    service.repo.job_create(nothing, "pipeline.run", None, {})

    assert service.dispatch("job.get", {"id": both})["data"]["target_title"] == (
        "转录与总结 · 装饰测试片名"
    )
    assert service.dispatch("job.get", {"id": only_mode})["data"]["target_title"] == "转录与总结"
    assert service.dispatch("job.get", {"id": only_title})["data"]["target_title"] == "装饰测试片名"
    assert "target_title" not in service.dispatch("job.get", {"id": nothing})["data"]

    listed = {item["id"]: item for item in service.dispatch("job.list")["data"]}
    assert listed[both]["target_title"] == "转录与总结 · 装饰测试片名"
    assert listed[only_mode]["target_title"] == "转录与总结"
    assert "target_title" not in listed[nothing]


def test_bind_pipeline_injects_the_parent_into_child_payloads(service):
    """父子关联走线程局部绑定，**不动 service 的业务方法签名**。

    四条形状各钉一次：普通绑定注入、嵌套时内层覆盖、内层退出后外层接回、
    空串绑定挡住外层（嵌套时"这一层不绑"才是正确语义），以及块外不注入。
    """
    submitted: list[str] = []
    with service.jobs.bind_pipeline("job_parent_a"):
        assert service.jobs.current_pipeline() == "job_parent_a"
        outer = service.jobs.submit("dev.demo", None, {"seconds": 0.1})
        submitted.append(outer["id"])
        assert outer["payload"]["pipeline_id"] == "job_parent_a"

        with service.jobs.bind_pipeline("job_parent_b"):
            inner = service.jobs.submit("dev.demo", None, {"seconds": 0.1})
            submitted.append(inner["id"])
            assert inner["payload"]["pipeline_id"] == "job_parent_b"

        back = service.jobs.submit("dev.demo", None, {"seconds": 0.1})
        submitted.append(back["id"])
        assert back["payload"]["pipeline_id"] == "job_parent_a"

        with service.jobs.bind_pipeline(""):
            blocked = service.jobs.submit("dev.demo", None, {"seconds": 0.1})
            submitted.append(blocked["id"])
            assert "pipeline_id" not in blocked["payload"]

    assert service.jobs.current_pipeline() == ""
    plain = service.jobs.submit("dev.demo", None, {"seconds": 0.1})
    submitted.append(plain["id"])
    assert "pipeline_id" not in plain["payload"]

    for job_id in submitted:
        _wait(service, job_id, {"succeeded", "failed", "canceled"})


def test_retry_keeps_the_child_inside_its_parent_pipeline(service):
    """单步重试必须留在原流水线里：新任务号若丢掉 pipeline_id，
    「全部」视图会把它画成第二张孤立卡片。两条来源都要认：payload 自带的那份，
    以及重试发生时当前线程的绑定。"""
    with service.jobs.bind_pipeline("job_parent_retry"):
        child = service.jobs.submit("dev.demo", None, {"seconds": 0.1})
    _wait(service, child["id"], {"succeeded"})

    again = service.jobs.retry(child["id"])
    assert again["id"] != child["id"]
    assert again["payload"]["pipeline_id"] == "job_parent_retry"
    assert again["attempts"] == 1
    _wait(service, again["id"], {"succeeded"})

    plain = service.jobs.submit("dev.demo", None, {"seconds": 0.1})
    _wait(service, plain["id"], {"succeeded"})
    assert "pipeline_id" not in plain["payload"]
    with service.jobs.bind_pipeline("job_parent_late"):
        late = service.jobs.retry(plain["id"])
    assert late["payload"]["pipeline_id"] == "job_parent_late"
    _wait(service, late["id"], {"succeeded"})


class _FakeCtx:
    def __init__(self) -> None:
        self.progress_calls: list[tuple[float, str]] = []

    def progress(self, value: float, stage: str = "") -> None:
        self.progress_calls.append((float(value), stage))

    def check_cancel(self) -> None:
        return None

    def should_cancel(self) -> bool:
        return False

    def log(self, _line: str) -> None:
        return None


class _FakeManager:
    """只实现 batch_worker 真正用到的三个方法。"""

    def __init__(self) -> None:
        self.submitted: list[dict] = []
        self.jobs: dict[str, dict] = {}

    def submit(self, job_type, project_id=None, payload=None, **_kwargs):
        job_id = f"job_child_{len(self.submitted) + 1}"
        self.submitted.append({"type": job_type, "project_id": project_id, "payload": payload})
        self.jobs[job_id] = {"id": job_id, "status": "succeeded", "progress": 1.0}
        return {"id": job_id, "status": "queued"}

    def get(self, job_id):
        return self.jobs[job_id]

    def cancel(self, job_id):
        self.jobs[job_id]["status"] = "canceled"
        return self.jobs[job_id]


def test_batch_handler_forwards_the_parent_pipeline_to_its_children():
    """父批次属于某条流水线时，子项必须带同一个 pipeline_id：
    否则一次 40 集会散成 40 张卡片，折叠栏一条都收不进去。"""
    from video_workbench.workers.batch_worker import make_batch_handler

    manager = _FakeManager()
    handler = make_batch_handler(manager=manager, poll=0.01)
    result = handler(
        _FakeCtx(),
        {
            "items": [{"bvid": "BV1xx411c7mD", "title": "第一集"}],
            "pipeline_id": "job_parent_batch",
        },
    )

    assert result["ok"] == 1
    body = manager.submitted[0]["payload"]
    assert body["pipeline_id"] == "job_parent_batch"
    assert body["item"] == {"bvid": "BV1xx411c7mD", "title": "第一集"}
    assert manager.submitted[0]["type"] == "download.item"

    # 不属于任何流水线的普通下载：一个多余的键都不加。
    manager2 = _FakeManager()
    make_batch_handler(manager=manager2, poll=0.01)(
        _FakeCtx(), {"items": [{"bvid": "BV1xx411c7mD"}]}
    )
    assert "pipeline_id" not in manager2.submitted[0]["payload"]
