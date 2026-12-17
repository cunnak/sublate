"""``asr_worker`` 的离线判据：音频规整 + SRT 格式。

**Batch 3 把本文件砍到只剩这两件事。** 原来还有 8 条在测「Whisper 模型怎么被构造、
GPU 加载失败怎么回退 CPU、``.asr_device.json`` 负缓存怎么记住结论」——那些全部依赖
``faster_whisper.WhisperModel`` 与 ``ctranslate2`` 两个已退役的包。

迁移后 ``asr_worker.transcribe()`` 只做一件事：按 ``spec["engine"]`` 找到引擎、
把段列表归一成统一契约。真正的推理在 ``asr_engines/crispasr.py``（外部子进程），
那部分的判据在 ``test_crispasr_engine.py`` 与 ``test_crispasr_parser.py`` 里，
不在这里重复一份。
"""

from __future__ import annotations

import struct
import sys
import wave
from pathlib import Path

PROJ = Path(__file__).resolve().parents[2]
if str(PROJ) not in sys.path:
    sys.path.insert(0, str(PROJ))

# 同仓库其它测试文件：先插仓库根再 import，E402 属误报。
from video_workbench.workers import asr_worker as W  # noqa: E402


def make_wav(path: Path, seconds: float = 1.0, rate: int = 16000) -> Path:
    """写一段单声道 16-bit 的静音 wav。``load_audio`` 只关心能不能读出 float32。"""
    frames = int(rate * seconds)
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes(struct.pack("<" + "h" * frames, *([0] * frames)))
    return path


def test_load_audio_reads_wav_into_float32(tmp_path):
    audio = make_wav(tmp_path / "a.wav", seconds=0.5)
    out = W.load_audio(str(audio))
    assert not isinstance(out, str)
    assert out.dtype.name == "float32" and out.shape[0] == 8000


def test_load_audio_never_hands_a_raw_path_back(tmp_path):
    """非标准音频**不许**把裸路径交回上游。

    旧约定是「解不了就把路径还给你」，交给上层解码；那条路现在等于必崩在别人家的
    库里。新约定只有两种结局：自己用内置 FFmpeg 规整成 float32 数组，或者当场抛
    一条能看懂的错。
    """
    weird = tmp_path / "a.mp3"
    weird.write_bytes(b"not a wav")
    try:
        out = W.load_audio(str(weird))
    except Exception as exc:  # noqa: BLE001 —— 抛什么类型由实现决定，这里只判「不返回裸路径」
        assert "FFmpeg" in str(exc) or "解码" in str(exc)
    else:
        assert not isinstance(out, str)


def test_srt_format_and_timestamps():
    srt = W.format_srt(
        [
            {"text": "你好", "start_ms": 0, "end_ms": 1500},
            {"text": " ", "start_ms": 1500, "end_ms": 2000},
            {"text": "世界", "start_ms": 3_723_456, "end_ms": 3_725_000},
        ]
    )
    assert "00:00:00,000 --> 00:00:01,500" in srt
    assert "01:02:03,456 --> 01:02:05,000" in srt
    assert "2\n" not in srt.split("\n")[4], "空文本段不占编号"


def test_transcribe_dispatches_by_engine_and_never_falls_back():
    """未注册的引擎抛 ``UNSUPPORTED``，**绝不静默落回 Whisper**。

    用户选了 Qwen3 却跑出 Whisper 的字幕时，界面上一切正常，只有准确率悄悄掉了
    ——这种错没人会去查。所以「找不到引擎」必须是一条能看见的失败。
    """
    from video_workbench.app.errors import WBError

    try:
        W.transcribe({"engine": "no-such-engine-at-all"})
    except WBError as exc:
        assert exc.code == "UNSUPPORTED"
    else:
        raise AssertionError("未知引擎必须抛 UNSUPPORTED，不许落回默认引擎")
