"""D4 知识出口：笔记包导出（frames / note_export / summary.export）的判据。

三类事分开钉：
1. 纯函数：时间线形状、首尾保帧、frontmatter、回链、zip arcname；
2. 抽帧：导出截图宽度 / quality / 文件名稳定，单帧失败只降级不毁整次；
3. 服务：单集文件夹包、无源视频降级、合集 MOC、归属校验。
"""

from __future__ import annotations

import json
import zipfile
from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core import frames as frames_core
from video_workbench.core import note_export


class RecordingFFmpeg:
    """只记入参并写一个假 JPEG，足以验证文件名、宽度、quality 传值。"""

    available = True

    def __init__(self, fail_at: tuple[int, ...] = ()) -> None:
        self.calls: list[dict] = []
        self.fail_at = set(fail_at)

    def thumbnail(self, src, dest, *, at=1.0, width=480, quality=4):
        self.calls.append({"at": at, "width": width, "quality": quality})
        if int(at) in self.fail_at:
            raise RuntimeError("这一帧抽不出来")
        target = Path(dest)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"\xff\xd8fakejpeg\xff\xd9")
        return target


def make_project(service, tmp_path: Path, *, package: str = "p1", **extra):
    root = tmp_path / package
    root.mkdir(parents=True, exist_ok=True)
    fields = {
        "title": extra.pop("title", "测试视频"),
        "root_dir": str(root),
        "source_kind": "local",
        "bvid": extra.pop("bvid", ""),
        "up_name": extra.pop("up_name", "测试UP"),
        "collection_title": extra.pop("collection_title", ""),
    }
    fields.update(extra)
    return service.repo.project_create(**fields)


def make_summary(service, project_id: str, content: dict | None = None):
    payload = content or {
        "one_line": "一句话总结",
        "summary_md": "正文内容",
        "key_points": ["要点一", "要点二"],
        "timeline": [
            {"t": "00:05", "text": "开场"},
            {"t": "00:30", "text": "中段"},
            {"t": "02:00", "text": "结尾"},
        ],
        "caution": "",
        "comment_short": "",
    }
    return service.repo.summary_insert(
        project_id,
        content=payload,
        content_md=str(payload.get("summary_md") or ""),
        role="wengao",
        model="test-model",
    )


# ------------------------------------------------------------------ 纯函数


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("00:05", 5),
        ("01:02:03", 3723),
        ("[00:30]", 30),
        ("90", 90),
        ("90s", 90),
        (12.9, 12),
        ("坏值", None),
        (None, None),
    ],
)
def test_parse_timecode_accepts_the_historical_shapes(raw, expected):
    assert note_export.parse_timecode(raw) == expected


def test_normalize_timeline_handles_dict_list_and_string_shapes():
    nodes = note_export.normalize_timeline(
        [
            {"t": "00:05", "text": "开场"},
            {"time": "1:02:03", "title": "结尾"},
            ["00:30", "中段"],
            "00:45 单字符串",
            {"weird": "没有时间也没有正文"},
        ]
    )
    assert [(n.index, n.seconds, n.text) for n in nodes] == [
        (0, 5, "开场"),
        (1, 3723, "结尾"),
        (2, 30, "中段"),
        (3, 45, "单字符串"),
    ]


def test_select_export_timestamps_keeps_first_and_last_and_thins_the_middle():
    nodes = [
        note_export.TimelineNode(i, i * 10, note_export.format_timecode(i * 10), f"n{i}")
        for i in range(20)
    ]
    picked = note_export.select_export_timestamps(nodes, 6)
    assert len(picked) == 6
    assert picked[0].seconds == 0
    assert picked[-1].seconds == 190
    assert len({node.seconds for node in picked}) == 6
    assert [node.seconds for node in picked] == sorted(node.seconds for node in picked)


def test_select_export_timestamps_uses_time_span_not_array_index():
    """前 5 分钟密集、后半段稀疏时，不能把 20:00 和 60:00 的节点挤掉。"""
    nodes = [
        note_export.TimelineNode(i, i * 10, note_export.format_timecode(i * 10), f"dense{i}")
        for i in range(18)
    ]
    nodes += [
        note_export.TimelineNode(18, 20 * 60, "20:00", "中段稀疏"),
        note_export.TimelineNode(19, 60 * 60, "1:00:00", "结尾稀疏"),
    ]

    picked = note_export.select_export_timestamps(nodes, 6)
    seconds = [node.seconds for node in picked]

    assert len(picked) == 6
    assert seconds[0] == 0
    assert seconds[-1] == 60 * 60
    assert 20 * 60 in seconds
    assert len(set(seconds)) == 6
    assert seconds == sorted(seconds)


