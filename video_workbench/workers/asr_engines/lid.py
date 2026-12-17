"""原生 LID：调 ``crispasr.exe -dl --lid-full-recording`` 做语种识别。

**为什么整个重写。** 上一版靠 sherpa-onnx 的 ``SpokenLanguageIdentification``
跑 Whisper-tiny 的 encoder+decoder 两件套，自己切三个 10 秒窗口、自己过 VAD、
自己投票。CrispASR 的二进制本身就带 ``-dl``（detect language）与
``--lid-full-recording``，一次调用就扫完整段音频、按窗输出置信度。自己再切窗口
只会得到**同一份信息的两套实现**，而且那套还要带着 numpy + onnxruntime。

**模块顶层零重依赖。** 不 import numpy / onnxruntime / sherpa_onnx / tokenizers。
这条有常驻用例钉着（``test_asr_phase4a_routing_lid.py``）：LID 只是路由的一个
可选输入，它 import 失败绝不能让「只跑 Whisper 的机器」连 worker 都起不来。

**噪声窗必须滤掉。** 纯音乐 / 静音素材上 Whisper-tiny 会给出 ``la(0.26)``、
``km(0.31)`` 这类随机答案。实测样本 ``zh_bgm.wav``：16 票 ``la(0.26–0.68)`` 混着
4 票 ``zh(0.96–0.997)``——不设阈值时多数票会把这段中文判成老挝语。决策档 D3.1
第 4 条因此定死 ``p < 0.75`` 一律不进票箱，滤完只剩那 4 票中文，结论正确。

**永不抛异常。** 返回值恒为字典，失败写进 ``reason``。语种识别是「猜」，猜不出来
的代价应该是「按默认引擎继续」，而不是让整条转录链崩掉。
"""

from __future__ import annotations

import subprocess
import time
from pathlib import Path
from typing import Any, Callable

from ...infra import crispasr_runtime as rt
from ...infra import models as models_mod
from ...infra.resources import low_priority_flags
from . import crispasr_parser

#: LID 组件登记名（owner 是 ``infra/model_catalog.py`` 的 ``ModelSpec``，此处只引用）。
LID_COMPONENT_ID = "lid-whisper-tiny"

#: 置信度下限。低于它的窗口不进票箱（见模块 docstring 的实测样本）。
MIN_CONFIDENCE = 0.75

#: 中文系语种码。粤语用户要的是中文模型。
ZH_LIKE = ("zh", "yue")

#: 复用底座时优先试的 Whisper 模型名。``base`` 是五个主模型之一，用户大概率已经
#: 下过——复用它等于 **0 额外下载**，这是 ``resolve_lid_model`` 存在的主要理由。
_PREFERRED_REUSE = ("base",)


def _say(log: Callable[..., Any] | None, message: str) -> None:
    if log is None:
        return
    try:
        log(message)
    except Exception:  # noqa: BLE001 —— 日志写不出去不该影响识别
        pass


def _european_codes() -> tuple[str, ...]:
    """``infra/model_catalog._EUROPEAN`` 的只读视图；读不到返回空元组。

    **现取模块属性**，不用 ``from ... import _EUROPEAN``：别名在 import 期绑死，
    登记表后来加了语种下游也纹丝不动——那正是「单一 owner」退化成「两份值恰好
    相等」的形状。``core/asr_router.py`` 那边同一个理由，两处必须同源。
    """
    try:
        from ...infra import model_catalog as catalog_mod
    except Exception:  # noqa: BLE001 —— 登记表读不到不该让语种识别挂掉
        return ()
    table = getattr(catalog_mod, "_EUROPEAN", ())
    return tuple(str(item).strip().lower() for item in table if str(item).strip())


def _majority(values: list[str]) -> str:
    """出现次数最多的那个码；并列时取**先出现的**（保序，结果可复现）。"""
    counts: dict[str, int] = {}
    for item in values:
        counts[item] = counts.get(item, 0) + 1
    best = values[0]
    for item in values:
        if counts[item] > counts[best]:
            best = item
    return best


def aggregate(codes: Any) -> str:
    """把各窗口的语种票聚成一个结论。空串 = 不确定。

    规则逐字来自决策档 D4.3：

    * **任一票 zh / yue ⇒ ``"zh"``**。中英混杂素材里常出现 ``zh`` / ``en`` / ``zh``，
      按多数票会输给英文——而用户真正要的是中文模型。这里刻意用「任一」。
    * **全部票都是欧洲语 ⇒ 多数票那个具体码**，供路由层判定能否交给 Parakeet。
    * **非欧非中且票面一致 ⇒ 那个码**（日/韩等，路由层据此避开 Parakeet）。
    * 其余（无票、或跨语系分歧）⇒ ``""``，由路由层静默回退默认引擎。
    """
    values = [str(item or "").strip().lower() for item in (codes or [])]
    values = [item for item in values if item]
    if not values:
        return ""
    if any(item in ZH_LIKE for item in values):
        return "zh"
    european = _european_codes()
    if european and all(item in european for item in values):
        return _majority(values)
    unique = list(dict.fromkeys(values))
    return unique[0] if len(unique) == 1 else ""


