"""转录编排：音频抽取 → 子进程 ASR → transcript.json / transcript.srt / 入库（P2-01 / P2-02）。

**四件必须在这里定下来的事。**

**1. 缓存键是 (音频内容, 模型, 语言, VAD)。** 方案书 §5.4 的原话。用音频的 sha256
而不是视频的：改了音轨指纹必须变。命中就直接复用磁盘上的 transcript.json——
同一集重跑一次要几十秒到几分钟，命中缓存是"再点一次"能不能忍受的唯一区别。

**2. 音频用 wav 落地而不是管道喂。** quicker-whisper 类实现都支持自己解码 mp4，
但那样就没法算缓存键，也没法在第二次转录时省掉解码。``audio.wav`` 16k 单声道
的体积约每分钟 2MB，按 ``retention.audio_days`` 清理，代价可接受。

**3. 子进程只负责出字幕，不负责入库。** 数据库连接不能跨进程共享，而且一旦
worker 里写库，取消时就可能出现"库里有记录、文件没写完"的半状态。父进程等
worker 正常退出后再写库，是原子性最简单可靠的保证。

**4. 取消靠杀进程树，不靠标志位。** 详见 ``workers/asr_worker.py`` 的注释。
这里只保证一件事：杀完之后 ``audio.wav`` 保留（下次不用重新解码），
半截的 ``transcript.json`` 删掉（不能让它伪装成"转过了"）。
"""

from __future__ import annotations

import hashlib
import json
import os
import queue
import subprocess
import sys
import threading
import wave
from pathlib import Path
from typing import Any, Callable, Protocol

from .. import __version__
from .. import config as config_mod
from ..app.errors import WBError
from ..app.jobs import JobContext
from ..core.downloader import kill_tree
from ..infra import languages
from ..infra import models as models_mod
from ..infra.db import now_iso
from ..infra.ffmpeg import FFmpeg
from ..infra.resources import (
    low_priority_flags,
    native_thread_env,
)
from . import asr_router, subtitle_split
from .layout import find_source

TRANSCRIPT_JSON = "transcript.json"
TRANSCRIPT_SRT = "transcript.srt"
AUDIO_NAME = "audio.wav"
TASK_NAME = "transcript.task.json"
CACHE_NAME = "transcript.wb.json"

#: 已经走过转录之后的阶段。重转录只更新字幕，不把这些阶段往回退。
_DOWNSTREAM_STAGES = frozenset({"clipped", "merged", "published", "summarized"})

CHUNK = 1 << 20


class Runner(Protocol):
    """跑一个 ASR 子进程。测试里换成假的，不用真装模型。"""

    def __call__(
        self,
        spec: dict[str, Any],
        on_event: Callable[[dict[str, Any]], None],
        cancel: Callable[[], bool],
    ) -> int: ...


# ----------------------------------------------------------------- 工具


def audio_path(root: str | os.PathLike[str]) -> Path:
    return Path(root) / AUDIO_NAME


