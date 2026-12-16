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
import traceback
from pathlib import Path
from typing import Any, Iterable

from .asr_engines import get_engine
from .asr_engines.base import EngineRuntime, normalize_segments

# 探针与 av 桩只服务 Whisper 那条腿，实现搬进了 asr_engines/whisper.py；这里按
# ``X as X`` 显式再导出，既有用例继续按 ``asr_worker._read_probe`` 那种写法调用。
from .asr_engines.whisper import (
    AV_STUB_MESSAGE as AV_STUB_MESSAGE,
    _AV_STUB_DUNDERS as _AV_STUB_DUNDERS,
    _av_stub_callable as _av_stub_callable,
    _av_stub_getattr as _av_stub_getattr,
    _env_signature as _env_signature,
    _new_model as _new_model,
    _probe_path as _probe_path,
    _read_probe as _read_probe,
    _write_probe as _write_probe,
    ensure_av_stub as ensure_av_stub,
)

# 允许 `python -m video_workbench.workers.asr_worker` 在任意 cwd 下跑
if __package__ in (None, ""):  # pragma: no cover - 直接被当脚本执行时
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))


def emit(payload: dict[str, Any]) -> None:
    """一行一个 JSON，立刻 flush——父进程是逐行读的，缓冲会把它卡死。"""
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _ms(seconds: float | int | None) -> int:
    """秒 → 整数毫秒。坏值按 0（与 ``asr_engines.base._clamp_ms`` 同口径）。"""
    return int(round(float(seconds or 0) * 1000))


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


#: 没写 ``engine`` 时用的引擎。与 ``config.TranscribeConfig.engine`` 的默认值同源。
DEFAULT_ENGINE = "faster-whisper"


def _runtime() -> EngineRuntime:
    """按**当时的模块全局**构造运行期能力。

    六个名字都是被既有用例 monkeypatch 过的（``test_asr_guardrails.py`` 把
    ``load_audio`` 换成单参 lambda、``test_asr_worker_cuda_path.py`` 打桩
    ``_register_cuda_dirs`` 依赖的那两个资源函数）。所以这里传**函数对象本身**，
    调用时才现取——那几条用例的写法靠的就是这一点。
    """
    return EngineRuntime(
        emit=emit,
        load_audio=load_audio,
        cpu_limit=_cpu_limit,
        register_cuda_dirs=_register_cuda_dirs,
        pick_device=_pick_device,
        apply_native_thread_env=_apply_native_thread_env,
    )


def transcribe(spec: dict[str, Any]) -> dict[str, Any]:
    """按 ``spec["engine"]`` 路由到具体引擎，并把段列表归一成统一契约。

    未注册的引擎抛 ``UNSUPPORTED``，**绝不静默落回 Whisper**：用户选了 Qwen3 却
    跑出 Whisper 的字幕，界面上一切正常，只有准确率悄悄掉了——这种错没人会去查。

    **归一化在这里做，不在引擎里做。** 三个引擎的词级时间戳形状不一样（Whisper 的
    ``word.word`` 带前导空格、Parakeet 的 SentencePiece 片段带 ``\u2581``、Qwen3
    自己完全不出时间戳），收在一处下游就零感知差异（决策档 D5.3）。引擎只负责
    "把自己的原生输出摊成 dict"，``seq`` / 时间戳钳制 / ``\u2581`` 剥离 / 空格规范
    全在这里统一——引擎各自实现一遍必然三份不一样。
    """
    name = str(spec.get("engine") or DEFAULT_ENGINE).strip() or DEFAULT_ENGINE
    result = get_engine(name).transcribe(spec, _runtime())
    if not isinstance(result, dict):
        return result
    segments = result.get("segments")
    if isinstance(segments, list):
        # 空列表也走一遍：成本是零，但"归一化到底跑没跑"从此只有一条路径可读。
        result = {**result, "segments": normalize_segments(segments)}
    return result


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
