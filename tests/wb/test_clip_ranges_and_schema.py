"""Batch 1 数据底座验收：schema v9 + 多段区间领域层 + repo/config/danmaku/service 闭环。

三块：
1) schema v8 -> v9 迁移（parent_id / ranges_json / .bak 备份 / 新索引 / 老行回读）；
2) core.clip_ranges 纯函数（规整、时效、哈希、过滤、多段重映射、吸附护栏）；
3) repo / config / danmaku / service 把这些能力真正接进生成链路。
"""

from __future__ import annotations

import json
import time
from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.config import ClipConfig, WorkbenchConfig, validate
from video_workbench.core import clip_ranges, clipper, danmaku
from video_workbench.infra import db as wbdb
from video_workbench.infra.repo import Repo


# --------------------------------------------------------------------------- 工具


def _make_v8_db(path):
    """造一个真实的 v8 老库：先建 v9 结构，再删掉 v9 新列并回写版本号。"""
    conn = wbdb.connect(path)
    wbdb.migrate(conn, path)
    project = Repo(conn).project_create(
        title="老库项目", source_kind="local", root_dir=str(path.parent / "old")
    )
    conn.execute(
        "INSERT INTO wb_candidate (id, project_id, kind, start_ms, end_ms, score, title,"
        " reason, quote, tags_json, source, status, notes_json, created_at)"
        " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "cand_old",
            project["id"],
            "highlight",
            1000,
            60000,
            42,
            "老候选",
            "",
            "",
            "[]",
            "ai",
            "draft",
            "{}",
            wbdb.now_iso(),
        ),
    )
    conn.commit()
    conn.execute("DROP INDEX IF EXISTS idx_wb_candidate_parent")
    conn.execute("ALTER TABLE wb_candidate DROP COLUMN parent_id")
    conn.execute("ALTER TABLE wb_candidate DROP COLUMN ranges_json")
    conn.execute("UPDATE wb_meta SET value=? WHERE key=?", ("8", "schema_version"))
    conn.commit()
    conn.close()
    return project["id"]


def _open_repo(tmp_path, name="wb.db"):
    conn = wbdb.open_and_migrate(tmp_path / name)
    return conn, Repo(conn)


def _xml(times):
    q = chr(34)
    body = "".join(["<d p=" + q + str(t) + ",1,25,16777215" + q + ">m</d>" for t in times])
    return "<i>" + body + "</i>"


def _default_cfg(tmp_path):
    return WorkbenchConfig.load(tmp_path / "nope.json")


# --------------------------------------------------------------------------- 1. schema 迁移


def test_v8_db_migrates_to_v9_with_backup_and_parent_index(tmp_path):
    path = tmp_path / "old.db"
    project_id = _make_v8_db(path)
    assert wbdb.SCHEMA_VERSION == 9

    conn = wbdb.open_and_migrate(path)
    try:
        assert wbdb.schema_version(conn) == 9
        backups = list(tmp_path.glob(path.name + ".bak-*"))
        assert backups, "v8 -> v9 必须留下 .bak-* 备份"
        index_names = {
            r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='index'")
        }
        assert "idx_wb_candidate_parent" in index_names
        cols = {r[1] for r in conn.execute("PRAGMA table_info(wb_candidate)").fetchall()}
        assert {"parent_id", "ranges_json"} <= cols

        row = Repo(conn).candidate_get("cand_old")
        assert row is not None
        assert row["ranges"] == [{"start_ms": 1000, "end_ms": 60000}]
        assert row["effective_ms"] == 59000
        assert row["is_multi_range"] is False
        assert row["parent_id"] is None
        assert row["compacted"] is False
        assert row["project_id"] == project_id
    finally:
        conn.close()


# --------------------------------------------------------------------------- 2. clip_ranges 纯函数


