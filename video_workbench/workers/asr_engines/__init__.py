"""ASR 引擎注册表（Phase 1 建层，Phase 2 加入 Parakeet，Phase 3 加入 Qwen3-ASR）。

import 这个包就等于把已实现的引擎登记进注册表——``asr_worker`` 只认
``get_engine()`` 的返回值，不认具体类，所以新增引擎只需要在这里加一行 import。

**当前注册：``faster-whisper``、``parakeet`` 与 ``qwen3-asr``。**

**为什么 Parakeet / Qwen3 的 import 不带可选依赖。** 两者都在 ``transcribe()``
里调 ``onnx_utils.ensure_sherpa_onnx()``，模块顶层不 import ``numpy`` /
``onnxruntime`` / ``sherpa_onnx`` / ``tokenizers``。所以只装了 faster-whisper 的
机器照样能 import 整个包、照样能跑 Whisper，只有真选对应引擎时才会加载可选依赖。
"""

from __future__ import annotations

from .base import (
    SP_MARKER,
    ASREngine,
    EngineRuntime,
    Segment,
    WordToken,
    get_engine,
    hotword_prompt,
    list_engines,
    normalize_segments,
    normalize_word_text,
    register_engine,
)
from .parakeet import ParakeetEngine
from .qwen3 import Qwen3ASREngine
from .whisper import FasterWhisperEngine

__all__ = [
    "SP_MARKER",
    "ASREngine",
    "EngineRuntime",
    "FasterWhisperEngine",
    "ParakeetEngine",
    "Qwen3ASREngine",
    "Segment",
    "WordToken",
    "get_engine",
    "hotword_prompt",
    "list_engines",
    "normalize_segments",
    "normalize_word_text",
    "register_engine",
]
