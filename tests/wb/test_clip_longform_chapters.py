"""Batch 2：长录播分块分章（B1/B2）+ 章内高光（B3）+ 两步解耦后端。

验收对齐方案书 §3.1/§3.3/§5 与 §7 Batch 2：
零隔行丢句、跨块话题归并、无 480s 硬截断、单块失败降级、两步解耦、
重跑作用域隔离、视觉精析边界、clip.update 多段/parent_id、任务标题。
"""

from __future__ import annotations

import json
import re
import time
from pathlib import Path

from video_workbench.core import clip_longform, clip_refine, clip_ranges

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


def _project(service, segments=None, title="长片用例"):
    row = service.repo.project_create(
        title=title,
        source_kind="local",
        root_dir=str(Path(service.cfg.media_root) / "lf"),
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


class ChapterClient:
    """分章/归并/高光三合一的确定性桩：按提示词里的时间窗返回局部章节。"""

    def __init__(self, *, fail_index=None, straddle=False, reduce_merge=None, fail_highlight=False):
        self.model = "stub"
        self.calls = 0
        self.fail_index = fail_index
        self.straddle = straddle
        self.reduce_merge = reduce_merge
        self.fail_highlight = fail_highlight

    @staticmethod
    def _chapter(start: int, end: int, *, prev=False, nxt=False):
        return json.dumps(
            {
                "chapters": [
                    {
                        "start_hint_ms": start,
                        "end_hint_ms": end,
                        "title": f"章 {start // 1000}-{end // 1000}",
                        "thesis": "本块核心论点",
                        "tags": ["测试"],
                        "continues_from_prev": prev,
                        "continues_to_next": nxt,
                        "score": 70,
                    }
                ]
            },
            ensure_ascii=False,
        )

    def chat(self, messages, **_kwargs):
        self.calls += 1
        text = str(messages[-1]["content"])
        if "全部局部章节摘要" in text:
            if self.reduce_merge is not None:
                return json.dumps({"chapters": [self.reduce_merge]}, ensure_ascii=False)
            return json.dumps({"chapters": []}, ensure_ascii=False)
        if self.fail_highlight and "【所属章节】" in text:
            raise RuntimeError("模拟章内高光模型连续失败")
        matched = _WIN.search(text)
        if not matched:
            return json.dumps(
                {
                    "candidates": [
                        {
                            "kind": "highlight",
                            "start_hint_ms": 0,
                            "end_hint_ms": 45_000,
                            "title": "金句高光",
                            "reason": "一句顶一万句",
                            "quote": "金句",
                            "score": 88,
                        }
                    ]
                },
                ensure_ascii=False,
            )
        index = int(matched.group(1))
        window_start = _stamp_ms(matched.group(3), matched.group(4), matched.group(5))
        window_end = _stamp_ms(matched.group(6), matched.group(7), matched.group(8))
        if self.fail_index is not None and index == self.fail_index:
            raise RuntimeError("模拟第该块模型连续失败")
        if self.straddle:
            if window_start < 3_840_000 <= window_end and window_start < 3_600_000:
                return self._chapter(3_600_000, 3_840_000, nxt=True)
            if window_start >= 3_840_000 and window_end > 3_840_000 and window_start < 4_440_000:
                return self._chapter(3_840_000, 4_440_000, prev=True)
        return self._chapter(window_start, window_end)


# ① 2 小时 / 2400 句零丢句分块
def test_two_hour_2400_lines_are_fully_covered_without_sampling():
    segments = _segments(7_200_000, 2400)
    chunks = clip_longform.build_time_chunks(
        segments, duration_ms=7_200_000, chunk_minutes=15, overlap_seconds=90
    )
    seen = {seg["id"] for chunk in chunks for seg in chunk["segments"]}
    assert seen == {seg["id"] for seg in segments}, "有时间窗分块漏句"

    tight = clip_longform.build_time_chunks(
        segments, duration_ms=7_200_000, chunk_minutes=15, overlap_seconds=90, max_chunk_chars=2_000
    )
    seen_tight = {seg["id"] for chunk in tight for seg in chunk["segments"]}
    assert seen_tight == {seg["id"] for seg in segments}, "字符自适应二次切分漏句"
    assert len(tight) > len(chunks), "字符上限应当触发二次切分"


# ② 跨块话题归并 + 无 480s 硬截断（service 落库）
def test_cross_chunk_topic_merges_and_never_hard_truncates_480s(service, monkeypatch):
    row = _project(service, _segments(7_200_000, 2400))
    service.cfg.clip.chunk_minutes = 16
    service.cfg.clip.chunk_overlap_seconds = 0
    client = ChapterClient(straddle=True)
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(
        service, "clip.analyze", {"project_id": row["id"], "mode": "chunked", "stage": "chapters"}
    )
    assert wait_job(service, job["job"]["id"])["status"] == "succeeded"
    rows = service.repo.candidate_list(row["id"])
    merged = [r for r in rows if int(r["start_ms"]) == 3_600_000 and int(r["end_ms"]) == 4_440_000]
    assert merged, (
        f"跨块 840s 话题没有归并成一个完整 segment：{[(r['start_ms'], r['end_ms']) for r in rows]}"
    )
    assert int(merged[0]["end_ms"]) - int(merged[0]["start_ms"]) == 840_000 > 480_000


# ③ 单块失败降级容错
def test_single_chunk_failure_falls_back_to_rule_and_keeps_rest(service, monkeypatch):
    row = _project(service, _segments(7_200_000, 2400))
    service.cfg.clip.chunk_minutes = 16
    service.cfg.clip.chunk_overlap_seconds = 0
    monkeypatch.setattr(service, "_clip_client", lambda: (ChapterClient(fail_index=3), "stub"))
    job = call(
        service, "clip.analyze", {"project_id": row["id"], "mode": "chunked", "stage": "chapters"}
    )
    assert wait_job(service, job["job"]["id"])["status"] == "succeeded"
    rows = service.repo.candidate_list(row["id"])
    origins = [str((r.get("notes") or {}).get("origin")) for r in rows]
    assert "rule" in origins, "失败块没有规则兜底章节"
    assert "llm" in origins, "其余成功块没有保留"


# ④ 两步解耦闭环：chapters 只落 segment → clip.highlights
def test_two_step_decouple_chapters_then_highlights(service, monkeypatch):
    row = _project(service, _segments(7_200_000, 2400))
    monkeypatch.setattr(service, "_clip_client", lambda: (ChapterClient(), "stub"))
    job = call(
        service, "clip.analyze", {"project_id": row["id"], "mode": "chunked", "stage": "chapters"}
    )
    assert wait_job(service, job["job"]["id"])["status"] == "succeeded"
    data = call(service, "clip.candidates", {"id": row["id"]})
    assert data["recommended_mode"] == "chunked"
    assert isinstance(data["danmaku_buckets_count"], int)
    segments = [c for c in data["candidates"] if c["kind"] == "segment"]
    highlights = [c for c in data["candidates"] if c["kind"] == "highlight"]
    assert segments and not highlights, "stage=chapters 只该落 segment，不该有 highlight"

    first = segments[0]
    hjob = call(service, "clip.highlights", {"candidate_id": first["id"], "count": 2})
    assert wait_job(service, hjob["job"]["id"])["status"] == "succeeded"
    made = [c for c in service.repo.candidate_list(row["id"]) if c["kind"] == "highlight"]
    assert made, "clip.highlights 没有产出高光"
    for item in made:
        assert item["parent_id"] == first["id"]
        assert (
            int(first["start_ms"])
            <= int(item["start_ms"])
            < int(item["end_ms"])
            <= int(first["end_ms"])
        )


# ⑤ 重跑保护与作用域隔离
def test_rerun_scope_keeps_other_chapter_locked_and_manual(service, monkeypatch):
    row = _project(service, _segments(7_200_000, 2400))
    monkeypatch.setattr(service, "_clip_client", lambda: (ChapterClient(), "stub"))
    job = call(
        service, "clip.analyze", {"project_id": row["id"], "mode": "chunked", "stage": "chapters"}
    )
    assert wait_job(service, job["job"]["id"])["status"] == "succeeded"
    chapters = [c for c in service.repo.candidate_list(row["id"]) if c["kind"] == "segment"]
    ch1, ch2 = chapters[0], chapters[1]
    other = service.repo.candidate_insert(
        row["id"],
        kind="highlight",
        start_ms=ch2["start_ms"],
        end_ms=ch2["start_ms"] + 30_000,
        parent_id=ch2["id"],
        source="ai",
    )
    manual = service.repo.candidate_insert(
        row["id"],
        kind="highlight",
        start_ms=ch1["start_ms"],
        end_ms=ch1["start_ms"] + 30_000,
        parent_id=ch1["id"],
        source="manual",
    )
    locked = service.repo.candidate_insert(
        row["id"],
        kind="highlight",
        start_ms=ch1["start_ms"] + 30_000,
        end_ms=ch1["start_ms"] + 60_000,
        parent_id=ch1["id"],
        status="locked",
    )
    hjob = call(service, "clip.highlights", {"candidate_id": ch1["id"]})
    assert wait_job(service, hjob["job"]["id"])["status"] == "succeeded"
    assert service.repo.candidate_get(other["id"]), "重跑 ch1 删掉了 ch2 的高光"
    assert service.repo.candidate_get(manual["id"]), "重跑删掉了 manual 高光"
    assert service.repo.candidate_get(locked["id"]), "重跑删掉了 locked 高光"

    topic = service.repo.candidate_insert(
        row["id"],
        kind="segment",
        start_ms=0,
        end_ms=120_000,
        notes={"origin": "topic_compile"},
    )
    locked_seg = service.repo.candidate_insert(
        row["id"], kind="segment", start_ms=120_000, end_ms=240_000, status="locked"
    )
    redo = call(
        service, "clip.analyze", {"project_id": row["id"], "mode": "chunked", "stage": "chapters"}
    )
    assert wait_job(service, redo["job"]["id"])["status"] == "succeeded"
    assert service.repo.candidate_get(topic["id"]), "全片重跑删掉了 topic_compile 专题片"
    assert service.repo.candidate_get(locked_seg["id"]), "全片重跑删掉了 locked 章节"


# ⑥ stage=full 视觉精析边界：只送 highlight 与 <=180s 短 segment
def test_full_stage_vision_only_refines_highlight_and_short_segments(service, monkeypatch):
    row = _project(service, _segments(7_200_000, 2400))
    monkeypatch.setattr(service, "_clip_client", lambda: (ChapterClient(), "stub"))
    monkeypatch.setattr(service, "_vision_client", lambda: (object(), "stub-vision"))
    monkeypatch.setattr(service.cfg.llm.tasks, "vision", "stub-vision", raising=False)
    captured = {}

    def fake_refine(candidates, **_kwargs):
        captured["candidates"] = [dict(item) for item in candidates]
        return {
            "candidates": [dict(item) for item in candidates],
            "refined": 0,
            "failed": 0,
            "notes": [],
            "model": "",
            "audio": 0,
        }

    monkeypatch.setattr(clip_refine, "refine_candidates", fake_refine)
    job = call(
        service, "clip.analyze", {"project_id": row["id"], "mode": "chunked", "stage": "full"}
    )
    assert wait_job(service, job["job"]["id"])["status"] == "succeeded"
    passed = captured.get("candidates") or []
    assert passed, "长片 stage=full 完全没有送入视觉精析"
    for item in passed:
        ranges = item.get("ranges") or [{"start_ms": item["start_ms"], "end_ms": item["end_ms"]}]
        effective = clip_ranges.effective_duration_ms(ranges)
        assert item["kind"] == "highlight" or effective <= 180_000, "把长章节送进了视觉精析"
    rows = service.repo.candidate_list(row["id"])
    long_segments = [
        r
        for r in rows
        if r["kind"] == "segment"
        and clip_ranges.effective_duration_ms(
            r.get("ranges") or [{"start_ms": r["start_ms"], "end_ms": r["end_ms"]}]
        )
        > 180_000
    ]
    assert long_segments, "这个用例需要至少一个 >180s 的长章节来验证跳过"


# ⑦ clip.update 支持 ranges(含 frame 对齐) 与 parent_id；count 默认消费配置
def test_clip_update_ranges_parent_and_count_default(service, monkeypatch):
    row = _project(service, _segments(200_000, 2))
    cand = service.repo.candidate_insert(row["id"], kind="segment", start_ms=0, end_ms=200_000)
    data = call(
        service,
        "clip.update",
        {
            "id": cand["id"],
            "ranges": [
                {"start_ms": 0, "end_ms": 10_000},
                {"start_ms": 12_000, "end_ms": 22_000},
            ],
            "align": "frame",
        },
    )
    updated = data["candidate"]
    assert len(updated["ranges"]) == 2
    assert int(updated["start_ms"]) == 0 and int(updated["end_ms"]) == 22_000
    assert clip_ranges.effective_duration_ms(updated["ranges"]) == 20_000

    assert (
        err(
            service,
            "clip.update",
            {
                "id": cand["id"],
                "ranges": [{"start_ms": 0, "end_ms": 100}, {"start_ms": 200, "end_ms": 300}],
            },
        )
        == "VALIDATION"
    )

    parent = service.repo.candidate_insert(row["id"], kind="segment", start_ms=0, end_ms=60_000)
    child = service.repo.candidate_insert(row["id"], kind="highlight", start_ms=0, end_ms=20_000)
    linked = call(service, "clip.update", {"id": child["id"], "parent_id": parent["id"]})[
        "candidate"
    ]
    assert linked["parent_id"] == parent["id"]
    cleared = call(service, "clip.update", {"id": child["id"], "parent_id": ""})["candidate"]
    assert cleared["parent_id"] is None

    other = _project(service, _segments(60_000, 1), title="别的项目")
    foreign = service.repo.candidate_insert(other["id"], kind="segment", start_ms=0, end_ms=30_000)
    assert (
        err(service, "clip.update", {"id": child["id"], "parent_id": foreign["id"]}) == "VALIDATION"
    )

    service.cfg.clip.candidate_count = 7
    seen = {}

    def fake_generate(_segments, **kwargs):
        seen["count"] = kwargs.get("count")
        return {"candidates": [], "dropped": [], "notes": [], "source": "rule", "model": ""}

    monkeypatch.setattr("video_workbench.app.service.clipper.generate", fake_generate)
    job = call(service, "clip.analyze", {"project_id": row["id"]})
    done = wait_job(service, job["job"]["id"])
    assert done["status"] == "succeeded", (done.get("error"), done.get("error_message"))
    assert seen["count"] == 7, "count 不传时没有消费 cfg.clip.candidate_count"


# ⑧ 任务列表标题：clip.highlights 任务返回项目名
def test_highlights_job_carries_project_title(service, monkeypatch):
    row = _project(service, _segments(120_000, 2), title="长片标题回归")
    monkeypatch.setattr(service, "_clip_client", lambda: (ChapterClient(), "stub"))
    chapter = service.repo.candidate_insert(row["id"], kind="segment", start_ms=0, end_ms=120_000)
    job = call(service, "clip.highlights", {"candidate_id": chapter["id"]})
    assert wait_job(service, job["job"]["id"])["status"] == "succeeded"
    record = service.repo.job_get(job["job"]["id"])
    assert record and record.get("target_title") == "长片标题回归"


# ⑨ 高密短时间窗：80 句挤进 20 秒，强制二次切分必须正常终止且零丢句、不膨胀
def test_dense_short_window_split_terminates_without_inflation():
    segments = _segments(20_000, 80)
    chunks = clip_longform.build_time_chunks(
        segments, duration_ms=20_000, max_chunk_chars=500, chunk_minutes=60
    )
    assert len(chunks) > 1, "500 字上限应当把 80 句切成多块"
    seen = {seg["id"] for chunk in chunks for seg in chunk["segments"]}
    assert seen == {seg["id"] for seg in segments}, "高密短窗切分漏句"
    total_entries = sum(len(chunk["segments"]) for chunk in chunks)
    assert total_entries <= len(segments) * 2, f"重叠句膨胀失控：{total_entries} 条次"


# ⑩ Reduce 正向成功：归并结果直接落库，替换掉按块预合并的标题与边界
def test_reduce_llm_success_lands_merged_chapter(service, monkeypatch):
    row = _project(service, _segments(7_200_000, 600))
    service.cfg.clip.chunk_minutes = 16
    service.cfg.clip.chunk_overlap_seconds = 0
    # 新契约：REDUCE 只给聚类（section_ids），大章起止由程序按子小节包络硬算，
    # 所以这里故意连 start_hint_ms/end_hint_ms 都不给 —— 给了也不该被采信。
    merged_chapter = {
        "title": "归并后的整片长章",
        "thesis": "Redu 归并的整片论点",
        "tags": ["归并"],
        "score": 82,
        "section_ids": list(range(8)),
    }
    client = ChapterClient(reduce_merge=merged_chapter)
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(
        service, "clip.analyze", {"project_id": row["id"], "mode": "chunked", "stage": "chapters"}
    )
    done = wait_job(service, job["job"]["id"])
    assert done["status"] == "succeeded", (done.get("error"), done.get("error_message"))
    segs = [r for r in service.repo.candidate_list(row["id"]) if r["kind"] == "segment"]
    big = [r for r in segs if (r.get("notes") or {}).get("tier") == "chapter"]
    small = [r for r in segs if (r.get("notes") or {}).get("tier") == "section"]
    assert len(big) == 1, f"Reduce 成功却落成 {len(big)} 个大章：{[(r['title']) for r in big]}"
    assert len(small) == 8, f"小节应全部保留，实际 {len(small)} 节"
    assert big[0]["title"] == "归并后的整片长章"
    # 包络硬算：即便桩一个起止都没给，也必须覆盖到整片首尾。
    assert int(big[0]["start_ms"]) == 0 and int(big[0]["end_ms"]) == 7_200_000
    assert all(r["parent_id"] == big[0]["id"] for r in small), "小节没回挂到大章"
    assert done["result"]["chapters"] == 1 and done["result"]["sections"] == 8


# ⑪ 非首章 LLM 连续失败：章内规则兜底必须产出落在章内、带 parent_id 的高光
def test_non_first_chapter_rule_fallback_stays_inside_chapter(service, monkeypatch):
    row = _project(service, _segments(4_500_000, 225))
    chapter = service.repo.candidate_insert(
        row["id"],
        kind="segment",
        start_ms=3_600_000,
        end_ms=4_500_000,
        ranges=[{"start_ms": 3_600_000, "end_ms": 4_500_000}],
    )
    client = ChapterClient(fail_highlight=True)
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(
        service, "clip.highlights", {"candidate_id": chapter["id"], "count": 2, "refine": False}
    )
    assert wait_job(service, job["job"]["id"])["status"] == "succeeded"
    made = [r for r in service.repo.candidate_list(row["id"]) if r["kind"] == "highlight"]
    assert made, "非首章 LLM 失败后章内规则兜底产出 0 条高光"
    for item in made:
        assert item["parent_id"] == chapter["id"]
        assert 3_600_000 <= int(item["start_ms"]) < int(item["end_ms"]) <= 4_500_000
        assert str((item.get("notes") or {}).get("origin")) == "rule"


# ⑫ chunked+stage=full+refine=False：即使配了 vision 也绝不调用精析，added 正确合计
def test_chunked_full_refine_false_never_calls_vision_and_added_sums(service, monkeypatch):
    row = _project(service, _segments(7_200_000, 400))
    service.cfg.clip.chunk_minutes = 16
    service.cfg.clip.chunk_overlap_seconds = 0
    monkeypatch.setattr(service.cfg.llm.tasks, "vision", "dummy-vision", raising=False)
    scored = {"calls": 0}

    def boom(*_args, **_kwargs):
        scored["calls"] += 1
        raise AssertionError("refine=False 时不许调 refine_candidates")

    monkeypatch.setattr("video_workbench.app.service.clip_refine.refine_candidates", boom)
    monkeypatch.setattr(
        service, "_vision_client", lambda: (_ for _ in ()).throw(AssertionError("vision client"))
    )
    client = ChapterClient()
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(
        service,
        "clip.analyze",
        {"project_id": row["id"], "mode": "chunked", "stage": "full", "refine": False},
    )
    done = wait_job(service, job["job"]["id"])
    assert done["status"] == "succeeded", (done.get("error"), done.get("error_message"))
    assert scored["calls"] == 0, "refine=False 仍然调用了 refine_candidates"
    result = done["result"]
    assert result["added"] == result["sections"] + result["chapters"] + result["highlights"]
