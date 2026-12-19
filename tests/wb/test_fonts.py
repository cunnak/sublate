"""字体 OpenType name 表解析、别名映射与自动规则断句单测（Batch 1）。"""

from __future__ import annotations

import json
import struct
from pathlib import Path
from types import SimpleNamespace

from video_workbench.core import subtitle_split, transcriber
from video_workbench.infra import db as wbdb
from video_workbench.infra import fonts as fonts_mod
from video_workbench.infra.repo import Repo


def _build_minimal_sfnt(records: list[tuple[int, int, int, int, str]]) -> bytes:
    """构造最小合法 TTF（仅含单个 OpenType name 表），供离线单测使用。

    records: [(platform_id, encoding_id, language_id, name_id, text), ...]
    """
    encoded_records: list[tuple[int, int, int, int, bytes]] = []
    for pid, eid, lid, nid, text in records:
        raw = text.encode("utf-16-be") if pid in (0, 3) else text.encode("mac_roman")
        encoded_records.append((pid, eid, lid, nid, raw))

    count = len(encoded_records)
    string_offset = 6 + count * 12
    header = struct.pack(">HHH", 0, count, string_offset)
    entries = bytearray()
    strings = bytearray()
    for pid, eid, lid, nid, raw in encoded_records:
        entries.extend(struct.pack(">HHHHHH", pid, eid, lid, nid, len(raw), len(strings)))
        strings.extend(raw)
    name_table = bytes(header) + bytes(entries) + bytes(strings)

    # SFNT header (12 bytes) + 1 table directory record (16 bytes) = 28 bytes
    table_offset = 28
    sfnt_header = b"\x00\x01\x00\x00" + struct.pack(">HHHH", 1, 16, 0, 0)
    table_dir = b"name" + struct.pack(">III", 0, table_offset, len(name_table))
    return sfnt_header + table_dir + name_table


def _build_minimal_ttc(sfnts: list[bytes]) -> bytes:
    """构造最小 TTC（ttcf v1.0），打包多个最小 SFNT。"""
    num = len(sfnts)
    base_offset = 12 + num * 4
    offsets: list[int] = []
    body = bytearray()
    cursor = base_offset
    for raw in sfnts:
        # 把每个子字体的 name 表偏移加上它在 TTC 中的起始偏移
        table_offset = struct.unpack_from(">I", raw, 12 + 8)[0]
        patched = bytearray(raw)
        struct.pack_into(">I", patched, 12 + 8, table_offset + cursor)
        offsets.append(cursor)
        body.extend(patched)
        cursor += len(patched)
    ttc_header = b"ttcf" + struct.pack(">II", 0x00010000, num)
    offset_table = b"".join(struct.pack(">I", off) for off in offsets)
    return ttc_header + offset_table + bytes(body)


def test_parse_opentype_name_table_prefers_zh_cn_and_collects_aliases(tmp_path: Path):
    ttf = _build_minimal_sfnt(
        [
            (3, 1, 0x0409, 1, "Sthginkra"),
            (3, 1, 0x0804, 1, "舟方日明体"),
            (3, 1, 0x0804, 4, "舟方日明 不斜"),
            (3, 1, 0x0804, 16, "舟方日明"),
        ]
    )
    parsed = fonts_mod.parse_opentype_name_table(ttf)
    assert len(parsed) == 1
    assert parsed[0]["family"] == "舟方日明体"
    assert {"舟方日明体", "Sthginkra", "舟方日明 不斜", "舟方日明"} <= set(parsed[0]["aliases"])

    font_file = tmp_path / "sample.ttf"
    font_file.write_bytes(ttf)
    from_file = fonts_mod.parse_font_file(font_file)
    assert len(from_file) == 1
    assert from_file[0]["family"] == "舟方日明体"


