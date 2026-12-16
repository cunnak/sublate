"""sherpa-onnx 的加载顺序与长音频切块（Phase 2）。

**这一层存在的理由是一条 P0 打包阻断级事故。** `_sherpa_onnx.pyd` 动态链接
`onnxruntime.dll`，而 Windows 的 DLL 搜索链里 System32 排得很前：那里躺着一份
**1.17.1**（Windows ML 自带）。抢到它就是一 import 即 `0xC0000005`，报错文本是
`API version [28] is not available, only [1, 17]`（决策档 D7.4 硬坑 ①）。
两条腿缺一不可，顺序也不能反：

1. **先 `import onnxruntime`**（现网 1.31.1）。它把 1.31.1 的 DLL 映射进本进程，
   之后 `_sherpa_onnx.pyd` 按名字找 `onnxruntime.dll` 时命中的是已加载的那一份。
2. **再把 `onnxruntime/capi` 挂进 DLL 搜索路径**。`_sherpa_onnx.pyd` 内部的
   `LoadLibrary` 只走 AddDllDirectory 注册过的目录；冻结态（`_MEIPASS` 布局）下
   光 import 不注册仍可能落回 System32。

读数出处（`Temp/asr-poc/logs/`）：`ort-dll-provenance.json`（不注册时 sherpa 拿到
1.17.1）、`ort-sherpa-coexist-ort_first.json`（先 import 后两边都 ok，DLL 来源是
venv 那一份）、`ort-system32-crash.json`（反例）。**不要**拿「DLL 文件在不在」当
判据：`ort-no-dll-dir-crash.json` 里删掉本地 DLL 之后进程照样 `rc=0` 成功，
说明这个读数与真实解析结果无关。

**为什么切块也住这里。** Parakeet 与 Qwen3 共用同一套「Silero VAD 切长段 +
单片 ≤ 20 s」的约束（D7.4 硬坑 ②③）。切块规则收一处，两个引擎就不会各写一份
「20 秒」然后各自漂移。

**为什么 numpy / onnxruntime / sherpa_onnx 全部函数内 import。** `asr_engines`
包在 `asr_worker` 的模块顶层被 import；只要这条链上有一个可选依赖在模块顶层
import 失败，连只跑 Whisper 的机器都会起不来。引擎的依赖只在真要用的时候拉。
"""

from __future__ import annotations

import ctypes
import os
import shutil
import sys
import tempfile
import uuid
from pathlib import Path
from typing import Any

#: 单片最长秒数。D7.4 硬坑 ③：Parakeet 的 max_speech_duration 必须守在 ≤ 20 s，
#: 120 s 长段会触发 transducer 提前截断，尾部整段丢失。Qwen3 侧同源（硬坑 ②）。
MAX_SPEECH_SECONDS = 20.0

#: 引擎与 VAD 共用的采样率。ffmpeg 规整腿本来就出 16k 单声道。
SAMPLE_RATE = 16000

#: 已经注册过的 DLL 目录。`os.add_dll_directory` 的返回值一旦被 GC 回收，
#: 那个目录就立刻从搜索链上消失——句柄必须留着，见 `_DLL_DIR_HANDLES`。
#: 句柄按路径去重：重复调用不会把同一个目录挂 N 次。
_DLL_DIR_HANDLES: list[Any] = []
_REGISTERED_DIRS: set[str] = set()


def _register_dll_dir(folder: Path) -> bool:
    """把一个目录挂进本进程的 DLL 搜索链。成功返回 True。

    失败一律不抛：注册不上还有「先 import onnxruntime」那条腿，把它变成异常
    只会让一台本来能跑的用户机器连 Whisper 都用不了。
    """
    if os.name != "nt":
        return False
    key = str(folder)
    if key in _REGISTERED_DIRS:
        return True
    add = getattr(os, "add_dll_directory", None)
    if add is None:  # pragma: no cover - 非 Windows
        return False
    try:
        handle = add(key)
    except (OSError, ValueError):
        return False
    _DLL_DIR_HANDLES.append(handle)
    _REGISTERED_DIRS.add(key)
    return True


