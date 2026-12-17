"""ASR 引擎注册表。

import 这个包就等于把已实现的引擎登记进注册表——``asr_worker`` 只认
``get_engine()`` 的返回值，不认具体类，所以新增引擎只需要在这里加一行 import。

**Batch 2 起三族共用一个执行器。** 迁移后 Whisper / Parakeet / Qwen3 都由
``crispasr.CrispASREngine`` 驱动，区别只在 ``family``。所以这里登记的是**同一个类
的三个实例**，而不是三个类：

* ``whisper`` / ``parakeet`` / ``qwen3-asr`` —— 规范名，新配置只写这三个；
* ``faster-whisper`` —— **过渡别名，指向 ``CrispASREngine("whisper")``**。配置里残留
  旧值的机器必须跑出新引擎的行为；指向旧类会让「改了配置反而退回旧实现」，那种
  不对称比两边都错更难查。

**旧的三个引擎模块仍在。** ``whisper.py`` / ``parakeet.py`` / ``qwen3.py`` 与它们的
可选依赖（``faster_whisper`` / ``sherpa_onnx`` / ``onnxruntime``）由 Batch 3 一并退役；
这一批只把注册表指向新执行器，**不删旧文件**——删它们要同时改 ``asr_worker`` 的
再导出、``resources.py`` 的 DLL 挂载与 14 份测试，那些都不在 Batch 2 的范围内。

**为什么 import 旧模块也无害。** 它们各自只在 ``transcribe()`` 里懒加载可选依赖，
模块顶层不 import ``numpy`` / ``onnxruntime`` / ``sherpa_onnx`` / ``tokenizers``。所以
只装了 CrispASR 的机器照样能 import 整个包。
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
from .crispasr import ENGINE_PARAKEET, ENGINE_QWEN3, ENGINE_WHISPER, CrispASREngine

__all__ = [
    "SP_MARKER",
    "ASREngine",
    "CrispASREngine",
    "ENGINE_PARAKEET",
    "ENGINE_QWEN3",
    "ENGINE_WHISPER",
    "EngineRuntime",
    "Segment",
    "WordToken",
    "get_engine",
    "hotword_prompt",
    "list_engines",
    "normalize_segments",
    "normalize_word_text",
    "register_engine",
]
