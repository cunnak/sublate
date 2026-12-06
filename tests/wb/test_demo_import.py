"""内置示例素材导入（`app.demo.import`）的回归测试。

干净机器上「导入 → 转录 → 总结 → 导出」这条闭环没有输入，用户第一步就得自己
找一个视频。内置的 15–20 秒短片让首次启动向导能在三分钟里把闭环走完一次。

守两条行为：

1. 素材在 ⇒ 真的导入进素材库，返回非空 `project_id`；
2. 素材不在 ⇒ 返回 `skipped_reason` 且**不抛**——示例素材是加分项，不是可用
   前提，不能因为打包漏了一个文件就让向导整页报错。

素材目录由 `WB_DEMO_DIR` 重定向（与 `WB_PROMPTS_DIR` 同一族的注入口），
所以用例不依赖安装目录长什么样。
"""

from __future__ import annotations

import pytest

from video_workbench.core import onboard


@pytest.fixture(autouse=True)
def _quiet_probe(service, monkeypatch):
    """导入会调真 ffmpeg 探时长/抽帧；这里替身掉，判据只关心「导没导进去」。"""

    class Info:
        duration_ms = 18_000
        width, height, fps, vcodec, acodec = 1280, 720, 30.0, "h264", "aac"

    monkeypatch.setattr(service, "_probe", staticmethod(lambda _p: Info()))
    monkeypatch.setattr(service, "_thumb", staticmethod(lambda _src, _root: None))
    yield


def test_demo_import_returns_a_project_id(service, monkeypatch):
    """仓库自带的那份示例素材能导进素材库，并给出项目 id。"""
    monkeypatch.setenv("WB_DEMO_DIR", str(onboard.DEMO_DIR))

    payload = service.dispatch("app.demo.import", {})["data"]

    assert payload["imported"] == 1
    assert payload["project_id"]
    assert payload["skipped_reason"] == ""
    assert payload["name"] == onboard.DEMO_VIDEO_NAME.rsplit(".", 1)[0]
    # 记的必须是用户自己那棵树下的那份，不是安装目录里的原件
    assert str(service.cfg.media_root) in payload["path"]
    assert service.repo.project_get(payload["project_id"])["id"] == payload["project_id"]


def test_missing_demo_asset_reports_a_reason_instead_of_raising(service, tmp_path, monkeypatch):
    """素材不在：报原因、不抛，向导照常往下走。"""
    monkeypatch.setenv("WB_DEMO_DIR", str(tmp_path / "没有这个目录"))

    payload = service.dispatch("app.demo.import", {})["data"]

    assert payload["imported"] == 0
    assert payload["project_id"] == ""
    assert payload["skipped_reason"]
    assert service.repo.project_count("") == 0


def test_importing_twice_reuses_the_same_project(service, monkeypatch):
    """第二次导入：不新建项目，报 `已导入`，`project_id` 与第一次**相同**。

    为什么这条重要：向导可能被重开（用户点「上一步」再点「导入」），
    或者两个入口同时触发。若每次新建，素材库里会堆出 N 个同名项目，
    而用户只看到一个视频 —— 后面按项目 id 存的东西全部错位。
    去重是 `core.importer` 的既有语义，这里守的是「服务层没绕开它」。
    """
    monkeypatch.setenv("WB_DEMO_DIR", str(onboard.DEMO_DIR))

    first = service.dispatch("app.demo.import", {})["data"]
    second = service.dispatch("app.demo.import", {})["data"]

    assert first["imported"] == 1
    assert second["imported"] == 0
    assert second["skipped_reason"] == "已导入"
    assert second["project_id"] == first["project_id"]
    assert service.repo.project_count("") == 1
