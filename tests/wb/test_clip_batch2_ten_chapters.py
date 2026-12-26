"""Batch 2（#2 / Q2-A）B 站 ≤10 章全链路闭环测试：lint、REDUCE 兜底、compact 三种范围。"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import time
from pathlib import Path

from video_workbench.core import chapters_export, clip_ranges

_WIN = re.compile(r"第 (\d+)/(\d+) 块，\[(\d+):(\d+)\.(\d+)–(\d+):(\d+)\.(\d+)\]")


def rpc(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert out.get("ok") is True, out
    return out["data"]


def wait_job(service, job_id: str, timeout: float = 60.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = service.jobs.get(job_id)
        if job and job["status"] in ("succeeded", "failed", "canceled"):
            return job
        time.sleep(0.02)
    raise AssertionError(f"任务没在 {timeout}s 内结束：{service.jobs.get(job_id)}")


def _make_project(service, tmp_path: Path, name: str, seconds: int = 135) -> tuple[dict, Path]:
    root = tmp_path / name
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(
        title=name, up_name="UP", root_dir=str(root), stage="analyzed"
    )
    source = root / "source.mp4"
    ffmpeg = str(getattr(service._ffmpeg, "ffmpeg", None) or shutil.which("ffmpeg"))
    assert ffmpeg and ffmpeg != "None", "本机没有 ffmpeg"
    subprocess.run(
        [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=640x360:rate=30",
            "-t",
            str(seconds),
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            str(source),
        ],
        check=True,
        capture_output=True,
    )
    service.repo.asset_upsert(
        project["id"],
        "source",
        str(source),
        bytes=source.stat().st_size,
        duration_ms=seconds * 1000,
    )
    return project, source


def _seg(service, pid: str, start: int, end: int, title: str, **kw):
    notes = {"tier": "section", **(kw.pop("notes", None) or {})}
    return service.repo.candidate_insert(
        pid, kind="segment", start_ms=start, end_ms=end, title=title, notes=notes, **kw
    )


def _hud(service, pid: str, row: dict, ranges: list[dict], source: Path) -> list[dict]:
    return service._clip_hud_events(
        pid,
        row,
        ranges=ranges,
        crossfade_ms=0,
        hud_mode="chapter_card",
        hud_style="dark",
        hud_position="top_left",
        duration_sec=2,
        aspect="16x9",
        source=str(source),
    )


def test_bilibili_chapters_lint_count_limit_and_no_silent_drop():
    slots = [
        {
            "start_ms": i * 10_000,
            "end_ms": i * 10_000 + 8_000,
            "title": f"第{i + 1}章主题",
            "subtitle": "",
        }
        for i in range(12)
    ]
    lint = chapters_export.analyze_bilibili_chapters(slots)
    assert lint["max_count"] == chapters_export.BILIBILI_CHAPTER_MAX_COUNT == 10
    assert lint["over_limit_count"] == 2
    assert lint["truncated_count"] == 0 and lint["short_gap_count"] == 0

    assert chapters_export.analyze_bilibili_chapters(slots, max_count=12)["over_limit_count"] == 0
    clamped = chapters_export.analyze_bilibili_chapters(slots, max_count=0)
    assert clamped["max_count"] == 1 and clamped["over_limit_count"] == 11

    # 绝不静默丢弃第 11 章以后内容
    text = chapters_export.format_bilibili_chapters(slots)
    lines = text.splitlines()
    assert len(lines) == 12
    assert "第11章主题" in lines[10] and "第12章主题" in lines[11]

    dirty = [
        {"start_ms": 0, "end_ms": 2_000, "title": "这是一个非常非常非常非常非常非常长的章节标题"},
        {"start_ms": 1_000, "end_ms": 4_000, "title": "第二"},
    ]
    d_lint = chapters_export.analyze_bilibili_chapters(dirty)
    assert d_lint["truncated_count"] == 1 and d_lint["short_gap_count"] == 1
    assert d_lint["over_limit_count"] == 0 and d_lint["max_count"] == 10


def test_compact_top_chapters_pure_picks_shortest_span():
    from video_workbench.core import clip_longform

    chapters = [
        {"start_ms": 0, "end_ms": 10_000, "title": "A", "score": 10, "section_indexes": [0]},
        {"start_ms": 10_000, "end_ms": 90_000, "title": "B", "score": 20, "section_indexes": [1]},
        {
            "start_ms": 90_000,
            "end_ms": 100_000,
            "title": "第三章超长标题测试十六字硬截断规则",
            "score": 30,
            "section_indexes": [2],
        },
    ]
    compacted, pairs = clip_longform._compact_top_chapters(chapters, max_count=2)
    # 最短相邻包络是 (A,B)=90s 而非 (B,C)=90s 平局取下标 0 → 合 A,B
    assert pairs == 1 and len(compacted) == 2
    assert compacted[0]["section_indexes"] == [0, 1] and compacted[0]["score"] == 20
    assert compacted[1]["title"] == chapters[2]["title"][:16]
    all_idx = sorted(i for c in compacted for i in c["section_indexes"])
    assert all_idx == [0, 1, 2]
    assert compacted[0]["chapter_key"] == 0 and compacted[1]["chapter_key"] == 1


class _Reduce13Client:
    """MAP 每块给 1 小节；REDUCE 硬给 13 个顶层大章组并故意给超长标题。"""

    def chat(self, messages, **_kw):
        prompt = messages[-1]["content"]
        if "全部局部章节摘要" in prompt:
            indices = [int(x) for x in re.findall(r'"index":\s*(\d+)', prompt)]
            assert indices, "REDUCE 提示词里应带 section 下标"
            buckets = [indices[i::13] for i in range(13)]
            groups = [
                {
                    "title": f"第{i + 1}组超长章节标题故意超过十六个字需要被截断",
                    "score": 40 + i * 3,
                    "thesis": f"组{i}论点",
                    "section_ids": bucket,
                }
                for i, bucket in enumerate(buckets)
                if bucket
            ]
            assert len(groups) == 13
            return json.dumps({"chapters": groups}, ensure_ascii=False)
        match = _WIN.search(prompt)
        assert match, "MAP 提示词里应带时间窗"
        g = match.groups()
        ws = (int(g[2]) * 60 + int(g[3])) * 1000 + int(g[4])
        we = (int(g[5]) * 60 + int(g[6])) * 1000 + int(g[7])
        return json.dumps(
            {
                "chapters": [
                    {"start_hint_ms": ws, "end_hint_ms": we, "title": f"片段{ws}", "score": 60}
                ]
            },
            ensure_ascii=False,
        )


def test_longform_reduce_13_chapters_converges_and_keeps_section_ids(service, monkeypatch):
    segments = [
        {"start_ms": i * 10_000, "end_ms": i * 10_000 + 8_000, "text": f"内容第{i}句"}
        for i in range(390)
    ]
    row = service.repo.project_create(
        title="REDUCE 13 章",
        source_kind="local",
        root_dir=str(Path(service.cfg.media_root) / "b2r"),
    )
    service.repo.transcript_upsert(row["id"], language="zh", model="stub", segments=segments)
    service.cfg.clip.chunk_minutes = 5
    service.cfg.clip.chunk_overlap_seconds = 0
    monkeypatch.setattr(service, "_clip_client", lambda: (_Reduce13Client(), "stub"))

    job = rpc(
        service,
        "clip.analyze",
        {"project_id": row["id"], "mode": "chunked", "stage": "chapters"},
    )
    done = wait_job(service, job["job"]["id"])
    assert done["status"] == "succeeded", (done.get("error"), done.get("error_message"))
    assert done["result"]["chapters"] == 10

    rows = [r for r in service.repo.candidate_list(row["id"]) if r["kind"] == "segment"]
    big = [r for r in rows if (r.get("notes") or {}).get("tier") == "chapter"]
    small = [r for r in rows if (r.get("notes") or {}).get("tier") == "section"]
    assert len(big) == 10
    assert len(small) == 13, "小节总数不能被归并丢失"
    small_ids = {str(s["id"]) for s in small}
    by_id = {str(r["id"]): r for r in rows}
    owned: list[str] = []
    for ch in big:
        assert not ch.get("parent_id")
        assert len(ch["title"]) <= chapters_export.BILIBILI_CHAPTER_TITLE_MAX
        sids = list((ch.get("notes") or {}).get("section_ids") or [])
        assert sids and all(sid in small_ids for sid in sids)
        assert all(str(by_id[sid]["parent_id"]) == str(ch["id"]) for sid in sids)
        owned.extend(sids)
    assert len(owned) == len(small_ids) == 13
    assert set(owned) == small_ids
    assert all(str(s["parent_id"]) in {str(b["id"]) for b in big} for s in small)


def test_compact_project_scope_12_to_10_idempotent_and_hud_sync(service, tmp_path):
    project, source = _make_project(service, tmp_path, "proj12")
    pid = project["id"]
    big_rows = []
    for i in range(12):
        ch = _seg(
            service, pid, i * 10_000, i * 10_000 + 9_000, f"大章{i + 1}", notes={"tier": "chapter"}
        )
        big_rows.append(ch)
    _seg(service, pid, 0, 4_000, "甲1", parent_id=big_rows[0]["id"])
    _seg(service, pid, 4_000, 9_000, "甲2", parent_id=big_rows[0]["id"])
    hl = service.repo.candidate_insert(
        pid,
        kind="highlight",
        start_ms=1_000,
        end_ms=3_000,
        title="高光甲",
        parent_id=big_rows[0]["id"],
    )

    pre = rpc(service, "clip.chapters.text", {"project_id": pid})
    assert pre["max_count"] == 10 and pre["over_limit_count"] == 2
    assert len(pre["rows"]) == 12

    emitted = []
    orig_emit = service.events.emit_now

    def _spy(event, payload=None, **kw):
        emitted.append((event, payload))
        return orig_emit(event, payload, **kw)

    service.events.emit_now = _spy
    try:
        out = rpc(service, "clip.chapters.compact", {"project_id": pid})
    finally:
        service.events.emit_now = orig_emit

    expected_core = {
        "scope": "project",
        "project_id": pid,
        "max_count": 10,
        "before_count": 12,
        "after_count": 10,
        "merged_pairs": 2,
        "remaining_over_limit": 0,
    }
    assert {k: out[k] for k in expected_core} == expected_core
    assert set(out) == set(expected_core) | {
        "deleted_ids",
        "survivor_candidate_id",
        "survivor_candidate_ids",
    }
    assert out["survivor_candidate_id"] and service.repo.candidate_get(out["survivor_candidate_id"]) is not None
    assert out["survivor_candidate_ids"] == []
    assert all(service.repo.candidate_get(cid) is None for cid in out["deleted_ids"])
    clip_events = [e for e in emitted if e[0] == "clip.updated"]
    assert len(clip_events) == 1 and clip_events[0][1]["reason"] == "chapters_compact"

    all_rows = service.repo.candidate_list(pid)
    by_id = {str(r["id"]): r for r in all_rows}
    tops = sorted(
        [r for r in all_rows if r["kind"] == "segment" and not r.get("parent_id")],
        key=lambda r: int(r["start_ms"]),
    )
    assert len(tops) == 10
    hl_row = service.repo.candidate_get(hl["id"])
    assert hl_row is not None and str(hl_row["parent_id"]) in {str(t["id"]) for t in tops}
    for r in all_rows:
        if r.get("parent_id"):
            assert not by_id[str(r["parent_id"])].get("parent_id"), "合并后出现 3 级树"
    for ch in tops:
        sids = (ch.get("notes") or {}).get("section_ids") or []
        direct_kids = [
            str(k["id"])
            for k in service.repo.candidate_list(pid)
            if str(k.get("parent_id") or "") == str(ch["id"]) and k["kind"] == "segment"
        ]
        assert sorted(sids) == sorted(direct_kids)

    post = rpc(service, "clip.chapters.text", {"project_id": pid})
    assert post["over_limit_count"] == 0 and post["max_count"] == 10
    assert len(post["rows"]) == 10 and len(post["text"].splitlines()) == 10
    whole = service._clip_whole_project_candidate(pid)
    events = _hud(service, pid, whole, whole["ranges"], source)
    assert len(events) == len(post["rows"]) <= 10
    assert all(Path(e["image_path"]).is_file() for e in events)

    snapshot = [
        (str(r["id"]), r.get("title"), r.get("notes"), r.get("parent_id")) for r in all_rows
    ]
    emitted.clear()
    service.events.emit_now = _spy
    try:
        again = rpc(service, "clip.chapters.compact", {"project_id": pid})
    finally:
        service.events.emit_now = orig_emit
    assert again["merged_pairs"] == 0 and again["after_count"] == 10
    assert emitted == []
    snapshot2 = [
        (str(r["id"]), r.get("title"), r.get("notes"), r.get("parent_id"))
        for r in service.repo.candidate_list(pid)
    ]
    assert snapshot == snapshot2

    bad = service.dispatch("clip.chapters.compact", {"project_id": pid, "max_count": 0})
    assert bad.get("ok") is False and bad["error"]["code"] == "VALIDATION"


def test_compact_candidate_scope_ranges_highlights_and_hud(service, tmp_path):
    project, source = _make_project(service, tmp_path, "cand12")
    pid = project["id"]
    parent = _seg(service, pid, 0, 120_000, "父大章P", notes={"tier": "chapter"}, score=50)
    water_mids = []
    expected_eff = 0
    for i in range(12):
        s = i * 10_000
        rng = [{"start_ms": s, "end_ms": s + 3_000}, {"start_ms": s + 4_000, "end_ms": s + 7_000}]
        sec = service.repo.candidate_insert(
            pid,
            kind="segment",
            start_ms=s,
            end_ms=s + 8_000,
            title=f"子小节{i + 1}",
            score=60 + (i % 5),
            notes={"tier": "section", "subtitle": f"副标题{i + 1}"},
            parent_id=parent["id"],
            ranges=rng,
        )
        water_mids.append(s + 3_500)
        expected_eff += clip_ranges.effective_duration_ms(sec["ranges"])
    kids0 = sorted(
        [
            c
            for c in service.repo.candidate_list(pid)
            if c.get("parent_id") == parent["id"] and c["kind"] == "segment"
        ],
        key=lambda r: int(r["start_ms"]),
    )
    h1 = service.repo.candidate_insert(
        pid,
        kind="highlight",
        start_ms=11_000,
        end_ms=13_000,
        title="高光1",
        parent_id=kids0[1]["id"],
    )
    h5 = service.repo.candidate_insert(
        pid,
        kind="highlight",
        start_ms=51_000,
        end_ms=53_000,
        title="高光2",
        parent_id=kids0[5]["id"],
    )

    out = rpc(service, "clip.chapters.compact", {"project_id": pid, "candidate_id": parent["id"]})
    assert out["scope"] == "candidate" and out["before_count"] == 12
    assert (
        out["after_count"] == 10 and out["merged_pairs"] == 2 and out["remaining_over_limit"] == 0
    )

    fresh_p = service.repo.candidate_get(parent["id"])
    seg_kids = sorted(
        [
            c
            for c in service.repo.candidate_list(pid)
            if c.get("parent_id") == parent["id"] and c["kind"] == "segment"
        ],
        key=lambda r: (int(r["start_ms"]), int(r["end_ms"])),
    )
    assert len(seg_kids) == 10
    assert list((fresh_p.get("notes") or {}).get("section_ids") or []) == [
        str(k["id"]) for k in seg_kids
    ]
    assert sum(clip_ranges.effective_duration_ms(k["ranges"]) for k in seg_kids) == expected_eff
    for wm in water_mids:
        for k in seg_kids:
            assert not any(int(r["start_ms"]) <= wm <= int(r["end_ms"]) for r in k["ranges"])
    assert all(len(k["title"]) <= 16 for k in seg_kids)
    kid_ids = {str(k["id"]) for k in seg_kids}
    for hid in (h1["id"], h5["id"]):
        h_row = service.repo.candidate_get(hid)
        assert h_row is not None and str(h_row["parent_id"]) in kid_ids

    text_data = rpc(
        service, "clip.chapters.text", {"project_id": pid, "candidate_id": parent["id"]}
    )
    assert len(text_data["rows"]) == 10 and text_data["over_limit_count"] == 0
    events = _hud(service, pid, fresh_p, [{"start_ms": 0, "end_ms": 120_000}], source)
    assert len(events) == len(text_data["rows"]) <= 10


def test_compact_merged_scope_same_parent_lock_protection(service, tmp_path):
    project, source = _make_project(service, tmp_path, "mrg")
    pid = project["id"]
    pa = _seg(service, pid, 0, 60_000, "父A", notes={"tier": "chapter"})
    pb = _seg(service, pid, 60_000, 130_000, "父B", notes={"tier": "chapter"})
    a_ids = [
        _seg(service, pid, i * 10_000, i * 10_000 + 8_000, f"A{i}", parent_id=pa["id"])["id"]
        for i in range(6)
    ]
    for i in range(6):
        _seg(
            service,
            pid,
            60_000 + i * 10_000,
            60_000 + i * 10_000 + 8_000,
            f"B{i}",
            parent_id=pb["id"],
        )
    # 纯跨父保护对照：两个父各只有 1 个子小节
    pc = _seg(service, pid, 130_000, 140_000, "父C", notes={"tier": "chapter"})
    pd = _seg(service, pid, 140_000, 150_000, "父D", notes={"tier": "chapter"})
    _seg(service, pid, 130_000, 138_000, "C0", parent_id=pc["id"])
    _seg(service, pid, 140_000, 148_000, "D0", parent_id=pd["id"])

    pre = rpc(
        service, "clip.chapters.text", {"project_id": pid, "candidate_ids": [pa["id"], pb["id"]]}
    )
    assert pre["scope"] == "merged" and pre["over_limit_count"] == 2 and len(pre["rows"]) == 12

    cross = rpc(
        service,
        "clip.chapters.compact",
        {"project_id": pid, "candidate_ids": [pc["id"], pd["id"]], "max_count": 1},
    )
    assert cross["before_count"] == 2 and cross["merged_pairs"] == 0
    assert cross["after_count"] == 2 and cross["remaining_over_limit"] == 1

    # A 的 6 节全锁定：max_count=10 时只合 B 的同父相邻对（6→4），A 原样保留
    for sid in a_ids:
        service.repo.candidate_update(sid, status="locked")
    out = rpc(
        service,
        "clip.chapters.compact",
        {"project_id": pid, "candidate_ids": [pa["id"], pb["id"]], "max_count": 10},
    )
    assert out["before_count"] == 12 and out["merged_pairs"] == 2
    assert out["after_count"] == 10 and out["remaining_over_limit"] == 0
    for sid in a_ids:
        locked_row = service.repo.candidate_get(sid)
        assert locked_row is not None and locked_row["status"] == "locked"
        assert str(locked_row["parent_id"]) == str(pa["id"])
    pb_children = sorted(
        [
            c
            for c in service.repo.candidate_list(pid)
            if str(c.get("parent_id")) == str(pb["id"]) and c["kind"] == "segment"
        ],
        key=lambda r: int(r["start_ms"]),
    )
    assert len(pb_children) == 4
    assert list(
        (service.repo.candidate_get(pb["id"]).get("notes") or {}).get("section_ids") or []
    ) == [str(c["id"]) for c in pb_children]

    # 目标压到 4：B 未锁可再合到 1，A 锁定 6 节不动 → 共 7 节，剩 3 章超限如实上报
    out_locked = rpc(
        service,
        "clip.chapters.compact",
        {"project_id": pid, "candidate_ids": [pa["id"], pb["id"]], "max_count": 4},
    )
    assert out_locked["merged_pairs"] == 3 and out_locked["after_count"] == 7
    assert out_locked["remaining_over_limit"] == 3

    # 解锁后同样目标可收敛至 ≤4，text 与 HUD 同步
    for sid in a_ids:
        service.repo.candidate_update(sid, status="draft")
    out2 = rpc(
        service,
        "clip.chapters.compact",
        {"project_id": pid, "candidate_ids": [pa["id"], pb["id"]], "max_count": 4},
    )
    assert out2["remaining_over_limit"] == 0 and out2["after_count"] == 4
    post = rpc(
        service, "clip.chapters.text", {"project_id": pid, "candidate_ids": [pa["id"], pb["id"]]}
    )
    assert post["over_limit_count"] == 0 and len(post["rows"]) == 4
    mc = service._clip_merged_candidate(pid, [pa["id"], pb["id"]])
    mc_ranges = mc.get("ranges") or [{"start_ms": 0, "end_ms": 130_000}]
    events = _hud(service, pid, mc, mc_ranges, source)
    assert len(events) == len(post["rows"]) <= 4


def test_compact_candidate_absorbed_selected_id_survives_reload(service, tmp_path):
    """复现路径 1：candidate_id 指向被吸收删除的子小节，survivor 可继续拉文本。"""
    project, _source = _make_project(service, tmp_path, "cand_absorb")
    pid = project["id"]
    parent = _seg(service, pid, 0, 120_000, "父大章P", notes={"tier": "chapter"})
    ids = []
    for i in range(12):
        s = i * 10_000
        if i == 0:
            rng = [{"start_ms": 0, "end_ms": 2_000}]
        elif i == 1:
            rng = [{"start_ms": 3_000, "end_ms": 5_000}]
        else:
            rng = [{"start_ms": s, "end_ms": s + 9_000}]
        row = service.repo.candidate_insert(
            pid,
            kind="segment",
            start_ms=s,
            end_ms=s + 10_000,
            title=f"子小节{i + 1}",
            notes={"tier": "section"},
            parent_id=parent["id"],
            ranges=rng,
        )
        ids.append(str(row["id"]))

    # s1（ids[1]）与 s0 的首对包络跨度 5s 为全局最短，首轮必被 s0 吸收删除
    victim = ids[1]
    out = rpc(
        service,
        "clip.chapters.compact",
        {"project_id": pid, "candidate_id": victim},
    )
    assert out["scope"] == "candidate" and out["after_count"] == 10
    assert victim in out["deleted_ids"]
    assert out["survivor_candidate_ids"] == []
    survivor = out["survivor_candidate_id"]
    assert survivor and survivor != victim and survivor not in out["deleted_ids"]
    assert service.repo.candidate_get(survivor) is not None

    old = service.dispatch("clip.chapters.text", {"project_id": pid, "candidate_id": victim})
    assert old.get("ok") is False and old["error"]["code"] == "NOT_FOUND"

    text = rpc(
        service,
        "clip.chapters.text",
        {"project_id": pid, "candidate_id": survivor},
    )
    assert text["over_limit_count"] == 0 and len(text["rows"]) == 10


def test_compact_merged_absorbed_checked_ids_survive_reload(service, tmp_path):
    """复现路径 2：candidate_ids 含被删小节，survivor_candidate_ids 保序去重可重查。"""
    project, _source = _make_project(service, tmp_path, "mrg_absorb")
    pid = project["id"]
    parent = _seg(service, pid, 0, 120_000, "父大章P", notes={"tier": "chapter"})
    ids = [
        str(
            _seg(
                service,
                pid,
                i * 10_000,
                (i + 1) * 10_000,
                f"子小节{i + 1}",
                parent_id=parent["id"],
            )["id"]
        )
        for i in range(12)
    ]

    out = rpc(
        service,
        "clip.chapters.compact",
        {"project_id": pid, "candidate_ids": ids},
    )
    assert out["scope"] == "merged" and out["after_count"] == 10
    assert len(out["deleted_ids"]) == 2
    assert out["survivor_candidate_id"] == ""
    survivors = out["survivor_candidate_ids"]
    assert len(survivors) == len(set(survivors)) == 10
    assert not (set(survivors) & set(out["deleted_ids"]))
    assert all(service.repo.candidate_get(cid) is not None for cid in survivors)
    starts = [int(service.repo.candidate_get(cid)["start_ms"]) for cid in survivors]
    assert starts == sorted(starts)

    old = service.dispatch("clip.chapters.text", {"project_id": pid, "candidate_ids": ids})
    assert old.get("ok") is False and old["error"]["code"] == "NOT_FOUND"

    text = rpc(
        service,
        "clip.chapters.text",
        {"project_id": pid, "candidate_ids": survivors},
    )
    assert text["over_limit_count"] == 0 and len(text["rows"]) == 10
    assert len(text["text"].splitlines()) == 10


def test_compact_candidate_scope_leafless_chapter_reports_before_count_one(service, tmp_path):
    project, _source = _make_project(service, tmp_path, "leafless", seconds=12)
    pid = project["id"]
    solo = _seg(service, pid, 0, 10_000, "独立大章", notes={"tier": "chapter"})
    text = rpc(service, "clip.chapters.text", {"project_id": pid, "candidate_id": solo["id"]})
    assert len(text["rows"]) == 1
    out = rpc(service, "clip.chapters.compact", {"project_id": pid, "candidate_id": solo["id"]})
    assert out["before_count"] == 1 and out["after_count"] == 1 and out["merged_pairs"] == 0
    assert out["survivor_candidate_id"] == solo["id"]


def test_compact_project_scope_reports_real_survivor(service, tmp_path):
    """project scope 合并后回填真实存在的幸存大章，再次幂等执行为空串。"""
    project, _source = _make_project(service, tmp_path, "proj_surv")
    pid = project["id"]
    for i in range(12):
        _seg(service, pid, i * 10_000, (i + 1) * 10_000, f"大章{i + 1}", notes={"tier": "chapter"})
    out = rpc(service, "clip.chapters.compact", {"project_id": pid})
    assert out["scope"] == "project" and out["merged_pairs"] >= 1
    sid = out["survivor_candidate_id"]
    assert sid and sid not in out["deleted_ids"] and service.repo.candidate_get(sid) is not None
    out2 = rpc(service, "clip.chapters.compact", {"project_id": pid})
    assert out2["merged_pairs"] == 0 and out2["survivor_candidate_id"] == ""
