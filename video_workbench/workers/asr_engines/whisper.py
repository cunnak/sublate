"""faster-whisper 引擎（Phase 1 从 ``asr_worker`` 原样搬来）。

**搬家的唯一目的是给另外两个引擎腾位置，不是改行为。** 这里的每一条分支都对应
一次真实事故，改动前先读 ``asr_worker`` 的模块 docstring 与 AGENTS.md 第五节：

* ``_register_cuda_dirs`` 必须**在建模之前**跑，而且不能只 ``add_dll_directory``
  （CTranslate2 在 DLL 内部按名字 LoadLibrary，只有 PATH 在搜索链上）；
* ``ensure_av_stub`` 必须在 ``from faster_whisper import WhisperModel`` **之前**，
  否则剥离了 PyAV 的发行版连 import 都过不去；
* GPU 失败要退 CPU 并写 ``.asr_device.json`` 负缓存，但**参数错**（ValueError /
  TypeError / KeyError / LookupError）必须原样抛，否则一次手误就永久降级；
* VAD 判「整段没有语音」时要关 VAD 重跑一次，否则音乐类素材永远转不出东西。

**探针与 av 桩为什么住在这里而不是 worker。** 它们只服务 Whisper 这一条腿：
Parakeet / Qwen3 走的是 sherpa-onnx，不需要 av 桩，也不共享 CTranslate2 的 CUDA
负缓存。``asr_worker`` 用显式 ``X as X`` 形式把它们再导出，既有用例继续按
``asr_worker._read_probe`` 那种写法调用，行为与搬家前逐字相同。
"""

from __future__ import annotations

import json
import sys
import time
import types
from pathlib import Path
from typing import Any

from .base import EngineRuntime, hotword_prompt, register_engine

#: 热词转 ``initial_prompt`` 时的字符上限。PoC 实测 24 条 / 106 字符内 RTF 稳定，
#: 200 是留了一倍余量的硬顶——prompt 越长越容易把模型带进幻觉。
HOTWORD_PROMPT_MAX_CHARS = 200


def _ms(seconds: float | int | None) -> int:
    return int(round(float(seconds or 0) * 1000))


def _probe_path(models_root: str) -> Path | None:
    root = (models_root or "").strip()
    return Path(root) / ".asr_device.json" if root else None


def _env_signature(path: Path | None) -> str:
    """负缓存绑定 CUDA 环境签名：DLL 变了旧结论就作废，绝不允许永久缓存“没有 CUDA”。"""
    try:
        from ...infra.resources import cuda_env_signature
    except ImportError:  # pragma: no cover - 直接被当脚本执行时
        from video_workbench.infra.resources import cuda_env_signature

    return str(cuda_env_signature(str(path.parent) if path is not None else ""))


def _read_probe(path: Path | None) -> str:
    """读过就返回失败原因；没读过、读坏了或签名对不上都返回空串（缓存坏了不该影响转录）。"""
    if path is None or not path.is_file():
        return ""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ""
    if not isinstance(data, dict):
        return ""
    if str(data.get("sig") or "") != _env_signature(path):
        return ""
    return str(data.get("cuda_error") or "")