def cache_key(
    audio: str | os.PathLike[str],
    *,
    model: str,
    language: str,
    vad: bool,
    word_timestamps: bool = True,
    engine: str = "",
    hotwords: list[str] | tuple[str, ...] | None = None,
    aligner_version: str = "",
    split_max_cjk: int | None = None,
    split_max_en: int | None = None,
) -> str:
    """音频内容 + 影响输出的全部参数。参数进键的理由：换了模型结果就是另一份，
    拿旧结果冒充新的比重新算一遍更糟。

    **新增三个参数都是默认空**，所以老调用点（含测试里的假 cfg）拿到的键与扩容前
    逐字节相同——扩容不能顺手把所有人已有的缓存作废一遍。只有真传了值才进键：

    * ``engine``：同一份权重用不同引擎跑出来的分段规则不一样（Qwen3 走 Aligner，
      Whisper 用自己的时间戳），所以引擎必须进键。
    * ``hotwords``：热词改了结果就该变。序列化成 ``"a,b"`` 而不是 list 的 repr，
      这样 ``["张三"]`` 与 ``("张三",)`` 得到同一个键（前端传 list、配置里可能是元组）。
    * ``aligner_version``：Qwen3 的词级时间轴来自伴生 Aligner，换一版对齐器
      时间戳就会漂。

    空值一律**不写进键**：否则 ``engine=""`` 与 ``engine="whisper"`` 会把同一份
    结果算成两个键，用户在"没显式选引擎"与"显式选了默认引擎"之间切一下就重跑一次。

    **但非空值确实会进键，这就是一次平滑失效。** ``make_transcribe_handler`` 现在总是
    把解析后的引擎名传进来（连 Whisper 也是 ``engine="whisper"``），所以扩容
    之后第一次跑任何老项目都会算出一个新键、缓存未命中、重算一遍。这是**有意的**：
    老缓存里没有引擎信息，没法证明它是不是同一份结果。重算一次换来"键里一定有引擎"，
    比留一批来历不明的缓存安全。空值不进键保的是另一件事——**直接调用
    ``cache_key()`` 的老调用点**（测试、脚本）行为不变。

    ``engine`` 必须传**归一后**的名字（``normalize_engine_name``）：否则同一台机器上
    ``faster-whisper`` 与 ``whisper`` 会各算一个键，同一份音频转两遍。
    """
    digest = hashlib.sha256()
    with open(audio, "rb") as handle:
        for block in iter(lambda: handle.read(CHUNK), b""):
            digest.update(block)
    parts = [
        digest.hexdigest(),
        f"model={model}",
        f"lang={language or 'auto'}",
        f"vad={int(bool(vad))}",
        f"words={int(bool(word_timestamps))}",
    ]
    engine_text = str(engine or "").strip()
    if engine_text:
        parts.append(f"engine={engine_text}")
    hot = [str(item).strip() for item in (hotwords or ()) if str(item).strip()]
    if hot:
        parts.append("hot=" + ",".join(hot))
    aligner_text = str(aligner_version or "").strip()
    if aligner_text:
        parts.append(f"aligner={aligner_text}")
    if split_max_cjk is not None and int(split_max_cjk) > 0:
        parts.append(f"split_cjk={int(split_max_cjk)}")
    if split_max_en is not None and int(split_max_en) > 0:
        parts.append(f"split_en={int(split_max_en)}")
    return hashlib.sha256("|".join(parts).encode("utf-8")).hexdigest()


def invalidate_cache(root: str | os.PathLike[str]) -> bool:
    """作废项目目录下的转录缓存标记（``transcript.wb.json``）。

    字幕经人工编辑、智能断句、优化应用或外源字幕覆盖写入 ``transcript.json`` 后，
    盘上的 ``transcript.json`` 已不再是干净的 ASR 原始结果；此时清掉缓存标记，
    避免后续转录误命中并把人工改过的字幕当成 ASR 缓存回写。
    """
    path = Path(root) / CACHE_NAME
    if not path.is_file():
        return False
    try:
        path.unlink()
        return True
    except OSError:
        return False


def read_cache(root: str | os.PathLike[str]) -> dict[str, Any]:
    path = Path(root) / CACHE_NAME
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def write_cache(root: str | os.PathLike[str], payload: dict[str, Any]) -> None:
    path = Path(root) / CACHE_NAME
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def format_srt(segments: list[dict[str, Any]]) -> str:
    """SRT 格式化。和 worker 里那份是同一个规则，但父进程要在"缓存命中"时
    自己写一遍——那时没有 worker 可用。"""
    lines: list[str] = []
    index = 0
    for seg in segments:
        text = str(seg.get("text") or "").strip()
        if not text:
            continue
        index += 1
        lines.append(str(index))
        lines.append(f"{timestamp(seg.get('start_ms'))} --> {timestamp(seg.get('end_ms'))}")
        lines.append(text)
        lines.append("")
    return "\n".join(lines) + ("\n" if lines else "")


def timestamp(value: Any) -> str:
    total = max(0, int(value or 0))
    hours, rest = divmod(total, 3600_000)
    minutes, rest = divmod(rest, 60_000)
    seconds, millis = divmod(rest, 1000)
    return f"{hours:02d}:{minutes:02d}:{seconds:02d},{millis:03d}"