def dll_search_dirs() -> list[Path]:
    """`onnxruntime/capi` 可能落的那几个目录，按优先级排。

    源码态只有第一个；冻结态（PyInstaller one-folder）多两个：`_MEIPASS` 下
    onnxruntime 的收集布局与 `capi` 子目录。全部列出来逐个试，比猜一个更省事。
    """
    dirs: list[Path] = []
    try:
        import onnxruntime
    except Exception:  # noqa: BLE001 —— 没装 onnxruntime 时这里只能返回空
        return dirs
    root = Path(str(getattr(onnxruntime, "__file__", "") or "")).parent
    if str(root) not in ("", "."):
        dirs.append(root / "capi")
    meipass = str(getattr(sys, "_MEIPASS", "") or "")
    if meipass:
        dirs.append(Path(meipass) / "onnxruntime" / "capi")
        dirs.append(Path(meipass) / "onnxruntime" / "lib" / "capi")
    return dirs


def ensure_sherpa_onnx() -> Any:
    """按正确顺序把 `sherpa_onnx` import 进来，返回那个模块。

    顺序是**结论，不是风格**：先 onnxruntime、后 sherpa。反过来的读数在
    `ort-sherpa-coexist-sherpa_first.json` 里。已经 import 过时本函数是纯查表
    （`sys.modules` 命中），重复调用零成本。
    """
    import onnxruntime  # noqa: F401  —— 必须先于 sherpa_onnx，理由见模块 docstring

    for folder in dll_search_dirs():
        if folder.is_dir():
            _register_dll_dir(folder)
    import sherpa_onnx

    return sherpa_onnx


def is_ascii_path(path: Any) -> bool:
    """这个路径能不能只靠 ASCII 表示。空值返回 False。"""
    text = str(path or "")
    if not text:
        return False
    try:
        text.encode("ascii")
    except (UnicodeEncodeError, LookupError):
        return False
    return True


def _short_path(path: str) -> str:
    """`GetShortPathNameW` 的 8.3 短路径；拿不到返回空串。

    短路径是 Windows 上最省事的一条 ASCII 化路线：不复制、不改名、马上可用。
    但它要求目标**已经存在**，而且磁盘上 8.3 名字可能被关掉（`fsutil 8dot3name`），
    所以它只是「先试一下」，不是保证。
    """
    if os.name != "nt":
        return ""
    try:
        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
    except Exception:  # noqa: BLE001 —— 受限环境里 windll 可能根本不可用
        return ""
    try:
        size = int(kernel32.GetShortPathNameW(str(path), None, 0))
        if size <= 0:
            return ""
        buffer = ctypes.create_unicode_buffer(size)
        if int(kernel32.GetShortPathNameW(str(path), buffer, size)) <= 0:
            return ""
        return str(buffer.value or "")
    except Exception:  # noqa: BLE001 —— 短路径是尽力而为
        return ""


#: 退让链最后一站落在 `%PUBLIC%` 下的子目录名。
PUBLIC_SPILL_NAME = "wb-asr-ascii-tmp"


def public_ascii_root() -> Path | None:
    """退让链的最后一站：一个**恒纯 ASCII** 的候选落点。

    只用 `%PUBLIC%`（Windows 上是 `C:\\Users\\Public`，路径本身不含用户名，所以
    中文账户名下也仍是纯 ASCII）。拿不到、或它自己也不纯 ASCII 时返回 None。

    **这里只做判断，不建目录。** 建目录是一次写盘，可能因为权限/沙箱失败；把它
    放在这个纯函数里，会让「这一站存在吗」和「这一刻写得进去吗」混成一个 None，
    于是调用方分不清是该继续退让还是该认输。真正的 mkdir 与 copy 在
    :func:`ascii_safe_path` 的第四步里做，失败就照常吞掉并返回原件。

    **不要换成「自己造一个 C:\\xxx」**：非管理员对盘符根没有写权限，那一步会
    从「路径带中文」变成「目录建不出来」，症状更像产品坏了。
    """
    if os.name != "nt":
        return None
    raw = str(os.environ.get("PUBLIC") or "").strip()
    if not raw or not is_ascii_path(raw):
        return None
    root = Path(raw) / PUBLIC_SPILL_NAME
    return root if is_ascii_path(str(root)) else None


