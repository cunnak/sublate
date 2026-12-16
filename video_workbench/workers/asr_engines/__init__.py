"""ASR 引擎注册表（Phase 1 建层，Phase 2 加入 Parakeet）。

import 这个包就等于把已实现的引擎登记进注册表——``asr_worker`` 只认
``get_engine()`` 的返回值，不认具体类，所以新增引擎只需要在这里加一行 import。

**当前注册：``faster-whisper`` 与 ``parakeet``。** Qwen3-ASR 的 spec 与模型清单
已经在 ``infra/models.py`` 里就位，但推理腿是 Phase 3 的事：现在按名字取它会抛
``UNSUPPORTED``，这是**故意**的——半成品引擎悄悄跑出错误字幕，比明确报错糟得多。

**为什么 Parakeet 的 import 不带可选依赖。** ``parakeet.py`` 只在 ``transcribe()``
里调 ``onnx_utils.ensure_sherpa_onnx()``，模块顶层一个 sherpa/onnxruntime 都不 import。
所以一台只装了 faster-whisper 的机器照样能 import 整个包、照样能跑 Whisper，
只有真选 parakeet 时才会因为缺依赖报错。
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
from .whisper import FasterWhisperEngine

__all__ = [
    "SP_MARKER",
    "ASREngine",
    "EngineRuntime",
    "FasterWhisperEngine",
    "ParakeetEngine",
    "Segment",
    "WordToken",
    "get_engine",
    "hotword_prompt",
    "list_engines",
    "normalize_segments",
    "normalize_word_text",
    "register_engine",
]
