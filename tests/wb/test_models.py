"""模型注册表、状态、下载与卸载（P2-01 的依赖面）。

**Batch 2 起下载腿换了，但这套用例要守的契约没换。** 上一版走
``huggingface_hub.snapshot_download`` 拉整个仓库快照，用例靠打桩那个函数来测
取消 / 进度 / 残留；这一版每个模型都是**一个 GGUF 单文件**，走
``infra/http_download.download_file``（多源回退 + Range 续传 + 强制 SHA256）。
所以打桩点从 ``_snapshot_download`` 换成 ``http_download.download_file``，
目录形状从 ``faster-whisper/<name>/model.bin`` 换成
``crispasr/<name>/<filename>``。

**仍然全离线。** 真下载在验收脚本里跑一次，这里一条都不联网。
"""

from __future__ import annotations

import threading
import time
from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.infra import models as m


def fake_files(root: Path, name: str, *, full: bool = True, companions: bool = True) -> Path:
    """按**新版**形状造一个「已下载」的模型目录。

    主文件写到登记的 ``size_bytes``，伴生组件也一并补齐——因为
    ``is_downloaded`` 的判据是「主模型 + 全部伴生都齐」，只造主模型会永远读成
    未下载（那正是这一版要守的第一条不变量）。
    """
    found = m.spec(name)
    path = m.model_dir(root, found.name)
    path.mkdir(parents=True, exist_ok=True)
    target = path / found.filename
    target.write_bytes(b"0" * (found.size_bytes if full else 1024))
    if companions:
        for cid in found.companions:
            comp = m.spec(cid)
            comp_dir = m.model_dir(root, cid)
            comp_dir.mkdir(parents=True, exist_ok=True)
            (comp_dir / comp.filename).write_bytes(b"0" * comp.size_bytes)
    return path


def test_spec_known_and_alias():
    assert m.spec("large-v3-turbo").repo == "ggerganov/whisper.cpp"
    assert m.spec("turbo").name == "large-v3-turbo"
    # 旧六档全部折到新的两档：tiny 归 base（同量级、base 更准），其余归 turbo。
    assert m.spec("LARGE").name == "large-v3-turbo"
    assert m.spec("tiny").name == "base"
    with pytest.raises(WBError) as info:
        m.spec("gpt-4")
    assert info.value.code == "UNSUPPORTED"


def test_is_downloaded_requires_the_file_the_size_and_the_companions(tmp_path: Path):
    assert m.is_downloaded(tmp_path, "tiny") is False
    path = fake_files(tmp_path, "tiny")
    assert m.is_downloaded(tmp_path, "tiny") is True

    # 半截文件（下到一半被打断）不能算已下载——这是最容易骗过用户的状态
    (path / m.spec("tiny").filename).write_bytes(b"0" * 1024)
    assert m.is_downloaded(tmp_path, "tiny") is False

    # 主文件恢复、但伴生（Silero VAD）缺失：仍然不算已下载，否则转录崩在推理里。
    fake_files(tmp_path, "tiny")
    vad = m.model_file_path(tmp_path, "silero-vad")
    vad.unlink()
    assert m.is_downloaded(tmp_path, "tiny") is False, "缺伴生组件不算完整"


def test_status_and_list(tmp_path: Path):
    fake_files(tmp_path, "base")
    rows = m.list_status(tmp_path)
    assert len(rows) == len(m.SPECS)
    base = next(r for r in rows if r["name"] == "base")
    assert base["downloaded"] is True and base["bytes_on_disk"] > 0
    assert base["filename"] == "ggml-base.bin"
    assert base["file"].endswith("ggml-base.bin")
    turbo = next(r for r in rows if r["name"] == "large-v3-turbo")
    assert turbo["downloaded"] is False
    # 574 MB 走 _label 是 "548 MB"，不是 GB——量纲跟着真值走。
    assert turbo["approx_label"].endswith("MB")


