"""改 FFmpeg 目录之后必须**当场**换掉那份二进制（`app.settings.put` 的热重载）。

为什么这是一条行为判据而不是实现细节：`_ffmpeg` 是装配时按当时的
`cfg.ffmpeg_dir` 造好的，编码器探测结论也一起缓存在实例上。用户在设置页把目录
指到另一份 FFmpeg 之后如果不重建，界面会一直说「重开程序后生效」，而实际抽帧/
合成还在用旧那份 —— 两个不同版本的 FFmpeg 在跑同一份任务，报错信息对不上。
所以断言的是「用户改完之后，下一个动作真的会用新的那份」。

反向对照同样重要：不含 `ffmpeg_dir` 的保存**不许**重建。无条件重建会把编码器
探测缓存白清一遍，改个皮肤就多花一次子进程探测（真机上几百毫秒）。

两条都用真 `FFmpeg` 对象：它的构造函数只记两个字段，不起子进程；探测结论是
惰性算的，本文件直接往实例上放哨兵值，不触发真探测，用例因此与环境无关。
"""

from __future__ import annotations

from video_workbench.config import WorkbenchConfig


def _prime_encoders(service):
    """把两个探测缓存填成哨兵：重建后必须归零，没重建必须原样留着。"""
    service._active_encoder = "h264_nvenc"
    service._software_encoder = "libx264"
    return ("h264_nvenc", "libx264")


def test_changing_the_ffmpeg_dir_rebuilds_the_binary_in_place(service, tmp_path):
    """改 `storage.ffmpeg_dir`：当场换对象、清掉编码器缓存、cfg 指向新目录。

    三件事必须一起发生。只换对象不清缓存，编码器名还是按旧二进制探测出来的，
    新那份没有 nvenc 时会直接跑失败；只清缓存不换对象，探测的还是旧路径。
    """
    old = service._ffmpeg
    old_dir = service.cfg.ffmpeg_dir
    _prime_encoders(service)

    fresh = tmp_path / "另一份 ffmpeg"
    fresh.mkdir()
    result = service.dispatch(
        "app.settings.put", {"values": {"storage": {"ffmpeg_dir": str(fresh)}}}
    )

    assert result["ok"] is True
    assert service._ffmpeg is not old, "改完目录还是同一个 FFmpeg 对象 —— 新路径没生效"
    assert service._active_encoder == "", "硬编探测结论没清，下一个动作会按旧二进制来"
    assert service._software_encoder == "", "软编探测结论没清"
    assert service.cfg.ffmpeg_dir == str(fresh)
    assert service.cfg.ffmpeg_dir != old_dir
    assert str(service._ffmpeg.prefer_dir) == str(fresh)


def test_saving_an_unrelated_setting_keeps_the_same_binary(service):
    """反向对照：改皮肤不重建 `_ffmpeg`，探测缓存也原样留着。

    无条件重建「更安全」是错觉：每次保存都清缓存，等于每次保存后第一个动作
    都要重跑一次 ffmpeg 子进程探测。这条用例专门挡住那种「顺手全清」的改法。
    """
    before = service._ffmpeg
    sentinels = _prime_encoders(service)

    result = service.dispatch("app.settings.put", {"values": {"ui": {"skin": "exhibition"}}})

    assert result["ok"] is True
    assert service.cfg.ui.skin == "exhibition"
    assert service._ffmpeg is before, "改皮肤把 FFmpeg 重建了 —— 编码器缓存被白清"
    assert (service._active_encoder, service._software_encoder) == sentinels


def test_the_new_dir_survives_a_reload_from_disk(service, tmp_path):
    """落盘之后再读回来还是新目录：热重载不许只改内存里的 cfg。

    用户下次启动时 `Config.load` 才是唯一真相。内存改了、盘上没改的话，
    这次会话看着对，重启就回到旧目录 —— 这类问题最难查。
    """
    fresh = tmp_path / "落盘后的 ffmpeg"
    fresh.mkdir()
    service.dispatch("app.settings.put", {"values": {"storage": {"ffmpeg_dir": str(fresh)}}})

    reloaded = WorkbenchConfig.load(service.cfg.source_path)

    assert reloaded.ffmpeg_dir == str(fresh)
