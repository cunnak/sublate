"""内置示例素材的落点与首次启动向导的 `runtime` 分支。

这一段素材是「干净机器三分钟走完一次闭环」的前提：没有它，用户第一步就得自己
找视频。所以两件事必须常驻守着：

1. 素材真的在仓库里（打包/搬仓库时最容易静默弄丢一个 mp4）；
2. `demo_state()` 在素材不在时**仍然给出路径** —— 界面要能说「本该在这里」，
   只回一个 false 等于让用户无处可查。

外加 `report(runtime=...)` 的两条决策：Electron 壳不需要 WebView2（不算阻塞），
不传 runtime 时逐字节等价于老行为；以及四个附加键与 steps 同源。
"""

from __future__ import annotations

from test_onboard import FakeCfg, FakeGateway
from test_onboard import clean_env as clean_env  # noqa: F401  （pytest 夹具，本文件直接用）

from video_workbench.core import onboard


def _report(runtime=""):
    return onboard.report(
        cfg=FakeCfg(api_key="sk-x"),
        gateway=FakeGateway(logged_in=True, who="小村"),
        runtime=runtime,
    )


def _step_of(report, step_id):
    return next(item for item in report["steps"] if item["id"] == step_id)


def test_an_empty_demo_dir_still_tells_the_ui_where_the_file_should_be(tmp_path, monkeypatch):
    """素材不在：`available` 为假，但 `path` 仍要指到「本该在那里」的那一条。

    只回 `available=False` 的话，用户报「没有示例」时没人知道该去哪儿找；
    路径是这条体检唯一的可操作信息，不许省。
    """
    empty = tmp_path / "空的示例目录"
    empty.mkdir()
    monkeypatch.setenv(onboard.DEMO_DIR_ENV, str(empty))

    state = onboard.demo_state()

    assert state["available"] is False
    assert state["path"]
    assert state["path"].endswith(onboard.DEMO_VIDEO_NAME)
    assert str(empty) in state["path"]


def test_a_real_file_in_the_demo_dir_makes_it_available(tmp_path, monkeypatch):
    """放一个非空文件进去就变成可用；**空文件不算** —— 半截下载的 mp4 更该报没素材。

    第二种形状是真会发生的：拷贝中断留下 0 字节的同名文件，那时若报可用，
    向导会去导入一个空视频然后失败，比直接说「没有」难查得多。
    """
    target = tmp_path / onboard.DEMO_VIDEO_NAME
    monkeypatch.setenv(onboard.DEMO_DIR_ENV, str(tmp_path))

    target.write_bytes(b"")
    assert onboard.demo_state()["available"] is False

    target.write_bytes(b"\x00\x00\x00\x18ftypmp42")
    assert onboard.demo_state()["available"] is True


def test_the_repository_ships_a_non_empty_demo_video():
    """仓库自带的那份素材真的在、真的非空（守「打包/搬仓库别把它弄丢」）。

    这条不读环境变量：`WB_DEMO_DIR` 是给用例重定向用的注入口，
    默认值必须始终指向包内那一份，否则装到别人机器上就没有示例了。
    """
    asset = onboard.DEMO_DIR / onboard.DEMO_VIDEO_NAME

    assert asset.is_file(), f"内置示例素材不见了：{asset}"
    assert asset.stat().st_size > 0
    assert onboard.demo_dir() == onboard.DEMO_DIR
    assert onboard.demo_state()["available"] is True


def test_electron_runtime_does_not_block_on_webview2(clean_env):
    """Electron 壳自带 Chromium：WebView2 那一步标 `skipped`，且不算阻塞。

    `skipped` 而不是 `ok`：没检测到就是没检测到，把「不需要」写成「已就绪」
    会让用户在真缺东西的时候以为一切正常。
    """
    report = _report(runtime="electron")
    step = _step_of(report, "webview2")

    assert step["status"] == "skipped"
    assert step["action"] is None
    assert "webview2" not in report["blocking"]
    assert "webview2" not in report["missing"]
    assert report["ready"] is True


def test_no_runtime_keeps_the_five_steps_in_the_old_order(clean_env):
    """不传 runtime：五步、顺序、阻塞判定逐项等价于老行为。

    这是回归锁 —— 新加的 runtime 参数不许顺手改掉 pywebview 那一支。
    「CUDA 转录」那一步已撤（Batch 3）：底座随模型下载一起装，不再是独立待办。
    """
    report = _report()

    assert [item["id"] for item in report["steps"]] == [
        "webview2",
        "ffmpeg",
        "model",
        "bili",
        "llm",
    ]
    assert report["total"] == 5
    assert _step_of(report, "webview2")["status"] == "ok"
    assert report["ready"] is True


def test_the_four_extra_keys_are_present_and_agree_with_the_steps(clean_env):
    """四个附加键都在，且 `ffmpeg_source` 与 steps 里那份是同一个来源。

    两个位置各存一份答案迟早对不上：向导顶上那句「用的是哪一份 FFmpeg」读顶层，
    详情读 steps，两处必须说同一句话。
    """
    report = _report()

    assert report["ffmpeg_source"] in {"configured", "bundled", "path", "missing"}
    assert report["ffmpeg_source"] == _step_of(report, "ffmpeg")["source"]
    assert isinstance(report["model_mirror"], str)
    assert isinstance(report["demo_available"], bool)
    assert isinstance(report["demo_path"], str)
    assert report["demo_path"]
