"""CrispASR 统一执行器：一个子进程驱动 Whisper / Parakeet / Qwen3 三族。

**为什么三族共用一个引擎类。** 迁移前它们是三条完全不同的推理腿（CTranslate2 /
sherpa-onnx×2），各有各的依赖、设备选择与词级时间戳形状。CrispASR 把三族统一成
**同一个 ``crispasr.exe`` + 一个 GGUF 单文件**，差别只剩三件事：传哪些开关、词级
时间戳从哪来、热词走哪条路。收在一处，设备选择、进程管理、进度解析、崩溃降级
就只写一遍——三份实现必然三份不一样。

**红线（决策档 D3.1 第 1 条，逐条对应一次实测事故）：**

1. ``stdin=subprocess.DEVNULL``：不许二进制读到我们的管道，否则它会挂在那里等输入；
2. **绝不传 ``--auto-download``**：那会让一个离网用户的转录变成一次静默联网；
3. **恒定传 ``--lid-backend off``**：LID 走单独的显式调用（``lid.py``），混在转录里
   等于每次转录都多跑一遍语种识别；
4. ``-m`` / ``-vm`` / ``-am`` 一律传**绝对路径**，让「用哪个文件」在命令行上可读；
5. ``-ojf`` + ``-of``：要 JSON 输出，输出前缀用绝对路径。

**Vulkan 运行期熔断保险丝。** ``--diagnostics`` 探活通过不代表每次推理都能跑：
驱动更新、显存被别的进程占满、着色器编译失败，都只在**真推理**时炸。所以跑
``vulkan`` 变体异常退出时先置熔断标志，再**当场切 ``cpu`` 重试一次**。用户看到的
是一次「降级后仍然成功」的转录，而不是「显卡加速坏了」的错误弹窗。跑成功则写
``mark_vulkan_warmup_done``——那是「首次预热提示」该不该显示的**唯一**依据。

**无 AVX2 的退出码。** ``cpu`` 变体要求 AVX2，老机器上它会以 Windows 非法指令码
退出（``0xC000001D`` = ``-1073741795`` / ``3221225477``）。那不是崩溃，是「这个二进制
跑不了这台机器」，必须切 ``cpu-legacy`` 而不是报一个看不懂的进程错误。
"""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any

from ...app.errors import WBError
from ...core.downloader import kill_tree
from ...infra import crispasr_runtime as rt
from ...infra import models as models_mod
from ...infra.resources import low_priority_flags
from . import crispasr_parser
from .base import EngineRuntime, register_engine

#: 引擎注册名。与 ``config.ASR_ENGINES`` / ``model_catalog.ENGINE_*`` 同源。
ENGINE_WHISPER = "whisper"
ENGINE_PARAKEET = "parakeet"
ENGINE_QWEN3 = "qwen3-asr"

#: Windows 非法指令退出码（无 AVX2 的 ``cpu`` 变体会这样死）。
#: 两个值都是同一个 ``0xC000001D``：有符号 / 无符号两种读法。
ILLEGAL_INSTRUCTION_CODES = (-1073741795, 3221225477)

#: ``--backend`` 的取值。**必须显式传。**
#:
#: 实测：不传时 whisper.cpp 的旧 JSON 写出器会在 ``tokens[].text`` 里吐出**非法 UTF-8
#: 裸字节**，``read_text(encoding="utf-8")`` 当场 ``UnicodeDecodeError``。显式传之后三族
#: 统一输出合法 UTF-8 的 ``{"crispasr": {...}, "transcription": [...]}``，且 Whisper 仍保留
#: ``flash_attn=1`` 与毫秒 ``tokens[]``。
_BACKEND_ARG = {ENGINE_WHISPER: "whisper", ENGINE_PARAKEET: "parakeet", ENGINE_QWEN3: "qwen3"}

#: ``-dtw`` 的模型名。whisper.cpp 按模型尺寸选 DTW 头，**拼错会静默不给时间戳**。
_DTW_BY_MODEL = {"large-v3-turbo": "large.v3.turbo", "base": "base"}

#: Qwen3 热词硬上限（D3.1 第 3 条）：``--context`` 会挤占 ``max_total_len``，超限直接
#: 截断音频。实测 80 词 / 519 字时尾段 56 字全部丢词级对齐。
QWEN3_MAX_ITEMS = 20
QWEN3_MAX_CHARS = 100