def resolve_lid_model(models_root: Any) -> str:
    """决定用哪个 Whisper 权重做 LID。**优先复用已下载的 ``base``（0 额外下载）。**

    顺序：① 本地已下好的 ``base``；② 隐藏组件 ``lid-whisper-tiny``（74 MiB）。
    两条都没有返回空串，由调用方安静降级——为一个「猜语种」的动作去下 74 MB，
    用户点转录却发现要先等下载，那体验比不猜语种差得多。
    """
    root = str(models_root or "").strip()
    if not root:
        return ""
    for name in _PREFERRED_REUSE:
        try:
            if models_mod.is_downloaded(root, name):
                path = models_mod.model_file_path(root, name)
                if path.is_file():
                    return str(path)
        except Exception:  # noqa: BLE001 —— 登记表读不到不该让语种识别挂掉
            continue
    try:
        if models_mod.is_downloaded(root, LID_COMPONENT_ID):
            path = models_mod.model_file_path(root, LID_COMPONENT_ID)
            if path.is_file():
                return str(path)
    except Exception:  # noqa: BLE001
        return ""
    return ""


#: LID 的线程数。实测 300s 音频：CPU 无 ``-t`` 要 19.21s，Vulkan + ``-t 4`` 只要 2.18s。
LID_THREADS = 4


def _resolve_executable(models_root: Any) -> tuple[str, list[str]]:
    """LID 用的底座可执行文件与设备开关。返回 ``(executable, device_args)``。

    **优先 Vulkan，不是 CPU。** 实测同一段 300s ``zh_bgm.wav``：CPU 无 ``-t`` 耗时
    **19.21s**，Vulkan + ``-t 4`` 只要 **2.18s**（快 9 倍，票面完全一致）。LID 的超时是
    30s，按 CPU 那个速度，5 分钟音频已经吃掉 2/3 预算，10 分钟音频必然超时——
    而超时的后果是「静默不识别」，用户只会觉得语种判断时灵时不灵。

    没有可用 GPU（或只有 CPU 底座）时退回 CPU，并补 ``-t``：CPU 那条腿最大的浪费
    就是没指定线程数，让二进制自己猜。
    """
    root = str(models_root or "").strip()
    if not root:
        return "", []
    try:
        info = rt.resolve_active_runtime(root, requested_device="auto")
    except Exception:  # noqa: BLE001
        return "", []
    if not info.get("ok"):
        return "", []
    executable = str(info.get("executable") or "")
    if not executable:
        return "", []
    variant = str(info.get("variant") or "")
    devices = list(info.get("gpu_devices") or [])
    if variant == rt.VARIANT_VULKAN and devices:
        index = _pick_gpu_index(devices)
        if index >= 0:
            return executable, ["--gpu-backend", "vulkan", "-dev", str(index)]
    return executable, ["--gpu-backend", "cpu", "-ng"]


def _pick_gpu_index(devices: list[Any]) -> int:
    """独显优先、其次核显；没有设备返回 ``-1``。

    **复用同一个判据**：``crispasr.py`` 那边也是这个顺序。两处各写一份，
    迟早一处选独显一处选核显——而核显跑 GGUF 慢一个数量级，用户只会觉得「时快时慢」。
    """
    try:
        from .crispasr import _pick_gpu_index as shared
    except Exception:  # noqa: BLE001 —— 循环 import 兜底，绝不因它让 LID 崩掉
        shared = None
    if shared is not None:
        return shared(devices)
    for kind in ("gpu", "igpu"):
        for item in devices:
            if str((item or {}).get("kind") or "") == kind:
                try:
                    return int((item or {}).get("device_index") or 0)
                except (TypeError, ValueError):
                    return 0
    return -1


def _run_once(args: list[str], *, timeout: float, log: Callable[..., Any] | None, started: float):
    """跑一次子进程。超时返回 ``None``，起不来返回那个 ``OSError``。

    三种结果分开返回，是为了让调用方对「超时」与「起不来」给出不同的 ``reason``——
    把它们并成一个 ``None`` 会让排障时看不出到底是慢还是根本没有那个文件。
    """
    try:
        return subprocess.run(  # noqa: S603 —— 参数表全部来自本模块
            args,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=float(timeout),
            creationflags=low_priority_flags(),
            check=False,
        )
    except subprocess.TimeoutExpired:
        _say(log, f"语种识别超时（{timeout:.0f}s），按默认引擎继续")
        return None
    except OSError as exc:
        return exc