def test_parse_opentype_falls_back_to_en_us_and_handles_ttc_and_corrupt():
    en_only = _build_minimal_sfnt(
        [
            (3, 1, 0x0409, 1, "Inter"),
            (3, 1, 0x0409, 4, "Inter Regular"),
        ]
    )
    zh_font = _build_minimal_sfnt([(3, 1, 0x0804, 1, "微软雅黑")])
    ttc = _build_minimal_ttc([en_only, zh_font])

    parsed_en = fonts_mod.parse_opentype_name_table(en_only)
    assert parsed_en[0]["family"] == "Inter"

    parsed_ttc = fonts_mod.parse_opentype_name_table(ttc)
    assert [item["family"] for item in parsed_ttc] == ["Inter", "微软雅黑"]

    assert fonts_mod.parse_opentype_name_table(b"not-a-font") == []
    assert fonts_mod.parse_opentype_name_table(b"") == []


def test_resolve_font_family_and_style_fonts(monkeypatch):
    monkeypatch.setattr(
        fonts_mod,
        "_cached_font_index",
        lambda: (
            ("微软雅黑", "舟方日明体"),
            {
                "舟方日明体": "舟方日明体",
                "舟方日明 不斜": "舟方日明体",
                "sthginkra": "舟方日明体",
            },
        ),
    )
    assert fonts_mod.resolve_font_family("舟方日明 不斜") == "舟方日明体"
    assert fonts_mod.resolve_font_family("STHGINKRA") == "舟方日明体"
    assert fonts_mod.resolve_font_family("UnknownFont") == "UnknownFont"

    style = {
        "schema_version": 2,
        "primary": {"font": "舟方日明 不斜", "size": 52},
        "secondary": {"font": "Sthginkra", "size": 36},
        "rounded": {"font": "舟方日明 不斜", "size": 40},
    }
    resolved = fonts_mod.resolve_style_fonts(style)
    assert resolved["primary"]["font"] == "舟方日明体"
    assert resolved["secondary"]["font"] == "舟方日明体"
    assert resolved["rounded"]["font"] == "舟方日明体"
    # 不修改原 dict
    assert style["primary"]["font"] == "舟方日明 不斜"


# --------------------------------------------------------------------------- 规则断句 & 转录联动


def _words_from_chars(
    text: str, *, start_ms: int = 0, step_ms: int = 120
) -> list[dict[str, int | str]]:
    out: list[dict[str, int | str]] = []
    cur = start_ms
    for ch in text:
        out.append({"text": ch, "start_ms": cur, "end_ms": cur + step_ms})
        cur += step_ms
    return out


def test_rule_split_segments_splits_long_and_skips_short_or_unaligned():
    long_text = (
        "今天我们聊聊一个非常现实的问题，为什么很多人毕业之后找不到理想的工作，"
        "然后又觉得考研考公都上不了岸呢。"
    )
    words = _words_from_chars(long_text, start_ms=0, step_ms=100)
    long_seg = {
        "id": "s1",
        "start_ms": 0,
        "end_ms": len(long_text) * 100,
        "text": long_text,
        "words": words,
    }
    out = subtitle_split.rule_split_segments([long_seg], max_cjk=22, max_en=16)
    assert len(out) >= 2
    assert "".join(seg["text"] for seg in out) == long_text
    assert all(seg["end_ms"] > seg["start_ms"] for seg in out)

    # 含 unaligned_words 估算词 -> 跳过不切
    unaligned = {**long_seg, "qa_flags": ["unaligned_words"]}
    kept_unaligned = subtitle_split.rule_split_segments([unaligned], max_cjk=22, max_en=16)
    assert len(kept_unaligned) == 1

    # 无 words -> 跳过不切
    no_words = {"id": "s1", "start_ms": 0, "end_ms": 15_000, "text": long_text, "words": []}
    kept_no_words = subtitle_split.rule_split_segments([no_words], max_cjk=22, max_en=16)
    assert len(kept_no_words) == 1

    # 短句且不超时 -> 原样返回
    short_text = "这是一句短字幕。"
    short_seg = {
        "id": "s1",
        "start_ms": 0,
        "end_ms": 2000,
        "text": short_text,
        "words": _words_from_chars(short_text, start_ms=0, step_ms=200),
    }
    kept_short = subtitle_split.rule_split_segments([short_seg], max_cjk=22, max_en=16)
    assert len(kept_short) == 1
    assert kept_short[0]["text"] == short_text

    # 混合列表：1 条对齐长段 + 1 条 unaligned_words 长段 -> 对齐长段被切分，unaligned_words 长段原样保留
    unaligned_after = {
        "id": "s2",
        "start_ms": 10_000,
        "end_ms": 10_000 + len(long_text) * 100,
        "text": long_text,
        "words": _words_from_chars(long_text, start_ms=10_000, step_ms=100),
        "qa_flags": ["unaligned_words"],
    }
    mixed = subtitle_split.rule_split_segments([long_seg, unaligned_after], max_cjk=22, max_en=16)
    assert len(mixed) >= 3
    assert mixed[-1]["text"] == long_text
    assert "unaligned_words" in (mixed[-1].get("qa_flags") or [])
    assert "".join(seg["text"] for seg in mixed[:-1]) == long_text
    assert [seg["id"] for seg in mixed] == [f"s{i}" for i in range(1, len(mixed) + 1)]