def test_select_export_timestamps_sorts_and_dedupes_by_seconds():
    nodes = [
        note_export.TimelineNode(0, 30, "00:30", "后出现"),
        note_export.TimelineNode(1, 5, "00:05", "先出现"),
        note_export.TimelineNode(2, 30, "00:30", "重复秒"),
        note_export.TimelineNode(3, 60, "01:00", "最后"),
    ]

    picked = note_export.select_export_timestamps(nodes, 4)

    assert [(node.seconds, node.text) for node in picked] == [
        (5, "先出现"),
        (30, "后出现"),
        (60, "最后"),
    ]


def test_frontmatter_has_the_fixed_ten_keys_and_escapes_quotes():
    text = note_export.build_frontmatter(
        {
            "title": '他说："好"',
            "source_url": "https://example.com/a?b=1&c=2",
            "tags": ["video-summary", "bilibili"],
        }
    )
    assert text.startswith("---\n") and text.endswith("---\n")
    keys = [line.split(":", 1)[0] for line in text.strip().splitlines()[1:-1]]
    assert keys == list(note_export.FRONTMATTER_KEYS)
    assert 'title: "他说：\\"好\\""' in text


def test_timecode_url_for_bilibili_and_youtube():
    bili = {"bvid": "BV1xx411c7mD", "page_no": 2}
    assert (
        note_export.timecode_url(bili, 92) == "https://www.bilibili.com/video/BV1xx411c7mD?t=92&p=2"
    )
    youtube = {"source_url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"}
    assert note_export.timecode_url(youtube, 92) == "https://youtu.be/dQw4w9WgXcQ?t=92"
    assert (
        note_export.timecode_url(
            {"source_url": "https://www.youtube.com/live/dQw4w9WgXcQ?feature=share"}, 92
        )
        == "https://youtu.be/dQw4w9WgXcQ?t=92"
    )
    assert (
        note_export.timecode_url(
            {"source_url": "https://www.youtube.com/watch?list=PL123456&v=dQw4w9WgXcQ"}, 92
        )
        == "https://youtu.be/dQw4w9WgXcQ?t=92"
    )
    assert note_export.timecode_url({"source_kind": "local"}, 92) == ""


def test_write_note_package_folder_and_zip_use_posix_arcnames(tmp_path: Path):
    asset = tmp_path / "frame_001_00m05s.jpg"
    asset.write_bytes(b"jpg")
    markdown = "# 标题\n\n![](assets/frame_001_00m05s.jpg)\n"

    folder = note_export.write_note_package(
        base_dir=tmp_path / "out",
        title="我的:笔记",
        markdown=markdown,
        assets=[asset],
        format="folder",
    )
    folder_path = Path(folder["path"])
    assert folder_path.is_dir()
    assert (folder_path / "我的笔记.md").is_file()
    assert (folder_path / "assets" / asset.name).is_file()
    assert folder["bytes"] == (
        (folder_path / "我的笔记.md").stat().st_size
        + (folder_path / "assets" / asset.name).stat().st_size
    )

    archive = note_export.write_note_package(
        base_dir=tmp_path / "out",
        title="我的:笔记",
        markdown=markdown,
        assets=[asset],
        format="zip",
    )
    with zipfile.ZipFile(archive["path"]) as zf:
        names = zf.namelist()
    assert all("\\" not in name for name in names), names
    assert "我的笔记/我的笔记.md" in names
    assert "我的笔记/assets/frame_001_00m05s.jpg" in names


def test_write_note_package_zip_temp_names_are_unique_per_call(monkeypatch, tmp_path: Path):
    tokens: list[str] = []

    def fake_token_hex(_size: int) -> str:
        token = f"token{len(tokens)}"
        tokens.append(token)
        return token

    monkeypatch.setattr(note_export.secrets, "token_hex", fake_token_hex)
    markdown = "# 标题\n"

    first = note_export.write_note_package(
        base_dir=tmp_path / "out", title="并发同名", markdown=markdown, format="zip"
    )
    second = note_export.write_note_package(
        base_dir=tmp_path / "out", title="并发同名", markdown=markdown, format="zip"
    )

    assert len(tokens) == 2
    assert len(set(tokens)) == 2
    assert first["path"] != second["path"]
    assert not list((tmp_path / "out").glob(".*tmp.zip"))