def _write_probe(path: Path | None, reason: str) -> None:
    if path is None:
        return
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            json.dumps(
                {"cuda_error": reason[:400], "at": int(time.time()), "sig": _env_signature(path)},
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
    except OSError:
        pass


AV_STUB_MESSAGE = "PyAV 已移除，请通过内置 FFmpeg 规整音频后解码"

# 模块属性访问白名单：解释器与 import 机制自己要读这些，其余一律按"PyAV 已移除"报错。
_AV_STUB_DUNDERS = frozenset(
    {
        "__all__",
        "__builtins__",
        "__doc__",
        "__file__",
        "__loader__",
        "__name__",
        "__package__",
        "__path__",
        "__spec__",
        "__wb_stub__",
    }
)


def _av_stub_getattr(name: str) -> Any:
    """桩模块的属性兜底：任何子模块/类名都变成同一条可读错误。

    只拦 ``open`` 是不够的——faster-whisper 的 ``decode_audio`` 会走
    ``av.audio.resampler.AudioResampler``、``av.error.InvalidDataError``，
    缺了这些名字现场就变成 ``AttributeError: module 'av' has no attribute 'audio'``，
    用户看到的是一句和 PyAV 剥离毫无关系的话。
    """
    if name in _AV_STUB_DUNDERS:
        raise AttributeError(name)
    raise RuntimeError(AV_STUB_MESSAGE)


def _av_stub_callable(name: str) -> Any:
    """给桩模块造一个"调用就抛"的可调用属性（``av.open`` 这类）。"""

    def _raiser(*_args: Any, **_kwargs: Any) -> Any:
        raise RuntimeError(AV_STUB_MESSAGE)

    _raiser.__name__ = name
    return _raiser


def ensure_av_stub() -> bool:
    """确保 ``import av`` 不会炸；真没装 PyAV 时塞一个只会报错的轻量桩。

    返回 True 表示这次插入了桩（原本不可用），False 表示真 av 已经在位。

    **为什么需要桩。** 剥离 PyAV 之后 faster-whisper 仍然在模块顶层
    ``import av``（它的 ``audio.py`` 无条件引用），不装 av 就 ``ImportError``，
    整个 ASR 子进程起不来。但我们所有音频都已经由内置 FFmpeg 规整成 16k 单声道
    PCM 再喂进来，那条 PyAV 解码腿根本走不到——缺的只是一个能 import 的名字。
    """
    if sys.modules.get("av") is not None:
        return False
    # 探测方式就是 kickoff 要求的「尝试 import av 并捕获异常」。别改成
    # importlib.util.find_spec：那既偏离口径，又在 sys.modules["av"] 已被桩
    # 污染时语义不同（桩的 __spec__ 是 None，find_spec 会抛 ValueError）。
    # 这行 import 在 try 里、只为探测，不是依赖；无条件顶层 import 才是违规。
    try:
        import av  # noqa: F401  —— 探测 av 装没装
    except (ModuleNotFoundError, ImportError):
        stub = types.ModuleType("av")
        stub.__wb_stub__ = True
        stub.__getattr__ = _av_stub_getattr  # PEP 562：兜住所有子模块访问
        stub.open = _av_stub_callable("open")
        sys.modules["av"] = stub
        return True
    return False


def _thread_limit(runtime: EngineRuntime) -> int:
    """本机线程上限；没注入就返回 0，表示「不主动设，交给进程级 env」。"""
    if runtime.cpu_limit is None:
        return 0
    try:
        return int(runtime.cpu_limit())
    except Exception:  # noqa: BLE001 —— 线程闸门读不到不该让转录挂掉
        return 0


def _new_model(
    model_cls: Any,
    model_path: str,
    device: str,
    compute_type: str,
    cpu_threads: int = 0,
) -> Any:
    """构造 WhisperModel，并把线程上限交给 CTranslate2。

    老版本 faster-whisper（以及测试里的假模型）不接受 cpu_threads 关键字时，
    退回三参数形式；进程级的 native_thread_env 仍会兜住 OpenMP/MKL 的线程数。
    """
    if cpu_threads <= 0:
        return model_cls(model_path, device=device, compute_type=compute_type)
    try:
        return model_cls(
            model_path, device=device, compute_type=compute_type, cpu_threads=cpu_threads
        )
    except TypeError as exc:
        if "cpu_threads" not in str(exc):
            raise
        return model_cls(model_path, device=device, compute_type=compute_type)


class FasterWhisperEngine:
    """CTranslate2 上的 faster-whisper。行为与搬家前的 ``asr_worker.transcribe`` 逐字一致。"""

    name = "faster-whisper"

    def transcribe(self, spec: dict[str, Any], runtime: EngineRuntime) -> dict[str, Any]:
        """真正干活的地方。返回写入的摘要，异常交给 main 转成 error 事件。"""
        # 模型（CTranslate2/OpenMP/MKL）与它派生的 ffmpeg 子进程都从这里继承线程上限。
        if runtime.apply_native_thread_env is not None:
            runtime.apply_native_thread_env()
        models_root = str(spec.get("models_root") or "")
        # 必须在建模型之前：DLL 搜索路径只影响之后加载的库。
        if runtime.register_cuda_dirs is not None:
            runtime.register_cuda_dirs(models_root)
        # faster-whisper 在模块顶层无条件 ``import av``；发行版已剥离 PyAV，
        # 先把桩塞好它才能 import 成功（解码腿由内置 FFmpeg 顶上）。
        ensure_av_stub()
        from faster_whisper import WhisperModel

        audio = str(spec["audio"])
        model_path = str(spec["model_path"])
        language = str(spec.get("language") or "auto").strip()
        language = "" if language.lower() in ("auto", "") else language
        requested_device = str(spec.get("device") or "auto")
        requested_compute = str(spec.get("compute_type") or "auto")
        if runtime.pick_device is not None:
            device, compute = runtime.pick_device(requested_device, requested_compute)
        else:  # pragma: no cover - worker 永远会注入；直接调引擎时留个兜底
            device = "cpu" if requested_device.lower() in ("", "auto") else requested_device
            compute = requested_compute
        vad = bool(spec.get("vad", True))
        want_words = bool(spec.get("word_timestamps", True))
        duration_ms = int(spec.get("duration_ms") or 0)
        cpu_threads = _thread_limit(runtime)

        probe_path = _probe_path(models_root)
        reason = _read_probe(probe_path)
        auto_device = requested_device.lower() in ("", "auto")
        if auto_device and device == "cuda" and reason:
            runtime.log(f"上次 GPU 运行失败（{reason}），这次直接用 CPU")
            device, compute = "cpu", "int8"

        state: dict[str, Any] = {"model": None, "device": device, "compute": compute}

        def ensure(dev: str, cpt: str) -> Any:
            """按设备懒加载。换设备才重载——CPU 与 GPU 的权重不能混用。"""
            if state["model"] is None or (state["device"], state["compute"]) != (dev, cpt):
                state["model"] = _new_model(WhisperModel, model_path, dev, cpt, cpu_threads)
                state["device"], state["compute"] = dev, cpt
            return state["model"]

        runtime.log(f"加载模型 device={device} compute={compute}")

        runtime.progress(0.02, "解码音频")
        # ffmpeg_dir 只有在真给了目录时才作为关键字传下去：空串等于"按默认顺序找"，
        # 而 guardrails 那几条把 load_audio 换成了单参 lambda，无条件传关键字会把它们打红。
        audio_input = runtime.decode_audio(audio, str(spec.get("ffmpeg_dir") or ""))
        runtime.log(f"音频已载入内存 {len(audio_input) / 16000:.1f}s")

        # 热词走 initial_prompt：PoC 实测 faster-whisper 这条腿「几乎无效」
        # （命中全 0，chars 9027→9017），所以它只是尽力而为，不许拿它当准确率保证。
        # 空热词**不传该关键字**——传空串会把 beam search 的初始上下文弄脏。
        hotword_text = hotword_prompt(spec.get("hotwords"), max_chars=HOTWORD_PROMPT_MAX_CHARS)

        def consume(use_vad: bool) -> tuple[list[dict[str, Any]], Any, int]:
            model = ensure(str(state["device"]), str(state["compute"]))
            kwargs: dict[str, Any] = {
                "language": language or None,
                "vad_filter": use_vad,
                "word_timestamps": want_words,
                "beam_size": int(spec.get("beam_size") or 5),
                "condition_on_previous_text": False,  # 长视频上它会放大重复幻觉
            }
            if hotword_text:
                kwargs["initial_prompt"] = hotword_text
            segments_iter, info = model.transcribe(audio_input, **kwargs)
            total = duration_ms or _ms(getattr(info, "duration", 0))
            out: list[dict[str, Any]] = []
            last = 0.0
            for index, seg in enumerate(segments_iter, start=1):
                words: list[dict[str, Any]] = []
                for word in getattr(seg, "words", None) or []:
                    text = str(getattr(word, "word", "") or "")
                    if not text.strip():
                        continue
                    words.append(
                        {"start_ms": _ms(word.start), "end_ms": _ms(word.end), "text": text}
                    )
                out.append(
                    {
                        "id": f"s{index}",
                        "start_ms": _ms(seg.start),
                        "end_ms": _ms(seg.end),
                        "text": str(seg.text or "").strip(),
                        "words": words,
                    }
                )
                now = time.time()
                # 每 2 秒最多推一次：方案书 §5.4 的原话，太密会把 RPC 通道刷满
                if now - last >= 2.0 and total > 0:
                    last = now
                    ratio = min(0.98, _ms(seg.end) / total)
                    runtime.progress(
                        round(0.05 + ratio * 0.9, 3),
                        f"转录中 {len(out)} 段",
                        str(seg.text or "").strip()[:80],
                    )
            return out, info, total

        started = time.time()
        notes: list[str] = []
        try:
            segments, info, total_ms = consume(vad)
        except Exception as exc:  # noqa: BLE001 —— GPU 的坑在 encode 阶段才暴露
            # 参数错（语言码非法、模型路径不对）在任何设备上都该原样抛出，
            # 不能被当成"GPU 跑不动"。否则一次手误（比如传了 zh-CN）就会把
            # models_root/.asr_device.json 写成失败标记，之后**每一次**转录都被
            # 强制降到 CPU——性能损失是永久的，而用户根本不知道是自己拼错了。
            if isinstance(exc, (ValueError, TypeError, KeyError, LookupError)):
                raise
            if state["device"] != "cuda":
                raise
            runtime.log(f"GPU 运行失败（{type(exc).__name__}: {exc}），改用 CPU")
            _write_probe(probe_path, f"{type(exc).__name__}: {exc}")
            notes.append("cpu_fallback")
            # 只改 device 不够：ensure() 认为"模型还在、设备也一致"就会复用那个跑不了的
            # GPU 模型。必须把模型置空，逼它重新加载成 CPU int8。
            state["model"] = None
            state["device"], state["compute"] = "cpu", "int8"
            segments, info, total_ms = consume(vad)

        if not segments and vad:
            # silero 是"说话"检测器，唱歌、说唱、强背景音乐常被判成非语音。整段 0 段
            # 直接告诉用户"没识别到语音"是错的——那会让音乐类素材永远转不出东西。
            runtime.log("VAD 判断整段没有语音，关闭 VAD 重跑一次")
            notes.append("vad_fallback")
            segments, info, total_ms = consume(False)

        if not segments:
            runtime.progress(1.0, "未识别到语音")
            return {
                "segments": [],
                "language": getattr(info, "language", language or ""),
                "duration_ms": total_ms,
                "elapsed_s": round(time.time() - started, 1),
                "device": state["device"],
                "compute_type": state["compute"],
                "notes": notes,
            }

        # ``seq`` 不在这里填：跨段连续编号是 ``normalize_segments`` 的唯一职责
        # （asr_worker.transcribe 统一调用）。引擎自己再排一遍就是第二份真源——
        # 两个引擎各排一次，编号规则一旦分叉就没人查得出为什么字幕对不上。
        return {
            "segments": segments,
            "language": str(getattr(info, "language", language or "")),
            "language_probability": round(
                float(getattr(info, "language_probability", 0.0) or 0.0), 3
            ),
            "duration_ms": total_ms,
            "elapsed_s": round(time.time() - started, 1),
            "device": state["device"],
            "compute_type": state["compute"],
            "notes": notes,
        }


register_engine("faster-whisper", FasterWhisperEngine)