def _load_json(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise WBError("PROCESS_FAILED", "转录结果读不出来", str(exc)) from exc
    if not isinstance(data, dict):
        raise WBError("PROCESS_FAILED", "转录结果格式不对", str(path))
    return data


def _source_video(project: dict[str, Any], repo: Any) -> Path:
    root = Path(str(project.get("root_dir") or ""))
    if not str(root):
        raise WBError("NOT_FOUND", "这个项目没有目录记录")
    # DB 优先，兜底规则只在 layout.find_source 一处。
    # 早先是反过来写的（先猜 root/"source.mp4" 再查库）：源文件名跟着视频标题走之后，
    # 那个硬编码猜测对任何新下载都不成立，还会把"猜中了旧文件"当成正确结果。
    prefer = ""
    for asset in repo.asset_list(project["id"]):
        if str(asset.get("kind") or "") != "source":
            continue
        path = str(asset.get("path") or "")
        if path and Path(path).is_file():
            prefer = path
            break
    found = find_source(root, prefer=prefer)
    if found is not None:
        return found
    raise WBError("NOT_FOUND", "找不到原始视频文件", str(root))


def _worker_command(spec_path: Path, python: str | None = None) -> list[str]:
    """拼出让 ASR worker 跑起来的命令行。

    开发态是 ``python -m video_workbench.workers.asr_worker <spec>``；
    **打包态没有 python.exe**，``sys.executable`` 是我们自己的 exe，所以改成
    ``VideoWorkbench.exe --asr-worker <spec>``——由 ``desktop.main`` 在开窗前
    分派。这条分支不写，打出来的包"能下载不能转录"，而且报错是
    ``No module named video_workbench``，看起来像环境问题（方案书 §12 已点过名）。
    """
    if getattr(sys, "frozen", False):
        return [sys.executable, "--asr-worker", str(spec_path)]
    return [python or sys.executable, "-m", "video_workbench.workers.asr_worker", str(spec_path)]


def _default_runner(python: str | None = None) -> Runner:
    """起 ``python -m video_workbench.workers.asr_worker <spec>``，逐行读事件。"""

    def run(
        spec: dict[str, Any], on_event: Callable[[dict[str, Any]], None], cancel: Callable[[], bool]
    ) -> int:
        spec_path = Path(spec["_spec_path"])
        spec_path.write_text(
            json.dumps(
                {k: v for k, v in spec.items() if not k.startswith("_")},
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )
        cmd = _worker_command(spec_path, python)
        env = dict(os.environ)
        env["PYTHONIOENCODING"] = "utf-8"
        env.setdefault("PYTHONUNBUFFERED", "1")
        # **不再往 PATH 里塞 CUDA DLL 目录。** 那一行只服务 CTranslate2——它在
        # `ctranslate2.dll` 内部按名字加载 `cublas64_12.dll`，而 Windows 的
        # `AddDllDirectory` 注册目录不参与那条搜索链，只有 PATH 参与。CrispASR 的
        # `ggml-vulkan.dll` 就在变体目录里、由二进制自己按相对路径加载，不需要 PATH。
        # 线程数上限也要传给子进程：OMP/MKL/OpenBLAS 等各自建线程池，
        # 不限制的话一个转录能把整机 CPU 吃满（与 asr_worker 里的同一份口径）。
        for _key, _value in native_thread_env().items():
            env.setdefault(_key, _value)
        proc = subprocess.Popen(  # noqa: S603 —— 参数是列表，不经 shell
            cmd,
            cwd=str(Path(spec["_cwd"])),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            env=env,
            # CREATE_NEW_PROCESS_GROUP（可 Ctrl-Break 取消）+ CREATE_NO_WINDOW
            # （打包态 windowed 程序没有控制台，不加会每转录一次闪一个黑框）
            # 再叠 low_priority_flags()：转录是长任务，压到 BELOW_NORMAL，
            # 让用户前台操作不被抢 CPU（Windows 上还含 CREATE_NO_WINDOW，重复无害）。
            creationflags=((0x00000200 | 0x08000000) | int(low_priority_flags()))
            if os.name == "nt"
            else 0,
        )
        canceled = False
        assert proc.stdout is not None
        # 读线程 + 队列：解码一段长音频时子进程几分钟不吐一行，
        # 若只在"收到一行之后"看取消标志，用户点了取消要等到段落结束才生效。
        # 这里让主线程每 0.3s 醒一次，取消能在半秒内落成 taskkill。
        lines: "queue.Queue[str | None]" = queue.Queue()

        def _pump() -> None:
            try:
                for raw in proc.stdout:  # type: ignore[union-attr]
                    lines.put(raw)
            except (OSError, ValueError):
                pass
            finally:
                lines.put(None)

        reader = threading.Thread(target=_pump, name="asr-stdout", daemon=True)
        reader.start()
        try:
            while True:
                if cancel() and not canceled:
                    canceled = True
                    kill_tree(proc.pid)
                    break
                try:
                    line = lines.get(timeout=0.3)
                except queue.Empty:
                    continue
                if line is None:
                    break
                line = line.strip()
                if not line.startswith("{"):
                    continue
                try:
                    on_event(json.loads(line))
                except ValueError:
                    continue
        finally:
            try:
                code = proc.wait(timeout=20)
            except subprocess.TimeoutExpired:
                kill_tree(proc.pid)
                code = -1
            if canceled:
                code = -2
            if code != 0 and not canceled:
                tail = ""
                if proc.stderr is not None:
                    try:
                        tail = proc.stderr.read()[-1500:]
                    except (OSError, ValueError):
                        tail = ""
                if tail.strip():
                    on_event({"event": "log", "message": tail.strip()[-600:]})
        return code

    return run


# ----------------------------------------------------------------- 主流程


#: 「没指定引擎」的写法。auto 之外都当显式指定。
ENGINE_AUTO = "auto"


def _resolve_engine(model_name: str, payload: dict[str, Any], cfg: Any) -> tuple[str, list[str]]:
    """定下这次转录用哪个引擎、吃哪些热词。**不改 cfg**。

    优先级：payload 显式值 > cfg 值 > 模型自带引擎。payload 优先是因为
    ``transcribe.start`` 允许"这一次用别的引擎试试"，那种尝试绝不能写回配置文件——
    用户点一次试试就把默认引擎改了，是最难查的一类"我没动过它自己变了"。

    引擎与模型必须自洽：选 parakeet 却给一个 whisper 的模型名，引擎侧会报一个
    看不懂的路径错。这里提前报 VALIDATION，并把两侧都写进 detail。
    """
    # **入口先归一。** 老配置里的 ``faster-whisper`` 折成 ``whisper``，否则下面那条
    # 「引擎与模型不匹配」会把一份完全正常的旧配置判成 VALIDATION——用户什么都没改，
    # 只是升级了版本。归一是幂等的，规范名进来原样出去。
    want_engine = models_mod.normalize_engine_name(
        payload.get("engine") or getattr(cfg, "engine", "") or ""
    )
    spec = models_mod.spec(model_name)
    if not want_engine or want_engine == ENGINE_AUTO:
        engine = spec.engine
    else:
        engine = want_engine
        if engine != spec.engine:
            raise WBError(
                "VALIDATION",
                f"引擎与模型不匹配：{engine} 跑不了 {spec.name}",
                f"{spec.name} 属于 {spec.engine}；换模型或把 engine 设成 auto",
            )
    hotwords = _hotwords_for(engine, _raw_hotwords(payload, cfg))
    return engine, hotwords


def _raw_hotwords(payload: dict[str, Any], cfg: Any) -> Any:
    """这一次任务的热词原始值：payload 优先，其次 cfg。

    payload 优先的理由与引擎优先级同源：transcribe.start 允许「这一次带别的一组
    热词试试」，那种尝试不该写回配置。路由层换引擎之后要按新引擎重新裁一次热词，
    也必须拿到同一份原始值，所以抽成函数而不是复制两遍。
    """
    raw = payload.get("hotwords")
    if raw is None:
        raw = getattr(cfg, "hotwords", None)
    return raw


def _hotwords_for(engine: str, raw: Any) -> list[str]:
    """按引擎能力裁热词。配置层只管"用户想加什么"，能吃到多少是引擎的事。

    为什么要在这里裁而不是全交给引擎：Whisper 的热词走 ``--prompt``（一段自然语言
    引导），塞太长的提示词反而把识别带偏，所以 ``hotwords_max_items == 0`` 的引擎
    直接不给热词——传了也没用，还会多一次 prompt 拼接。有硬上限的引擎（Qwen3 /
    Parakeet 都是 24 条）在这里截，免得引擎各自实现一遍截断规则。
    """
    items = config_mod.split_hotwords(raw)
    if not items:
        return []
    caps = _engine_caps(engine)
    if not caps.get("supports_hotwords"):
        return []
    limit = int(caps.get("hotwords_max_items") or 0)
    if limit > 0:
        items = items[:limit]
    max_chars = int(caps.get("hotwords_max_chars") or 0)
    if max_chars > 0:
        kept: list[str] = []
        used = 0
        for item in items:
            extra = len(item) + (2 if kept else 0)
            if used + extra > max_chars:
                break
            kept.append(item)
            used += extra
        items = kept
    return items


def _aligner_version(models_root: str | os.PathLike[str], model_name: str) -> str:
    """伴生对齐器的版本指纹；没有对齐器时返回空串。

    用**文件名 + 字节数**而不是 mtime：mtime 会被解压/复制改掉，而"换了模型文件
    却没换时间戳"是存在的（rsync -a、docker COPY）。字节数不够强，但足以区分
    "q4 换 q8" 这类真换件；要更强就得算 1GB 的 sha256，每次转录前跑一遍不值得。
    """
    found = models_mod.spec(model_name)
    for cid in found.companions:
        comp = models_mod.spec(cid)
        if "aligner" not in comp.name:
            continue
        path = models_mod.model_dir(models_root, comp.name)
        if not path.is_dir():
            return ""
        parts = [comp.name]
        for item in comp.required_files:
            target = path.joinpath(*item.relpath.split("/"))
            try:
                parts.append(f"{item.relpath}:{target.stat().st_size}")
            except OSError:
                parts.append(f"{item.relpath}:0")
        return "|".join(parts)
    return ""


def _engine_caps(engine: str) -> dict[str, Any]:
    """该引擎的能力声明。取**任一**该引擎的模型 spec 即可——capabilities 是按
    引擎写的（Whisper 六个模型共用一份），不是按模型。"""
    for item in (*models_mod.SPECS, *models_mod.COMPONENT_SPECS):
        if item.engine == engine and item.capabilities:
            return item.capabilities
    return {}


def make_transcribe_handler(
    *,
    repo: Any,
    models_root: str | os.PathLike[str] | Callable[[], Any],
    cfg: Any | Callable[[], Any],
    subtitle_cfg: Any | Callable[[], Any] | None = None,
    ff: FFmpeg | None = None,
    runner: Runner | None = None,
    tool_version: str = __version__,
) -> Callable[[JobContext, dict[str, Any]], dict[str, Any]]:
    """装配 handler。所有外部依赖都从这里进来，测试时换成假的即可。

    ``cfg`` 与 ``models_root`` 既可以直接给对象/路径，也可以给**零参 callable**，
    每次执行开头现读。后者是给 ``WorkbenchService`` 用的：它在 ``__init__`` 里注册
    job handler，而用户在设置页改「默认模型 / 引擎 / 热词」时
    ``app.settings.put`` 会把 ``self.cfg.transcribe`` **换成新对象**。传死快照的话，
    不重启应用时弹窗选「跟随全局」（``payload.model == ""``）仍会跑启动时的旧模型
    ——用户改完设置、点转录、发现用的还是旧配置，且没有任何提示告诉他得重启。

    两种写法都支持是为了 100% 向后兼容：现有几十条单测直接传假 cfg 对象，不该为了
    这一个 bug 全部改一遍。
    """
    ffmpeg = ff or FFmpeg()
    run_worker = runner or _default_runner()

    def handler(ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        # **每次执行现读。** 放在最前面、只读一次：同一次转录里的所有决策（模型、
        # 语言、VAD、引擎、热词、models_root）必须来自同一份配置快照，中途再读一次
        # 会让「读 model 时是旧的、读 hotwords 时是新的」这种撕裂状态出现。
        cfg_now = cfg() if callable(cfg) else cfg
        sub_cfg_now = subtitle_cfg() if callable(subtitle_cfg) else subtitle_cfg
        root_now = models_root() if callable(models_root) else models_root
        project_id = str(payload.get("project_id") or "")
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id")
        project = repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "项目不存在")
        root = Path(str(project.get("root_dir") or ""))
        if not root.is_dir():
            raise WBError("NOT_FOUND", "项目目录不存在", str(root))

        model_name = str(
            payload.get("model") or getattr(cfg_now, "model", models_mod.DEFAULT_MODEL)
        )
        # 这里再做一次归一化：jobs.retry() 会把库里的旧 payload 原样重新提交，
        # 那些记录写于加校验之前。纵深防御，不指望上游一定干净。
        language = languages.normalize(
            payload.get("language") or getattr(cfg_now, "language", "auto")
        )
        vad = bool(payload.get("vad", getattr(cfg_now, "vad", True)))
        want_words = bool(payload.get("word_timestamps", getattr(cfg_now, "word_timestamps", True)))
        device = str(payload.get("device") or getattr(cfg_now, "device", "auto"))
        compute = str(payload.get("compute_type") or getattr(cfg_now, "compute_type", "auto"))
        engine_name, hotwords = _resolve_engine(model_name, payload, cfg_now)

        ctx.check_cancel()
        ctx.progress(0.02, stage="准备音频")
        video = _source_video(project, repo)
        audio = audio_path(root)
        if not audio.is_file() or audio.stat().st_size == 0:
            try:
                ffmpeg.extract_audio(video, audio)
            except WBError:
                # 抽不出声轨是常见情况（无声视频、纯音乐封面稿）。这不是"转录失败"，
                # 是"这集没话说"，需要让用户看到明确的原因。
                raise WBError("UNSUPPORTED", "这条视频没有可用的音轨", str(video))
            repo.asset_upsert(
                project_id, "audio", str(audio), bytes=audio.stat().st_size, status="ready"
            )

        # ---- Auto 路由（Phase 4A，决策档 D4）：语种 / LID 决定引擎与模型 ----
        # 位置有两个约束，缺一个就错：
        #
        # 1. **在 _resolve_engine 之后**。显式引擎与模型的自洽性校验（VALIDATION）
        #    必须先跑完，路由只接管 engine=auto 的那一支；把路由放前面会让一个
        #    "选了 parakeet 却给了 whisper 模型名"的坏请求被悄悄改成能跑的组合，
        #    用户永远学不会自己填错了。
        # 2. **在音频抽出来之后**。LID 要读 audio.wav 做三点抽样，早于抽音频就
        #    只能拿到一个不存在的路径，白跑一次降级。
        #
        # 换掉 (engine, model) 之后，下游每一处用到它们的都必须吃新的这一对：
        # 热词裁剪、Aligner 指纹、缓存键、resolve_for_use。漏一处就是"缓存键指向
        # 一个从没跑过的组合"，第二次点转录必然错判缓存命中。
        decision = asr_router.route(
            engine=str(payload.get("engine") or getattr(cfg_now, "engine", "") or ""),
            model=model_name,
            language=language,
            models_root=root_now,
            audio_path=audio,
            log=ctx.log,
        )
        if decision["engine"] and decision["engine"] != engine_name:
            engine_name = decision["engine"]
            hotwords = _hotwords_for(engine_name, _raw_hotwords(payload, cfg_now))
        if decision["model"] and decision["model"] != model_name:
            model_name = decision["model"]
        # 日志走 describe_with_note：只报事实那半句会漏掉「目标引擎没下载，已降级」
        # 这类提示，而 D4.2 要求的正是这条轻提示——降级了却不说，用户只会觉得
        # 「怎么比上次差了」。
        routed = asr_router.describe_with_note(decision)
        if routed:
            ctx.log(routed)
        routing_reason = str(decision.get("reason") or "")
        routing_note = str(decision.get("note") or "").strip()
        # Aligner 版本只影响词级时间轴。没有伴生对齐器时是空串（不进缓存键）。
        aligner_version = _aligner_version(root_now, model_name)
        force = bool(payload.get("force", False))
        # 规则断句上限在检查缓存前先算好，与后处理用同一份值，避免旧版未断句缓存
        # 或改过断句上限后仍误命中缓存。
        split_max_cjk = int(
            getattr(sub_cfg_now, "split_max_cjk", None)
            or getattr(cfg_now, "split_max_cjk", None)
            or 22
        )
        split_max_en = int(
            getattr(sub_cfg_now, "split_max_en", None)
            or getattr(cfg_now, "split_max_en", None)
            or 16
        )

        ctx.progress(0.05, stage="检查缓存")
        key = cache_key(
            audio,
            model=model_name,
            language=language,
            vad=vad,
            word_timestamps=want_words,
            engine=engine_name,
            hotwords=hotwords,
            aligner_version=aligner_version,
            split_max_cjk=split_max_cjk,
            split_max_en=split_max_en,
        )
        cached = read_cache(root)
        json_path = root / TRANSCRIPT_JSON
        if not force and cached.get("cache_key") == key and json_path.is_file():
            data = _load_json(json_path)
            segments = data.get("segments") or []
            srt_path = root / TRANSCRIPT_SRT
            if not srt_path.is_file():
                srt_path.write_text(format_srt(segments), encoding="utf-8")
            ctx.progress(0.98, stage="命中缓存")
            _finish(
                repo,
                project_id,
                segments=segments,
                language=str(data.get("language") or ""),
                model=model_name,
                srt_path=srt_path,
                audio=audio,
                stage="transcribed",
            )
            hit_out = {
                "project_id": project_id,
                "cached": True,
                "segments": len(segments),
                "language": data.get("language"),
                "srt": str(srt_path),
                "routing_reason": routing_reason,
            }
            if routing_note:
                hit_out["routing_note"] = routing_note
            return hit_out

        resolved = models_mod.resolve_for_use(root_now, model_name)
        ctx.progress(0.08, stage="加载模型")
        # worker 先写这两个临时名，父进程确认成功后才 os.replace 到正式名。
        # 直接让 worker 覆盖正式文件的话，中途失败会把上一版还能用的字幕一起
        # 带走——而"选错语言 → 重转 → 失败"恰恰是这个功能最容易出现的路径。
        tmp_json = root / (TRANSCRIPT_JSON + ".tmp")
        tmp_srt = root / (TRANSCRIPT_SRT + ".tmp")
        spec = {
            "audio": str(audio),
            "model_path": resolved["path"],
            # ``model_file`` / ``companion_files`` 是 CrispASR 引擎真正吃的两个键：
            # 前者是那份 GGUF 的**绝对路径**（``-m`` 的参数），后者是伴生组件
            # （Silero VAD、Qwen3 Aligner）的单文件路径表。少了它们，引擎只能靠
            # ``models_root + model`` 现推，而现推在「用户手动导入到别处」时不成立。
            "model_file": str(resolved.get("file") or ""),
            "models_root": str(root_now),
            "model": resolved["model"],
            "engine": engine_name,
            "hotwords": hotwords,
            "companions": resolved.get("companions") or {},
            "companion_files": resolved.get("companion_files") or {},
            "aligner_version": aligner_version,
            "language": language,
            "device": device,
            "compute_type": compute,
            "vad": vad,
            "word_timestamps": want_words,
            "duration_ms": int(project.get("duration_ms") or 0) or _wav_duration_ms(audio),
            "out_json": str(tmp_json),
            "out_srt": str(tmp_srt),
            "_spec_path": str(root / TASK_NAME),
            "_cwd": str(Path(__file__).resolve().parents[2]),
        }
        # 内置 FFmpeg 所在目录：worker 拿它规整非标准音频（mp3/m4a/44.1k 立体声 wav）。
        # 一律传字符串、**不传 None**——spec 会整体 JSON 序列化给子进程，
        # worker 侧 ``if ffmpeg_dir:`` 自己会兜住空串。
        # prefer_dir 是 FFmpeg 已有的属性，这里只读不新增参数（不碰 infra 的写面），
        # 也刻意不调 ffmpeg.resolve()：那会为每次转录多起一个探测子进程。
        spec["ffmpeg_dir"] = str(getattr(ffmpeg, "prefer_dir", "") or "")

        errors: list[dict[str, Any]] = []

        def on_event(event: dict[str, Any]) -> None:
            kind = event.get("event")
            if kind == "progress":
                ratio = float(event.get("progress") or 0.0)
                stage = str(event.get("stage") or "转录中")
                preview = str(event.get("text") or "").strip()
                if preview:
                    # JobContext 只有 stage 一个自由文案位；把识别到的当前句接在
                    # 阶段名后面，界面上就是"转录中 12 段 · 今天讲的是…"。
                    stage = f"{stage} · {preview[:40]}"
                ctx.progress(0.08 + max(0.0, min(1.0, ratio)) * 0.88, stage=stage)
            elif kind == "log":
                ctx.log(str(event.get("message") or ""))
            elif kind == "error":
                errors.append(event)

        code = run_worker(spec, on_event, ctx.should_cancel)
        try:
            Path(spec["_spec_path"]).unlink(missing_ok=True)
        except OSError:
            pass

        if code == -2 or ctx.should_cancel():
            # 只清临时文件。上一次的正式字幕是用户唯一的退路，取消不该把它带走。
            _wipe_outputs(root, tmp_only=True)
            raise WBError("CANCELED", "已取消转录")
        if code != 0 or errors:
            _wipe_outputs(root, tmp_only=True)
            first = errors[0] if errors else {}
            raise WBError(
                "PROCESS_FAILED",
                str(first.get("message") or f"转录进程退出码 {code}"),
                str(first.get("detail") or "")[:2000],
            )
        if not tmp_json.is_file():
            raise WBError("PROCESS_FAILED", "转录进程结束但没有产出 transcript.json", str(tmp_json))

        ctx.progress(0.97, stage="写入字幕")
        # 先在临时文件上完成规则断句与回写，再统一 os.replace 到正式路径，
        # 保证同分区原子落盘不变量：不存在“正式文件写到一半”的中间态。
        data = _load_json(tmp_json)
        segments = data.get("segments") or []
        detected = str(data.get("language") or language or "")
        before_count = len(segments)
        split_segments = subtitle_split.rule_split_segments(
            segments, max_cjk=split_max_cjk, max_en=split_max_en
        )
        if len(split_segments) != before_count:
            segments = split_segments
            data = {**data, "segments": segments}
            tmp_json.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp_srt.write_text(format_srt(segments), encoding="utf-8")
        elif not tmp_srt.is_file():  # pragma: no cover - worker 总会写 srt，这里只是不让流程断
            tmp_srt.write_text(format_srt(segments), encoding="utf-8")
        srt_path = root / TRANSCRIPT_SRT
        os.replace(tmp_json, json_path)
        os.replace(tmp_srt, srt_path)
        write_cache(
            root,
            {
                "cache_key": key,
                "model": model_name,
                "engine": engine_name,
                "hotwords": hotwords,
                "aligner_version": aligner_version,
                "language": detected,
                "vad": bool(vad),
                "word_timestamps": bool(want_words),
                "split_max_cjk": split_max_cjk,
                "split_max_en": split_max_en,
                "created_at": now_iso(),
                "tool_version": tool_version,
                "segments": len(segments),
                # additive：老缓存没有这两个键，读的时候用 .get() 兜。写进来是为了
                # 事后能回答「这一版是怎么被路由出来的」，不影响 cache_key 判命中。
                "routing_reason": routing_reason,
                "routing_note": routing_note,
            },
        )
        _finish(
            repo,
            project_id,
            segments=segments,
            language=detected,
            model=model_name,
            srt_path=srt_path,
            audio=audio,
            stage="transcribed",
        )
        payload_out = {
            "project_id": project_id,
            "cached": False,
            "segments": len(segments),
            "language": detected,
            "srt": str(srt_path),
            "routing_reason": routing_reason,
        }
        if routing_note:
            payload_out["routing_note"] = routing_note
        return payload_out

    return handler


def _wav_duration_ms(path: Path) -> int:
    """从 16k WAV 头直接读时长（毫秒）。失败返回 0，绝不阻断转录。"""
    try:
        with wave.open(str(path), "rb") as wf:
            rate = wf.getframerate()
            frames = wf.getnframes()
            if rate > 0 and frames > 0:
                return int(round(frames * 1000.0 / rate))
    except Exception:  # noqa: BLE001 - 非标准 WAV 或测试假文件允许回退 0
        pass
    return 0


def _wipe_outputs(root: Path, *, tmp_only: bool = False) -> None:
    """清转录产物。

    ``tmp_only=True`` 是默认工作路径：worker 写的是 ``*.tmp``，失败或取消时
    只把半截的临时文件删掉，正式字幕原封不动。用户选错语言重转一次失败，
    不该连上一版能用的字幕一起没了。
    """
    names = [TRANSCRIPT_JSON + ".tmp", TRANSCRIPT_SRT + ".tmp"]
    if not tmp_only:
        names += [TRANSCRIPT_JSON, TRANSCRIPT_SRT]
    for name in names:
        try:
            (root / name).unlink(missing_ok=True)
        except OSError:
            pass


def _finish(
    repo: Any,
    project_id: str,
    *,
    segments: list[dict[str, Any]],
    language: str,
    model: str,
    srt_path: Path,
    audio: Path,
    stage: str,
) -> None:
    """入库 + 阶段推进。缓存命中也走这里，保证两条路径的落库行为完全一致。"""
    # 字幕文件要作为资产登记：素材库的"有字幕"筛选、详情页的资产表都按
    # wb_asset.kind == "subtitle" 判断。只写 wb_transcript 的话，转完了界面
    # 仍然显示"待转录"——踩过，见实现偏差记录 P2。
    asset = repo.asset_upsert(
        project_id,
        "subtitle",
        str(srt_path),
        language=language,
        model=model,
        bytes=srt_path.stat().st_size if srt_path.is_file() else 0,
        status="ready" if segments else "empty",
    )
    repo.transcript_upsert(
        project_id,
        segments=segments,
        language=language,
        model=model,
        srt_path=str(srt_path),
        asset_id=asset.get("id") if asset else None,
        status="ready" if segments else "empty",
    )
    # 重转录不该把已经切片/合并/发布/总结过的项目打回 transcribed：下游产物
    # 仍然有效，阶段一倒退，界面就会提示"还没切片"，用户得手动再走一遍流水线。
    # 与总结任务的处理保持一致（service.py 的摘要任务有同类保护）。
    current = str((repo.project_get(project_id) or {}).get("stage") or "")
    keep = current in _DOWNSTREAM_STAGES
    if segments:
        repo.project_update(
            project_id, stage=current if keep else stage, status="ready", error=None
        )
    else:
        # 没识别到语音是"结果为空"，不是失败：方案书 §7 的约定，不自动总结。
        repo.project_update(
            project_id,
            stage=current if keep else "downloaded",
            status="ready",
            error="未识别到语音",
        )
    _ = audio