# ------------------------------------------------------------------ 抽帧


def test_extract_at_timestamps_uses_export_width_and_quality(tmp_path: Path):
    source = tmp_path / "source.mp4"
    source.write_bytes(b"fake")
    fake = RecordingFFmpeg()
    result = frames_core.extract_at_timestamps(fake, source, [5, 30, 120], tmp_path / "assets")
    assert [item["filename"] for item in result["frames"]] == [
        "frame_001_00m05s.jpg",
        "frame_002_00m30s.jpg",
        "frame_003_02m00s.jpg",
    ]
    assert fake.calls[0]["width"] == frames_core.EXPORT_FRAME_WIDTH == 1280
    assert fake.calls[0]["quality"] == frames_core.quality_to_qv(frames_core.EXPORT_FRAME_QUALITY)
    assert all(Path(item["path"]).is_file() for item in result["frames"])


def test_extract_at_timestamps_failure_only_drops_that_frame(tmp_path: Path):
    source = tmp_path / "source.mp4"
    source.write_bytes(b"fake")
    result = frames_core.extract_at_timestamps(
        RecordingFFmpeg(fail_at=(30,)), source, [5, 30, 120], tmp_path / "assets"
    )
    assert [item["filename"] for item in result["frames"]] == [
        "frame_001_00m05s.jpg",
        "frame_003_02m00s.jpg",
    ]
    assert any("00:30" in note for note in result["notes"])


# ------------------------------------------------------------------ 服务层


def test_summary_export_writes_a_folder_package(service, tmp_path: Path):
    project = make_project(service, tmp_path)
    summary = make_summary(service, project["id"])

    result = service.summary_export(project_id=project["id"], include_frames=False, format="folder")

    package = Path(result["path"])
    assert package.is_dir()
    markdown = Path(result["markdown_path"]).read_text(encoding="utf-8")
    assert result["summary_id"] == summary["id"]
    assert result["scope"] == "project"
    assert result["frames"] == 0
    assert result["frames_count"] == 0
    assert result["degraded"] is False
    assert "## 时间线" in markdown
    assert "00:05" in markdown
    assert "## 要点" in markdown
    assert "总结版本 v1" in markdown


def test_summary_export_attaches_frames_from_local_source(service, tmp_path: Path):
    project = make_project(service, tmp_path)
    make_summary(service, project["id"])
    source = tmp_path / "p1" / "source.mp4"
    source.write_bytes(b"fake source")
    service.repo.asset_upsert(project["id"], "source", str(source), duration_ms=180_000)
    service._ffmpeg = RecordingFFmpeg()

    result = service.summary_export(
        project_id=project["id"], include_frames=True, max_frames=2, format="folder"
    )

    assert result["frames"] == 2
    assert result["frames_count"] == 2
    assert result["degraded"] is False
    markdown = Path(result["markdown_path"]).read_text(encoding="utf-8")
    assert "frame_001_00m05s.jpg" in markdown
    assert "frame_002_02m00s.jpg" in markdown
    assets = sorted(path.name for path in (Path(result["path"]) / "assets").iterdir())
    assert assets == ["frame_001_00m05s.jpg", "frame_002_02m00s.jpg"]


def test_summary_export_rpc_allows_max_frames_above_the_old_16_ceiling(service, tmp_path: Path):
    project = make_project(service, tmp_path)
    make_summary(
        service,
        project["id"],
        content={
            "one_line": "长视频",
            "timeline": [{"t": i * 10, "text": f"节点 {i}"} for i in range(25)],
        },
    )
    source = tmp_path / "p1" / "source.mp4"
    source.write_bytes(b"fake source")
    service.repo.asset_upsert(project["id"], "source", str(source), duration_ms=300_000)
    service._ffmpeg = RecordingFFmpeg()

    out = service.dispatch(
        "summary.export",
        {
            "project_id": project["id"],
            "include_frames": True,
            "max_frames": 20,
            "format": "folder",
        },
    )

    assert out["ok"] is True
    assert out["data"]["frames_count"] == 20


@pytest.mark.parametrize("bad_value", [0, 65])
def test_summary_export_rpc_rejects_max_frames_out_of_range(service, bad_value):
    out = service.dispatch("summary.export", {"max_frames": bad_value})
    assert out["ok"] is False
    assert out["error"]["code"] == "VALIDATION"