#: Whisper 热词字符上限。``--prompt`` 越长越容易把模型带进幻觉。
WHISPER_MAX_CHARS = 200

#: stderr 只留尾部这么多行：崩溃时真正有用的是最后几行，全留会吃掉内存。
_TAIL_LINES = 200


# ------------------------------------------------------------------ 参数组装


def _pick_gpu_index(devices: list[dict[str, Any]]) -> int:
    """挑一个 GPU 设备索引：**独显优先，其次核显**。

    实测输出里 ``kind`` 是 ``gpu``（独显）或 ``igpu``（核显）。笔记本同时有两者时必须
    选独显——核显跑 GGUF 推理慢一个数量级，而用户看到的只是「怎么这么慢」。
    没有设备返回 ``-1``，由调用方决定报错。
    """
    for kind in ("gpu", "igpu"):
        for item in devices:
            if str(item.get("kind") or "") == kind:
                try:
                    return int(item.get("device_index") or 0)
                except (TypeError, ValueError):
                    return 0
    return -1


def _hotword_items(hotwords: Any) -> list[str]:
    """热词归一：去空、去重、保序。**条数与字符上限由各自引擎自己截。**"""
    if isinstance(hotwords, str):
        raw: list[Any] = hotwords.replace("\n", ",").split(",")
    elif isinstance(hotwords, (list, tuple, set)):
        raw = list(hotwords)
    else:
        return []
    seen: set[str] = set()
    out: list[str] = []
    for item in raw:
        text = str(item or "").strip()
        if not text or text in seen:
            continue
        seen.add(text)
        out.append(text)
    return out


def _qwen3_context(hotwords: Any) -> str:
    """Qwen3 的 ``--context``：逗号连接，**严格截断到 ≤ 20 词 / ≤ 100 字**。

    按条边界退让：宁可变短也不切出半个词——半个词会变成模型的一个真实提示，
    而那个提示根本不是用户的术语，比不给热词更糟。
    """
    kept: list[str] = []
    used = 0
    for item in _hotword_items(hotwords):
        if len(kept) >= QWEN3_MAX_ITEMS:
            break
        extra = len(item) + (1 if kept else 0)
        if used + extra > QWEN3_MAX_CHARS:
            break
        kept.append(item)
        used += extra
    return ",".join(kept)


def _whisper_prompt(hotwords: Any) -> str:
    """Whisper 的 ``--prompt``：尽力而为，超限按条边界截到 200 字。"""
    joined = ", ".join(_hotword_items(hotwords))
    if len(joined) <= WHISPER_MAX_CHARS:
        return joined
    head, sep, _tail = joined[:WHISPER_MAX_CHARS].rpartition(", ")
    return head if (sep and head) else joined[:WHISPER_MAX_CHARS].rstrip(" ,")


def _canonical_model(raw: Any) -> str:
    """把模型名折成规范名。``large-v3`` / ``turbo`` / ``tiny`` 这类老别名先过登记表。

    不归一的后果是 ``-dtw`` 静默不传：``_DTW_BY_MODEL`` 只认 ``large-v3-turbo`` 与
    ``base`` 两个键，老配置里的 ``turbo`` 查不到，于是**词级时间戳整段消失**而命令
    看起来一切正常。登记表读不到时退回原串——不能因为归一失败就不传参。
    """
    key = str(raw or "").strip()
    if not key:
        return ""
    try:
        return models_mod.spec(key).name
    except WBError:
        return key


def _companion_file(spec: dict[str, Any], cid: str) -> str:
    """伴生组件的单文件绝对路径；不在位返回空串。"""
    files = spec.get("companion_files")
    if isinstance(files, dict):
        got = str(files.get(cid) or "").strip()
        if got and Path(got).is_file():
            return got
    models_root = str(spec.get("models_root") or "")
    if not models_root:
        return ""
    try:
        path = models_mod.model_file_path(models_root, cid)
    except WBError:
        return ""
    return str(path) if path.is_file() else ""


