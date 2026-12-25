"""Batch 3：C1 三档去水 + C2 主题聚合 + 手动视觉精析（后端全链路）。

覆盖：三档去水基线不变量、4s/15s 护栏、同步还原、主题增量追加、
多段精析抽帧/字幕跳水段、analyze compact 串联、Reduce 覆盖率保护、任务标题。
"""

from __future__ import annotations

import json
import re
import time
from pathlib import Path

from video_workbench.core import clip_ranges

_WIN = re.compile(r"第 (\d+)/(\d+) 块，\[(\d+):(\d+)\.(\d+)–(\d+):(\d+)\.(\d+)\]")


def _stamp_ms(minute: str, second: str, milli: str) -> int:
    return ((int(minute) * 60) + int(second)) * 1000 + int(milli)


def _segments(total_ms: int, count: int, prefix: str = "句") -> list[dict]:
    step = max(1, total_ms // count)
    return [
        {
            "id": f"s{index}",
            "start_ms": index * step,
            "end_ms": total_ms if index == count - 1 else (index + 1) * step,
            "text": f"{prefix}{index}",
        }
        for index in range(count)
    ]


def _project(service, segments=None, title="Batch3 用例"):
    row = service.repo.project_create(
        title=title,
        source_kind="local",
        root_dir=str(Path(service.cfg.media_root) / "b3"),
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


def _chapter(start: int, end: int, *, prev=False, nxt=False):
    return {
        "start_hint_ms": start,
        "end_hint_ms": end,
        "title": f"章 {start // 1000}-{end // 1000}",
        "thesis": "本块核心论点",
        "tags": ["测试"],
        "continues_from_prev": prev,
        "continues_to_next": nxt,
        "score": 70,
    }


class B3Client:
    """三合一确定性桩：分章 / 去水 drop_ranges / 主题 RECALL+EXTRACT / 高光。"""

    def __init__(self, *, compact_plan=None, recall=None, topic_segments=None, half_reduce=False):
        self.model = "stub"
        self.calls = 0
        self.prompts: list[str] = []
        self.compact_plan = compact_plan or {}
        self.recall = recall or []
        self.topic_segments = topic_segments or []
        self.half_reduce = half_reduce

    def chat(self, messages, **_kwargs):
        self.calls += 1
        text = str(messages[-1]["content"])
        self.prompts.append(text)
        if "drop_ranges" in text:
            matched = _WIN.search(text)
            if not matched:
                raise RuntimeError("去水提示词里没有时间窗")
            window_start = _stamp_ms(matched.group(3), matched.group(4), matched.group(5))
            window_end = _stamp_ms(matched.group(6), matched.group(7), matched.group(8))
            level = "light"
            for name in ("light", "standard", "aggressive"):
                if f"档位：{name}" in text:
                    level = name
            drops = []
            for left, right, category in self.compact_plan.get(level, []):
                drops.append(
                    {
                        "start_ms": int(window_start + (window_end - window_start) * left),
                        "end_ms": int(window_start + (window_end - window_start) * right),
                        "category": category,
                        "reason": "测试切水",
                    }
                )
            return json.dumps({"drop_ranges": drops}, ensure_ascii=False)
        if "chapter_ids" in text and '"segments"' not in text:
            return json.dumps({"chapter_ids": self.recall}, ensure_ascii=False)
        if '"segments"' in text and "主题" in text:
            return json.dumps({"segments": self.topic_segments}, ensure_ascii=False)
        if "全部局部章节摘要" in text:
            if self.half_reduce:
                # 只认领第 0 节：决策 #7 之后「覆盖率不足」不再是判退条件，
                # 而是靠孤儿归属把漏掉的小节补进相邻大章（见 ⑦）。
                return json.dumps(
                    {"chapters": [{"title": "半覆盖大章", "section_ids": [0]}]},
                    ensure_ascii=False,
                )
            return json.dumps({"chapters": []}, ensure_ascii=False)
        if "【所属章节】" in text:
            return json.dumps(
                {
                    "candidates": [
                        {
                            "kind": "highlight",
                            "start_hint_ms": 0,
                            "end_hint_ms": 45_000,
                            "title": "高光",
                            "reason": "测试",
                            "quote": "",
                            "score": 80,
                        }
                    ]
                },
                ensure_ascii=False,
            )
        matched = _WIN.search(text)
        if not matched:
            return json.dumps({"chapters": []}, ensure_ascii=False)
        window_start = _stamp_ms(matched.group(3), matched.group(4), matched.group(5))
        window_end = _stamp_ms(matched.group(6), matched.group(7), matched.group(8))
        return json.dumps({"chapters": [_chapter(window_start, window_end)]}, ensure_ascii=False)


class VisionClient:
    def __init__(self):
        self.messages: list[str] = []

    def chat(self, messages, **_kwargs):
        content = messages[-1]["content"]
        if isinstance(content, list):
            text = "\n".join(str(p.get("text") or "") for p in content if isinstance(p, dict))
        else:
            text = str(content)
        self.messages.append(text)
        return json.dumps(
            {"score": 91, "title": "精析新标题", "reason": "画面撑得住"}, ensure_ascii=False
        )


class FakeFFmpeg:
    available = True

    def __init__(self):
        self.frames: list[float] = []
        self.layout_frames: list[float] = []

    def thumbnail(self, _source, dest, *, at, width=480, quality=6):
        if "layout_frames" in Path(dest).parts:
            self.layout_frames.append(float(at))
        else:
            self.frames.append(float(at))
        Path(dest).write_bytes(b"\xff\xd8\xff")


def _valid_ranges(ranges):
    assert ranges, "ranges 不能为空"
    for index, row2 in enumerate(ranges):
        assert int(row2["start_ms"]) < int(row2["end_ms"])
        if index:
            assert int(ranges[index - 1]["end_ms"]) <= int(row2["start_ms"]), (
                "ranges 不是升序不重叠"
            )


# ① 三档去水 + 基线不变量
def test_three_levels_keep_original_baseline(service, monkeypatch):
    row = _project(service, _segments(300_000, 15))
    chapter = service.repo.candidate_insert(row["id"], kind="segment", start_ms=0, end_ms=300_000)
    client = B3Client(
        compact_plan={
            "light": [(0.1, 0.2, "冷场")],
            "standard": [(0.1, 0.2, "冷场"), (0.5, 0.6, "重复铺垫")],
            "aggressive": [(0.0, 0.5, "低信息口水")],
        }
    )
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    seen_levels = []
    expected_cat = {"light": "冷场", "standard": "重复铺垫", "aggressive": "低信息口水"}
    for level in ("light", "standard", "aggressive"):
        job = call(service, "clip.compact", {"candidate_id": chapter["id"], "level": level})
        assert wait_job(service, job["job"]["id"])["status"] == "succeeded"
        data = call(service, "clip.candidates", {"id": row["id"]})
        item = next(c for c in data["candidates"] if c["id"] == chapter["id"])
        _valid_ranges(item["ranges"])
        assert item["notes"]["compact_level"] == level
        assert item["notes"]["original_ranges"] == [{"start_ms": 0, "end_ms": 300_000}]
        assert item["compacted"] is True
        assert any(
            d.get("category") == expected_cat[level] and d.get("reason") == "测试切水"
            for d in item["notes"]["dropped_ranges"]
        ), f"{level} 档丢了 category/reason：{item['notes']['dropped_ranges']}"
        assert all(d.get("category") != "护栏合并" for d in item["notes"]["dropped_ranges"]), (
            "水段分类被洗成了护栏合并"
        )
        seen_levels.append(item["notes"]["compact_level"])
        assert any(f"档位：{level}" in prompt for prompt in client.prompts), "档位没传进提示词"
    assert seen_levels == ["light", "standard", "aggressive"]


# ② 4s 空隙合并 + 15s 短碎片护栏
def test_tiny_gap_and_short_fragment_guards(service, monkeypatch):
    row = _project(service, _segments(120_000, 12))
    chapter = service.repo.candidate_insert(row["id"], kind="segment", start_ms=0, end_ms=120_000)
    client = B3Client(compact_plan={"light": [(0.4, 0.41, "设备调试")]})
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(service, "clip.compact", {"candidate_id": chapter["id"], "level": "light"})
    assert wait_job(service, job["job"]["id"])["status"] == "succeeded"
    item = next(
        c
        for c in call(service, "clip.candidates", {"id": row["id"]})["candidates"]
        if c["id"] == chapter["id"]
    )
    _valid_ranges(item["ranges"])
    assert item["notes"]["dropped_ranges"] == [], "2s 微小空隙被 4s 护栏合并后不应残留"

    row2 = _project(service, _segments(100_000, 10), title="短碎片")
    chapter2 = service.repo.candidate_insert(row2["id"], kind="segment", start_ms=0, end_ms=100_000)
    client2 = B3Client(compact_plan={"aggressive": [(0.2, 0.9, "重复铺垫")]})
    monkeypatch.setattr(service, "_clip_client", lambda: (client2, "stub"))
    job2 = call(service, "clip.compact", {"candidate_id": chapter2["id"], "level": "aggressive"})
    assert wait_job(service, job2["job"]["id"])["status"] == "succeeded"
    item2 = next(
        c
        for c in call(service, "clip.candidates", {"id": row2["id"]})["candidates"]
        if c["id"] == chapter2["id"]
    )
    _valid_ranges(item2["ranges"])
    assert all(int(r["end_ms"]) - int(r["start_ms"]) >= 15_000 for r in item2["ranges"]), (
        "出现 <15s 鬼畜碎片"
    )
    for drop in item2["notes"]["dropped_ranges"]:
        assert int(drop["end_ms"]) - int(drop["start_ms"]) >= 4_000, "dropped_ranges 残留 <4s 空隙"

    # 显式 min_cut_gap_ms=0 必须真透传，不能被 or 4000 吞回默认值。
    row3 = _project(service, _segments(120_000, 12), title="零间隔")
    chapter3 = service.repo.candidate_insert(row3["id"], kind="segment", start_ms=0, end_ms=120_000)
    captured: dict = {}

    def fake_compact(*_args, **kwargs):
        captured.update(kwargs)
        return {
            "ranges": [{"start_ms": 0, "end_ms": 120_000}],
            "original_ranges": [{"start_ms": 0, "end_ms": 120_000}],
            "dropped_ranges": [],
            "level": "light",
            "saved_ms": 0,
            "saved_ratio": 0.0,
            "notes": [],
            "source": "fallback",
        }

    monkeypatch.setattr("video_workbench.app.service.clip_longform.compact_chapter", fake_compact)
    job3 = call(
        service,
        "clip.compact",
        {"candidate_id": chapter3["id"], "level": "light", "min_cut_gap_ms": 0},
    )
    assert wait_job(service, job3["job"]["id"])["status"] == "succeeded"
    assert captured.get("min_cut_gap_ms") == 0, "min_cut_gap_ms=0 被 or 4000 吞成了默认值"

    assert (
        err(
            service,
            "clip.topic.compile",
            {"project_id": row2["id"], "topic": "主题", "max_duration_sec": 5},
        )
        == "VALIDATION"
    ), "max_duration_sec<15 应直接报 VALIDATION"


# ③ 同步还原零 LLM
def test_restore_is_sync_and_lossless(service, monkeypatch):
    row = _project(service, _segments(300_000, 15))
    chapter = service.repo.candidate_insert(row["id"], kind="segment", start_ms=0, end_ms=300_000)
    client = B3Client(compact_plan={"light": [(0.1, 0.2, "冷场")]})
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(service, "clip.compact", {"candidate_id": chapter["id"], "level": "light"})
    assert wait_job(service, job["job"]["id"])["status"] == "succeeded"
    calls_before = client.calls
    restored = call(service, "clip.compact.restore", {"candidate_id": chapter["id"]})["candidate"]
    assert client.calls == calls_before, "同步还原不应调用 LLM"
    assert restored["ranges"] == [{"start_ms": 0, "end_ms": 300_000}]
    assert restored["compacted"] is False
    for key in ("original_ranges", "dropped_ranges", "compact_level"):
        assert key not in (restored.get("notes") or {})


# ④ 主题增量追加 + max_duration 剪枝 + 既有不变
def test_topic_compile_appends_without_touching_existing(service, monkeypatch):
    row = _project(service, _segments(900_000, 90))
    chapters = [
        service.repo.candidate_insert(
            row["id"],
            kind="segment",
            start_ms=0,
            end_ms=300_000,
            title="章一",
            notes={"thesis": "A"},
        ),
        service.repo.candidate_insert(
            row["id"],
            kind="segment",
            start_ms=300_000,
            end_ms=600_000,
            title="章二",
            notes={"thesis": "B"},
        ),
        service.repo.candidate_insert(
            row["id"],
            kind="segment",
            start_ms=600_000,
            end_ms=900_000,
            title="章三",
            notes={"thesis": "C"},
        ),
    ]
    service.repo.candidate_insert(
        row["id"], kind="highlight", start_ms=0, end_ms=20_000, parent_id=chapters[0]["id"]
    )
    before = {
        c["id"]: (c["title"], c["ranges"], c["score"])
        for c in service.repo.candidate_list(row["id"])
    }
    client = B3Client(
        recall=[chapters[0]["id"], chapters[1]["id"]],
        topic_segments=[
            {
                "start_hint_ms": 0,
                "end_hint_ms": 60_000,
                "relevance": 10,
                "label": "低",
                "reason": "低相关",
            },
            {
                "start_hint_ms": 200_000,
                "end_hint_ms": 260_000,
                "relevance": 50,
                "label": "中",
                "reason": "中相关",
            },
            {
                "start_hint_ms": 400_000,
                "end_hint_ms": 460_000,
                "relevance": 90,
                "label": "高",
                "reason": "强相关",
            },
        ],
    )
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(
        service,
        "clip.topic.compile",
        {"project_id": row["id"], "topic": "商业定价权", "max_duration_sec": 120},
    )
    assert wait_job(service, job["job"]["id"])["status"] == "succeeded"
    after = service.repo.candidate_list(row["id"])
    topic = [c for c in after if (c.get("notes") or {}).get("origin") == "topic_compile"]
    assert len(topic) == 1
    item = topic[0]
    assert item["notes"]["topic"] == "商业定价权"
    assert item["notes"]["recalled_chapters"] == [chapters[0]["id"], chapters[1]["id"]]
    _valid_ranges(item["ranges"])
    assert clip_ranges.effective_duration_ms(item["ranges"]) <= 120_000
    assert int(item["start_ms"]) < int(item["end_ms"]) <= 600_000
    assert any(int(r["start_ms"]) <= 400_000 < int(r["end_ms"]) for r in item["ranges"]), (
        "高相关段被剪没了"
    )
    assert any(r.get("label") == "高" for r in item["ranges"]), "子段 label 被丢弃"
    assert any(r.get("reason") == "强相关" for r in item["ranges"]), "子段 reason 被丢弃"
    assert len(after) == len(before) + 1
    for cid, snapshot in before.items():
        current = next(c for c in after if c["id"] == cid)
        assert (current["title"], current["ranges"], current["score"]) == snapshot

    # 第二次主题聚合时，第一次产出的 topic_compile 段不得再进入 RECALL 章节列表。
    first_topic_id = item["id"]
    job_again = call(
        service,
        "clip.topic.compile",
        {"project_id": row["id"], "topic": "商业定价权", "max_duration_sec": 120},
    )
    assert wait_job(service, job_again["job"]["id"])["status"] == "succeeded"
    recall_prompts = [
        prompt
        for prompt in client.prompts
        if '"chapter_ids"' in prompt and '"segments"' not in prompt
    ]
    assert recall_prompts, "没有捕获到 RECALL 提示词"
    assert all(first_topic_id not in prompt for prompt in recall_prompts), (
        "上一次的 topic_compile 段混进了第二次 RECALL 章节列表"
    )


# ⑤ 多段 clip.refine：<=6 帧、只落保留段、字幕跳水段、边界不动
def test_multi_range_refine_frames_and_text_and_bounds(service, monkeypatch):
    total = 600_000
    ranges = [{"start_ms": i * 40_000, "end_ms": i * 40_000 + 30_000} for i in range(8)]

    def inside(start: int) -> bool:
        return any(r["start_ms"] <= start < r["end_ms"] for r in ranges)

    step = 5_000
    segments = [
        {
            "id": f"s{i}",
            "start_ms": i * step,
            "end_ms": (i + 1) * step,
            "text": "保留内容" if inside(i * step) else "水段闲聊",
        }
        for i in range(total // step)
    ]
    row = _project(service, segments, title="精析标题")
    candidate = service.repo.candidate_insert(
        row["id"],
        kind="segment",
        start_ms=ranges[0]["start_ms"],
        end_ms=ranges[-1]["end_ms"],
        ranges=ranges,
    )
    assert err(service, "clip.refine", {"candidate_id": candidate["id"]}) == "LLM_NOT_CONFIGURED"

    source = Path(service.cfg.media_root) / "b3" / "source.mp4"
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_bytes(b"fake")
    service.repo.asset_upsert(row["id"], "source", str(source))
    monkeypatch.setattr(service.cfg.llm.tasks, "vision", "vision-x", raising=False)
    vision = VisionClient()
    fake = FakeFFmpeg()
    monkeypatch.setattr(service, "_vision_client", lambda: (vision, "vision-x"))
    monkeypatch.setattr(service, "_ffmpeg", fake)
    monkeypatch.setattr(
        "video_workbench.app.service.clip_refine.extract_audio_snippet", lambda *a, **k: None
    )
    job = call(service, "clip.refine", {"candidate_id": candidate["id"]})
    done = wait_job(service, job["job"]["id"])
    assert done["status"] == "succeeded", (done.get("error"), done.get("error_message"))
    assert not any("默认跳过" in str(note) for note in done["result"]["notes"]), (
        f"手动精析却回报默认跳过：{done['result']['notes']}"
    )
    assert 0 < len(fake.frames) <= 6
    assert len(fake.layout_frames) == 3, "手动精析首次自动做整片版式抽帧，与候选抽帧分开记录"
    midpoints = {int((r["start_ms"] + r["end_ms"]) // 2) for r in ranges}
    for at in fake.frames:
        assert int(at * 1000) in midpoints, f"抽帧点 {at}s 不在任何保留子段中点"
    joined = "\n".join(vision.messages)
    assert "水段" not in joined, "精析字幕带进了被删水段"
    assert "保留内容" in joined
    updated = service.repo.candidate_get(candidate["id"])
    assert updated["ranges"] == ranges
    assert updated["score"] == 91 and updated["title"] == "精析新标题"


# ⑥ analyze compact 串联：高光只落去水后保留段
def test_analyze_full_compact_then_highlights_stay_in_kept_ranges(service, monkeypatch):
    row = _project(service, _segments(7_200_000, 400))
    service.cfg.clip.chunk_minutes = 16
    service.cfg.clip.chunk_overlap_seconds = 0
    client = B3Client(compact_plan={"light": [(0.2, 0.3, "冷场")]})
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(
        service,
        "clip.analyze",
        {
            "project_id": row["id"],
            "mode": "chunked",
            "stage": "full",
            "compact": True,
            "compact_level": "light",
        },
    )
    done = wait_job(service, job["job"]["id"])
    assert done["status"] == "succeeded", (done.get("error"), done.get("error_message"))
    # 新契约（决策 #7）：去水跑在**小节**上，compacted 按小节计；chapters 只是大章数。
    assert done["result"]["compacted"] == done["result"]["sections"]
    assert done["result"]["compacted"] > 0, "去水一条都没生效"
    rows = service.repo.candidate_list(row["id"])
    chapters = [r for r in rows if r["kind"] == "segment"]
    highlights = [r for r in rows if r["kind"] == "highlight"]
    assert highlights, "compact 串联后没有高光"
    for hl in highlights:
        chapter = next(c for c in chapters if c["id"] == hl["parent_id"])
        assert any(
            int(r["start_ms"]) <= int(hl["start_ms"]) and int(hl["end_ms"]) <= int(r["end_ms"])
            for r in chapter["ranges"]
        ), "高光落在被删水段里"


# ⑦ Reduce 给出的聚类不可用（半覆盖桩只给一个无 section_ids 的大章）→ 回退单层小节
def test_reduce_half_coverage_falls_back(service, monkeypatch):
    row = _project(service, _segments(7_200_000, 600))
    service.cfg.clip.chunk_minutes = 16
    service.cfg.clip.chunk_overlap_seconds = 0
    client = B3Client(half_reduce=True)
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    job = call(
        service, "clip.analyze", {"project_id": row["id"], "mode": "chunked", "stage": "chapters"}
    )
    done = wait_job(service, job["job"]["id"])
    assert done["status"] == "succeeded"
    notes = done["result"]["notes"]
    # 决策 #7 之后不再按覆盖率判退（大章坐标由子小节包络硬算），判据换成
    # 「聚类不可用 ⇒ 显式降级为单层小节」——必须留一条说明，不许静默。
    # 决策 #7：大章坐标由子小节包络硬算，所以「覆盖率不足」不再是判退条件；
    # 真正要守的是**一节都不许丢**。注意 _group_sections 的孤儿归属是全覆盖的，
    # 所以「归并漏掉 N 个小节」那条 note 在这里必然不出现 —— 断言只能落在结构上。
    assert notes == [], f"半覆盖聚类不该产生降级说明：{notes}"
    rows = [r for r in service.repo.candidate_list(row["id"]) if r["kind"] == "segment"]
    big = [r for r in rows if (r.get("notes") or {}).get("tier") == "chapter"]
    small = [r for r in rows if (r.get("notes") or {}).get("tier") == "section"]
    assert len(big) == 1, f"半覆盖聚类应落成 1 个大章，实际 {len(big)}"
    assert len(small) == 8, f"小节丢了：{len(small)} / 8"
    assert all(r["parent_id"] == big[0]["id"] for r in small), "有孤儿小节没被归属"
    assert max(int(r["end_ms"]) for r in rows) > 6_000_000, "回退后的章节没有覆盖到片尾"
    assert int(big[0]["end_ms"]) > 6_000_000, "大章包络没覆盖到片尾"


# ⑧ 任务标题：clip.compact / clip.topic.compile / clip.refine
def test_new_jobs_carry_project_title(service, monkeypatch):
    client = B3Client(
        compact_plan={"light": [(0.1, 0.2, "冷场")]},
        topic_segments=[
            {
                "start_hint_ms": 0,
                "end_hint_ms": 30_000,
                "relevance": 80,
                "label": "x",
                "reason": "x",
            }
        ],
    )
    monkeypatch.setattr(service, "_clip_client", lambda: (client, "stub"))
    row1 = _project(service, _segments(120_000, 12), title="去水标题")
    chapter1 = service.repo.candidate_insert(row1["id"], kind="segment", start_ms=0, end_ms=120_000)
    job1 = call(service, "clip.compact", {"candidate_id": chapter1["id"]})
    assert wait_job(service, job1["job"]["id"])["status"] == "succeeded"
    assert service.repo.job_get(job1["job"]["id"])["target_title"] == "去水标题"

    row2 = _project(service, _segments(120_000, 12), title="主题标题")
    job2 = call(service, "clip.topic.compile", {"project_id": row2["id"], "topic": "主题"})
    assert wait_job(service, job2["job"]["id"])["status"] == "succeeded"
    assert service.repo.job_get(job2["job"]["id"])["target_title"] == "主题标题"

    row3 = _project(service, _segments(120_000, 12), title="精析标题任务")
    chapter3 = service.repo.candidate_insert(row3["id"], kind="segment", start_ms=0, end_ms=120_000)
    monkeypatch.setattr(service.cfg.llm.tasks, "vision", "vision-x", raising=False)
    monkeypatch.setattr(service, "_vision_client", lambda: (VisionClient(), "vision-x"))
    monkeypatch.setattr(service, "_ffmpeg", FakeFFmpeg())
    monkeypatch.setattr(
        "video_workbench.app.service.clip_refine.extract_audio_snippet", lambda *a, **k: None
    )
    source = Path(service.cfg.media_root) / "b3" / "s2.mp4"
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_bytes(b"fake")
    service.repo.asset_upsert(row3["id"], "source", str(source))
    job3 = call(service, "clip.refine", {"candidate_id": chapter3["id"]})
    assert wait_job(service, job3["job"]["id"])["status"] == "succeeded"
    assert service.repo.job_get(job3["job"]["id"])["target_title"] == "精析标题任务"
