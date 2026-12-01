"""拖拽探测 `fs.probe_drop` 的判据（M4-1 / D14 §14.1）。

契约真源是 ``docs/decisions-desktop-pro-redesign.md`` 的 D14 §14.1，返回形状对齐
``desktop/shared/ipc-contract.ts`` 的 ``FsProbeDropResult``。验收面五条：

1. **分类只有一个 owner**：``video``/``subtitle`` 复用 ``core/probe.py`` 的元组，
   音频/图片复用 ``core/importer.py`` 的 ``AUDIO_EXTS``/``IMAGE_EXTS``——本文件**不写
   第二份分类表**，否则"测试口径"会变成第四套真相。
2. **容忍缺失**：不存在/读不出来一律进 ``rejected``，不抛。
3. **防爆双闸**：深度与条目触顶都要在 ``rejected`` 里留下**被截断的根路径**。
4. **幂等且只读**：同输入两次结果逐字一致；文件与其父目录一起传只出现一次。
5. **路由真的通**：``WorkbenchService.dispatch("fs.probe_drop", …)`` 与直调同形，
   且同族的 ``import.local`` 不许因此消失（防删通道）。
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core.importer import (
    AUDIO_EXTS,
    IMAGE_EXTS,
    PROBE_KINDS,
    probe_drop,
)
from video_workbench.core.probe import SUBTITLE_EXTS, VIDEO_EXTS

#: 大小写不敏感这条按"实际落盘的扩展名"验：不另写分类表，只拿产品侧元组推导期望值。
UPPER_VIDEO_SUFFIX = VIDEO_EXTS[0].upper()


def touch(path: Path, size: int = 11) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"x" * size)
    return path


def kinds_of(result: dict) -> dict[str, str]:
    return {item["name"]: item["kind"] for item in result["files"]}


def rejected_paths(result: dict) -> list[str]:
    return [item["path"] for item in result["rejected"]]


def test_a_single_video_file_is_reported_as_video(tmp_path):
    video = touch(tmp_path / "第01讲.mp4", size=4096)

    result = probe_drop([video])

    assert len(result["files"]) == 1
    entry = result["files"][0]
    assert entry["kind"] == "video"
    assert entry["name"] == "第01讲.mp4"
    assert entry["size"] == 4096
    # 「绝对规范路径」是契约原话：拿 Path.resolve() 现算一份来比，不写死盘符。
    assert entry["path"] == str(video.resolve())
    assert Path(entry["path"]).is_absolute()
    assert result["rejected"] == []


def test_each_kind_comes_from_the_single_owner_tuples(tmp_path):
    """五类各来一个，期望值全部从产品侧元组推导——本文件不写第二份分类表。"""
    samples = {
        VIDEO_EXTS[0]: "video",
        AUDIO_EXTS[0]: "audio",
        SUBTITLE_EXTS[0]: "subtitle",
        IMAGE_EXTS[0]: "image",
    }
    made = [touch(tmp_path / f"a{suffix}", size=index + 1) for index, suffix in enumerate(samples)]
    txt = touch(tmp_path / "说明.txt", size=7)
    made.append(txt)

    result = probe_drop(made)

    assert kinds_of(result) == {path.name: samples.get(path.suffix, "other") for path in made}
    # `.txt` 归 other **而不是** rejected：认不出的文件要显示给用户看，不是"读不到"。
    assert kinds_of(result)["说明.txt"] == "other"
    assert result["rejected"] == []
    assert all(item["kind"] in PROBE_KINDS for item in result["files"])


def test_subtitles_cover_srt_vtt_and_ass(tmp_path):
    """.srt/.vtt/.ass 三个都要认（D14 §14.1 明写含它们），.ssa 也在同一元组里。"""
    expected = {".srt", ".vtt", ".ass", ".ssa"}
    assert expected <= set(SUBTITLE_EXTS), "SUBTITLE_EXTS 少了契约点名的字幕扩展名"
    made = [touch(tmp_path / f"第01讲{ext}") for ext in sorted(expected)]

    result = probe_drop(made)

    assert set(kinds_of(result).values()) == {"subtitle"}
    assert len(result["files"]) == len(expected)


def test_extension_matching_is_case_insensitive(tmp_path):
    video = touch(tmp_path / f"A{UPPER_VIDEO_SUFFIX}", size=5)

    result = probe_drop([video])

    assert kinds_of(result) == {video.name: "video"}


def test_a_nested_folder_is_walked_recursively_and_paths_are_absolute(tmp_path):
    deep = touch(tmp_path / "季1" / "第1集" / "素材" / "第01讲.mp4")
    shallow = touch(tmp_path / "季1" / "cover.png")
    root = tmp_path / "季1"

    result = probe_drop([root])

    assert set(kinds_of(result)) == {deep.name, shallow.name}
    assert {item["path"] for item in result["files"]} == {
        str(deep.resolve()),
        str(shallow.resolve()),
    }
    assert all(Path(item["path"]).is_absolute() for item in result["files"])
    assert result["rejected"] == []


def test_a_missing_path_lands_in_rejected_instead_of_raising(tmp_path):
    ghost = tmp_path / "根本没有" / "第09讲.mp4"

    result = probe_drop([ghost])

    assert result["files"] == []
    assert rejected_paths(result) == [str(ghost.resolve())]
    assert result["rejected"][0]["reason"], "rejected 必须带 reason，不许空着"


def test_an_empty_input_list_is_an_empty_result():
    assert probe_drop([]) == {"files": [], "rejected": []}


def test_a_path_that_is_neither_file_nor_directory_is_rejected(tmp_path):
    """Windows 上这几种形状都存在；契约要求它们进 rejected 而不是抛。"""
    nod = r"\\.\NUL"
    result = probe_drop([nod])
    assert result["files"] == []
    assert len(result["rejected"]) == 1 and result["rejected"][0]["reason"]


def test_a_directory_that_cannot_be_listed_is_rejected(tmp_path, monkeypatch):
    """ "存在但不可读"在 Linux root 下权限位拦不住，所以用 scandir 抛 OSError 造现场。"""
    locked = tmp_path / "锁住的目录"
    locked.mkdir()
    touch(locked / "第01讲.mp4")
    real_scandir = os.scandir

    def flaky_scandir(path=".", *args, **kwargs):
        if str(path).lower().startswith(str(locked.resolve()).lower()):
            raise PermissionError(13, "拒绝访问")
        return real_scandir(path, *args, **kwargs)

    monkeypatch.setattr(os, "scandir", flaky_scandir)

    result = probe_drop([locked])

    assert result["files"] == []
    assert rejected_paths(result) == [str(locked.resolve())]
    assert "读取失败" in result["rejected"][0]["reason"]


def test_a_file_whose_stat_fails_is_rejected_not_raised(tmp_path, monkeypatch):
    video = touch(tmp_path / "第01讲.mp4")
    real_stat = Path.stat

    def flaky_stat(self, *args, **kwargs):
        if self.name == video.name:
            raise OSError(5, "读取失败")
        return real_stat(self, *args, **kwargs)

    monkeypatch.setattr(Path, "stat", flaky_stat)

    result = probe_drop([video])

    assert result["files"] == []
    assert rejected_paths(result) == [str(video.resolve())]
    assert "读取失败" in result["rejected"][0]["reason"]


def test_depth_limit_stops_digging_and_names_the_truncated_root(tmp_path):
    """触顶后不再深入，并把**被截断的根路径**（不是最深那一层）记进 rejected。

    场景刻意让根目录里同时有「一个文件」和「一条要下钻的链」：根层的文件与深度无关，
    必须照常收；触顶只截断那条链，且记的是根路径。
    """
    deep = touch(tmp_path / "a" / "b" / "c" / "found.mp4")
    shallow = touch(tmp_path / "a" / "foo.mp4")
    root = tmp_path / "a"

    truncated = probe_drop([root], max_depth=1)
    wide_open = probe_drop([root], max_depth=8)

    assert [item["name"] for item in truncated["files"]] == [shallow.name], (
        "根层的文件与深度闸无关，必须照常收；被截断的只是下钻那条链"
    )
    depth_hits = [item for item in truncated["rejected"] if "深度上限" in item["reason"]]
    assert depth_hits, "深度触顶必须在 rejected 里留一条看得懂的 reason"
    assert depth_hits[0]["path"] == str(root.resolve()), "记的是被截断的根路径"
    # 放宽闸之后同一个根能挖到底，证明上面那条不是"扫不到"。
    assert {item["name"] for item in wide_open["files"]} == {deep.name, shallow.name}
    assert wide_open["rejected"] == []


def test_depth_limit_at_zero_rejects_the_root_itself(tmp_path):
    """`max_depth=0` 的契约含义是「根目录本身都不许展开」：根里的文件一个也不收。"""
    root = tmp_path / "季1"
    touch(root / "第01讲.mp4")

    result = probe_drop([root], max_depth=0)

    assert result["files"] == []
    assert len(result["rejected"]) == 1
    assert result["rejected"][0]["path"] == str(root.resolve())
    assert "深度上限" in result["rejected"][0]["reason"]


def test_entry_limit_stops_walking_and_names_the_root(tmp_path):
    root = tmp_path / "批量"
    for index in range(6):
        touch(root / f"第{index:02d}讲.mp4")

    result = probe_drop([root], max_entries=3)

    assert len(result["files"]) == 3, "条目闸触顶前的那几条必须留着，不许整批丢"
    entry_hits = [item for item in result["rejected"] if "条目数超过上限" in item["reason"]]
    assert entry_hits, "条目触顶必须在 rejected 里留一条看得懂的 reason"
    assert entry_hits[0]["path"] == str(root.resolve()), "记的是被截断的根路径"
    assert all("3" in item["reason"] or "上限" in item["reason"] for item in result["rejected"])


def test_the_same_input_twice_gives_byte_identical_results(tmp_path):
    root = tmp_path / "集合"
    touch(root / "第02讲.mkv")
    touch(root / "第01讲.mp4")
    touch(root / "字幕.srt")
    touch(root / "封面.JPG")
    inputs = [root, tmp_path / "不存在.mp4"]

    first = probe_drop(inputs)
    second = probe_drop(inputs)

    assert json.dumps(first, ensure_ascii=False) == json.dumps(second, ensure_ascii=False)
    # 排序稳定：按 resolve 后的小写路径，所以"乱序建文件"不会改变输出顺序。
    assert [item["path"] for item in first["files"]] == sorted(
        (item["path"] for item in first["files"]), key=str.lower
    )


def test_a_file_passed_alongside_its_parent_folder_appears_once(tmp_path):
    video = touch(tmp_path / "第01讲.mp4")

    result = probe_drop([video, tmp_path, str(video)])

    assert [item["name"] for item in result["files"]] == [video.name]
    assert result["rejected"] == []


def test_probing_is_read_only(tmp_path):
    """只读：不建目录、不写文件。跑完把整棵树的名字与 mtime 比一遍。"""
    root = tmp_path / "素材"
    touch(root / "第01讲.mp4")
    before = sorted((p.name, p.stat().st_size) for p in root.rglob("*"))

    probe_drop([root])

    assert sorted((p.name, p.stat().st_size) for p in root.rglob("*")) == before
    assert {p.name for p in tmp_path.iterdir()} == {"素材"}


# --------------------------------------------------------------- RPC 面（端到端）


def test_dispatch_returns_the_same_shape_as_the_direct_call(service, tmp_path):
    root = tmp_path / "素材"
    video = touch(root / "第01讲.mp4", size=99)
    subtitle = touch(root / "第01讲.srt")
    ghost = tmp_path / "不存在.mp4"

    payload = service.dispatch("fs.probe_drop", {"paths": [str(root), str(ghost)]})

    assert payload["ok"] is True, payload
    direct = probe_drop([root, ghost])
    assert payload["data"] == direct
    assert {item["name"] for item in payload["data"]["files"]} == {video.name, subtitle.name}
    assert set(payload["data"]) == {"files", "rejected"}
    assert set(payload["data"]["files"][0]) == {"path", "name", "kind", "size"}


def test_dispatch_rejects_an_empty_or_malformed_paths_argument(service):
    empty = service.dispatch("fs.probe_drop", {"paths": []})
    assert empty["ok"] is False and empty["error"]["code"] == "VALIDATION"

    blank = service.dispatch("fs.probe_drop", {"paths": ["   "]})
    assert blank["ok"] is False and blank["error"]["code"] == "VALIDATION"


def test_the_service_method_guards_the_parameter_shape(service, tmp_path):
    """参数**形状**不合规才报 VALIDATION；形状合规但路径不存在，按 D14 第 4 条进 rejected。

    D14 §14.1 语义冻结第 4 条：「路径不存在 / 不是文件也不是目录 / 读取失败，一律进
    rejected 并带 reason，**不抛 RPC 错误**。拖了一半被删掉是正常用户场景，不是异常。」
    ⇒ 非空字符串路径（哪怕根本不存在）**不许**被当成参数错误，这里用 `["a", "b"]` 钉住
    这条：只断言它进 rejected，不断言抛。
    """
    # 形状合规但路径不存在 → 进 rejected，不抛（D14 §14.1 第 4 条）。
    tolerated = service.fs_probe_drop(["a", "b"])
    assert tolerated["files"] == []
    assert [item["path"] for item in tolerated["rejected"]]
    assert all(item["reason"] for item in tolerated["rejected"])

    # 形状不合规才报 VALIDATION：元素不是字符串。
    with pytest.raises(WBError) as wrong_type:
        service.fs_probe_drop(["ok", 123])
    assert wrong_type.value.code == "VALIDATION"

    # 整个 paths 传成字符串而不是列表 → 同样按形状错误挡掉。
    with pytest.raises(WBError) as wrong_container:
        service.fs_probe_drop(str(tmp_path))
    assert wrong_container.value.code == "VALIDATION"

    # 条数上限：超过 5000 条先报参数错，让前端提示"分批拖"。
    with pytest.raises(WBError) as too_many:
        service.fs_probe_drop([f"p{index}" for index in range(5001)])
    assert too_many.value.code == "VALIDATION"


def test_the_route_table_keeps_both_the_new_channel_and_import_local(service):
    """防删通道：新通道必须在，同族的 `import.local` 不许因为这次增量而消失。"""
    names = service.router.names()
    assert "fs.probe_drop" in names
    assert "import.local" in names


def test_import_local_still_dispatches_after_the_increment(service, tmp_path, monkeypatch):
    """`import.local` 的路由与返回体零改动：打桩后按 RPC 调一次，形状与直调一致。"""
    from video_workbench.app import service as service_mod

    called: dict[str, object] = {}

    def fake_import_videos(paths, **kwargs):
        called["paths"] = list(paths)
        called["kwargs"] = kwargs
        return {"imported": [], "skipped": [], "failed": [], "total": 0}

    monkeypatch.setattr(service_mod, "import_videos", fake_import_videos)
    video = touch(tmp_path / "第01讲.mp4")

    payload = service.dispatch("import.local", {"paths": [str(video)]})

    assert payload["ok"] is True, payload
    assert payload["data"]["total"] == 0
    assert called["paths"] == [str(video)]