def test_transcribe_handler_auto_rule_splits_and_rewrites_files(tmp_path: Path, monkeypatch):
    conn = wbdb.open_and_migrate(tmp_path / "wb.db")
    try:
        repo = Repo(conn)
        root = tmp_path / "proj"
        root.mkdir()
        (root / "source.mp4").write_bytes(b"fake-mp4")
        audio = root / transcriber.AUDIO_NAME
        audio.write_bytes(b"fake-wav")
        proj = repo.project_create(title="长句转录测试", source_kind="local", root_dir=str(root))
        repo.asset_upsert(proj["id"], "source", str(root / "source.mp4"), status="ready")

        long_text = (
            "这是一段非常非常长的连续口播字幕，里面包含逗号和停顿，"
            "如果不自动规则切句就会在切片硬烧时糊满半个屏幕。"
        )
        raw_seg = {
            "id": "s1",
            "start_ms": 0,
            "end_ms": len(long_text) * 120,
            "text": long_text,
            "words": _words_from_chars(long_text, start_ms=0, step_ms=120),
        }

        def fake_runner(spec, _on_event, _cancel):
            Path(spec["out_json"]).write_text(
                json.dumps({"language": "zh", "segments": [raw_seg]}, ensure_ascii=False),
                encoding="utf-8",
            )
            Path(spec["out_srt"]).write_text(transcriber.format_srt([raw_seg]), encoding="utf-8")
            return 0

        monkeypatch.setattr(
            transcriber.asr_router,
            "route",
            lambda **_kw: {"engine": "whisper", "model": "small", "reason": "explicit", "note": ""},
        )
        monkeypatch.setattr(
            transcriber.models_mod,
            "resolve_for_use",
            lambda _root, model: {"model": model, "path": str(tmp_path), "file": ""},
        )

        cfg = SimpleNamespace(
            model="small",
            language="zh",
            vad=True,
            word_timestamps=True,
            device="cpu",
            compute_type="int8",
            engine="whisper",
            hotwords=[],
        )
        sub_cfg = SimpleNamespace(split_max_cjk=18, split_max_en=16)

        class _Ctx:
            def check_cancel(self):
                pass

            def should_cancel(self):
                return False

            def progress(self, *_a, **_kw):
                pass

            def log(self, *_a, **_kw):
                pass

        handler = transcriber.make_transcribe_handler(
            repo=repo,
            models_root=tmp_path,
            cfg=cfg,
            subtitle_cfg=sub_cfg,
            runner=fake_runner,
        )
        out = handler(_Ctx(), {"project_id": proj["id"]})
        assert out["segments"] >= 2

        disk_json = json.loads((root / transcriber.TRANSCRIPT_JSON).read_text(encoding="utf-8"))
        assert disk_json["language"] == "zh"
        assert len(disk_json["segments"]) == out["segments"]

        disk_srt = (root / transcriber.TRANSCRIPT_SRT).read_text(encoding="utf-8")
        assert "\n2\n" in disk_srt

        row = repo.transcript_get(proj["id"])
        assert row is not None and len(row["segments"]) == out["segments"]
    finally:
        conn.close()