def _require_companion(spec: dict[str, Any], cid: str, *, why: str) -> str:
    """必须存在的伴生文件。缺失抛 ``DEPENDENCY_MISSING``，**绝不静默跳过**。

    静默跳过的后果是 Qwen3 在没有 VAD 的情况下跑纯音乐素材然后复读热词 9 遍
    （实测），或者在没有 Aligner 的情况下给一份没有词级时间轴的字幕——两种都是
    「界面上一切正常，输出悄悄不对」。
    """
    path = _companion_file(spec, cid)
    if path:
        return path
    root = str(spec.get("models_root") or "")
    raise WBError(
        "DEPENDENCY_MISSING",
        f"{why}需要 {cid}，但本地没有这个文件",
        f"到设置页重新下载该模型（会一并拉取伴生组件），或手动放到 "
        f"{models_mod.model_dir(root, cid) if root else cid}",
    )


def build_crispasr_command(
    spec: dict[str, Any],
    runtime_info: dict[str, Any],
    *,
    out_prefix: str,
) -> list[str]:
    """组装完整命令行。**这是全部红线的唯一落点**，单测直接喂它。"""
    engine = str(spec.get("engine") or ENGINE_WHISPER).strip().lower()
    executable = str(runtime_info.get("executable") or "")
    if not executable:
        raise WBError("DEPENDENCY_MISSING", "CrispASR 底座未安装", "到设置页安装推理底座")
    model_file = str(spec.get("model_file") or "").strip()
    if not model_file:
        raise WBError("VALIDATION", "缺少模型文件路径")
    audio = str(spec.get("audio") or "").strip()
    if not audio:
        raise WBError("VALIDATION", "缺少音频路径")

    threads = int(spec.get("threads") or 0) or 4
    args: list[str] = [
        executable,
        # **恒定显式传**（见 ``_BACKEND_ARG`` 的实测理由）。
        "--backend",
        _BACKEND_ARG.get(engine, "whisper"),
        "-m",
        model_file,
        "-f",
        audio,
        "-ojf",
        "-of",
        out_prefix,
        "-t",
        str(max(1, threads)),
        # **恒定**打开逐片进度输出（stderr 吐 ``crispasr: progress = NN% (i/N slices)``）。
        "-pp",
        # **恒定**关掉内置 LID：语种识别是单独的一次显式调用（D3.1 第 1 条）。
        "--lid-backend",
        "off",
    ]

    variant = str(runtime_info.get("variant") or "")
    requested = str(spec.get("device") or "auto").strip().lower()
    if variant == rt.VARIANT_VULKAN and requested != "cpu":
        index = _pick_gpu_index(list(runtime_info.get("gpu_devices") or []))
        if index < 0:
            raise WBError(
                "DEPENDENCY_MISSING",
                "显卡加速底座已就绪，但没有枚举到可用显卡",
                "到设置页点「重新检测」；或把设备改成「仅 CPU」并安装 CPU 底座",
            )
        args += ["--gpu-backend", "vulkan", "-dev", str(index)]
    else:
        args += ["--gpu-backend", "cpu", "-ng"]

    language = str(spec.get("language") or "").strip()
    if language and language.lower() != "auto":
        args += ["-l", language]

    vad = bool(spec.get("vad", True))
    want_words = bool(spec.get("word_timestamps", True))

    if engine == ENGINE_PARAKEET:
        if vad:
            silero = _companion_file(spec, "silero-vad")
            if silero:
                args += ["--vad", "-vm", silero]
        # **绝不传 ``--hotwords`` / ``--context``**：实测 Parakeet 不消费它们。
        return args

    if engine == ENGINE_QWEN3:
        # **强制** Silero VAD：实测 ``-vm webrtc`` 会把 255s 纯 BGM 全判成人声并
        # 复读热词 9 遍，而 ``ggml-silero-v5.1.2.bin`` 100% 消除。
        args += ["--vad", "-vm", _require_companion(spec, "silero-vad", why="Qwen3 转录")]
        if want_words:
            args += [
                "-am",
                _require_companion(spec, "qwen3-forced-aligner-0.6b", why="词级时间戳"),
            ]
        context = _qwen3_context(spec.get("hotwords"))
        if context:
            # **走 ``--context``，绝不走 ``--hotwords``**：后者会吐英文引导句。
            args += ["--context", context]
        return args

    if want_words:
        dtw = _DTW_BY_MODEL.get(_canonical_model(spec.get("model")))
        if dtw:
            args += ["-dtw", dtw]
    if vad:
        silero = _companion_file(spec, "silero-vad")
        if silero:
            args += ["--vad", "-vm", silero]
    prompt = _whisper_prompt(spec.get("hotwords"))
    if prompt:
        args += ["--prompt", prompt]
    return args