def _empty(reason: str, *, elapsed: float = 0.0) -> dict[str, Any]:
    return {
        "language": "",
        "votes": [],
        "windows": 0,
        "skipped": 0,
        "reason": reason,
        "elapsed_s": round(elapsed, 3),
    }


def detect_language(
    audio_path: Any,
    *,
    models_root: Any,
    log: Callable[..., Any] | None = None,
    timeout: float = 30.0,
    min_confidence: float = MIN_CONFIDENCE,
) -> dict[str, Any]:
    """跑一次原生 LID。**永不抛异常**，失败写进 ``reason``。

    命令行逐字遵守决策档 D3.1 第 1 条：``stdin=DEVNULL``、不传 ``--auto-download``、
    ``-m`` / ``--lid-model`` 传同一份绝对路径、``--lid-full-recording`` 让二进制自己
    扫完整段（它内部就是按窗做的，比我们在外面切准确）。
    """
    started = time.time()
    audio = str(audio_path or "").strip()
    if not audio or not Path(audio).is_file():
        return _empty("audio_missing")

    executable, device_args = _resolve_executable(models_root)
    if not executable:
        _say(log, "语种识别跳过：CrispASR 底座还没安装")
        return _empty("runtime_missing", elapsed=time.time() - started)

    model = resolve_lid_model(models_root)
    if not model:
        _say(log, "语种识别跳过：本地没有可用的 Whisper 权重（base 或 lid-whisper-tiny）")
        return _empty("model_missing", elapsed=time.time() - started)

    args = [
        executable,
        "--backend",
        "whisper",
        "-m",
        model,
        "--lid-model",
        model,
        "--lid-full-recording",
        "-dl",
        "-f",
        audio,
        "-t",
        str(LID_THREADS),
        *device_args,
    ]
    proc = _run_once(args, timeout=float(timeout), log=log, started=started)
    if proc is None:
        return _empty("timeout", elapsed=time.time() - started)
    if isinstance(proc, OSError):
        _say(log, f"语种识别起不来（{type(proc).__name__}: {proc}），按默认引擎继续")
        return _empty("spawn_failed", elapsed=time.time() - started)

    # **Vulkan 失败要降级重跑一次。** LID 是「猜」，猜不出来的代价是回退默认引擎；
    # 但「显卡这条腿在 LID 上跑不了」不该把整个识别判死——CPU 一定跑得动。
    if proc.returncode != 0 and device_args[:2] == ["--gpu-backend", "vulkan"]:
        _say(log, "语种识别的显卡加速失败，改用 CPU 重试")
        cpu_args = [item for item in args if item not in device_args] + [
            "--gpu-backend",
            "cpu",
            "-ng",
        ]
        retry = _run_once(cpu_args, timeout=float(timeout), log=log, started=started)
        if retry is not None and not isinstance(retry, OSError):
            proc = retry

    stderr_text = str(proc.stderr or "")
    # 有些版本的 ``-dl`` 把结果打到 stdout，两个都读——只读一边会在换版本时静默失效。
    combined = stderr_text + "\n" + str(proc.stdout or "")
    kept = crispasr_parser.parse_lid_stderr(combined, min_confidence=min_confidence)
    raw_lines = crispasr_parser.parse_lid_stderr(combined, min_confidence=0.0)
    skipped = max(0, len(raw_lines) - len(kept))

    if not kept:
        reason = "no_confident_window" if raw_lines else "no_output"
        if proc.returncode != 0:
            reason = "process_failed"
        _say(log, f"语种识别无确定结论（{len(raw_lines)} 个窗口，均低于置信度门槛）")
        result = _empty(reason, elapsed=time.time() - started)
        result["skipped"] = skipped
        result["windows"] = len(raw_lines)
        return result

    votes = kept
    language = aggregate([item.get("language") for item in votes])
    elapsed = time.time() - started
    result = {
        "language": language,
        "votes": votes,
        "windows": len(raw_lines),
        "skipped": skipped,
        "reason": "",
        "elapsed_s": round(elapsed, 3),
    }
    if language:
        detail = " / ".join(f"{item['language']}({item['confidence']:.2f})" for item in votes)
        _say(log, f"语种识别：{language}（{detail}，{elapsed:.2f}s）")
    else:
        _say(log, f"语种识别无确定结论（{len(votes)} 票分歧），按默认引擎继续")
    return result