def test_remove_reports_freed(tmp_path: Path):
    fake_files(tmp_path, "tiny")
    out = m.remove(tmp_path, "tiny")
    assert out["removed"] is True and out["bytes_freed"] > 0
    # 伴生跟着走（base 不在盘上，没人还用 VAD）。
    assert out["removed_companions"] == ["silero-vad"]
    # 模型目录收掉，但 crispasr/ 这个新版落点根目录**留着**。
    assert not m.model_dir(tmp_path, "tiny").exists()
    assert (tmp_path / "crispasr").is_dir(), "crispasr 根目录不许被一起收掉"
    again = m.remove(tmp_path, "tiny")
    assert again["removed"] is False


def test_download_can_be_canceled(tmp_path: Path, monkeypatch):
    release = threading.Event()

    def never_finishes(urls, dest, **kwargs):  # 卡住不产出
        release.wait(2.0)
        raise WBError("CANCELED", "已取消")

    monkeypatch.setattr(m.http_download, "download_file", never_finishes)
    flag = {"cancel": False}

    def cancel() -> bool:
        return flag["cancel"]

    def progress(ratio, text):
        flag["cancel"] = True  # 第一次回调就叫停

    with pytest.raises(WBError) as info:
        m.download(tmp_path, "tiny", progress=progress, cancel=cancel, poll_seconds=0.05)
    # 取消必须原样透出去，不许被包装成 NETWORK。
    assert info.value.code == "CANCELED"
    release.set()


def test_download_writes_and_reports(tmp_path: Path, monkeypatch):
    # 桩必须按调用方给的 min_bytes 造够字节：_files_ok 的判据是「不低于登记值的
    # 95%」，写死 1 KB 会让主模型与伴生都判成没下完，于是这条用例变成在测失败路径。
    def writes_enough(urls, dest, *, min_bytes=0, **kwargs):
        target = Path(dest)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"0" * max(1024, int(min_bytes)))

        class _Result:
            bytes = max(1024, int(min_bytes))
            url = urls[0]
            resumed = False
            sources_tried = 1
            attempts: list[str] = []

        return _Result()

    monkeypatch.setattr(m.http_download, "download_file", writes_enough)
    seen: list[float] = []
    out = m.download(tmp_path, "base", progress=lambda r, t: seen.append(r), poll_seconds=0.05)
    assert out["downloaded"] is True and out["cached"] is False
    assert out["components"] == ["silero-vad"]
    assert seen[-1] == 1.0
    # 已经下好了再点一次：不该再走下载
    again = m.download(tmp_path, "base")
    assert again["cached"] is True


def test_download_incomplete_reports_network_error(tmp_path: Path, monkeypatch):
    def writes_partial(urls, dest, **kwargs):
        target = Path(dest)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"0" * 1024)  # 远低于登记的 95%

        class _Result:
            bytes = 1024
            url = urls[0]
            resumed = False
            sources_tried = 1
            attempts: list[str] = []

        return _Result()

    monkeypatch.setattr(m.http_download, "download_file", writes_partial)
    with pytest.raises(WBError) as info:
        m.download(tmp_path, "tiny", poll_seconds=0.05)
    assert info.value.code == "NETWORK"


def test_resolve_for_use_blocks_when_missing(tmp_path: Path):
    with pytest.raises(WBError) as info:
        m.resolve_for_use(tmp_path, "small")
    assert info.value.code == "DEPENDENCY_MISSING"
    fake_files(tmp_path, "small")
    out = m.resolve_for_use(tmp_path, "small")
    assert out["source"] == "local" and Path(out["path"]).is_dir()
    # 引擎要的是单文件；旧调用点读的是目录。两个都得在。
    assert Path(out["file"]).is_file()


def test_dir_size_handles_missing(tmp_path: Path):
    assert m.dir_size(tmp_path / "nope") == 0
    _ = time.time()
