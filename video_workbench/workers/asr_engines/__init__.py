"""ASR 引擎注册表（Phase 1）。

import 这个包就等于把已实现的引擎登记进注册表——``asr_worker`` 只认
``get_engine()`` 的返回值，不认具体类，所以新增引擎只需要在这里加一行 import。

**Phase 1 只注册 faster-whisper。** Parakeet 与 Qwen3 的 spec 与模型清单已经在
``infra/models.py`` 里就位，但推理腿是 Phase 2/3 的事：现在按名字取它们会抛
``UNSUPPORTED``，这是**故意**的——半成品引擎悄悄跑出错误字幕，比明确报错糟得多。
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
from .whisper import FasterWhisperEngine

__all__ = [
    "SP_MARKER",
    "ASREngine",
    "EngineRuntime",
    "FasterWhisperEngine",
    "Segment",
    "WordToken",
    "get_engine",
    "hotword_prompt",
    "list_engines",
    "normalize_segments",
    "normalize_word_text",
    "register_engine",
]