def test_normalize_ranges_sorts_merges_clamps_and_drops_empty():
    raw = [
        {"start_ms": 5000, "end_ms": 9000},
        {"start_ms": 1000, "end_ms": 4000},
        {"start_ms": 3000, "end_ms": 6000},
        {"start_ms": 9000, "end_ms": 12000},
        {"start_ms": -100, "end_ms": 500},
        {"start_ms": 2000, "end_ms": 2000},
    ]
    out = clip_ranges.normalize_ranges(raw, duration_ms=10000)
    assert out == [
        {"start_ms": 0, "end_ms": 500},
        {"start_ms": 1000, "end_ms": 9000},
        {"start_ms": 9000, "end_ms": 10000},
    ]
    assert clip_ranges.normalize_ranges([]) == []
    assert clip_ranges.normalize_ranges([{"start_ms": 5, "end_ms": 5}]) == []
    # 不传 duration_ms（默认 0）时也必须把负起点夹到 0，不能把负坐标写进库。
    assert clip_ranges.normalize_ranges([{"start_ms": -500, "end_ms": 1000}]) == [
        {"start_ms": 0, "end_ms": 1000}
    ]


def test_effective_duration_and_hash_stability():
    ranges = [{"start_ms": 0, "end_ms": 1000}, {"start_ms": 2000, "end_ms": 5000}]
    assert clip_ranges.effective_duration_ms(ranges) == 4000
    h = clip_ranges.ranges_hash(ranges)
    assert h == clip_ranges.ranges_hash(ranges)
    labeled = [
        {"start_ms": 0, "end_ms": 1000, "label": "开场"},
        {"start_ms": 2000, "end_ms": 5000, "label": "高潮"},
    ]
    assert clip_ranges.ranges_hash(labeled) == h
    assert clip_ranges.ranges_hash(list(reversed(ranges))) == h
    assert clip_ranges.ranges_hash([{"start_ms": 0, "end_ms": 1000}]) != h


def test_filter_segments_for_ranges():
    segs = [
        {"start_ms": 0, "end_ms": 1000, "text": "a"},
        {"start_ms": 1000, "end_ms": 2000, "text": "b"},
        {"start_ms": 5000, "end_ms": 6000, "text": "c"},
        {"start_ms": 4000, "end_ms": 5000, "text": "d"},
    ]
    kept = clip_ranges.filter_segments_for_ranges(segs, [{"start_ms": 1500, "end_ms": 5500}])
    assert [s["text"] for s in kept] == ["b", "c", "d"]
    assert clip_ranges.filter_segments_for_ranges(segs, []) == []


def test_remap_segments_offsets_and_non_negative():
    segs = [
        {"start_ms": 0, "end_ms": 1000, "text": "a"},
        {"start_ms": 1000, "end_ms": 2000, "text": "b"},
        {"start_ms": 5000, "end_ms": 6000, "text": "c"},
    ]
    ranges = [{"start_ms": 0, "end_ms": 2000}, {"start_ms": 5000, "end_ms": 6000}]
    nofade = clip_ranges.remap_segments_for_ranges(segs, ranges)
    assert [(m["text"], m["start_ms"], m["end_ms"]) for m in nofade] == [
        ("a", 0, 1000),
        ("b", 1000, 2000),
        ("c", 2000, 3000),
    ]
    fade = clip_ranges.remap_segments_for_ranges(segs, ranges, crossfade_ms=50)
    assert [(m["text"], m["start_ms"], m["end_ms"]) for m in fade][-1] == ("c", 1950, 2950)
    tiny = [
        {"start_ms": 0, "end_ms": 40, "text": "x"},
        {"start_ms": 100, "end_ms": 140, "text": "y"},
    ]
    tiny_ranges = [{"start_ms": 0, "end_ms": 40}, {"start_ms": 100, "end_ms": 140}]
    mapped = clip_ranges.remap_segments_for_ranges(tiny, tiny_ranges, crossfade_ms=100)
    for m in mapped:
        assert m["start_ms"] >= 0
        assert m["end_ms"] > m["start_ms"]


def test_snap_ranges_merges_small_gaps_and_anti_fragment():
    segs = [{"start_ms": 0, "end_ms": 100000, "text": "整段"}]
    merged = clip_ranges.snap_ranges(
        [{"start_ms": 0, "end_ms": 20000}, {"start_ms": 23000, "end_ms": 50000}],
        segs,
        min_keep_ms=15000,
        min_cut_gap_ms=4000,
    )
    assert merged == [{"start_ms": 0, "end_ms": 50000}]
    anti = clip_ranges.snap_ranges(
        [{"start_ms": 0, "end_ms": 10000}, {"start_ms": 20000, "end_ms": 60000}],
        segs,
        min_keep_ms=15000,
        min_cut_gap_ms=4000,
    )
    assert len(anti) == 1
    assert anti[0]["start_ms"] == 0 and anti[0]["end_ms"] == 60000
    assert clip_ranges.snap_ranges([{"start_ms": 0, "end_ms": 5000}], [], min_keep_ms=15000)


