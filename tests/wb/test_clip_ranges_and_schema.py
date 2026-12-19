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


# --------------------------------------------------------------------------- 4. 跨缝裁词 / 消重 / 夹紧 / 去标点 / 健康度


def test_remap_segments_trims_words_across_seam_and_dedups_wordless():
    # 有 words 的长句跨两个不相邻区间：各自只保留落入区间内的词
    seg_words = {
        "start_ms": 0,
        "end_ms": 6000,
        "text": "前半句内容中间水段后半句内容",
        "words": [
            {"text": "前半句", "start_ms": 100, "end_ms": 900},
            {"text": "内容", "start_ms": 900, "end_ms": 1800},
            {"text": "中间水段", "start_ms": 2200, "end_ms": 3800},
            {"text": "后半句", "start_ms": 4200, "end_ms": 5000},
            {"text": "内容", "start_ms": 5000, "end_ms": 5800},
        ],
    }
    ranges = [{"start_ms": 0, "end_ms": 2000}, {"start_ms": 4000, "end_ms": 6000}]
    mapped = clip_ranges.remap_segments_for_ranges([seg_words], ranges)
    assert [m["text"] for m in mapped] == ["前半句内容", "后半句内容"]
    assert mapped[0]["start_ms"] == 100 and mapped[0]["end_ms"] == 1800
    assert mapped[1]["start_ms"] == 2200 and mapped[1]["end_ms"] == 3800
    assert [w["text"] for w in mapped[1]["words"]] == ["后半句", "内容"]

    # 英文无前导空格词：裁词后拉丁词间补空格
    en_seg = {
        "start_ms": 0,
        "end_ms": 3000,
        "text": "hello world again",
        "words": [
            {"text": "hello", "start_ms": 100, "end_ms": 500},
            {"text": "world", "start_ms": 600, "end_ms": 1000},
            {"text": "again", "start_ms": 2100, "end_ms": 2800},
        ],
    }
    en_mapped = clip_ranges.remap_segments_for_ranges([en_seg], [{"start_ms": 0, "end_ms": 1500}])
    assert [m["text"] for m in en_mapped] == ["hello world"]

    # 无 words 跨缝段：只归属重叠最长的单个 range（绝不复制两遍）
    wordless = {"start_ms": 1500, "end_ms": 5200, "text": "跨缝整句"}
    # 与 range0 重叠 500ms，与 range1 重叠 1200ms -> 归属 range1
    dedup = clip_ranges.remap_segments_for_ranges([wordless], ranges)
    assert len(dedup) == 1
    assert dedup[0]["text"] == "跨缝整句"
    assert dedup[0]["start_ms"] == 2000 and dedup[0]["end_ms"] == 3200

    # 平票取先者
    tie = {"start_ms": 1500, "end_ms": 4500, "text": "平票句"}
    tie_out = clip_ranges.remap_segments_for_ranges([tie], ranges)
    assert len(tie_out) == 1
    assert tie_out[0]["start_ms"] == 1500 and tie_out[0]["end_ms"] == 2000

    # ① 完整落入区间内的含英文/标点段：原样保留 text，不经 _join_words_text 破坏标点/空格
    intact_seg = {
        "start_ms": 200,
        "end_ms": 1800,
        "text": "Hello, world! Don't stop (v2.0).",
        "words": [
            {"text": "Hello", "start_ms": 200, "end_ms": 500},
            {"text": "world", "start_ms": 550, "end_ms": 900},
            {"text": "Don't", "start_ms": 950, "end_ms": 1300},
            {"text": "stop", "start_ms": 1350, "end_ms": 1800},
        ],
    }
    intact_out = clip_ranges.remap_segments_for_ranges(
        [intact_seg], [{"start_ms": 0, "end_ms": 2000}]
    )
    assert len(intact_out) == 1
    assert intact_out[0]["text"] == "Hello, world! Don't stop (v2.0)."
    assert intact_out[0]["start_ms"] == 200 and intact_out[0]["end_ms"] == 1800

    # ② 带 unaligned_words（逐字估算）的英文段：走无词分支，绝不被拆成 "Y o u"
    unaligned_en = {
        "start_ms": 1500,
        "end_ms": 5200,
        "text": "You can do it",
        "qa_flags": ["unaligned_words"],
        "words": [
            {"text": ch, "start_ms": 1500 + idx * 200, "end_ms": 1700 + idx * 200}
            for idx, ch in enumerate("You can do it")
            if ch != " "
        ],
    }
    unaligned_out = clip_ranges.remap_segments_for_ranges([unaligned_en], ranges)
    assert len(unaligned_out) == 1
    assert unaligned_out[0]["text"] == "You can do it"
    assert "Y o u" not in unaligned_out[0]["text"]