# ------------------------------------------------------------------ 执行腿


class CrispASREngine:
    """CrispASR 的统一执行器。``family`` 决定传哪些开关（见 ``build_crispasr_command``）。"""

    def __init__(self, family: str = ENGINE_WHISPER) -> None:
        self.family = str(family or ENGINE_WHISPER).strip().lower()
        self.name = self.family

    def transcribe(self, spec: dict[str, Any], runtime: EngineRuntime) -> dict[str, Any]:
        models_root = str(spec.get("models_root") or "")
        info = rt.resolve_active_runtime(
            models_root, requested_device=str(spec.get("device") or "auto")
        )
        if not info.get("ok"):
            raise WBError(
                "DEPENDENCY_MISSING",
                "CrispASR 推理底座还没安装",
                "\n".join(
                    [
                        str(info.get("reason") or "").strip(),
                        "到设置页点「安装推理底座」，或手动导入本地压缩包",
                    ]
                ).strip(),
            )
        # **预热提示整次调用最多出一条。** 真机跑 Vulkan 时 stderr 里每行含
        # ``vulkan`` 的日志都会命中 ``parse_progress_line`` 的「显卡加速预热」阶段，
        # 而那个阶段挂着 ``warmup_hint``——实测 1 秒内同一句话被记了 9 次，把
        # 真正的错误行全冲出了视野。这里用一个只活在本次 ``transcribe`` 里的
        # 闸门收口：允许出现的条件只有「``needs_warmup_hint`` 为真（还没预热过）」，
        # 且一旦出过一条（启动前那条或 stderr 第一条）就永不再出。
        #
        # 不挂在 ``self`` 上：引擎实例是模块级注册的**单例**（``register_engine``），
        # 挂在实例上会让「本进程第一次转录」把闸门关死，后续所有转录都不再提示。
        warmup: dict[str, bool] = {
            "allowed": bool(info.get("needs_warmup_hint")),
            "emitted": False,
        }
        if warmup["allowed"]:
            runtime.log(crispasr_parser.WARMUP_HINT)
            warmup["emitted"] = True

        started = time.time()
        workdir = self._workdir(spec)
        try:
            out_prefix = str(workdir / "out")
            args = self._args(spec, info, out_prefix, runtime)
            rc, err, spent = self._run(args, runtime, spec, warmup)
            if rc != 0:
                rc, err, spent, info = self._recover(
                    rc, err, spent, info, spec, runtime, out_prefix, warmup
                )
            payload = self._read_output(str(workdir), err)
            segments = crispasr_parser.parse_crispasr_json(
                payload,
                backend=self.family,
                word_timestamps=bool(spec.get("word_timestamps", True)),
            )
        finally:
            shutil.rmtree(workdir, ignore_errors=True)

        language, language_p = crispasr_parser.extract_language(
            payload, err, fallback=str(spec.get("language") or "")
        )

        if info.get("variant") == rt.VARIANT_VULKAN:
            # **只在真的跑完之后**置位：这条标志决定「首次预热提示」还显不显示，
            # 凭「装了 vulkan 变体」推断会让提示永远不出现。
            try:
                rt.mark_vulkan_warmup_done(models_root)
            except OSError:
                pass

        return {
            "segments": segments,
            # 真实 CrispASR 把语言放在 ``payload["crispasr"]["language"]``；自动检测时那里
            # 是字面量 ``"auto"``，真结果与概率只打在 stderr。靠 extract_language 两处都读。
            "language": language,
            "language_probability": language_p,
            "duration_ms": int(spec.get("duration_ms") or 0),
            "device": "vulkan" if info.get("variant") == rt.VARIANT_VULKAN else "cpu",
            "compute_type": "",
            "notes": [f"crispasr:{info.get('variant')}"] if info.get("variant") else [],
            "elapsed_s": round(spent, 3),
            "started_at": started,
        }

    # -- 内部 -------------------------------------------------------------

    def _args(
        self,
        spec: dict[str, Any],
        info: dict[str, Any],
        out_prefix: str,
        runtime: EngineRuntime,
    ) -> list[str]:
        return build_crispasr_command(
            {
                **spec,
                "engine": self.family,
                "model_file": self._model_file(spec),
                "threads": self._threads(runtime),
            },
            info,
            out_prefix=out_prefix,
        )

    def _model_file(self, spec: dict[str, Any]) -> str:
        """模型单文件路径。优先用调用方给的，其次按 ``models_root + model`` 现推。"""
        given = str(spec.get("model_file") or "").strip()
        if given and Path(given).is_file():
            return given
        models_root = str(spec.get("models_root") or "")
        model = str(spec.get("model") or "").strip()
        if models_root and model:
            try:
                path = models_mod.model_file_path(models_root, model)
            except WBError:
                path = None
            if path is not None and path.is_file():
                return str(path)
        raise WBError(
            "DEPENDENCY_MISSING",
            f"模型文件不在位：{model or '（未指定）'}",
            "到设置页点下载，或用「导入本地模型」把它收进来",
        )

    def _workdir(self, spec: dict[str, Any]) -> Path:
        """建一个临时工作目录，**优先落在我们自己的路径旁边**。

        实测：受限 ``%TEMP%``（被打低完整性标签）下 ``crispasr.exe`` 报
        ``cannot write JSON``——它写不进去，而我们读到的是「没有产出识别结果」。
        所以依次试：``out_json`` 的父目录 → 音频的父目录 → 系统临时区。

        用普通 ``mkdir`` + ``finally`` 里的 ``rmtree``，不用 ``TemporaryDirectory``：
        后者在 Windows 上会按 ``0o700`` 建目录，继承的 ACE 会被剥掉（同一个坑）。
        """
        candidates: list[Path] = []
        for raw in (spec.get("out_json"), spec.get("audio")):
            text = str(raw or "").strip()
            if text:
                candidates.append(Path(text).parent)
        candidates.append(Path(tempfile.gettempdir()))
        for parent in candidates:
            try:
                parent.mkdir(parents=True, exist_ok=True)
                workdir = parent / f".crispasr-{uuid.uuid4().hex[:12]}"
                workdir.mkdir()
                return workdir
            except OSError:
                continue
        raise WBError(
            "PROCESS_FAILED",
            "找不到可写的临时目录",
            "音频目录与系统临时区都写不进去，请检查磁盘权限或换一个输出位置",
        )

    def _threads(self, runtime: EngineRuntime) -> int:
        if runtime.cpu_limit is None:
            return 4
        try:
            return max(1, int(runtime.cpu_limit()))
        except Exception:  # noqa: BLE001 —— 线程闸门读不到不该让转录挂掉
            return 4

    def _run(
        self,
        args: list[str],
        runtime: EngineRuntime,
        spec: dict[str, Any],
        warmup: dict[str, bool] | None = None,
    ) -> tuple[int, str, float]:
        """跑一次子进程，边读 stderr 边推阶段进度。

        ``warmup`` 是本次 ``transcribe`` 的预热提示闸门（见调用点）。传 ``None``
        时退化成「不提示」——重试腿不会重新开闸，那正是我们要的：CPU 重试本来
        就不该再讲一遍显卡预热。
        """
        started = time.time()
        tail: list[str] = []
        duration_ms = int(spec.get("duration_ms") or 0)
        try:
            proc = subprocess.Popen(  # noqa: S603 —— 参数表全部来自本模块
                args,
                stdin=subprocess.DEVNULL,
                # **必须 DEVNULL，不能 PIPE。** 实测 crispasr.exe 把全部识别正文打印到
                # stdout；只读 stderr 不读它，长视频超过管道缓冲（Windows 约 64 KB）后
                # 子进程写阻塞、我们读阻塞，**永久死锁**。结果只从 ``-of`` 的 JSON 读。
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                creationflags=low_priority_flags(),
            )
        except OSError as exc:
            raise WBError(
                "PROCESS_FAILED",
                "CrispASR 起不来",
                f"{type(exc).__name__}: {exc}\n{args[0]}",
            ) from exc

        try:
            assert proc.stderr is not None
            high_water = 0.0
            last_stage = ""
            for line in proc.stderr:
                tail.append(line)
                if len(tail) > _TAIL_LINES:
                    del tail[0]
                stage = crispasr_parser.parse_progress_line(line)
                if stage is None:
                    continue
                # 同一个「显卡加速预热」阶段在 stderr 里会连出十几行，每一行都带着
                # 同一句 ``warmup_hint``。整次调用只放行一条，且**只在预热还没做过时**
                # 才放：``allowed`` 与 ``emitted`` 是两个条件，只查 ``emitted`` 会让
                # 「已预热过的机器」照样从 stderr 漏出那条提示（``emitted`` 一直是 False）。
                if (
                    stage.get("warmup_hint")
                    and warmup is not None
                    and warmup["allowed"]
                    and not warmup["emitted"]
                ):
                    runtime.log(stage["warmup_hint"])
                    warmup["emitted"] = True
                base = float(stage["progress"])
                if not stage.get("exact") and duration_ms > 0:
                    ratio = min(1.0, (time.time() - started) / max(1.0, duration_ms / 1000.0))
                    base = min(0.98, base + ratio * 0.05)
                next_progress = round(min(0.98, base), 3)
                # 单调不回退：Qwen3 首片初始化对齐器时会再次打印 ``Vulkan0``，
                # 不拦住就会把已经走到 33% 的进度条拽回 15%（显卡加速预热）。
                if next_progress < high_water:
                    continue
                stage_name = str(stage["stage"])
                if next_progress == high_water and stage_name == last_stage:
                    continue
                high_water = next_progress
                last_stage = stage_name
                runtime.progress(next_progress, stage_name)
            rc = proc.wait()
        finally:
            if proc.poll() is None:
                kill_tree(proc.pid)
                proc.wait()
        return int(rc), "".join(tail), time.time() - started

    def _recover(
        self,
        rc: int,
        err: str,
        spent: float,
        info: dict[str, Any],
        spec: dict[str, Any],
        runtime: EngineRuntime,
        out_prefix: str,
        warmup: dict[str, bool] | None = None,
    ) -> tuple[int, str, float, dict[str, Any]]:
        """异常退出的两条自愈腿：Vulkan 熔断切 CPU、无 AVX2 切 cpu-legacy。"""
        models_root = str(spec.get("models_root") or "")
        variant = str(info.get("variant") or "")
        requested = str(spec.get("device") or "auto").strip().lower()
        lines = [item for item in err.strip().splitlines() if item.strip()]
        reason = (lines[-1] if lines else f"退出码 {rc}")[:300]

        # **只有真的动了 GPU 才算 Vulkan 故障。** 用户显式选「仅 CPU」时，命令实际是
        # ``--gpu-backend cpu -ng``——一次 CPU 推理失败跟显卡毫无关系。此时若照旧熔断，
        # 只装了 vulkan 底座的机器会被永久打上「显卡不可用」，而原因是一次 CPU 失败。
        used_vulkan_gpu = variant == rt.VARIANT_VULKAN and requested != "cpu"

        if used_vulkan_gpu:
            # 真推理阶段的 Vulkan 失败没有稳定错误码，驱动/显存/着色器三类都长成
            # 普通非零退出。误判的代价只是多跑一次 CPU（用户仍拿到字幕），漏判的
            # 代价是每次转录都失败——所以判据故意放宽到「vulkan 变体且非零退出」。
            try:
                rt.mark_vulkan_unhealthy(models_root, reason)
            except OSError:
                pass
            cpu = rt.is_variant_installed(models_root, rt.VARIANT_CPU)
            legacy = rt.is_variant_installed(models_root, rt.VARIANT_CPU_LEGACY)
            if not cpu and not legacy:
                raise WBError(
                    "PROCESS_FAILED",
                    "显卡加速跑不起来，而本地没有 CPU 底座",
                    f"退出码 {rc}；{reason}\n"
                    "到设置页安装 9.55 MB 的 CPU 底座后重试（会自动继续用 CPU）",
                )
            fallback = rt.VARIANT_CPU if cpu else rt.VARIANT_CPU_LEGACY
            runtime.log(f"显卡加速失败（{reason}），已切换到 {fallback} 重试")
            return self._retry_on(fallback, rc, spent, info, spec, runtime, out_prefix, warmup)

        if variant == rt.VARIANT_CPU and rc in ILLEGAL_INSTRUCTION_CODES:
            # 无 AVX2：这不是崩溃，是「这个二进制跑不了这台机器」。
            if rt.is_variant_installed(models_root, rt.VARIANT_CPU_LEGACY):
                runtime.log("这台机器的 CPU 不支持 AVX2，已切换到兼容版底座")
                return self._retry_on(
                    rt.VARIANT_CPU_LEGACY,
                    rc,
                    spent,
                    info,
                    spec,
                    runtime,
                    out_prefix,
                    warmup,
                )
            raise WBError(
                "PROCESS_FAILED",
                "这台机器的 CPU 不支持 AVX2，标准 CPU 底座跑不了",
                f"退出码 {rc}\n到设置页安装「CPU 兼容版」底座（9 MB，不需要 AVX2）",
            )

        raise WBError(
            "PROCESS_FAILED",
            "CrispASR 转录失败",
            "\n".join([f"退出码 {rc}"] + lines[-5:]),
        )

    def _retry_on(
        self,
        variant: str,
        rc: int,
        spent: float,
        info: dict[str, Any],
        spec: dict[str, Any],
        runtime: EngineRuntime,
        out_prefix: str,
        warmup: dict[str, bool] | None = None,
    ) -> tuple[int, str, float, dict[str, Any]]:
        """在指定变体上重跑一次。失败原样返回，由调用方统一收口成错误。

        ``warmup`` 原样带过去：重试多半是降级到 CPU，那条腿不该重新打开显卡预热
        提示；即便重试仍在 vulkan 上，同一次 ``transcribe`` 也只讲一遍。
        """
        models_root = str(spec.get("models_root") or "")
        next_info = rt.resolve_active_runtime(models_root, requested_device="cpu")
        if not next_info.get("ok") or next_info.get("variant") != variant:
            next_info = {
                **info,
                "variant": variant,
                "executable": str(rt.executable_path(models_root, variant)),
                "gpu_devices": [],
            }
        args = self._args(spec, next_info, out_prefix, runtime)
        new_rc, new_err, more = self._run(args, runtime, spec, warmup)
        if new_rc != 0:
            tail = [item for item in new_err.strip().splitlines() if item.strip()]
            raise WBError(
                "PROCESS_FAILED",
                f"CrispASR 转录失败（{variant} 变体）",
                "\n".join([f"退出码 {new_rc}（首次退出码 {rc}）"] + tail[-5:]),
            )
        return new_rc, new_err, spent + more, next_info

    def _read_output(self, workdir: str, err: str) -> dict[str, Any]:
        """读回 ``-ojf`` 产出的 JSON。缺文件时按 stderr 判「是不是压根没识别到」。"""
        target = Path(workdir) / "out.json"
        if not target.is_file():
            # ``-ojf`` 的落盘名在不同版本里有过变体；扫一遍目录比钉死名字稳。
            candidates = sorted(Path(workdir).glob("*.json"))
            target = candidates[0] if candidates else target
        if not target.is_file():
            lowered = (err or "").lower()
            if (
                "no speech detected" in lowered
                or "final speech segments after filtering: 0" in lowered
            ):
                # 纯音乐/静音片经 Silero VAD 过滤后，CrispASR 会打印 warning 并正常退出 0、
                # 不落 JSON；按空字幕收口（上游 transcriber 记为「未识别到语音」），绝不判崩。
                return {"transcription": []}
            lines = [item for item in err.strip().splitlines() if item.strip()]
            raise WBError(
                "PROCESS_FAILED",
                "CrispASR 没有产出识别结果",
                "\n".join(["输出目录里没有 JSON 文件"] + lines[-5:]),
            )
        try:
            # ``errors="replace"``：坏字节不该把整次转录判死。真正的原因已经在源头
            # 修掉（恒定传 ``--backend``），这里只是纵深防御——真遇到时宁可有一个
            # 替换字符，也不要让用户丢掉整段字幕。
            return json.loads(target.read_text(encoding="utf-8", errors="replace"))
        except (OSError, ValueError) as exc:
            raise WBError(
                "PROCESS_FAILED",
                "识别结果读不出来",
                f"{type(exc).__name__}: {exc}",
            ) from exc


def _register_all() -> None:
    """把三族登记进注册表，并保留 ``faster-whisper`` 的过渡别名。

    别名指向 ``CrispASREngine("whisper")`` 的**实例**，不是另建一个类：配置里残留
    ``faster-whisper`` 的机器必须跑出新引擎的行为，否则「改了配置反而退回旧实现」
    ——那种不对称比两边都错更难查。
    """
    register_engine(ENGINE_WHISPER, CrispASREngine(ENGINE_WHISPER))
    register_engine(ENGINE_PARAKEET, CrispASREngine(ENGINE_PARAKEET))
    register_engine(ENGINE_QWEN3, CrispASREngine(ENGINE_QWEN3))
    register_engine("faster-whisper", CrispASREngine(ENGINE_WHISPER))


_register_all()
