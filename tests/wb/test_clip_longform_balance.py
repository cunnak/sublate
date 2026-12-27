"""Defect #10 回归测试：>1h 时间提示容错、孤儿小节拆分与全片顶层大章重平衡。"""

from __future__ import annotations

import copy
import json
import re
from typing import Any

from video_workbench.core import chapters_export, clip_longform, clip_longform_balance

_WIN_MS = re.compile(r"第 (\d+)/(\d+) 块，\[[^\]]+\]（(\d+)–(\d+) ms）")


def _make_3h47m_sections_and_groups() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """复现生产库 3h47m / 105 小节故障结构：

    - 前 69 节覆盖 00:01:12 → 01:46:32，被 REDUCE 分为 9 章（前 4 章仅 3/8/5/6 分钟）；
    - 后 36 节覆盖 01:47:59 → 03:46:49（118 分钟），被 REDUCE 整段漏掉。
    """
    early_specs = [
        ("开场寒暄与设备检查", 72_000, 252_000, 3),        # 3m
        ("背景铺垫与问题引出", 252_000, 732_000, 6),       # 8m
        ("第一轮概念界定", 732_000, 1_032_000, 4),         # 5m
        ("案例导入与误区", 1_032_000, 1_392_000, 5),       # 6m
        ("核心机制拆解上篇", 1_392_000, 2_472_000, 11),    # 18m
        ("核心机制拆解下篇", 2_472_000, 3_432_000, 10),    # 16m
        ("历史脉络横向对比", 3_432_000, 4_452_000, 10),    # 17m
        ("现实案例逐条核验", 4_452_000, 5_292_000, 9),     # 14m
        ("阶段小结与过渡", 5_292_000, 6_392_000, 11),      # 18m20s → 01:46:32
    ]
    sections: list[dict[str, Any]] = []
    groups: list[dict[str, Any]] = []
    for ch_idx, (title, start, end, count) in enumerate(early_specs):
        step = (end - start) // count
        ids: list[int] = []
        for k in range(count):
            s = start + k * step
            e = end if k == count - 1 else start + (k + 1) * step
            ids.append(len(sections))
            sections.append(
                {
                    "chunk_index": ch_idx,
                    "start_ms": s,
                    "end_ms": e,
                    "title": f"{title}小节{k + 1}",
                    "thesis": f"{title}要点{k + 1}",
                    "subtitle": f"{title}副标{k + 1}",
                    "tags": ["前半"],
                    "score": 70 + (k % 15),
                    "origin": "llm",
                    "tier": "section",
                    "continues_from_prev": False,
                    "continues_to_next": False,
                }
            )
        groups.append({"title": title, "thesis": f"{title}总结", "section_ids": ids, "score": 80})

    assert len(sections) == 69

    # 36 trailing sections: 01:47:59 (6_479_000) → 03:46:49 (13_609_000)
    tail_start = 6_479_000
    tail_end = 13_609_000
    tail_count = 36
    tail_step = (tail_end - tail_start) // tail_count
    tail_topics = [
        "制度激励与委托代理",
        "价格信号与信息不对称",
        "组织边界与交易成本",
        "长期演进与路径依赖",
        "政策工具与执行摩擦",
        "观众问答与深度复盘",
    ]
    for k in range(tail_count):
        s = tail_start + k * tail_step
        e = tail_end if k == tail_count - 1 else tail_start + (k + 1) * tail_step
        topic = tail_topics[k // 6]
        is_generic = (k % 6) == 0
        title = f"第 {10 + k // 4}-{(k % 4) + 1} 段（规则分章）" if is_generic else f"{topic}详析{k % 6}"
        sections.append(
            {
                "chunk_index": 9 + k // 4,
                "start_ms": s,
                "end_ms": e,
                "title": title,
                "thesis": f"{topic}的核心讨论第 {k + 1} 节",
                "subtitle": f"{topic}要点",
                "tags": ["后半"],
                "score": 50 if is_generic else 75 + (k % 10),
                "origin": "rule" if is_generic else "llm",
                "tier": "section",
                "continues_from_prev": False,
                "continues_to_next": False,
            }
        )
    assert len(sections) == 105
    return sections, groups


def _sections_to_candidates(sections: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for sec in sections:
        notes: dict[str, Any] = {
            "origin": sec.get("origin", "llm"),
            "thesis": sec.get("thesis", ""),
            "subtitle": sec.get("subtitle", ""),
            "tier": "section",
        }
        if sec.get("chapter_key") is not None:
            notes["chapter_key"] = int(sec["chapter_key"])
        out.append(
            {
                "kind": "segment",
                "start_ms": int(sec["start_ms"]),
                "end_ms": int(sec["end_ms"]),
                "ranges": [{"start_ms": int(sec["start_ms"]), "end_ms": int(sec["end_ms"])}],
                "title": sec["title"],
                "reason": sec.get("thesis", ""),
                "tags": list(sec.get("tags") or []),
                "score": int(sec.get("score") or 70),
                "notes": notes,
            }
        )
    return out


# --------------------------------------------------------------- 1 生产 3h47m 复现


def test_3h47m_105_sections_omitted_tail_rebalances_across_whole_video() -> None:
    """复现 3h47m / 105 节真实故障：漏标尾部 36 节不再堆成巨型末章，全片 ≤10 章均匀铺开。"""
    sections, groups = _make_3h47m_sections_and_groups()
    grouped, orphan_stats = clip_longform._group_sections_with_stats(sections, groups)
    assert orphan_stats["orphan_count"] == 36
    assert orphan_stats["split_orphans"] == 36
    assert orphan_stats["split_chapters"] >= 4

    candidates = _sections_to_candidates(sections)
    aligned = clip_longform._realign_chapters(grouped, candidates)
    balanced, balance_stats = clip_longform_balance.rebalance_top_chapters(
        aligned, candidates, max_count=10
    )
    final_chapters, extra_merged = clip_longform._compact_top_chapters(balanced, max_count=10)
    clip_longform_balance.sync_candidate_chapter_keys(final_chapters, candidates)

    assert 6 <= len(final_chapters) <= 10
    assert extra_merged == 0
    assert balance_stats["merged_pairs"] >= 3
    assert final_chapters[0]["start_ms"] == 72_000
    assert final_chapters[-1]["end_ms"] == 13_609_000
    # 最后一章起点远超过 02:30（9_000_000 ms），不再卡死在 01:27 / 01:47
    assert final_chapters[-1]["start_ms"] > 9_000_000

    total_covered = sum(c["end_ms"] - c["start_ms"] for c in final_chapters)
    max_share = max((c["end_ms"] - c["start_ms"]) / total_covered for c in final_chapters)
    assert max_share < 0.35, f"单章占比过高：{max_share:.2%}"

    # 105 个小节全部 1:1 归属，零丢失、零重复，notes.chapter_key 完全同步
    seen: list[int] = []
    for key, ch in enumerate(final_chapters):
        assert ch["chapter_key"] == key
        assert 1 <= len(ch["title"]) <= chapters_export.BILIBILI_CHAPTER_TITLE_MAX
        assert ch["section_indexes"]
        for idx in ch["section_indexes"]:
            seen.append(idx)
            assert candidates[idx]["notes"]["chapter_key"] == key
    assert sorted(seen) == list(range(105))


def test_rebalance_top_chapters_splits_bloated_llm_output_and_is_idempotent() -> None:
    """即使 REDUCE 自己直接给出 10 章但末章占 118m / 36 节、前 4 章仅 3–8m，也能全局重平衡且幂等。"""
    sections, groups = _make_3h47m_sections_and_groups()
    # 模拟 LLM 自己返回了 10 章：第 10 章塞满 36 节 118 分钟
    skewed_groups = list(groups) + [
        {"title": "后半场所有讨论汇总", "thesis": "大杂烩", "section_ids": list(range(69, 105)), "score": 78}
    ]
    grouped, orphan_stats = clip_longform._group_sections_with_stats(sections, skewed_groups)
    assert orphan_stats["orphan_count"] == 0
    assert len(grouped) == 10

    candidates = _sections_to_candidates(sections)
    aligned = clip_longform._realign_chapters(grouped, candidates)
    assert len(aligned) == 10
    assert aligned[-1]["end_ms"] - aligned[-1]["start_ms"] > 7_000_000

    balanced, stats = clip_longform_balance.rebalance_top_chapters(
        aligned, candidates, max_count=10
    )
    assert stats["split_chapters"] == 1
    assert stats["merged_pairs"] >= 3
    assert 6 <= len(balanced) <= 10
    assert balanced[0]["start_ms"] == 72_000
    assert balanced[-1]["end_ms"] == 13_609_000
    assert balanced[-1]["start_ms"] > 9_000_000

    covered = sum(c["end_ms"] - c["start_ms"] for c in balanced)
    assert max((c["end_ms"] - c["start_ms"]) / covered for c in balanced) < 0.35

    assigned: list[int] = []
    for key, ch in enumerate(balanced):
        assert ch["chapter_key"] == key
        assert len(ch["title"]) <= chapters_export.BILIBILI_CHAPTER_TITLE_MAX
        for idx in ch["section_indexes"]:
            assigned.append(idx)
            assert candidates[idx]["notes"]["chapter_key"] == key
    assert sorted(assigned) == list(range(105))

    # 幂等性：对重平衡结果再跑一次，零拆分零合并且结构完全不变
    snapshot = copy.deepcopy(balanced)
    second, stats2 = clip_longform_balance.rebalance_top_chapters(
        balanced, candidates, max_count=10
    )
    assert stats2 == {"split_chapters": 0, "merged_pairs": 0}
    assert second == snapshot


def test_rebalance_top_chapters_leaves_balanced_six_chapters_untouched() -> None:
    """已经均衡的 6 章视频必须原封不动，不拆章也不改标题。"""
    candidates: list[dict[str, Any]] = []
    chapters: list[dict[str, Any]] = []
    for ch_idx in range(6):
        ch_start = ch_idx * 900_000
        idxs: list[int] = []
        for k in range(4):
            s = ch_start + k * 225_000
            e = s + 225_000
            idxs.append(len(candidates))
            candidates.append(
                {
                    "kind": "segment",
                    "start_ms": s,
                    "end_ms": e,
                    "title": f"小节{ch_idx}-{k}",
                    "score": 75,
                    "notes": {"tier": "section", "chapter_key": ch_idx},
                }
            )
        chapters.append(
            {
                "chapter_key": ch_idx,
                "start_ms": ch_start,
                "end_ms": ch_start + 900_000,
                "title": f"均衡主题第{ch_idx + 1}章",
                "thesis": f"第{ch_idx + 1}章论点",
                "subtitle": "",
                "tags": [],
                "score": 80,
                "tier": "chapter",
                "section_indexes": idxs,
            }
        )
    before = copy.deepcopy(chapters)
    out, stats = clip_longform_balance.rebalance_top_chapters(chapters, candidates, max_count=10)
    assert stats == {"split_chapters": 0, "merged_pairs": 0}
    assert out == before


def test_small_orphan_run_merges_into_preceding_chapter() -> None:
    """小段连续孤儿（≤2 节且短跨度）仍就近并入前一章，不额外裂出碎章。"""
    sections = [
        {
            "start_ms": i * 180_000,
            "end_ms": (i + 1) * 180_000,
            "title": f"小节{i}",
            "thesis": "",
            "tags": [],
            "score": 70,
            "origin": "llm",
        }
        for i in range(8)
    ]
    groups = [
        {"title": "第一章", "section_ids": [0, 1]},
        {"title": "第二章", "section_ids": [2, 3]},
        # 漏掉 [4, 5]（2 节共 6 分钟）
        {"title": "第三章", "section_ids": [6, 7]},
    ]
    grouped, stats = clip_longform._group_sections_with_stats(sections, groups)
    assert stats["orphan_count"] == 2
    assert stats["merged_orphans"] == 2
    assert stats["split_chapters"] == 0
    assert len(grouped) == 3
    assert len(grouped[1]["sections"]) == 4
    assert (grouped[1]["start_ms"], grouped[1]["end_ms"]) == (360_000, 1_080_000)


# --------------------------------------------------------------- 2 时间提示容错


def test_parse_time_hint_ms_handles_hms_ms_seconds_and_invalid() -> None:
    w_start, w_end = 6_479_000, 7_379_000
    assert clip_longform_balance.parse_time_hint_ms("01:47:59", w_start, w_end) == 6_479_000
    assert clip_longform_balance.parse_time_hint_ms("01:47:59.250", w_start, w_end) == 6_479_250
    assert clip_longform_balance.parse_time_hint_ms("107:59.500", w_start, w_end) == 6_479_500
    assert clip_longform_balance.parse_time_hint_ms("47:59", 2_400_000, 3_300_000) == 2_879_000
    assert clip_longform_balance.parse_time_hint_ms(6479, w_start, w_end) == 6_479_000
    assert clip_longform_balance.parse_time_hint_ms(6479.5, w_start, w_end) == 6_479_500
    assert clip_longform_balance.parse_time_hint_ms("6479", w_start, w_end) == 6_479_000
    assert clip_longform_balance.parse_time_hint_ms(6_479_000, w_start, w_end) == 6_479_000
    assert clip_longform_balance.parse_time_hint_ms("6479s", w_start, w_end) == 6_479_000
    assert clip_longform_balance.parse_time_hint_ms("6479000ms", w_start, w_end) == 6_479_000
    assert clip_longform_balance.parse_time_hint_ms(None, w_start, w_end) is None
    assert clip_longform_balance.parse_time_hint_ms(True, w_start, w_end) is None
    assert clip_longform_balance.parse_time_hint_ms("not-a-time", w_start, w_end) is None
    assert clip_longform_balance.parse_time_hint_ms("01:75:00", w_start, w_end) is None
    assert clip_longform_balance.parse_time_hint_ms(-100, w_start, w_end) is None


def test_draft_and_chunk_hints_recover_hms_seconds_and_relative_ms() -> None:
    """超过 1 小时块里，HH:MM:SS / 秒数 / 块内相对毫秒都能还原为有效草稿而非空结果。"""
    w_start, w_end = 6_479_000, 7_379_000

    # 1) HH:MM:SS 字符串
    d_hms = clip_longform._draft(
        {"start_hint_ms": "01:47:59", "end_hint_ms": "02:02:59", "title": "字符串时间码", "score": 80},
        chunk_index=9,
        window_start=w_start,
        window_end=w_end,
        origin="llm",
    )
    assert d_hms is not None
    assert (d_hms["start_ms"], d_hms["end_ms"]) == (6_479_000, 7_379_000)

    # 2) 秒数（6479 → 7379），整块级不会误判成块内相对毫秒
    sec_items = [
        {"start_hint_ms": 6479, "end_hint_ms": 6900, "title": "秒数段1"},
        {"start_hint_ms": 6900, "end_hint_ms": 7379, "title": "秒数段2"},
    ]
    sec_bounds = clip_longform_balance.parse_chunk_time_hints(
        sec_items, window_start=w_start, window_end=w_end
    )
    assert sec_bounds == [(6_479_000, 6_900_000), (6_900_000, 7_379_000)]

    # 3) 块内相对毫秒（含 7_000 边界值：7_000*1000 恰好在窗口内，但 600_000*1000 不在）
    rel_items = [
        {"start_hint_ms": 0, "end_hint_ms": 300_000, "title": "相对段1"},
        {"start_hint_ms": 300_000, "end_hint_ms": 600_000, "title": "相对段2"},
    ]
    rel_bounds = clip_longform_balance.parse_chunk_time_hints(
        rel_items, window_start=w_start, window_end=w_end
    )
    assert rel_bounds == [(6_479_000, 6_779_000), (6_779_000, 7_079_000)]

    tricky_rel = [{"start_hint_ms": 7_000, "end_hint_ms": 600_000, "title": "相对边界"}]
    assert clip_longform_balance.parse_chunk_time_hints(
        tricky_rel, window_start=w_start, window_end=w_end
    ) == [(6_486_000, 7_079_000)]


# ------------------------------------------------------------ 3 端到端 analyze_chapters


def test_analyze_chapters_end_to_end_over_2h_mixed_formats_and_omitted_tail() -> None:
    """端到端：>2h 录播各块混用 HH:MM:SS / 秒 / 相对 ms 零规则降级，且漏标尾部自动重平衡。"""
    # 2h30m = 9_000_000 ms, 300 句每句 30s
    total_ms = 9_000_000
    segments = [
        {"start_ms": i * 30_000, "end_ms": (i + 1) * 30_000, "text": f"讨论要点第{i}句"}
        for i in range(300)
    ]
    seen_windows: list[str] = []

    class _MixedFormatClient:
        def chat(self, messages, **_kwargs):
            prompt = str(messages[-1]["content"])
            if "全部局部章节摘要" in prompt:
                # 模拟 REDUCE 只归并了前 10 节（前半片），漏掉后半片全部小节
                groups = [
                    {"title": f"前期议题{i + 1}", "section_ids": [i * 2, i * 2 + 1], "score": 80}
                    for i in range(5)
                ]
                return json.dumps({"chapters": groups}, ensure_ascii=False)

            m = _WIN_MS.search(prompt)
            assert m is not None, f"_window_text 缺少显式 ms 区间：{prompt[:300]}"
            seen_windows.append(m.group(0))
            chunk_no = int(m.group(1))
            ws, we = int(m.group(3)), int(m.group(4))
            mid = (ws + we) // 2
            if chunk_no <= 4:
                # 正常绝对毫秒
                items = [
                    {"start_hint_ms": ws, "end_hint_ms": mid, "title": f"块{chunk_no}上", "score": 78},
                    {"start_hint_ms": mid, "end_hint_ms": we, "title": f"块{chunk_no}下", "score": 76},
                ]
            elif chunk_no in (5, 6):
                # >1h 块返回 HH:MM:SS 字符串
                items = [
                    {
                        "start_hint_ms": chapters_export.timecode(ws),
                        "end_hint_ms": chapters_export.timecode(mid),
                        "title": f"时码专题{chunk_no}A",
                        "score": 82,
                    },
                    {
                        "start_hint_ms": chapters_export.timecode(mid),
                        "end_hint_ms": chapters_export.timecode(we),
                        "title": f"时码专题{chunk_no}B",
                        "score": 81,
                    },
                ]
            elif chunk_no in (7, 8):
                # >1h 块返回秒数
                items = [
                    {"start_hint_ms": ws // 1000, "end_hint_ms": mid // 1000, "title": f"秒数专题{chunk_no}A", "score": 79},
                    {"start_hint_ms": mid // 1000, "end_hint_ms": we // 1000, "title": f"秒数专题{chunk_no}B", "score": 77},
                ]
            else:
                # >2h 块返回块内相对毫秒
                items = [
                    {"start_hint_ms": 0, "end_hint_ms": mid - ws, "title": f"相对专题{chunk_no}A", "score": 84},
                    {"start_hint_ms": mid - ws, "end_hint_ms": we - ws, "title": f"相对专题{chunk_no}B", "score": 83},
                ]
            return json.dumps({"chapters": items}, ensure_ascii=False)

    out = clip_longform.analyze_chapters(
        segments,
        client=_MixedFormatClient(),
        duration_ms=total_ms,
        chunk_minutes=15,
        overlap_seconds=0,
        concurrency=1,
    )
    assert len(seen_windows) == 10
    # 全部 10 块均未出现「分章结果为空」规则兜底
    assert not any("规则兜底" in note for note in out["notes"]), out["notes"]
    assert all(c["notes"]["origin"] == "llm" for c in out["candidates"])
    assert any("归并漏掉" in note for note in out["notes"]), out["notes"]

    chapters = out["chapters"]
    assert 6 <= len(chapters) <= 10
    assert chapters[0]["start_ms"] == 0
    assert chapters[-1]["end_ms"] == total_ms
    # 末章起点在 02:00 之后，均匀覆盖全片
    assert chapters[-1]["start_ms"] >= 7_200_000
    covered = sum(c["end_ms"] - c["start_ms"] for c in chapters)
    assert max((c["end_ms"] - c["start_ms"]) / covered for c in chapters) < 0.35

    assigned = sorted(idx for ch in chapters for idx in ch["section_indexes"])
    assert assigned == list(range(len(out["candidates"])))
    for key, ch in enumerate(chapters):
        assert ch["chapter_key"] == key
        for idx in ch["section_indexes"]:
            assert out["candidates"][idx]["notes"]["chapter_key"] == key
