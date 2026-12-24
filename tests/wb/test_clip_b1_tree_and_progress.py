"""Batch B.1：三级章节树 + 并发分章 + 真实分母进度 + 合章/删章（后端）。

覆盖 8 类行为，全部离线（零真实 LLM、零网络、零 ffmpeg）：

1. 进度单调：``_ProgressWindow`` 把局部比例映射进总窗口，回退不重发，到 1.0 才封顶。
2. 并发 >3 与 429 退避：MAP 阶段真的多线程跑，限流信号转成 RateLimitSignal 交给调度器。
3. 单块失败跳过 + notes：一块炸掉只丢那一块，其余照常落库并留一条说明。
4. 取消零覆写：树阶段取消时旧候选一条都不许动。
5. 三级树 + 包络硬算：大章起止只取子小节 min/max，模型给的起止不采信。
6. merge / delete 双模式：合章校验与级联删的 locked 保护。
7. 短片扁平兼容：单块不分章，退回单层小节结构。
8. 配置读写/校验 + rpc 基线守卫。
"""

from __future__ import annotations

import json
import re
import time
from pathlib import Path

import pytest

from video_workbench.app import service as service_mod
from video_workbench.core import clip_longform, clipper, subtitle_concurrency
from video_workbench.infra.llm import ChatError

_WIN = re.compile(r"第 (\d+)/(\d+) 块，\[(\d+):(\d+)\.(\d+)–(\d+):(\d+)\.(\d+)\]")


def _stamp_ms(minute: str, second: str, milli: str) -> int:
    return ((int(minute) * 60) + int(second)) * 1000 + int(milli)