def test_remap_segments_clamps_crossfade_overlap():
    segs = [
        {"start_ms": 0, "end_ms": 2000, "text": "前段尾句"},
        {"start_ms": 4000, "end_ms": 6000, "text": "后段首句"},
    ]
    ranges = [{"start_ms": 0, "end_ms": 2000}, {"start_ms": 4000, "end_ms": 6000}]
    mapped = clip_ranges.remap_segments_for_ranges(segs, ranges, crossfade_ms=50)
    assert len(mapped) == 2
    assert mapped[1]["start_ms"] == 1950
    assert mapped[0]["end_ms"] == 1950
    assert mapped[0]["end_ms"] <= mapped[1]["start_ms"]

    # ③ 前区间尾部 2 条短句在 crossfade_ms=50 下均不重叠后区间首句
    tail_segs = [
        {"start_ms": 1920, "end_ms": 1970, "text": "前段倒数第二句"},
        {"start_ms": 1970, "end_ms": 2000, "text": "前段末句"},
        {"start_ms": 4000, "end_ms": 6000, "text": "后段首句"},
    ]
    tail_mapped = clip_ranges.remap_segments_for_ranges(tail_segs, ranges, crossfade_ms=50)
    assert len(tail_mapped) == 3
    next_start = tail_mapped[2]["start_ms"]
    assert next_start == 1950
    assert tail_mapped[0]["end_ms"] <= next_start
    assert tail_mapped[1]["end_ms"] <= next_start
    assert tail_mapped[0]["start_ms"] < tail_mapped[0]["end_ms"]
    assert tail_mapped[1]["start_ms"] < tail_mapped[1]["end_ms"]


def test_clip_candidates_returns_subtitle_health_and_export_strips_punctuation(service):
    root = Path(service.cfg.media_root) / "health_punct"
    root.mkdir(parents=True, exist_ok=True)
    src = root / "source.mp4"
    src.write_bytes(b"fake-video")
    proj = service.repo.project_create(
        title="健康度与去标点", source_kind="local", root_dir=str(root)
    )
    service.repo.asset_upsert(proj["id"], "source", str(src), status="ready")
    long_line = "这是一条超过四十四字的超长字幕用于测试切片台健康度统计是否能够准确识别到长段并计入告警数量。"
    service.repo.transcript_upsert(
        proj["id"],
        language="zh",
        model="stub",
        segments=[
            {"id": "s1", "start_ms": 0, "end_ms": 3000, "text": "你好，世界。"},
            {"id": "s2", "start_ms": 3000, "end_ms": 16000, "text": long_line},
        ],
    )
    cand = service.repo.candidate_insert(
        proj["id"], kind="highlight", start_ms=0, end_ms=16000, title="测试切片"
    )

    info = _call(service, "clip.candidates", {"id": proj["id"]})
    health = info["subtitle_health"]
    assert health["count"] == 2
    assert health["long_count"] == 1
    assert health["max_chars"] == len(long_line)
    assert health["max_dur_ms"] == 13000

    # _clip_style_ass 透传 strip_punctuation 并生成 .nopunct.ass
    ass_keep = Path(
        service._clip_style_ass(proj["id"], "default", height=1080, strip_punctuation=False)
    )
    ass_strip = Path(
        service._clip_style_ass(proj["id"], "default", height=1080, strip_punctuation=True)
    )
    assert ass_strip.name.endswith(".nopunct.ass")
    assert ass_keep != ass_strip
    assert "你好，世界。" in ass_keep.read_text(encoding="utf-8")
    stripped_body = ass_strip.read_text(encoding="utf-8")
    assert "你好，世界" in stripped_body
    assert "你好，世界。" not in stripped_body

    # _clip_export_plan 透传 strip_punctuation 到 payload
    service._ffmpeg._ffmpeg = "ffmpeg-fake"
    plan = service._clip_export_plan(
        proj["id"],
        cand,
        mode="precise",
        subtitle_mode="hard",
        strip_punctuation=True,
    )
    assert plan["strip_punctuation"] is True
    assert str(plan["subtitle"]).endswith(".nopunct.ass")

    # 单段软字幕 + strip_punctuation=True：保持源视频时间轴（>= 00:00:10,000）且去除行尾标点
    service.repo.transcript_upsert(
        proj["id"],
        language="zh",
        model="stub",
        segments=[
            {"id": "s1", "start_ms": 2000, "end_ms": 5000, "text": "区间外。"},
            {"id": "s2", "start_ms": 10000, "end_ms": 14000, "text": "你好，世界。"},
            {"id": "s3", "start_ms": 15000, "end_ms": 22000, "text": "再见，"},
        ],
    )
    cand_soft = service.repo.candidate_insert(
        proj["id"], kind="highlight", start_ms=10000, end_ms=20000, title="软字幕时间轴"
    )
    soft_plan = service._clip_export_plan(
        proj["id"],
        cand_soft,
        mode="precise",
        subtitle_mode="soft",
        strip_punctuation=True,
    )
    soft_srt = Path(str(soft_plan["subtitle"]))
    assert soft_srt.name.endswith(".nopunct.srt")
    srt_text = soft_srt.read_text(encoding="utf-8")
    assert "00:00:10,000 --> 00:00:14,000" in srt_text
    assert "00:00:15,000 --> 00:00:20,000" in srt_text
    assert "00:00:00,000" not in srt_text
    assert "你好，世界" in srt_text and "你好，世界。" not in srt_text
    assert "再见" in srt_text and "再见，" not in srt_text