def test_snap_ranges_caps_count_and_has_no_480s_cap():
    many = [{"start_ms": i * 100000, "end_ms": i * 100000 + 40000} for i in range(15)]
    capped = clip_ranges.snap_ranges(
        many, [], max_ranges=10, min_keep_ms=15000, min_cut_gap_ms=4000
    )
    assert 1 <= len(capped) <= 10
    long_one = clip_ranges.snap_ranges([{"start_ms": 0, "end_ms": 600000}], [], min_keep_ms=15000)
    assert len(long_one) == 1
    assert long_one[0]["end_ms"] > 480000


def test_snap_ranges_merges_edge_fragment_but_drops_isolated_one():
    segs = [{"start_ms": 0, "end_ms": 700000, "text": "整段"}]
    # 贴边短碎片（gap 5s <= min_keep 15s）：并进邻居
    edge = clip_ranges.snap_ranges(
        [{"start_ms": 0, "end_ms": 600000}, {"start_ms": 605000, "end_ms": 607000}],
        segs,
        min_keep_ms=15000,
        min_cut_gap_ms=4000,
    )
    assert edge == [{"start_ms": 0, "end_ms": 607000}]
    # 远隔大水段的孤立短碎片（gap 400s > min_keep 15s）：丢弃，且不把已删的 400 秒水段吞回来
    isolated = clip_ranges.snap_ranges(
        [{"start_ms": 0, "end_ms": 600000}, {"start_ms": 1000000, "end_ms": 1005000}],
        segs,
        min_keep_ms=15000,
        min_cut_gap_ms=4000,
    )
    assert isolated == [{"start_ms": 0, "end_ms": 600000}]


def test_describe_kinds_embeds_custom_seconds_range():
    plain = clipper.describe_kinds(["highlight"])
    assert "高光短切片" in plain and "秒" not in plain
    custom = clipper.describe_kinds(["highlight"], ranges_limits={"highlight": (20000, 45000)})
    assert "高光短切片" in custom
    assert "20–45秒" in custom


# --------------------------------------------------------------------------- 3. repo 多段读写 / 清理作用域


def test_repo_multi_range_roundtrip(tmp_path):
    conn, repo = _open_repo(tmp_path)
    try:
        proj = repo.project_create(title="多段", source_kind="local", root_dir=str(tmp_path / "p"))
        cand = repo.candidate_insert(
            proj["id"],
            kind="segment",
            start_ms=0,
            end_ms=0,
            ranges=[{"start_ms": 1000, "end_ms": 5000}, {"start_ms": 9000, "end_ms": 12000}],
            title="多段候选",
        )
        assert cand["ranges"] == [
            {"start_ms": 1000, "end_ms": 5000},
            {"start_ms": 9000, "end_ms": 12000},
        ]
        assert (cand["start_ms"], cand["end_ms"]) == (1000, 12000)
        assert cand["effective_ms"] == 7000
        assert cand["is_multi_range"] is True
        assert cand["compacted"] is False

        updated = repo.candidate_update(
            cand["id"],
            ranges=[{"start_ms": 0, "end_ms": 3000}, {"start_ms": 5000, "end_ms": 8000}],
        )
        assert updated["ranges"] == [
            {"start_ms": 0, "end_ms": 3000},
            {"start_ms": 5000, "end_ms": 8000},
        ]
        assert (updated["start_ms"], updated["end_ms"]) == (0, 8000)
        assert updated["effective_ms"] == 6000

        with pytest.raises(WBError) as info:
            repo.candidate_update(cand["id"], ranges=[])
        assert info.value.code == "VALIDATION"
    finally:
        conn.close()