def ascii_safe_path(
    path: Any,
    *,
    tmp_dir: Any = None,
    name: str = "",
    created: list[str] | None = None,
) -> str:
    """把一个路径尽量变成纯 ASCII。四步退让，全失败就返回原路径。

    **为什么需要它。** `bpe_vocab` / `hotwords_file` 只要路径里带中文，sherpa-onnx
    就报 `Open vocab file failed`（D7.4 硬坑 ③ 的后半段）。用户的 `models_root`
    常是「C:\\Users\\<中文名>\\视频\\模型」这种，所以热词腿必须先过这一关。

    四步：纯 ASCII 直返 → 8.3 短路径 → 复制到 `tmp_dir`（不给就自建临时目录）
    → 复制到 :func:`public_ascii_root`。

    **第四步为什么必须有。** 前三步全部依赖「临时目录本身是 ASCII」。中文账户名下
    `%TEMP%` 就是 `C:\\Users\\<中文名>\\AppData\\Local\\Temp`，而 8.3 短名可以被
    `fsutil 8dot3name set 1` 在整卷上关掉 —— 那时 `_short_path` 返回空，前两步全空，
    第三步复制出来的还是带中文的路径。这条退让链原来到此为止，等于「中文用户名 +
    关短名」的机器上热词腿必然失败，而失败现场是 `Open vocab file failed`，
    看起来像模型文件坏了。

    `created` 是**溢出登记簿**：当副本落在 `tmp_dir` **之外**（也就是第四步）时，
    把落点追加进去，让调用方在 `finally` 里删掉。前三步产生的副本仍在 `tmp_dir`
    下、由调用方整目录清掉，所以不登记——避免把「自己的临时目录」和「别人的公共
    目录」混成一堆。
    """
    raw = str(path or "")
    if not raw:
        return ""
    if is_ascii_path(raw):
        return raw
    short = _short_path(raw)
    if short and is_ascii_path(short):
        return short
    folder = Path(tmp_dir) if tmp_dir else Path(tempfile.mkdtemp(prefix="wb-asr-ascii-"))
    try:
        folder.mkdir(parents=True, exist_ok=True)
    except OSError:
        folder = None  # type: ignore[assignment]
    suffix = Path(raw).suffix or ""
    target_name = name or (uuid.uuid4().hex + suffix)
    if folder is not None:
        target = folder / target_name
        try:
            shutil.copyfile(raw, target)
        except OSError:
            target = None  # type: ignore[assignment]
        if target is not None:
            copied = str(target)
            if is_ascii_path(copied):
                return copied
            # 临时目录本身也可能带中文。先再试一次短路径。
            resc = _short_path(copied)
            if resc and is_ascii_path(resc):
                return resc
    # 最后一站：%PUBLIC% 下那份恒 ASCII 的目录。
    spill = public_ascii_root()
    if spill is not None:
        target = spill / target_name
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(raw, target)
        except OSError:
            target = None  # type: ignore[assignment]
        if target is not None and is_ascii_path(str(target)):
            if created is not None:
                created.append(str(target))
            return str(target)
    # 全都失败：返回原件。让 sherpa 自己报 `Open vocab file failed`，
    # 而不是在这里抛一个和模型文件无关的异常。
    return raw


def chunk_audio(
    audio: Any,
    *,
    max_speech_duration_s: float = MAX_SPEECH_SECONDS,
    sample_rate: int = SAMPLE_RATE,
    offset_s: float = 0.0,
) -> list[tuple[float, Any]]:
    """按定长切块。返回 ``[(起始秒, float32 片段)]``，时间顺序、无重叠。

    `offset_s` 是这块音频在**整段素材**里的起点：VAD 段内部再切的时候，
    片内相对时间必须叠加它，否则拼回全局时间轴会全体前移。
    """
    limit = max(1, int(round(float(max_speech_duration_s) * int(sample_rate))))
    total = int(len(audio))
    out: list[tuple[float, Any]] = []
    start = 0
    while start < total:
        stop = min(total, start + limit)
        out.append((round(float(offset_s) + start / float(sample_rate), 3), audio[start:stop]))
        start = stop
    return out