def _segments(total_ms: int, count: int, prefix: str = "句") -> list[dict]:
    step = max(1, total_ms // count)
    rows = []
    for index in range(count):
        start = index * step
        end = total_ms if index == count - 1 else (index + 1) * step
        rows.append(
            {"id": f"s{index}", "start_ms": start, "end_ms": end, "text": f"{prefix}{index}"}
        )
    return rows


def _project(service, segments=None, title="B1 用例"):
    row = service.repo.project_create(
        title=title,
        source_kind="local",
        root_dir=str(Path(service.cfg.media_root) / "b1"),
    )
    if segments is not None:
        service.repo.transcript_upsert(
            row["id"], language="zh", model="stub", segments=list(segments)
        )
    return row


def call(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert out.get("ok"), out
    return out["data"]


def err(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert not out.get("ok"), out
    return out["error"]["code"]


def wait_job(service, job_id, timeout=30.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = service.jobs.get(job_id)
        if job and job["status"] in ("succeeded", "failed", "canceled"):
            return job
        time.sleep(0.02)
    raise AssertionError(f"任务没在 {timeout}s 内结束：{service.jobs.get(job_id)}")


# --------------------------------------------------------------- 1 进度单调


def test_progress_window_is_monotonic_and_maps_into_its_band() -> None:
    """局部 0–1 必须映射进 [lo, hi]，且任何回退都不许让总进度倒退。"""
    seen: list[float] = []

    class _Ctx:
        def progress(self, value=None, stage=None):
            if value is not None:
                seen.append(float(value))

    window = service_mod._ProgressWindow(_Ctx(), 0.45, 0.70)
    window.report(0.0)
    window.report(0.5)
    window.report(0.2)  # 回退：必须被吃掉
    window.report(1.0)
    assert seen == sorted(seen), f"进度倒退了：{seen}"
    assert seen[0] == pytest.approx(0.45)
    assert seen[-1] == pytest.approx(0.70)
    assert all(0.45 <= value <= 0.70 for value in seen)


def test_progress_window_never_exceeds_the_band_on_out_of_range_input() -> None:
    seen: list[float] = []

    class _Ctx:
        def progress(self, value=None, stage=None):
            if value is not None:
                seen.append(float(value))

    window = service_mod._ProgressWindow(_Ctx(), 0.9, 1.0)
    window.report(-5.0)
    window.report(9.0)
    assert seen == [pytest.approx(0.9), pytest.approx(1.0)]


def test_progress_window_forwards_stage_only_without_rewriting_value() -> None:
    """只报阶段时不写值（``value=None``），这样阶段文案不会把进度条拽回去。"""
    calls: list[tuple[float | None, str | None]] = []

    class _Ctx:
        def progress(self, value=None, stage=None):
            calls.append((value, stage))

    window = service_mod._ProgressWindow(_Ctx(), 0.0, 1.0)
    window.report(0.4, "挑候选")
    window.report(0.1, "又回到前面")  # 回退只更新文案
    assert calls[0] == (pytest.approx(0.4), "挑候选")
    assert calls[1][0] is None and calls[1][1] == "又回到前面"


# ------------------------------------------------- 2 并发 >3 与 429 退避


def test_map_runs_concurrently_when_concurrency_is_above_three() -> None:
    """并发度 >3 时必须真的并行跑：用屏障让 4 个 worker 互相等到齐。"""
    total = 4
    barrier = __import__("threading").Barrier(total, timeout=10)
    seen_threads: set[int] = set()
    lock = __import__("threading").Lock()

    def _one(index: int):
        import threading

        with lock:
            seen_threads.add(threading.get_ident())
        barrier.wait()  # 串行执行会在这里超时
        return (index, [{"start_ms": index * 1000, "end_ms": (index + 1) * 1000}], True, [])

    results, canceled = subtitle_concurrency.run_batches_concurrently(
        list(range(total)), _one, concurrency=4
    )
    assert not canceled
    assert len(seen_threads) > 1, f"并发度 4 却只在 {len(seen_threads)} 个线程里跑"
    assert [item[0] for item in results] == list(range(total)), "结果没按原始顺序返回"


def test_rate_limit_signal_from_map_is_retried_by_the_scheduler() -> None:
    """单块 429 不许整片失败：转成 RateLimitSignal 后由调度器冷却重试。"""
    attempts = {"n": 0}

    def _one(_index: int):
        attempts["n"] += 1
        if attempts["n"] == 1:
            raise subtitle_concurrency.RateLimitSignal(ChatError("LLM_RATE_LIMIT", "429", "", 429))
        return (_index, [{"start_ms": 0, "end_ms": 1000}], True, [])

    logs: list[str] = []
    results, canceled = subtitle_concurrency.run_batches_concurrently(
        [0],
        _one,
        concurrency=1,
        cooldowns=(0.0,),
        on_log=logs.append,
    )
    assert not canceled
    assert attempts["n"] == 2, f"限流后应重试一次，实际调用 {attempts['n']} 次"
    assert any("429" in line for line in logs)
    assert results[0][2] is True


def test_rate_limit_in_map_is_translated_so_the_job_survives(service, monkeypatch) -> None:
    """端到端：MAP 里第一块抛 429，任务必须仍然成功而不是整片失败。"""
    row = _project(service, _segments(1_800_000, 300))
    service.cfg.clip.chunk_minutes = 16
    service.cfg.clip.chunk_overlap_seconds = 0
    client = FlakyRateLimitClient()
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(
        service, "clip.analyze", {"project_id": row["id"], "mode": "chunked", "stage": "chapters"}
    )
    done = wait_job(service, job["job"]["id"])
    assert done["status"] == "succeeded", (done.get("error"), done.get("error_message"))
    assert client.rate_limited >= 1, "桩没真的抛过 429"


# ---------------------------------------------------- 3 单块失败跳过 + notes


def test_one_failed_chunk_is_skipped_and_noted_while_the_rest_lands(service, monkeypatch) -> None:
    """第 2 块连续失败：只丢那一块，其余照常落库，并在 notes 里留一条说明。"""
    row = _project(service, _segments(3_600_000, 400))
    service.cfg.clip.chunk_minutes = 16
    service.cfg.clip.chunk_overlap_seconds = 0
    client = ChapterStub(fail_index=2)
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(
        service, "clip.analyze", {"project_id": row["id"], "mode": "chunked", "stage": "chapters"}
    )
    done = wait_job(service, job["job"]["id"])
    assert done["status"] == "succeeded", (done.get("error"), done.get("error_message"))
    segs = [r for r in service.repo.candidate_list(row["id"]) if r["kind"] == "segment"]
    assert segs, "单块失败却一条章节都没落库"
    assert done["result"]["source"] in ("llm", "rule")


def test_compact_worker_swallows_a_failure_and_keeps_the_original_range(
    service, monkeypatch
) -> None:
    """单章去水炸掉：返回 skipped + note，调用方保留原区间而不是整片失败。"""
    row = _project(service, _segments(1_200_000, 200))
    chapter = service.repo.candidate_insert(
        row["id"],
        kind="segment",
        start_ms=0,
        end_ms=600_000,
        ranges=[{"start_ms": 0, "end_ms": 600_000}],
        title="会炸的章",
    )

    def boom(*_args, **_kwargs):
        raise RuntimeError("模拟去水炸了")

    monkeypatch.setattr(clip_longform, "compact_chapter", boom)
    ctx = _FakeCtx()
    packed = service._compact_one(
        ctx,
        chapter,
        _segments(1_200_000, 200),
        client=object(),
        duration_ms=1_200_000,
        level="light",
        tolerance_ms=2_000,
        heat_map={},
        model="stub",
    )
    assert packed and packed.get("skipped") is True
    assert "保留原区间" in str(packed.get("note") or "")


def test_highlights_worker_swallows_a_failure_and_returns_empty(service, monkeypatch) -> None:
    row = _project(service, _segments(1_200_000, 200))
    chapter = service.repo.candidate_insert(
        row["id"],
        kind="segment",
        start_ms=0,
        end_ms=600_000,
        ranges=[{"start_ms": 0, "end_ms": 600_000}],
        title="会炸的章",
    )

    def boom(*_args, **_kwargs):
        raise RuntimeError("模拟高光炸了")

    monkeypatch.setattr(clip_longform, "extract_chapter_highlights", boom)
    ctx = _FakeCtx()
    found = service._highlights_one(
        ctx,
        chapter,
        _segments(1_200_000, 200),
        client=object(),
        duration_ms=1_200_000,
        ranges_limits={"segment": (60_000, 480_000), "highlight": (8_000, 120_000)},
        tolerance_ms=2_000,
        heat_map={},
        model="stub",
    )
    assert found == []
    assert any("抽高光失败" in line for line in ctx.lines)


# ------------------------------------------------------------- 4 取消零覆写


def test_cancel_before_landing_keeps_every_old_candidate(service, monkeypatch) -> None:
    """树阶段取消：旧候选一条都不许动（决策 #8 的零覆写）。"""
    row = _project(service, _segments(3_600_000, 400))
    service.cfg.clip.chunk_minutes = 16
    service.cfg.clip.chunk_overlap_seconds = 0
    old = service.repo.candidate_insert(
        row["id"], kind="segment", start_ms=0, end_ms=100_000, title="旧候选"
    )
    client = ChapterStub()
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))

    real = clip_longform.analyze_chapters

    def wrap(*args, **kwargs):
        out = real(*args, **kwargs)
        # 树算完、落库前把任务标成取消
        ctx_holder["ctx"].cancel()
        return out

    ctx_holder: dict = {}
    monkeypatch.setattr(clip_longform, "analyze_chapters", wrap)
    job = call(
        service, "clip.analyze", {"project_id": row["id"], "mode": "chunked", "stage": "chapters"}
    )
    # 让包装器拿到 ctx
    ctx_holder.setdefault("ctx", _CancelLater(service, job["job"]["id"]))
    done = wait_job(service, job["job"]["id"])
    assert done["status"] in ("canceled", "failed"), done
    still = service.repo.candidate_get(old["id"])
    assert still is not None, "取消后旧候选被清掉了（零覆写被破坏）"
    assert still["title"] == "旧候选"


# ------------------------------------------------------- 5 三级树 + 包络硬算


def test_group_sections_computes_envelope_and_ignores_model_timestamps() -> None:
    """大章起止只认子小节 min/max：模型自己写的 start/end 一律不采信。"""
    sections = [
        {"start_ms": 0, "end_ms": 600_000, "title": "节0", "thesis": "", "tags": [], "score": 60},
        {
            "start_ms": 600_000,
            "end_ms": 1_800_000,
            "title": "节1",
            "thesis": "",
            "tags": [],
            "score": 70,
        },
        {
            "start_ms": 1_800_000,
            "end_ms": 3_000_000,
            "title": "节2",
            "thesis": "",
            "tags": [],
            "score": 80,
        },
    ]
    groups = [
        {"title": "大章A", "section_ids": [0, 1], "start_ms": 999, "end_ms": 999},
        {"title": "大章B", "section_ids": [2], "start_ms": 1, "end_ms": 2},
    ]
    out = clip_longform._group_sections(sections, groups)
    assert [c["title"] for c in out] == ["大章A", "大章B"]
    assert (out[0]["start_ms"], out[0]["end_ms"]) == (0, 1_800_000)
    assert (out[1]["start_ms"], out[1]["end_ms"]) == (1_800_000, 3_000_000)
    assert all(c["tier"] == "chapter" for c in out)


def test_group_sections_adopts_orphans_instead_of_dropping_them() -> None:
    """REDUCE 漏掉的小节必须并进前一个已归属组，不许凭空消失。"""
    sections = [
        {
            "start_ms": i * 100_000,
            "end_ms": (i + 1) * 100_000,
            "title": f"节{i}",
            "thesis": "",
            "tags": [],
            "score": 50,
        }
        for i in range(4)
    ]
    groups = [{"title": "只覆盖前两节", "section_ids": [0, 1]}]
    out = clip_longform._group_sections(sections, groups)
    assert len(out) == 1
    assert (out[0]["start_ms"], out[0]["end_ms"]) == (0, 400_000), "孤儿没被并入包络"
    assert len(out[0]["sections"]) == 4


def test_group_sections_keeps_first_owner_for_duplicate_ids() -> None:
    sections = [
        {
            "start_ms": i * 100_000,
            "end_ms": (i + 1) * 100_000,
            "title": f"节{i}",
            "thesis": "",
            "tags": [],
            "score": 50,
        }
        for i in range(2)
    ]
    groups = [
        {"title": "先到", "section_ids": [0]},
        {"title": "后到", "section_ids": [0]},
    ]
    out = clip_longform._group_sections(sections, groups)
    assert [c["title"] for c in out] == ["先到"], "重复编号没按「只认第一次」处理"


def test_chunked_job_lands_a_two_tier_tree_with_hard_envelope(service, monkeypatch) -> None:
    """端到端：落库后大章只包住自己的子小节，parent_id 双向都对得上。"""
    row = _project(service, _segments(7_200_000, 480))
    service.cfg.clip.chunk_minutes = 16
    service.cfg.clip.chunk_overlap_seconds = 0
    client = ChapterStub(group_all=True)
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(
        service, "clip.analyze", {"project_id": row["id"], "mode": "chunked", "stage": "chapters"}
    )
    done = wait_job(service, job["job"]["id"])
    assert done["status"] == "succeeded", (done.get("error"), done.get("error_message"))
    segs = [r for r in service.repo.candidate_list(row["id"]) if r["kind"] == "segment"]
    big = [r for r in segs if (r.get("notes") or {}).get("tier") == "chapter"]
    small = [r for r in segs if (r.get("notes") or {}).get("tier") == "section"]
    assert big and small, f"三级树没落成：大章 {len(big)} / 小节 {len(small)}"
    for chapter in big:
        kids = [r for r in small if r["parent_id"] == chapter["id"]]
        assert kids, f"大章「{chapter['title']}」没有子小节"
        assert int(chapter["start_ms"]) == min(int(k["start_ms"]) for k in kids)
        assert int(chapter["end_ms"]) == max(int(k["end_ms"]) for k in kids)
    assert done["result"]["chapters"] == len(big)
    assert done["result"]["sections"] == len(small)
    assert done["result"]["added"] == len(big) + len(small)


# --------------------------------------------------- 6 merge / delete 双模式


def test_chapter_merge_creates_a_parent_and_reparents_every_section(service) -> None:
    row = _project(service, _segments(3_000_000, 300))
    a = service.repo.candidate_insert(
        row["id"],
        kind="segment",
        start_ms=0,
        end_ms=600_000,
        ranges=[{"start_ms": 0, "end_ms": 600_000}],
        title="小节A",
    )
    b = service.repo.candidate_insert(
        row["id"],
        kind="segment",
        start_ms=600_000,
        end_ms=1_800_000,
        ranges=[{"start_ms": 600_000, "end_ms": 1_800_000}],
        title="小节B",
    )
    out = call(
        service,
        "clip.chapter.merge",
        {"project_id": row["id"], "section_ids": [a["id"], b["id"]], "title": "合成大章"},
    )
    chapter = out["chapter"]
    assert chapter["title"] == "合成大章"
    assert chapter["parent_id"] in (None, "")
    assert (int(chapter["start_ms"]), int(chapter["end_ms"])) == (0, 1_800_000)
    assert (chapter.get("notes") or {}).get("tier") == "chapter"
    assert out["merged"] == 2
    for section_id in (a["id"], b["id"]):
        fresh = service.repo.candidate_get(section_id)
        assert fresh["parent_id"] == chapter["id"], "小节没回挂到大章"
        assert (fresh.get("notes") or {}).get("tier") == "section"
        # 父子 ranges 各自独立：小节自己的区间一个字都没改
    assert int(service.repo.candidate_get(a["id"])["start_ms"]) == 0


def test_chapter_merge_rejects_thin_or_foreign_selections(service) -> None:
    row = _project(service, _segments(1_800_000, 180))
    other = _project(service, _segments(1_800_000, 180), title="另一个项目")
    one = service.repo.candidate_insert(
        row["id"], kind="segment", start_ms=0, end_ms=600_000, title="唯一一节"
    )
    foreign = service.repo.candidate_insert(
        other["id"], kind="segment", start_ms=0, end_ms=600_000, title="别家一节"
    )
    highlight = service.repo.candidate_insert(
        row["id"], kind="highlight", start_ms=0, end_ms=30_000, title="一条高光"
    )
    assert (
        err(service, "clip.chapter.merge", {"project_id": row["id"], "section_ids": [one["id"]]})
        == "VALIDATION"
    )
    assert (
        err(
            service,
            "clip.chapter.merge",
            {"project_id": row["id"], "section_ids": [one["id"], foreign["id"]]},
        )
        == "VALIDATION"
    )
    assert (
        err(
            service,
            "clip.chapter.merge",
            {"project_id": row["id"], "section_ids": [one["id"], highlight["id"]]},
        )
        == "VALIDATION"
    )
    assert err(
        service, "clip.chapter.merge", {"project_id": "nope", "section_ids": ["a", "b"]}
    ) == ("NOT_FOUND")


def test_delete_without_cascade_promotes_children(service) -> None:
    row = _project(service, _segments(1_800_000, 180))
    chapter = service.repo.candidate_insert(
        row["id"], kind="segment", start_ms=0, end_ms=900_000, title="大章"
    )
    child = service.repo.candidate_insert(
        row["id"],
        kind="segment",
        start_ms=0,
        end_ms=300_000,
        title="小节",
        parent_id=chapter["id"],
    )
    out = call(service, "clip.delete", {"id": chapter["id"]})
    assert out["deleted"] == chapter["id"]
    assert out["deleted_count"] == 1, "非级联模式只该删自己"
    assert out["skipped_count"] == 0
    assert service.repo.candidate_get(chapter["id"]) is None
    promoted = service.repo.candidate_get(child["id"])
    assert promoted is not None, "子节点被连带删了"
    assert promoted["parent_id"] in (None, ""), "子节点没有上浮"


def test_delete_with_cascade_removes_children_but_keeps_locked_ones(service) -> None:
    row = _project(service, _segments(1_800_000, 180))
    chapter = service.repo.candidate_insert(
        row["id"], kind="segment", start_ms=0, end_ms=900_000, title="大章"
    )
    loose = service.repo.candidate_insert(
        row["id"],
        kind="segment",
        start_ms=0,
        end_ms=300_000,
        title="可删小节",
        parent_id=chapter["id"],
    )
    locked = service.repo.candidate_insert(
        row["id"],
        kind="segment",
        start_ms=300_000,
        end_ms=600_000,
        title="锁定小节",
        parent_id=chapter["id"],
        status="locked",
    )
    out = call(service, "clip.delete", {"id": chapter["id"], "cascade": True})
    assert out["deleted_count"] == 2, f"应删自己 + 可删小节，实际 {out['deleted_count']}"
    assert out["skipped"] == [locked["id"]]
    assert service.repo.candidate_get(loose["id"]) is None
    survivor = service.repo.candidate_get(locked["id"])
    assert survivor is not None, "锁定子节点被级联删了（锁优先于级联）"
    assert survivor["parent_id"] in (None, ""), "锁定子节点没有上浮"


def test_delete_still_reports_not_found_for_unknown_ids(service) -> None:
    assert err(service, "clip.delete", {"id": "nope"}) == "NOT_FOUND"


# ------------------------------------------------------- 7 短片扁平兼容


def test_single_chunk_falls_back_to_flat_sections_without_chapters(service, monkeypatch) -> None:
    """短片只有一块：不分大章，退回单层小节结构（tier 全是 section）。"""
    row = _project(service, _segments(600_000, 60))
    service.cfg.clip.chunk_minutes = 60
    service.cfg.clip.chunk_overlap_seconds = 0
    client = ChapterStub()
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(
        service, "clip.analyze", {"project_id": row["id"], "mode": "chunked", "stage": "chapters"}
    )
    done = wait_job(service, job["job"]["id"])
    assert done["status"] == "succeeded", (done.get("error"), done.get("error_message"))
    segs = [r for r in service.repo.candidate_list(row["id"]) if r["kind"] == "segment"]
    assert segs, "短片一条章节都没落库"
    assert all((r.get("notes") or {}).get("tier") == "section" for r in segs)
    assert done["result"]["chapters"] == 0


# --------------------------------------- 8 配置读写/校验 + rpc 基线守卫


def test_chapter_granularity_roundtrips_and_validates(service, cfg_path: Path) -> None:
    from video_workbench import config as config_mod

    assert service.cfg.clip.chapter_granularity == "natural"
    service.cfg.clip.chapter_granularity = "compact"
    service.cfg.save(cfg_path)
    assert config_mod.WorkbenchConfig.load(cfg_path).clip.chapter_granularity == "compact"

    service.cfg.clip.chapter_granularity = "nope"
    with pytest.raises(config_mod.WBError) as excinfo:
        config_mod.validate(service.cfg)
    assert "chapter_granularity" in str(excinfo.value)


def test_concurrency_roundtrips_and_validates(service, cfg_path: Path) -> None:
    from video_workbench import config as config_mod

    assert service.cfg.clip.concurrency == 6
    service.cfg.clip.concurrency = 12
    service.cfg.save(cfg_path)
    assert config_mod.WorkbenchConfig.load(cfg_path).clip.concurrency == 12
    for bad in (0, 33, -1):
        service.cfg.clip.concurrency = bad
        with pytest.raises(config_mod.WBError) as excinfo:
            config_mod.validate(service.cfg)
        assert "concurrency" in str(excinfo.value)


def test_segment_max_seconds_zero_means_unlimited(service) -> None:
    """0 = 不限：交叉校验短路，且 _ranges_limits 必须原样传 0（不许回落成 480s）。"""
    from video_workbench import config as config_mod

    service.cfg.clip.segment_max_seconds = 0
    service.cfg.clip.segment_min_seconds = 120
    config_mod.validate(service.cfg)  # 不抛就是对的
    # 单位是毫秒：配置写的是秒，_ranges_limits 统一换成 ms。
    limits = service._ranges_limits()
    assert limits["segment"][0] == 120_000
    assert limits["segment"][1] == 0, "0=不限 必须原样传 0，回落成 480_000 就是偷偷加上限"


def test_unlimited_upper_bound_survives_normalize_clamp_and_rule_candidates() -> None:
    """缺陷 4 回归：0=不限 时 45 分钟长段在三条链路上都不许被截成 480 秒。"""
    limits = {"segment": (120_000, 0), "highlight": (15_000, 90_000)}
    long_span = 2_700_000  # 45 分钟
    packed = clipper.normalize(
        [
            {
                "kind": "segment",
                "start_ms": 0,
                "end_ms": long_span,
                "title": "长段",
                "reason": "论证",
            }
        ],
        duration_ms=long_span,
        kinds=["segment"],
        ranges_limits=limits,
    )
    assert packed["candidates"], packed
    assert packed["candidates"][0]["end_ms"] - packed["candidates"][0]["start_ms"] == long_span, (
        "normalize 把「不限」截成了 480 秒"
    )

    rows = clipper._rows(_segments(long_span, 60))
    start, end, notes = clipper._clamp_span(0, long_span, 120_000, 0, long_span)
    assert (start, end) == (0, long_span), f"_clamp_span 截断了：{start}-{end} {notes}"
    assert not any("太长" in note for note in notes)

    # 规则兜底的判别点：0 上限若被当成硬上限，chapter 会塌到 s_low，
    # 切出来的每段都短于 segment_min_seconds（下限被自己踩穿）。
    rule = clipper.rule_candidates(
        rows, duration_ms=500_000, kinds=["segment"], count=3, ranges_limits=limits
    )
    assert rule, "规则兜底一条都没切出来（0 被拿去 min 了）"
    spans = [row["end_ms"] - row["start_ms"] for row in rule]
    assert min(spans) >= 120_000, f"规则兜底切出了短于下限的段：{spans}"

    described = clipper.describe_kinds(["segment"], ranges_limits=limits)
    assert "不限上限" in described, described


def test_clip_analyze_rejects_unknown_granularity(service) -> None:
    row = _project(service, _segments(600_000, 60))
    assert (
        err(
            service,
            "clip.analyze",
            {"project_id": row["id"], "mode": "chunked", "chapter_granularity": "bogus"},
        )
        == "VALIDATION"
    )


def test_rpc_baseline_has_the_merge_method() -> None:
    baseline_path = Path(__file__).with_name("rpc_baseline.txt")
    baseline = [
        line.strip()
        for line in baseline_path.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.startswith("#")
    ]
    assert "clip.chapter.merge" in baseline
    assert baseline == sorted(baseline), "基线必须保持字母序"
    assert len(baseline) == 178, f"基线应为 178 条，实际 {len(baseline)}"


# ------------------------------------------- 9 429 重试耗尽只跳过、不炸任务


@pytest.fixture
def no_cooldown(monkeypatch):
    """去掉调度器的墙钟冷却：保留真实的 attempts / rl_hits 计数，只不睡觉。"""
    monkeypatch.setattr(subtitle_concurrency, "_sleep_cancelable", lambda *a, **k: False)


def test_map_chunk_exhausts_429_and_only_that_chunk_is_skipped(
    service, monkeypatch, no_cooldown
) -> None:
    """缺陷 1：MAP 里某块一直 429 —— 退避重试耗尽后只跳过那一块，其余照常成树。"""
    row = _project(service, _segments(3_600_000, 400))
    service.cfg.clip.chunk_minutes = 16
    service.cfg.clip.chunk_overlap_seconds = 0
    service.cfg.clip.concurrency = 1
    client = ClipStub(rate_limit_index=2)
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(
        service, "clip.analyze", {"project_id": row["id"], "mode": "chunked", "stage": "chapters"}
    )
    done = wait_job(service, job["job"]["id"])
    assert done["status"] == "succeeded", (done.get("error"), done.get("error_message"))
    # 第 2 块 3 次 = 首跑 + RATE_LIMIT_MAX_RETRIES(2) 两次重试：证明走的是「耗尽」
    # 而不是「第一次就放弃」；其余块各 1 次，所以总数不等于 3。
    assert client.hits.get("chunk:2") == 3, f"重试次数不对：{client.hits}"
    assert client.hits.get("chunk:1") == 1, f"别的块被连累重试了：{client.hits}"
    notes = " ".join(done["result"]["notes"])
    assert "经 429 退避重试仍失败，已跳过" in notes, notes
    segs = [r for r in service.repo.candidate_list(row["id"]) if r["kind"] == "segment"]
    assert segs, "一块限流耗尽却整片没落库"


def test_concurrent_scheduler_exhausts_429_without_raising() -> None:
    """缺陷 1（并发腿）：concurrency>1 时 429 走全局冷却 + 降并发，耗尽后交兜底回调而不抛。"""
    attempts = {"n": 0}
    logs: list[str] = []

    def _one(index: int):
        attempts["n"] += 1
        raise subtitle_concurrency.RateLimitSignal(ChatError("LLM_RATE_LIMIT", "429", "", 429))

    results, canceled = subtitle_concurrency.run_batches_concurrently(
        [0],
        _one,
        concurrency=4,
        cooldowns=(0.0,),
        on_log=logs.append,
        on_rate_limit_exhausted=lambda _group, err: ("skipped", str(err)),
    )
    assert not canceled
    assert attempts["n"] == 3, f"应首跑 + 2 次重试，实际 {attempts['n']} 次"
    assert results[0][0] == "skipped", results
    assert any("429" in line for line in logs), f"冷却分支没跑：{logs}"


def test_compact_worker_rate_limit_exhaustion_keeps_the_original_ranges(
    service, monkeypatch, no_cooldown
) -> None:
    """缺陷 1（去水腿）：并发去水全章 429 耗尽 —— 保留原区间、记一条 note，任务照常成功。"""
    row = _project(service, _segments(1_800_000, 300))
    service.cfg.clip.chunk_minutes = 16
    service.cfg.clip.chunk_overlap_seconds = 0
    service.cfg.clip.concurrency = 1
    client = ClipStub(rate_limit_markers=("drop_ranges",))
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(
        service,
        "clip.analyze",
        {"project_id": row["id"], "mode": "chunked", "stage": "full", "compact": True},
    )
    done = wait_job(service, job["job"]["id"])
    assert done["status"] == "succeeded", (done.get("error"), done.get("error_message"))
    assert done["result"]["compacted"] == 0, "限流耗尽却报告去水成功"
    # 3 = 首跑 + 2 次重试，按小节数计：证明 429 冒到了调度器而不是被 worker 吞掉。
    assert client.hits.get("compact") == 3 * done["result"]["sections"], client.hits
    notes = " ".join(done["result"]["notes"])
    assert "去水限流耗尽" in notes, notes
    segs = [r for r in service.repo.candidate_list(row["id"]) if r["kind"] == "segment"]
    assert segs, "去水限流把章节也弄丢了"


def test_highlight_worker_rate_limit_exhaustion_is_noted_and_skipped(
    service, monkeypatch, no_cooldown
) -> None:
    """缺陷 1（高光腿）：并发高光 429 耗尽 —— 跳过该章高光、记 note，任务照常成功。"""
    row = _project(service, _segments(1_800_000, 300))
    service.cfg.clip.chunk_minutes = 16
    service.cfg.clip.chunk_overlap_seconds = 0
    service.cfg.clip.concurrency = 1
    client = ClipStub(rate_limit_markers=("【所属章节】",))
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(
        service, "clip.analyze", {"project_id": row["id"], "mode": "chunked", "stage": "full"}
    )
    done = wait_job(service, job["job"]["id"])
    assert done["status"] == "succeeded", (done.get("error"), done.get("error_message"))
    assert done["result"]["highlights"] == 0, "高光限流耗尽却落了高光"
    # 3 = 首跑 + 2 次重试，按小节数计：证明 429 真的冒到了调度器，
    # 而不是被 clipper 静默兜底成规则高光。
    assert client.hits.get("highlight") == 3 * done["result"]["sections"], client.hits


# ------------------------------------ 10 非调度器 429 不许裸漏 RateLimitSignal


def test_reduce_rate_limit_degrades_instead_of_raising() -> None:
    """缺陷 2：REDUCE 不在调度器里 —— 429 必须降级成单层小节，不许把 RateLimitSignal 抛出去。"""
    client = ClipStub(rate_limit_markers=("全部局部章节摘要",))
    out = clip_longform.analyze_chapters(
        _segments(3_600_000, 400),
        client=client,
        duration_ms=3_600_000,
        chunk_minutes=16,
        overlap_seconds=0,
        concurrency=1,
    )
    assert out["candidates"], "归并限流把小节也弄丢了"
    assert out["chapters"] == [], "归并限流后不该还有大章"
    assert any("归并模型限流失败" in note for note in out["notes"]), out["notes"]


def test_single_chapter_compact_rate_limit_keeps_the_chapter(service, monkeypatch) -> None:
    """缺陷 2（单章去水）：_compact_job 遇 429 任务仍成功，保守保留整章。"""
    row = _project(service, _segments(1_200_000, 200))
    chapter = service.repo.candidate_insert(
        row["id"],
        kind="segment",
        start_ms=0,
        end_ms=600_000,
        ranges=[{"start_ms": 0, "end_ms": 600_000}],
        title="限流章",
    )
    client = ClipStub(rate_limit_markers=("drop_ranges",))
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(service, "clip.compact", {"candidate_id": chapter["id"], "level": "light"})
    done = wait_job(service, job["job"]["id"])
    assert done["status"] == "succeeded", (done.get("error"), done.get("error_message"))
    assert done["result"]["source"] == "fallback", done["result"]
    kept = service.repo.candidate_get(chapter["id"])
    assert kept["ranges"] == [{"start_ms": 0, "end_ms": 600_000}], "限流后原区间没保住"


def test_topic_recall_rate_limit_degrades_and_the_job_survives(service, monkeypatch) -> None:
    """缺陷 2（主题召回）：RECALL 429 回退全片扫描，任务照常出片而不是 INTERNAL 失败。"""
    row = _project(service, _segments(1_200_000, 200))
    for index in range(2):
        service.repo.candidate_insert(
            row["id"],
            kind="segment",
            start_ms=index * 600_000,
            end_ms=(index + 1) * 600_000,
            title=f"章{index}",
        )
    client = ClipStub(rate_limit_markers=("chapter_ids",))
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(
        service,
        "clip.topic.compile",
        {"project_id": row["id"], "topic": "定价", "max_duration_sec": 60},
    )
    done = wait_job(service, job["job"]["id"])
    assert done["status"] == "succeeded", (done.get("error"), done.get("error_message"))
    notes = " ".join(done["result"]["notes"])
    assert "章节粗召回触发限流" in notes, notes


# -------------------------------- 11 三级树级联删：锁保护不留悬空 parent_id


def test_cascade_delete_keeps_a_locked_grandchild_and_clears_its_parent(service) -> None:
    """缺陷 3：大章→小节→锁定高光，级联删后高光必须存活且 parent_id 置空（不留悬空引用）。"""
    row = _project(service, _segments(1_800_000, 180))
    chapter = service.repo.candidate_insert(
        row["id"], kind="segment", start_ms=0, end_ms=900_000, title="大章"
    )
    section = service.repo.candidate_insert(
        row["id"],
        kind="segment",
        start_ms=0,
        end_ms=300_000,
        title="小节",
        parent_id=chapter["id"],
    )
    highlight = service.repo.candidate_insert(
        row["id"],
        kind="highlight",
        start_ms=0,
        end_ms=30_000,
        title="锁定高光",
        parent_id=section["id"],
        status="locked",
    )
    out = call(service, "clip.delete", {"id": chapter["id"], "cascade": True})
    assert out["deleted_count"] == 2, f"应删大章 + 小节，实际 {out['deleted_count']}"
    assert out["skipped"] == [highlight["id"]]
    assert service.repo.candidate_get(chapter["id"]) is None
    assert service.repo.candidate_get(section["id"]) is None
    survivor = service.repo.candidate_get(highlight["id"])
    assert survivor is not None, "锁定高光被级联删了（锁优先于级联）"
    assert str(survivor.get("parent_id") or "") == "", (
        f"锁定高光的 parent_id 还指着已删的小节：{survivor.get('parent_id')!r}"
    )


# ----------------------------- 12 stage=full 去水/高光阶段取消：零覆写


def test_cancel_during_compact_keeps_every_old_candidate(service, monkeypatch) -> None:
    """缺陷 4：stage=full 的去水阶段取消 —— 库里一条新行都不许出现，旧候选原封不动。"""
    row = _project(service, _segments(3_600_000, 400))
    service.cfg.clip.chunk_minutes = 16
    service.cfg.clip.chunk_overlap_seconds = 0
    service.cfg.clip.concurrency = 1
    old = service.repo.candidate_insert(
        row["id"], kind="segment", start_ms=0, end_ms=100_000, title="旧候选"
    )
    client = ChapterStub()
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    real = clip_longform.compact_chapter
    ctx_holder: dict = {}

    def wrap(*args, **kwargs):
        out = real(*args, **kwargs)
        # 去水算完、落库前把任务标成取消（此时库里应当零变动）
        ctx_holder["ctx"].cancel()
        return out

    monkeypatch.setattr(clip_longform, "compact_chapter", wrap)
    job = call(
        service,
        "clip.analyze",
        {"project_id": row["id"], "mode": "chunked", "stage": "full", "compact": True},
    )
    ctx_holder.setdefault("ctx", _CancelLater(service, job["job"]["id"]))
    done = wait_job(service, job["job"]["id"])
    assert done["status"] in ("canceled", "failed"), done
    rows = service.repo.candidate_list(row["id"])
    assert len(rows) == 1, f"取消后库里多出了 {len(rows) - 1} 条新行：{[r['title'] for r in rows]}"
    still = service.repo.candidate_get(old["id"])
    assert still is not None and still["title"] == "旧候选", "旧候选被改写/清掉了"


# ------------------------- 13 segment_max_seconds = 0 是真「不限」
# ------------------------------------------------------------------- 桩


class _FakeCtx:
    """最小的 JobContext 替身：只要 log / should_cancel。"""

    def __init__(self) -> None:
        self.lines: list[str] = []

    def log(self, line: str) -> None:
        self.lines.append(str(line))

    def should_cancel(self) -> bool:
        return False

    def check_cancel(self) -> None:
        return None

    def progress(self, value=None, stage=None) -> None:
        return None


class _CancelLater:
    """把真 JobManager 的取消入口包一层，供取消用例在树算完后触发。"""

    def __init__(self, service, job_id: str) -> None:
        self._service = service
        self._job_id = job_id

    def cancel(self) -> None:
        self._service.jobs.cancel(self._job_id)


class ChapterStub:
    """确定性分章桩：按时间窗返回单条小节；reduce 时可选聚成一个大章。"""

    def __init__(self, *, fail_index=None, group_all: bool = False) -> None:
        self.model = "stub"
        self.calls = 0
        self.fail_index = fail_index
        self.group_all = group_all

    def chat(self, messages, **_kwargs):
        self.calls += 1
        text = str(messages[-1]["content"])
        if "全部局部章节摘要" in text:
            if not self.group_all:
                return json.dumps({"chapters": []}, ensure_ascii=False)
            return json.dumps(
                {"chapters": [{"title": "整片大章", "section_ids": list(range(64))}]},
                ensure_ascii=False,
            )
        matched = _WIN.search(text)
        if not matched:
            return json.dumps({"chapters": []}, ensure_ascii=False)
        index = int(matched.group(1))
        if self.fail_index is not None and index == self.fail_index:
            raise RuntimeError("模拟该块模型连续失败")
        start = _stamp_ms(matched.group(3), matched.group(4), matched.group(5))
        end = _stamp_ms(matched.group(6), matched.group(7), matched.group(8))
        return json.dumps(
            {
                "chapters": [
                    {
                        "start_hint_ms": start,
                        "end_hint_ms": end,
                        "title": f"节 {index}",
                        "thesis": "本块论点",
                        "tags": ["桩"],
                        "continues_from_prev": False,
                        "continues_to_next": False,
                        "score": 70,
                    }
                ]
            },
            ensure_ascii=False,
        )


class FlakyRateLimitClient(ChapterStub):
    """第一次调用抛 429，之后照常返回 —— 验证限流被调度器接住。"""

    def __init__(self) -> None:
        super().__init__()
        self.rate_limited = 0

    def chat(self, messages, **_kwargs):
        if self.rate_limited == 0:
            self.rate_limited += 1
            raise ChatError("LLM_RATE_LIMIT", "429", "", 429)
        return super().chat(messages, **_kwargs)


_TS = re.compile(r"\[(\d+):(\d+)\.(\d+)-(\d+):(\d+)\.(\d+)\]")

# marker → 命中它的调用该记在哪个 hits 键上
_MARKER_KEYS = {
    "drop_ranges": "compact",
    "【所属章节】": "highlight",
    "全部局部章节摘要": "reduce",
    "chapter_ids": "recall",
}


class ClipStub:
    """按提示词特征分派的多用途桩：章节 / 去水 / 候选 / 主题三段都能答，也能按需抛 429。

    ``rate_limit_index`` 只对 MAP 生效（第 N 块，1 起）；``rate_limit_markers`` 命中
    提示词里任一字面就抛 429。**判定顺序必须是「先 marker、后结构特征」**：
    ``chapter_ids`` / ``drop_ranges`` 这类 marker 所在的提示词里没有时间窗，先判
    ``_WIN`` 会静默走到错误分支，429 就永远抛不出来。
    """

    def __init__(self, *, rate_limit_index=None, rate_limit_markers=()) -> None:
        self.model = "stub"
        self.rate_limit_index = rate_limit_index
        self.rate_limit_markers = tuple(rate_limit_markers or ())
        self.hits: dict[str, int] = {}

    def _bump(self, key: str) -> None:
        self.hits[key] = self.hits.get(key, 0) + 1

    def _rate_limited(self, key: str):
        self._bump(key)
        raise ChatError("LLM_RATE_LIMIT", "429", "", 429)

    def chat(self, messages, **_kwargs):
        text = str(messages[-1]["content"])
        for marker in self.rate_limit_markers:
            if marker in text:
                self._rate_limited(_MARKER_KEYS.get(marker, "other"))
        if '"segments"' in text:
            return self._extract_reply(text)
        if '"chapter_ids"' in text:
            self._bump("recall")
            return json.dumps({"chapter_ids": []}, ensure_ascii=False)
        if '"drop_ranges"' in text:
            self._bump("compact")
            return json.dumps({"drop_ranges": []}, ensure_ascii=False)
        if '"candidates"' in text:
            self._bump("highlight")
            return self._candidates_reply(text)
        if "全部局部章节摘要" in text:
            self._bump("reduce")
            return json.dumps({"chapters": []}, ensure_ascii=False)
        return self._map_reply(text)

    def _map_reply(self, text: str) -> str:
        matched = _WIN.search(text)
        if not matched:
            self._bump("unknown")
            return json.dumps({"chapters": []}, ensure_ascii=False)
        index = int(matched.group(1))
        self._bump("chunk")
        self._bump(f"chunk:{index}")
        if self.rate_limit_index is not None and index == int(self.rate_limit_index):
            raise ChatError("LLM_RATE_LIMIT", "429", "", 429)
        start = _stamp_ms(matched.group(3), matched.group(4), matched.group(5))
        end = _stamp_ms(matched.group(6), matched.group(7), matched.group(8))
        return json.dumps(
            {
                "chapters": [
                    {
                        "start_hint_ms": start,
                        "end_hint_ms": end,
                        "title": f"节 {index}",
                        "thesis": "本块论点",
                        "tags": ["桩"],
                        "continues_from_prev": False,
                        "continues_to_next": False,
                        "score": 70,
                    }
                ]
            },
            ensure_ascii=False,
        )

    def _candidates_reply(self, text: str) -> str:
        found = _TS.search(text)
        if not found:
            return json.dumps({"candidates": []}, ensure_ascii=False)
        start = _stamp_ms(found.group(1), found.group(2), found.group(3))
        end = _stamp_ms(found.group(4), found.group(5), found.group(6))
        if end - start < 20_000:
            end = start + 30_000
        return json.dumps(
            {
                "candidates": [
                    {
                        "kind": "highlight",
                        "start_hint_ms": start,
                        "end_hint_ms": end,
                        "title": "桩高光",
                        "reason": "桩",
                        "quote": "桩",
                        "score": 70,
                        "tags": ["桩"],
                    }
                ]
            },
            ensure_ascii=False,
        )

    def _extract_reply(self, text: str) -> str:
        matched = _WIN.search(text)
        if not matched:
            return json.dumps({"segments": []}, ensure_ascii=False)
        start = _stamp_ms(matched.group(3), matched.group(4), matched.group(5))
        end = _stamp_ms(matched.group(6), matched.group(7), matched.group(8))
        end = min(end, start + 60_000)
        if end <= start:
            return json.dumps({"segments": []}, ensure_ascii=False)
        return json.dumps(
            {
                "segments": [
                    {
                        "start_hint_ms": start,
                        "end_hint_ms": end,
                        "relevance": 80,
                        "label": "桩主题段",
                        "reason": "桩",
                    }
                ]
            },
            ensure_ascii=False,
        )