def test_repo_single_range_start_end_sync(tmp_path):
    conn, repo = _open_repo(tmp_path)
    try:
        proj = repo.project_create(title="单段", source_kind="local", root_dir=str(tmp_path / "p"))
        cand = repo.candidate_insert(proj["id"], kind="highlight", start_ms=1000, end_ms=5000)
        assert cand["ranges"] == [{"start_ms": 1000, "end_ms": 5000}]
        assert cand["is_multi_range"] is False
        updated = repo.candidate_update(cand["id"], start_ms=2000)
        assert updated["start_ms"] == 2000
        assert updated["ranges"] == [{"start_ms": 2000, "end_ms": 5000}]
        assert updated["effective_ms"] == 3000
    finally:
        conn.close()


def test_candidate_clear_scope_and_protection(tmp_path):
    conn, repo = _open_repo(tmp_path)
    try:
        proj = repo.project_create(title="清理", source_kind="local", root_dir=str(tmp_path / "p"))

        def mk(kind, start, end, source="ai", status="draft", parent=None, origin="llm"):
            return repo.candidate_insert(
                proj["id"],
                kind=kind,
                start_ms=start,
                end_ms=end,
                source=source,
                status=status,
                parent_id=parent,
                notes={"origin": origin},
            )

        c1 = mk("highlight", 0, 20000, parent="ch1", origin="llm")
        c2 = mk("highlight", 20000, 40000, parent="ch1", origin="topic_compile")
        c3 = mk("segment", 0, 60000, parent=None, origin="llm")
        c4 = mk("highlight", 0, 20000, parent="ch2", origin="llm")
        c5 = mk("highlight", 0, 20000, parent="ch1", status="locked", origin="llm")
        c6 = mk("highlight", 0, 20000, parent="ch1", source="manual", origin="llm")

        n = repo.candidate_clear(
            proj["id"], kinds=["highlight"], parent_id="ch1", exclude_origins=["topic_compile"]
        )
        assert n == 1
        ids = {row["id"] for row in repo.candidate_list(proj["id"])}
        assert c1["id"] not in ids
        for keep in (c2, c3, c4, c5, c6):
            assert keep["id"] in ids

        repo.candidate_clear(proj["id"])
        ids2 = {row["id"] for row in repo.candidate_list(proj["id"])}
        assert c5["id"] in ids2
        assert c6["id"] in ids2
    finally:
        conn.close()


# --------------------------------------------------------------------------- 4. ClipConfig 默认值与校验


def test_clipconfig_new_defaults():
    clip = ClipConfig()
    assert clip.segment_max_seconds == 1800
    assert clip.analyze_mode == "auto"
    assert clip.chunk_minutes == 15
    assert clip.chunk_overlap_seconds == 90
    assert clip.compact_level == "light"
    assert clip.compact_min_keep_seconds == 15
    assert clip.compact_min_cut_gap_seconds == 4
    assert clip.compact_max_ranges == 10
    assert clip.seam_crossfade_ms == 50


@pytest.mark.parametrize(
    "field,value",
    [
        ("analyze_mode", "bogus"),
        ("chunk_minutes", 3),
        ("chunk_minutes", 61),
        ("chunk_overlap_seconds", 601),
        ("compact_level", "nope"),
        ("compact_min_keep_seconds", 0),
        ("compact_min_cut_gap_seconds", 61),
        ("compact_max_ranges", 0),
        ("seam_crossfade_ms", 301),
    ],
)
def test_clipconfig_invalid_rejected(tmp_path, field, value):
    cfg = _default_cfg(tmp_path)
    setattr(cfg.clip, field, value)
    with pytest.raises(WBError) as info:
        validate(cfg)
    assert info.value.code == "VALIDATION"
    assert field in (info.value.message + " " + str(info.value.detail or ""))


def test_clipconfig_overlap_must_be_less_than_chunk(tmp_path):
    cfg = _default_cfg(tmp_path)
    cfg.clip.chunk_minutes = 5
    cfg.clip.chunk_overlap_seconds = 400
    with pytest.raises(WBError) as info:
        validate(cfg)
    assert info.value.code == "VALIDATION"
    assert "chunk_overlap_seconds" in (info.value.message + " " + str(info.value.detail or ""))


def test_clipconfig_valid_boundaries(tmp_path):
    cfg = _default_cfg(tmp_path)
    cfg.clip.chunk_minutes = 5
    cfg.clip.chunk_overlap_seconds = 0
    cfg.clip.compact_min_keep_seconds = 1
    cfg.clip.compact_min_cut_gap_seconds = 0
    cfg.clip.compact_max_ranges = 1
    cfg.clip.seam_crossfade_ms = 0
    validate(cfg)