def _vad_spans(
    audio: Any,
    *,
    max_speech_duration_s: float,
    min_silence_duration_ms: int,
    min_speech_duration_ms: int,
    speech_pad_ms: int,
    sample_rate: int,
) -> list[tuple[float, float]]:
    """Silero VAD 的语音段，单位秒。

    用的是 faster-whisper 自带的那份 `silero_vad_v6.onnx`（随包内置，MIT），
    不额外下载 `silero-vad` 模型——同一个模型买两次没有意义，而且多一条
    「用户没下这个组件就跑不了」的失败路径。

    **必须先 `ensure_av_stub()`。** `faster_whisper/__init__.py` 会连带 import
    `faster_whisper.audio`，那个模块顶层无条件 `import av`；发行版已剥离 PyAV，
    没有桩连 import 都过不去。
    """
    from .whisper import ensure_av_stub

    ensure_av_stub()
    from faster_whisper.vad import VadOptions, get_speech_timestamps

    options = VadOptions(
        min_speech_duration_ms=int(min_speech_duration_ms),
        max_speech_duration_s=float(max_speech_duration_s),
        min_silence_duration_ms=int(min_silence_duration_ms),
        speech_pad_ms=int(speech_pad_ms),
    )
    chunks = get_speech_timestamps(audio, options, sampling_rate=int(sample_rate))
    spans: list[tuple[float, float]] = []
    for item in chunks or []:
        try:
            start = float(item.get("start", 0)) / float(sample_rate)
            stop = float(item.get("end", 0)) / float(sample_rate)
        except (TypeError, ValueError):
            continue
        start = max(0.0, start)
        stop = max(start, stop)
        if stop > start:
            spans.append((start, stop))
    return spans


def segment_speech_vad(
    audio: Any,
    *,
    vad: bool = True,
    max_speech_duration_s: float = MAX_SPEECH_SECONDS,
    min_silence_duration_ms: int = 600,
    min_speech_duration_ms: int = 250,
    speech_pad_ms: int = 200,
    sample_rate: int = SAMPLE_RATE,
) -> list[tuple[float, Any]]:
    """切出「可以喂给识别器」的音频片，每片 ≤ `max_speech_duration_s`。

    两段式：先 VAD 按静音切大段（`min_silence_duration_ms=600` 是 D7.4 硬坑 ③
    实测出来的值——0.3 s 会把 WER 从 2.49% 抬回 5.15%），再对每段做**二次定长
    切分**。二次切分不是冗余：VAD 的 max_speech 分支只在「最后一段静音」处切，
    连续说话超过 20 s 时它仍可能吐出一个超长段，而那正好是 transducer 提前截断的
    触发条件。硬保证只能靠自己再切一刀。

    `vad=False` 直接定长切块，供「VAD 判整段没语音」的回退腿使用。
    """
    if not vad:
        return chunk_audio(
            audio,
            max_speech_duration_s=max_speech_duration_s,
            sample_rate=sample_rate,
        )
    spans = _vad_spans(
        audio,
        max_speech_duration_s=max_speech_duration_s,
        min_silence_duration_ms=min_silence_duration_ms,
        min_speech_duration_ms=min_speech_duration_ms,
        speech_pad_ms=speech_pad_ms,
        sample_rate=sample_rate,
    )
    out: list[tuple[float, Any]] = []
    for start, stop in spans:
        piece = audio[int(start * sample_rate) : int(stop * sample_rate)]
        if len(piece) <= 0:
            continue
        out.extend(
            chunk_audio(
                piece,
                max_speech_duration_s=max_speech_duration_s,
                sample_rate=sample_rate,
                offset_s=start,
            )
        )
    return out
