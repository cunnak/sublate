"""ASR 子进程入口（P2-01）。

**为什么转录必须单开一个进程。** 三个理由，任何一个都足够：

1. 显存和内存只有在进程退出时才真正还回去。CTranslate2 加载 1.6GB 模型之后，
   即便把对象置空，Python 侧也不一定释放——转录十个视频之后主进程就废了。
2. 取消要能杀掉。方案书 §5.4 写得很直白："不能只设标志位"。faster-whisper 在
   解码一段长音频时不会检查任何标志，唯一可靠的中断是 taskkill。
3. 崩了不能把应用带走。缺 cuDNN、显存不足、模型文件损坏，这些都该是一条错误
   事件，不是整个桌面端闪退。

**进程间协议：stdout 上一行一个 JSON。** 只走 stdout，不碰 stderr（faster-whisper
自己和 tqdm 都会往 stderr 写东西，混进来解析就废了）。父进程按行读、按 ``event``
分派。

**GPU 失败要自动退回 CPU。** 本机装了 CUDA 但 cuDNN 版本不匹配是极常见的状态，
表现是一句 ``Could not locate cudnn_ops64_9.dll``。这时候直接失败太粗暴——CPU
跑 int8 慢一点，但能出结果。所以这里先试 GPU，失败就记一条 log 事件再退 CPU。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import traceback
import types
from pathlib import Path
from typing import Any, Iterable

# 允许 `python -m video_workbench.workers.asr_worker` 在任意 cwd 下跑
if __package__ in (None, ""):  # pragma: no cover - 直接被当脚本执行时
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))


def emit(payload: dict[str, Any]) -> None:
    """一行一个 JSON，立刻 flush——父进程是逐行读的，缓冲会把它卡死。"""
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _register_cuda_dirs(models_root: str) -> None:
    """把 ``models_root/cuda`` 挂到**本进程**的 DLL 搜索路径上（仅 Windows 有效）。

    服务进程体检时调过 ``register_cuda_dll_dirs``，但 ``os.add_dll_directory`` 返回的句柄
    是**进程内**的，子进程一律不继承。少了这一步，CTranslate2 在 encode 阶段找不到
    ``cublas64_12.dll``，表现为一句 "Library cublas64_12.dll is not found or cannot be
    loaded"，然后被下面那段 GPU→CPU 回退悄悄吃掉——用户看到的是"开了 CUDA 还是慢"。
    注册失败不拦转录：真跑不动还有 CPU 回退。
    """
    if not models_root:
        return
    try:
        from video_workbench.infra.resources import (
            cuda_dll_search_path,
            register_cuda_dll_dirs,
        )
    except Exception:  # noqa: BLE001 —— 拿不到模块就当没配 CUDA
        return
    added: list[str] = []
    try:
        added = register_cuda_dll_dirs(models_root)
    except Exception:  # noqa: BLE001 —— 注册失败也不该让整条转录挂掉
        added = []
    # 光 add_dll_directory 不够：CTranslate2 在 ctranslate2.dll 内部按名字
    # LoadLibrary("cublas64_12.dll")，而 AddDllDirectory 注册的目录**不在这条
    # 搜索链上**，只有 PATH 在。三种变体实测（读数 %TEMP%\wb-e2e2b-dllpath.json）：
    # 只 add_dll_directory ⇒ device=cpu；只 PATH 前置 ⇒ device=cuda/float16；
    # 两者都做 ⇒ 同「只 PATH」。所以这里必须再补 PATH，否则 GPU 静默回退。
    try:
        search_path = cuda_dll_search_path(models_root)
    except Exception:  # noqa: BLE001
        search_path = ""
    if search_path:
        os.environ["PATH"] = search_path
    if added:
        emit({"event": "log", "message": f"CUDA 运行库已挂载：{added[0]}"})


def _pick_device(requested: str, compute: str) -> tuple[str, str]:
    """把 ``auto`` 落成具体值。CPU 用 int8，GPU 用 float16。"""
    device = (requested or "auto").lower()
    compute = (compute or "auto").lower()
    if device == "auto":
        device = "cpu"
        try:
            import ctranslate2

            if ctranslate2.get_cuda_device_count() > 0:
                device = "cuda"
        except Exception:  # noqa: BLE001 —— 探不到就当没有
            device = "cpu"
    if compute == "auto":
        compute = "float16" if device == "cuda" else "int8"
    return device, compute


def _ms(seconds: float | int | None) -> int:
    return int(round(float(seconds or 0) * 1000))


def _probe_path(models_root: str) -> Path | None:
    root = (models_root or "").strip()
    return Path(root) / ".asr_device.json" if root else None


def _cpu_limit() -> int:
    """本机 CPU 线程上限（资源闸门，默认 min(4, max(2, cpu//3))）。"""
    try:
        from ..infra.resources import cpu_threads
    except ImportError:  # pragma: no cover - 直接被当脚本执行时
        from video_workbench.infra.resources import cpu_threads

    return int(cpu_threads())


def _apply_native_thread_env() -> None:
    """把原生库线程上限写进 os.environ——只补缺失键，绝不覆盖用户已设的值。"""
    try:
        from ..infra.resources import native_thread_env
    except ImportError:  # pragma: no cover - 直接被当脚本执行时
        from video_workbench.infra.resources import native_thread_env

    for key, value in native_thread_env(_cpu_limit()).items():
        if not os.environ.get(key):
            os.environ[key] = str(value)


def _env_signature(path: Path | None) -> str:
    """负缓存绑定 CUDA 环境签名：DLL 变了旧结论就作废，绝不允许永久缓存“没有 CUDA”。"""
    try:
        from ..infra.resources import cuda_env_signature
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


def _is_windows() -> bool:
    """平台判定单独收一层：单测要能把它打桩成 False 验非 Windows 分支。"""
    return sys.platform.startswith("win")


def _ffmpeg_creationflags() -> int:
    """FFmpeg 子进程的 creationflags：Windows 下低优先级 + 不弹黑框，其它平台 0。

    仓库里其它 FFmpeg 子进程（``infra/ffmpeg.py``、``core/reframe.py`` 同族）
    都走 ``low_priority_flags()``；这里漏传过一次，Windows 上解码非 16k WAV
    会闪黑框并抢前台 CPU。
    """
    if not _is_windows():
        return 0
    try:
        from ..infra.resources import low_priority_flags
    except ImportError:  # pragma: no cover - 直接被当脚本执行时
        from video_workbench.infra.resources import low_priority_flags

    return int(low_priority_flags())


def _normalize_with_ffmpeg(path: str, ffmpeg_dir: str | None) -> Any:
    """用内置 FFmpeg 把任意音频转成 16k 单声道 s16le，直接读进内存。

    **为什么不落临时文件。** 走 ``pipe:1`` 省掉一次写盘 + 一次读盘，
    也免了清理残留文件的责任；实测 1 分钟音频的 stdout 只有约 1.9MB。
    """
    import numpy as np

    # 绝对导入：本文件被当脚本直接跑时（__package__ 为空）相对导入解析不了，
    # 而那时 sys.path 已经补上了仓库根。
    from video_workbench.infra.ffmpeg import find_binary

    binary = find_binary("ffmpeg", ffmpeg_dir)
    if not binary:
        raise RuntimeError(
            "缺少 FFmpeg，无法解码这段音频"
            f"（{Path(path).suffix or '未知格式'} 不是标准 16k 单声道 WAV）。"
            "请安装 FFmpeg 或把它放进内置目录后重试"
        )
    argv = [
        binary,
        "-nostdin",
        "-v",
        "error",
        "-i",
        path,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "s16le",
        "-acodec",
        "pcm_s16le",
        "pipe:1",
    ]
    try:
        proc = subprocess.run(
            argv, capture_output=True, check=False, creationflags=_ffmpeg_creationflags()
        )
    except OSError as exc:
        raise RuntimeError(f"调用 FFmpeg 失败：{exc}") from exc
    if proc.returncode != 0:
        detail = (proc.stderr or b"").decode("utf-8", "replace").strip()
        tail = detail.splitlines()[-1] if detail else f"退出码 {proc.returncode}"
        raise RuntimeError(f"FFmpeg 解码音频失败：{tail}")
    return np.frombuffer(proc.stdout, dtype=np.int16).astype(np.float32) / 32768.0


def load_audio(path: str, *, ffmpeg_dir: str | None = None) -> Any:
    """读音频，返回 float32 numpy 数组（16k 单声道）。

    标准 16k 单声道 16-bit PCM WAV 走标准库 ``wave``——零依赖、零子进程，
    也顺便省掉一次容器解析。其它形状（mp3/m4a/flac、44.1k、立体声 WAV）
    交给内置 FFmpeg 规整后从 ``pipe:1`` 读回，**不再把裸路径返回给上游**：
    faster-whisper 拿到路径就会走 PyAV 解码，而 PyAV 已经从发行版里剥离。

    只有在「不是标准 WAV」且「找不到 FFmpeg」时才抛错——那时候确实没有
    任何一条能解码的路。
    """
    import wave

    import numpy as np

    try:
        with wave.open(path, "rb") as handle:
            channels = handle.getnchannels()
            width = handle.getsampwidth()
            rate = handle.getframerate()
            frames = handle.readframes(handle.getnframes())
    except Exception:  # noqa: BLE001 —— 不是 wav 就走 FFmpeg
        return _normalize_with_ffmpeg(path, ffmpeg_dir)
    if width != 2 or channels != 1 or rate != 16000:
        return _normalize_with_ffmpeg(path, ffmpeg_dir)
    return np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0


def _new_model(model_cls: Any, model_path: str, device: str, compute_type: str) -> Any:
    """构造 WhisperModel，并把线程上限交给 CTranslate2。

    老版本 faster-whisper（以及测试里的假模型）不接受 cpu_threads 关键字时，
    退回三参数形式；进程级的 native_thread_env 仍会兜住 OpenMP/MKL 的线程数。
    """
    try:
        return model_cls(
            model_path, device=device, compute_type=compute_type, cpu_threads=_cpu_limit()
        )
    except TypeError as exc:
        if "cpu_threads" not in str(exc):
            raise
        return model_cls(model_path, device=device, compute_type=compute_type)


def transcribe(spec: dict[str, Any]) -> dict[str, Any]:
    """真正干活的地方。返回写入的摘要，异常交给 main 转成 error 事件。"""
    # 模型（CTranslate2/OpenMP/MKL）与它派生的 ffmpeg 子进程都从这里继承线程上限。
    _apply_native_thread_env()
    models_root = str(spec.get("models_root") or "")
    # 必须在建模型之前：DLL 搜索路径只影响之后加载的库。
    _register_cuda_dirs(models_root)
    # faster-whisper 在模块顶层无条件 ``import av``；发行版已剥离 PyAV，
    # 先把桩塞好它才能 import 成功（解码腿由内置 FFmpeg 顶上）。
    ensure_av_stub()
    from faster_whisper import WhisperModel

    audio = str(spec["audio"])
    model_path = str(spec["model_path"])
    language = str(spec.get("language") or "auto").strip()
    language = "" if language.lower() in ("auto", "") else language
    device, compute = _pick_device(
        str(spec.get("device") or "auto"), str(spec.get("compute_type") or "auto")
    )
    vad = bool(spec.get("vad", True))
    want_words = bool(spec.get("word_timestamps", True))
    duration_ms = int(spec.get("duration_ms") or 0)

    def load(dev: str, cpt: str) -> Any:
        return _new_model(WhisperModel, model_path, dev, cpt)

    probe_path = _probe_path(models_root)
    reason = _read_probe(probe_path)
    auto_device = str(spec.get("device") or "auto").lower() in ("", "auto")
    if auto_device and device == "cuda" and reason:
        emit({"event": "log", "message": f"上次 GPU 运行失败（{reason}），这次直接用 CPU"})
        device, compute = "cpu", "int8"

    state: dict[str, Any] = {"model": None, "device": device, "compute": compute}

    def ensure(dev: str, cpt: str) -> Any:
        """按设备懒加载。换设备才重载——CPU 与 GPU 的权重不能混用。"""
        if state["model"] is None or (state["device"], state["compute"]) != (dev, cpt):
            state["model"] = _new_model(WhisperModel, model_path, dev, cpt)
            state["device"], state["compute"] = dev, cpt
        return state["model"]

    emit({"event": "log", "message": f"加载模型 device={device} compute={compute}"})

    emit({"event": "progress", "progress": 0.02, "stage": "解码音频"})
    # ffmpeg_dir 只有在真给了目录时才作为关键字传下去：空串等于"按默认顺序找"，
    # 而 guardrails 那几条把 load_audio 换成了单参 lambda，无条件传关键字会把它们打红。
    _ffmpeg_dir = str(spec.get("ffmpeg_dir") or "")
    audio_input = load_audio(audio, ffmpeg_dir=_ffmpeg_dir) if _ffmpeg_dir else load_audio(audio)
    emit({"event": "log", "message": f"音频已载入内存 {len(audio_input) / 16000:.1f}s"})

    def consume(use_vad: bool) -> tuple[list[dict[str, Any]], Any, int]:
        model = ensure(str(state["device"]), str(state["compute"]))
        segments_iter, info = model.transcribe(
            audio_input,
            language=language or None,
            vad_filter=use_vad,
            word_timestamps=want_words,
            beam_size=int(spec.get("beam_size") or 5),
            condition_on_previous_text=False,  # 长视频上它会放大重复幻觉
        )
        total = duration_ms or _ms(getattr(info, "duration", 0))
        out: list[dict[str, Any]] = []
        last = 0.0
        for index, seg in enumerate(segments_iter, start=1):
            words: list[dict[str, Any]] = []
            for word in getattr(seg, "words", None) or []:
                text = str(getattr(word, "word", "") or "")
                if not text.strip():
                    continue
                words.append({"start_ms": _ms(word.start), "end_ms": _ms(word.end), "text": text})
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
                emit(
                    {
                        "event": "progress",
                        "progress": round(0.05 + ratio * 0.9, 3),
                        "stage": f"转录中 {len(out)} 段",
                        "text": str(seg.text or "").strip()[:80],
                    }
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
        emit({"event": "log", "message": f"GPU 运行失败（{type(exc).__name__}: {exc}），改用 CPU"})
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
        emit({"event": "log", "message": "VAD 判断整段没有语音，关闭 VAD 重跑一次"})
        notes.append("vad_fallback")
        segments, info, total_ms = consume(False)

    if not segments:
        emit({"event": "progress", "progress": 1.0, "stage": "未识别到语音"})
        return {
            "segments": [],
            "language": getattr(info, "language", language or ""),
            "duration_ms": total_ms,
            "elapsed_s": round(time.time() - started, 1),
            "device": state["device"],
            "compute_type": state["compute"],
            "notes": notes,
        }

    seq = 0
    for seg in segments:
        for word in seg["words"]:
            seq += 1
            word["seq"] = seq

    return {
        "segments": segments,
        "language": str(getattr(info, "language", language or "")),
        "language_probability": round(float(getattr(info, "language_probability", 0.0) or 0.0), 3),
        "duration_ms": total_ms,
        "elapsed_s": round(time.time() - started, 1),
        "device": state["device"],
        "compute_type": state["compute"],
        "notes": notes,
    }


def format_srt(segments: Iterable[dict[str, Any]]) -> str:
    """标准 SRT。时间码用逗号，且必须 ``HH:MM:SS,mmm``——写成点会被不少播放器拒。"""
    lines: list[str] = []
    for index, seg in enumerate(segments, start=1):
        text = str(seg.get("text") or "").strip()
        if not text:
            continue
        lines.append(str(index))
        lines.append(f"{_ts(seg.get('start_ms'))} --> {_ts(seg.get('end_ms'))}")
        lines.append(text)
        lines.append("")
    return "\n".join(lines) + ("\n" if lines else "")


def _ts(value: Any) -> str:
    total = max(0, int(value or 0))
    hours, rest = divmod(total, 3600_000)
    minutes, rest = divmod(rest, 60_000)
    seconds, millis = divmod(rest, 1000)
    return f"{hours:02d}:{minutes:02d}:{seconds:02d},{millis:03d}"


def main(argv: list[str] | None = None) -> int:
    args = list(argv if argv is not None else sys.argv[1:])
    if not args:
        emit({"event": "error", "code": "VALIDATION", "message": "缺少任务描述文件"})
        return 2
    try:
        spec = json.loads(Path(args[0]).read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        emit({"event": "error", "code": "VALIDATION", "message": f"任务描述读不出来：{exc}"})
        return 2

    try:
        result = transcribe(spec)
    except BaseException as exc:  # noqa: BLE001 —— 任何异常都要变成事件离开
        emit(
            {
                "event": "error",
                "code": "PROCESS_FAILED",
                "message": f"{type(exc).__name__}: {exc}",
                "detail": traceback.format_exc()[-4000:],
            }
        )
        return 1

    segments = result.get("segments") or []
    out_json = spec.get("out_json")
    out_srt = spec.get("out_srt")
    if out_json:
        payload = {
            "language": result.get("language"),
            "language_probability": result.get("language_probability", 0.0),
            "duration_ms": result.get("duration_ms", 0),
            "model": spec.get("model"),
            "device": result.get("device"),
            "compute_type": result.get("compute_type"),
            "notes": result.get("notes") or [],
            "segments": segments,
        }
        Path(out_json).parent.mkdir(parents=True, exist_ok=True)
        Path(out_json).write_text(
            json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    if out_srt:
        Path(out_srt).parent.mkdir(parents=True, exist_ok=True)
        Path(out_srt).write_text(format_srt(segments), encoding="utf-8")

    emit({"event": "progress", "progress": 1.0, "stage": "完成"})
    emit(
        {
            "event": "done",
            "result": {k: v for k, v in result.items() if k != "segments"}
            | {"segment_count": len(segments)},
        }
    )
    return 0


if __name__ == "__main__":  # pragma: no cover
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    raise SystemExit(main())