# --------------------------------------------------------------------------- 5. danmaku 热度桶


def test_build_payload_buckets_and_timeline():
    payload = danmaku.build_payload([(0.0, "a"), (1.0, "b"), (5.0, "c"), (6.0, "d")])
    assert payload["buckets_5s"] == {"0": 2, "5000": 2}
    assert payload["has_timeline"] is True
    empty = danmaku.build_payload([])
    assert empty["buckets_5s"] == {}
    assert empty["has_timeline"] is False


def test_load_heat_buckets_backfills_from_local_xml(tmp_path):
    root = tmp_path / "proj"
    root.mkdir()
    (root / "danmaku.xml").write_text(_xml([1.0, 6.0, 6.4, 11.0]), encoding="utf-8")
    buckets, total = danmaku.load_heat_buckets(root)
    assert buckets == {0: 1, 5000: 2, 10000: 1}
    assert total == 4
    cache = json.loads((root / "danmaku.json").read_text(encoding="utf-8"))
    assert cache["buckets_5s"] == {"0": 1, "5000": 2, "10000": 1}
    assert cache["has_timeline"] is True


def test_load_heat_buckets_backfills_old_cache_preserving_fields(tmp_path):
    root = tmp_path / "proj"
    root.mkdir()
    danmaku.write_cache(root, {"items": ["[00:01] m"], "total": 1, "hot": 0, "sampled": 1})
    (root / "danmaku.xml").write_text(_xml([6.0, 6.4]), encoding="utf-8")
    buckets, total = danmaku.load_heat_buckets(root)
    assert buckets == {5000: 2}
    cache = json.loads((root / "danmaku.json").read_text(encoding="utf-8"))
    assert cache["buckets_5s"] == {"5000": 2}
    assert cache["items"] == ["[00:01] m"]


def test_load_heat_buckets_prefers_cache_and_empty(tmp_path):
    root = tmp_path / "proj"
    root.mkdir()
    danmaku.write_cache(
        root, {"items": ["x"], "total": 5, "buckets_5s": {"0": 3, "5000": 2}, "has_timeline": True}
    )
    buckets, total = danmaku.load_heat_buckets(root)
    assert buckets == {0: 3, 5000: 2}
    assert total == 5
    empty = tmp_path / "empty"
    empty.mkdir()
    assert danmaku.load_heat_buckets(empty) == ({}, 0)


# --------------------------------------------------------------------------- 6. service 端到端