def test_summary_export_uses_videoshot_cache_without_duplicate_notes(service, tmp_path: Path):
    bvid = "BV1cache123"
    project = make_project(service, tmp_path, bvid=bvid, source_kind="bilibili")
    make_summary(
        service,
        project["id"],
        content={
            "one_line": "离线缓存",
            "timeline": [
                {"t": 5, "text": "5 秒"},
                {"t": 30, "text": "30 秒"},
                {"t": 120, "text": "2 分钟"},
                {"t": 300, "text": "5 分钟"},
            ],
        },
    )
    cache_dir = Path(service.cfg.cache_root) / "frames" / bvid
    cache_dir.mkdir(parents=True, exist_ok=True)
    (cache_dir / "meta.json").write_text(
        json.dumps(
            {
                "image": ["https://i0.hdslb.com/bfs/sprite.jpg"],
                "index": [5, 30, 60, 600],
                "img_x_len": 1,
                "img_y_len": 1,
                "img_x_size": 480,
                "img_y_size": 270,
                "max_frames": 4,
                "quality": 85,
            }
        ),
        encoding="utf-8",
    )
    for cell in range(4):
        (cache_dir / f"{cell}.jpg").write_bytes(b"\xff\xd8cache\xff\xd9")

    result = service.summary_export(
        project_id=project["id"], include_frames=True, max_frames=4, format="folder"
    )

    assert result["note_code"] == "summary.export.note.cache"
    assert result["frames_count"] > 0
    assert len(result["notes"]) == len(set(result["notes"]))


def test_summary_export_degrades_to_text_without_a_source(service, tmp_path: Path):
    project = make_project(service, tmp_path)
    make_summary(service, project["id"])

    result = service.summary_export(
        project_id=project["id"], include_frames=True, max_frames=4, format="folder"
    )

    assert result["frames"] == 0
    assert result["frames_count"] == 0
    assert result["degraded"] is True
    assert result["note_code"] == "summary.export.note.noSource"
    markdown = Path(result["markdown_path"]).read_text(encoding="utf-8")
    assert "![" not in markdown


def test_summary_export_rejects_a_summary_from_another_project(service, tmp_path: Path):
    p1 = make_project(service, tmp_path, package="p1")
    p2 = make_project(service, tmp_path, package="p2")
    other = make_summary(service, p2["id"])

    with pytest.raises(WBError) as caught:
        service.summary_export(project_id=p1["id"], summary_id=other["id"])
    assert caught.value.code == "VALIDATION"
    assert caught.value.msg_code == "err.SUMMARY_EXPORT_TARGET"


def test_collection_index_escapes_brackets_and_newlines_in_link_text():
    markdown = note_export.build_collection_markdown(
        collection={"title": "合集"},
        row={"content": {}, "version": 1},
        children=[
            {
                "title": "[第一集]\n标题",
                "one_line": "看[这里]",
                "url": "https://www.bilibili.com/video/BV1aa",
            }
        ],
    )

    assert "1. [第一集 标题：看 这里](https://www.bilibili.com/video/BV1aa)" in markdown


def test_summary_export_writes_collection_moc(service, tmp_path: Path):
    p1 = make_project(
        service, tmp_path, package="ep1", title="第一集", bvid="BV1aa", collection_title="合集A"
    )
    p2 = make_project(
        service, tmp_path, package="ep2", title="第二集", bvid="BV1bb", collection_title="合集A"
    )
    make_summary(service, p1["id"], content={"one_line": "第一集一句话", "timeline": []})
    make_summary(service, p2["id"], content={"one_line": "第二集一句话", "timeline": []})
    record = service.repo.collection_upsert(title="合集A", root_dir=str(tmp_path), up_name="测试UP")
    service.repo.collection_summary_insert(
        str(record["id"]),
        content={
            "theme": "合集主题",
            "conclusions": ["结论一"],
            "watch_order": [{"title": "第一集", "reason": "先看"}],
            "overlap": [{"kind": "缺口", "text": "没有第三集"}],
        },
        content_md="",
        role="wengao",
        model="test-model",
    )

    result = service.summary_export(collection_id="合集A", format="folder")

    markdown = Path(result["markdown_path"]).read_text(encoding="utf-8")
    assert result["target"] == "collection"
    assert result["scope"] == "collection"
    assert result["frames_count"] == 0
    assert result["degraded"] is False
    assert result["items"] == 2
    assert 'platform: "collection"' in markdown
    assert "## 分集索引" in markdown
    assert "https://www.bilibili.com/video/BV1aa" in markdown
    assert "第一集一句话" in markdown
    assert "## 推荐观看顺序" in markdown
    assert "没有第三集" in markdown