def _call(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert out.get("ok"), out
    return out["data"]


def _wait_job(service, job_id, timeout=10.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = service.jobs.get(job_id)
        if job and job["status"] in ("succeeded", "failed", "canceled"):
            return job
        time.sleep(0.02)
    raise AssertionError("任务没在超时内结束：" + str(service.jobs.get(job_id)))


class _StubClient:
    def __init__(self, reply):
        self.reply = reply
        self.model = "stub"
        self.calls = 0

    def chat(self, _messages, **_kwargs):
        self.calls += 1
        return self.reply


def _make_segments():
    return [
        {
            "id": "s" + str(i),
            "start_ms": i * 5000,
            "end_ms": (i + 1) * 5000,
            "text": "第" + str(i) + "句",
        }
        for i in range(12)
    ]


def test_clip_analyze_consumes_config_and_heat(service, monkeypatch):
    root = Path(service.cfg.media_root) / "e2e_clip"
    root.mkdir(parents=True, exist_ok=True)

    # 弹幕热点落在 12–18s，确保补长后的候选 [10000,35000] 真正盖住热点桶。
    times = [12.0 + i * 0.1 for i in range(60)]
    (root / "danmaku.xml").write_text(_xml(times), encoding="utf-8")

    proj = service.repo.project_create(title="端到端", source_kind="local", root_dir=str(root))
    service.repo.transcript_upsert(
        proj["id"], language="zh", model="stub", segments=_make_segments()
    )

    service.cfg.clip.highlight_min_seconds = 25
    service.cfg.clip.highlight_max_seconds = 45
    service.cfg.clip.snap_tolerance_ms = 500
    service.cfg.clip.candidate_count = 6
    service.cfg.llm.tasks.vision = ""
    service.cfg.collect.danmaku.enabled = True

    # 反事实牙齿：stub 只给 18 秒（旧默认 15–90s 会原样放行）；自定义 min=25s 必须把它补长到 >=25s。
    reply = json.dumps(
        {
            "candidates": [
                {
                    "kind": "highlight",
                    "start_hint_ms": 10000,
                    "end_hint_ms": 28000,
                    "title": "热点高光",
                    "reason": "弹幕最密",
                    "quote": "第2句",
                    "score": 60,
                }
            ]
        },
        ensure_ascii=False,
    )
    monkeypatch.setattr(service, "_clip_client", lambda: (_StubClient(reply), "stub"))

    captured = {}
    real_generate = clipper.generate

    def spy(*args, **kwargs):
        out = real_generate(*args, **kwargs)
        captured["out"] = out
        captured["kwargs"] = kwargs
        return out

    monkeypatch.setattr(clipper, "generate", spy)

    # 传 count=0（历史/占位值）走「回退到配置」分支：老代码会把 0 夹成 1，新代码才回退到 candidate_count=6。
    data = _call(service, "clip.analyze", {"project_id": proj["id"], "count": 0})
    job = _wait_job(service, data["job"]["id"])
    assert job["status"] == "succeeded", job

    # 配置真被消费进 generate：count / 吸附容差 / 高光区间都来自 ClipConfig，而不是写死默认。
    kw = captured["kwargs"]
    assert kw["count"] == 6
    assert kw["tolerance_ms"] == 500
    assert kw["ranges_limits"]["highlight"] == (25000, 45000)

    cache = json.loads((root / "danmaku.json").read_text(encoding="utf-8"))
    assert cache.get("buckets_5s"), "clip.analyze 应把本地 xml 补成带 5 秒桶的缓存"

    cands = captured["out"]["candidates"]
    assert cands, "应有候选"
    assert any(int(c.get("heat_bonus") or 0) > 0 for c in cands), cands

    rows = service.repo.candidate_list(proj["id"])
    assert rows, "应写入候选"
    top = rows[0]
    span = top["end_ms"] - top["start_ms"]
    # 反事实：stub 只报 18s，若配置没生效会停在 18000；min=25s 生效才会 >=25000。
    assert span >= 25000, ("高光最短时长未被 ClipConfig 消费", span)
    assert span <= 45000


def test_clip_analyze_survives_danmaku_fetch_failure_and_reports_note(service, monkeypatch):
    root = Path(service.cfg.media_root) / "e2e_heatfail"
    root.mkdir(parents=True, exist_ok=True)
    # 不放任何 xml / 缓存 ⇒ load_heat_buckets 返回空，逼出在线拉取分支。
    proj = service.repo.project_create(
        title="弹幕失败",
        source_kind="bilibili",
        bvid="BV1xx411c7mD",
        cid=123456,
        root_dir=str(root),
    )
    service.repo.transcript_upsert(
        proj["id"], language="zh", model="stub", segments=_make_segments()
    )
    service.cfg.clip.highlight_min_seconds = 15
    service.cfg.clip.highlight_max_seconds = 45
    service.cfg.llm.tasks.vision = ""
    service.cfg.collect.danmaku.enabled = True

    class _BoomClient:
        def get_bytes(self, *_a, **_k):
            raise RuntimeError("模拟 B 站弹幕接口 403")

    monkeypatch.setattr(service._gateway, "client", lambda: _BoomClient())

    reply = json.dumps(
        {
            "candidates": [
                {
                    "kind": "highlight",
                    "start_hint_ms": 10000,
                    "end_hint_ms": 35000,
                    "title": "普通高光",
                    "reason": "字幕推断",
                    "quote": "第2句",
                    "score": 60,
                }
            ]
        },
        ensure_ascii=False,
    )
    monkeypatch.setattr(service, "_clip_client", lambda: (_StubClient(reply), "stub"))

    data = _call(service, "clip.analyze", {"project_id": proj["id"]})
    job = _wait_job(service, data["job"]["id"])
    assert job["status"] == "succeeded", job

    notes = (job.get("result") or {}).get("notes") or []
    assert any("弹幕" in n and "失败" in n for n in notes), ("失败说明应进 notes", notes)
